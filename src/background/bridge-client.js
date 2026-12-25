// src/background/bridge-client.js
//
// The extension end of the browser bridge: a WebSocket from this service
// worker to Lexi's backend, over which Lexi's server-side chat drives a tab in
// this browser once the user lets it (Options → "Lexi chat in this browser").
// Wire protocol: docs/browser-bridge.md.
//
// Chat may use any site, but a session only acts on the sites the user lets
// it: those on their list (Options), and others they allow when Lexi asks
// (bridge-ask.js) as the session opens a site, navigates to one, or finds its
// tab on one after a link (in the side panel, else a window). One yes covers
// everything on that site. In Auto mode (BRIDGE_MODE) nothing is asked. Every
// tool call runs through the service worker's execTool in remote mode: the
// denylist, sensitive-field blocks and the session's run scope apply in both
// modes, stored Agent Mode grants don't.
// A session's tab is a background tab in a "Lexi" tab group with the red
// acting border, or the user's own tab when the side panel offered it with
// their message (`open` with `tab_id`): then the session works where the user
// is, with the same asks, and never closes that tab.
// A new session does not open a tab when one is there to reuse: first a tab
// Lexi opened earlier that no session holds now (a spare), then the user's
// active tab when it shows nothing they would miss (a new tab page, the
// "Connected!" sign-in page: src/agent/tab-reuse.js). Only then a new tab.
//
// ES module. createBridge() takes the service-worker helpers it needs, so this
// file has no import cycle with service-worker.js.

import {
  AGENT_MODE_AVAILABLE,
  STORAGE_KEYS,
  BRIDGE_TICKET_PATH,
  BRIDGE_WS_PATH,
  BRIDGE_PROTOCOL,
  BRIDGE_PING_MS,
  BRIDGE_BACKOFF_MS,
  BRIDGE_OPEN_TIMEOUT_MS,
  BRIDGE_TOOLS,
  BRIDGE_MODES,
  BRIDGE_SESSIONS_KEY,
  BRIDGE_HOST_ACCESS,
  BRIDGE_OFFERED_TABS_KEY,
  BRIDGE_LEXI_TABS_KEY,
  BRIDGE_WAIT_USER_DEFAULT_MS,
  BRIDGE_WAIT_USER_MAX_MS,
  PANEL_TAB_OFFER_MS,
} from '../config.js';
import { isTabNotInUse } from '../agent/tab-reuse.js';
import { normalizeAllowedHosts, httpHostOf, isAllowedHost } from '../agent/host-scope.js';
import { getActiveConfig } from './channel-config.js';
import { isDenylisted } from './permission-manager.js';
import { ask, settleAsks } from './bridge-ask.js';
import { executableRefusal, isExecutableName, urlFileName } from './download-policy.js';

const TAB_GROUP_TITLE = 'Lexi';
// A session the server stops using (a crashed turn never sends `close`) gives
// its tab back to the user after this long.
const SESSION_IDLE_MS = 5 * 60 * 1000;
// Fields the panel's agent loop adds to a tool input. A remote caller must not
// supply them: the element name decides risky-action classification, and the
// queue-time origin is the panel's own TOCTOU check.
const PANEL_ONLY_INPUT_FIELDS = ['elementName', 'elementText', 'originAtQueue'];
// wait_for_user looks at the page this often.
const WAIT_POLL_MS = 1000;
// ... and writes the session's lastUsed to storage this often (the idle sweep
// reads it after a service-worker restart).
const WAIT_SAVE_MS = 15000;

class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Whether the user lets Lexi chat use this browser: the switch is on and
 * Chrome still grants the host access it asked for. */
export async function bridgeAllowed() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.BRIDGE_ENABLED);
  if (!data[STORAGE_KEYS.BRIDGE_ENABLED]) return false;
  return chrome.permissions.contains(BRIDGE_HOST_ACCESS).catch(() => false);
}

/** The hosts Lexi chat may use without asking. */
export async function trustedSites() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.BRIDGE_SITES);
  return normalizeAllowedHosts(data[STORAGE_KEYS.BRIDGE_SITES] || []);
}

