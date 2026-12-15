// src/sidepanel/sidepanel.js
//
// Side panel controller. Owns the long-lived Port to the service worker,
// the Chat<->Agent mode switch, quick actions / slash menu, settings load,
// and wires streaming render (chat-render.js) for both Chat mode (a local
// SEE_ONLY_TOOLS tool loop run directly against the Anthropic client) and
// Agent mode (delegates the full observe/plan/act loop to agent-loop.js,
// this file only renders its events and relays confirm/stop UI).
//
// ES module — loaded via <script type="module" src="sidepanel.js"> from
// sidepanel.html. Never injected as a content script.

import {
  MSG,
  PORT_NAME,
  MODELS,
  DEFAULT_MODEL,
  LIMITS,
  STORAGE_KEYS,
  AGENT_MODE_AVAILABLE,
  AGENT_VIA_CHAT,
  BRIDGE_HOST_ACCESS,
  CHAT_PATH,
  LEXI_CHANNEL_CONFIG,
} from '../config.js';
import {
  getActiveConfig,
  refreshChannelConfig,
  bakedDefaultConfig,
} from '../background/channel-config.js';
import { streamMessage, imageBlock } from '../agent/anthropic-client.js';
import { TOOLS, SEE_ONLY_TOOLS } from '../agent/tools.js';
import { createAgentRun } from '../agent/agent-loop.js';
import { nanoAvailability } from '../agent/gemini-nano.js';
import {
  buildChatSystem,
  wrapUntrusted,
  sanitize,
  scrubOutbound,
} from '../prompts/system-prompts.js';
import { QUICK_ACTIONS, SECONDARY } from '../prompts/quick-action-templates.js';
import { isAgentEnabled, grantSite } from '../background/permission-manager.js';
import { createRenderer } from './chat-render.js';
import { createAgentActivity } from './agent-activity.js';
import { streamProductChat, questionCardText } from './product-chat-client.js';

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------

const el = {
  modelPicker: document.getElementById('model-picker'),
  settingsBtn: document.getElementById('settings-btn'),
  contextChip: document.getElementById('context-chip'),
  contextFavicon: document.getElementById('context-favicon'),
  contextTitle: document.getElementById('context-title'),
  contextToggle: document.getElementById('context-toggle'),
  contextToggleLabel: document.getElementById('context-toggle-label'),
  keyBanner: document.getElementById('key-banner'),
  keyBannerText: document.getElementById('key-banner-text'),
  keyBannerBtn: document.getElementById('key-banner-btn'),
  // Account chip + sign-in screen
  accountChip: document.getElementById('account-chip'),
  accountChipBtn: document.getElementById('account-chip-btn'),
  accountAvatar: document.getElementById('account-avatar'),
  accountEmail: document.getElementById('account-email'),
  accountMenu: document.getElementById('account-menu'),
  accountUsage: document.getElementById('account-usage'),
  accountSignoutBtn: document.getElementById('account-signout-btn'),
  signinScreen: document.getElementById('signin-screen'),
  signinBtn: document.getElementById('signin-btn'),
  signinWaiting: document.getElementById('signin-waiting'),
  messages: document.getElementById('messages'),
  confirmTemplate: document.getElementById('confirm-card-template'),
  actingBar: document.getElementById('acting-bar'),
  actingIntent: document.getElementById('acting-intent'),
  actingControl: document.getElementById('acting-control'),
  stopBtn: document.getElementById('stop-btn'),
  chatStopBtn: document.getElementById('chat-stop-btn'),
  agentEnableRow: document.getElementById('agent-enable-row'),
  agentEnableBtn: document.getElementById('agent-enable-btn'),
  agentEnableText: document.getElementById('agent-enable-text'),
  quickActions: document.getElementById('quick-actions'),
  quickActionsMore: document.getElementById('quick-actions-more'),
  secondaryMenu: document.getElementById('secondary-actions-menu'),
  costHint: document.getElementById('cost-hint'),
  composer: document.getElementById('composer'),
  modeToggle: document.getElementById('mode-toggle'),
  modeChatBtn: document.getElementById('mode-chat-btn'),
  modeAgentBtn: document.getElementById('mode-agent-btn'),
  promptInput: document.getElementById('prompt-input'),
  sendBtn: document.getElementById('send-btn'),
  slashMenu: document.getElementById('slash-menu'),
};

const renderer = createRenderer(el.messages);

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** @type {chrome.runtime.Port|null} */
let port = null;
let heartbeatTimer = null;
let reconnectAttempts = 0;
let reconnectTimer = null;

let settings = {
  apiKey: null,
  model: DEFAULT_MODEL,
  approvalMode: 'manual',
  provider: 'anthropic',
  authMode: null, // 'account' | 'byok' | null (signed out)
  extensionToken: null,
  accountInfo: null,
};
let nanoAvailable = false;
/** True once a session-expiry re-auth is being shown; blocks sending. */
let sessionExpired = false;

/**
 * Active backend channel config ({channel, api_base, connect_url,
 * connect_origin}), resolved cache-first via getActiveConfig(). Seeded with the
 * baked prod default so the panel works on the very first launch, before the
 * first runtime-config refresh completes; boot() replaces it with the cached/
 * refreshed value. Every backend call reads its base from here at call time.
 */
let channelConfig = bakedDefaultConfig();

/** The tab Lexi is currently reading (may be a Playwright ?testTabId fixture). */
let currentTab = null;
let includePageContext = true;

/** 'chat' | 'agent' */
let currentMode = 'chat';

/** Chat-mode Anthropic conversation history (Messages API `messages` array). */
let chatConversation = [];
let chatAbortController = null;
let chatRunActive = false;

/** Product-chat (account mode) conversation id, adopted from stream_start. */
let productConversationId = 0;

/** Agent-mode run handle from createAgentRun(). */
let agentRun = null;
/** The run's timeline in the message log (agent-activity.js). */
let agentActivity = null;
/** toolUseId of an in-flight ask_user the agent is parked on, if any. */
let pendingAgentAsk = null;
/** Quick action awaiting the user's question in the composer ("Screenshot &
 * ask" arms this; the next composer submit runs it). window.prompt() is not
 * usable here — Chrome disables blocking dialogs in extension side panels. */
let pendingScreenshotAction = null;

// Pending single-flight Port request/response queues, keyed by reply MSG
// type. TOOL_RESULT is correlated separately by the Anthropic tool_use id
// (toolUseId), since several tool calls can be in flight across a run.
const pendingByType = new Map();
const pendingToolResults = new Map();

// ---------------------------------------------------------------------------
// Port plumbing
// ---------------------------------------------------------------------------

function connectPort() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    port = chrome.runtime.connect({ name: PORT_NAME });
  } catch {
    // Extension context invalidated (e.g. the extension was reloaded). The
    // panel itself is dead; a full reload is required — stop trying.
    port = null;
    return;
  }
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    // The service worker was evicted/restarted (or the port otherwise
    // dropped) while the panel is still open. Reconnect with backoff and
    // re-register the target tab so messaging (and any in-flight chat request,
    // via waitForPortMessage's timeout) recovers instead of hanging forever.
    scheduleReconnect();
  });
  heartbeatTimer = setInterval(() => {
    port?.postMessage({ type: MSG.HEARTBEAT });
  }, LIMITS.HEARTBEAT_MS);
  // On a reconnect (currentTab already resolved), re-register the tab so the
  // SW can route tab-scoped broadcasts back to this panel. At first boot
  // currentTab is still null; boot() sends the initial PORT_HELLO instead.
  if (currentTab && currentTab.id !== undefined && currentTab.id !== null) {
    try {
      port.postMessage({ type: MSG.PORT_HELLO, tabId: currentTab.id });
    } catch {
      /* will be retried by the next reconnect */
    }
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(500 * 2 ** reconnectAttempts, 5000);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!port) connectPort();
  }, delay);
}

function waitForPortMessage(type, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const queue = pendingByType.get(type) || [];
    const entry = { resolve, reject };
    queue.push(entry);
    pendingByType.set(type, queue);
    if (timeoutMs) {
      entry.timer = setTimeout(() => {
        const q = pendingByType.get(type) || [];
        const i = q.indexOf(entry);
        if (i >= 0) q.splice(i, 1);
        reject(new Error('Lost the connection to Lexi’s background service. Please try again.'));
      }, timeoutMs);
    }
  });
}

