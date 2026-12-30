# Info Center
![GNOME Shell 46+](https://img.shields.io/badge/GNOME%20Shell-46%2B-blue)

A GNOME Shell extension that displays your Claude Code API usage in the top panel, and optionally your z.ai GLM Coding Plan usage, your OpenAI (Codex) plan usage, Redmine time and tasks, ClickUp tasks, and Hubstaff time tracked this month.

> Private fork of [Haletran/claude-usage-extension](https://github.com/Haletran/claude-usage-extension), rebranded as **Info Center** for further development.

## Features

- **Real-time Claude usage monitoring** - View your 5-hour and 7-day Claude Code usage in the panel, with a reset notification when the 5-hour window rolls over
- **z.ai GLM Coding Plan usage** *(optional)* - Show your GLM 5-hour and weekly usage next to Claude in the panel
- **OpenAI (Codex) usage** *(optional)* - Show the 5-hour and weekly usage of your OpenAI plan next to Claude in the panel, read from your Codex CLI login
- **Redmine time tracking** *(optional)* - Show this month's logged hours per project in the dropdown menu, with estimated earnings on hover
- **Redmine task lists** *(optional)* - Show issues assigned to you that are due today and tomorrow, with optional status filtering, clickable straight to Redmine
- **ClickUp task lists** *(optional)* - Show open tasks assigned to you that are due today and tomorrow, clickable straight to ClickUp
- **Hubstaff time tracking** *(optional)* - Show this month's tracked hours per project in the dropdown menu, with estimated earnings on hover
- **Monthly income goal** *(optional)* - Set a monthly target and see a pace bar showing whether this month's Redmine + Hubstaff earnings are behind, on, or ahead of schedule
- **Settings menu** - Change the panel layout, position, refresh intervals, and proxy

## Requirements

- GNOME Shell 46 or later
- Claude Code installed and authenticated (`~/.claude/.credentials.json`)

## Installation

```bash
git clone https://github.com/muzsij/info-center
cp -r info-center ~/.local/share/gnome-shell/extensions/info-center@muzsij
cd ~/.local/share/gnome-shell/extensions/info-center@muzsij/schemas
glib-compile-schemas .
## Restart Gnome Shell with Alt + F2 type r or logout
## Then enable the extension
```

## Redmine integration

The dropdown menu can show how many hours you have logged in Redmine this month,
broken down per project. To set it up, open the extension preferences and switch
to the **Redmine** tab:

1. Click **+** in the **Servers** group, then enter the **Server URL** (e.g. `https://redmine.example.com`) and click apply.
2. Enter your **API Key** (Redmine → *My account* → *API access key*) and click apply.
3. Click **Fetch projects** and tick the projects you want to track.

The dropdown also lists the issues assigned to you that fall due **today** and
**tomorrow** (by their start/due date span). Use the **Status** filter to limit
these lists to specific issue statuses, and the **all projects** toggle to include
tasks from every project rather than only the ones ticked above. Each issue is a
link that opens it in Redmine. Each list shows at most **Tasks per Section** issues
(3 by default); the rest is summed up in a link to the server's issue list.

You can add several servers, each with its own name, API key, projects, statuses, and
hourly rate. Every server gets its own sections in the dropdown, titled with its name
(or its host name if you leave the name empty). All servers count towards the monthly
income goal; amounts are summed without conversion, so use one currency.

Leave the Server URL empty to disable a server — the Redmine section is
hidden from the panel menu until a URL, API key, and (for the monthly time totals)
at least one project are set. Time entries are fetched for the current user
(`user_id=me`) from the first day of the month through today, and everything is
refreshed on the same interval as the usage data.

## z.ai GLM Coding Plan integration

Off by default. Open the extension preferences, switch to the **GLM** tab, and
paste an API key created at [z.ai](https://z.ai/manage-apikey/apikey-list). Once
set, your GLM 5-hour and weekly usage appears in the panel next to Claude (with its
own logo, layout, and refresh interval). Clear the key to hide it again.

## OpenAI (Codex) integration

Off by default, and needs no API key: it reuses the login the
[Codex CLI](https://developers.openai.com/codex/cli) already stores on this
machine. Open the extension preferences, switch to the **OpenAI** tab, and turn
on **Show OpenAI Usage** (run `codex login` first if you have not signed in).

Your plan's 5-hour and weekly usage then appears in the panel next to Claude —
with its own logo, display mode, compact view, reset notification, and refresh
interval — and in the dropdown. Only the windows your plan actually reports are
shown, and each section is labelled from the window length the API returns.

The OAuth token is read from `auth.json` in `CODEX_HOME` (by default `~/.codex`)
and is only ever **read** — the extension never refreshes or rewrites it, so the
Codex CLI stays in charge of its own login. If the token has expired, the panel
shows a dimmed "refreshing" state and picks up the new one shortly after the
Codex CLI renews it.

## ClickUp integration

Off by default. Open the extension preferences and switch to the **ClickUp** tab:

1. Copy your personal **API Token** from ClickUp under *Settings* →
   *Integrations & ClickApps* → *ClickUp API* (it starts with `pk_`).
2. Paste the token and click apply.

The dropdown then shows the open tasks assigned to you — across every Workspace
the token can access — that fall due **today** and **tomorrow** (by their
start/due date span; tasks without either date are not listed). Each task is a
link that opens it in ClickUp. Each list shows at most **Tasks per Section** tasks
(3 by default); the rest is summed up in a link to ClickUp. Clear the token to
hide the sections.

## Hubstaff integration

Off by default. Open the extension preferences and switch to the **Hubstaff** tab:

1. Create a **Personal Access Token** with the `hubstaff:read` scope at
   [developer.hubstaff.com](https://developer.hubstaff.com/).
2. Paste the token and click apply.

The dropdown then lists every project you tracked time on this month, summed and
sorted most-tracked first. Set an hourly rate in the **Earnings** group to see
estimated earnings on hover. Clear the token to hide the section.

## Earnings tooltips

For both Redmine and Hubstaff you can enter a manual **hourly rate** and currency
in the preferences. Hovering a project row (or the section total) then shows the
estimated earnings for that project this month. Rates are applied locally and are
never sent anywhere.

## Monthly income goal

Off by default. On the **Goal** tab, enter your **Monthly Goal** (plus a currency
label). The dropdown then shows a *Monthly goal* section that sums this month's
Redmine and Hubstaff estimated earnings (so set an hourly rate for at least one of
them, in the same currency) and compares it with the part of the goal due by today.

The center of the pace bar means exactly on pace. With a 900 000 goal on day 10 of
a 30-day month, 300 000 earned is green at the center; 200 000 is yellow, left of
center (behind); 400 000 is blue, right of center (ahead). The **On-Pace Tolerance**
sets how far from the pace still counts as green. The section title shows how much of the
whole monthly goal you have earned, the bar is followed by your pace percentage
for today, and below it is the day of the month; hover it for the amounts (earned, target for
today, how far ahead or behind you are, and the projected month-end total).