async function trustSites(hosts) {
  const sites = await trustedSites();
  await chrome.storage.local.set({ [STORAGE_KEYS.BRIDGE_SITES]: [...new Set([...sites, ...hosts])] });
}

/** Whether the user turned Auto on: nothing is asked. */
async function autoMode() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.BRIDGE_MODE);
  return data[STORAGE_KEYS.BRIDGE_MODE] === BRIDGE_MODES.AUTO;
}

/** "www.example.com" -> "example.com": a site covers its subdomains. */
function bareHost(host) {
  return String(host || '').replace(/^www\./, '');
}

async function accountToken() {
  const data = await chrome.storage.local.get([STORAGE_KEYS.AUTH_MODE, STORAGE_KEYS.EXTENSION_TOKEN]);
  const token = data[STORAGE_KEYS.EXTENSION_TOKEN] || null;
  const mode = data[STORAGE_KEYS.AUTH_MODE] || null;
  return token && (!mode || mode === 'account') ? token : null;
}

async function tabExists(tabId) {
  if (typeof tabId !== 'number') return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

async function offeredTabs() {
  const data = await chrome.storage.session.get(BRIDGE_OFFERED_TABS_KEY).catch(() => ({}));
  const offers = data && data[BRIDGE_OFFERED_TABS_KEY];
  return offers && typeof offers === 'object' ? offers : {};
}

/** The side panel sent this tab with the user's message: Lexi chat may work
 * in it for a while (PANEL_TAB_OFFER_MS). */
export async function offerTab(tabId) {
  if (typeof tabId !== 'number') return;
  const now = Date.now();
  const offers = Object.fromEntries(
    Object.entries(await offeredTabs()).filter(([, at]) => now - at < PANEL_TAB_OFFER_MS),
  );
  offers[tabId] = now;
  await chrome.storage.session.set({ [BRIDGE_OFFERED_TABS_KEY]: offers }).catch(() => {});
}

async function wasOffered(tabId) {
  const at = (await offeredTabs())[tabId];
  return typeof at === 'number' && Date.now() - at < PANEL_TAB_OFFER_MS;
}

async function pageOf(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return { url: tab.url || tab.pendingUrl || '', title: tab.title || '' };
}

/** Resolves once the tab has finished loading, or after timeoutMs. */
function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === 'complete' && !tab.pendingUrl) finish();
      })
      .catch(finish);
  });
}

/**
 * Point an existing tab at `url` and wait for that page to load (or
 * timeoutMs). Unlike waitForLoad, a tab still showing its old, loaded page
 * does not count: it has to start loading first.
 */