function handlePortMessage(msg) {
  if (!msg || !msg.type) return;
  // Any inbound message means the port is live — reset the backoff.
  reconnectAttempts = 0;

  if (msg.type === MSG.TOOL_RESULT) {
    const resolve = pendingToolResults.get(msg.toolUseId);
    if (resolve) {
      pendingToolResults.delete(msg.toolUseId);
      resolve(msg);
    }
    return;
  }

  if (msg.type === MSG.SETTINGS && msg.ok !== false) {
    const incoming = msg.settings || msg;
    applySettings(incoming);
    // options.js broadcasts `hasApiKey` (never the raw key). If a key now
    // exists but this panel doesn't hold it yet, pull the real value via
    // GET_SETTINGS so chat/agent can actually authenticate.
    if (incoming && incoming.hasApiKey && !settings.apiKey) {
      requestSettings().then((s) => applySettings(s.settings || s)).catch(() => {});
    }
  }

  if (msg.type === MSG.AUTH_CHANGED) {
    // The SW broadcasts this on sign-in / sign-out / session-expiry. Re-pull
    // the resolved settings and re-render the account UI.
    requestSettings()
      .then((s) => {
        applySettings(s.settings || s);
        if (msg.signedIn) {
          sessionExpired = false;
          hideSigninScreen();
          refreshAccountChip();
        } else if (msg.signedOut || msg.expired) {
          onAuthLost(!!msg.expired);
        }
      })
      .catch(() => {});
    return;
  }

  if (msg.type === MSG.CONFIRM_REQUIRED) {
    renderConfirmCard(msg);
    return;
  }

  if (msg.type === MSG.AGENT_STATUS) {
    applyAgentStatus(msg);
    return;
  }

  if (msg.type === MSG.AGENT_ACTING) {
    // The SW sends this at run start with {cdp, control} to report whether it
    // attached the debugger (trusted CDP input) or is on the synthetic-event
    // fallback, and may also carry an intent string.
    if (msg.control) setActingControl(msg.control);
    setActingBar(true, msg.intent || el.actingIntent.textContent || 'Lexi is acting');
    return;
  }

  const queue = pendingByType.get(msg.type);
  if (queue && queue.length) {
    const entry = queue.shift();
    if (entry.timer) clearTimeout(entry.timer);
    // The SW answers a failed request with the SAME reply type the caller is
    // waiting on, plus {ok:false, error} (see service-worker.js errorReplyFor).
    // Surface that as a rejection so callers show the real error immediately
    // instead of sitting silent until the timeout above fires.
    if (msg.ok === false && msg.error) {
      entry.reject(new Error(msg.error));
    } else {
      entry.resolve(msg);
    }
  }
}

function requestExtractPage(tabId, mode = 'both') {
  port?.postMessage({ type: MSG.EXTRACT_PAGE, tabId, mode });
  return waitForPortMessage(MSG.PAGE_CONTENT);
}

function requestScreenshot(tabId, fullPage = false) {
  port?.postMessage({ type: MSG.CAPTURE_SCREENSHOT, tabId, fullPage });
  return waitForPortMessage(MSG.SCREENSHOT_RESULT);
}

function requestSettings() {
  port?.postMessage({ type: MSG.GET_SETTINGS });
  return waitForPortMessage(MSG.SETTINGS);
}

function requestSession() {
  port?.postMessage({ type: MSG.GET_SESSION });
  return waitForPortMessage(MSG.SESSION);
}

function requestSignOut() {
  port?.postMessage({ type: MSG.SIGN_OUT });
  return waitForPortMessage(MSG.AUTH_CHANGED, { timeoutMs: 10000 }).catch(() => null);
}

/**
 * Executes a SEE_ONLY_TOOLS tool call (chat mode) through the same SW
 * EXEC_TOOL path agent mode uses. read_page/screenshot/scroll/find_element
 * all route to their non-CDP implementations in action-executor.js, so this
 * is safe to call unconditionally without a risk/confirm check.
 * @param {string} toolUseId - the Anthropic tool_use block's id.
 */
function execTool(toolUseId, toolName, input, tabId) {
  return new Promise((resolve) => {
    pendingToolResults.set(toolUseId, resolve);
    port?.postMessage({ type: MSG.EXEC_TOOL, toolUseId, toolName, input, tabId });
  });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function applySettings(next) {
  settings = { ...settings, ...next };
  el.modelPicker.value = settings.model || DEFAULT_MODEL;
  refreshAuthUI();
}

/** Is the user able to send at all (signed in, or a keyless nano fallback)? */
function isAuthenticated() {
  if (settings.authMode === 'account' && settings.extensionToken) return true;
  if (settings.authMode === 'byok' && settings.apiKey) return true;
  return false;
}

/**
 * Reconcile the top-level auth surfaces from `settings`:
 *   - signed out  -> full-panel "Sign in with Lexi" screen
 *   - account     -> account chip pinned top
 *   - byok        -> neither (legacy escape-hatch path stays invisible)
 */
function refreshAuthUI() {
  const signedIn = isAuthenticated();
  const account = settings.authMode === 'account';

  // First-run sign-in screen: shown only when NOT authenticated and no keyless
  // nano fallback is available.
  const showSignin = !signedIn && !nanoAvailable && !sessionExpired;
  if (el.signinScreen) el.signinScreen.hidden = !showSignin;

  // Account chip only in account mode.
  if (el.accountChip) el.accountChip.hidden = !account;
  if (account) refreshAccountChip();

  // The re-auth banner is driven separately by the session-expiry flow.
  if (!sessionExpired && el.keyBanner) el.keyBanner.hidden = true;
}

function hideSigninScreen() {
  if (el.signinScreen) el.signinScreen.hidden = true;
  if (el.signinWaiting) el.signinWaiting.hidden = true;
}

/** Populate the account chip (email + initials) and its usage meter. */
function refreshAccountChip() {
  const info = settings.accountInfo || {};
  const email = info.email || 'Signed in';
  if (el.accountEmail) el.accountEmail.textContent = email;
  if (el.accountAvatar) el.accountAvatar.textContent = initialsFor(info);
  // Refresh the live usage meter from the server (chip stays usable meanwhile).
  requestSession()
    .then((s) => {
      if (!s || s.ok === false) return;
      if (s.account) {
        settings.accountInfo = s.account;
        if (el.accountEmail) el.accountEmail.textContent = s.account.email || email;
        if (el.accountAvatar) el.accountAvatar.textContent = initialsFor(s.account);
      }
      renderUsageMeter(s.usage, s.account);
    })
    .catch(() => {});
}

function initialsFor(info) {
  const base = (info.first_name || info.email || 'L').trim();
  return base.slice(0, 1).toUpperCase();
}

function renderUsageMeter(usage, account) {
  if (!el.accountUsage) return;
  const tier = (account && account.tier) || (settings.accountInfo && settings.accountInfo.tier) || '';
  if (!usage) {
    el.accountUsage.textContent = tier ? `Plan: ${tier}` : '';
    return;
  }
  const used = usage.used ?? 0;
  const limit = usage.limit;
  const period = usage.period || 'month';
  const meter =
    limit === null || limit === undefined
      ? `${used} used this ${period}`
      : `${used} / ${limit} this ${period}`;
  el.accountUsage.textContent = tier ? `${tier} · ${meter}` : meter;
}

// ---------------------------------------------------------------------------
// Sign-in / sign-out / session-expiry UX
// ---------------------------------------------------------------------------

function startSignIn() {
  port?.postMessage({ type: MSG.SIGN_IN_START });
  if (el.signinScreen) el.signinScreen.hidden = false;
  if (el.signinWaiting) el.signinWaiting.hidden = false;
  if (el.signinBtn) el.signinBtn.disabled = true;
}

/** Session ended (sign-out or a 401). Never fall back to a stored key. */
/**
 * Wipes every trace of the previous session's conversation: the rendered
 * transcript DOM, the in-memory BYOK history (which accumulates full page
 * text/screenshots), and the adopted product-chat conversation id. Called on
 * sign-out and session-expiry so a shared/kiosk profile never leaks the prior
 * user's chat, and a subsequent account never resumes a stale conversation id.
 */
function clearChatSession() {
  chatConversation = [];
  productConversationId = 0;
  if (el.messages) el.messages.innerHTML = '';
}

function onAuthLost(expired) {
  clearChatSession();
  settings.authMode = null;
  settings.extensionToken = null;
  settings.accountInfo = null;
  if (el.accountChip) el.accountChip.hidden = true;
  if (el.accountMenu) el.accountMenu.hidden = true;
  if (expired) {
    showSessionExpiredBanner();
  } else {
    sessionExpired = false;
    if (el.keyBanner) el.keyBanner.hidden = true;
    refreshAuthUI();
  }
}

/**
 * A 401 from chat or Agent Mode does not by itself mean the session ended: a
 * route can refuse one request while the token is fine. The session endpoint
 * decides. When it says the token is dead the SW clears it and broadcasts
 * AUTH_CHANGED{expired}, which shows the re-auth banner (never a silent BYOK
 * fallback); otherwise the user stays signed in and is told what failed.
 */
async function handleRefusedRequest(what) {
  const session = await requestSession().catch(() => null);
  if (session && session.expired) {
    onAuthLost(true);
    return;
  }
  renderer.appendSystemNote(`${what} You’re still signed in — try again in a moment.`);
}

function showSessionExpiredBanner() {
  sessionExpired = true;
  if (el.keyBannerText) el.keyBannerText.textContent = 'Your Lexi session ended — sign in again.';
  if (el.keyBannerBtn) el.keyBannerBtn.textContent = 'Sign in';
  if (el.keyBanner) el.keyBanner.hidden = false;
  if (el.signinScreen) el.signinScreen.hidden = true;
  el.sendBtn.disabled = true; // disable the composer until re-auth
}

async function doSignOut() {
  if (el.accountMenu) el.accountMenu.hidden = true;
  await requestSignOut();
  onAuthLost(false);
}

function populateModelPicker() {
  el.modelPicker.innerHTML = '';
  for (const m of MODELS) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    el.modelPicker.appendChild(opt);
  }
  el.modelPicker.value = settings.model || DEFAULT_MODEL;
}

