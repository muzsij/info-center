import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    buildUsageSection,
    buildCompactUsageSection,
    buildCompactWindow,
    applyBarWidth,
    updateProgressBar,
    updatePanelProgressBar,
    formatClock,
    formatResetLine,
    titleWithPlan,
    formatPlanName,
} from '../shared/usageSection.js';
import {isUsageReset, notifyUsageReset} from '../shared/notifications.js';

const API_URL = 'https://api.anthropic.com/api/oauth/usage';

// Claude Code's own OAuth client: the token endpoint and public client id it
// refreshes .credentials.json with (lifted from the CLI bundle). Used only by
// the 'credentials' source, once the on-disk access token has expired.
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

// The CLI binary Claude Desktop bundles and spawns per Code session, e.g.
// ~/.config/Claude/claude-code/2.1.295/<hash>/claude. Desktop hands each one
// its OAuth token in CLAUDE_CODE_OAUTH_TOKEN instead of writing the
// credentials file, so the 'desktop' source reads it from /proc/<pid>/environ.
const DESKTOP_CLI_PATTERN = /^\S*\/claude-code\/[^/\s]+\/[^/\s]+\/claude(\s|$)/;
const DESKTOP_TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN=';

// claude.ai's own web API, authenticated by the browser's sessionKey cookie.
// Cloudflare answers libsoup's default User-Agent with a challenge page, so the
// 'web' source sends a browser one (with it, even a bad cookie gets JSON back).
const WEB_API_URL = 'https://claude.ai/api';
const WEB_USER_AGENT =
    'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';

// Build the plan tag shown in the section titles from the two credential
// fields: subscriptionType ("max") gives the name, and rateLimitTier
// ("default_claude_max_5x") contributes the trailing multiplier → "Max 5x".
function formatClaudePlan(subscriptionType, rateLimitTier) {
    const name = formatPlanName(subscriptionType);
    if (!name) {
        return '';
    }
    const multiplier = typeof rateLimitTier === 'string'
        ? rateLimitTier.match(/(\d+x)$/)
        : null;
    return multiplier ? `${name} ${multiplier[1]}` : name;
}

// Plan tag for the 'web' source, from the claude.ai organization object: its
// capabilities name the plan ("claude_max") and rate_limit_tier carries the
// multiplier, the same tier string the credentials file stores.
function formatWebPlan(org) {
    const caps = Array.isArray(org?.capabilities) ? org.capabilities : [];
    const plan = caps.find(c => typeof c === 'string' && c.startsWith('claude_'));
    return formatClaudePlan(plan?.slice('claude_'.length), org?.rate_limit_tier);
}

// Pick the claude.ai organization whose usage to show: the configured one if
// set, else the one carrying a Claude plan (a personal org next to a team one
// has none), else the first.
function pickWebOrg(orgs, wanted) {
    if (!Array.isArray(orgs) || orgs.length === 0) {
        return null;
    }
    if (wanted) {
        return orgs.find(o => o?.uuid === wanted) ?? null;
    }
    return orgs.find(o => formatWebPlan(o)) ?? orgs[0];
}

// When a token is stale (expired, or rejected with 401) and the source can't
// fix it right away — the refresh-token exchange failed, Claude Desktop hasn't
// spawned a session with a fresh token yet — we re-read it on a short one-shot
// timer so a new one is picked up quickly instead of waiting for the full
// refresh-interval, and cap how many times we retry so a genuinely dead token
// doesn't hammer the API.
const AUTH_RETRY_SECONDS = 20;
const MAX_AUTH_RETRIES = 9;

// Title/tag for the model-scoped weekly limit section. The API scopes the limit
// to a model by display name ("Fable" for Fable 5); brand the known one with
// its product name, and fall back to the raw name so a future scoped model
// still gets a sensible label instead of a wrong hardcoded one.
function scopedWeeklyTitle(name, compact) {
    if (compact) {
        return `${name} - 7 day`;
    }
    return name === 'Fable' ? 'Fable 5 - Weekly' : `${name} - Weekly`;
}

// Pick the model-scoped weekly limit out of the response's generic `limits[]`
// array (kind=weekly_scoped with a model scope). Returns null when absent —
// the API may stop serving it at any time, and the section hides with it.
function findScopedWeekly(data) {
    if (!Array.isArray(data.limits)) {
        return null;
    }
    return data.limits.find(l =>
        l?.kind === 'weekly_scoped' &&
        typeof l?.percent === 'number' &&
        l?.scope?.model?.display_name) ?? null;
}

