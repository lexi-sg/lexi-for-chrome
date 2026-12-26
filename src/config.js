// src/config.js
// Single source of truth for message-type constants, model list, endpoints,
// action classes, storage keys, limits, and the CSS design-token contract.
//
// Imported as an ES module by the side panel, options page, and the service
// worker. Content scripts (classic scripts, no `import`) do NOT import this
// file directly — service-worker.js and sidepanel.js are the modules that
// read it; any constant a content script needs is passed over messages
// rather than duplicated, to keep this file the single source of truth.

// ---------------------------------------------------------------------------
// Message-type constants (MSG) — every runtime message name used across
// Panel<->SW (Port) and SW<->Content-script (tabs.sendMessage) channels.
// Other agents' files depend on these EXACT string values.
// ---------------------------------------------------------------------------
export const MSG = {
  // Port lifecycle (Panel <-> SW)
  PORT_HELLO: 'PORT_HELLO',
  HEARTBEAT: 'HEARTBEAT',
  HEARTBEAT_ACK: 'HEARTBEAT_ACK',

  // Perception (Panel -> SW -> Content script -> SW -> Panel)
  EXTRACT_PAGE: 'EXTRACT_PAGE',
  PAGE_CONTENT: 'PAGE_CONTENT',
  CAPTURE_SCREENSHOT: 'CAPTURE_SCREENSHOT',
  SCREENSHOT_RESULT: 'SCREENSHOT_RESULT',

  // A run on a tab (Port -> SW): scope it to its allowed hosts and show the
  // acting overlay; stop clears both and detaches the debugger.
  AGENT_START: 'AGENT_START',
  AGENT_STOP: 'AGENT_STOP',

  // Tool execution (Port -> SW -> Port)
  EXEC_TOOL: 'EXEC_TOOL',
  TOOL_RESULT: 'TOOL_RESULT',

  // Site policy query (Port -> SW -> Port)
  CHECK_SITE_POLICY: 'CHECK_SITE_POLICY',
  SITE_POLICY_RESULT: 'SITE_POLICY_RESULT',

  // Settings (Panel/Options <-> SW)
  GET_SETTINGS: 'GET_SETTINGS',
  SETTINGS: 'SETTINGS',
  KEY_VALIDATE: 'KEY_VALIDATE',
  KEY_VALIDATE_RESULT: 'KEY_VALIDATE_RESULT',

  // Account auth (Panel/Options <-> SW; SW <-> connect page via onMessageExternal)
  SIGN_IN_START: 'SIGN_IN_START', // panel -> SW: mint nonce + open the connect tab
  SIGN_OUT: 'SIGN_OUT', // panel -> SW: revoke the token, clear account keys
  GET_SESSION: 'GET_SESSION', // panel/options -> SW: fetch account + usage meter
  SESSION: 'SESSION', // SW -> panel/options: {account, usage, models} reply
  AUTH_CHANGED: 'AUTH_CHANGED', // SW -> all panels: auth state changed (sign in/out/expiry)
  // Type of the external message the lexi-frontend /extension/connect page
  // sends via chrome.runtime.sendMessage(EXTENSION_ID, ...). MUST match the
  // literal the connect page posts (see donna-frontend connect.tsx).
  CONNECT_RECEIVED: 'LEXI_EXTENSION_CONNECT',

  // Browser bridge (Options -> SW)
  GET_BRIDGE_STATUS: 'GET_BRIDGE_STATUS', // -> {connected, sites, error}
  BRIDGE_ASK_ANSWER: 'BRIDGE_ASK_ANSWER', // ask window or side panel -> SW: {id, answer}
  BRIDGE_ASK: 'BRIDGE_ASK', // SW -> side panel: {id, view} a question for the user
  BRIDGE_ASK_DONE: 'BRIDGE_ASK_DONE', // SW -> side panel: {id, answer} it was answered or timed out
  OFFER_PANEL_TAB: 'OFFER_PANEL_TAB', // side panel -> SW: {tabId} sent with a message, so Lexi chat may work in it
  BRIDGE_TURN_START: 'BRIDGE_TURN_START', // side panel -> SW: the user sent a message (a tab they closed may open again)
  BRIDGE_STOP_TURN: 'BRIDGE_STOP_TURN', // side panel -> SW: {since} Stop: end the bridge sessions this turn used
  BRIDGE_TURN_END: 'BRIDGE_TURN_END', // side panel -> SW: the answer ended (done, stopped or failed)

  // A new version of Lexi is downloaded (background/update-ready.js)
  UPDATE_READY: 'UPDATE_READY', // SW -> side panel: {version}
  UPDATE_RESTART: 'UPDATE_RESTART', // side panel -> SW: {draft} install it now; reply only on a refusal, {ok: false, reason}
  PANEL_BUSY: 'PANEL_BUSY', // side panel -> SW: {busy} a message is being got ready or answered

  // Content-script channel (SW <-> Content script, via tabs.sendMessage)
  CS_EXTRACT: 'CS_EXTRACT',
  CS_PAGE: 'CS_PAGE',
  CS_INDEX: 'CS_INDEX',
  CS_ELEMENTS: 'CS_ELEMENTS',
  CS_OVERLAY: 'CS_OVERLAY',
  CS_HIDE_FOR_TOOL: 'CS_HIDE_FOR_TOOL',
  CS_SHOW_AFTER_TOOL: 'CS_SHOW_AFTER_TOOL',
  CS_RESOLVE_REF: 'CS_RESOLVE_REF',
  CS_REF_INFO: 'CS_REF_INFO',
  CS_SYNTHETIC_ACTION: 'CS_SYNTHETIC_ACTION',
  CS_ACTION_RESULT: 'CS_ACTION_RESULT',
  CS_FIND_TEXT: 'CS_FIND_TEXT',
  CS_TEXT_FOUND: 'CS_TEXT_FOUND',
  CS_FIELD_INFO: 'CS_FIELD_INFO',
  CS_FIELD: 'CS_FIELD',
  CS_WAIT_POLL: 'CS_WAIT_POLL', // SW -> tab: {reason} show the waiting banner; -> {signals, url, submitted, changedAfterSubmit}
  CS_WAIT_END: 'CS_WAIT_END', // SW -> tab: banner off, acting border back
};