el.modelPicker.addEventListener('change', () => {
  settings.model = el.modelPicker.value;
  chrome.storage.local.set({ [STORAGE_KEYS.MODEL]: settings.model });
});

el.settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());

// Sign-in / re-auth entry points.
el.signinBtn?.addEventListener('click', () => startSignIn());
el.keyBannerBtn.addEventListener('click', () => {
  // Re-auth from the session-expiry banner: clear the expired state and start
  // a fresh sign-in (never silently reuse a stored key).
  sessionExpired = false;
  el.sendBtn.disabled = false;
  el.keyBanner.hidden = true;
  startSignIn();
});

// Account chip dropdown (usage + sign out).
el.accountChipBtn?.addEventListener('click', () => {
  const willShow = el.accountMenu.hidden;
  el.accountMenu.hidden = !willShow;
  el.accountChipBtn.setAttribute('aria-expanded', String(willShow));
});
el.accountSignoutBtn?.addEventListener('click', () => doSignOut());
document.addEventListener('click', (e) => {
  if (!el.accountMenu || el.accountMenu.hidden) return;
  if (!el.accountChip.contains(e.target)) {
    el.accountMenu.hidden = true;
    el.accountChipBtn.setAttribute('aria-expanded', 'false');
  }
});

// ---------------------------------------------------------------------------
// Context chip (active tab)
// ---------------------------------------------------------------------------

async function resolveTargetTab() {
  const params = new URLSearchParams(location.search);
  const testTabId = params.get('testTabId');

  if (testTabId) {
    try {
      return await chrome.tabs.get(Number(testTabId));
    } catch (err) {
      return { id: Number(testTabId), url: '', title: 'Test fixture tab' };
    }
  }

  try {
    const query = followWindowId === null ? { currentWindow: true } : { windowId: followWindowId };
    const [tab] = await chrome.tabs.query({ active: true, ...query });
    return tab || null;
  } catch (err) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Following the active tab
// ---------------------------------------------------------------------------
//
// One side panel serves every tab in its window, so the tab Lexi reads follows
// the one the user is looking at. A run stays on the tab it started on: a
// switch made during a run is applied when the run ends. A ?testTabId= panel
// never switches; a ?testWindowId= panel (Playwright, where the panel is a tab
// in another window) follows that window.

/** The window whose active tab the panel follows; set in boot(). */
let followWindowId = null;
/** A tab switch seen during a run, applied when the run ends. */
let tabSwitchPending = false;
let tabRefreshSeq = 0;

async function resolveFollowWindowId() {
  const testWindowId = new URLSearchParams(location.search).get('testWindowId');
  if (testWindowId) return Number(testWindowId);
  try {
    return (await chrome.windows.getCurrent()).id;
  } catch (err) {
    return null;
  }
}

/** Re-reads the active tab and adopts it. Its url and title can show up after
 * the switch, once a toolbar click on it grants access. */
async function refreshCurrentTab() {
  const seq = ++tabRefreshSeq;
  const tab = await resolveTargetTab();
  if (seq === tabRefreshSeq) adoptTab(tab);
}

function adoptTab(tab) {
  if (!tab) return;
  const switched = !currentTab || tab.id !== currentTab.id;
  if (switched && (agentRun || chatRunActive)) {
    tabSwitchPending = true;
    return;
  }
  if (switched) tabSwitchPending = false;
  currentTab = tab;
  renderContextChip();
  // Re-register so the SW routes this tab's broadcasts (AGENT_STOP, …) here.
  if (switched) port?.postMessage({ type: MSG.PORT_HELLO, tabId: tab.id });
  if (currentMode === 'agent' && !agentRun) refreshAgentEnableRow();
}

function applyTabSwitchAfterRun() {
  if (tabSwitchPending) refreshCurrentTab();
}

function watchActiveTab() {
  const pinned = new URLSearchParams(location.search).has('testTabId');
  chrome.tabs.onActivated.addListener(({ windowId }) => {
    if (!pinned && windowId === followWindowId) refreshCurrentTab();
  });
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (!currentTab || tabId !== currentTab.id) return;
    if (change.url || change.title || change.favIconUrl) adoptTab(tab);
  });
  // A toolbar click grants access to a tab without firing a tab event; coming
  // back to the panel picks up its url and title.
  window.addEventListener('focus', () => refreshCurrentTab());
}

function renderContextChip() {
  if (!currentTab) {
    el.contextTitle.textContent = 'No page detected';
    el.contextFavicon.removeAttribute('src');
    return;
  }
  // No title or url means Lexi has no access to the tab yet.
  el.contextTitle.textContent = currentTab.title || currentTab.url || 'Lexi can’t see this tab yet';
  if (currentTab.favIconUrl) {
    el.contextFavicon.src = currentTab.favIconUrl;
  } else {
    el.contextFavicon.removeAttribute('src');
  }
}

el.contextFavicon.addEventListener('error', () => el.contextFavicon.removeAttribute('src'));

el.contextToggle.addEventListener('click', () => {
  includePageContext = !includePageContext;
  el.contextToggle.setAttribute('aria-pressed', String(includePageContext));
  el.contextToggleLabel.textContent = includePageContext
    ? 'Reading this page'
    : 'Not reading';
});

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (err) {
    return url || '';
  }
}

// ---------------------------------------------------------------------------
// Quick actions + slash menu
// ---------------------------------------------------------------------------

function renderQuickActions() {
  el.quickActions.innerHTML = '';
  for (const action of QUICK_ACTIONS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'lexi-chip';
    chip.textContent = action.label;
    chip.dataset.actionId = action.id;
    chip.addEventListener('click', () => runQuickAction(action));
    el.quickActions.appendChild(chip);
  }
  updateQuickActionsFade();

  el.secondaryMenu.innerHTML = '';
  for (const action of SECONDARY || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.secondaryMenu.hidden = true;
      el.quickActionsMore.setAttribute('aria-expanded', 'false');
      runQuickAction(action);
    });
    el.secondaryMenu.appendChild(btn);
  }
}

