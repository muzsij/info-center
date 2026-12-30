import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

import {Tooltip, formatMoney} from '../shared/tooltip.js';
import {
    buildTotalsSection, addTotalsRow, buildTaskListSection, addTaskRows,
    messageLabel, formatHM,
} from '../shared/sections.js';

// Owns one Redmine server's menu sections: the "Today" / "Tomorrow" issue lists
// and the per-project "this month" time totals. All sections are hidden until
// the server is configured with a URL, API key, and (for monthly totals) at
// least one selected project. `settings` is that server's own (relocatable)
// settings object; redmineServers.js creates one instance per server. The
// session is read through a getter so proxy recreation in the indicator is
// always reflected on the next fetch.
export class Redmine {
    // name: shown in the section titles ('' = the plain "Redmine …" titles).
    // getMaxTasks: how many tasks a Today / Tomorrow section may list (a setting
    // shared by all servers, so it isn't in `settings`).
    // hideEmptyTasks: hide a Today / Tomorrow section without tasks instead of
    // showing "No tasks" (keeps the menu short with several servers).
    constructor(settings, getSession, extensionPath, onEarningsChanged = () => {},
        {name = '', getMaxTasks = () => 3, hideEmptyTasks = false} = {}) {
        this._settings = settings;
        this._name = name;
        this._getMaxTasks = getMaxTasks;
        this._hideEmptyTasks = hideEmptyTasks;
        // Last successful issues fetch, cached so a redmine-max-tasks change
        // can re-render without refetching.
        this._issues = null;
        this._getSession = getSession;
        // Called whenever monthEarnings() may have changed (a render, an error,
        // or the totals being hidden), so the earnings goal can re-evaluate.
        this._onEarningsChanged = onEarningsChanged;
        this._iconPath = GLib.build_filenamev([
            extensionPath, 'icons', 'info-center-redmine.svg']);
        this._cancellable = null;
        // Floating earnings tooltip (shared across the month-totals rows) and
        // the text shown when hovering the month-total title row.
        this._tooltip = new Tooltip();
        this._totalTooltip = '';
        // Last successful monthly-totals fetch, cached so a rate/currency change
        // can re-render earnings locally without hitting the API again (null =
        // no data yet).
        this._hoursByProject = null;
        this._namesByProject = null;
    }

    destroy() {
        // Cancel any in-flight issues / time-entries fetch so its callback
        // doesn't touch the menu widgets super.destroy() is about to dispose.
        this._cancellable?.cancel();
        this._cancellable = null;
        // The tooltip lives in Main.layoutManager.uiGroup, not under this.menu,
        // so super.destroy() won't reap it — drop it here or it leaks.
        this._tooltip.destroy();
    }

    // The task lists and the monthly totals are built by separate calls so the
    // indicator can interleave other services' sections between them (the
    // ClickUp task lists sit between the Redmine tasks and the Redmine
    // monthly time).
    buildTasksMenu(menu) {
        this._menu = menu;

        this._todaySection = buildTaskListSection(
            menu, `${this._name || 'Redmine Issues'} — Today`, this._iconPath);
        this._tomorrowSection = buildTaskListSection(
            menu, `${this._name || 'Redmine Issues'} — Tomorrow`, this._iconPath);
    }

    buildTotalsMenu(menu) {
        const totals = buildTotalsSection(
            menu, `${this._name || 'Redmine'} time — this month`, this._iconPath);
        this._separator = totals.separator;
        this._item = totals.item;
        this._totalLabel = totals.totalLabel;
        this._rowsBox = totals.rowsBox;

        // Hovering the title/total row reveals the estimated month earnings.
        // Bound once here (the row is persistent); it reads the latest text
        // from this._totalTooltip, set on each render.
        this._tooltip.bind(totals.titleRow, () => this._totalTooltip);
    }