async function navigateAndWait(tabId, url, timeoutMs) {
  let started = false;
  let finish;
  const loaded = new Promise((resolve) => {
    finish = resolve;
  });
  const onUpdated = (id, info) => {
    if (id !== tabId) return;
    if (info.status === 'loading' || info.url) started = true;
    if (started && info.status === 'complete') finish();
  };
  const timer = setTimeout(finish, timeoutMs);
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    await chrome.tabs.update(tabId, { url });
    await loaded;
  } finally {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

/** Put the tab in the "Lexi" tab group, reusing the group if it still exists. */
async function addToLexiGroup(tabId) {
  if (!chrome.tabs.group) return;
  try {
    const [existing] = chrome.tabGroups ? await chrome.tabGroups.query({ title: TAB_GROUP_TITLE }) : [];
    if (existing) {
      await chrome.tabs.group({ groupId: existing.id, tabIds: [tabId] });
      return;
    }
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    if (chrome.tabGroups) await chrome.tabGroups.update(groupId, { title: TAB_GROUP_TITLE, color: 'green' });
  } catch {
    // Grouping only labels the tab; the session works without it.
  }
}

function cleanInput(input) {
  const out = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  for (const field of PANEL_ONLY_INPUT_FIELDS) delete out[field];
  return out;
}

/**
 * createBridge(deps) -> {sync, status, onModeChanged, onTabRemoved, onTabStopped}
 *
 * deps (service-worker helpers):
 *   execTool(message, tabId, {remote, approved, anySite})  -> {ok, result, error, code}
 *   setRunScope(tabId, allowedHosts)
 *   startControl(tabId)  - acting overlay + debugger attach where allowed
 *   endControl(tabId)    - clear scope, overlay off, debugger detached
 *   waitPoll(tabId, text) - show the waiting banner, -> {signals, url, submitted, changedAfterSubmit}
 *   waitEnd(tabId)       - banner off, acting border back
 *   onAuthExpired()      - the ticket endpoint rejected the session token
 */
export function createBridge({ execTool, setRunScope, startControl, endControl, waitPoll, waitEnd, onAuthExpired }) {
  /** @type {WebSocket|null} */
  let ws = null;
  let wsApiBase = null;
  let sentSites = [];
  let pingTimer = null;
  let retryTimer = null;
  let attempt = 0;
  let lastError = null;
  let connectionId = null;
  let syncChain = Promise.resolve();

  // sessionId -> {tabId, allowedHosts, lastUsed, userTab}; mirrored to session
  // storage. `userTab`: the user's own tab, offered by the side panel.
  const sessions = new Map();
  // tabId -> lastUsedAt for the tabs the bridge opened itself (mirrored to
  // session storage). One no session holds is a spare a new session reuses.
  const lexiTabs = new Map();
  // sessionIds whose tab is the user's right now (wait_for_user): no other
  // tool runs there until the wait ends.
  const waiting = new Set();
  let sessionsLoaded = false;
  // Picking a tab to reuse and claiming it for a session run one at a time,
  // so two sessions opening at once never get the same tab.
  let claimChain = Promise.resolve();
  function claimSerially(fn) {
    const run = claimChain.then(fn);
    claimChain = run.catch(() => {});
    return run;
  }

  async function loadSessions() {
    if (sessionsLoaded) return;
    const data = await chrome.storage.session.get([BRIDGE_SESSIONS_KEY, BRIDGE_LEXI_TABS_KEY]).catch(() => ({}));
    for (const [id, s] of Object.entries((data && data[BRIDGE_SESSIONS_KEY]) || {})) {
      if (!sessions.has(id)) sessions.set(id, s);
    }
    for (const [tabId, at] of Object.entries((data && data[BRIDGE_LEXI_TABS_KEY]) || {})) {
      if (!lexiTabs.has(Number(tabId))) lexiTabs.set(Number(tabId), Number(at) || 0);
    }
    sessionsLoaded = true;
  }

  async function saveSessions() {
    await chrome.storage.session
      .set({
        [BRIDGE_SESSIONS_KEY]: Object.fromEntries(sessions),
        [BRIDGE_LEXI_TABS_KEY]: Object.fromEntries(lexiTabs),
      })
      .catch(() => {});
  }

  function heldTabIds() {
    return new Set([...sessions.values()].map((s) => s.tabId));
  }

  /** The tab the user is looking at: the active tab of the last-focused
   * normal window (an ask window is a popup, never this). */
  async function userActiveTab() {
    try {
      const win = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal'] });
      if (!win || win.type !== 'normal') return null;
      return (win.tabs || []).find((t) => t.active) || null;
    } catch {
      return null;
    }
  }

  /**
   * A tab a new session can work in instead of opening one, or null:
   * {tab, reused: 'lexi_tab'} a tab Lexi opened that no session holds (the
   * most recently used, in the focused window first), else
   * {tab, reused: 'blank_tab'} the user's active tab when it is not in use.
   * A tab a session holds is never picked.
   */
  async function reusableTab() {
    const held = heldTabIds();
    const active = await userActiveTab();
    const focusedWindowId = active ? active.windowId : null;
    const spares = [];
    for (const [tabId, at] of [...lexiTabs]) {
      if (held.has(tabId)) continue;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        lexiTabs.delete(tabId);
        continue;
      }
      spares.push({ tab, at });
    }
    spares.sort((a, b) => {
      const inA = a.tab.windowId === focusedWindowId ? 1 : 0;
      const inB = b.tab.windowId === focusedWindowId ? 1 : 0;
      return inB - inA || b.at - a.at;
    });
    if (spares.length) return { tab: spares[0].tab, reused: 'lexi_tab' };
    const extensionOrigin = chrome.runtime.getURL('').replace(/\/$/, '');
    if (active && !held.has(active.id) && isTabNotInUse(active, { extensionOrigin })) {
      return { tab: active, reused: 'blank_tab' };
    }
    return null;
  }

  function send(frame) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  // -- connection ---------------------------------------------------------

  /**
   * Bring the socket in line with the current state: connected while the user
   * is signed in and lets Lexi chat use this browser, closed otherwise.
   * `now` skips a pending reconnect delay (the user just changed something).
   */
  function sync({ now = false } = {}) {
    syncChain = syncChain.then(() => doSync(now)).catch(() => {});
    return syncChain;
  }

  async function doSync(now) {
    await sweepIdleSessions();
    const token = AGENT_MODE_AVAILABLE ? await accountToken() : null;
    if (!token || !(await bridgeAllowed())) {
      closeSocket();
      await endAllSessions();
      lastError = null;
      return;
    }
    const sites = await trustedSites();
    const { api_base: apiBase } = await getActiveConfig();
    if (ws && wsApiBase !== apiBase) closeSocket(); // the backend channel flipped
    if (ws) {
      if (ws.readyState === WebSocket.OPEN && sites.join(',') !== sentSites.join(',')) {
        if (send({ type: 'sites', sites, any_site: true })) sentSites = sites;
      }
      return;
    }
    if (retryTimer) {
      if (!now) return;
      clearTimeout(retryTimer);
      retryTimer = null;
      attempt = 0;
    }
    await connect(apiBase, token, sites);
  }

  async function connect(apiBase, token, sites) {
    let ticket;
    try {
      const res = await fetch(`${apiBase}${BRIDGE_TICKET_PATH}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      if (res.status === 401) {
        lastError = 'Your Lexi session expired. Sign in again.';
        await onAuthExpired();
        return;
      }
      if (!res.ok) throw new Error(`Lexi refused the connection (HTTP ${res.status}).`);
      ticket = (await res.json()).ticket;
      if (!ticket) throw new Error('Lexi sent no connection ticket.');
    } catch (err) {
      lastError = (err && err.message) || 'Could not reach Lexi.';
      scheduleRetry();
      return;
    }

    const url = new URL(BRIDGE_WS_PATH, apiBase.replace(/^http/, 'ws'));
    url.searchParams.set('ticket', ticket);
    const socket = new WebSocket(url.toString());
    ws = socket;
    wsApiBase = apiBase;

    socket.onopen = () => {
      if (ws !== socket) return;
      attempt = 0;
      lastError = null;
      sentSites = sites;
      send({
        type: 'hello',
        protocol: BRIDGE_PROTOCOL,
        extension_version: chrome.runtime.getManifest().version,
        sites,
        any_site: true,
      });
      pingTimer = setInterval(() => {
        send({ type: 'ping' });
        sweepIdleSessions().catch(() => {});
      }, BRIDGE_PING_MS);
    };
    socket.onmessage = (event) => {
      if (ws === socket) onFrame(event.data);
    };
    socket.onerror = () => {
      if (ws === socket && !lastError) lastError = 'The connection to Lexi failed.';
    };
    socket.onclose = (event) => {
      if (ws !== socket) return; // closed on purpose by closeSocket()
      dropSocket();
      lastError = event.code === 4401 ? 'Lexi refused the connection ticket.' : lastError || 'Disconnected from Lexi.';
      scheduleRetry();
    };
  }

  function dropSocket() {
    ws = null;
    wsApiBase = null;
    connectionId = null;
    sentSites = [];
    clearInterval(pingTimer);
    pingTimer = null;
  }

  function closeSocket() {
    clearTimeout(retryTimer);
    retryTimer = null;
    attempt = 0;
    if (!ws) return;
    const socket = ws;
    dropSocket();
    try {
      socket.close(1000, 'bridge off');
    } catch {
      // Already closing.
    }
  }

  function scheduleRetry() {
    if (retryTimer) return;
    const delay = BRIDGE_BACKOFF_MS[Math.min(attempt, BRIDGE_BACKOFF_MS.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      sync();
    }, delay);
  }

  function onFrame(data) {
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'welcome') {
      connectionId = typeof frame.connection_id === 'string' ? frame.connection_id : null;
    } else if (frame.type === 'command') {
      runCommand(frame).then((reply) => send(reply));
    }
  }

  // -- commands -------------------------------------------------------------

  async function runCommand({ id, op, session, args }) {
    try {
      if (typeof session !== 'string' || !session) throw new BridgeError('bad_request', 'A command needs a session.');
      const a = args && typeof args === 'object' ? args : {};
      let result;
      if (op === 'open') result = await openSession(session, a, id);
      else if (op === 'tool') result = await runTool(session, a, id);
      else if (op === 'close') result = await closeSession(session, a);
      else throw new BridgeError('bad_request', `Unknown op: ${op}`);
      return { type: 'result', id, ok: true, result };
    } catch (err) {
      return {
        type: 'result',
        id,
        ok: false,
        code: (err && err.code) || 'tool_failed',
        error: (err && err.message) || String(err),
      };
    }
  }

  /**
   * While Chrome asks the user about a command's site, the server hears it,
   * so the chat that sent the command can say
   * it is waiting for them and where to answer: `asking` with the command's
   * id, `waiting: true`, `where` ('panel' | 'window') and the question shown,
   * then `waiting: false` once it is answered or has timed out.
   */
  function askingNotice(commandId) {
    if (typeof commandId !== 'string' || !commandId) return null;
    return (state) => send({ type: 'asking', id: commandId, ...state });
  }

  /**
   * Let session `s` use `hosts`: those on the user's list or already allowed
   * for it pass, and in Auto mode so does every other; else Chrome asks about
   * the rest (several at once: one site's hosts). Adds them to its scope; a no
   * throws `declined`.
   */
  async function allowHosts(s, hosts, commandId) {
    const blocked = hosts.find((host) => isDenylisted(`https://${host}`));
    if (blocked) throw new BridgeError('blocked', `${blocked} is on Lexi's denylist.`);
    const notYetAllowed = async () => {
      if (await autoMode()) return [];
      const trusted = await trustedSites();
      return hosts.filter((host) => !isAllowedHost(host, trusted) && !isAllowedHost(host, s.allowedHosts));
    };
    const asking = await notYetAllowed();
    if (asking.length) {
      // Queued behind another question, an "Always allow" there may cover these.
      const answer = await ask(
        { hosts: asking },
        { settled: async () => !(await notYetAllowed()).length, notify: askingNotice(commandId) },
      );
      if (answer === 'no') {
        throw new BridgeError('declined', `The user did not let Lexi chat use ${asking.join(', ')}.`);
      }
      if (answer === 'always') await trustSites(asking);
    }
    s.allowedHosts = normalizeAllowedHosts([...(s.allowedHosts || []), ...hosts]);
  }

  async function openSession(sessionId, { url, allowed_hosts: allowedHosts, tab_id: tabId }, commandId) {
    if (tabId !== undefined && tabId !== null) return useOfferedTab(sessionId, tabId, commandId);
    let target;
    try {
      target = new URL(String(url || ''));
    } catch {
      throw new BridgeError('bad_request', 'open needs an absolute http(s) URL.');
    }
    const host = httpHostOf(target.href);
    if (!host) throw new BridgeError('bad_request', 'open needs an absolute http(s) URL.');
    const wanted = normalizeAllowedHosts(allowedHosts).map(bareHost);
    const scope = wanted.length ? wanted : [bareHost(host)];
    if (!isAllowedHost(host, scope)) {
      throw new BridgeError('bad_request', `${host} is not one of allowed_hosts (${scope.join(', ')}).`);
    }

    await loadSessions();
    const existing = sessions.get(sessionId);
    const live = !!existing && (await tabExists(existing.tabId));
    const s = live ? existing : { tabId: null, allowedHosts: [] };
    await allowHosts(s, scope, commandId);
    s.lastUsed = Date.now();
    let reused = null;
    if (live) {
      sessions.set(sessionId, s);
      await saveSessions();
      await setRunScope(s.tabId, s.allowedHosts);
      const res = await execTool({ tool: 'navigate', input: { url: target.href } }, s.tabId, { remote: true });
      if (!res.ok) throw new BridgeError(res.code || 'tool_failed', res.error || 'Navigation failed.');
    } else {
      // Picked after the ask: the user may have switched tabs meanwhile, and
      // a declined site leaves every tab as it was.
      const spare = await claimSerially(async () => {
        const found = await reusableTab();
        if (found) {
          s.tabId = found.tab.id;
          // The user's own tab stays theirs: not grouped, never closed by Lexi.
          if (found.reused === 'blank_tab') s.userTab = true;
          else lexiTabs.set(s.tabId, Date.now());
          sessions.set(sessionId, s);
          await saveSessions();
        }
        return found;
      });
      if (spare) {
        reused = spare.reused;
        await setRunScope(s.tabId, s.allowedHosts);
        await navigateAndWait(s.tabId, target.href, BRIDGE_OPEN_TIMEOUT_MS);
      } else {
        const tab = await chrome.tabs.create({ url: target.href, active: false });
        s.tabId = tab.id;
        lexiTabs.set(s.tabId, Date.now());
        sessions.set(sessionId, s);
        await saveSessions();
        await setRunScope(s.tabId, s.allowedHosts);
        await addToLexiGroup(s.tabId);
        await waitForLoad(s.tabId, BRIDGE_OPEN_TIMEOUT_MS);
      }
    }
    await startControl(s.tabId).catch(() => {});
    return { ...(await pageOf(s.tabId)), reused };
  }

  /**
   * `open` with `tab_id`: work in the user's own tab, one the side panel
   * offered with their message (no other tab of theirs can be taken). Scoped
   * to the site the tab is on now, asked about first when it isn't on their
   * list. The tab stays where it is (not moved into the Lexi group), shows
   * the acting border while it is Lexi's, and closing the session never
   * closes it. A tab has one session: an earlier one on it is let go.
   */
  async function useOfferedTab(sessionId, tabId, commandId) {
    if (typeof tabId !== 'number' || !(await wasOffered(tabId))) {
      throw new BridgeError('blocked', 'That tab was not sent from Lexi’s side panel.');
    }
    if (!(await tabExists(tabId))) throw new BridgeError('tab_closed', 'The user closed that tab.');
    const page = await pageOf(tabId);
    const host = httpHostOf(page.url);
    if (!host) throw new BridgeError('blocked', 'That tab is not on a website Lexi can use.');

    await loadSessions();
    const existing = sessions.get(sessionId);
    if (existing && existing.tabId !== tabId) await releaseSession(sessionId);
    for (const [id, other] of [...sessions]) {
      if (id !== sessionId && other.tabId === tabId) sessions.delete(id);
    }
    const mine = sessions.get(sessionId);
    const s = mine && mine.tabId === tabId ? mine : { tabId, allowedHosts: [], userTab: true };
    await allowHosts(s, [bareHost(host)], commandId);
    s.lastUsed = Date.now();
    sessions.set(sessionId, s);
    await saveSessions();
    await setRunScope(tabId, s.allowedHosts);
    await startControl(tabId).catch(() => {});
    return { ...(await pageOf(tabId)), current_tab: true };
  }

  async function sessionTab(sessionId) {
    await loadSessions();
    const s = sessions.get(sessionId);
    if (!s) throw new BridgeError('no_session', 'This browsing session has no tab. Open one first.');
    if (!(await tabExists(s.tabId))) {
      sessions.delete(sessionId);
      await saveSessions();
      throw new BridgeError('tab_closed', 'The user closed this session’s tab.');
    }
    s.lastUsed = Date.now();
    return s;
  }

  async function runTool(sessionId, { name, input }, commandId) {
    if (!BRIDGE_TOOLS.includes(name)) throw new BridgeError('bad_request', `Unknown tool: ${name}`);
    const s = await sessionTab(sessionId);
    if (name === 'focus_tab') {
      await focusTab(s.tabId);
      return { page: await pageOf(s.tabId).catch(() => null) };
    }
    if (name === 'wait_for_user') return waitForUser(sessionId, s, cleanInput(input));
    if (waiting.has(sessionId)) {
      throw new BridgeError('tool_failed', 'The tab is the user’s until wait_for_user ends.');
    }
    const args = cleanInput(input);
    if (name === 'download') {
      args.url = String(args.url || (await pageOf(s.tabId).catch(() => ({}))).url || '');
      if (!httpHostOf(args.url)) {
        throw new BridgeError('bad_request', 'download needs an http(s) file or a tab on an http(s) page.');
      }
      if (isExecutableName(urlFileName(args.url))) {
        throw new BridgeError('blocked', executableRefusal(urlFileName(args.url)));
      }
    }
    // Where a navigate goes, and the page the tab is on now (a link may have
    // led off the session's sites), must be sites the user lets it use.
    let host = null;
    if (name === 'navigate' || name === 'download') host = httpHostOf(String(args.url || ''));
    else if (name !== 'go_back') host = httpHostOf((await pageOf(s.tabId).catch(() => ({}))).url || '');
    if (host && !isAllowedHost(host, s.allowedHosts)) {
      await allowHosts(s, [bareHost(host)], commandId);
      await saveSessions();
    }
    // Re-assert the session's scope: a side panel closing on this tab clears
    // whatever scope the tab had.
    await setRunScope(s.tabId, s.allowedHosts);
    const res = await execTool({ tool: name, input: args, toolUseId: `bridge:${commandId}` }, s.tabId, {
      remote: true,
      // The user's yes to the site (allowHosts), or Auto, covers the action.
      approved: s.allowedHosts.length > 0,
      anySite: await autoMode(),
    });
    if (!res.ok) throw new BridgeError(res.code || 'tool_failed', res.error || `${name} failed.`);
    const result = res.result && typeof res.result === 'object' && !Array.isArray(res.result) ? res.result : { value: res.result };
    return { ...result, page: await pageOf(s.tabId).catch(() => null) };
  }

  /** Make the tab the active tab of its window and focus that window. */
  async function focusTab(tabId) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }

  /** The words on the waiting banner: the server's reason, or one from the
   * page's signal, then that Lexi goes on by itself. */
  function waitText(reason, signals) {
    let lead = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!lead) {
      if (signals && signals.loginWall && signals.loginWall.blocking) lead = 'Sign in on this page';
      else lead = 'Solve the CAPTCHA on this page, then continue as you normally would';
    }
    lead = lead.charAt(0).toUpperCase() + lead.slice(1);
    if (!/[.!?]$/.test(lead)) lead += '.';
    return `${lead} Lexi will continue on its own when you are done.`;
  }

  const blockingOf = (signals) =>
    !!(signals && ((signals.captcha && signals.captcha.blocking) || (signals.loginWall && signals.loginWall.blocking)));

  /**
   * wait_for_user {timeout_ms, reason}: hand the tab to the user (brought to
   * the front, a banner saying what to do, nothing done by Lexi there) until
   * they are past the CAPTCHA or sign-in, or timeout_ms. Through means: no
   * blocking signal AND the page changed since the wait started (it loaded
   * again or moved, or the challenge that was showing went away), or the user
   * pressed a button / sent a form and the page's text changed after it (the
   * results loaded in place under a fresh CAPTCHA). Keeps the session fresh
   * so the idle sweep leaves it alone. -> {done, page, signals, how}
   */
  async function waitForUser(sessionId, s, input) {
    if (waiting.has(sessionId)) throw new BridgeError('tool_failed', 'Lexi is already waiting for the user on this tab.');
    const asked = Number(input.timeout_ms);
    const timeoutMs = Math.max(
      1000,
      Math.min(BRIDGE_WAIT_USER_MAX_MS, Number.isFinite(asked) && asked > 0 ? asked : BRIDGE_WAIT_USER_DEFAULT_MS),
    );
    const tabId = s.tabId;
    const startUrl = (await pageOf(tabId).catch(() => ({ url: '' }))).url;
    let reloaded = false;
    let closed = false;
    const onUpdated = (id, info) => {
      if (id === tabId && (info.status === 'loading' || info.url)) reloaded = true;
    };
    const onRemoved = (id) => {
      if (id === tabId) closed = true;
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    waiting.add(sessionId);
    const deadline = Date.now() + timeoutMs;
    let lastSave = Date.now();
    let startBlocking = null;
    let signals = null;
    let how = 'timeout';
    try {
      await focusTab(tabId).catch(() => {});
      for (;;) {
        if (closed || !(await tabExists(tabId))) throw new BridgeError('tab_closed', 'The user closed this session’s tab.');
        if (!sessions.has(sessionId)) throw new BridgeError('no_session', 'The session ended while Lexi was waiting.');
        s.lastUsed = Date.now();
        if (Date.now() - lastSave > WAIT_SAVE_MS) {
          lastSave = Date.now();
          await saveSessions();
        }
        let poll = null;
        try {
          poll = await waitPoll(tabId, waitText(input.reason, signals));
        } catch {
          poll = null; // mid-navigation: no page to ask yet
        }
        if (poll && poll.ok !== false) {
          signals = poll.signals || null;
          const blocking = blockingOf(signals);
          if (startBlocking === null) startBlocking = blocking;
          const moved = reloaded || (poll.url && poll.url !== startUrl);
          if (!blocking && (moved || startBlocking)) {
            how = moved ? 'navigated' : 'cleared';
            break;
          }
          if (poll.submitted && poll.changedAfterSubmit) {
            how = 'submitted';
            break;
          }
        }
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now()))));
      }
    } finally {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      waiting.delete(sessionId);
      s.lastUsed = Date.now();
      if (sessions.has(sessionId)) await saveSessions();
      if (!closed) await waitEnd(tabId).catch(() => {});
    }
    return { done: how !== 'timeout', how, signals, page: await pageOf(tabId).catch(() => null) };
  }

  async function closeSession(sessionId, { keep_tab: keepTab }) {
    await loadSessions();
    const s = sessions.get(sessionId);
    if (!s) return { closed: true };
    sessions.delete(sessionId);
    await saveSessions();
    await endControl(s.tabId).catch(() => {});
    // The user's own tab is theirs to close. A Lexi tab kept is a spare.
    if (!keepTab && !s.userTab) {
      lexiTabs.delete(s.tabId);
      await saveSessions();
      await chrome.tabs.remove(s.tabId).catch(() => {});
    } else if (lexiTabs.has(s.tabId)) {
      lexiTabs.set(s.tabId, Date.now());
      await saveSessions();
    }
    return { closed: true };
  }

  /** Give the tab back to the user (scope off, overlay off, debugger detached). */
  async function releaseSession(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return;
    sessions.delete(sessionId);
    if (lexiTabs.has(s.tabId)) lexiTabs.set(s.tabId, Date.now());
    await saveSessions();
    await endControl(s.tabId).catch(() => {});
  }

  async function endAllSessions() {
    await loadSessions();
    for (const sessionId of [...sessions.keys()]) await releaseSession(sessionId);
  }

  async function sweepIdleSessions() {
    await loadSessions();
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [sessionId, s] of [...sessions]) {
      if ((s.lastUsed || 0) < cutoff) await releaseSession(sessionId);
    }
  }

  async function sessionIdForTab(tabId) {
    await loadSessions();
    for (const [sessionId, s] of sessions) if (s.tabId === tabId) return sessionId;
    return null;
  }

  // -- events from the service worker --------------------------------------

  /** The user turned Auto on or off. On: a question on screen is answered. Off:
   * sessions keep none of the sites Auto let them use, so each is asked about
   * unless it is on the user's list. */
  async function onModeChanged() {
    if (await autoMode()) {
      settleAsks();
      return;
    }
    await loadSessions();
    for (const s of sessions.values()) s.allowedHosts = [];
    await saveSessions();
  }

  /** The user closed a tab; if it was a session's, tell the server. */
  async function onTabRemoved(tabId) {
    await loadSessions();
    if (lexiTabs.delete(tabId)) await saveSessions();
    const sessionId = await sessionIdForTab(tabId);
    if (!sessionId) return;
    sessions.delete(sessionId);
    await saveSessions();
    send({ type: 'ended', session: sessionId, reason: 'tab_closed' });
  }

  /** The user stopped control of a tab (Chrome's debugging infobar Cancel). */
  async function onTabStopped(tabId) {
    const sessionId = await sessionIdForTab(tabId);
    if (!sessionId) return;
    await releaseSession(sessionId);
    send({ type: 'ended', session: sessionId, reason: 'user_stopped' });
  }

  function status() {
    return {
      connected: !!ws && ws.readyState === WebSocket.OPEN,
      connectionId,
      sites: sentSites,
      error: lastError,
    };
  }

  return { sync, status, onModeChanged, onTabRemoved, onTabStopped };
}
