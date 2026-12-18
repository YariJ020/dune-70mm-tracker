# Dune 70mm Ticket Tracker (Kinepolis Brussel)

Automated GitHub Actions tracker that polls Kinepolis Belgium's programmation feed for **Dune: Part Three** in **IMAX 70mm** at **Kinepolis Brussel (`KBRU`)** and opens a GitHub Issue (assigning & `@mention`ing you) as soon as new dates become bookable.

Adapted from [Ayazis/CinemaShows](https://github.com/Ayazis/CinemaShows).

## How alerts work

- **ntfy.sh (urgent push notifications):** Sends a burst of 3 urgent push notifications with a one-tap link straight to the Kinepolis booking page when `NTFY_URL` is set as a repository secret under **Settings → Secrets and variables → Actions** (also sends a high-priority error alert if the Kinepolis feed ever fails).
- **GitHub notifications (active by default):** When a new date becomes bookable, the workflow opens an issue labeled `ticket-alert`, assigns you, and `@mentions` you. Make sure GitHub email or GitHub Mobile push notifications are enabled for Participating / `@mentions`.
- **Discord (optional):** Add a repository secret named `DISCORD_WEBHOOK_URL` under **Settings → Secrets and variables → Actions**, and optionally add `"discord": ["<your-discord-user-id>"]` to the entry in `watches.json`.

## Configuration

Watches live in `watches.json`. State (previously seen/alerted dates) is automatically persisted in `.watch-state.json` by the workflow so already-released dates don't re-alert.