    refresh() {
        if (!this._item) {
            return;
        }

        // Cancel any in-flight fetch first, so overlapping refreshes (a timer
        // tick and a redmine-* settings change can both land here) don't race
        // to the display, and so teardown can stop work that would otherwise
        // touch the menu widgets after they're destroyed.
        this._cancellable?.cancel();
        this._cancellable = new Gio.Cancellable();
        const cancellable = this._cancellable;

        const baseUrl = this._settings.get_string('redmine-url').trim().replace(/\/+$/, '');
        const apiKey = this._settings.get_string('redmine-api-key').trim();
        const projectIds = this._settings.get_strv('redmine-projects');
        const allProjectTasks = this._settings.get_boolean('redmine-tasks-all-projects');

        // Tasks can run with all-projects mode even without a selection; the
        // monthly totals always need at least one selected project.
        if (!baseUrl || !apiKey || (projectIds.length === 0 && !allProjectTasks)) {
            this._hideTotals();
            this._issues = null;
            this._todaySection.separator.hide();
            this._todaySection.item.hide();
            this._tomorrowSection.separator.hide();
            this._tomorrowSection.item.hide();
            return;
        }

        // Monthly time totals are project-scoped; skip (and hide) them when no
        // project is selected, even though task sections still run.
        if (projectIds.length > 0) {
            const now = GLib.DateTime.new_now_local();
            const from = now.format('%Y-%m-01');
            const to = now.format('%Y-%m-%d');
            this._fetchTimeEntries(baseUrl, apiKey, from, to, 0, {}, {}, cancellable);
        } else {
            this._hideTotals();
        }

        this._fetchIssues(baseUrl, apiKey, 0, [], cancellable);
    }

    // Hide the monthly-totals section and drop its cached fetch + tooltip, so a
    // later rate/currency change (which calls rerender()) can't resurrect a
    // section that should stay hidden (e.g. no project selected).
    _hideTotals() {
        this._hoursByProject = null;
        this._namesByProject = null;
        this._totalTooltip = '';
        this._tooltip.hide();
        this._separator.hide();
        this._item.hide();
        this._onEarningsChanged();
    }

    // This month's estimated earnings, for the earnings goal: 'off' when the
    // monthly totals are disabled or no hourly rate is set (contributes nothing),
    // 'pending' while enabled but without a successful fetch (loading or error),
    // else 'ok' with the amount.
    monthEarnings() {
        const rate = this._settings.get_double('redmine-hourly-rate');
        const configured =
            this._settings.get_string('redmine-url').trim() !== '' &&
            this._settings.get_string('redmine-api-key').trim() !== '' &&
            this._settings.get_strv('redmine-projects').length > 0;
        if (!configured || rate <= 0) {
            return {status: 'off', amount: 0};
        }
        if (!this._hoursByProject) {
            return {status: 'pending', amount: 0};
        }
        return {status: 'ok', amount: this._selectedHours(this._hoursByProject) * rate};
    }

    // Hours summed over the selected projects only.
    _selectedHours(hoursByProject) {
        return this._settings.get_strv('redmine-projects').reduce(
            (sum, id) => sum + (hoursByProject[id] ?? 0), 0);
    }