function updateQuickActionsFade() {
  const row = el.quickActions;
  row.classList.toggle('has-more', row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
}

el.quickActions.addEventListener('scroll', updateQuickActionsFade, { passive: true });
new ResizeObserver(updateQuickActionsFade).observe(el.quickActions);

el.quickActionsMore.addEventListener('click', () => {
  const willShow = el.secondaryMenu.hidden;
  el.secondaryMenu.hidden = !willShow;
  el.quickActionsMore.setAttribute('aria-expanded', String(willShow));
});

document.addEventListener('click', (e) => {
  if (
    !el.secondaryMenu.hidden &&
    !el.secondaryMenu.contains(e.target) &&
    e.target !== el.quickActionsMore
  ) {
    el.secondaryMenu.hidden = true;
    el.quickActionsMore.setAttribute('aria-expanded', 'false');
  }
});

/** All quick actions (flagship + secondary), used by the slash popover. */
function allActions() {
  return [...QUICK_ACTIONS, ...(SECONDARY || [])];
}

function runQuickAction(action) {
  clearScreenshotArm();

  if (currentMode === 'agent') {
    el.promptInput.value = `Please help with: ${action.label}.`;
    autosizePromptInput();
    el.promptInput.focus();
    return;
  }

  if (action.needs === 'screenshot') {
    armScreenshotAction(action);
    return;
  }

  runTextQuickAction(action);
}

/** Arms "Screenshot & ask": the user types their question in the composer and
 * the next submit captures the screenshot + sends both together. */
function armScreenshotAction(action) {
  if (!ensureReadyToSend()) return;
  pendingScreenshotAction = action;
  showCostHintForScreenshot();
  el.promptInput.placeholder = 'What would you like to ask about a screenshot of this page?';
  el.promptInput.focus();
}

function clearScreenshotArm() {
  if (!pendingScreenshotAction) return;
  pendingScreenshotAction = null;
  el.costHint.hidden = true;
  el.promptInput.placeholder =
    currentMode === 'agent'
      ? 'Describe the task Lexi should do on this page…'
      : 'Ask about this page, or type / for quick actions…';
}

/**
 * Reads the user's current text selection on the target tab. Runs in response
 * to the quick-action click (a user gesture), so activeTab covers it; failures
 * (no host access, restricted page) degrade silently to no selection.
 */
async function getPageSelection(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (window.getSelection ? String(window.getSelection()) : ''),
    });
    return (res && typeof res.result === 'string') ? res.result.trim() : '';
  } catch {
    return '';
  }
}

async function runTextQuickAction(action) {
  if (!ensureReadyToSend()) return;
  renderer.appendUser(action.label);

  try {
    // For selection-aware actions (Explain this clause, etc.), capture the
    // user's current on-page text selection so the prompt operates on exactly
    // what they highlighted rather than falling back to "the most relevant
    // clause". `needs` is a '|'-joined capability string (e.g. 'selection|page').
    const wantsSelection = typeof action.needs === 'string' && action.needs.split('|').includes('selection');
    const selection = wantsSelection ? await getPageSelection(currentTab.id) : '';

    // Quick-action templates return ONLY the instruction.
    const messageText = action.prompt({
      selection,
      pageText: '',
      userQuestion: '',
    });

    // Account mode -> the instruction becomes a product-chat turn (the page
    // context is attached by runProductChat; the server owns tools/prompt).
    if (settings.authMode === 'account') {
      await runProductChat(messageText);
      return;
    }

    const pageData = includePageContext ? await requestExtractPage(currentTab.id) : null;
    // BYOK: page content is appended (sanitized + <untrusted_page_content>-wrapped)
    // as its own block by buildContentBlocks().
    await runChatCompletion(buildContentBlocks(messageText, pageData));
  } catch (err) {
    renderer.appendSystemNote(describeError(err));
  }
}

async function runScreenshotAskAction(action, question) {
  if (!ensureReadyToSend()) return;
  if (!question) return;

  renderer.appendUser(`${action.label}: ${question}`);
  showCostHintForScreenshot();
  try {
    const shot = await requestScreenshot(currentTab.id, false);
    el.costHint.hidden = true;

    const messageText = action.prompt({ selection: '', pageText: '', userQuestion: question });

    // Account mode -> attach the screenshot as an inline image on a product-chat turn.
    if (settings.authMode === 'account') {
      await runProductChat(messageText, {
        inlineImages: [dataUrlToInlineImage(shot.dataUrl)],
        previewImage: shot.dataUrl,
      });
      return;
    }

    const blocks = [imageBlock(shot.dataUrl), { type: 'text', text: messageText }];
    await runChatCompletion(blocks, { previewImage: shot.dataUrl });
  } catch (err) {
    el.costHint.hidden = true;
    renderer.appendSystemNote(describeError(err));
  }
}

function showCostHintForScreenshot(width = 1568, height = 1176) {
  const approxTokens = Math.round((width * height) / 750);
  el.costHint.hidden = false;
  el.costHint.textContent = `~1 image ≈ ${approxTokens.toLocaleString()} tokens`;
}

// --- Slash command popover -------------------------------------------------

let slashActiveIndex = -1;

el.promptInput.addEventListener('input', () => {
  autosizePromptInput();
  updateSlashMenu();
});

el.promptInput.addEventListener('keydown', (e) => {
  if (el.slashMenu.hidden) return;
  const items = [...el.slashMenu.querySelectorAll('.lexi-slash-item')];
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    slashActiveIndex = Math.min(slashActiveIndex + 1, items.length - 1);
    highlightSlashItem(items);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    slashActiveIndex = Math.max(slashActiveIndex - 1, 0);
    highlightSlashItem(items);
  } else if (e.key === 'Enter' && slashActiveIndex >= 0) {
    e.preventDefault();
    items[slashActiveIndex]?.click();
  } else if (e.key === 'Escape') {
    closeSlashMenu();
  }
});

function highlightSlashItem(items) {
  items.forEach((item, i) => item.classList.toggle('lexi-slash-active', i === slashActiveIndex));
}

function closeSlashMenu() {
  el.slashMenu.hidden = true;
  el.slashMenu.innerHTML = '';
  slashActiveIndex = -1;
}

function updateSlashMenu() {
  const value = el.promptInput.value;
  const slashIndex = value.lastIndexOf('/');
  if (slashIndex === -1) {
    closeSlashMenu();
    return;
  }
  const query = value.slice(slashIndex + 1).toLowerCase();
  if (query.includes(' ')) {
    closeSlashMenu();
    return;
  }

  const matches = allActions().filter(
    (a) => a.slash.toLowerCase().includes(query) || a.label.toLowerCase().includes(query)
  );
  if (!matches.length) {
    closeSlashMenu();
    return;
  }

  el.slashMenu.innerHTML = '';
  matches.forEach((action, i) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'lexi-slash-item';
    const cmd = document.createElement('span');
    cmd.className = 'lexi-slash-cmd';
    cmd.textContent = action.slash;
    const label = document.createElement('span');
    label.className = 'lexi-slash-label';
    label.textContent = action.label;
    item.append(cmd, label);
    item.addEventListener('click', () => {
      el.promptInput.value = '';
      closeSlashMenu();
      runQuickAction(action);
    });
    el.slashMenu.appendChild(item);
  });
  el.slashMenu.hidden = false;
  slashActiveIndex = 0;
  highlightSlashItem([...el.slashMenu.querySelectorAll('.lexi-slash-item')]);
}

function autosizePromptInput() {
  el.promptInput.style.height = 'auto';
  el.promptInput.style.height = `${Math.min(el.promptInput.scrollHeight, 120)}px`;
}

// ---------------------------------------------------------------------------
// Mode toggle (Chat | Agent)
// ---------------------------------------------------------------------------

el.modeChatBtn.addEventListener('click', () => setMode('chat'));
// Only wire the Agent tab in a build where Agent Mode exists. In the chat-only
// lite build the button is also removed from the DOM in applyBuildFlags().
if (AGENT_MODE_AVAILABLE) {
  el.modeAgentBtn.addEventListener('click', () => setMode('agent'));
}

function setMode(mode) {
  // In the chat-only lite build Agent Mode is not available — never switch to
  // it even if some stray entry point tries to (defense-in-depth alongside the
  // removed Agent tab and gated listener above).
  if (mode === 'agent' && !AGENT_MODE_AVAILABLE) return;
  currentMode = mode;
  pendingScreenshotAction = null;
  el.costHint.hidden = true;
  el.modeChatBtn.setAttribute('aria-selected', String(mode === 'chat'));
  el.modeAgentBtn.setAttribute('aria-selected', String(mode === 'agent'));
  el.promptInput.placeholder =
    mode === 'agent'
      ? 'Describe the task Lexi should do on this page…'
      : 'Ask about this page, or type / for quick actions…';

  if (mode === 'agent') {
    refreshAgentEnableRow();
  } else {
    el.agentEnableRow.hidden = true;
  }
}

/** Why agent actions can't be offered on the current tab, or '' when the
 * enable button can work. Chrome hides a tab's url until Lexi has access to
 * it (a toolbar click on that tab, or a site Lexi was already given), so a
 * tab the panel followed to can have no url at all. */
function agentEnableBlocker(tab) {
  if (!tab || !tab.url) {
    return 'Lexi can’t see this tab yet. Click the Lexi icon in Chrome’s toolbar while on this tab, then come back here.';
  }
  if (!/^https?:\/\//.test(originOf(tab.url))) {
    return 'Agent actions only work on web pages (http or https).';
  }
  return '';
}

