import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    serverIds, openServer, addServer, removeServer, serverName, migrateLegacyServer,
} from './lib/shared/redmineConfig.js';

export default class InfoCenterPreferences extends ExtensionPreferences {
    // One Soup session reused by the project / status fetches, instead of a new
    // one per click (the prefs process is short-lived, but no reason to leak).
    _prefsSession() {
        if (!this._session) {
            this._session = new Soup.Session();
        }
        return this._session;
    }

    // The Claude and GLM pages share an identical Notifications group, differing
    // only in the settings-key prefix and the service name in the wording.
    _buildNotificationsGroup(page, settings, keyPrefix, serviceName) {
        const group = new Adw.PreferencesGroup({
            title: 'Notifications',
            description: `Get notified when your ${serviceName} 5-hour usage ` +
                'window resets',
        });
        page.add(group);

        const enableRow = new Adw.SwitchRow({
            title: 'Notify on 5-Hour Reset',
            subtitle: `Send a notification when ${serviceName} 5-hour usage ` +
                'resets after reaching the threshold below',
        });
        settings.bind(
            `${keyPrefix}-notify-reset`,
            enableRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        group.add(enableRow);

        const thresholdRow = new Adw.SpinRow({
            title: 'Minimum Level',
            subtitle: 'Only announce resets of windows that reached at least ' +
                'this usage percentage',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 100,
                step_increment: 1,
                page_increment: 10,
                value: settings.get_int(`${keyPrefix}-notify-threshold`),
            }),
        });
        settings.bind(
            `${keyPrefix}-notify-threshold`,
            thresholdRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        // The threshold only matters when notifications are on, so gate its
        // sensitivity on the toggle.
        settings.bind(
            `${keyPrefix}-notify-reset`,
            thresholdRow,
            'sensitive',
            Gio.SettingsBindFlags.GET
        );
        group.add(thresholdRow);
    }

    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        migrateLegacyServer(settings, this.path);

        this._registerIcons(window);
        this._applyStyles(window);