    _fetchIssues(baseUrl, apiKey, offset, issues, cancellable) {
        const session = this._getSession();
        if (!session) {
            return;
        }

        const limit = 100;
        const url = `${baseUrl}/issues.json?assigned_to_id=me&status_id=*` +
            `&limit=${limit}&offset=${offset}`;
        const message = Soup.Message.new('GET', url);
        // Soup.Message.new returns null when the URL can't be parsed (e.g. a
        // server URL entered without a scheme). Without this guard the null
        // deref would throw synchronously out of refresh() and kill the GLib
        // timer source that called it.
        if (!message) {
            this._setIssuesMessage('Error: invalid Redmine URL');
            return;
        }
        message.request_headers.append('X-Redmine-API-Key', apiKey);

        session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (session, result) => {
                if (cancellable.is_cancelled()) {
                    return;
                }
                try {
                    const bytes = session.send_and_read_finish(result);

                    if (message.status_code !== 200) {
                        this._setIssuesMessage(`Error: HTTP ${message.status_code}`);
                        return;
                    }

                    const decoder = new TextDecoder('utf-8');
                    const data = JSON.parse(decoder.decode(bytes.get_data()));
                    const page = data.issues ?? [];
                    issues.push(...page);

                    const totalCount = data.total_count ?? issues.length;
                    const nextOffset = offset + limit;
                    if (nextOffset < totalCount && page.length > 0) {
                        this._fetchIssues(baseUrl, apiKey, nextOffset, issues, cancellable);
                    } else {
                        this._updateIssuesDisplay(issues);
                    }
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        return;
                    }
                    console.error('Info Center: Failed to fetch Redmine issues:', e.message);
                    this._setIssuesMessage('Error fetching data');
                }
            }
        );
    }

    // Re-render the task lists from the cached fetch; a no-op without one (not
    // configured, still loading, or an error on screen).
    rerenderTasks() {
        if (this._issues) {
            this._updateIssuesDisplay(this._issues);
        }
    }

    _updateIssuesDisplay(issues) {
        this._issues = issues;

        const allProjectTasks = this._settings.get_boolean('redmine-tasks-all-projects');
        const projectIds = new Set(this._settings.get_strv('redmine-projects'));
        const statusIds = new Set(this._settings.get_strv('redmine-statuses'));

        const now = GLib.DateTime.new_now_local();
        const today = now.format('%Y-%m-%d');
        const tomorrow = now.add_days(1).format('%Y-%m-%d');

        const todayIssues = [];
        const tomorrowIssues = [];

        for (const issue of issues) {
            const projectId = String(issue.project?.id ?? '');
            if (!allProjectTasks && !projectIds.has(projectId)) {
                continue;
            }

            // No statuses selected → all statuses count.
            const statusId = String(issue.status?.id ?? '');
            if (statusIds.size > 0 && !statusIds.has(statusId)) {
                continue;
            }

            const start = issue.start_date ?? null;
            const due = issue.due_date ?? null;
            if (!start && !due) {
                continue;
            }

            // A multi-day task is "active" on every day of its span. With only
            // one date set, the span collapses to that single day.
            const spanStart = start ?? due;
            const spanEnd = due ?? start;

            // YYYY-MM-DD strings sort chronologically.
            if (spanStart <= today && today <= spanEnd) {
                todayIssues.push(issue);
            }
            if (spanStart <= tomorrow && tomorrow <= spanEnd) {
                tomorrowIssues.push(issue);
            }
        }

        this._setIssueRows(this._todaySection, todayIssues);
        this._setIssueRows(this._tomorrowSection, tomorrowIssues);
    }

    _setIssueRows(section, issues) {
        section.rowsBox.destroy_all_children();

        if (issues.length === 0 && this._hideEmptyTasks) {
            section.separator.hide();
            section.item.hide();
            return;
        }

        if (issues.length === 0) {
            section.rowsBox.add_child(messageLabel('No tasks'));
        } else {
            const baseUrl = this._settings.get_string('redmine-url')
                .trim().replace(/\/+$/, '');

            addTaskRows(
                section.rowsBox, this._menu,
                issues.map(issue => ({
                    text: issue.subject ?? `#${issue.id}`,
                    url: baseUrl ? `${baseUrl}/issues/${issue.id}` : null,
                })),
                this._getMaxTasks(),
                baseUrl ? `${baseUrl}/issues` : null
            );
        }

        section.separator.show();
        section.item.show();
    }

    _setIssuesMessage(text) {
        this._issues = null;
        for (const section of [this._todaySection, this._tomorrowSection]) {
            section.rowsBox.destroy_all_children();
            section.rowsBox.add_child(messageLabel(text));
            section.separator.show();
            section.item.show();
        }
    }

    _fetchTimeEntries(baseUrl, apiKey, from, to, offset, hoursByProject, namesByProject, cancellable) {
        const session = this._getSession();
        if (!session) {
            return;
        }

        const limit = 100;
        const url = `${baseUrl}/time_entries.json?user_id=me` +
            `&from=${from}&to=${to}&limit=${limit}&offset=${offset}`;
        const message = Soup.Message.new('GET', url);
        // Same null-URL guard as _fetchIssues.
        if (!message) {
            this._setMessage('Error: invalid Redmine URL');
            return;
        }
        message.request_headers.append('X-Redmine-API-Key', apiKey);

        session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (session, result) => {
                if (cancellable.is_cancelled()) {
                    return;
                }
                try {
                    const bytes = session.send_and_read_finish(result);

                    if (message.status_code !== 200) {
                        this._setMessage(`Error: HTTP ${message.status_code}`);
                        return;
                    }

                    const decoder = new TextDecoder('utf-8');
                    const data = JSON.parse(decoder.decode(bytes.get_data()));
                    const entries = data.time_entries ?? [];

                    for (const entry of entries) {
                        const id = String(entry.project?.id ?? '');
                        if (id) {
                            hoursByProject[id] = (hoursByProject[id] ?? 0) + (entry.hours ?? 0);
                            if (entry.project?.name) {
                                namesByProject[id] = entry.project.name;
                            }
                        }
                    }

                    const totalCount = data.total_count ?? entries.length;
                    const nextOffset = offset + limit;
                    if (nextOffset < totalCount && entries.length > 0) {
                        this._fetchTimeEntries(
                            baseUrl, apiKey, from, to, nextOffset,
                            hoursByProject, namesByProject, cancellable
                        );
                    } else {
                        this._updateDisplay(hoursByProject, namesByProject);
                    }
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        return;
                    }
                    console.error('Info Center: Failed to fetch Redmine time entries:', e.message);
                    this._setMessage('Error fetching data');
                }
            }
        );
    }

    _updateDisplay(hoursByProject, namesByProject = {}) {
        // Cache the raw fetch so rerender() can recompute earnings after a
        // rate/currency change without hitting the API again.
        this._hoursByProject = hoursByProject;
        this._namesByProject = namesByProject;

        const projectIds = this._settings.get_strv('redmine-projects');
        const storedNames = this._settings.get_value('redmine-project-names').deep_unpack();

        // A render replaces every row; hide any tooltip still pointing at one.
        this._tooltip.hide();
        this._rowsBox.destroy_all_children();

        // Earnings are derived here from the current rate so prefs changes take
        // effect on the next render (see rerender()).
        const rate = this._settings.get_double('redmine-hourly-rate');
        const currency = this._settings.get_string('redmine-currency').trim();
        const decimals = this._settings.get_int('redmine-currency-decimals');
        const earningsFor = (hours) => rate > 0 ? hours * rate : 0;

        const total = this._selectedHours(hoursByProject);
        this._totalLabel.set_text(total > 0 ? formatHM(total) : '');

        // Month earnings tooltip on the title row — only when there is something
        // to show (rate > 0); an empty string disables the tooltip entirely.
        const totalEarnings = earningsFor(total);
        this._totalTooltip = totalEarnings > 0
            ? `Earned this month: ${formatMoney(totalEarnings, currency, decimals)}`
            : '';

        for (const id of projectIds) {
            const name = namesByProject[id] ?? storedNames[id] ?? `Project #${id}`;
            const hours = hoursByProject[id] ?? 0;

            const row = addTotalsRow(this._rowsBox, name, formatHM(hours));

            // Per-project earnings tooltip (only when we have a rate).
            const earned = earningsFor(hours);
            if (earned > 0) {
                const text = `Earned: ${formatMoney(earned, currency, decimals)}`;
                this._tooltip.bind(row, () => text);
            }
        }

        this._separator.show();
        this._item.show();
        this._onEarningsChanged();
    }

    // Re-render from the cached fetch (e.g. after a rate/currency change) so
    // earnings update without another round-trip. No-op until the first fetch.
    rerender() {
        if (this._item && this._hoursByProject) {
            this._updateDisplay(this._hoursByProject, this._namesByProject);
        }
    }

    _setMessage(text) {
        this._tooltip.hide();
        // The cached fetch is no longer what's on screen; drop it so a later
        // rate change doesn't re-render stale data over this message.
        this._hoursByProject = null;
        this._namesByProject = null;
        // No earnings to show in an error state — disable the tooltip.
        this._totalTooltip = '';
        this._totalLabel.set_text('');
        this._rowsBox.destroy_all_children();
        this._rowsBox.add_child(messageLabel(text));
        this._separator.show();
        this._item.show();
        this._onEarningsChanged();
    }
}
