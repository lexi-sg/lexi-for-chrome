// src/background/service-worker.js
//
// SW entry point: Port registry + heartbeat, message router, screenshot
// capture (+ downscale), content-script injection (dependency order),
// chrome.alarms keepalive, and the CDP + permission-manager wiring.
//
// This file is a near-stateless coordinator + tool executor per
// architecture_overview. It persists all durable state to
// chrome.storage.local (module-level variables — the Maps/Sets below — are
// NOT retained across SW teardown and are treated as pure caches).
//
// ES module (manifest declares "type":"module" for the background service
// worker), so this file may `import` freely — unlike content scripts.

import {
  MSG,
  PORT_NAME,
  ANTHROPIC_MODELS_URL,
  ANTHROPIC_VERSION,
  STORAGE_KEYS,
  RISKY_CLASSES,
  CONNECT_ORIGINS,
  CONNECT_NONCE_KEY,
  SESSION_PATH,
  REVOKE_PATH,
  RUN_SCOPES_KEY,
  LEXI_CHANNEL_CONFIG,
} from '../config.js';
import { normalizeAllowedHosts } from '../agent/host-scope.js';
import { refreshChannelConfig, getActiveConfig, ensureActiveConfig } from './channel-config.js';
import * as permissionManager from './permission-manager.js';
import {
  attach,
  detach,
  detachAll,
  forgetDetached,
  isAttached,
  isCdpAvailable,
  wasEverAttached,
} from './cdp-driver.js';
import { execute as executeTool } from './action-executor.js';
import { createBridge, offerTab } from './bridge-client.js';
import { createUpdateReady, carriedOver } from './update-ready.js';
import { answerAsk, setPanelSurface, panelsGone, panelQuestions } from './bridge-ask.js';

// Read-only observability of the CDP attach state, for the test harness
// (which asserts the trusted-input path really attached and then detached). Exposing two pure state-readers on the SW global is safe:
// the service-worker global is not reachable from any web page, and neither
// function mutates anything.
self.__lexiCdp = { isAttached, wasEverAttached };

// ---------------------------------------------------------------------------
// Content-script injection order (open_risks: no bundler => classic scripts
// injected in dependency order). Content scripts self-guard against double
// installation via `window.__lexi.*` presence checks, so re-injecting is
// harmless but wasteful; we still cache per-tab to avoid the extra round
// trip on every perception/action call within this SW lifetime.
// ---------------------------------------------------------------------------
const CONTENT_SCRIPT_FILES = [
  'src/content/extract-text.js',
  'src/content/site-adapters.js',
  'src/content/dom-index.js',
  'src/content/find-text.js',
  'src/content/overlay.js',
  'src/content/content-script.js',
];

// tabId -> true once we know content scripts are live there (best-effort
// cache; cleared if a message to the tab fails so we re-inject).
const injectedTabs = new Set();
// tabId -> in-flight injection Promise, to de-dupe concurrent callers.
const injectionInFlight = new Map();

async function ensureInjected(tabId) {
  if (injectedTabs.has(tabId)) return;
  if (injectionInFlight.has(tabId)) return injectionInFlight.get(tabId);

  const p = chrome.scripting
    .executeScript({ target: { tabId }, files: CONTENT_SCRIPT_FILES })
    .then(() => {
      injectedTabs.add(tabId);
    })
    .finally(() => {
      injectionInFlight.delete(tabId);
    });
  injectionInFlight.set(tabId, p);
  return p;
}

/**
 * Send a message to the content script in a tab, injecting (or
 * re-injecting, if our cache is stale after a navigation) on demand.
 */
async function sendToContentScript(tabId, message) {
  await ensureInjected(tabId);
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    // Likely "Could not establish connection" after a navigation tore down
    // the previous injection (activeTab is per-gesture; SPA navigations can
    // invalidate it). Force a fresh injection and retry once.
    injectedTabs.delete(tabId);
    await ensureInjected(tabId);
    return chrome.tabs.sendMessage(tabId, message);
  }
}

// ---------------------------------------------------------------------------
// Port registry — one entry per connected side panel.
// ---------------------------------------------------------------------------
// portId -> {port, tabId, busy}; busy: that panel is working on a message.
const ports = new Map();

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function getTabOrigin(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return originOf(tab && tab.url);
}

function broadcast(message, filterTabId) {
  for (const { port, tabId } of ports.values()) {
    if (filterTabId !== undefined && filterTabId !== null && tabId !== filterTabId) continue;
    try {
      port.postMessage(message);
    } catch {
      // Port likely already disconnected; onDisconnect cleanup will remove it.
    }
  }
}

// Lexi chat's questions (use a site, submit a form) go to the open side
// panels, in the chat; with none open, bridge-ask.js opens a window instead.
setPanelSurface({
  show(id, view) {
    if (!ports.size) return false;
    broadcast({ type: MSG.BRIDGE_ASK, id, view });
    return true;
  },
  done(id, answer) {
    broadcast({ type: MSG.BRIDGE_ASK_DONE, id, answer });
  },
});

