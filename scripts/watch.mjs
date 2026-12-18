// Kinepolis Belgium ticket watcher for Dune: Part Three (IMAX 70mm · Brussel).
// Adapted from Ayazis/CinemaShows (https://github.com/Ayazis/CinemaShows).
//
// Polls Kinepolis Belgium's programmation API, evaluates every entry in
// watches.json, and opens a GitHub issue (plus optional Discord webhook) when
// a watched date becomes bookable.
//
// State lives in .watch-state.json, committed back by the workflow, as
// { watchKey: { date: { seen, alerted } } }. A watch with no state yet is
// seeded silently so already-on-sale dates don't fire spam alerts on run 1.

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const PROG_API = 'https://kinepolisweb-programmation.kinepolis.com/api/Programmation/BE/NL/WWW/Cinema/KinepolisBelgium';
const STATE_FILE = new URL('../.watch-state.json', import.meta.url);
const WATCH_FILE = new URL('../watches.json', import.meta.url);
const APP_URL = process.env.APP_URL || '';
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GITHUB_TOKEN;
const LABEL = 'ticket-alert';
const NOTIFY_USER = process.env.NOTIFY_USER || (REPO || '').split('/')[0];
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_URL || '';
const NTFY_URL = process.env.NTFY_URL || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const wallDate = s => s.showtime.slice(0, 10);
const wallTime = s => s.showtime.slice(11, 16);
const has = (s, code) => (s.sessionAttributes || []).some(a => a.code === code) ||
  ('' + (s.rawSessionAttributes || '')).split(',').includes(code);
const attrCodes = s => {
  const fromObj = (s.sessionAttributes || []).map(a => a.code).filter(Boolean);
  const fromRaw = ('' + (s.rawSessionAttributes || '')).split(',').map(x => x.trim()).filter(Boolean);
  return [...new Set([...fromObj, ...fromRaw])].sort();
};
const slug = t => (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const watchKey = w => [
  w.movie, w.format || '', w.cinema || '', w.from || '', w.to || ''
].join('|');

async function gh(path, init = {}) {
  const r = await fetch('https://api.github.com' + path, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: 'Bearer ' + TOKEN,
      'content-type': 'application/json',
      ...init.headers
    }
  });
  if (!r.ok) throw new Error(`GitHub ${init.method || 'GET'} ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
}

async function fetchProgrammation() {
  const r = await fetch(PROG_API, {
    headers: {
      accept: '*/*',
      'accept-language': 'nl-BE,nl;q=0.9,en;q=0.8',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      referer: 'https://kinepolis.be/'
    }
  });
  if (!r.ok) throw new Error('programmation API HTTP ' + r.status);
  return r.json();
}

function getFilmsMap(prog) {
  const films = Array.isArray(prog.films) ? prog.films : Object.values(prog.films || {});
  const map = new Map();
  for (const f of films) if (f && f.id) map.set(f.id, f);
  return map;
}

function getSessions(prog) {
  return Array.isArray(prog.sessions) ? prog.sessions : Object.values(prog.sessions || {});
}

function bookingLink(film) {
  if (!film || !film.corporateId || !film.id) return 'https://kinepolis.be/nl/films/dune-part-three';
  return `https://kinepolis.be/nl/movies/detail/${film.corporateId}/${film.id}/0/${slug(film.title || '')}`;
}

export function evaluate(prog, w) {
  const sessions = getSessions(prog);
  const byDate = new Map();
  for (const s of sessions) {
    if (!s.film || s.film.id !== w.movie) continue;
    if (w.cinema && s.mainComplex !== w.cinema) continue;
    if (w.format && !has(s, w.format)) continue;
    const d = wallDate(s);
    if (w.from && d < w.from) continue;
    if (w.to && d > w.to) continue;
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(s);
  }
  return [...byDate.entries()].sort().map(([date, all]) => {
    const open = all.filter(s => !s.isSoldOut);
    const ss = open.length ? open : all;
    return {
      date,
      times: [...new Set(ss.map(wallTime))].sort(),
      cinemas: [...new Set(ss.map(s => s.cinemaLabel || s.mainComplex))].sort(),
      bookable: open.length > 0
    };
  });
}

