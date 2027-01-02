# Website Usage Tracker

This repo contains a Greasemonkey/Tampermonkey userscript that records daily usage for only the websites you choose.

It tracks:

- how many distinct tab sessions a tracked website had
- the timestamp for each session start
- active time for each session
- daily active time per website and across all tracked websites, with overlaps counted once

## Install

1. Open your userscript manager.
2. Open the existing Website Usage Tracker entry to upgrade in place, or create a script for the first install.
3. Paste in `website-usage-tracker.user.js`.
4. Save the userscript and reload any already-open tracked tabs.

## Configure Sites

The script runs broadly, but it only records sites saved in its local tracking config. This config is stored under `websiteUsageTracker.config.v1`, so it survives script updates.

Use your userscript manager menu:

- `Track this site` to add the current hostname
- `Configure tracked sites` to edit the full stored list

Separate rules with commas in the single-line prompt.

```text
app.posthog.com = PostHog, *.reddit.com, https://github.com/your-org
```

Use `pattern = Label` when you want a dashboard label instead of the default hostname or domain.

## View Stats

Use your userscript manager menu on any page:

- `Show website usage stats`
- `Track this site`
- `Configure tracked sites`
- `Export website usage JSON`
- `Reset website usage data`

Version 2 stores active intervals separately for each document and local date
under `websiteUsageTracker.visit.v2.*` in the userscript manager. Separate
writes keep simultaneous tabs from replacing each other's records. New
visits store the hostname and label and omit full URLs and titles. The
interactive dashboard opens from the menu only.

Earlier `websiteUsageTracker.v1` history is preserved, including any page
details already saved. Full JSON exports include this history. Older records
have durations without the underlying intervals, so the tracker adds their
original totals as a baseline and marks affected days.

## Timing Behavior

Only the visible, focused top-level page earns time. Switching tabs pauses
the clock. Returning to the same tab resumes the session. Opening an inactive
tab still creates a session, which can have zero active time.

After five minutes without input, the clock stops unless an on-screen HTML
video is playing. Playback keeps the clock running even without mouse or
keyboard input. This includes muted and autoplay videos. When playback
pauses, stalls or ends, the playback allowance expires within two seconds.
The usual five-minute allowance from the last input or focus still applies.

Embedded players work when the userscript runs inside the player frame too.
The script exchanges fixed messages between parent and child frames to enable
playback detection and signal playback. These messages are visible to page
scripts and contain no URLs, site rules or usage records. Only the top-level
page records time.

The tracker saves changes every 15 seconds and on blur, hide and page exit.
An abrupt browser shutdown can lose time since the last save.

Reloads within two minutes can resume a same-origin session via session
storage. Returning via browser history resumes measurement. Active time
crossing local midnight is split between the two dates.

The tracker merges active intervals within each session, across sessions
for each site, and across all sites for the day. For example, two one-minute
visits to one site with 30 seconds in common give 90 seconds for that site.
Another site with 60 seconds of usage overlapping the first by 30 seconds
brings the daily total to 120 seconds. Session counts still reflect the
individual visits.

## Optional nightly wiki report on macOS

`python3 -B nightly.py --preview` reads the installed userscript in Firefox and
prints a summary. Omit `--preview` to update the local daily log. This needs
Python 3.10+ and a JSON array of dashboard labels in
`~/.config/website-usage-tracker/sites.json`, for example `["Example", "News"]`.
Update this list if you rename or change tracked sites. Use simple explicit
labels for wildcard or URL rules. The helper checks the configured labels
before reporting zero activity. A mismatch stops collection.

The helper serves a temporary page on 127.0.0.1 at a random one-time URL.
Version 2 supplies a structured summary for the requested date with labels,
session counts, millisecond totals and a flag for older records. The helper
uses the combined total directly and rounds only for display. No visit
details are sent. With `--manual`, open the printed link in Firefox within
90 seconds.

The wiki lives at `~/personal-wiki`. New logs use `templates/daily.md`.
The helper replaces only the marked website usage block in
`daily/YYYY/MM/YYYY-MM-DD.md`. It does not commit or push.

### Local schedule

The Mac's `local.website-usage-tracker.nightly` LaunchAgent runs
`nightly.py --scheduled` daily at 22:00 local time. The ChatGPT desktop
automation named **Nightly Firefox usage** runs the same command and reports
the result. The command reuses the most recent nightly snapshot, collecting
it if missing. Keep the Mac awake and logged in with ChatGPT running for
on-time delivery. A delayed capture shows its actual time. The report is a
snapshot, so later activity is excluded.

To pause both parts, pause **Nightly Firefox usage** in ChatGPT and run
`launchctl bootout "gui/$(id -u)/local.website-usage-tracker.nightly"`.
To keep the Mac job off after login, move its plist out of
`~/Library/LaunchAgents/`. To resume, restore the plist, run
`launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.website-usage-tracker.nightly.plist"`
if unloaded and resume the ChatGPT automation.

Run the tests with `node --test tracker.test.js` and `python3 -B -m unittest -v`.