// Failures that say nothing about the token or the account — no response (0),
// rate limiting, a server error, or a 200 whose body isn't JSON — so the last
// good reading is still worth showing.
function isTransientStatus(status) {
    return status === 0 || status === 200 || status === 429 || status >= 500;
}

// Owns the Claude usage menu sections and drives the panel label / progress
// bar. The panel widgets are created by the indicator (they live in the panel
// box and their visibility is governed by the display mode) and handed in here.
// The session is read through a getter so proxy recreation in the indicator is
// always reflected on the next fetch.
export class ClaudeUsage {
    constructor(settings, getSession, panelLabel, panelProgressBar, extensionPath) {
        this._settings = settings;
        this._getSession = getSession;
        this._label = panelLabel;
        this._panelProgressBar = panelProgressBar;
        this._iconPath = GLib.build_filenamev([
            extensionPath, 'icons', 'info-center-claude.svg']);
        this._retryTimerId = null;
        this._authRetries = 0;
        this._hasData = false;
        // When the reading on screen was fetched, and its windows' reset
        // moments — kept so the countdowns can be recomputed between fetches.
        this._fetchedAt = null;
        this._resets = {};
        // Last successfully-read 5-hour percentage, used to detect a reset (a
        // downward crossing of the notify threshold). Null until the first good
        // fetch so start-up doesn't fire a spurious reset notification.
        this._lastFivePct = null;
        this._cancellable = null;
        // 'credentials' source: our last token exchange result, kept in memory
        // so a failed write-back can't lose the rotated refresh token; the
        // exchange runs under its own cancellable (only destroy() cancels it)
        // since the old refresh token is dead once the request lands.
        this._oauth = null;
        this._exchanging = false;
        this._tokenCancellable = null;
        this._deadRefreshToken = null;
        this._forceExchange = false;
        this._exchangedAfter401 = false;
        // 'web' source: the organization resolved for the current sessionKey.
        this._webOrg = null;
        this._webOrgKey = '';
        this._menu = null;
        this._openStateId = 0;
        this._reapplyId = 0;
        this._plan = '';
        this._compact = false;
        this._titles = [];
        this._notesItem = null;
    }

    destroy() {
        this._clearRetry();
        if (this._reapplyId) {
            GLib.source_remove(this._reapplyId);
            this._reapplyId = 0;
        }
        if (this._menu && this._openStateId) {
            this._menu.disconnect(this._openStateId);
        }
        this._openStateId = 0;
        this._menu = null;
        // Cancel any in-flight credential read / usage fetch so its callback
        // doesn't fire set_text on widgets super.destroy() is about to dispose.
        this._cancellable?.cancel();
        this._cancellable = null;
        this._tokenCancellable?.cancel();
        this._tokenCancellable = null;
    }

    // The auth source changed (or its key/org): forget per-source state so the
    // new source starts with a fresh retry budget and no stale organization.
    resetSource() {
        this._clearRetry();
        this._authRetries = 0;
        this._webOrg = null;
        this._webOrgKey = '';
        // The reading on screen may belong to another account: don't keep
        // showing it if the new source's first fetch fails.
        this._hasData = false;
        this._resets = {};
        this.refresh();
    }

    _clearRetry() {
        if (this._retryTimerId) {
            GLib.source_remove(this._retryTimerId);
            this._retryTimerId = null;
        }
    }