function inspectProgrammation(prog) {
  const filmsMap = getFilmsMap(prog);
  const sessions = getSessions(prog);
  console.log(`=== INSPECT: ${filmsMap.size} films, ${sessions.length} total sessions ===`);

  const duneFilms = [...filmsMap.values()].filter(f => /dune/i.test(f.title || ''));
  console.log(`Matching Dune films (${duneFilms.length}):`);
  for (const f of duneFilms) {
    const fs = sessions.filter(s => s.film && s.film.id === f.id);
    const kbru = fs.filter(s => s.mainComplex === 'KBRU');
    const allAttrs = [...new Set(kbru.flatMap(attrCodes))].sort();
    console.log(`  - id=${f.id} corporateId=${f.corporateId} title="${f.title}" lang=${f.audioLanguage || f.spokenLanguage?.code || '?'} totalSessions=${fs.length} kbruSessions=${kbru.length} kbruAttrs=[${allAttrs.join(', ')}]`);
    const kbru70 = kbru.filter(s => has(s, '70mm'));
    const byDate = new Map();
    for (const s of kbru70) {
      const d = wallDate(s);
      if (!byDate.has(d)) byDate.set(d, []);
      byDate.get(d).push(`${wallTime(s)}(${s.isSoldOut ? 'SOLD' : 'OPEN'};${attrCodes(s).join('+')})`);
    }
    if (byDate.size) {
      console.log(`    KBRU 70mm dates (${byDate.size} days):`);
      for (const [d, items] of [...byDate.entries()].sort()) {
        console.log(`      ${d}: ${items.sort().join(', ')}`);
      }
    }
  }

  const perDate = new Map();
  for (const s of sessions) {
    const d = wallDate(s);
    perDate.set(d, (perDate.get(d) || 0) + 1);
  }
  console.log('Circuit-wide sessions per day (first 40 dates):');
  for (const [d, n] of [...perDate.entries()].sort().slice(0, 40)) {
    console.log(`  ${d}: ${n}`);
  }
  console.log('=== END INSPECT ===');
}

function appLink(w) {
  if (!APP_URL) return '';
  const p = new URLSearchParams();
  if (w.movie) p.set('movie', w.movie);
  if (w.format) p.set('format', w.format);
  if (w.cinema) p.set('cinema', w.cinema);
  if (w.from) p.set('from', w.from);
  if (w.to) p.set('to', w.to);
  return `${APP_URL}?${p}`;
}

function buildAlertEvent(watch, key, freshHits, bookUrl) {
  return {
    watch,
    key,
    label: watch.name || watch.movie,
    hits: freshHits,
    bookUrl
  };
}

function issueTitle(event) {
  return event.hits.length === 1
    ? `🎟️ Bookable: ${event.label} — ${event.hits[0].date}`
    : `🎟️ Bookable: ${event.label} — ${event.hits.length} new dates`;
}

function issueBody(event) {
  const { watch, key, label, hits, bookUrl } = event;
  const link = appLink(watch);
  const dateLines = hits.map(h =>
    `- **${h.date}** — ${h.cinemas.join(', ')} · ${h.times.join(', ')} _(discovered ${h.discoveredAt})_`
  );
  return [
    NOTIFY_USER ? `@${NOTIFY_USER}` : null,
    NOTIFY_USER ? '' : null,
    `**${hits.length}** new bookable date${hits.length === 1 ? '' : 's'} for **${label}**.`,
    '',
    ...dateLines,
    '',
    watch.format ? `- Format: ${watch.format}` : null,
    bookUrl ? `- [Book on Kinepolis](${bookUrl})` : null,
    link ? `- [Open in the checker](${link})` : null,
    '',
    `<sub>Watch: \`${key}\`</sub>`
  ].filter(l => l !== null).join('\n');
}

async function postGitHubIssue(event) {
  const title = issueTitle(event);
  await gh(`/repos/${REPO}/issues`, {
    method: 'POST',
    body: JSON.stringify({
      title,
      body: issueBody(event),
      labels: [LABEL],
      ...(NOTIFY_USER ? { assignees: [NOTIFY_USER] } : {})
    })
  });
  console.log('  opened issue: ' + title);
}

