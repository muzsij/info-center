import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The configured Redmine servers, shared by the Shell side and prefs.js (so
// only Gio/GLib may be imported here — no St, no Gtk).
//
// `redmine-servers` in the main settings lists the server IDs; each server's own
// keys (URL, API key, projects, rate, …) live in a relocatable schema at
// <main path>redmine/<id>/.

const SERVER_SCHEMA = 'org.gnome.shell.extensions.info-center.redmine-server';

// ID of the server created from the legacy single-server keys. Fixed, so the
// Shell and the prefs process migrating at the same time end up with one entry.
const MIGRATED_ID = 'default';

// Per-server keys that used to live in the main schema under the same name.
const LEGACY_KEYS = [
    'redmine-url',
    'redmine-api-key',
    'redmine-projects',
    'redmine-project-names',
    'redmine-statuses',
    'redmine-hourly-rate',
    'redmine-currency',
    'redmine-currency-decimals',
    'redmine-tasks-all-projects',
];

// Extension.getSettings() can't open a relocatable schema (it passes no path,
// which aborts the process), so look the schema up the same way and add one.
function serverSchema(extensionPath) {
    const dir = GLib.build_filenamev([extensionPath, 'schemas']);
    let source = Gio.SettingsSchemaSource.get_default();
    if (GLib.file_test(dir, GLib.FileTest.IS_DIR)) {
        source = Gio.SettingsSchemaSource.new_from_directory(dir, source, false);
    }
    const schema = source.lookup(SERVER_SCHEMA, true);
    if (!schema) {
        throw new Error(`Schema ${SERVER_SCHEMA} not found; recompile the schemas`);
    }
    return schema;
}

export function serverIds(settings) {
    return settings.get_strv('redmine-servers');
}

export function openServer(settings, extensionPath, id) {
    return new Gio.Settings({
        settings_schema: serverSchema(extensionPath),
        path: `${settings.path}redmine/${id}/`,
    });
}

export function addServer(settings) {
    const id = GLib.uuid_string_random();
    settings.set_strv('redmine-servers', [...serverIds(settings), id]);
    return id;
}

// Drop the server from the list, then wipe its keys so no API key is left behind.
export function removeServer(settings, extensionPath, id) {
    settings.set_strv('redmine-servers', serverIds(settings).filter(i => i !== id));
    const server = openServer(settings, extensionPath, id);
    for (const key of server.settings_schema.list_keys()) {
        server.reset(key);
    }
}

// The server's display name: the configured one, else the URL's host, else ''.
export function serverName(server) {
    const name = server.get_string('redmine-name').trim();
    if (name) {
        return name;
    }
    const url = server.get_string('redmine-url').trim();
    return url.replace(/^[a-z]+:\/\//i, '').split('/')[0];
}

// Move a pre-multi-server configuration into a server entry. The legacy keys are
// reset afterwards: otherwise removing the last server would bring it back.
export function migrateLegacyServer(settings, extensionPath) {
    const configured = settings.get_string('redmine-url') !== '' ||
        settings.get_string('redmine-api-key') !== '';
    if (serverIds(settings).length > 0 || !configured) {
        return;
    }

    const server = openServer(settings, extensionPath, MIGRATED_ID);
    for (const key of LEGACY_KEYS) {
        const value = settings.get_user_value(key);
        if (value) {
            server.set_value(key, value);
        }
    }
    settings.set_strv('redmine-servers', [MIGRATED_ID]);

    for (const key of LEGACY_KEYS) {
        settings.reset(key);
    }
}