    // Re-read credentials after a short delay so a freshly refreshed token is
    // picked up without waiting for the next regular timer tick. One-shot and
    // self-guarding so overlapping triggers don't stack timers.
    _scheduleRetry() {
        if (this._retryTimerId) {
            return;
        }
        this._retryTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            AUTH_RETRY_SECONDS,
            () => {
                this._retryTimerId = null;
                this.refresh();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    // Hard "no data" state: set the panel label and both dropdown percent
    // labels, and clear the bars and reset labels too — whatever was on screen
    // is no longer valid, and a stale bar fill contradicting the error text
    // would be misleading.
    _setMessage(label, fiveHour, sevenDay) {
        this._hasData = false;
        this._label.remove_style_class_name('info-center-refreshing');
        this._label.set_text(label);
        this._fiveHourPercent.set_text(fiveHour);
        this._sevenDayPercent.set_text(sevenDay);
        this._resets = {};
        this._renderResets();
        updatePanelProgressBar(this._panelProgressBar, 0);
        updateProgressBar(this._fiveHourProgressBar, this._fiveHourProgressBg, 0);
        updateProgressBar(this._sevenDayProgressBar, this._sevenDayProgressBg, 0);
        // The scoped weekly and extra usage readings are no longer valid either.
        this._setScopedVisible(false);
        this._setNotes('', '');
    }

    // A failed fetch that says nothing about the account (see
    // isTransientStatus): keep the last good reading, dimmed and labelled with
    // its age. The next regular tick retries. Without a reading, a hard error.
    _handleTransientError(detail) {
        if (this._hasData) {
            this._showStale(detail);
        } else {
            this._setMessage('Error', detail, '—');
        }
    }

    // Mark the reading on screen as not current: dim the always-visible panel
    // number and say why, and how old the data is, in the dropdown. The reset
    // countdowns stay, since the reset moments themselves are still right.
    _showStale(reason) {
        this._label.add_style_class_name('info-center-refreshing');
        this._setNotes(
            `${reason} · data from ${formatClock(this._fetchedAt)}`);
    }

    // Set the status / extra usage lines under the Claude sections; an empty
    // string hides a line, and undefined leaves it as it is.
    _setNotes(status, extra) {
        if (status !== undefined) {
            this._statusLabel.set_text(status);
            this._statusLabel.visible = status !== '';
        }
        if (extra !== undefined) {
            this._extraLabel.set_text(extra);
            this._extraLabel.visible = extra !== '';
        }
        if (this._notesItem) {
            this._notesItem.visible =
                this._statusLabel.visible || this._extraLabel.visible;
        }
    }

    // Write the reset lines from the stored reset moments. Also called when the
    // menu opens, so the countdowns are right however old the last fetch is.
    _renderResets() {
        this._fiveHourResetLabel.set_text(formatResetLine(this._resets.five));
        this._sevenDayResetLabel.set_text(formatResetLine(this._resets.seven));
        this._scopedResetLabel.set_text(formatResetLine(this._resets.scoped));
    }

    // Soft state for a stale/refreshing token: keep the last good percentages
    // on screen if we have them — but flag that we're re-checking, so frozen
    // numbers aren't silently presented as current.
    // Otherwise show a neutral placeholder rather than a scary "Error".
    _showRefreshing() {
        if (this._hasData) {
            this._showStale('Refreshing…');
            return;
        }
        this._label.set_text('…');
        this._fiveHourPercent.set_text('Refreshing…');
        this._sevenDayPercent.set_text('—');
    }

    // Enter the stale-token state, shared by the expired-on-disk and HTTP 401
    // paths. We poll for a refreshed token on a short timer, counting one retry
    // per scheduled round — not per call, since both the main timer and the
    // retry timer land here — and give up after MAX_AUTH_RETRIES so a genuinely
    // dead token stops polling (the file read and the API alike). `detail` is
    // the message shown once the retries are exhausted.
    _handleStaleToken(detail) {
        // A retry round is already pending: the stale state is being handled,
        // so don't double-count it against the budget or stack another timer.
        if (this._retryTimerId) {
            this._showRefreshing();
            return;
        }
        if (this._authRetries >= MAX_AUTH_RETRIES) {
            this._setMessage('Error', detail, '—');
            return;
        }
        this._authRetries++;
        this._showRefreshing();
        this._scheduleRetry();
    }

    buildMenu(menu) {
        this._menu = menu;
        // Recompute both bar fills every time the menu opens. notify::width on
        // the bg only fires when the allocated width *changes*, so it misses the
        // common case where a background (menu-closed) refresh computed the fill
        // against a not-yet-allocated bg (width 0) and a later open reuses the
        // same allocation — which left a real percentage rendering as an empty
        // bar. Deferred to idle so the just-opened menu has been allocated and
        // bg.get_width() reflects the real width.
        this._openStateId = menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                this._renderResets();
                this._reapplyBars();
            }
        });

        // Compact: one "Claude" block with both windows. Otherwise two separate
        // sections split by a separator. Either way the same widget fields are
        // populated, so the render code below is layout-agnostic.
        this._compact = this._settings.get_boolean('claude-compact-view');