/** A signed-in user's agent task runs on Lexi chat, which drives a tab in
 * this browser through the browser bridge. */
function agentOnChat() {
  return AGENT_VIA_CHAT && settings.authMode === 'account' && !!settings.extensionToken;
}

/** Whether the user lets Lexi chat use this browser: the switch is on and
 * Chrome still grants the host access it asked for. */
async function browserUseAllowed() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.BRIDGE_ENABLED);
  if (!data[STORAGE_KEYS.BRIDGE_ENABLED]) return false;
  return chrome.permissions.contains(BRIDGE_HOST_ACCESS).catch(() => false);
}

const BROWSER_CONNECT_WAIT_MS = 10000;

/** Waits for the bridge to be connected to Lexi (it connects when the switch
 * goes on, and again after Chrome stopped an idle worker). Resolves '' once
 * connected, else why not. */
async function browserConnected() {
  const deadline = Date.now() + BROWSER_CONNECT_WAIT_MS;
  let status = null;
  for (;;) {
    status = await chrome.runtime.sendMessage({ type: MSG.GET_BRIDGE_STATUS }).catch(() => null);
    if (status && status.connected) return '';
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return (status && status.error) || 'Could not reach Lexi.';
}

const ENABLE_ROW_SITE = {
  text: 'Agent actions are off on this site.',
  button: 'Enable agent actions on this site',
};
const ENABLE_ROW_BROWSER = {
  text: 'Lexi does agent tasks in a tab of its own in this browser. Chrome asks you before it uses a new site or changes anything.',
  button: 'Let Lexi use this browser',
};

async function refreshAgentEnableRow() {
  if (agentOnChat()) {
    el.agentEnableText.textContent = ENABLE_ROW_BROWSER.text;
    el.agentEnableBtn.textContent = ENABLE_ROW_BROWSER.button;
    el.agentEnableBtn.hidden = false;
    el.agentEnableRow.hidden = await browserUseAllowed();
    return;
  }
  el.agentEnableBtn.textContent = ENABLE_ROW_SITE.button;
  if (!currentTab) return;
  const blocker = agentEnableBlocker(currentTab);
  const enabled = !blocker && (await isAgentEnabled(originOf(currentTab.url)));
  el.agentEnableText.textContent = blocker || ENABLE_ROW_SITE.text;
  el.agentEnableBtn.hidden = !!blocker;
  el.agentEnableRow.hidden = enabled;
}

el.agentEnableBtn.addEventListener('click', async () => {
  if (agentOnChat()) {
    // Ask first, while the click's user gesture is still live. A remote run
    // has no click to grant activeTab, so it needs host access to all sites;
    // which sites Lexi may actually use is still asked site by site.
    const granted = await chrome.permissions.request(BRIDGE_HOST_ACCESS).catch(() => false);
    if (!granted) {
      renderer.appendSystemNote('Lexi can’t do agent tasks yet: Chrome’s permission request was declined.');
      return;
    }
    await chrome.storage.local.set({ [STORAGE_KEYS.BRIDGE_ENABLED]: true });
    el.agentEnableRow.hidden = true;
    el.promptInput.focus();
    return;
  }
  if (agentEnableBlocker(currentTab)) {
    refreshAgentEnableRow();
    return;
  }
  const origin = originOf(currentTab.url);
  let granted = false;
  try {
    // Ask for the site only. "debugger" is granted at install: Chrome will
    // not take it as an optional permission (it drops it from
    // optional_permissions at load, and asking for it here threw "Only
    // permissions specified in the manifest may be requested", so the click
    // did nothing). The per-site gate is this grant plus agentEnabled.
    granted = await chrome.permissions.request({
      origins: [`${new URL(origin).origin}/*`],
    });
  } catch (err) {
    console.warn('[lexi] agent permission request failed', err);
    renderer.appendSystemNote(
      `Chrome wouldn’t turn on agent actions here: ${(err && err.message) || String(err)}`,
    );
    return;
  }
  if (!granted) {
    renderer.appendSystemNote('Agent actions stay off on this site: Chrome’s permission request was declined.');
    return;
  }
  await grantSite(origin, { agentEnabled: true });
  el.agentEnableRow.hidden = true;
  // Back to the task the user was writing (or had tried to send).
  el.promptInput.focus();
});

// ---------------------------------------------------------------------------
// Composer submit
// ---------------------------------------------------------------------------

el.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.promptInput.value.trim();
  if (!text) return;
  el.promptInput.value = '';
  autosizePromptInput();
  closeSlashMenu();

  // If the agent parked on an ask_user, this submit is the human's answer —
  // feed it back into the loop rather than starting a new task.
  if (pendingAgentAsk && agentRun) {
    renderer.appendUser(text);
    agentRun.provideAnswer(pendingAgentAsk, text);
    pendingAgentAsk = null;
    el.promptInput.placeholder = 'Describe the task Lexi should do on this page…';
    return;
  }

  // An armed "Screenshot & ask": this submit carries the user's question.
  if (currentMode === 'chat' && pendingScreenshotAction) {
    const action = pendingScreenshotAction;
    clearScreenshotArm();
    runScreenshotAskAction(action, text);
    return;
  }

  if (currentMode === 'agent') {
    handleAgentSend(text);
  } else {
    handleChatSend(text);
  }
});

el.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && el.slashMenu.hidden) {
    e.preventDefault();
    el.composer.requestSubmit();
  }
});

/** Puts back a message that could not be sent, unless the box has new text. */
function restoreDraft(text) {
  if (el.promptInput.value.trim()) return;
  el.promptInput.value = text;
  autosizePromptInput();
}

function ensureReadyToSend() {
  if (sessionExpired) {
    showSessionExpiredBanner();
    return false;
  }
  if (!isAuthenticated() && !nanoAvailable) {
    // Signed out — surface the sign-in screen rather than sending.
    if (el.signinScreen) el.signinScreen.hidden = false;
    return false;
  }
  if (!currentTab) {
    renderer.appendSystemNote('No page detected — open a tab and try again.');
    return false;
  }
  return true;
}

async function handleChatSend(text) {
  if (!ensureReadyToSend()) {
    restoreDraft(text);
    return;
  }
  renderer.appendUser(text);
  // Account mode -> the real product chat pipeline (/llm/chat). BYOK escape
  // hatch -> the local Anthropic see-only tool loop (unchanged).
  if (settings.authMode === 'account') {
    await runProductChat(text);
    return;
  }
  try {
    const pageData = includePageContext ? await requestExtractPage(currentTab.id) : null;
    await runChatCompletion(buildContentBlocks(text, pageData), { userVisibleText: text });
  } catch (err) {
    renderer.appendSystemNote(describeError(err));
  }
}

function buildContentBlocks(text, pageData) {
  const blocks = [];
  let finalText = text;
  if (pageData && !text.includes('<untrusted_page_content>')) {
    finalText = `${wrapUntrusted(sanitize(pageData.text))}\n\n${text}`;
  }
  blocks.push({ type: 'text', text: finalText });
  return blocks;
}

// ---------------------------------------------------------------------------
// Chat mode: local SEE_ONLY_TOOLS tool loop against the Anthropic client
// ---------------------------------------------------------------------------

const CHAT_TOOLS = TOOLS.filter((t) => SEE_ONLY_TOOLS.includes(t.name));
const MAX_CHAT_TOOL_STEPS = 6;