async function postDiscord(event) {
  if (!DISCORD_WEBHOOK) return;
  const { watch, label, hits, bookUrl } = event;
  const userIds = watch.discord || [];
  const mention = userIds.length ? userIds.map(id => `<@${id}>`).join(' ') : null;
  const field = (name, value) => value ? { name, value, inline: false } : null;
  const payload = {
    content: mention,
    ...(userIds.length ? { allowed_mentions: { users: userIds } } : {}),
    embeds: [{
      title: `🎟️ ${label}`,
      description: hits.map(h =>
        `**${h.date}** — ${h.cinemas.join(', ')}\n${h.times.join(', ')}` +
        (h.discoveredAt ? `\n*discovered ${h.discoveredAt}*` : '')
      ).join('\n\n'),
      color: 0x4ea1ff,
      fields: [
        field('Format', watch.format),
        field('Kinepolis', bookUrl ? `[Book tickets](${bookUrl})` : null),
        field('Checker', APP_URL ? `[Open checker](${appLink(watch)})` : null)
      ].filter(Boolean)
    }]
  };
  try {
    const r = await fetch(DISCORD_WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!r.ok) throw new Error('Discord HTTP ' + r.status);
  } catch (e) {
    console.warn('discord post failed: ' + e.message);
  }
}

async function postNtfyMessage({ title, body, priority = 'urgent', tags = 'rotating_light,ticket', click = '', actions = '' }) {
  if (!NTFY_URL) return false;
  const headers = {
    'Title': title,
    'Priority': priority,
    'Tags': tags
  };
  if (click) headers['Click'] = click;
  if (actions) headers['Actions'] = actions;
  const r = await fetch(NTFY_URL, { method: 'POST', headers, body });
  if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
  return true;
}

async function postNtfy(event, { index = 1, total = 1 } = {}) {
  if (!NTFY_URL) return;
  const { watch, hits, bookUrl } = event;
  const dateSummary = hits.length === 1
    ? hits[0].date
    : `${hits[0].date}..${hits[hits.length - 1].date} (${hits.length} days)`;
  const checker = appLink(watch);
  const actions = [
    bookUrl ? `view, Book on Kinepolis, ${bookUrl}, clear=true` : null,
    checker ? `view, Open Checker, ${checker}` : null
  ].filter(Boolean).join('; ');
  const body = hits.map(h =>
    `${h.date} — ${h.cinemas.join(', ')}: ${h.times.join(', ')}`
  ).join('\n') + (bookUrl ? `\n\n${bookUrl}` : '');
  const suffix = total > 1 ? ` [${index}/${total}]` : '';
  try {
    await postNtfyMessage({
      title: `Dune 70mm Brussel OPEN: ${dateSummary}${suffix}`,
      body,
      priority: 'urgent',
      tags: 'rotating_light,ticket',
      click: bookUrl || checker,
      actions
    });
    console.log(`  sent ntfy alert${suffix}`);
  } catch (e) {
    console.warn(`ntfy post failed${suffix}: ${e.message}`);
  }
}

async function postNtfyError(err) {
  if (!NTFY_URL) return;
  // Throttle error alerts to once/hour (works for both schedule and external workflow_dispatch crons).
  const isDebugRun = process.argv.includes('--inspect') || process.argv.includes('--test-ntfy') || process.argv.includes('--test-alert');
  if (!isDebugRun && new Date().getUTCMinutes() >= 2) return;
  const runUrl = REPO ? `https://github.com/${REPO}/actions` : '';
  try {
    await postNtfyMessage({
      title: 'Dune 70mm Tracker Error',
      body: `Watcher failed to check Kinepolis:\n${err.message || err}`,
      priority: 'high',
      tags: 'warning',
      click: runUrl,
      actions: runUrl ? `view, View Actions, ${runUrl}` : ''
    });
  } catch (e) {
    console.warn('ntfy error alert failed: ' + e.message);
  }
}

function normalizeKnown(known) {
  return Object.fromEntries(Object.entries(known || {}).map(([date, v]) =>
    [date, typeof v === 'string' ? { seen: v, alerted: v } : v]));
}

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