        this._buildSettingsPage(window, settings);
        this._buildClaudePage(window, settings);
        this._buildZaiPage(window, settings);
        this._buildOpenAiPage(window, settings);
        this._buildRedminePage(window, settings);
        this._buildClickUpPage(window, settings);
        this._buildHubstaffPage(window, settings);
        this._buildGoalPage(window, settings);
    }

    // Register the bundled icons/ directory with the display's icon theme so the
    // per-product page tabs can show official product logos placed there
    // (info-center-claude/glm/redmine/hubstaff.svg). This wires up the lookup
    // path and remembers the dir for _pageIcon.
    _registerIcons(window) {
        this._iconsDir = Gio.File.new_for_path(
            GLib.build_filenamev([this.path, 'icons']));
        if (this._iconsDir.query_exists(null)) {
            Gtk.IconTheme.get_for_display(window.get_display())
                .add_search_path(this._iconsDir.get_path());
        }
    }

    // Enlarge the product logos in the page-switcher (the top switcher and the
    // narrow-mode bottom bar) beyond the ~16px Adwaita default so the brand
    // marks read clearly. Scoped to the viewswitcher's images so nothing else
    // in the window is affected.
    _applyStyles(window) {
        const provider = new Gtk.CssProvider();
        provider.load_from_string(
            'viewswitcher button image { -gtk-icon-size: 24px; }');
        Gtk.StyleContext.add_provider_for_display(
            window.get_display(),
            provider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        );
    }

    // Use the bundled product icon `name` if a matching file (SVG or PNG) exists
    // in icons/, otherwise fall back to a generic symbolic icon — so a tab never
    // shows a broken icon before the user drops in the official logo, and picks
    // it up automatically once the file is present.
    _pageIcon(name, fallback) {
        for (const ext of ['svg', 'png']) {
            if (this._iconsDir.get_child(`${name}.${ext}`).query_exists(null)) {
                return name;
            }
        }
        return fallback;
    }

    // Every feature page starts with the same General group holding a
    // refresh-interval spin row; only the key and wording differ.
    _buildGeneralGroup(page, settings, intervalKey, description, subtitle) {
        const group = new Adw.PreferencesGroup({
            title: 'General',
            description,
        });
        page.add(group);

        const refreshRow = new Adw.SpinRow({
            title: 'Refresh Interval',
            subtitle,
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 600,
                step_increment: 10,
                page_increment: 60,
                value: settings.get_int(intervalKey),
            }),
        });
        settings.bind(intervalKey, refreshRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(refreshRow);
        return group;
    }

    // The Redmine and ClickUp pages share this limit on their task lists.
    _addMaxTasksRow(group, settings, key, service) {
        const row = new Adw.SpinRow({
            title: 'Tasks per Section',
            subtitle: 'How many tasks Today and Tomorrow list each; the rest ' +
                `becomes a link to ${service}`,
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 50,
                step_increment: 1,
                page_increment: 5,
                value: settings.get_int(key),
            }),
        });
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
    }

    // The Redmine and Hubstaff pages have identical Earnings groups, differing
    // only in the settings-key prefix and how the tracked time is referred to.
    _buildEarningsGroup(page, settings, keyPrefix, sourceNoun, hoverNoun) {
        const earningsGroup = new Adw.PreferencesGroup({
            title: 'Earnings',
            description: 'Show estimated earnings in a tooltip when you hover ' +
                `over the ${hoverNoun}`,
        });
        page.add(earningsGroup);

        const rateRow = new Adw.SpinRow({
            title: 'Hourly Rate',
            subtitle: 'Your pay rate, used to estimate earnings (set 0 to ' +
                'disable the earnings tooltip)',
            digits: 2,
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 100000,
                step_increment: 1,
                page_increment: 10,
                value: settings.get_double(`${keyPrefix}-hourly-rate`),
            }),
        });
        settings.bind(
            `${keyPrefix}-hourly-rate`,
            rateRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        earningsGroup.add(rateRow);

        const currencyRow = new Adw.EntryRow({
            title: 'Currency',
        });
        currencyRow.set_text(settings.get_string(`${keyPrefix}-currency`));
        currencyRow.connect('changed', () => {
            settings.set_string(`${keyPrefix}-currency`, currencyRow.get_text().trim());
        });
        earningsGroup.add(currencyRow);

        const decimalsRow = new Adw.SpinRow({
            title: 'Decimal Places',
            subtitle: 'How many decimals to round earnings to. Negative rounds ' +
                'to higher values (e.g. -2 rounds to the nearest 100)',
            adjustment: new Gtk.Adjustment({
                lower: -6,
                upper: 6,
                step_increment: 1,
                page_increment: 1,
                value: settings.get_int(`${keyPrefix}-currency-decimals`),
            }),
        });
        settings.bind(
            `${keyPrefix}-currency-decimals`,
            decimalsRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        earningsGroup.add(decimalsRow);

        const earningsHint = new Gtk.Label({
            label: `Earnings are estimated from your ${sourceNoun} × this ` +
                'hourly rate and shown in a tooltip when you hover over the ' +
                `${hoverNoun}. Currency is just a label (e.g. USD, EUR, $).`,
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        earningsGroup.add(earningsHint);
    }

    _buildSettingsPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'Settings',
            icon_name: 'emblem-system-symbolic',
        });
        window.add(page);

        const placementGroup = new Adw.PreferencesGroup({
            title: 'Panel placement',
            description: 'Where the indicator appears in the top panel',
        });
        page.add(placementGroup);

        const boxRow = new Adw.ComboRow({
            title: 'Position',
            subtitle: 'Which side of the top panel to show the indicator',
        });
        const boxModel = new Gtk.StringList();
        boxModel.append('Left');
        boxModel.append('Center');
        boxModel.append('Right');
        boxRow.set_model(boxModel);

        const boxes = ['left', 'center', 'right'];
        const currentBox = settings.get_string('panel-box');
        boxRow.set_selected(Math.max(0, boxes.indexOf(currentBox)));
        boxRow.connect('notify::selected', () => {
            settings.set_string('panel-box', boxes[boxRow.get_selected()]);
        });
        placementGroup.add(boxRow);

        const priorityRow = new Adw.SpinRow({
            title: 'Priority',
            subtitle: 'Order within the chosen side (lower is closer to the start)',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 20,
                step_increment: 1,
                page_increment: 5,
                value: settings.get_int('panel-position'),
            }),
        });
        settings.bind(
            'panel-position',
            priorityRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        placementGroup.add(priorityRow);

        const networkGroup = new Adw.PreferencesGroup({
            title: 'Network',
            description: 'Proxy used for all outgoing requests (Claude, GLM, OpenAI, Redmine, ClickUp and Hubstaff)',
        });
        page.add(networkGroup);

        const proxyRow = new Adw.EntryRow({
            title: 'Proxy URL',
            show_apply_button: true,
        });
        proxyRow.set_text(settings.get_string('proxy-url'));
        proxyRow.connect('apply', () => {
            settings.set_string('proxy-url', proxyRow.get_text());
        });
        networkGroup.add(proxyRow);

        const proxyHint = new Gtk.Label({
            label: 'Example: http://localhost:11809 (leave empty for no proxy)',
            xalign: 0,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        networkGroup.add(proxyHint);
    }

    _buildClaudePage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'Claude',
            icon_name: this._pageIcon('info-center-claude', 'preferences-system-symbolic'),
        });
        window.add(page);

        this._buildGeneralGroup(page, settings, 'refresh-interval',
            'Configure the Info Center extension',
            'How often to refresh usage data (in seconds)');

        this._buildClaudeSourceGroup(page, settings);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Panel Display',
            description: 'Configure how usage is shown in the top panel',
        });
        page.add(displayGroup);

        const displayModeRow = new Adw.ComboRow({
            title: 'Display Mode',
            subtitle: 'Show usage as text percentage, progress bar, or both',
        });

        const displayModeModel = new Gtk.StringList();
        displayModeModel.append('Text (percentage)');
        displayModeModel.append('Progress Bar');
        displayModeModel.append('Both');
        displayModeRow.set_model(displayModeModel);

        const currentMode = settings.get_string('display-mode');
        const modeIndex = currentMode === 'bar' ? 1 : currentMode === 'both' ? 2 : 0;
        displayModeRow.set_selected(modeIndex);

        displayModeRow.connect('notify::selected', () => {
            const selected = displayModeRow.get_selected();
            const modes = ['text', 'bar', 'both'];
            settings.set_string('display-mode', modes[selected]);
        });

        displayGroup.add(displayModeRow);

        const iconStyleRow = new Adw.ComboRow({
            title: 'Icon Style',
            subtitle: 'Use a color or monochrome icon in the panel',
        });

        const iconStyleModel = new Gtk.StringList();
        iconStyleModel.append('Color');
        iconStyleModel.append('Monochrome');
        iconStyleRow.set_model(iconStyleModel);

        const currentStyle = settings.get_string('icon-style');
        iconStyleRow.set_selected(currentStyle === 'monochrome' ? 1 : 0);

        iconStyleRow.connect('notify::selected', () => {
            const selected = iconStyleRow.get_selected();
            settings.set_string('icon-style', selected === 1 ? 'monochrome' : 'color');
        });

        displayGroup.add(iconStyleRow);

        const showIconRow = new Adw.SwitchRow({
            title: 'Show Icon',
            subtitle: 'Display the icon in the top bar',
        });
        settings.bind(
            'show-icon',
            showIconRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        displayGroup.add(showIconRow);

        const dropdownGroup = new Adw.PreferencesGroup({
            title: 'Dropdown',
            description: 'Configure how Claude usage is shown in the dropdown menu',
        });
        page.add(dropdownGroup);

        const compactRow = new Adw.SwitchRow({
            title: 'Compact View',
            subtitle: 'Show the 5-hour and 7-day usage as one compact block ' +
                'instead of two separate sections',
        });
        settings.bind(
            'claude-compact-view',
            compactRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        dropdownGroup.add(compactRow);

        this._buildNotificationsGroup(page, settings, 'claude', 'Claude');
    }

    _buildClaudeSourceGroup(page, settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Usage Source',
            description: 'Where the token for reading Claude usage comes from',
        });
        page.add(group);

        const sources = ['credentials', 'desktop', 'web'];
        const hints = [
            'Reads Claude Code\'s ~/.claude/.credentials.json and refreshes the ' +
                'token itself when it expires, writing the new one back. Works ' +
                'without the CLI running; needs one CLI login while the stored ' +
                'refresh token is still valid.',
            'Reads the token Claude Desktop hands to its running Code sessions. ' +
                'Needs no setup, but only works while a Code session is open in ' +
                'Claude Desktop.',
            'Calls claude.ai with your browser\'s sessionKey cookie (copy it from ' +
                'the browser\'s developer tools on claude.ai). Expires when that ' +
                'browser session ends.',
        ];

        const sourceRow = new Adw.ComboRow({
            title: 'Token Source',
        });
        const sourceModel = new Gtk.StringList();
        sourceModel.append('Claude Code credentials (auto-refresh)');
        sourceModel.append('Claude Desktop session');
        sourceModel.append('claude.ai web session');
        sourceRow.set_model(sourceModel);
        group.add(sourceRow);

        const sessionKeyRow = new Adw.PasswordEntryRow({
            title: 'claude.ai sessionKey',
            show_apply_button: true,
        });
        sessionKeyRow.set_text(settings.get_string('claude-session-key'));
        sessionKeyRow.connect('apply', () => {
            settings.set_string('claude-session-key', sessionKeyRow.get_text().trim());
        });
        group.add(sessionKeyRow);

        const orgRow = new Adw.EntryRow({
            title: 'Organization UUID (optional)',
            show_apply_button: true,
        });
        orgRow.set_text(settings.get_string('claude-web-org'));
        orgRow.connect('apply', () => {
            settings.set_string('claude-web-org', orgRow.get_text().trim());
        });
        group.add(orgRow);

        const hint = new Gtk.Label({
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        group.add(hint);

        const sync = () => {
            const index = Math.max(0,
                sources.indexOf(settings.get_string('claude-auth-source')));
            sourceRow.set_selected(index);
            sourceRow.set_subtitle(hints[index]);
            const web = sources[index] === 'web';
            sessionKeyRow.set_visible(web);
            orgRow.set_visible(web);
            hint.set_label(web
                ? 'The organization is picked automatically (the one with a ' +
                  'Claude plan); set its UUID only to choose another.'
                : '');
            hint.set_visible(web);
        };
        sync();

        sourceRow.connect('notify::selected', () => {
            const source = sources[sourceRow.get_selected()];
            if (source && source !== settings.get_string('claude-auth-source')) {
                settings.set_string('claude-auth-source', source);
            }
            sync();
        });
    }

    _buildZaiPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'GLM',
            icon_name: this._pageIcon('info-center-glm', 'utilities-system-monitor-symbolic'),
        });
        window.add(page);

        this._buildGeneralGroup(page, settings, 'zai-refresh-interval',
            'Configure how z.ai GLM Coding Plan usage is refreshed',
            'How often to refresh GLM usage data (in seconds)');

        const connectionGroup = new Adw.PreferencesGroup({
            title: 'Connection',
            description: 'Show your z.ai GLM Coding Plan 5-hour and weekly usage',
        });
        page.add(connectionGroup);

        const apiKeyRow = new Adw.PasswordEntryRow({
            title: 'API Key',
            show_apply_button: true,
        });
        apiKeyRow.set_text(settings.get_string('zai-api-key'));
        apiKeyRow.connect('apply', () => {
            settings.set_string('zai-api-key', apiKeyRow.get_text().trim());
        });
        connectionGroup.add(apiKeyRow);

        const apiKeyHint = new Gtk.Label({
            label: 'Create one at z.ai/manage-apikey/apikey-list (leave empty to ' +
                'disable). When set, GLM 5-hour and weekly usage appears in the ' +
                'panel next to Claude and in the dropdown.',
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(apiKeyHint);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Panel Display',
            description: 'How the GLM number is shown in the panel, independently ' +
                'of Claude',
        });
        page.add(displayGroup);

        const displayModeRow = new Adw.ComboRow({
            title: 'Display Mode',
            subtitle: 'Show GLM usage as text percentage, progress bar, or both',
        });

        const displayModeModel = new Gtk.StringList();
        displayModeModel.append('Text (percentage)');
        displayModeModel.append('Progress Bar');
        displayModeModel.append('Both');
        displayModeRow.set_model(displayModeModel);

        const modes = ['text', 'bar', 'both'];
        const currentMode = settings.get_string('zai-display-mode');
        displayModeRow.set_selected(Math.max(0, modes.indexOf(currentMode)));

        displayModeRow.connect('notify::selected', () => {
            settings.set_string('zai-display-mode', modes[displayModeRow.get_selected()]);
        });

        displayGroup.add(displayModeRow);

        const dropdownGroup = new Adw.PreferencesGroup({
            title: 'Dropdown',
            description: 'Configure how GLM usage is shown in the dropdown menu',
        });
        page.add(dropdownGroup);

        const compactRow = new Adw.SwitchRow({
            title: 'Compact View',
            subtitle: 'Show the 5-hour and weekly usage as one compact block ' +
                'instead of two separate sections',
        });
        settings.bind(
            'zai-compact-view',
            compactRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        dropdownGroup.add(compactRow);

        this._buildNotificationsGroup(page, settings, 'zai', 'GLM');
    }

    _buildOpenAiPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'OpenAI',
            icon_name: this._pageIcon('info-center-openai', 'utilities-system-monitor-symbolic'),
        });
        window.add(page);

        this._buildGeneralGroup(page, settings, 'openai-refresh-interval',
            'Configure how OpenAI (Codex) usage is refreshed',
            'How often to refresh OpenAI usage data (in seconds)');

        const connectionGroup = new Adw.PreferencesGroup({
            title: 'Connection',
            description: 'Show your OpenAI plan usage, read from the Codex CLI login',
        });
        page.add(connectionGroup);

        const enabledRow = new Adw.SwitchRow({
            title: 'Show OpenAI Usage',
            subtitle: 'Use the Codex CLI login on this machine — no API key needed',
        });
        settings.bind(
            'openai-enabled',
            enabledRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        connectionGroup.add(enabledRow);

        const enabledHint = new Gtk.Label({
            label: 'Requires a signed-in Codex CLI (run codex login; the token ' +
                'is read from auth.json in CODEX_HOME, by default ~/.codex). ' +
                'When on, your 5-hour and weekly usage appears in the panel ' +
                'next to Claude and in the dropdown. The token is only read — ' +
                'it is never modified, so the Codex CLI keeps managing it.',
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(enabledHint);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Panel Display',
            description: 'How the OpenAI number is shown in the panel, ' +
                'independently of Claude',
        });
        page.add(displayGroup);

        const displayModeRow = new Adw.ComboRow({
            title: 'Display Mode',
            subtitle: 'Show OpenAI usage as text percentage, progress bar, or both',
        });

        const displayModeModel = new Gtk.StringList();
        displayModeModel.append('Text (percentage)');
        displayModeModel.append('Progress Bar');
        displayModeModel.append('Both');
        displayModeRow.set_model(displayModeModel);

        const modes = ['text', 'bar', 'both'];
        const currentMode = settings.get_string('openai-display-mode');
        displayModeRow.set_selected(Math.max(0, modes.indexOf(currentMode)));

        displayModeRow.connect('notify::selected', () => {
            settings.set_string('openai-display-mode', modes[displayModeRow.get_selected()]);
        });

        displayGroup.add(displayModeRow);

        const dropdownGroup = new Adw.PreferencesGroup({
            title: 'Dropdown',
            description: 'Configure how OpenAI usage is shown in the dropdown menu',
        });
        page.add(dropdownGroup);

        const compactRow = new Adw.SwitchRow({
            title: 'Compact View',
            subtitle: 'Show the 5-hour and weekly usage as one compact block ' +
                'instead of two separate sections',
        });
        settings.bind(
            'openai-compact-view',
            compactRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        dropdownGroup.add(compactRow);

        this._buildNotificationsGroup(page, settings, 'openai', 'OpenAI');
    }

    _buildRedminePage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'Redmine',
            icon_name: this._pageIcon('info-center-redmine', 'network-server-symbolic'),
        });
        window.add(page);

        const generalGroup = this._buildGeneralGroup(page, settings, 'redmine-refresh-interval',
            'Configure how Redmine data is refreshed and listed',
            'How often to refresh Redmine data (in seconds)');
        this._addMaxTasksRow(generalGroup, settings, 'redmine-max-tasks', 'Redmine');

        const serversGroup = new Adw.PreferencesGroup({
            title: 'Servers',
            description: 'Every server has its own connection, projects, task ' +
                'statuses and hourly rate, set below for the selected one',
        });
        page.add(serversGroup);

        const buttons = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
        const addButton = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Add server',
            css_classes: ['flat'],
        });
        const removeButton = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: 'Remove the selected server',
            css_classes: ['flat'],
        });
        buttons.append(addButton);
        buttons.append(removeButton);
        serversGroup.set_header_suffix(buttons);

        const serverRow = new Adw.ComboRow({title: 'Selected Server'});
        serversGroup.add(serverRow);
        const emptyRow = new Adw.ActionRow({
            title: 'No servers yet',
            subtitle: 'Add one with the + button',
        });
        serversGroup.add(emptyRow);

        // The selected server's settings, with the groups editing them; replaced
        // as a whole when another server is selected.
        let current = null;

        const label = (server) => serverName(server) || 'New server';

        const showServer = (id) => {
            if (current) {
                current.cancellable.cancel();
                current.groups.forEach(group => page.remove(group));
                current = null;
            }
            if (!id) {
                return;
            }
            const server = openServer(settings, this.path, id);
            const groups = [];
            const cancellable = new Gio.Cancellable();
            // Stands in for the page, recording the groups added to it.
            const container = {
                add: group => {
                    page.add(group);
                    groups.push(group);
                },
            };
            const autoFetch = this._buildRedmineServerGroups(
                container, server, cancellable, () => syncServers(id));
            current = {id, server, groups, cancellable, autoFetch};
            if (page.get_mapped()) {
                autoFetch();
            }
        };

        // Rebuild the selector from the stored list and select `id` (or the
        // first server). Replacing the model moves the selection around, so the
        // selection handler is muted meanwhile.
        let syncing = false;
        const syncServers = (id) => {
            const ids = serverIds(settings);
            const names = ids.map(i => label(openServer(settings, this.path, i)));
            const index = Math.max(0, ids.indexOf(id));

            syncing = true;
            serverRow.set_model(Gtk.StringList.new(names));
            if (ids.length > 0) {
                serverRow.set_selected(index);
            }
            syncing = false;

            serverRow.set_visible(ids.length > 0);
            emptyRow.set_visible(ids.length === 0);
            removeButton.set_sensitive(ids.length > 0);

            if (current?.id !== ids[index]) {
                showServer(ids[index]);
            }
        };

        serverRow.connect('notify::selected', () => {
            if (!syncing) {
                showServer(serverIds(settings)[serverRow.get_selected()]);
            }
        });
        addButton.connect('clicked', () => syncServers(addServer(settings)));
        removeButton.connect('clicked', () => {
            const {id, server} = current;
            const dialog = new Adw.AlertDialog({
                heading: `Remove ${label(server)}?`,
                body: 'Its URL, API key, project selection and hourly rate will ' +
                    'be deleted. Nothing changes on the Redmine server.',
            });
            dialog.add_response('cancel', 'Cancel');
            dialog.add_response('remove', 'Remove');
            dialog.set_response_appearance('remove', Adw.ResponseAppearance.DESTRUCTIVE);
            dialog.connect('response', (_dialog, response) => {
                if (response === 'remove') {
                    // Tear the groups down first, so no pending fetch or bound
                    // row writes into the settings being wiped.
                    showServer(null);
                    removeServer(settings, this.path, id);
                    syncServers(null);
                }
            });
            dialog.present(window);
        });

        syncServers(null);

        // Auto-fetch when the tab becomes visible.
        page.connect('map', () => current?.autoFetch());
    }

    // The groups editing one Redmine server. `settings` is that server's own
    // settings object; `cancellable` is cancelled when the groups are replaced.
    // Returns a function that fetches the projects and statuses if the server
    // has a URL and an API key.
    _buildRedmineServerGroups(page, settings, cancellable, onNameChanged) {
        const connectionGroup = new Adw.PreferencesGroup({
            title: 'Connection',
            description: 'Configure access to your Redmine server',
        });
        page.add(connectionGroup);

        const nameRow = new Adw.EntryRow({
            title: 'Name (optional, shown in the section titles)',
            show_apply_button: true,
        });
        nameRow.set_text(settings.get_string('redmine-name'));
        nameRow.connect('apply', () => {
            settings.set_string('redmine-name', nameRow.get_text().trim());
            onNameChanged();
        });
        connectionGroup.add(nameRow);

        const urlRow = new Adw.EntryRow({
            title: 'Server URL',
            show_apply_button: true,
        });
        urlRow.set_text(settings.get_string('redmine-url'));
        urlRow.connect('apply', () => {
            settings.set_string('redmine-url', urlRow.get_text().trim());
            // An unnamed server is listed by its host.
            onNameChanged();
        });
        connectionGroup.add(urlRow);

        const urlHint = new Gtk.Label({
            label: 'Example: https://redmine.example.com (leave empty to disable)',
            xalign: 0,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(urlHint);

        const apiKeyRow = new Adw.PasswordEntryRow({
            title: 'API Key',
            show_apply_button: true,
        });
        apiKeyRow.set_text(settings.get_string('redmine-api-key'));
        apiKeyRow.connect('apply', () => {
            settings.set_string('redmine-api-key', apiKeyRow.get_text().trim());
        });
        connectionGroup.add(apiKeyRow);

        const apiKeyHint = new Gtk.Label({
            label: 'Found in Redmine under My account → API access key',
            xalign: 0,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(apiKeyHint);

        const fetchButton = new Gtk.Button({
            label: 'Fetch projects',
            css_classes: ['suggested-action'],
            halign: Gtk.Align.START,
            margin_start: 12,
            margin_top: 8,
            margin_bottom: 4,
        });
        connectionGroup.add(fetchButton);

        const statusLabel = new Gtk.Label({
            xalign: 0,
            visible: false,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(statusLabel);

        const projectsGroup = new Adw.PreferencesGroup({
            title: 'Projects',
            description: 'Select the projects to fetch data from',
        });
        page.add(projectsGroup);

        const allProjectTasksRow = new Adw.SwitchRow({
            title: 'Show tasks from all projects',
            subtitle: 'Today and Tomorrow sections ignore the selection above ' +
                '(monthly totals still follow it)',
        });
        settings.bind(
            'redmine-tasks-all-projects',
            allProjectTasksRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        projectsGroup.add(allProjectTasksRow);

        // Rows currently shown in projectsGroup, so we can clear them on re-fetch.
        const projectRows = [];

        const statusesGroup = new Adw.PreferencesGroup({
            title: 'Task statuses',
            description: 'Select which issue statuses count for the Today and ' +
                'Tomorrow sections (none selected means all statuses count)',
        });
        page.add(statusesGroup);

        // Rows currently shown in statusesGroup, so we can clear them on re-fetch.
        const statusRows = [];

        this._buildEarningsGroup(page, settings, 'redmine',
            'logged time', 'monthly time');

        const fetchAll = () => {
            this._fetchProjects(
                settings, projectsGroup, projectRows, statusLabel, fetchButton, cancellable);
            this._fetchStatuses(settings, statusesGroup, statusRows, cancellable);
        };

        fetchButton.connect('clicked', fetchAll);

        return () => {
            const haveUrl = settings.get_string('redmine-url').trim() !== '';
            const haveKey = settings.get_string('redmine-api-key').trim() !== '';
            if (haveUrl && haveKey) {
                fetchAll();
            }
        };
    }

    _buildClickUpPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'ClickUp',
            icon_name: this._pageIcon('info-center-clickup', 'view-list-bullet-symbolic'),
        });
        window.add(page);

        const generalGroup = this._buildGeneralGroup(page, settings, 'clickup-refresh-interval',
            'Configure how ClickUp data is refreshed and listed',
            'How often to refresh ClickUp data (in seconds)');
        this._addMaxTasksRow(generalGroup, settings, 'clickup-max-tasks', 'ClickUp');

        const connectionGroup = new Adw.PreferencesGroup({
            title: 'Connection',
            description: 'Show your open ClickUp tasks in Today and Tomorrow sections',
        });
        page.add(connectionGroup);

        const tokenRow = new Adw.PasswordEntryRow({
            title: 'API Token',
            show_apply_button: true,
        });
        tokenRow.set_text(settings.get_string('clickup-api-token'));
        tokenRow.connect('apply', () => {
            settings.set_string('clickup-api-token', tokenRow.get_text().trim());
        });
        connectionGroup.add(tokenRow);

        const tokenHint = new Gtk.Label({
            label: 'Find it in ClickUp under Settings → Integrations & ' +
                'ClickApps → ClickUp API (starts with pk_; leave empty to ' +
                'disable). Tasks assigned to you in every Workspace the token ' +
                'can access are shown.',
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(tokenHint);
    }

    _buildHubstaffPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'Hubstaff',
            icon_name: this._pageIcon('info-center-hubstaff', 'preferences-desktop-time-symbolic'),
        });
        window.add(page);

        this._buildGeneralGroup(page, settings, 'hubstaff-refresh-interval',
            'Configure how Hubstaff data is refreshed',
            'How often to refresh Hubstaff data (in seconds)');

        const connectionGroup = new Adw.PreferencesGroup({
            title: 'Connection',
            description: 'Authenticate with the Hubstaff API',
        });
        page.add(connectionGroup);

        const tokenRow = new Adw.PasswordEntryRow({
            title: 'Personal Access Token',
            show_apply_button: true,
        });
        // Show the seed PAT, not the rotated token — that is the value the user
        // pasted and recognizes.
        tokenRow.set_text(settings.get_string('hubstaff-personal-access-token'));
        tokenRow.connect('apply', () => {
            const token = tokenRow.get_text().trim();
            const prev = settings.get_string('hubstaff-personal-access-token');
            // A new seed invalidates any rotated/cached token from the old one;
            // clear them first so the next refresh exchanges with the new PAT.
            // These keys are not watched in extension.js, so only the seed write
            // below triggers a refresh.
            settings.set_string('hubstaff-refresh-token', '');
            settings.set_string('hubstaff-access-token', '');
            settings.set_int64('hubstaff-token-expires-at', 0);
            // Re-applying the SAME PAT (e.g. to recover from an auth error) would
            // write an identical value, which dconf suppresses — no 'changed'
            // signal, so extension.js never re-runs the refresh. Force a value
            // transition by clearing the seed to '' first so the write below
            // always re-triggers.
            if (prev === token) {
                settings.set_string('hubstaff-personal-access-token', '');
            }
            settings.set_string('hubstaff-personal-access-token', token);
        });
        connectionGroup.add(tokenRow);

        const tokenHint = new Gtk.Label({
            label: 'Create one at developer.hubstaff.com → Personal access ' +
                'tokens, with the hubstaff:read scope (leave empty to disable). ' +
                'The token is a long-lived refresh token; the extension rotates ' +
                'it automatically.',
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        connectionGroup.add(tokenHint);

        this._buildEarningsGroup(page, settings, 'hubstaff',
            'tracked time', 'tracked time');
    }

    _buildGoalPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'Goal',
            icon_name: 'starred-symbolic',
        });
        window.add(page);

        const goalGroup = new Adw.PreferencesGroup({
            title: 'Monthly Income Goal',
            description: 'Track whether this month\'s Redmine + Hubstaff earnings ' +
                'are on pace for your goal',
        });
        page.add(goalGroup);

        const goalRow = new Adw.SpinRow({
            title: 'Monthly Goal',
            subtitle: 'Target earnings for the month (set 0 to hide the goal)',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 1000000000,
                step_increment: 10000,
                page_increment: 100000,
                value: settings.get_double('goal-monthly-income'),
            }),
        });
        settings.bind(
            'goal-monthly-income',
            goalRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        goalGroup.add(goalRow);

        const currencyRow = new Adw.EntryRow({
            title: 'Currency',
        });
        currencyRow.set_text(settings.get_string('goal-currency'));
        currencyRow.connect('changed', () => {
            settings.set_string('goal-currency', currencyRow.get_text().trim());
        });
        goalGroup.add(currencyRow);

        const decimalsRow = new Adw.SpinRow({
            title: 'Decimal Places',
            subtitle: 'How many decimals to round amounts to. Negative rounds ' +
                'to higher values (e.g. -3 rounds to the nearest 1000)',
            adjustment: new Gtk.Adjustment({
                lower: -6,
                upper: 6,
                step_increment: 1,
                page_increment: 1,
                value: settings.get_int('goal-currency-decimals'),
            }),
        });
        settings.bind(
            'goal-currency-decimals',
            decimalsRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        goalGroup.add(decimalsRow);

        const toleranceRow = new Adw.SpinRow({
            title: 'On-Pace Tolerance',
            subtitle: 'How many percent below or above today\'s pace still ' +
                'counts as on pace (green)',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 50,
                step_increment: 1,
                page_increment: 5,
                value: settings.get_int('goal-tolerance'),
            }),
        });
        settings.bind(
            'goal-tolerance',
            toleranceRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        goalGroup.add(toleranceRow);

        const goalHint = new Gtk.Label({
            label: 'Earnings come from the hourly rates set for each Redmine ' +
                'server and for Hubstaff and are summed without conversion, so ' +
                'use the same currency everywhere. ' +
                'The bar\'s center means exactly on pace for today (e.g. a ' +
                '900 000 goal on day 10 of 30 expects 300 000): yellow and left ' +
                'of center when behind, green around the center, blue and right ' +
                'of center when ahead.',
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12,
            margin_top: 4,
        });
        goalGroup.add(goalHint);
    }

    // GET a Redmine JSON endpoint; calls onResult(error, data) exactly once —
    // or never, if `cancellable` is cancelled first (the widgets are gone then).
    // Soup.Message.new returns null for an unparseable URL (e.g. one entered
    // without a scheme) — surfaced as an error instead of the null deref
    // throwing out of the caller mid-way.
    _redmineGet(url, apiKey, cancellable, onResult) {
        const message = Soup.Message.new('GET', url);
        if (!message) {
            onResult(new Error('invalid server URL'), null);
            return;
        }
        message.request_headers.append('X-Redmine-API-Key', apiKey);

        this._prefsSession().send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (sess, result) => {
                if (cancellable.is_cancelled()) {
                    return;
                }
                try {
                    const bytes = sess.send_and_read_finish(result);

                    if (message.status_code !== 200) {
                        onResult(new Error(`HTTP ${message.status_code}`), null);
                        return;
                    }

                    const decoder = new TextDecoder('utf-8');
                    onResult(null, JSON.parse(decoder.decode(bytes.get_data())));
                } catch (e) {
                    onResult(e, null);
                }
            }
        );
    }

    // Replace `rows` in `group` with one checkbox row per {id, name} item,
    // each toggling its id in the string-array key `settingsKey`.
    _populateCheckRows(settings, group, rows, items, settingsKey) {
        for (const row of rows) {
            group.remove(row);
        }
        rows.length = 0;

        const selected = new Set(settings.get_strv(settingsKey));
        for (const {id, name} of items) {
            const row = new Adw.ActionRow({ title: name });
            const check = new Gtk.CheckButton({
                active: selected.has(id),
                valign: Gtk.Align.CENTER,
            });
            check.connect('toggled', () => {
                const current = new Set(settings.get_strv(settingsKey));
                if (check.get_active()) {
                    current.add(id);
                } else {
                    current.delete(id);
                }
                settings.set_strv(settingsKey, [...current]);
            });
            row.add_prefix(check);
            row.set_activatable_widget(check);

            group.add(row);
            rows.push(row);
        }
    }

    _fetchStatuses(settings, statusesGroup, statusRows, cancellable) {
        const baseUrl = settings.get_string('redmine-url').trim().replace(/\/+$/, '');
        const apiKey = settings.get_string('redmine-api-key').trim();

        if (!baseUrl || !apiKey) {
            return;
        }

        this._redmineGet(`${baseUrl}/issue_statuses.json`, apiKey, cancellable, (error, data) => {
            // Statuses are optional; surface nothing on failure.
            if (error) {
                return;
            }

            const statuses = data.issue_statuses ?? [];
            if (statuses.length === 0) {
                return;
            }

            this._populateCheckRows(
                settings, statusesGroup, statusRows,
                statuses.map(s => ({id: String(s.id), name: s.name})),
                'redmine-statuses'
            );
        });
    }

    _fetchProjects(settings, projectsGroup, projectRows, statusLabel, fetchButton, cancellable) {
        const baseUrl = settings.get_string('redmine-url').trim().replace(/\/+$/, '');
        const apiKey = settings.get_string('redmine-api-key').trim();

        const setStatus = (text) => {
            statusLabel.set_text(text);
            statusLabel.visible = true;
        };

        if (!baseUrl || !apiKey) {
            setStatus('Set the Server URL and API Key first (use the apply buttons).');
            return;
        }

        fetchButton.set_sensitive(false);
        setStatus('Fetching projects…');

        this._redmineGet(`${baseUrl}/projects.json?limit=100`, apiKey, cancellable, (error, data) => {
            fetchButton.set_sensitive(true);

            if (error) {
                setStatus(`Error: ${error.message}`);
                return;
            }

            const projects = data.projects ?? [];
            if (projects.length === 0) {
                setStatus('No projects found.');
                return;
            }

            // Cache id→name so the panel can label projects before its own
            // fetch returns.
            const nameMap = {};
            for (const project of projects) {
                nameMap[String(project.id)] = project.name;
            }
            settings.set_value(
                'redmine-project-names',
                new GLib.Variant('a{ss}', nameMap)
            );

            this._populateCheckRows(
                settings, projectsGroup, projectRows,
                projects.map(p => ({id: String(p.id), name: p.name})),
                'redmine-projects'
            );

            setStatus(`Loaded ${projects.length} project(s).`);
        });
    }
}