// Name of the long-lived Port the side panel opens against the SW.
export const PORT_NAME = 'lexi-sidepanel';

// ---------------------------------------------------------------------------
// Build flag — whether Lexi can act in the browser (click, type, navigate,
// through the browser bridge) in THIS build.
//
//   true  → the full extension: chat that can also use the browser, with the
//           optional tabs/<all_urls> permissions requested just-in-time.
//   false → the chat-only "lite" build produced by scripts/build-lite.mjs,
//           which also strips the optional_permissions/optional_host_permissions
//           from the manifest for a fast Chrome Web Store review lane.
//
// scripts/build-lite.mjs rewrites the SINGLE line below (`= true;` → `= false;`)
// in its staged copy — the source here MUST stay `true` so the full build is
// unchanged. Everything that lets Lexi act in the browser (the browser bridge,
// the side panel's offer to use this browser, the settings for it) gates on
// this constant, so the product behaves correctly with the flag either way.
// ---------------------------------------------------------------------------
export const AGENT_MODE_AVAILABLE = true;

// ---------------------------------------------------------------------------
// Backend channel — which Lexi backend (+ connect-page origin) this build
// talks to. RUNTIME-RESOLVED, not baked: on startup (and periodically) the
// extension GETs RUNTIME_CONFIG_URL — the ONE stable control-plane URL, always
// on the always-up prod host — and caches the active channel in
// chrome.storage.local[LEXI_CHANNEL_CONFIG]. Every backend call then resolves
// its base from that cache (see background/channel-config.js getActiveConfig).
// The maps below are the BAKED fallback AND the ONLY host values ever accepted
// (see CHANNEL_ALLOWLIST). Until the first refresh completes — and whenever the
// fetch fails or returns an off-allowlist payload — DEFAULT_CHANNEL is used, so
// the product works offline-of-config on first launch (defaults to prod).
//
// A single server-side env var (LEXI_EXTENSION_CHANNEL: production | staging)
// flips which channel RUNTIME_CONFIG_URL reports, so one published ZIP can be
// pointed at staging (for the Chrome Web Store review login) or prod (public)
// with NO new upload.
//
// BUILD_CHANNEL is retained ONLY for backwards-compat with the packagers
// (scripts/package.sh, build-lite.mjs) which still rewrite this one line; it no
// longer drives the API base, which is runtime-resolved.
// ---------------------------------------------------------------------------
export const BUILD_CHANNEL = 'staging';

