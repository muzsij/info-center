import GLib from 'gi://GLib';

import {Redmine} from './redmine.js';
import {serverIds, openServer, serverName} from '../shared/redmineConfig.js';

const REFRESH_DEBOUNCE_MS = 400;

// Keys whose change only affects the derived earnings, not the fetched data.
const EARNINGS_KEYS = [
    'redmine-hourly-rate', 'redmine-currency', 'redmine-currency-decimals',
];

// Owns one Redmine module per configured server, along with each server's
// settings object and its change handler. The set of servers and their section
// titles are fixed at construction: when either changes, onStructureChanged
// asks the extension to rebuild the whole indicator.
export class RedmineServers {
    constructor(settings, getSession, extensionPath, onEarningsChanged, onStructureChanged) {
        this._settings = settings;
        this._onEarningsChanged = onEarningsChanged;
        this._onStructureChanged = onStructureChanged;

        this._servers = serverIds(settings).map(id => {
            const serverSettings = openServer(settings, extensionPath, id);
            const name = this._displayName(serverSettings);
            const server = {
                settings: serverSettings,
                name,
                module: new Redmine(
                    serverSettings, getSession, extensionPath, onEarningsChanged,
                    {
                        name,
                        getMaxTasks: () => settings.get_int('redmine-max-tasks'),
                        hideEmptyTasks: this._isMulti(),
                    }),
                refreshId: null,
            };
            server.changedId = serverSettings.connect('changed',
                (_settings, key) => this._onServerChanged(server, key));
            return server;
        });
    }

    destroy() {
        for (const server of this._servers) {
            this._clearRefresh(server);
            server.settings.disconnect(server.changedId);
            server.module.destroy();
        }
        this._servers = [];
    }

    buildTasksMenu(menu) {
        for (const {module} of this._servers) {
            module.buildTasksMenu(menu);
        }
    }

    buildTotalsMenu(menu) {
        for (const {module} of this._servers) {
            module.buildTotalsMenu(menu);
        }
    }

    refresh() {
        for (const {module} of this._servers) {
            module.refresh();
        }
    }

    rerenderTasks() {
        for (const {module} of this._servers) {
            module.rerenderTasks();
        }
    }

    // One earnings-goal source per server, each with its own hourly rate.
    earningsSources() {
        return this._servers.map(({name, module}) => ({name: name || 'Redmine', module}));
    }

    _isMulti() {
        return serverIds(this._settings).length > 1;
    }

    // '' for a lone unnamed server, which keeps the plain "Redmine …" titles.
    _displayName(serverSettings) {
        if (!this._isMulti() && !serverSettings.get_string('redmine-name').trim()) {
            return '';
        }
        return serverName(serverSettings) || 'Redmine';
    }

    _onServerChanged(server, key) {
        if (EARNINGS_KEYS.includes(key)) {
            // Earnings derive from the already-fetched monthly time, so
            // re-render locally instead of refetching. rerender() is a no-op
            // without cached data, but a rate change can still switch this
            // source on/off for the earnings goal.
            server.module.rerender();
            this._onEarningsChanged();
            return;
        }
        if (this._displayName(server.settings) !== server.name) {
            this._onStructureChanged();
        }
        if (key !== 'redmine-name') {
            this._scheduleRefresh(server);
        }
    }

    // Toggling project/status checkboxes in prefs writes a key per click;
    // debounce so a flurry of changes triggers one fetch, on that server only.
    _scheduleRefresh(server) {
        this._clearRefresh(server);
        server.refreshId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            REFRESH_DEBOUNCE_MS,
            () => {
                server.refreshId = null;
                server.module.refresh();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _clearRefresh(server) {
        if (server.refreshId) {
            GLib.source_remove(server.refreshId);
            server.refreshId = null;
        }
    }
}