async function runChatCompletion(userContentBlocks, opts = {}) {
  if (chatRunActive) return;
  chatRunActive = true;
  el.sendBtn.disabled = true;
  showChatStop(true);

  chatConversation.push({ role: 'user', content: userContentBlocks });

  let previewImage = opts.previewImage || null;
  let steps = 0;

  try {
    while (steps < MAX_CHAT_TOOL_STEPS) {
      steps++;
      const handle = renderer.startAssistant();
      if (previewImage) {
        handle.appendImage(previewImage);
        previewImage = null;
      }

      chatAbortController = new AbortController();
      let stopReason = null;
      const toolBlocks = [];
      const thinkingBlocks = [];
      let currentToolBlock = null;

      try {
        for await (const ev of streamMessage({
          apiKey: settings.apiKey,
          model: settings.model || DEFAULT_MODEL,
          system: buildChatSystem({ jurisdictionNeutral: true }),
          messages: chatConversation,
          tools: CHAT_TOOLS,
          maxTokens: LIMITS.MAX_TOKENS_STEP,
          signal: chatAbortController.signal,
        })) {
          if (ev.type === 'text') {
            handle.pushDelta(ev.delta);
          } else if (ev.type === 'tool_use_start') {
            currentToolBlock = { id: ev.id, name: ev.name, inputJson: '' };
            toolBlocks.push(currentToolBlock);
          } else if (ev.type === 'tool_use_delta') {
            if (currentToolBlock) currentToolBlock.inputJson += ev.partialJson || '';
          } else if (ev.type === 'thinking_block') {
            // Captured for replay ahead of tool_use (thinking-enabled models
            // like Fable 5 require it when continuing a tool-using turn).
            thinkingBlocks.push(ev.block);
          } else if (ev.type === 'stop') {
            stopReason = ev.stopReason;
          }
        }
      } catch (err) {
        handle.finalize();
        renderer.appendSystemNote(describeError(err));
        return;
      }

      const scrub = scrubOutbound(handle.text);
      handle.finalize({ injectionFlagged: scrub.flagged });

      if (stopReason !== 'tool_use' || toolBlocks.length === 0) {
        chatConversation.push({ role: 'assistant', content: [{ type: 'text', text: handle.text }] });
        return;
      }

      await runChatToolStep(handle, toolBlocks, thinkingBlocks);
    }

    renderer.appendSystemNote('Lexi stopped after several tool calls — try rephrasing your question.');
  } finally {
    chatRunActive = false;
    el.sendBtn.disabled = false;
    showChatStop(false);
    applyTabSwitchAfterRun();
  }
}

async function runChatToolStep(handle, toolBlocks, thinkingBlocks = []) {
  const parsedTools = toolBlocks.map((tb) => ({
    ...tb,
    input: safeParseJson(tb.inputJson),
  }));

  const assistantContent = [];
  // Thinking blocks must be replayed verbatim, ahead of any tool_use block.
  for (const tb of thinkingBlocks) assistantContent.push(tb);
  if (handle.text) assistantContent.push({ type: 'text', text: handle.text });
  for (const tb of parsedTools) {
    assistantContent.push({ type: 'tool_use', id: tb.id, name: tb.name, input: tb.input });
  }
  chatConversation.push({ role: 'assistant', content: assistantContent });

  const toolResultContent = [];
  for (const tb of parsedTools) {
    if (tb.name === 'finish' || tb.name === 'ask_user') {
      const text = tb.input?.answer || tb.input?.question || '';
      if (text) renderer.appendSystemNote(text);
      toolResultContent.push({ type: 'tool_result', tool_use_id: tb.id, content: 'acknowledged' });
      continue;
    }

    const result = await execTool(tb.id, tb.name, tb.input, currentTab.id);
    toolResultContent.push(formatToolResult(tb, result));
  }
  chatConversation.push({ role: 'user', content: toolResultContent });
}

function formatToolResult(tb, msg) {
  if (!msg.ok) {
    return { type: 'tool_result', tool_use_id: tb.id, content: String(msg.error || 'Tool failed'), is_error: true };
  }
  if (tb.name === 'screenshot' && msg.result?.dataUrl) {
    return {
      type: 'tool_result',
      tool_use_id: tb.id,
      content: [imageBlock(msg.result.dataUrl), { type: 'text', text: 'Screenshot captured.' }],
    };
  }
  return {
    type: 'tool_result',
    tool_use_id: tb.id,
    content: JSON.stringify(msg.result ?? {}).slice(0, 24000),
  };
}

function safeParseJson(json) {
  if (!json) return {};
  try {
    return JSON.parse(json);
  } catch (err) {
    return {};
  }
}

/** Friendly text for a serialized agent-loop error {type, message, status}. */
function describeAgentError(err) {
  if (!err) return '';
  const type = err.type || '';
  if (type === 'SessionExpiredError') return 'Your Lexi session ended — sign in again.';
  if (type === 'AuthError') return 'Your API key was rejected. Check it in Settings.';
  if (type === 'ForbiddenError') return 'Your API key lacks access to this model. Try another model in Settings.';
  if (type === 'RateLimitError') return 'Rate limited by Anthropic — please wait a moment and try again.';
  if (type === 'OverloadedError') return 'Anthropic is currently overloaded — please try again shortly.';
  if (type === 'UnavailableError') return `Agent mode is unavailable right now: ${err.message || 'the server can’t run it'}`;
  if (type === 'MaxFailuresReachedError' || type === 'MaxStepsReachedError' || type === 'RefusedByPolicy') {
    return err.message || 'Lexi stopped this task.';
  }
  return err.message || 'Something went wrong during the task.';
}

function describeError(err) {
  const name = err?.name || '';
  if (name === 'AuthError') return 'Your API key was rejected. Check it in Settings.';
  if (name === 'RateLimitError') return 'Rate limited by Anthropic — please wait a moment and try again.';
  if (name === 'OverloadedError') return 'Anthropic is currently overloaded — please try again shortly.';
  if (name === 'AbortError') return 'Stopped.';
  // chrome.scripting injection denied: Chrome's activeTab grant for this tab
  // expired (navigation) or was never given (panel opened without a gesture
  // on that tab). A fresh toolbar click re-grants it.
  if (/cannot access contents of the page|must request permission/i.test(err?.message || '')) {
    return 'Lexi can’t read this page yet — click the Lexi toolbar icon on that tab to grant access, then try again.';
  }
  return `Something went wrong: ${err?.message || err}`;
}

// ---------------------------------------------------------------------------
// Chat mode (account): the real product pipeline (/llm/chat, v2 block-SSE)
// ---------------------------------------------------------------------------

/** Captures the current page as a <page_context> payload for product chat. */
async function capturePageContext() {
  try {
    const page = await requestExtractPage(currentTab.id);
    return {
      url: page.url || currentTab.url || '',
      title: page.title || currentTab.title || '',
      text: sanitize(page.text || ''),
    };
  } catch {
    return null;
  }
}

/** Splits a data: URL into the inline-image shape the product chat expects. */
function dataUrlToInlineImage(dataUrl) {
  const comma = typeof dataUrl === 'string' ? dataUrl.indexOf(',') : -1;
  return {
    base64: comma === -1 ? dataUrl : dataUrl.slice(comma + 1),
    media_type: 'image/png',
  };
}

/**
 * Runs one product-chat turn against /llm/chat and drives chat-render from the
 * normalized SSE events. `opts.inlineImages` attaches transient screenshots;
 * `opts.previewImage` renders a preview bubble.
 */
async function runProductChat(userMessage, opts = {}) {
  if (chatRunActive) return;
  chatRunActive = true;
  el.sendBtn.disabled = true;
  showChatStop(true);

  const handle = renderer.startAssistant();
  if (opts.previewImage) handle.appendImage(opts.previewImage);
  chatAbortController = new AbortController();

  // block_index -> {kind, toolId} so a block_stop (which carries only the
  // index + final payload) can settle the right thinking/tool affordance.
  const blockMeta = new Map();

  const onEvent = (evt) => {
    switch (evt.type) {
      case 'stream_start':
        productConversationId = evt.conversationId;
        break;
      case 'text':
        handle.pushDelta(evt.delta);
        break;
      case 'snapshot':
        if (evt.content) handle.pushDelta(evt.content);
        break;
      case 'block_start':
        blockMeta.set(evt.blockIndex, { kind: evt.kind, toolId: evt.toolId });
        if (evt.kind === 'tool') handle.openTool(evt.toolId, evt.name, evt.status);
        else if (evt.kind === 'artifact') handle.openArtifact(evt.title, artifactDeepLink(evt));
        else if (evt.kind === 'question') handle.pushDelta(questionCardText(evt));
        break;
      case 'block_delta':
        if (evt.kind === 'text') handle.pushDelta(evt.delta);
        else if (evt.kind === 'thinking') handle.pushThinking(evt.delta);
        // input_json / artifact_content: not surfaced in v1.
        break;
      case 'block_stop': {
        const meta = blockMeta.get(evt.blockIndex) || {};
        if (meta.kind === 'thinking') handle.settleThinking();
        else if (meta.kind === 'tool' && evt.final) handle.settleTool(meta.toolId, evt.final.status);
        break;
      }
      case 'thinking':
        handle.pushThinking(evt.delta);
        break;
      case 'status_line':
        handle.setStatusLine(evt.message);
        break;
      case 'banner':
        handle.showBanner(evt.message);
        break;
      case 'follow_ups':
        renderer.appendFollowUps(evt.questions, (q) => {
          renderer.appendUser(q);
          runProductChat(q);
        });
        break;
      case 'complete':
        handle.finalize();
        break;
      case 'cancel':
        handle.finalize();
        renderer.appendSystemNote('Generation stopped.');
        break;
      case 'error':
        handle.finalize();
        renderer.appendSystemNote(evt.message || 'Lexi hit an error.');
        break;
      default:
        break;
    }
  };

  try {
    const pageContext = includePageContext ? await capturePageContext() : null;
    await streamProductChat({
      baseUrl: channelConfig.api_base,
      token: settings.extensionToken,
      conversationId: productConversationId,
      userMessage,
      pageContext,
      inlineImages: opts.inlineImages || [],
      sources: [],
      mode: 'chat',
      signal: chatAbortController.signal,
      onEvent,
    });
    handle.finalize();
    // A Stop that lands between reads ends the stream quietly rather than
    // with an AbortError; say so either way.
    if (chatAbortController.signal.aborted) {
      if (opts.agent) cancelProductTurn();
      renderer.appendSystemNote('Stopped.');
    }
  } catch (err) {
    handle.finalize();
    if (err && err.name === 'AuthError') {
      handleRefusedRequest('Lexi’s chat service turned this message down.');
    } else if (err && err.name === 'AbortError') {
      if (opts.agent) cancelProductTurn();
      renderer.appendSystemNote('Stopped.');
    } else {
      renderer.appendSystemNote(describeError(err));
    }
  } finally {
    chatRunActive = false;
    chatAbortController = null;
    el.sendBtn.disabled = sessionExpired;
    showChatStop(false);
    applyTabSwitchAfterRun();
  }
}