// The active channel until a runtime-config refresh says otherwise.
export const DEFAULT_CHANNEL = 'production';

// Baked channel maps. Keys align with the backend's get_extension_channel()
// values ('production' | 'staging'). Each entry is the EXACT, canonical set of
// hosts for that channel; a fetched runtime-config is accepted only if it
// matches one of these entries byte-for-byte (see channel-config.js).
export const CHANNELS = {
  production: {
    channel: 'production',
    api_base: 'https://api.getlexi.io',
    connect_url: 'https://app.getlexi.io/extension/connect',
    connect_origin: 'https://app.getlexi.io',
  },
  staging: {
    channel: 'staging',
    api_base: 'https://api-staging.getlexi.io',
    connect_url: 'https://staging.getlexi.io/extension/connect',
    connect_origin: 'https://staging.getlexi.io',
  },
};

// The ONE stable control-plane URL baked into every build. ALWAYS the prod
// host (the always-up backend), regardless of the active channel: this is how
// a published extension learns whether to point itself at prod or staging.
export const RUNTIME_CONFIG_URL = 'https://api.getlexi.io/api/extension/runtime-config';

// Baked host allowlist. A fetched/stored channel config is REJECTED WHOLESALE
// unless every host it names is on these lists — so a compromised or spoofed
// control plane can never point the extension at an attacker origin.
export const CHANNEL_ALLOWLIST = {
  api_base: ['https://api.getlexi.io', 'https://api-staging.getlexi.io'],
  connect_origin: ['https://app.getlexi.io', 'https://staging.getlexi.io'],
};

// Origins onMessageExternal accepts a LEXI_EXTENSION_CONNECT handoff from.
// Kept BAKED (both channels) and NEVER narrowed to the fetched value — the
// connect-page origin check must not depend on runtime-fetched data.
export const CONNECT_ORIGINS = ['https://app.getlexi.io', 'https://staging.getlexi.io'];

// chrome.storage.local key holding the cached, validated active channel config.
export const LEXI_CHANNEL_CONFIG = 'lexi_channel_config';

// Lexi chat: the product pipeline a signed-in user's messages go to.
export const CHAT_PATH = '/llm/chat';
// The signed-in user's own chats, for the side panel's history.
export const CHATS_PATH = '/api/extension/chats';
export const SESSION_PATH = '/api/extension/auth/session';
export const REVOKE_PATH = '/api/extension/auth/revoke';