export async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const inspect = process.argv.includes('--inspect');
  const testAlert = process.argv.includes('--test-alert');
  const testDiscord = process.argv.includes('--test-discord');
  const testNtfy = process.argv.includes('--test-ntfy');

  if (testDiscord || testAlert || testNtfy) {
    const sampleWatch = { name: 'TEST · Dune: Part Three · IMAX 70mm · Kinepolis Brussel', movie: 'HO00013472', format: '70mm', cinema: 'KBRU' };
    const sampleHit = {
      date: '2027-01-16',
      times: ['12:00', '15:15', '18:30', '21:45'],
      cinemas: ['Kinepolis Brussel'],
      discoveredAt: new Date().toISOString()
    };
    const bookUrl = 'https://kinepolis.be/nl/movies/detail/36318/HO00013472/0/dune-part-three';
    const event = buildAlertEvent(sampleWatch, 'TEST', [sampleHit], bookUrl);
    if (testAlert) await postGitHubIssue(event);
    if (testAlert || testDiscord) await postDiscord(event);
    if (testAlert || testNtfy) {
      if (!NTFY_URL) throw new Error('NTFY_URL secret is not configured');
      await postNtfy(event, { index: 1, total: 1 });
    }
    console.log('posted test alert');
    return;
  }

  const watches = await readJson(WATCH_FILE, []);
  const state = await readJson(STATE_FILE, {});
  const now = new Date().toISOString();
  const isDebugRun = inspect || dryRun;

  let prog;
  try {
    prog = await fetchProgrammation();
  } catch (err) {
    const lastOkMs = state._lastOk ? Date.parse(state._lastOk) : 0;
    const ageMin = lastOkMs ? (Date.now() - lastOkMs) / 60000 : Infinity;
    // Some GitHub Actions runner IPs get occasional 403s from Kinepolis while
    // other runners succeed minutes later. Suppress noisy failure emails unless
    // we have gone 90+ minutes without any successful check.
    if (!isDebugRun && lastOkMs && ageMin < 90) {
      console.warn(`::warning::Transient Kinepolis error (${err.message}); last successful check was ${Math.round(ageMin)}m ago — skipping this run.`);
      return;
    }
    throw err;
  }

  const prevLastOk = state._lastOk || null;
  const refreshHeartbeat = !prevLastOk || (Date.now() - Date.parse(prevLastOk)) >= 60 * 60 * 1000;
  const next = { _lastOk: refreshHeartbeat ? now : prevLastOk };
  let opened = 0;

  const filmsMap = getFilmsMap(prog);
  if (inspect) inspectProgrammation(prog);

  for (const w of watches) {
    if (!w.movie) { console.log(`skip "${w.name || '(unnamed)'}": no movie HOcode`); continue; }
    const hits = evaluate(prog, w);
    const key = watchKey(w);
    const label = w.name || w.movie;
    const seeding = !(key in state);
    const prevKnown = normalizeKnown(state[key]);
    const fresh = seeding ? [] : hits.filter(h => h.bookable && !prevKnown[h.date]?.alerted);
    const firedNow = new Set(fresh.map(h => h.date));

    next[key] = Object.fromEntries(hits.map(h => {
      const prev = prevKnown[h.date];
      return [h.date, {
        seen: prev?.seen || now,
        alerted: prev?.alerted || (seeding || firedNow.has(h.date) ? now : null)
      }];
    }));

    const open = hits.filter(h => h.bookable).length;
    if (seeding) {
      console.log(`${label}: seeded with ${hits.length} day(s) (${open} bookable) — no alerts on first run`);
      if (hits.length) console.log(`  dates: ${hits[0].date} .. ${hits[hits.length - 1].date}`);
      continue;
    }
    console.log(`${label}: ${hits.length} day(s), ${open} bookable, ${fresh.length} new`);

    if (fresh.length) {
      const withDiscoveredAt = fresh.map(h => ({ ...h, discoveredAt: next[key][h.date].seen }));
      const event = buildAlertEvent(w, key, withDiscoveredAt, bookingLink(filmsMap.get(w.movie)));

      if (dryRun) {
        console.log(`  [dry-run] would open: ${issueTitle(event)}`);
      } else {
        await postNtfy(event, { index: 1, total: 3 });
        await postGitHubIssue(event);
        opened++;
        await postDiscord(event);
        if (NTFY_URL) {
          await sleep(10000);
          await postNtfy(event, { index: 2, total: 3 });
          await sleep(10000);
          await postNtfy(event, { index: 3, total: 3 });
        }
      }
    }
  }

  if (!dryRun) await writeFile(STATE_FILE, JSON.stringify(next, null, 2) + '\n');
  console.log(`done — ${opened} new alert(s)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async e => {
    console.error(e);
    await postNtfyError(e);
    process.exit(1);
  });
}