/** Tells Lexi to stop the turn. Closing the stream alone leaves the server's
 * agent working in the browser tab; this ends it. Best effort. */
function cancelProductTurn() {
  if (!productConversationId) return;
  fetch(`${channelConfig.api_base}${CHAT_PATH}/${productConversationId}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.extensionToken}` },
  }).catch(() => {});
}

/** Best-effort Open-in-Lexi deep link for a streamed artifact card. */
function artifactDeepLink() {
  const appOrigin = channelConfig.connect_origin || '';
  if (!appOrigin || !productConversationId) return null;
  return `${appOrigin}/chat/${productConversationId}`;
}

// ---------------------------------------------------------------------------
// Agent mode: delegate to agent-loop.js, render its events
// ---------------------------------------------------------------------------

/** Auth descriptor for Agent Mode's transport (proxy in account mode, direct
 * Anthropic in the BYOK escape hatch). */
function agentAuthDescriptor() {
  if (settings.authMode === 'account' && settings.extensionToken) {
    return { mode: 'account', token: settings.extensionToken, baseUrl: channelConfig.api_base };
  }
  return { mode: 'byok', apiKey: settings.apiKey };
}

/** The task as Lexi chat gets it: the user's words, then where to do it. The
 * open page's address goes along only while the user shares the page. */
function agentTaskMessage(task) {
  const url = includePageContext && currentTab && /^https?:\/\//.test(currentTab.url || '') ? currentTab.url : '';
  return `${task}\n\nDo this in my browser${url ? `, starting from the page I have open: ${url}` : ''}.`;
}

/** Agent Mode for a signed-in user: the task goes to Lexi chat, whose agent
 * works in a tab of this browser through the bridge. */
async function handleAgentSendOnChat(task) {
  if (chatRunActive) {
    restoreDraft(task);
    return;
  }
  if (!(await browserUseAllowed())) {
    // Nothing was sent: keep the task in the box and point at the switch.
    restoreDraft(task);
    await refreshAgentEnableRow();
    el.agentEnableBtn.focus();
    return;
  }
  el.sendBtn.disabled = true;
  const problem = await browserConnected();
  el.sendBtn.disabled = sessionExpired;
  if (problem) {
    restoreDraft(task);
    renderer.appendSystemNote(`Lexi couldn’t connect to this browser: ${problem} Try again in a moment.`);
    return;
  }
  renderer.appendUser(task);
  await runProductChat(agentTaskMessage(task), { agent: true });
}

async function handleAgentSend(task) {
  if (!ensureReadyToSend()) {
    restoreDraft(task);
    return;
  }
  if (agentOnChat()) {
    await handleAgentSendOnChat(task);
    return;
  }
  const origin = originOf(currentTab.url);
  const enabled = await isAgentEnabled(origin);
  if (!enabled) {
    // Nothing was sent: keep the task in the box and point at the switch.
    restoreDraft(task);
    await refreshAgentEnableRow();
    el.agentEnableRow.hidden = false;
    if (!el.agentEnableBtn.hidden) el.agentEnableBtn.focus();
    return;
  }

  renderer.appendUser(task);
  agentActivity = createAgentActivity(el.messages);
  clearTimeout(actingBarHideTimer);
  actingBarHideTimer = null;
  el.actingBar.classList.remove('lexi-acting-done');
  setActingControl(null); // reset; the SW reports trusted/fallback on AGENT_ACTING
  setActingBar(true, 'Lexi is starting…');

  agentRun = createAgentRun({
    port,
    tabId: currentTab.id,
    task,
    model: settings.model || DEFAULT_MODEL,
    approvalMode: settings.approvalMode || 'manual',
    auth: agentAuthDescriptor(),
    onEvent: handleAgentEvent,
  });
  agentRun.start();
}

function handleAgentEvent(event) {
  if (!event || !event.type) return;

  switch (event.type) {
    case 'text':
      activity().text(event.delta);
      break;

    case 'thinking':
      activity().thought(event.text);
      break;

    // agent-loop.js emits 'tool_intent' (underscore) with {name, id, input?, target?}.
    case 'tool_intent':
      setActingBar(true, intentTextFor(event));
      activity().toolIntent(event);
      break;

    case 'tool_result':
      activity().toolResult(event);
      break;

    case 'status':
      if ((event.status || event.state) === 'thinking') activity().thinking();
      applyAgentStatus(event);
      break;

    // agent-loop.js emits {type:'tokensSaved', tokens, total}.
    case 'tokensSaved':
      activity().addTokensSaved(event.tokens || 0);
      break;

    case 'confirm':
      activity().toolWaiting(event.toolUseId, 'Waiting for your approval…');
      renderConfirmCard(event);
      break;

    case 'ask_user':
      renderAskUser(event);
      break;

    case 'sw_event':
      // Passthrough of an unsolicited AGENT_STATUS/AGENT_ACTING from the SW.
      break;

    default:
      break;
  }
}

/** The current run's timeline; events that outlive their run start a new one. */
function activity() {
  if (!agentActivity) agentActivity = createAgentActivity(el.messages);
  return agentActivity;
}

/** Human-readable acting-bar text for a tool_intent event from agent-loop. */
function intentTextFor(event) {
  const INTENTS = {
    read_page: 'Reading the page…',
    screenshot: 'Taking a screenshot…',
    click: 'Clicking…',
    type_text: 'Typing…',
    select_option: 'Choosing an option…',
    press_key: 'Pressing a key…',
    scroll: 'Scrolling…',
    navigate: 'Navigating…',
    go_back: 'Going back…',
    find_element: 'Locating an element…',
    find_text: 'Searching the page…',
    wait_for: 'Waiting for the page…',
    ask_user: 'Waiting for you…',
    finish: 'Finishing up…',
  };
  return INTENTS[event.name] || 'Lexi is acting';
}

function applyAgentStatus(event) {
  const status = event.status || event.state;
  if (status === 'thinking') {
    // The run is still live while the model works out its next step, so the
    // bar (and its Stop) stays up.
    setActingBar(true, 'Thinking…');
  } else if (status === 'acting' || status === 'awaiting_confirm') {
    setActingBar(true, event.intent || 'Lexi is acting');
  } else if (status === 'done' || status === 'stopped' || status === 'error') {
    finishAgentRun(status, event);
  }
}