// ---------------------------------------------------------------------------
// Browser bridge — Lexi's server-side chat drives a tab in this browser once
// the user lets it (src/background/bridge-client.js; protocol in
// docs/browser-bridge.md). Chrome asks the user once per site chat uses; in
// Auto mode it asks nothing (src/background/bridge-ask.js).
// ---------------------------------------------------------------------------
export const BRIDGE_TICKET_PATH = '/api/extension/bridge/ticket';
export const BRIDGE_WS_PATH = '/api/extension/bridge/ws';
export const BRIDGE_PROTOCOL = 1;
// Under Chrome's 30 s idle limit, so the socket keeps the service worker alive.
export const BRIDGE_PING_MS = 20000;
// Reconnect delays after a dropped socket or a failed ticket, last one repeats.
export const BRIDGE_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
export const BRIDGE_OPEN_TIMEOUT_MS = 30000;
// How long Lexi chat's question waits for the user; no answer is a no.
export const BRIDGE_ASK_TIMEOUT_MS = 45000;
// STORAGE_KEYS.BRIDGE_MODE: 'ask' (the default, also when unset) asks once per
// site; 'auto' never asks.
export const BRIDGE_MODES = { ASK: 'ask', AUTO: 'auto' };
// The host access the bridge needs: chat may open any site, and a remote run
// has no click to grant activeTab. The settings switch asks Chrome for it.
export const BRIDGE_HOST_ACCESS = { origins: ['<all_urls>'] };
// Sites the settings page offers to allow without asking. `hosts` cover their
// subdomains.
// TODO: confirm the hosts SCC Online and Manupatra subscribers sign in on.
export const BRIDGE_SITE_PRESETS = [
  { id: 'scc', label: 'SCC Online', hosts: ['scconline.com'] },
  { id: 'manupatra', label: 'Manupatra', hosts: ['manupatrafast.in', 'manupatra.com'] },
];
// The tools a remote session may run (the rest of TOOLS need the panel).
export const BRIDGE_TOOLS = [
  'read_page',
  'find_text',
  'click',
  'type_text',
  'select_option',
  'press_key',
  'scroll',
  'navigate',
  'go_back',
  'wait_for',
  'download',
  // Bridge-only (no panel equivalent): bring the session's tab to the front,
  // and hand it to the user until they get past a CAPTCHA or sign-in.
  'focus_tab',
  'wait_for_user',
];
// wait_for_user: how long it waits for the user by default, and at most.
export const BRIDGE_WAIT_USER_DEFAULT_MS = 90000;
export const BRIDGE_WAIT_USER_MAX_MS = 120000;
// chrome.storage.session key: {[sessionId]: {tabId, allowedHosts, userTab}}
// for the bridge's open sessions, so a service-worker restart keeps them.
export const BRIDGE_SESSIONS_KEY = 'lexi_bridge_sessions';
// chrome.storage.session key: {[tabId]: offeredAt} for the tabs the side
// panel sent with a message: the only tabs of the user's own that Lexi chat
// may work in (`open` with `tab_id`), for PANEL_TAB_OFFER_MS after.
export const BRIDGE_OFFERED_TABS_KEY = 'lexi_bridge_offered_tabs';
export const PANEL_TAB_OFFER_MS = 30 * 60 * 1000;
// chrome.storage.session key: {[tabId]: lastUsedAt} for the tabs the bridge
// opened itself. One no session holds is a spare: a new session reuses it
// instead of opening another tab.
export const BRIDGE_LEXI_TABS_KEY = 'lexi_bridge_lexi_tabs';
// chrome.storage.session key: {[sessionId]: {reason, at, hosts}} for the
// sessions the user ended (closed the tab: 'tab_closed'; pressed Stop in the
// side panel: 'user_stopped'). For BRIDGE_USER_ENDED_MS after, or until the
// user sends the next message from the side panel, the bridge refuses to
// open a tab for them again (nor for a closed tab's site in a new session).
export const BRIDGE_USER_ENDED_KEY = 'lexi_bridge_user_ended';
// chrome.storage.session key: the `ended` frames not sent yet when the
// extension restarted for an update.
export const BRIDGE_UNSENT_ENDED_KEY = 'lexi_bridge_unsent_ended';
export const BRIDGE_USER_ENDED_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Anthropic API endpoints — RETAINED for the UI-less BYOK escape hatch (the
// hermetic e2e seam). Not part of the shipping login-only UX.
// ---------------------------------------------------------------------------
export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models';
export const ANTHROPIC_VERSION = '2023-06-01';

// ---------------------------------------------------------------------------
// Model picker (config.js MODELS, current 2026 ids)
// ---------------------------------------------------------------------------
export const MODELS = [
  { id: 'claude-sonnet-5', label: 'Sonnet 5 · balanced (default)', vision: true },
  { id: 'claude-opus-4-8', label: 'Opus 4.8 · deep analysis', vision: true },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5 · fast', vision: true },
  { id: 'claude-fable-5', label: 'Fable 5 · max reasoning', vision: true },
];

export const DEFAULT_MODEL = 'claude-sonnet-5';

// ---------------------------------------------------------------------------
// Action classes that ALWAYS require an explicit human confirm, regardless
// of the user's chosen approval mode.
// ---------------------------------------------------------------------------
export const RISKY_CLASSES = [
  'SUBMIT',
  'NAVIGATE_NEW_DOMAIN',
  'PAY',
  'SEND_MESSAGE',
  'UPLOAD',
  'DOWNLOAD',
  'DELETE',
];

// ---------------------------------------------------------------------------
// Numeric/behavioral limits shared by perception, the tool executor and clients.
// ---------------------------------------------------------------------------
export const LIMITS = {
  MAX_ELEMENTS: 150, // interactive-element index cap (set-of-marks)
  MAX_TEXT_TOKENS: 12000, // ~48k chars extracted-text cap
  MAX_IMAGE_PX: 1568, // downscale target, long edge, before base64
  HEARTBEAT_MS: 25000, // Panel -> SW heartbeat interval
  MAX_TOKENS_STEP: 4096, // max_tokens per Anthropic Messages call
  WAIT_DEFAULT_MS: 10000, // wait_for timeout when the model gives none
  WAIT_MAX_MS: 20000, // wait_for ceiling (EXEC_TOOL's own reply timeout is 30s)
  NAV_SETTLE_MS: 10000, // navigate/go_back wait at most this long for the load
  DOWNLOAD_WAIT_MS: 20000,
};

// ---------------------------------------------------------------------------
// chrome.storage.local keys. All durable state lives here (module-level
// globals are NOT retained across SW teardown).
// ---------------------------------------------------------------------------
export const STORAGE_KEYS = {
  // Account mode (the shipping login-only path).
  AUTH_MODE: 'lexi_auth_mode', // 'account' | 'byok' | (unset = signed out)
  EXTENSION_TOKEN: 'lexi_extension_token', // opaque lexiext_ Bearer token
  ACCOUNT_INFO: 'lexi_account_info', // {email, first_name, tier, ...} for the chip
  // BYOK escape hatch — retained UI-less, seeded by the e2e suite (and by any
  // pre-existing BYOK user). Presence of API_KEY implies BYOK mode when
  // AUTH_MODE is unset, so the storage-seeding e2e seam keeps working.
  API_KEY: 'lexi_api_key',
  MODEL: 'lexi_model',
  SITE_GRANTS: 'lexi_site_grants',
  PROVIDER: 'lexi_provider',
  BRIDGE_ENABLED: 'lexi_bridge_enabled', // the user lets Lexi chat use this browser
  BRIDGE_SITES: 'lexi_bridge_sites', // hosts Lexi chat may use without asking
  BRIDGE_MODE: 'lexi_bridge_mode', // one of BRIDGE_MODES
  BROWSER_OFFER_DISMISSED: 'lexi_browser_offer_dismissed', // "Not now" on the panel's offer
};

// chrome.storage.session key holding the in-flight sign-in nonce (state) minted
// by SIGN_IN_START and verified by onMessageExternal (replay/CSRF guard). Lives
// in session storage (TRUSTED_CONTEXTS), so it clears on browser restart and is
// unreadable by content scripts; only a restart for an update passes it through
// local storage (RESTART_CARRY_KEY).
export const CONNECT_NONCE_KEY = 'lexi_connect_nonce';

// chrome.storage.session key holding the version Chrome has downloaded but not
// installed yet (background/update-ready.js). The reload that installs it
// clears session storage, and this with it.
export const UPDATE_READY_KEY = 'lexi_update_ready';
// chrome.storage.local key: {at, session} the session storage "Restart Lexi"
// carries across its reload. Written just before, taken out at the next start.
export const RESTART_CARRY_KEY = 'lexi_restart_carry';
// chrome.storage.session key: the text that was in the message box at that
// restart, for the next side panel that opens.
export const PANEL_DRAFT_KEY = 'lexi_panel_draft';

// chrome.storage.session key holding each tab's run scope ({[tabId]:
// {allowedHosts}}) for the run on it. Set by the browser bridge (or
// AGENT_START from an extension page's Port), cleared when the run ends;
// session storage, so it never
// outlives the browser session and content scripts cannot read it.
export const RUN_SCOPES_KEY = 'lexi_run_scopes';

// ---------------------------------------------------------------------------
// Static site-policy denylist — hard-blocks acting on a page entirely
// (reading it and answering still works). Host regexes matched
// against a tab's origin/hostname by permission-manager.js.
// ---------------------------------------------------------------------------
export const DENYLIST = [
  // Financial / banking / brokerage / payment processors
  /(^|\.)bank(ing)?\./i,
  /(^|\.)paypal\.com$/i,
  /(^|\.)stripe\.com$/i,
  /checkout\.stripe\.com$/i,
  /(^|\.)coinbase\.com$/i,
  /(^|\.)binance\.com$/i,
  /(^|\.)venmo\.com$/i,
  /(^|\.)wise\.com$/i,
  /(^|\.)chase\.com$/i,
  /(^|\.)wellsfargo\.com$/i,
  /(^|\.)bankofamerica\.com$/i,
  /(^|\.)americanexpress\.com$/i,
  /pay\.google\.com$/i,
  /(^|\.)gov$/i, // *.gov payment portals — treat broadly conservative

  // Adult content
  /(^|\.)pornhub\.com$/i,
  /(^|\.)xvideos\.com$/i,
  /(^|\.)onlyfans\.com$/i,

  // Known credential / 2FA / identity-provider pages
  /accounts\.google\.com$/i,
  /login\.microsoftonline\.com$/i,
  /(^|\.)okta\.com$/i,
  /(^|\.)auth0\.com$/i,
  /login\.yahoo\.com$/i,
  /(^|\.)duosecurity\.com$/i,
];

// ---------------------------------------------------------------------------
// CSS_TOKENS — the --lexi-* custom properties every UI file (sidepanel.css,
// options.html reusing sidepanel.css) MUST use instead of hardcoding colors.
// Defined concretely (with light + dark values) in sidepanel.css; this is a
// documentation-only contract listing the token names for other files.
//
//   --lexi-bg              page/panel background (web app bg_color.page)
//   --lexi-surface         cards, composer, chips, menus (white)
//   --lexi-hover           hovered rows and ghost buttons
//   --lexi-text            primary text color
//   --lexi-prose           assistant answer body text
//   --lexi-muted           secondary/meta text color
//   --lexi-placeholder     input placeholder text
//   --lexi-border          hairline divider color
//   --lexi-field-border    composer / chip / outline-button border (+ -hover)
//   --lexi-chip-text       suggestion-chip text
//   --lexi-accent          primary action fill (#0f172a light / #f1f5f9 dark)
//   --lexi-accent-strong   primary action hover
//   --lexi-accent-tint     faint selected/hover tint
//   --lexi-on-accent       text and icons on an accent fill
//   --lexi-link            links in answers (+ -hover)
//   --lexi-brand-mark      the teal accent mark (#045b6c; white in dark)
//   --lexi-user-bubble     flat neutral user-message surface (app messagebox)
//   --lexi-risk            severity: HIGH / danger / stop
//   --lexi-warn            severity: MED / caution (+ -bg, -border, -text)
//   --lexi-ok              severity: LOW / success
//   --lexi-r               card/menu radius (12px); --lexi-r-sm buttons (8px)
//   --lexi-step-*          agent activity timeline greys, after the web app's
//                          (icon, meta, text, label, line, chip-border,
//                          chip-hover, head, head-hover, error)
// ---------------------------------------------------------------------------
export const CSS_TOKENS = [
  '--lexi-bg',
  '--lexi-surface',
  '--lexi-hover',
  '--lexi-text',
  '--lexi-prose',
  '--lexi-muted',
  '--lexi-placeholder',
  '--lexi-border',
  '--lexi-field-border',
  '--lexi-field-border-hover',
  '--lexi-chip-text',
  '--lexi-accent',
  '--lexi-accent-strong',
  '--lexi-accent-tint',
  '--lexi-on-accent',
  '--lexi-link',
  '--lexi-link-hover',
  '--lexi-brand-mark',
  '--lexi-user-bubble',
  '--lexi-risk',
  '--lexi-warn',
  '--lexi-warn-bg',
  '--lexi-warn-border',
  '--lexi-warn-text',
  '--lexi-ok',
  '--lexi-r',
  '--lexi-r-sm',
  '--lexi-step-icon',
  '--lexi-step-meta',
  '--lexi-step-text',
  '--lexi-step-label',
  '--lexi-step-line',
  '--lexi-step-chip-border',
  '--lexi-step-chip-hover',
  '--lexi-step-head',
  '--lexi-step-head-hover',
  '--lexi-step-error',
];