// ---------------------------------------------------------------------------
// Screenshot capture — delegates to action-executor's screenshot tool so the
// panel's CAPTURE_SCREENSHOT (perception) path and the screenshot TOOL path
// share one implementation: same overlay hide/show, same
// non-active-tab handling, same downscale policy.
// ---------------------------------------------------------------------------

async function captureScreenshot(input, tabId) {
  const fullPage = !!(input && input.fullPage);
  const { ok, result, error } = await executeTool('screenshot', { fullPage }, tabId);
  if (!ok) throw new Error(error || 'Screenshot capture failed.');
  return result;
}

// ---------------------------------------------------------------------------
// Page extraction
// ---------------------------------------------------------------------------

async function extractPage(input, tabId) {
  const mode = (input && input.mode) || 'both';
  const result = { mode, truncated: false };

  // The panel's chat capture (page-capture.js): whole text + selection/scroll
  // offsets, or a PDF's bytes. A content-script error is passed back as
  // `error`, so the panel can tell "no access" from "this page broke".
  if (input && input.full) {
    const page = await sendToContentScript(tabId, {
      type: MSG.CS_EXTRACT,
      mode: 'text',
      full: true,
      noPdfBytes: !!input.noPdfBytes,
    });
    const { type: _csType, ...fields } = page || {};
    return { ...fields, ...result, mode: 'text', full: true };
  }

  if (mode === 'text' || mode === 'both') {
    const page = await sendToContentScript(tabId, { type: MSG.CS_EXTRACT, mode });
    result.text = page && page.text;
    result.truncated = !!(page && page.truncated);
    result.title = page && page.title;
    result.url = page && page.url;
  }
  if (mode === 'interactive' || mode === 'both') {
    const idx = await sendToContentScript(tabId, { type: MSG.CS_INDEX });
    result.elements = (idx && idx.elements) || [];
    result.signals = (idx && idx.signals) || null;
    // Interactive-only reads still report where the tab is, so the caller
    // notices navigations and leaving a run's allowed sites.
    if (!result.url && idx) {
      result.url = idx.url;
      result.title = idx.title;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Run scope — the host allowlist of the run on each tab (see
// src/agent/host-scope.js). Cached in memory for this SW lifetime and kept in
// chrome.storage.session so a SW restart mid-run still enforces it.
// ---------------------------------------------------------------------------

// tabId -> {allowedHosts}
const runScopes = new Map();

async function readStoredScopes() {
  const data = await chrome.storage.session.get(RUN_SCOPES_KEY).catch(() => ({}));
  return (data && data[RUN_SCOPES_KEY]) || {};
}

async function setRunScope(tabId, allowedHosts) {
  const hosts = normalizeAllowedHosts(allowedHosts);
  if (hosts.length) runScopes.set(tabId, { allowedHosts: hosts });
  else runScopes.delete(tabId);
  const stored = await readStoredScopes();
  if (hosts.length) stored[tabId] = { allowedHosts: hosts };
  else delete stored[tabId];
  await chrome.storage.session.set({ [RUN_SCOPES_KEY]: stored }).catch(() => {});
}

async function getRunScope(tabId) {
  if (tabId === undefined || tabId === null) return null;
  if (runScopes.has(tabId)) return runScopes.get(tabId);
  const stored = await readStoredScopes();
  const scope = stored[tabId] || null;
  if (scope) runScopes.set(tabId, scope);
  return scope;
}

/** Is the element a call acts on a search box or button, or a plain link?
 * No ref = the focused element (press_key). */
async function elementFacts(tabId, ref) {
  try {
    const info = await sendToContentScript(tabId, { type: MSG.CS_FIELD_INFO, ref: ref || null });
    return {
      isSearch: !!(info && info.isSearch),
      isLink: !!(info && info.isLink),
      nothingFocused: !!(info && info.nothingFocused),
    };
  } catch {
    return { isSearch: false, isLink: false, nothingFocused: false };
  }
}

// The classes where the target element decides whether a call only browses.
const ELEMENT_CHECKED_CLASSES = new Set(['CLICK', 'TYPE', 'SUBMIT', 'KEY', 'KEY_PRESS']);

/** The SW-derived facts permissionManager.check needs beyond origin + class. */
async function policyContext(tabId, toolName, input, actionClass) {
  const scope = await getRunScope(tabId);
  const ref = input && input.ref;
  // Only a key press acts on the focused element; anything else needs its ref.
  const checkElement = ELEMENT_CHECKED_CLASSES.has(actionClass) && (ref || toolName === 'press_key');
  const facts = checkElement ? await elementFacts(tabId, ref) : {};
  return {
    allowedHosts: scope ? scope.allowedHosts : [],
    targetUrl: toolName === 'navigate' && input ? input.url : null,
    isBack: toolName === 'go_back',
    isSearch: !!facts.isSearch,
    isLink: !!facts.isLink,
    nothingFocused: !!facts.nothingFocused,
  };
}

// ---------------------------------------------------------------------------
// Key validation
// ---------------------------------------------------------------------------

async function validateKey(apiKey) {
  if (!apiKey) return { valid: false, error: 'No API key provided.' };
  try {
    const res = await fetch(ANTHROPIC_MODELS_URL, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true',
      },
    });
    if (res.status === 401 || res.status === 403) {
      return { valid: false, error: 'That key was rejected by Anthropic (unauthorized).' };
    }
    if (!res.ok) {
      return { valid: false, error: `Anthropic returned HTTP ${res.status}.` };
    }
    return { valid: true, error: null };
  } catch (err) {
    return { valid: false, error: `Could not reach Anthropic: ${err && err.message}` };
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.API_KEY,
    STORAGE_KEYS.MODEL,
    STORAGE_KEYS.PROVIDER,
    STORAGE_KEYS.AUTH_MODE,
    STORAGE_KEYS.EXTENSION_TOKEN,
    STORAGE_KEYS.ACCOUNT_INFO,
  ]);
  const apiKey = data[STORAGE_KEYS.API_KEY] || null;
  const token = data[STORAGE_KEYS.EXTENSION_TOKEN] || null;

  // Effective auth mode. Exactly one path is ever selected (no runtime
  // fallback): an explicit AUTH_MODE wins; otherwise a token means account,
  // a bare API key means the BYOK escape hatch, and neither means signed out.
  let authMode = data[STORAGE_KEYS.AUTH_MODE] || null;
  if (authMode === 'account' && !token) authMode = null;
  if (!authMode) authMode = token ? 'account' : apiKey ? 'byok' : null;

  return {
    apiKey,
    model: data[STORAGE_KEYS.MODEL] || null,
    provider: data[STORAGE_KEYS.PROVIDER] || null,
    authMode,
    extensionToken: token,
    accountInfo: data[STORAGE_KEYS.ACCOUNT_INFO] || null,
  };
}

// ---------------------------------------------------------------------------
// Account auth — sign-in handoff, sign-out/revoke, session fetch.
// ---------------------------------------------------------------------------

/**
 * SIGN_IN_START: mint a single-use nonce into TRUSTED session storage and open
 * the lexi-frontend connect page in a new tab. The connect page authenticates
 * the browser's Clerk session and relays a token back via onMessageExternal.
 */
async function startSignIn() {
  const nonce = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random()}`;
  if (chrome.storage.session) {
    await chrome.storage.session.set({ [CONNECT_NONCE_KEY]: nonce });
  }
  // Resolve the connect page from the ACTIVE channel (prod app.getlexi.io or
  // staging.getlexi.io), so a channel flip sends new sign-ins to the matching
  // connect page without a new build. ensureActiveConfig (not the cache-first
  // getActiveConfig) so a brand-new install whose first background refresh has
  // not landed yet resolves the channel NOW rather than defaulting to prod —
  // otherwise a CWS reviewer on a staging build who clicks Sign in within the
  // first few seconds would be sent to the prod connect page.
  const { connect_url: connectUrl } = await ensureActiveConfig();
  await chrome.tabs.create({ url: `${connectUrl}?state=${encodeURIComponent(nonce)}` });
  return null; // no reply — the panel waits for the AUTH_CHANGED broadcast
}

/**
 * SIGN_OUT: best-effort server revoke (instant kill-switch), then clear the
 * three account keys locally and broadcast the change. Any stored BYOK key is
 * left untouched.
 */
async function signOut() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.EXTENSION_TOKEN);
  const token = stored[STORAGE_KEYS.EXTENSION_TOKEN];
  if (token) {
    try {
      const { api_base: apiBase } = await getActiveConfig();
      await fetch(`${apiBase}${REVOKE_PATH}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
    } catch {
      // Revoke is best-effort; the local clear below still signs the user out.
    }
  }
  await clearAccountKeys();
  broadcast({ type: MSG.AUTH_CHANGED, signedOut: true });
  return { type: MSG.AUTH_CHANGED, signedOut: true };
}