        if (this._compact) {
            const compact = buildCompactUsageSection(
                menu, 'Claude', '5 hour', '7-day', this._iconPath);
            this._fiveHourPercent = compact.five.percent;
            this._fiveHourProgressBar = compact.five.bar;
            this._fiveHourProgressBg = compact.five.bg;
            this._fiveHourResetLabel = compact.five.resetLabel;
            this._sevenDayPercent = compact.weekly.percent;
            this._sevenDayProgressBar = compact.weekly.bar;
            this._sevenDayProgressBg = compact.weekly.bg;
            this._sevenDayResetLabel = compact.weekly.resetLabel;

            // Model-scoped weekly window (e.g. Fable 5), appended to the same
            // compact block. Hidden until the API actually reports one.
            const scoped = buildCompactWindow(
                compact.box, scopedWeeklyTitle('Fable', true));
            this._scopedPercent = scoped.percent;
            this._scopedProgressBar = scoped.bar;
            this._scopedProgressBg = scoped.bg;
            this._scopedResetLabel = scoped.resetLabel;
            this._scopedTitleLabel = scoped.tagLabel;
            this._scopedActors = [scoped.barRow, scoped.resetRow];
            this._setScopedVisible(false);
            this._buildNotes(compact.box);

            this._titles = [{ label: compact.titleLabel, base: 'Claude' }];
            this._applyPlan();
            return;
        }

        const five = buildUsageSection(menu, 'Claude 5-Hour Usage', this._iconPath);
        this._fiveHourPercent = five.percent;
        this._fiveHourProgressBar = five.bar;
        this._fiveHourProgressBg = five.bg;
        this._fiveHourResetLabel = five.resetLabel;

        const separator = new PopupMenu.PopupSeparatorMenuItem();
        separator.add_style_class_name('info-center-separator');
        menu.addMenuItem(separator);

        const seven = buildUsageSection(menu, 'Claude 7-Day Usage', this._iconPath);
        this._sevenDayPercent = seven.percent;
        this._sevenDayProgressBar = seven.bar;
        this._sevenDayProgressBg = seven.bg;
        this._sevenDayResetLabel = seven.resetLabel;

        // Model-scoped weekly section (e.g. Fable 5), with its own separator.
        // Hidden until the API actually reports one.
        const scopedSeparator = new PopupMenu.PopupSeparatorMenuItem();
        scopedSeparator.add_style_class_name('info-center-separator');
        menu.addMenuItem(scopedSeparator);

        const scoped = buildUsageSection(
            menu, scopedWeeklyTitle('Fable', false), this._iconPath);
        this._scopedPercent = scoped.percent;
        this._scopedProgressBar = scoped.bar;
        this._scopedProgressBg = scoped.bg;
        this._scopedResetLabel = scoped.resetLabel;
        this._scopedTitleLabel = scoped.titleLabel;
        this._scopedActors = [scopedSeparator, scoped.item];
        this._setScopedVisible(false);

        const notesBox = new St.BoxLayout({
            style_class: 'info-center-usage-section',
            vertical: true,
        });
        this._notesItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        this._notesItem.add_child(notesBox);
        menu.addMenuItem(this._notesItem);
        this._buildNotes(notesBox);