function finishAgentRun(status, event) {
  if (agentActivity) {
    agentActivity.finish(status, { injectionFlagged: !!(event && event.injectionFlagged) });
    agentActivity = null;
  }
  if (status === 'error') {
    // agent-loop.js emits errors as {status:'error', error:{type, message}}.
    const errMsg = (event && event.error && event.error.message) || (event && event.message);
    if (event && event.error && event.error.type === 'SessionExpiredError') {
      handleRefusedRequest('Lexi’s agent service turned this task down.');
    } else if (errMsg) {
      renderer.appendSystemNote(describeAgentError(event.error) || errMsg);
    }
  }

  el.actingBar.classList.add('lexi-acting-done');
  el.actingIntent.textContent = status === 'error' ? 'Lexi hit an error' : 'Done';
  setActingControl(null);
  actingBarHideTimer = setTimeout(() => {
    actingBarHideTimer = null;
    el.actingBar.hidden = true;
    el.actingBar.classList.remove('lexi-acting-done');
  }, 1500);

  agentRun = null;
  if (pendingAgentAsk) {
    pendingAgentAsk = null;
    el.promptInput.placeholder = 'Describe the task Lexi should do on this page…';
  }
  applyTabSwitchAfterRun();
}

// Pending hide of the last run's "Done" bar; a new run cancels it.
let actingBarHideTimer = null;

function setActingBar(visible, intentText) {
  el.actingBar.hidden = !visible;
  if (intentText) el.actingIntent.textContent = intentText;
  // The control badge lives inside the bar; re-render it whenever the bar shows
  // so the trusted/fallback state persists across the run's thinking↔acting
  // toggles (it is only reset to null when the whole run ends).
  if (visible) renderControlBadge();
}

// The SW-reported control mode for the CURRENT run: 'trusted' (chrome.debugger
// attached — real trusted input, like Claude for Chrome) or 'fallback'
// (synthetic DOM events). Persists for the whole run; cleared at run end.
let agentControlMode = null;

function setActingControl(control) {
  agentControlMode = control || null;
  renderControlBadge();
}

function renderControlBadge() {
  const badge = el.actingControl;
  if (!badge) return;
  if (!agentControlMode) {
    badge.hidden = true;
    badge.textContent = '';
    badge.classList.remove('lexi-control-fallback');
    return;
  }
  const trusted = agentControlMode === 'trusted';
  badge.hidden = false;
  badge.textContent = trusted ? 'Controlling tab' : 'Compatibility mode';
  badge.title = trusted
    ? 'Driving this tab with trusted native input events via chrome.debugger.'
    : 'Debugger not attached — using synthetic DOM events (compatibility fallback).';
  badge.classList.toggle('lexi-control-fallback', !trusted);
}

/** While a chat answer streams, the composer's Send button becomes Stop. */
function showChatStop(running) {
  el.sendBtn.hidden = running;
  el.chatStopBtn.hidden = !running;
}

el.chatStopBtn.addEventListener('click', () => chatAbortController?.abort());

el.stopBtn.addEventListener('click', () => {
  // The bar's Stop ends the agent run. A chat answer streaming alongside it
  // has its own Stop in the composer, so it is left alone.
  if (agentRun) agentRun.stop();
  else chatAbortController?.abort();
  setActingBar(false);
});

// ---------------------------------------------------------------------------
// Confirmation card (risky agent actions)
// ---------------------------------------------------------------------------

function renderConfirmCard(event) {
  const fragment = el.confirmTemplate.content.cloneNode(true);
  const card = fragment.querySelector('.lexi-confirm-card');
  const desc = fragment.querySelector('#confirm-desc');
  const remember = fragment.querySelector('#confirm-remember');
  const approveBtn = fragment.querySelector('#confirm-approve');
  const denyBtn = fragment.querySelector('#confirm-deny');

  desc.textContent = describeAction(event);

  const respond = (approved) => {
    card.remove();
    const remembered = Boolean(remember.checked);
    if (typeof event.respond === 'function') {
      // A caller that supplied its own responder (defensive contract).
      event.respond({ approved, remember: remembered });
    } else if (agentRun && typeof agentRun.resolveConfirm === 'function') {
      // Agent mode: the parked loop unblocks IN-PROCESS via resolveConfirm().
      // agent-loop separately fire-and-forgets a CONFIRM_RESPONSE Port message
      // to persist an "always allow" grant, so we must NOT also post one here
      // (and a Port CONFIRM_RESPONSE alone would never unblock the loop).
      agentRun.resolveConfirm(event.toolUseId, approved, { always: remembered });
    } else {
      // Fallback: a SW-driven CONFIRM_REQUIRED (no active local run).
      port?.postMessage({
        type: MSG.CONFIRM_RESPONSE,
        tabId: currentTab && currentTab.id,
        toolUseId: event.toolUseId,
        approved,
        alwaysAllow: remembered,
        actionClass: event.actionClass || null,
        origin: event.origin || (currentTab && originOf(currentTab.url)) || null,
      });
    }
  };

  approveBtn.addEventListener('click', () => respond(true));
  denyBtn.addEventListener('click', () => respond(false));

  el.messages.appendChild(fragment);
  el.messages.scrollTop = el.messages.scrollHeight;
}

const CONFIRM_VERBS = {
  SUBMIT: 'submit this form',
  NAVIGATE_NEW_DOMAIN: 'navigate to a new site',
  PAY: 'make a payment',
  SEND_MESSAGE: 'send a message',
  UPLOAD: 'upload a file',
  DOWNLOAD: 'download a file',
  DELETE: 'delete something',
  CLICK: 'click an element',
  TYPE: 'type into a field',
};

function describeAction(event) {
  if (event.description) return event.description;
  const verb = CONFIRM_VERBS[event.actionClass] || `run ${event.name || event.toolName || 'an action'}`;
  const reason = event.reason ? ` — ${event.reason}` : '';
  const where = (currentTab && currentTab.title) || 'this page';
  return `${verb} on ${where}${reason}`;
}

function renderAskUser(event) {
  pendingAgentAsk = event.toolUseId;
  renderer.appendSystemNote(`Lexi needs your input: ${event.question || 'Please clarify how to proceed.'}`);
  setActingBar(true, 'Waiting for you…');
  el.promptInput.placeholder = 'Type your answer to Lexi…';
  el.promptInput.focus();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/**
 * Chat-only lite build: physically remove the Agent tab from the DOM and hide
 * the (now single-option) mode toggle, so there is no agent-mode entry point in
 * the panel at all. No-op in the full build (AGENT_MODE_AVAILABLE === true), so
 * the full panel is byte-for-byte unchanged.
 */
function applyBuildFlags() {
  if (AGENT_MODE_AVAILABLE) return;
  el.modeAgentBtn?.remove();
  if (el.modeToggle) el.modeToggle.hidden = true;
  if (el.agentEnableRow) el.agentEnableRow.hidden = true;
}

async function boot() {
  applyBuildFlags();
  connectPort();
  populateModelPicker();
  renderQuickActions();
  setMode('chat');

  // Resolve the active backend channel cache-first (never blocks on the
  // network): use the cached value now, and kick a refresh so a server-side
  // channel flip is picked up for the next turn. Failures fall back to the
  // baked prod default already seeded into channelConfig.
  channelConfig = await getActiveConfig();
  refreshChannelConfig()
    .then((cfg) => {
      if (cfg) channelConfig = cfg;
    })
    .catch(() => {});

  followWindowId = await resolveFollowWindowId();
  const [loadedSettings, resolvedTab, nano] = await Promise.all([
    requestSettings().catch(() => ({})),
    resolveTargetTab(),
    nanoAvailability(),
  ]);

  applySettings(loadedSettings.settings || loadedSettings);
  nanoAvailable = nano === 'available';
  refreshAuthUI();

  currentTab = resolvedTab;
  renderContextChip();

  // Register this panel's target tab with the SW so it can route tab-scoped
  // broadcasts (e.g. the debugger-infobar Cancel / DevTools takeover surfacing
  // as AGENT_STOP, or an onDetach) back to this specific panel. Must be the
  // first substantive Port message per the SW's Port contract.
  if (currentTab && currentTab.id !== undefined) {
    port?.postMessage({ type: MSG.PORT_HELLO, tabId: currentTab.id });
  }
  watchActiveTab();
}

// Keep this already-open panel's cached channel config LIVE across a server-
// side channel flip. The background SW's periodic refresh (or any trusted
// context's refresh) writes the new config to chrome.storage.local, which
// fires this listener — without it, a panel left open across a flip would keep
// POSTing chat/agent traffic (with the user's real bearer token) to the OLD
// backend until manually closed. Re-resolve via getActiveConfig() so the value
// is re-validated against the baked allowlist (never trust raw storage) before
// runProductChat/agentAuthDescriptor/artifactDeepLink read it on the next turn.
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[LEXI_CHANNEL_CONFIG]) return;
    getActiveConfig()
      .then((cfg) => {
        if (cfg) channelConfig = cfg;
      })
      .catch(() => {});
  });
}

boot();