async function clearAccountKeys() {
  await chrome.storage.local.remove([
    STORAGE_KEYS.AUTH_MODE,
    STORAGE_KEYS.EXTENSION_TOKEN,
    STORAGE_KEYS.ACCOUNT_INFO,
  ]);
}

/**
 * GET_SESSION: fetch the account identity + usage meter for the account chip.
 * A 401 means the session was revoked/expired: clear it and report `expired`
 * so the panel shows the re-auth banner (never a silent BYOK fallback).
 */
async function getSession() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.EXTENSION_TOKEN);
  const token = stored[STORAGE_KEYS.EXTENSION_TOKEN];
  if (!token) return { type: MSG.SESSION, ok: false, signedOut: true, error: 'Not signed in.' };
  try {
    const { api_base: apiBase } = await getActiveConfig();
    const res = await fetch(`${apiBase}${SESSION_PATH}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      await clearAccountKeys();
      broadcast({ type: MSG.AUTH_CHANGED, expired: true });
      return { type: MSG.SESSION, ok: false, expired: true, error: 'Session expired.' };
    }
    if (!res.ok) return { type: MSG.SESSION, ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    if (data && data.account) {
      await chrome.storage.local.set({ [STORAGE_KEYS.ACCOUNT_INFO]: data.account });
    }
    return {
      type: MSG.SESSION,
      ok: true,
      account: data.account,
      usage: data.usage,
      models: data.models,
    };
  } catch (err) {
    return { type: MSG.SESSION, ok: false, error: (err && err.message) || 'Network error.' };
  }
}

/**
 * Validate an inbound external LEXI_EXTENSION_CONNECT handoff. Pure so the SW
 * message logic (and tests) can assert the origin + replay-nonce checks.
 * @returns {boolean} true iff the message may be trusted.
 */
function isValidConnectMessage(message, senderOrigin, storedNonce) {
  if (!message || message.type !== MSG.CONNECT_RECEIVED) return false;
  if (!senderOrigin || !CONNECT_ORIGINS.includes(senderOrigin)) return false;
  if (!storedNonce || !message.state || message.state !== storedNonce) return false;
  if (!message.token) return false;
  return true;
}

/** onMessageExternal handler for the connect-page token handoff. */
async function handleExternalConnect(message, sender) {
  const senderOrigin = sender && sender.origin;
  await carriedOver;
  const sessionData = chrome.storage.session
    ? await chrome.storage.session.get(CONNECT_NONCE_KEY)
    : {};
  const storedNonce = sessionData[CONNECT_NONCE_KEY];
  if (!isValidConnectMessage(message, senderOrigin, storedNonce)) return { ok: false };

  await chrome.storage.local.set({
    [STORAGE_KEYS.AUTH_MODE]: 'account',
    [STORAGE_KEYS.EXTENSION_TOKEN]: message.token,
    [STORAGE_KEYS.ACCOUNT_INFO]: message.account || null,
  });
  if (chrome.storage.session) await chrome.storage.session.remove(CONNECT_NONCE_KEY);
  broadcast({ type: MSG.AUTH_CHANGED, signedIn: true, account: message.account || null });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// EXEC_TOOL
// ---------------------------------------------------------------------------

// The tools whose risk depends on the element they act on (a button labelled
// "Pay now" makes a click a PAY).
const NAMED_TARGET_TOOLS = new Set(['click', 'type_text', 'select_option']);

/** A remote call's input with the element's accessible name read from the
 * page itself, never taken from the caller. */
async function withPageElementName(tabId, tool, input) {
  if (!NAMED_TARGET_TOOLS.has(tool) || !input || !input.ref) return input;
  try {
    const info = await sendToContentScript(tabId, { type: MSG.CS_FIELD_INFO, ref: input.ref });
    return { ...input, elementName: (info && info.name) || '' };
  } catch {
    return { ...input, elementName: '' };
  }
}

/**
 * Run one tool call on a tab behind the policy gate. Returns
 * {toolUseId, ok, result, error, code}; code is 'blocked' |
 * 'needs_confirmation' | 'declined' | 'tool_failed' when ok is false.
 *
 * remote: the call comes from the browser bridge (Lexi's server-side chat),
 * not the side panel. Stored per-site grants are ignored, and anything short
 * of 'allow' runs only if `approved`: the user said yes to the tab's site when
 * the bridge asked, or turned Auto on. anySite: the user turned Auto on, so a
 * download may be redirected to any site not on the denylist.
 */
async function execTool(message, tabId, { remote = false, approved = false, anySite = false } = {}) {
  const { toolUseId } = message;
  // The tool name arrives under different keys depending on the caller:
  // sidepanel.js's own-key chat sends `toolName`, the bridge sends `tool`,
  // and `name` is the Anthropic tool_use field. Accept all three.
  const tool = message.tool ?? message.name ?? message.toolName;
  const input = remote ? await withPageElementName(tabId, tool, message.input) : message.input;

  // The SW is the execution boundary. Derive the policy here from the LIVE
  // tab origin (never a caller-supplied value) and the SW's own classification
  // of the call, including the target element's accessible name.
  const origin = await getTabOrigin(tabId).catch(() => null);
  const actionClass = permissionManager.classifyAction(tool, input);
  const context = await policyContext(tabId, tool, input, actionClass);
  if (remote) context.ignoreGrants = true;
  const policy = await permissionManager.check(origin, actionClass, 'manual', toolUseId, context);

  // Hard denylist / browser-internal scheme: never execute.
  if (policy.decision === 'block') {
    return { toolUseId, ok: false, result: null, error: policy.reason, code: 'blocked' };
  }

  // A remote call runs on the user's yes to the site. From an own page, a
  // RISKY_CLASSES action MUST carry a stored grant. Without either (policy is
  // still 'confirm'), refuse, so an unconfirmed pay/delete/submit never runs.
  const needsYes = remote ? !approved : RISKY_CLASSES.includes(actionClass);
  if (policy.decision !== 'allow' && needsYes) {
    return {
      toolUseId,
      ok: false,
      result: null,
      error: `"${actionClass}" requires explicit confirmation, which was not on record — not executing.`,
      code: 'needs_confirmation',
    };
  }

  if (origin && toolUseId && !remote) {
    // Best-effort cleanup of any once-grant this call was consuming.
    await permissionManager.consumeOnceGrant(origin, actionClass, toolUseId).catch(() => {});
  }

  try {
    const { ok, result, error } = await executeTool(tool, input, tabId, {
      allowedHosts: anySite ? [] : context.allowedHosts,
    });
    return { toolUseId, ok: !!ok, result: result ?? null, error: error || null, code: ok ? null : 'tool_failed' };
  } catch (err) {
    return { toolUseId, ok: false, result: null, error: (err && err.message) || String(err), code: 'tool_failed' };
  }
}

// ---------------------------------------------------------------------------
// Control mode — attach the debugger up-front for a run, where the user has
// turned that on for the site, so the tab is driven with TRUSTED CDP input
// events. Everywhere else actions use the synthetic-event fallback.
// ---------------------------------------------------------------------------

async function attachForRun(tabId) {
  try {
    if (!isCdpAvailable()) return;
    const origin = await getTabOrigin(tabId).catch(() => null);
    const enabled = origin ? await permissionManager.isAgentEnabled(origin) : false;
    if (enabled) await attach(tabId);
  } catch (_e) {
    // DebuggerBusyError (DevTools open), permission denied, or a closed tab:
    // stay on synthetic events. cdp-driver left its state clean on a failed
    // attach.
  }
}

// ---------------------------------------------------------------------------
// Browser bridge — Lexi's server-side chat driving a tab in this browser, on
// the sites the user lets it use (bridge-client.js, docs/browser-bridge.md).
// ---------------------------------------------------------------------------

const bridge = createBridge({
  execTool,
  setRunScope,
  startControl: async (tabId) => {
    await sendToContentScript(tabId, { type: MSG.CS_OVERLAY, show: true }).catch(() => {});
    await attachForRun(tabId);
  },
  endControl: async (tabId) => {
    await setRunScope(tabId, []).catch(() => {});
    await detach(tabId).catch(() => {});
    await sendToContentScript(tabId, { type: MSG.CS_OVERLAY, show: false }).catch(() => {});
  },
  // wait_for_user: the banner on the page, and what the page shows now.
  waitPoll: (tabId, text) => sendToContentScript(tabId, { type: MSG.CS_WAIT_POLL, text }),
  // The wait is over: banner off, and when the session goes on the acting
  // border on (also on a page the user reached meanwhile). After Stop or the
  // session's end (overlay false) the border stays off.
  waitEnd: async (tabId, { overlay = true } = {}) => {
    await sendToContentScript(tabId, { type: MSG.CS_WAIT_END });
    await sendToContentScript(tabId, { type: MSG.CS_OVERLAY, show: !!overlay });
  },
  // Where a click / Enter on an element would take the tab (link, form).
  fieldInfo: (tabId, ref) => sendToContentScript(tabId, { type: MSG.CS_FIELD_INFO, ref: ref || null }),
  onAuthExpired: async () => {
    await clearAccountKeys();
    broadcast({ type: MSG.AUTH_CHANGED, expired: true });
  },
});

// A downloaded update: the cue, and installing it when nothing is running.
const updates = createUpdateReady({
  broadcast,
  working: () => bridge.working() || [...ports.values()].some((entry) => entry.busy),
  settled: () => bridge.settled(),
  release: () => bridge.prepareRestart(),
});

// ---------------------------------------------------------------------------
// Central message handler — shared by the Port channel (side panel) and the
// one-off chrome.runtime.onMessage channel (options page).
// ---------------------------------------------------------------------------

async function handleMessage(message, senderTabIdHint, { fromPort = false } = {}) {
  if (!message || !message.type) return null;
  const tabId = message.tabId !== undefined ? message.tabId : senderTabIdHint;

  switch (message.type) {
    case MSG.HEARTBEAT:
      return { type: MSG.HEARTBEAT_ACK };

    case MSG.EXTRACT_PAGE: {
      const page = await extractPage(message.input || message, tabId);
      return { type: MSG.PAGE_CONTENT, ...page };
    }

    case MSG.CAPTURE_SCREENSHOT: {
      const shot = await captureScreenshot(message.input || message, tabId);
      return { type: MSG.SCREENSHOT_RESULT, ...shot };
    }

    case MSG.EXEC_TOOL: {
      const result = await execTool(message, tabId);
      return { type: MSG.TOOL_RESULT, ...result };
    }

    case MSG.CHECK_SITE_POLICY: {
      const { origin, actionClass, approvalMode, toolUseId } = message;
      // Prefer the live tab origin over the client-supplied one so the hard
      // denylist / scheme block can never be bypassed by a null or stale
      // client origin (e.g. when the panel never got a successful page
      // observation, leaving its lastKnownUrl null).
      const liveOrigin = await getTabOrigin(tabId).catch(() => null);
      const effectiveOrigin = liveOrigin || origin;
      const context = await policyContext(tabId, message.name, message.input, actionClass);
      const decision = await permissionManager.check(effectiveOrigin, actionClass, approvalMode, toolUseId, context);
      return { type: MSG.SITE_POLICY_RESULT, toolUseId, ...decision };
    }

    case MSG.KEY_VALIDATE: {
      const result = await validateKey(message.apiKey);
      return { type: MSG.KEY_VALIDATE_RESULT, ...result };
    }

    case MSG.GET_SETTINGS: {
      const settings = await getSettings();
      return { type: MSG.SETTINGS, ...settings };
    }

    case MSG.SIGN_IN_START:
      return startSignIn();

    case MSG.SIGN_OUT:
      return signOut();

    case MSG.GET_SESSION:
      return getSession();

    case MSG.SETTINGS: {
      // Broadcast from options.js after a write — forward to every open panel.
      broadcast(message);
      return null;
    }

    case MSG.AGENT_START: {
      // A run begins on a tab: paint the page's own "Lexi is acting"
      // border/pill. The overlay is torn down on AGENT_STOP / onDetach below.
      if (tabId !== undefined && tabId !== null) {
        // The run's host allowlist. Only the side panel's Port may set it
        // (content scripts can reach onMessage too); every AGENT_START
        // replaces the previous run's scope, so an unscoped run never
        // inherits one.
        if (fromPort) await setRunScope(tabId, message.allowedHosts);
        sendToContentScript(tabId, { type: MSG.CS_OVERLAY, show: true }).catch(() => {});
        // Attach the debugger at run start, not lazily on the first click, so
        // Chrome's debugging infobar appears at once. Best-effort: on any
        // failure the run stays on the synthetic-event fallback.
        void attachForRun(tabId);
      }
      return null;
    }

    case MSG.AGENT_STOP: {
      if (tabId !== undefined && tabId !== null) {
        await setRunScope(tabId, []).catch(() => {});
        await detach(tabId).catch(() => {});
        await sendToContentScript(tabId, { type: MSG.CS_OVERLAY, show: false }).catch(() => {});
      } else {
        await detachAll().catch(() => {});
      }
      return { type: MSG.AGENT_STOP, acked: true };
    }

    case MSG.PORT_HELLO:
      return null;

    case MSG.GET_BRIDGE_STATUS:
      // `wake`: the panel is about to send, so a bridge waiting out a
      // reconnect delay tries again now (status() itself changes nothing).
      if (message.wake) bridge.sync({ now: true }).catch(() => {});
      return bridge.status();

    // The user sent a message from the side panel / its answer ended. Only
    // the panel's own port: a content script must not reopen a closed tab.
    case MSG.BRIDGE_TURN_START:
      if (fromPort) await bridge.turnStarted();
      return { type: MSG.BRIDGE_TURN_START, ok: fromPort };

    case MSG.BRIDGE_TURN_END:
      if (fromPort) bridge.turnEnded();
      return null;

    case MSG.BRIDGE_STOP_TURN: {
      // Stop in the side panel: end the browser sessions this turn used.
      if (!fromPort) return { type: MSG.BRIDGE_STOP_TURN, ok: false, stopped: [] };
      const { stopped } = await bridge.stopTurn(message.since);
      return { type: MSG.BRIDGE_STOP_TURN, ok: true, stopped };
    }

    case MSG.UPDATE_RESTART:
      // "Restart Lexi" in the side panel's update bar (only its own port).
      return fromPort ? updates.restart(message.draft) : null;

    case MSG.OFFER_PANEL_TAB:
      // Only the side panel's own port can offer a tab of the user's: a
      // runtime message could come from a content script.
      if (fromPort) await offerTab(message.tabId);
      return { type: MSG.OFFER_PANEL_TAB, ok: fromPort };

    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Request-type -> reply-type map, used when handleMessage THROWS so the error
// reply still carries the type the requester is waiting on (sidepanel.js's
// waitForPortMessage keys its pending queue by reply type; without this, a
// failed EXTRACT_PAGE would answer with type EXTRACT_PAGE and the panel would
// sit silent until its timeout instead of surfacing the real error).
// ---------------------------------------------------------------------------

const REPLY_TYPES = {
  [MSG.EXTRACT_PAGE]: MSG.PAGE_CONTENT,
  [MSG.CAPTURE_SCREENSHOT]: MSG.SCREENSHOT_RESULT,
  [MSG.EXEC_TOOL]: MSG.TOOL_RESULT,
  [MSG.CHECK_SITE_POLICY]: MSG.SITE_POLICY_RESULT,
  [MSG.KEY_VALIDATE]: MSG.KEY_VALIDATE_RESULT,
  [MSG.GET_SETTINGS]: MSG.SETTINGS,
  [MSG.GET_SESSION]: MSG.SESSION,
  [MSG.SIGN_OUT]: MSG.AUTH_CHANGED,
};

function errorReplyFor(message, err) {
  return {
    type: (message && (REPLY_TYPES[message.type] || message.type)) || null,
    requestId: message && message.requestId,
    toolUseId: message && message.toolUseId,
    ok: false,
    error: (err && err.message) || String(err),
  };
}

// ---------------------------------------------------------------------------
// chrome.runtime.onConnect — the side panel's long-lived Port.
// ---------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME || !port.sender || port.sender.id !== chrome.runtime.id) {
    port.disconnect();
    return;
  }

  const portId = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random()}`;
  const entry = { port, tabId: null, busy: false };
  ports.set(portId, entry);
  updates.show(port).catch(() => {});
  // A panel opened while Lexi is asking shows the question too.
  for (const { id, view } of panelQuestions()) {
    try {
      port.postMessage({ type: MSG.BRIDGE_ASK, id, view });
    } catch {
      // Disconnected already.
    }
  }

  port.onMessage.addListener((message) => {
    if (message && message.type === MSG.PORT_HELLO && message.tabId !== undefined) {
      entry.tabId = message.tabId;
      return;
    }
    if (message && message.type === MSG.PANEL_BUSY) {
      entry.busy = !!message.busy;
      return;
    }

    const tabId = message && message.tabId !== undefined ? message.tabId : entry.tabId;
    handleMessage(message, tabId, { fromPort: true })
      .then((response) => {
        if (response) {
          // A caller may stamp a `requestId` on a request to match it with
          // its reply; echo it verbatim. sidepanel.js sends none.
          if (message && message.requestId !== undefined) {
            response.requestId = message.requestId;
          }
          try {
            port.postMessage(response);
          } catch {
            // Port may have disconnected mid-flight; onDisconnect handles cleanup.
          }
        }
      })
      .catch((err) => {
        try {
          port.postMessage(errorReplyFor(message, err));
        } catch {
          // ignore
        }
      });
  });

  port.onDisconnect.addListener(() => {
    ports.delete(portId);
    if (!ports.size) panelsGone();
    if (entry.tabId !== undefined && entry.tabId !== null) {
      setRunScope(entry.tabId, []).catch(() => {});
      detach(entry.tabId).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// chrome.runtime.onMessage — one-off messages (options.js: KEY_VALIDATE,
// GET_SETTINGS, and the post-write SETTINGS broadcast).
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  // A tab's selection change is for the side panel (page-capture.js), not us.
  if (message && message.type === 'LEXI_CS_SELECTION') return false;
  if (message && message.type === MSG.BRIDGE_ASK_ANSWER) {
    // Needs the sender (only the ask page in its own window may answer).
    sendResponse({ ok: answerAsk(message.id, message.answer, sender) });
    return false;
  }
  const tabId = sender.tab && sender.tab.id;
  handleMessage(message, tabId)
    .then((response) => sendResponse(response))
    .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true; // keep the message channel open for the async sendResponse
});

// ---------------------------------------------------------------------------
// chrome.runtime.onMessageExternal — the ONLY cross-origin surface. The
// lexi-frontend /extension/connect page (gated by manifest
// externally_connectable) relays the minted account token here. Every message
// is origin- + replay-nonce-verified in handleExternalConnect before anything
// is written to storage; a mismatched origin/nonce/type is silently rejected.
// ---------------------------------------------------------------------------

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  handleExternalConnect(message, sender)
    .then((response) => sendResponse(response))
    .catch(() => sendResponse({ ok: false }));
  return true; // async sendResponse
});

// ---------------------------------------------------------------------------
// chrome.debugger.onDetach — Chrome's own infobar "Cancel", DevTools takeover,
// or a crashed/closed target all land here. Treat it as an implicit stop.
//
// The full build declares "debugger" at install, but the chat-only lite build
// does not, and there chrome.debugger is undefined. So this registration MUST
// be guarded — touching chrome.debugger.onDetach unconditionally would throw
// at module evaluation and kill the entire service worker (no ports, no
// messaging, nothing). If the permission is ever added later,
// permissions.onAdded re-runs the registration.
// ---------------------------------------------------------------------------

function onDebuggerDetach(source) {
  const tabId = source && source.tabId;
  if (tabId === undefined || tabId === null) return;
  // Chrome detached the session out from under us (infobar Cancel, DevTools
  // takeover, target closed). cdp-driver never calls chrome.debugger.detach in
  // this path, so we must sync its tracked-attached set here or a later attach
  // would wrongly no-op. See cdp-driver.forgetDetached contract.
  forgetDetached(tabId);
  sendToContentScript(tabId, { type: MSG.CS_OVERLAY, show: false }).catch(() => {});
  bridge.onTabStopped(tabId).catch(() => {});
}

function registerDebuggerDetachListener() {
  if (!chrome.debugger || !chrome.debugger.onDetach) return false;
  if (!chrome.debugger.onDetach.hasListener(onDebuggerDetach)) {
    chrome.debugger.onDetach.addListener(onDebuggerDetach);
  }
  return true;
}

if (!registerDebuggerDetachListener() && chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener((added) => {
    if (added && added.permissions && added.permissions.includes('debugger')) {
      registerDebuggerDetachListener();
    }
  });
}

// ---------------------------------------------------------------------------
// Install / startup — panel-open-on-click, session storage access level, and
// the 30s keepalive alarm that (alongside the open Port and any active
// debugger attach) keeps this SW alive through a multi-step run.
// ---------------------------------------------------------------------------

const KEEPALIVE_ALARM = 'keepalive';
// Low-frequency alarm that re-polls the channel control plane so a server-side
// LEXI_EXTENSION_CHANNEL flip reaches an already-running SW within ~30 min
// without a browser restart (the control plane itself caches for 5 min).
const CHANNEL_REFRESH_ALARM = 'channel-refresh';

function setup() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  if (chrome.storage.session && chrome.storage.session.setAccessLevel) {
    chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  }
  // The Anthropic API key lives in chrome.storage.local, whose default access
  // level is TRUSTED_AND_UNTRUSTED_CONTEXTS — i.e. readable by injected content
  // scripts. Restrict it to trusted contexts (panel/options/SW) so a content
  // script (which runs in the isolated world alongside untrusted page JS) can
  // never chrome.storage.local.get the key. This is the SPEC's stated design.
  if (chrome.storage.local && chrome.storage.local.setAccessLevel) {
    chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  }
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.create(CHANNEL_REFRESH_ALARM, { periodInMinutes: 30 });
  // Resolve the active channel up-front on install/startup (cache-first: a
  // failure just leaves the previous cache / baked prod default in place).
  refreshChannelConfig().catch(() => {});
}

chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(setup);

// Alarm tick. KEEPALIVE is a no-op whose only job is to give Chrome a recurring
// event so it does not tear the SW down mid multi-step run (state lives
// in chrome.storage / the ports Map). CHANNEL_REFRESH re-polls the control
// plane so a channel flip propagates to a long-lived SW.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHANNEL_REFRESH_ALARM) {
    refreshChannelConfig().catch(() => {});
    return;
  }
  if (alarm.name !== KEEPALIVE_ALARM) return;
  // Also revives the bridge socket after Chrome stopped an idle worker.
  bridge.sync().catch(() => {});
  updates.installIfIdle().catch(() => {});
});

// The bridge follows sign-in, its switch, the user's sites, the host access
// it needs and the backend channel.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (
    changes[STORAGE_KEYS.EXTENSION_TOKEN] ||
    changes[STORAGE_KEYS.AUTH_MODE] ||
    changes[STORAGE_KEYS.BRIDGE_ENABLED] ||
    changes[STORAGE_KEYS.BRIDGE_SITES] ||
    changes[LEXI_CHANNEL_CONFIG]
  ) {
    bridge.sync({ now: true }).catch(() => {});
  }
  if (changes[STORAGE_KEYS.BRIDGE_MODE]) bridge.onModeChanged().catch(() => {});
});
if (chrome.permissions) {
  for (const event of [chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
    if (event) event.addListener(() => bridge.sync({ now: true }).catch(() => {}));
  }
}
bridge.sync().catch(() => {});

// Note: we deliberately do NOT declare/use the "webNavigation" permission to
// proactively invalidate the injected-tabs cache on SPA/full navigations —
// that would need a permission this extension doesn't request. Instead,
// sendToContentScript()'s catch-and-reinject retry (above) handles a stale
// cache reactively: if a navigated tab no longer has a live content script,
// the first failed sendMessage triggers a fresh inject-and-retry.

chrome.tabs.onRemoved.addListener((tabId) => {
  injectedTabs.delete(tabId);
  detach(tabId).catch(() => {});
  setRunScope(tabId, []).catch(() => {});
  bridge.onTabRemoved(tabId).catch(() => {});
});