        this._titles = [
            { label: five.titleLabel, base: 'Claude 5-Hour Usage' },
            { label: seven.titleLabel, base: 'Claude 7-Day Usage' },
        ];
        this._applyPlan();
    }

    // The two optional lines closing the Claude block, both hidden until there
    // is something to say: extra usage, and why the data isn't current.
    _buildNotes(box) {
        this._extraLabel = new St.Label({style_class: 'info-center-reset-label'});
        this._statusLabel = new St.Label({style_class: 'info-center-reset-label'});
        box.add_child(this._extraLabel);
        box.add_child(this._statusLabel);
        this._setNotes('', '');
    }

    // Show/hide the model-scoped weekly section: separator + section item in
    // the full layout, the two extra rows of the compact block in compact.
    _setScopedVisible(visible) {
        for (const actor of this._scopedActors) {
            if (visible) {
                actor.show();
            } else {
                actor.hide();
            }
        }
    }

    // Rewrite each section title with the current plan tag (e.g. "Max 5x").
    // Called on build (so a rebuilt menu shows the last known plan) and after
    // every credential read (so the tag tracks a plan change).
    _applyPlan() {
        for (const t of this._titles) {
            t.label.set_text(titleWithPlan(t.base, this._plan, this._compact));
        }
    }

    refresh() {
        // Cancel any in-flight credential read / fetch first, so overlapping
        // refreshes (the main timer and the retry timer can both call this)
        // don't race to the display, and so teardown can stop work that would
        // otherwise touch the panel widgets after they're destroyed.
        this._cancellable?.cancel();
        this._cancellable = new Gio.Cancellable();
        const cancellable = this._cancellable;

        const source = this._settings.get_string('claude-auth-source');
        if (source === 'desktop') {
            this._refreshFromDesktop(cancellable);
        } else if (source === 'web') {
            this._refreshFromWeb(cancellable);
        } else {
            this._refreshFromCredentials(cancellable);
        }
    }

    _credentialsFile() {
        const configDir = GLib.getenv('CLAUDE_CONFIG_DIR') ??
            GLib.build_filenamev([GLib.get_home_dir(), '.claude']);
        return Gio.File.new_for_path(GLib.build_filenamev([
            configDir,
            '.credentials.json',
        ]));
    }

    // Read and parse .credentials.json. `callback(json)` gets null when the
    // file is missing or unparsable, and is never called once cancelled.
    _readCredentials(cancellable, callback) {
        this._credentialsFile().load_contents_async(cancellable, (file, result) => {
            if (cancellable.is_cancelled()) {
                return;
            }
            let json = null;
            try {
                const [, contents] = file.load_contents_finish(result);
                json = JSON.parse(new TextDecoder('utf-8').decode(contents));
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    return;
                }
                // No file is normal for the desktop/web sources; don't log it.
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    console.error('Info Center: Failed to read credentials:', e.message);
                }
            }
            callback(json);
        });
    }

    // Update the plan tag from the credentials' claudeAiOauth block — it's
    // known regardless of whether the token is fresh, expired, or missing, so
    // the title stays correct through refresh/error states too.
    _setPlanFromOauth(oauth) {
        this._plan = formatClaudePlan(oauth?.subscriptionType, oauth?.rateLimitTier);
        this._applyPlan();
    }

    // Source 1: Claude Code's credentials file, refreshed by us when expired.
    // Claude Desktop never rewrites the file, so without the exchange the
    // token would stay expired once the CLI stops running.
    _refreshFromCredentials(cancellable) {
        this._readCredentials(cancellable, json => {
            let oauth = json?.claudeAiOauth ?? null;
            // Our own exchange result wins while it is newer than the file
            // (the write-back failed, or the CLI hasn't touched it since); a
            // newer file token (the CLI refreshed it) wins over ours.
            if (this._oauth &&
                (this._oauth.expiresAt ?? 0) > (oauth?.expiresAt ?? 0)) {
                oauth = {...oauth, ...this._oauth};
            }
            this._setPlanFromOauth(oauth);

            if (!oauth?.accessToken) {
                this._setMessage('No token', 'No credentials', '—');
                return;
            }

            const expired = oauth.expiresAt && Date.now() >= oauth.expiresAt;
            if (expired || this._forceExchange) {
                this._exchangeToken(oauth);
                return;
            }

            this._fetchUsage(this._oauthUsageMessage(oauth.accessToken),
                cancellable, () => {
                    // Rejected before its expiry (revoked, clock skew): swap
                    // the refresh token for a new access token once, then
                    // fall back to the bounded stale-token polling.
                    if (!this._exchangedAfter401) {
                        this._exchangedAfter401 = true;
                        this._forceExchange = true;
                        this.refresh();
                        return;
                    }
                    this._handleStaleToken('HTTP 401');
                });
        });
    }

    // Exchange the refresh token for a new access token, the way Claude Code
    // does, and write the rotated pair back to the credentials file so the CLI
    // keeps working from it too. Single-flight: a second exchange with the
    // same (about to be rotated) refresh token would fail, or kill ours.
    _exchangeToken(oauth) {
        if (this._exchanging) {
            this._showRefreshing();
            return;
        }
        // The refresh token's expiry is absolute — rotation doesn't extend it —
        // so once it passes only a new CLI login helps.
        const refreshExpired = oauth.refreshTokenExpiresAt &&
            Date.now() >= oauth.refreshTokenExpiresAt;
        if (!oauth.refreshToken || refreshExpired ||
            oauth.refreshToken === this._deadRefreshToken) {
            // Nothing to exchange: keep polling the file in case the CLI
            // logs in again, then tell the user to.
            this._forceExchange = false;
            this._handleStaleToken('Login needed (claude /login)');
            return;
        }
        const session = this._getSession();
        if (!session) {
            return;
        }

        const scopes = Array.isArray(oauth.scopes) ? oauth.scopes : [];
        const body = JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: oauth.refreshToken,
            client_id: OAUTH_CLIENT_ID,
            ...(scopes.length ? {scope: scopes.join(' ')} : {}),
        });
        const message = Soup.Message.new('POST', TOKEN_URL);
        message.set_request_body_from_bytes('application/json',
            new GLib.Bytes(new TextEncoder().encode(body)));

        this._exchanging = true;
        this._forceExchange = false;
        this._showRefreshing();
        this._tokenCancellable ??= new Gio.Cancellable();
        const cancellable = this._tokenCancellable;

        session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (session, result) => {
                this._exchanging = false;
                if (cancellable.is_cancelled()) {
                    return;
                }
                let data = null;
                try {
                    const bytes = session.send_and_read_finish(result);
                    data = JSON.parse(new TextDecoder('utf-8').decode(bytes.get_data()));
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        return;
                    }
                    console.error('Info Center: Claude token refresh failed:', e.message);
                }

                if (message.status_code !== 200 || !data?.access_token) {
                    console.error('Info Center: Claude token refresh failed: HTTP',
                        message.status_code, data?.error ?? '');
                    // 400/401 is invalid_grant: this refresh token is spent (or
                    // the CLI rotated it first). Don't retry it — the polling
                    // below re-reads the file in case a new one appears there.
                    if (message.status_code === 400 || message.status_code === 401) {
                        this._deadRefreshToken = oauth.refreshToken;
                    }
                    this._handleStaleToken('Token refresh failed');
                    return;
                }

                const fresh = {
                    ...oauth,
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token ?? oauth.refreshToken,
                    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
                };
                if (typeof data.refresh_token_expires_in === 'number') {
                    fresh.refreshTokenExpiresAt =
                        Date.now() + data.refresh_token_expires_in * 1000;
                }
                if (typeof data.scope === 'string' && data.scope) {
                    fresh.scopes = data.scope.split(' ');
                }
                this._oauth = fresh;
                this._writeCredentials(fresh, () => this.refresh());
            }
        );
    }

    // Merge the rotated token into .credentials.json, re-read right before the
    // write so other keys the CLI keeps there survive. Failure only logs: the
    // in-memory copy still serves this session. Runs under the token
    // cancellable so an overlapping refresh can't drop the rotated token.
    _writeCredentials(oauth, done) {
        const cancellable = this._tokenCancellable;
        this._readCredentials(cancellable, json => {
            if (!json) {
                done();
                return;
            }
            json.claudeAiOauth = {...json.claudeAiOauth, ...oauth};
            const bytes = new GLib.Bytes(
                new TextEncoder().encode(JSON.stringify(json)));
            this._credentialsFile().replace_contents_bytes_async(
                bytes, null, false, Gio.FileCreateFlags.PRIVATE, cancellable,
                (file, result) => {
                    if (cancellable.is_cancelled()) {
                        return;
                    }
                    try {
                        file.replace_contents_finish(result);
                    } catch (e) {
                        console.error('Info Center: Failed to save the refreshed ' +
                            'Claude token:', e.message);
                    }
                    done();
                });
        });
    }

    // Source 2: the token Claude Desktop passes to its bundled CLI processes.
    // The plan isn't in the environment, so the tag still comes from the
    // credentials file when there is one.
    _refreshFromDesktop(cancellable) {
        this._readCredentials(cancellable,
            json => this._setPlanFromOauth(json?.claudeAiOauth));

        this._findDesktopToken(cancellable, token => {
            if (!token) {
                this._setMessage('No session', 'Claude Desktop not running', '—');
                return;
            }
            // A 401 means the newest session's token went stale; Desktop hands
            // a fresh one to the next session it spawns, so poll for that.
            this._fetchUsage(this._oauthUsageMessage(token), cancellable,
                () => this._handleStaleToken('Desktop token expired'));
        });
    }

    // List our processes newest first and take CLAUDE_CODE_OAUTH_TOKEN from
    // the first Desktop-spawned CLI that has it — a newer session carries a
    // newer token. `callback(token)` gets null when none is running.
    _findDesktopToken(cancellable, callback) {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                ['ps', '-u', GLib.get_user_name(), '-o', 'pid=,args=',
                    '--sort=-start_time'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            console.error('Info Center: Failed to list processes:', e.message);
            callback(null);
            return;
        }
        proc.communicate_utf8_async(null, cancellable, (proc, result) => {
            if (cancellable.is_cancelled()) {
                return;
            }
            let pids = [];
            try {
                const [, stdout] = proc.communicate_utf8_finish(result);
                pids = (stdout ?? '').split('\n')
                    .map(line => line.trim().match(/^(\d+)\s+(.*)$/))
                    .filter(m => m && DESKTOP_CLI_PATTERN.test(m[2]))
                    .map(m => m[1]);
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    return;
                }
                console.error('Info Center: Failed to list processes:', e.message);
            }
            this._readEnvToken(pids, cancellable, callback);
        });
    }

    // Try each pid's environment in order until one carries the token.
    _readEnvToken(pids, cancellable, callback) {
        if (pids.length === 0) {
            callback(null);
            return;
        }
        const [pid, ...rest] = pids;
        const file = Gio.File.new_for_path(`/proc/${pid}/environ`);
        file.load_contents_async(cancellable, (file, result) => {
            if (cancellable.is_cancelled()) {
                return;
            }
            let token = null;
            try {
                const [, contents] = file.load_contents_finish(result);
                const entry = new TextDecoder('utf-8').decode(contents)
                    .split('\0')
                    .find(e => e.startsWith(DESKTOP_TOKEN_VAR));
                token = entry?.slice(DESKTOP_TOKEN_VAR.length) || null;
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    return;
                }
                // The process exited in between: just try the next one.
            }
            if (token) {
                callback(token);
            } else {
                this._readEnvToken(rest, cancellable, callback);
            }
        });
    }

    // Source 3: claude.ai's web API with the browser's sessionKey cookie.
    // Resolves the organization once per key, then reads its usage, which
    // comes back in the same shape as the OAuth usage endpoint.
    _refreshFromWeb(cancellable) {
        const key = this._settings.get_string('claude-session-key').trim();
        if (!key) {
            this._plan = '';
            this._applyPlan();
            this._setMessage('No session', 'Set the sessionKey', '—');
            return;
        }
        if (this._webOrg && this._webOrgKey === key) {
            this._fetchWebUsage(key, this._webOrg, cancellable);
            return;
        }

        const message = this._webMessage(key, '/organizations');
        this._sendJson(message, cancellable, data => {
            if (message.status_code !== 200) {
                this._handleWebError(message);
                return;
            }
            const wanted = this._settings.get_string('claude-web-org').trim();
            const org = pickWebOrg(data, wanted);
            if (!org?.uuid) {
                this._setMessage('Error', wanted ? 'Organization not found'
                    : 'No organization', '—');
                return;
            }
            this._webOrg = org;
            this._webOrgKey = key;
            this._fetchWebUsage(key, org, cancellable);
        });
    }

    _fetchWebUsage(key, org, cancellable) {
        this._plan = formatWebPlan(org);
        this._applyPlan();
        const message = this._webMessage(key, `/organizations/${org.uuid}/usage`);
        this._sendJson(message, cancellable, data => {
            if (message.status_code !== 200 || !data) {
                // The org may be gone from this session: re-resolve next time.
                this._webOrg = null;
                this._handleWebError(message);
                return;
            }
            this._updateDisplay(data);
        });
    }

    // claude.ai answers a bad or expired sessionKey with a JSON 401/403, and a
    // Cloudflare challenge with an HTML 403 — tell the two apart, since only
    // the first is fixed by pasting a new key.
    _handleWebError(message) {
        const status = message.status_code;
        const type = message.response_headers.get_content_type()[0] ?? '';
        if (status === 403 && type.includes('html')) {
            this._handleTransientError('Blocked by Cloudflare (403)');
        } else if (status === 401 || status === 403) {
            this._setMessage('Auth error', 'sessionKey expired — paste a new one', '—');
        } else {
            this._handleHttpError(status);
        }
    }

    // Any other unsuccessful response, from either API.
    _handleHttpError(status) {
        const detail = status === 200 ? 'Unexpected response'
            : status === 429 ? 'Rate limited (429)'
            : `HTTP ${status}`;
        if (isTransientStatus(status)) {
            this._handleTransientError(detail);
        } else {
            this._setMessage('Error', detail, '—');
        }
    }

    _webMessage(key, path) {
        const message = Soup.Message.new('GET', `${WEB_API_URL}${path}`);
        message.request_headers.append('Cookie', `sessionKey=${key}`);
        message.request_headers.append('Accept', 'application/json');
        message.request_headers.append('User-Agent', WEB_USER_AGENT);
        return message;
    }

    _oauthUsageMessage(token) {
        const message = Soup.Message.new('GET', API_URL);
        message.request_headers.append('Authorization', `Bearer ${token}`);
        message.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
        return message;
    }

    // Send a request and hand `callback(data)` the parsed JSON body (null when
    // it isn't JSON — check message.status_code). Transport errors are shown
    // here and skip the callback; cancellation is silent.
    _sendJson(message, cancellable, callback) {
        const session = this._getSession();
        if (!session) {
            return;
        }
        session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (session, result) => {
                if (cancellable.is_cancelled()) {
                    return;
                }
                let bytes;
                try {
                    bytes = session.send_and_read_finish(result);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        return;
                    }
                    console.error('Info Center: Failed to fetch usage:', e.message);
                    this._handleTransientError('Fetch failed');
                    return;
                }
                let data = null;
                try {
                    data = JSON.parse(new TextDecoder('utf-8').decode(bytes.get_data()));
                } catch {
                    // Not JSON (e.g. a challenge page); the caller checks status.
                }
                callback(data);
            }
        );
    }

    // GET the OAuth usage endpoint; `on401` decides how the source recovers
    // from a rejected token.
    _fetchUsage(message, cancellable, on401) {
        this._sendJson(message, cancellable, data => {
            if (message.status_code === 401) {
                on401();
                return;
            }
            if (message.status_code !== 200 || !data) {
                this._handleHttpError(message.status_code);
                return;
            }
            this._updateDisplay(data);
        });
    }

    _updateDisplay(data) {
        this._authRetries = 0;
        this._exchangedAfter401 = false;
        this._hasData = true;
        this._fetchedAt = new Date();
        // Fresh data is in hand: cancel any pending stale-token poll so it
        // doesn't fire a redundant refresh, and drop the refreshing cue.
        this._clearRetry();
        this._label.remove_style_class_name('info-center-refreshing');

        const fiveHour = data.five_hour?.utilization ?? 0;
        const sevenDay = data.seven_day?.utilization ?? 0;

        this._maybeNotifyReset(fiveHour);

        this._label.set_text(`${Math.round(fiveHour)}%`);

        updatePanelProgressBar(this._panelProgressBar, fiveHour);

        this._fiveHourPercent.set_text(`${fiveHour.toFixed(1)}%`);
        updateProgressBar(this._fiveHourProgressBar, this._fiveHourProgressBg, fiveHour);

        this._sevenDayPercent.set_text(`${sevenDay.toFixed(1)}%`);
        updateProgressBar(this._sevenDayProgressBar, this._sevenDayProgressBg, sevenDay);

        // Model-scoped weekly limit (e.g. Fable 5). Only shown while the API
        // reports one — the section disappears if the field goes away.
        const scoped = findScopedWeekly(data);
        if (scoped) {
            this._scopedTitleLabel.set_text(scopedWeeklyTitle(
                scoped.scope.model.display_name, this._compact));
            this._scopedPercent.set_text(`${scoped.percent.toFixed(1)}%`);
            updateProgressBar(
                this._scopedProgressBar, this._scopedProgressBg, scoped.percent);
        }
        this._setScopedVisible(scoped !== null);

        this._resets = {
            five: data.five_hour?.resets_at,
            seven: data.seven_day?.resets_at,
            scoped: scoped?.resets_at,
        };
        this._renderResets();

        // Extra usage (paid credits past the plan limits), only while it is
        // switched on. `utilization` can be null, so it needs a fallback.
        const extra = data.extra_usage;
        const extraText = !extra?.is_enabled ? ''
            : typeof extra.utilization === 'number'
                ? `Extra usage: ${Math.round(extra.utilization)}% used`
                : 'Extra usage: on';
        this._setNotes('', extraText);
    }

    // Fire a reset notification when the 5-hour usage drops below the configured
    // threshold after having reached it. Always updates the baseline (even when
    // notifications are off) so toggling the setting on mid-session has a valid
    // previous reading to compare against.
    _maybeNotifyReset(fiveHour) {
        if (this._settings.get_boolean('claude-notify-reset') &&
            isUsageReset(this._lastFivePct, fiveHour,
                this._settings.get_int('claude-notify-threshold'))) {
            notifyUsageReset('Claude');
        }
        this._lastFivePct = fiveHour;
    }

    // Reapply both bar fills from their stored fractions once the menu has
    // settled its layout. Self-guarding so repeated opens don't stack idles.
    _reapplyBars() {
        if (this._reapplyId) {
            return;
        }
        this._reapplyId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._reapplyId = 0;
            applyBarWidth(this._fiveHourProgressBar, this._fiveHourProgressBg);
            applyBarWidth(this._sevenDayProgressBar, this._sevenDayProgressBg);
            applyBarWidth(this._scopedProgressBar, this._scopedProgressBg);
            return GLib.SOURCE_REMOVE;
        });
    }
}
