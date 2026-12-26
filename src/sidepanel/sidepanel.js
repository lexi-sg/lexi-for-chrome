// src/sidepanel/sidepanel.js
//
// Side panel controller. Owns the long-lived Port to the service worker,
// quick actions / slash menu, settings load, and streaming render
// (chat-render.js). A signed-in user's messages go to Lexi chat (/llm/chat),
// whose agent also works in a tab of this browser through the browser bridge
// when the user lets it. A user on their own Anthropic key gets a local
// read-only tool loop (tools.js) against the Anthropic client.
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
  BRIDGE_HOST_ACCESS,
  BRIDGE_MODES,
  CHAT_PATH,
  CHATS_PATH,
  LEXI_CHANNEL_CONFIG,
  PANEL_DRAFT_KEY,
} from '../config.js';
import {
  getActiveConfig,
  refreshChannelConfig,
  bakedDefaultConfig,
} from '../background/channel-config.js';
import { streamMessage, imageBlock } from '../agent/anthropic-client.js';
import { TOOLS } from '../agent/tools.js';
import { nanoAvailability } from '../agent/gemini-nano.js';
import {
  buildChatSystem,
  wrapUntrusted,
  sanitize,
  scrubOutbound,
} from '../prompts/system-prompts.js';
import { QUICK_ACTIONS, SECONDARY } from '../prompts/quick-action-templates.js';
import { createRenderer, collectSources, svgIcon } from './chat-render.js';
import { streamProductChat, questionCardText, blocksText } from './product-chat-client.js';
import {
  capturePage,
  pageContextFor,
  requestSiteAccess,
  withSelection,
  getLastCapture,
  onCaptureChange,
  chipContext,
  setPageExcluded,
  isPageExcluded,
  clearExclusionOnNavigation,
  updateSelection,
} from './page-capture.js';
import { createContextLine, captionFor } from './context-line.js';
import { installAnswerLinks } from './link-open.js';

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------

const el = {
  modelPicker: document.getElementById('model-picker'),
  chatTitle: document.getElementById('chat-title'),
  historyBtn: document.getElementById('history-btn'),
  newChatBtn: document.getElementById('new-chat-btn'),
  historyPanel: document.getElementById('history-panel'),
  historyClose: document.getElementById('history-close'),
  historyStatus: document.getElementById('history-status'),
  historyList: document.getElementById('history-list'),
  settingsBtn: document.getElementById('settings-btn'),
  keyBanner: document.getElementById('key-banner'),
  keyBannerText: document.getElementById('key-banner-text'),
  keyBannerBtn: document.getElementById('key-banner-btn'),
  // A new version is downloaded
  updateBar: document.getElementById('update-bar'),
  updateBarSub: document.getElementById('update-bar-sub'),
  updateRestartBtn: document.getElementById('update-restart-btn'),
  updateLaterBtn: document.getElementById('update-later-btn'),
  // Sign-in screen
  signinScreen: document.getElementById('signin-screen'),
  signinBtn: document.getElementById('signin-btn'),
  signinWaiting: document.getElementById('signin-waiting'),
  messages: document.getElementById('messages'),
  chatStopBtn: document.getElementById('chat-stop-btn'),
  browserEnableRow: document.getElementById('browser-enable-row'),
  browserEnableBtn: document.getElementById('browser-enable-btn'),
  browserModeRow: document.getElementById('browser-mode-row'),
  browserMode: document.getElementById('browser-mode'),
  browserModeHint: document.getElementById('browser-mode-hint'),
  quickActions: document.getElementById('quick-actions'),
  quickActionsMore: document.getElementById('quick-actions-more'),
  secondaryMenu: document.getElementById('secondary-actions-menu'),
  composer: document.getElementById('composer'),
  promptInput: document.getElementById('prompt-input'),
  sendBtn: document.getElementById('send-btn'),
  slashMenu: document.getElementById('slash-menu'),
  contextChip: document.getElementById('context-chip'),
  contextPop: document.getElementById('context-pop'),
  contextLive: document.getElementById('context-live'),
};

// chatLink: the open chat in the Lexi web app ("Open this chat in Lexi").
const renderer = createRenderer(el.messages, { chatLink: () => chatPageUrl() });
// Links in answers open in the tab Lexi is attached to, or next to it.
installAnswerLinks(el.messages, () => currentTab?.id);

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** "Let Lexi use this browser" as a +more item and the /browser command;
 * offered only while browser use is available and not yet on. */
const BROWSER_ACTION = {
  id: 'browser',
  slash: '/browser',
  label: 'Let Lexi open tabs and click for you',
  menuLabel: 'Let Lexi use this browser',
  run: () => requestBrowserUse(null),
};
let browserOfferOpen = false;

/** @type {chrome.runtime.Port|null} */
let port = null;
let heartbeatTimer = null;
let reconnectAttempts = 0;
let reconnectTimer = null;

let settings = {
  apiKey: null,
  model: DEFAULT_MODEL,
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

/** Own-key chat's Anthropic conversation history (Messages API `messages` array). */
let chatConversation = [];
let chatAbortController = null;
let chatRunActive = false;

/** Set from the moment a message is sent until its answer has finished, so a
 * second message can't slip in while the first is still being got ready
 * (reading the page, waiting for the browser). */
let turnPending = false;

/** Whether Lexi is busy with a message: getting it ready or answering it. */
function chatBusy() {
  return turnPending || chatRunActive;
}

/** Tells the service worker, which restarts Lexi for an update only when no
 * panel is busy. */
function tellBusy() {
  port?.postMessage({ type: MSG.PANEL_BUSY, busy: chatBusy() });
}

/** Runs one message, start to finish, unless Lexi is busy with another. */
async function oneTurn(work) {
  if (chatBusy()) return;
  turnPending = true;
  tellBusy();
  el.sendBtn.disabled = true;
  try {
    await work();
  } finally {
    turnPending = false;
    tellBusy();
    el.sendBtn.disabled = sessionExpired;
  }
}

/** Product-chat (account mode) conversation id, adopted from stream_start. */
let productConversationId = 0;
/** Its public uuid, as the chat history lists it. */
let productConversationUuid = null;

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
  if (chatBusy()) tellBusy(); // a reconnect during an answer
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

// ---------------------------------------------------------------------------
// Lexi chat asking the user to let it use a site: a card in the chat
// ---------------------------------------------------------------------------

/** id -> card element, for the questions shown in this panel. */
const askCards = new Map();

const ASK_OUTCOMES = {
  once: 'Allowed',
  always: 'Always allowed',
  no: 'Not allowed',
  settled: 'Allowed',
};

/** Shows the service worker's question as a card with its choices. */
function showAskCard(id, view) {
  if (!id || askCards.has(id)) return;
  const card = document.createElement('div');
  card.className = 'lexi-msg lexi-ask-card';
  card.setAttribute('role', 'group');
  const question = document.createElement('div');
  question.className = 'lexi-ask-question';
  question.textContent = view.question || 'Lexi is asking';
  card.setAttribute('aria-label', question.textContent);
  card.appendChild(question);
  if (view.about) {
    const about = document.createElement('div');
    about.className = 'lexi-ask-about';
    about.textContent = view.about;
    card.appendChild(about);
  }
  const actions = document.createElement('div');
  actions.className = 'lexi-ask-actions';
  for (const choice of view.choices || []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = choice.primary ? 'lexi-ask-btn lexi-ask-primary' : 'lexi-ask-btn';
    button.dataset.answer = choice.answer;
    button.textContent = choice.label;
    button.addEventListener('click', () => answerAskCard(id, choice.answer));
    actions.appendChild(button);
  }
  card.appendChild(actions);
  el.messages.appendChild(card);
  askCards.set(id, card);
  el.messages.scrollTop = el.messages.scrollHeight;
  actions.querySelector('.lexi-ask-primary')?.focus({ preventScroll: true });
}

function answerAskCard(id, answer) {
  const card = askCards.get(id);
  if (card) for (const button of card.querySelectorAll('button')) button.disabled = true;
  chrome.runtime.sendMessage({ type: MSG.BRIDGE_ASK_ANSWER, id, answer }).catch(() => {});
}

/** The question was answered (here, in another panel, or it timed out). */
function settleAskCard(id, answer) {
  const card = askCards.get(id);
  if (!card) return;
  askCards.delete(id);
  const actions = card.querySelector('.lexi-ask-actions');
  const outcome = document.createElement('div');
  outcome.className = `lexi-ask-outcome lexi-ask-${answer === 'no' ? 'no' : 'yes'}`;
  outcome.textContent = ASK_OUTCOMES[answer] || 'Not allowed';
  actions.replaceWith(outcome);
  card.classList.add('lexi-ask-settled');
}

// ---------------------------------------------------------------------------
// A new version of Lexi is downloaded: the bar that installs it
// (background/update-ready.js)
// ---------------------------------------------------------------------------

const UPDATE_SUB = 'Restarting closes this panel. Your chats are kept.';
const UPDATE_WAIT_SUB = 'Lexi is still working. Restart when it’s done.';
/** The version the user put off with ✕: its bar stays away in this panel. */
let updatePutOff = null;
let updateSubTimer = null;

function showUpdateBar(version) {
  if (!version || version === updatePutOff) return;
  el.updateBar.dataset.version = version;
  el.updateBarSub.textContent = UPDATE_SUB;
  el.updateBar.hidden = false;
}

/** Restart was pressed while Lexi works: says so for a few seconds. */
function refuseUpdateRestart() {
  el.updateBarSub.textContent = UPDATE_WAIT_SUB;
  clearTimeout(updateSubTimer);
  updateSubTimer = setTimeout(() => {
    el.updateBarSub.textContent = UPDATE_SUB;
  }, 6000);
}

el.updateRestartBtn.addEventListener('click', () => {
  // An answer being written would be cut off.
  if (chatBusy()) refuseUpdateRestart();
  else port?.postMessage({ type: MSG.UPDATE_RESTART, draft: el.promptInput.value });
});

el.updateLaterBtn.addEventListener('click', () => {
  updatePutOff = el.updateBar.dataset.version;
  el.updateBar.hidden = true;
});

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

  if (msg.type === MSG.BRIDGE_ASK) {
    showAskCard(msg.id, msg.view || {});
    return;
  }
  if (msg.type === MSG.BRIDGE_ASK_DONE) {
    settleAskCard(msg.id, msg.answer);
    return;
  }
  if (msg.type === MSG.UPDATE_READY) {
    showUpdateBar(msg.version);
    return;
  }
  if (msg.type === MSG.UPDATE_RESTART) {
    // Not restarted: Lexi is working (in another window, or in the browser),
    // or no update is waiting any more.
    if (msg.reason === 'none') el.updateBar.hidden = true;
    else refuseUpdateRestart();
    return;
  }

  if (msg.type === MSG.SETTINGS && msg.ok !== false) {
    const incoming = msg.settings || msg;
    applySettings(incoming);
    // options.js broadcasts `hasApiKey` (never the raw key). If a key now
    // exists but this panel doesn't hold it yet, pull the real value via
    // GET_SETTINGS so chat can actually authenticate.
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
        } else if (msg.signedOut || msg.expired) {
          onAuthLost(!!msg.expired);
        }
      })
      .catch(() => {});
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

/** The chat's full page capture (page-capture.js): whole text + selection
 * and scroll offsets, or a PDF's bytes. Rejects with Chrome's error when the
 * tab can't be scripted. */
function requestFullPage(tabId, opts = {}) {
  port?.postMessage({ type: MSG.EXTRACT_PAGE, tabId, mode: 'text', full: true, noPdfBytes: !!opts.noPdfBytes });
  return waitForPortMessage(MSG.PAGE_CONTENT, { timeoutMs: 60000 });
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

/**
 * Executes one of own-key chat's read-only tool calls through the SW's
 * EXEC_TOOL path. read_page and screenshot only look at the page, so
 * the SW's policy gate lets them through without a confirmation.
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
 *   - account     -> chat history and new chat in the header
 *   - byok        -> neither (legacy escape-hatch path stays invisible)
 */
function refreshAuthUI() {
  const signedIn = isAuthenticated();
  const account = settings.authMode === 'account';

  // First-run sign-in screen: shown only when NOT authenticated and no keyless
  // nano fallback is available.
  const showSignin = !signedIn && !nanoAvailable && !sessionExpired;
  if (el.signinScreen) el.signinScreen.hidden = !showSignin;
  setComposerSignedOut(showSignin);

  // Chat history and new chat only in account mode.
  el.chatTitle.hidden = !account;
  el.historyBtn.hidden = !account;
  el.newChatBtn.hidden = !account;
  if (!account) closeHistory();

  // The re-auth banner is driven separately by the session-expiry flow.
  if (!sessionExpired && el.keyBanner) el.keyBanner.hidden = true;

  refreshComposerUI();
}

/** Signed out (the sign-in screen shows): no composer, quick actions or
 * Send to type into; the send-time guard still holds on its own. Signed in
 * again: they come back as they were (Send stays off while a message runs or
 * the session expired). */
function setComposerSignedOut(signedOut) {
  const wrap = el.quickActions && el.quickActions.parentElement;
  el.composer.hidden = signedOut;
  if (wrap) wrap.hidden = signedOut;
  el.promptInput.disabled = signedOut;
  if (signedOut) {
    el.sendBtn.disabled = true;
    el.secondaryMenu.hidden = true;
    el.quickActionsMore.setAttribute('aria-expanded', 'false');
  } else {
    el.sendBtn.disabled = chatBusy() || sessionExpired;
  }
}

/** The composer's hint and the browser-use offer follow who is signed in. */
function refreshComposerUI() {
  if (!pendingScreenshotAction) el.promptInput.placeholder = composerPlaceholder();
  refreshBrowserEnableRow();
  updateContextLineVisibility();
}

function composerPlaceholder() {
  return lexiDrivesBrowser()
    ? 'Ask about this page, or give Lexi a task…'
    : 'Ask about this page, or type / for quick actions…';
}

function hideSigninScreen() {
  if (el.signinScreen) el.signinScreen.hidden = true;
  if (el.signinWaiting) el.signinWaiting.hidden = true;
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
  productConversationUuid = null;
  setChatTitle('');
  if (el.messages) el.messages.innerHTML = '';
  // A question Lexi is still waiting on stays answerable.
  for (const card of askCards.values()) el.messages.appendChild(card);
}

function onAuthLost(expired) {
  clearChatSession();
  settings.authMode = null;
  settings.extensionToken = null;
  settings.accountInfo = null;
  if (expired) {
    showSessionExpiredBanner();
  } else {
    sessionExpired = false;
    if (el.keyBanner) el.keyBanner.hidden = true;
    refreshAuthUI();
  }
}

/**
 * A 401 from chat does not by itself mean the session ended: a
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
  if (el.keyBannerText) el.keyBannerText.textContent = 'Your Lexi session ended. Sign in again.';
  if (el.keyBannerBtn) el.keyBannerBtn.textContent = 'Sign in';
  if (el.keyBanner) el.keyBanner.hidden = false;
  if (el.signinScreen) el.signinScreen.hidden = true;
  el.sendBtn.disabled = true; // disable the composer until re-auth
  updateContextLineVisibility();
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

// ---------------------------------------------------------------------------
// Chats: start a new one, or open one of the user's earlier chats
// ---------------------------------------------------------------------------

/** Stops an answer in progress and resolves once Lexi is idle (or after 5 s). */
async function settleChat() {
  if (!chatBusy()) return true;
  chatAbortController?.abort();
  const deadline = Date.now() + 5000;
  while (chatBusy() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !chatBusy();
}

/** A fresh chat: an answer in progress stops, the log empties, and the next
 * message starts a new conversation. */
async function startNewChat() {
  closeHistory();
  if (!(await settleChat())) return;
  clearChatSession();
  el.promptInput.focus();
}

/** The header's title: the open chat's name, or "New chat" until it has one. */
function setChatTitle(name) {
  const named = typeof name === 'string' && !!name.trim() && !/^untitled/i.test(name.trim());
  el.chatTitle.textContent = named ? name.trim() : 'New chat';
  el.chatTitle.title = named ? name.trim() : '';
  el.chatTitle.classList.toggle('is-new', !named);
  return named;
}

/**
 * Lexi names a new chat from its first message, in the background, so the
 * name may not be there yet when the first answer ends: ask again a couple of
 * times. Best effort only; a chat opened or started meanwhile wins.
 */
async function refreshChatTitle() {
  const uuid = productConversationUuid;
  if (!uuid || settings.authMode !== 'account' || el.chatTitle.title) return;
  for (const wait of [0, 2000, 5000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    if (productConversationUuid !== uuid) return;
    try {
      const chat = await fetchChats(`/${encodeURIComponent(uuid)}/messages?limit=1`);
      if (productConversationUuid !== uuid) return;
      if (setChatTitle(chat.name)) return;
    } catch {
      return;
    }
  }
}

function closeHistory() {
  el.historyPanel.hidden = true;
  el.historyBtn.setAttribute('aria-expanded', 'false');
  updateContextLineVisibility();
}

async function fetchChats(path) {
  const response = await fetch(`${channelConfig.api_base}${CHATS_PATH}${path}`, {
    headers: { Authorization: `Bearer ${settings.extensionToken}` },
  });
  if (response.status === 401) {
    const err = new Error('refused');
    err.name = 'AuthError';
    throw err;
  }
  if (!response.ok) throw new Error(`Lexi returned HTTP ${response.status}.`);
  return response.json();
}

/** "14:05" today, "Mon" this week, else "12 Dec". */
function chatWhen(iso) {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return '';
  const now = new Date();
  if (when.toDateString() === now.toDateString()) {
    return when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  if (now - when < 6 * 24 * 60 * 60 * 1000) return when.toLocaleDateString([], { weekday: 'short' });
  return when.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

async function openHistory() {
  el.historyPanel.hidden = false;
  el.historyBtn.setAttribute('aria-expanded', 'true');
  updateContextLineVisibility();
  el.historyList.textContent = '';
  el.historyStatus.textContent = 'Loading your chats…';
  let chats;
  try {
    chats = await fetchChats('?limit=40');
  } catch (err) {
    el.historyStatus.textContent =
      err.name === 'AuthError' ? 'Lexi turned this down. Try again in a moment.' : 'Could not load your chats.';
    if (err.name === 'AuthError') handleRefusedRequest('Lexi didn’t send your chats.');
    return;
  }
  if (el.historyPanel.hidden) return;
  el.historyStatus.textContent = chats.length ? '' : 'No chats yet.';
  for (const chat of chats) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history-item';
    if (chat.id === productConversationUuid) btn.setAttribute('aria-current', 'true');
    const name = document.createElement('span');
    name.className = 'history-name';
    name.textContent = chat.name;
    name.title = chat.name;
    const when = document.createElement('span');
    when.className = 'history-when';
    when.textContent = chat.updated_at ? chatWhen(chat.updated_at) : '';
    btn.append(name, when);
    btn.addEventListener('click', () => openChat(chat.id));
    li.appendChild(btn);
    el.historyList.appendChild(li);
  }
}

/** Shows an earlier chat in the log; the next message goes on with it. */
async function openChat(id) {
  closeHistory();
  if (!(await settleChat())) return;
  await oneTurn(async () => {
    let chat;
    try {
      chat = await fetchChats(`/${encodeURIComponent(id)}/messages`);
    } catch (err) {
      if (err.name === 'AuthError') handleRefusedRequest('Lexi didn’t open that chat.');
      else renderer.appendSystemNote('Could not open that chat.');
      return;
    }
    clearChatSession();
    productConversationId = chat.id;
    productConversationUuid = chat.id;
    // Whether every answer came back with its documents and sources (the
    // endpoint sends text only today), for the closing block's wording.
    let complete = true;
    for (const turn of chat.messages) {
      if (turn.role === 'user') {
        renderer.appendUser(turn.text);
      } else {
        if (!Array.isArray(turn.artifacts)) complete = false;
        const handle = renderer.startAssistant();
        handle.pushDelta(turn.text);
        // Documents the answer made, when the endpoint lists them.
        for (const art of Array.isArray(turn.artifacts) ? turn.artifacts : []) {
          handle.openArtifact(art.title || art.name, chatPageUrl(), { kind: art.kind, state: 'ready' });
        }
        if (Array.isArray(turn.sources) || Array.isArray(turn.citations)) {
          handle.addSources([...(turn.citations || []), ...(turn.sources || [])]);
        }
        handle.finalize({ reopened: true });
        if (handle.missingSources) complete = false;
      }
    }
    // One closing block for the whole chat: its documents and sources live in Lexi.
    if (chat.messages.length) renderer.appendOpenInLexi(chatPageUrl(), { complete });
    setChatTitle(chat.name);
    el.messages.scrollTop = el.messages.scrollHeight;
    el.promptInput.focus();
  });
}

el.newChatBtn.addEventListener('click', startNewChat);
el.historyBtn.addEventListener('click', () => {
  if (el.historyPanel.hidden) openHistory();
  else closeHistory();
});
el.historyClose.addEventListener('click', closeHistory);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !el.historyPanel.hidden) {
    closeHistory();
    el.historyBtn.focus();
  }
});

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
  if (switched && chatRunActive) {
    tabSwitchPending = true;
    return;
  }
  if (switched) tabSwitchPending = false;
  // "Don't send this page" holds for one page: following another tab ends it.
  if (switched) clearExclusionOnNavigation();
  const changed = switched || !currentTab || tab.url !== currentTab.url || tab.title !== currentTab.title;
  currentTab = tab;
  if (changed) scheduleProbe();
  // Re-register so the SW knows which tab this panel's requests are about.
  if (switched) port?.postMessage({ type: MSG.PORT_HELLO, tabId: tab.id });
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
    // A navigation ends "Don't send this page" (status shows even when Chrome
    // hides the URL).
    if (change.url || change.status === 'loading') clearExclusionOnNavigation(tabId);
    if (change.url || change.title || change.favIconUrl) adoptTab(tab);
    if (change.status === 'complete') scheduleProbe();
  });
  // A site allowed in Chrome's menu (or the toolbar) changes what Lexi reads.
  chrome.permissions.onAdded?.addListener(() => scheduleProbe(0));
  chrome.permissions.onRemoved?.addListener(() => scheduleProbe(0));
  el.promptInput.addEventListener('focus', () => probeContext());
  // The tab's selection, live from the content script, for the context line.
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.type !== 'LEXI_CS_SELECTION' || !sender || sender.id !== chrome.runtime.id) return;
    if (sender.tab && currentTab && sender.tab.id === currentTab.id) updateSelection(sender.tab.id, msg.selection, msg.words);
  });
  // A toolbar click grants access to a tab without firing a tab event; coming
  // back to the panel picks up its url and title.
  window.addEventListener('focus', () => refreshCurrentTab().then(() => probeContext()));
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
  el.quickActions.scrollLeft = 0;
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

  // After a hairline: the browser offer, while it is still open to take.
  const sep = document.createElement('div');
  sep.className = 'lexi-menu-sep';
  sep.hidden = !browserOfferOpen;
  const offer = document.createElement('button');
  offer.type = 'button';
  offer.className = 'lexi-menu-browser';
  offer.textContent = BROWSER_ACTION.menuLabel;
  offer.addEventListener('click', () => {
    el.secondaryMenu.hidden = true;
    el.quickActionsMore.setAttribute('aria-expanded', 'false');
    runQuickAction(BROWSER_ACTION);
  });
  sep.appendChild(offer);
  el.secondaryMenu.appendChild(sep);
}

function updateQuickActionsFade() {
  const row = el.quickActions;
  row.classList.toggle('has-more', row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
  row.classList.toggle('has-before', row.scrollLeft > 1);
}

// A click on a half-visible chip must not slide the strip (the first chip
// would be cut off under the user's pointer); keyboard focus still scrolls a
// chip into view.
let chipScrollBefore = null;
el.quickActions.addEventListener('pointerdown', () => {
  chipScrollBefore = el.quickActions.scrollLeft;
});
el.quickActions.addEventListener('pointerup', () => {
  setTimeout(() => {
    chipScrollBefore = null;
  }, 0);
});
el.quickActions.addEventListener('focusin', () => {
  if (chipScrollBefore === null) return;
  const left = chipScrollBefore;
  chipScrollBefore = null;
  requestAnimationFrame(() => {
    el.quickActions.scrollLeft = left;
  });
});

el.quickActions.addEventListener('scroll', updateQuickActionsFade, { passive: true });
new ResizeObserver(updateQuickActionsFade).observe(el.quickActions);

el.quickActionsMore.addEventListener('click', () => {
  const willShow = el.secondaryMenu.hidden;
  el.secondaryMenu.hidden = !willShow;
  el.quickActionsMore.setAttribute('aria-expanded', String(willShow));
});

// Escape closes the +more menu and gives focus back to its button.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || el.secondaryMenu.hidden) return;
  e.preventDefault();
  e.stopPropagation();
  el.secondaryMenu.hidden = true;
  el.quickActionsMore.setAttribute('aria-expanded', 'false');
  el.quickActionsMore.focus();
}, true);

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
  return [...QUICK_ACTIONS, ...(SECONDARY || []), ...(browserOfferOpen ? [BROWSER_ACTION] : [])];
}

function runQuickAction(action) {
  // Runs straight from the click: Chrome's permission prompt needs the gesture.
  if (action.run) {
    action.run();
    return;
  }
  clearScreenshotArm();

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
  el.promptInput.placeholder = 'Ask about what’s on screen…';
  renderContext();
  // The armed state is said by the context line; the strip goes back to its
  // start rather than staying scrolled to the chip.
  chipScrollBefore = null;
  requestAnimationFrame(() => {
    el.quickActions.scrollLeft = 0;
  });
  el.promptInput.focus();
}

function clearScreenshotArm() {
  if (!pendingScreenshotAction) return;
  pendingScreenshotAction = null;
  el.promptInput.placeholder = composerPlaceholder();
  renderContext();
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

function runTextQuickAction(action) {
  return oneTurn(() => runTextQuickActionTurn(action));
}

async function runTextQuickActionTurn(action) {
  if (!ensureReadyToSend()) return;
  const userBubble = renderer.appendUser(action.label);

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
      await sendToLexiChat(messageText, { userBubble });
      return;
    }

    const pageData = await requestExtractPage(currentTab.id);
    // BYOK: page content is appended (sanitized + <untrusted_page_content>-wrapped)
    // as its own block by buildContentBlocks().
    await runChatCompletion(buildContentBlocks(messageText, pageData));
  } catch (err) {
    renderer.appendSystemNote(describeError(err));
  }
}

function runScreenshotAskAction(action, question) {
  return oneTurn(() => runScreenshotAskTurn(action, question));
}

async function runScreenshotAskTurn(action, question) {
  if (!ensureReadyToSend()) return;
  if (!question) return;

  const userBubble = renderer.appendUser(`${action.label}: ${question}`);
  try {
    const shot = await requestScreenshot(currentTab.id, false);

    const messageText = action.prompt({ selection: '', pageText: '', userQuestion: question });

    // Account mode -> attach the screenshot as an inline image on a product-chat turn.
    if (settings.authMode === 'account') {
      await sendToLexiChat(messageText, {
        inlineImages: [dataUrlToInlineImage(shot.dataUrl)],
        previewImage: shot.dataUrl,
        userBubble,
      });
      return;
    }

    const blocks = [imageBlock(shot.dataUrl), { type: 'text', text: messageText }];
    await runChatCompletion(blocks, { previewImage: shot.dataUrl });
  } catch (err) {
    renderer.appendSystemNote(describeError(err));
  }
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
// Browser use: Lexi chat working in a tab of this browser (browser bridge)
// ---------------------------------------------------------------------------

/** Lexi chat can use this browser for a signed-in user, in a build that has
 * the browser bridge (the chat-only lite build does not). */
function lexiDrivesBrowser() {
  return AGENT_MODE_AVAILABLE && settings.authMode === 'account' && !!settings.extensionToken;
}

/** Whether the user lets Lexi chat use this browser: the switch is on and
 * Chrome still grants the host access it asked for. */
async function browserUseAllowed() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.BRIDGE_ENABLED);
  if (!data[STORAGE_KEYS.BRIDGE_ENABLED]) return false;
  return chrome.permissions.contains(BRIDGE_HOST_ACCESS).catch(() => false);
}

const BROWSER_CONNECT_WAIT_MS = 3000;

/** Before a send: if the user lets Lexi use this browser, gives the bridge a
 * moment to be connected, so the turn is offered the browser. The first ask
 * wakes the bridge: a stopped worker starts and connects, and one waiting out
 * a reconnect delay tries again at once. Never holds a message back: without
 * the browser Lexi still answers, and the panel says why it can't use it. */
async function browserReady() {
  if (!lexiDrivesBrowser() || !(await browserUseAllowed())) return;
  const deadline = Date.now() + BROWSER_CONNECT_WAIT_MS;
  let status = null;
  let wake = true;
  for (;;) {
    status = await chrome.runtime.sendMessage({ type: MSG.GET_BRIDGE_STATUS, wake }).catch(() => null);
    wake = false;
    if (status && status.connected) return;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  renderer.appendSystemNote(`This answer can’t use your browser: ${(status && status.error) || 'Could not reach Lexi.'}`);
}

const BRIDGE_ID_WAIT_MS = 1000;

/** This browser's bridge connection id, read from the service worker right
 * before a send so a reconnect's new id is the one used. Null when the user
 * doesn't let Lexi use this browser or it isn't connected: the turn then goes
 * without one. A socket that just opened gets a moment for its `welcome`. */
async function bridgeConnectionId() {
  if (!lexiDrivesBrowser() || !(await browserUseAllowed())) return null;
  const deadline = Date.now() + BRIDGE_ID_WAIT_MS;
  for (;;) {
    const status = await chrome.runtime.sendMessage({ type: MSG.GET_BRIDGE_STATUS }).catch(() => null);
    if (!status || !status.connected) return null;
    if (typeof status.connectionId === 'string' && status.connectionId) return status.connectionId;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** A signed-in user's message to Lexi chat, once the browser is ready for it. */
async function sendToLexiChat(text, opts) {
  // Re-read the active tab before the message is read for it: a tab event
  // can be missed (panel booting, worker restart), and a stale tab means the
  // message goes without the page the user is looking at.
  await refreshCurrentTab();
  await browserReady();
  return runProductChat(text, opts);
}

/** Offers browser use until the user turns it on or says not now; once on,
 * shows the mode it works in instead. */
async function refreshBrowserEnableRow() {
  if (!lexiDrivesBrowser()) {
    el.browserEnableRow.hidden = true;
    el.browserModeRow.hidden = true;
    setBrowserOfferOpen(false);
    return;
  }
  const data = await chrome.storage.local.get([STORAGE_KEYS.BROWSER_OFFER_DISMISSED, STORAGE_KEYS.BRIDGE_MODE]);
  const allowed = await browserUseAllowed();
  // The empty-state line (CSS hides it once the chat has content). A user
  // who said "Not now" to the old card keeps it hidden; +more still offers it.
  el.browserEnableRow.hidden = !!data[STORAGE_KEYS.BROWSER_OFFER_DISMISSED] || allowed;
  el.browserModeRow.hidden = !allowed;
  setBrowserOfferOpen(!allowed);
  showBrowserMode(data[STORAGE_KEYS.BRIDGE_MODE]);
}

function setBrowserOfferOpen(open) {
  browserOfferOpen = open;
  const sep = el.secondaryMenu.querySelector('.lexi-menu-sep');
  if (sep) sep.hidden = !open;
}

function showBrowserMode(mode) {
  const auto = mode === BRIDGE_MODES.AUTO;
  el.browserMode.value = auto ? BRIDGE_MODES.AUTO : BRIDGE_MODES.ASK;
  el.browserModeRow.classList.toggle('is-auto', auto);
  el.browserModeHint.textContent = auto ? 'On any site' : 'Then it doesn’t ask there again';
}

el.browserMode.addEventListener('change', () => {
  showBrowserMode(el.browserMode.value);
  chrome.storage.local.set({ [STORAGE_KEYS.BRIDGE_MODE]: el.browserMode.value });
});

/**
 * Asks Chrome for the host access browser use needs. Call it straight from a
 * click, with nothing awaited before it: the prompt needs the user gesture.
 * Lexi works in a tab the user did not click on, so it needs host access to
 * all sites; which sites it may actually use is still asked site by site
 * (not in Auto).
 * @param {HTMLButtonElement|null} btn - the button pressed, held as
 *   "Turning on…" while Chrome's dialog is open.
 */
async function requestBrowserUse(btn) {
  const pending = chrome.permissions.request(BRIDGE_HOST_ACCESS);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Turning on…';
  }
  const granted = await pending.catch(() => false);
  if (btn) {
    btn.disabled = false;
    btn.textContent = 'Turn on';
  }
  if (!granted) {
    renderer.appendSystemNote('Lexi can’t use this browser yet. Chrome’s permission request was declined.');
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.BRIDGE_ENABLED]: true });
  await refreshBrowserEnableRow();
  el.promptInput.focus();
}

el.browserEnableBtn.addEventListener('click', () => requestBrowserUse(el.browserEnableBtn));

// ---------------------------------------------------------------------------
// Composer submit
// ---------------------------------------------------------------------------

el.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.promptInput.value.trim();
  if (!text) return;
  // One message at a time: while Lexi is busy the text stays in the box.
  if (chatBusy()) return;
  el.promptInput.value = '';
  autosizePromptInput();
  closeSlashMenu();

  // An armed "Screenshot & ask": this submit carries the user's question.
  if (pendingScreenshotAction) {
    const action = pendingScreenshotAction;
    clearScreenshotArm();
    runScreenshotAskAction(action, text);
    return;
  }

  handleChatSend(text);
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

/** Puts back the text that was in the box when "Restart Lexi" was pressed. */
async function restoreCarriedDraft() {
  const { [PANEL_DRAFT_KEY]: draft } = await chrome.storage.session.get(PANEL_DRAFT_KEY);
  if (!draft) return;
  await chrome.storage.session.remove(PANEL_DRAFT_KEY);
  restoreDraft(draft);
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

function handleChatSend(text) {
  return oneTurn(() => chatSendTurn(text));
}

async function chatSendTurn(text) {
  if (!ensureReadyToSend()) {
    restoreDraft(text);
    return;
  }
  dropUnsentTurn();
  const userBubble = renderer.appendUser(text);
  // Account mode -> Lexi chat (/llm/chat), which also drives the browser. BYOK
  // escape hatch -> the local Anthropic see-only tool loop.
  if (settings.authMode === 'account') {
    await sendLexiChatTurn(text, userBubble);
    return;
  }
  try {
    const pageData = await requestExtractPage(currentTab.id);
    await runChatCompletion(buildContentBlocks(text, pageData), { userVisibleText: text });
  } catch (err) {
    restoreDraft(text);
    renderer.appendSystemNote(describeError(err, { draftKept: true }));
  }
}

/** One typed message to Lexi chat. A turn that fails (offline, server error,
 * session ended) puts the message back in the box, and its note offers Retry,
 * which sends it again from there. */
async function sendLexiChatTurn(text, userBubble) {
  const outcome = await sendToLexiChat(text, {
    draftKept: true,
    userBubble,
    beforeRetry: () => {
      if (el.promptInput.value.trim() === text.trim()) {
        el.promptInput.value = '';
        autosizePromptInput();
      }
    },
  });
  if (outcome === 'failed' || outcome === 'withdrawn') {
    restoreDraft(text);
    el.promptInput.focus();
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
// Own-key chat: local read-only tool loop against the Anthropic client
// ---------------------------------------------------------------------------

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
          tools: TOOLS,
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

/**
 * The note card for a failed Lexi chat turn (design spec D2): its kind (the
 * dot), title, sub line and which actions it offers. `kind: 'other'` means not
 * a known case.
 */
function noteFor(err, { draftKept = false, streamMessage = null } = {}) {
  const name = err?.name || '';
  const message = String(err?.message || '');
  if (streamMessage) {
    return { kind: 'error', dot: 'error', title: 'Something went wrong.', sub: `Try again. (${shortReason(streamMessage)})`, full: streamMessage, retry: true };
  }
  if (name === 'GenerationBusyError') {
    return { kind: 'busy', dot: 'wait', title: 'Lexi is still finishing your previous answer.', sub: 'Try again in a moment.', retry: true };
  }
  if (name === 'ConnectionLostError') {
    return { kind: 'lost', dot: 'error', title: 'Lost the connection while answering.', sub: 'The answer may have finished in Lexi.', retry: true, openInLexi: true };
  }
  if (isOfflineError(err)) {
    return {
      kind: 'offline',
      dot: 'error',
      offline: true,
      title: 'You’re offline, or Lexi can’t be reached.',
      sub: draftKept ? 'Your message is still in the box.' : 'Check your connection, then retry.',
      retry: true,
    };
  }
  const status = typeof err?.status === 'number' ? err.status : null;
  if (name === 'RateLimitError' || name === 'OverloadedError' || status === 429 || (status && status >= 500)) {
    return { kind: 'server-busy', dot: 'warn', title: 'Lexi is busy right now.', sub: 'Try again in a moment.', retry: true };
  }
  const reason = status ? `HTTP ${status}` : shortReason(message || String(err || ''));
  return { kind: 'other', dot: 'error', title: 'Something went wrong.', sub: reason ? `Try again. (${reason})` : 'Try again.', full: message, retry: true };
}

function isOfflineError(err) {
  const message = String(err?.message || '');
  if (err?.name === 'TypeError' && /failed to fetch|network|load failed/i.test(message)) return true;
  return /^failed to fetch$|^network ?error$|ERR_NETWORK|ERR_INTERNET_DISCONNECTED/i.test(message);
}

/** A raw reason short enough for a note's sub line (the full text goes in its tooltip). */
function shortReason(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().replace(/[.]$/, '');
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
}

function describeError(err, { draftKept = false } = {}) {
  const name = err?.name || '';
  const kept = draftKept ? ' Your message is still in the box.' : '';
  const message = String(err?.message || '');
  const known = noteFor(err, { draftKept });
  if (known.kind !== 'other') return `${known.title} ${known.sub}`;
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
// Lexi chat (account): the real product pipeline (/llm/chat, v2 block-SSE)
// ---------------------------------------------------------------------------

/** Reads the current tab for a chat turn (page-capture.js): the capture and
 * its <page_context> payload. A tab that can't be read is still sent,
 * flagged with the reason; the context line said so before the send and the
 * caption under the bubble records it. A readable page's `tab_id` lets Lexi
 * chat work in this tab ("click the next page"); the service worker is told
 * first, since it lets chat take only a tab the panel sent. */
async function capturePageContext(query = '') {
  const capture = await captureCurrentTab('send', query);
  if (capture.ok) await offerPanelTab(capture.tabId);
  return { capture, context: pageContextFor(capture) };
}

/** Captures the tab the panel reads. Safe to call any time (e.g. on a tab
 * switch, for a context chip); listeners get the state via onCaptureChange. */
function captureCurrentTab(cause = 'probe', query = '') {
  return capturePage(currentTab, { extract: requestFullPage, cause, query });
}

// Read-only hook for the panel UI (a context chip) and tests: the last
// capture, a way to re-capture, and change events. An extension page global,
// not reachable from web pages.
//   probe()            pre-send read of the current tab -> PageCapture
//   last()             the last capture (probe, send, selection or exclude)
//   context(opts)      chipContext(last(), opts): the A6 render ctx
//   onChange(fn)       fn(capture, cause); returns unsubscribe
//   requestAccess()    asks Chrome for the last capture's site; call it
//                      straight from a click (user gesture), no await first
//   exclude(bool)      "Don't send this page" for the current page
//   isExcluded()
globalThis.lexiPageCapture = {
  probe: () => captureCurrentTab('probe'),
  last: getLastCapture,
  context: (opts) => chipContext(getLastCapture(), opts),
  onChange: onCaptureChange,
  requestAccess: () => requestSiteAccess(getLastCapture()),
  exclude: (on = true) => setPageExcluded(currentTab, on),
  isExcluded: () => isPageExcluded(currentTab),
};

// ---------------------------------------------------------------------------
// Context line above the composer (design spec A)
// ---------------------------------------------------------------------------

const contextLine = createContextLine({
  root: el.contextChip,
  pop: el.contextPop,
  live: el.contextLive,
  actions: {
    allow: () => allowSiteFromLine(),
    exclude: () => {
      if (currentTab) setPageExcluded(currentTab, true);
    },
    include: () => {
      if (!currentTab) return;
      setPageExcluded(currentTab, false);
      probeContext({ force: true });
    },
    screenshot: () => {
      const action = allActions().find((a) => a.needs === 'screenshot');
      if (action) runQuickAction(action);
    },
    cancelShot: () => {
      clearScreenshotArm();
      el.promptInput.focus();
    },
  },
});

/** The line shows for a signed-in Lexi account (the product chat reads the
 * tab through page-capture.js), never over the session-ended banner or the
 * history list. */
function contextLineWanted() {
  return settings.authMode === 'account' && !!settings.extensionToken && !sessionExpired && el.historyPanel.hidden;
}

function updateContextLineVisibility() {
  const was = contextLine.state() !== null;
  contextLine.setVisible(contextLineWanted());
  if (!was && contextLineWanted()) probeContext({ force: true });
}

/** Test hook only: a drawn state that probes do not overwrite. */
let lineOverride = null;

function renderContext() {
  if (lineOverride) {
    contextLine.render(lineOverride);
    return;
  }
  const shot = !!pendingScreenshotAction;
  const c = getLastCapture();
  if (c && currentTab && c.tabId !== currentTab.id) {
    // A read of the tab the panel just left: keep the old line, dimmed,
    // until the new tab's read lands.
    contextLine.setChecking(true);
    return;
  }
  let ctx = c ? chipContext(c, { shot }) : null;
  if (!ctx && shot) ctx = { state: 'shot', title: '', host: '', favIconUrl: '' };
  contextLine.render(ctx);
}

onCaptureChange((capture, cause) => {
  // "Include" republishes the held-back state without the hold; the read
  // that follows says what the page really is.
  if (cause === 'exclude' && !capture.excluded) return;
  renderContext();
});

let probeSeq = 0;
let lastProbeAt = 0;
let probeTimer = null;

/** Reads the tab for the line (nothing is sent). Throttled unless forced. A
 * read over 300ms dims the line; it is never blanked. */
async function probeContext({ force = false } = {}) {
  if (!contextLineWanted() || !currentTab) return;
  if (!force && Date.now() - lastProbeAt < 1500) return;
  lastProbeAt = Date.now();
  const seq = ++probeSeq;
  const slow = setTimeout(() => contextLine.setChecking(true), 300);
  try {
    await captureCurrentTab('probe');
  } catch {
    /* the line keeps its last state */
  } finally {
    clearTimeout(slow);
    if (seq === probeSeq) contextLine.setChecking(false);
  }
}

function scheduleProbe(ms = 250) {
  clearTimeout(probeTimer);
  probeTimer = setTimeout(() => probeContext({ force: true }), ms);
}

/** "Allow on this site" from the line or its popover. Chrome's prompt needs
 * the click, so the request goes out before anything is awaited. */
function allowSiteFromLine() {
  const pending = requestSiteAccess(getLastCapture());
  contextLine.setAllowPending(true);
  pending.then(async (granted) => {
    contextLine.setAllowPending(false);
    if (!granted) {
      contextLine.setAllowDeclined(true);
      return;
    }
    contextLine.setAllowDeclined(false);
    await refreshCurrentTab();
    await probeContext({ force: true });
  });
}

// Test and screenshot hook, only on a panel opened with ?testTabId (the
// hermetic suites and the review harness): draws a line state or the
// permission card without faking Chrome's permission model.
if (new URLSearchParams(location.search).has('testTabId')) {
  globalThis.lexiPanelTest = {
    // Holds until renderLine(null); then the real state is drawn again.
    renderLine: (ctx) => {
      lineOverride = ctx || null;
      renderContext();
    },
    permissionCard: (capture) => appendPagePermissionNote(capture),
  };
}

/** The caption under a sent user bubble: what that message carried (A3). */
function setUserCaption(bubble, text) {
  if (!bubble || !bubble.parentNode) return;
  let meta = bubble.nextElementSibling;
  if (!meta || !meta.classList.contains('lexi-msg-meta')) {
    meta = document.createElement('div');
    meta.className = 'lexi-msg-meta';
    bubble.after(meta);
  }
  meta.textContent = text;
}

function removeUserBubble(bubble) {
  if (!bubble) return;
  const meta = bubble.nextElementSibling;
  if (meta && meta.classList.contains('lexi-msg-meta')) meta.remove();
  bubble.remove();
}

/** The user sent a message: the browser bridge hears a new turn starts, so a
 * tab they closed during an earlier answer may be opened again. */
function bridgeTurnStarted() {
  if (!port) return Promise.resolve();
  port.postMessage({ type: MSG.BRIDGE_TURN_START });
  return waitForPortMessage(MSG.BRIDGE_TURN_START, { timeoutMs: 2000 }).catch(() => {});
}

/** Stop: every browser session this answer started or used ends too (scope
 * off, the "Lexi is acting" border and any waiting card off, the tab kept),
 * and the server is told, so nothing more runs in Chrome. Best effort. */
function stopBrowserTurn(since) {
  if (!port || !since) return;
  port.postMessage({ type: MSG.BRIDGE_STOP_TURN, since });
  waitForPortMessage(MSG.BRIDGE_STOP_TURN, { timeoutMs: 5000 }).catch(() => {});
}

function offerPanelTab(tabId) {
  port?.postMessage({ type: MSG.OFFER_PANEL_TAB, tabId });
  return waitForPortMessage(MSG.OFFER_PANEL_TAB, { timeoutMs: 3000 }).catch(() => {});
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

  retireNoteCards();
  const handle = renderer.startAssistant();
  if (opts.previewImage) handle.appendImage(opts.previewImage);
  chatAbortController = new AbortController();
  // The "still finishing your previous answer" card while a 409'd send waits.
  let waitCard = null;
  let withdrawn = false;

  // block_index -> {kind, toolId} so a block_stop (which carries only the
  // index + final payload) can settle the right thinking/tool affordance.
  const blockMeta = new Map();
  // Lexi's own error event for this turn (shown with Retry once the stream ends).
  let streamError = null;
  let outcome = 'done';
  let sentCapture = null;
  let permissionSurprise = false;
  // When the user sent this message: Stop ends the browser sessions the turn
  // used since then.
  const turnSince = Date.now();
  await bridgeTurnStarted();

  const onEvent = (evt) => {
    switch (evt.type) {
      case 'stream_start':
        productConversationId = evt.conversationId;
        if (evt.publicUuid) productConversationUuid = evt.publicUuid;
        break;
      case 'text':
        handle.pushDelta(evt.delta);
        break;
      // A reconnect's snapshot carries the whole answer so far, and a turn
      // that ended while the connection was down carries the saved answer:
      // both replace what is shown rather than add to it.
      case 'snapshot': {
        const sofar = blocksText(evt.blocks) || evt.content;
        if (sofar) handle.replaceText(sofar);
        for (const block of evt.blocks || []) handle.addSources(collectSources(block));
        break;
      }
      case 'replace_text':
        if (evt.content) handle.replaceText(evt.content);
        break;
      case 'block_start':
        blockMeta.set(evt.blockIndex, { kind: evt.kind, toolId: evt.toolId });
        if (evt.kind === 'tool') handle.openTool(evt.toolId, evt.name, evt.status);
        else if (evt.kind === 'artifact') {
          handle.openArtifact(evt.title, artifactDeepLink(evt), { key: evt.blockIndex, kind: evt.artifactKind });
        }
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
        else if (meta.kind === 'artifact' && evt.final) handle.settleArtifact(evt.blockIndex, evt.final.status);
        // A tool's sources (web results, case law, documents) come with its
        // stop, before the text that cites them.
        if (evt.final) handle.addSources(collectSources(evt.final));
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
      case 'complete':
        handle.finalize();
        break;
      case 'cancel':
        handle.finalize();
        renderer.appendSystemNote('Generation stopped.');
        break;
      case 'error':
        handle.finalize();
        streamError = evt.message || 'Lexi hit an error.';
        break;
      case 'busy_wait':
        if (evt.waiting && !waitCard) {
          handle.element.hidden = true;
          waitCard = appendNoteCard({
            dot: 'wait',
            title: 'Lexi is still finishing your previous answer.',
            sub: 'Your message will send as soon as it’s done.',
            actions: [
              {
                label: 'Cancel',
                onClick: () => {
                  // Withdraw this message only; the earlier answer goes on.
                  withdrawn = true;
                  chatAbortController?.abort();
                },
              },
            ],
          });
          waitCard.dataset.state = 'busy-wait';
        } else if (!evt.waiting && waitCard) {
          waitCard.remove();
          waitCard = null;
          handle.element.hidden = false;
        }
        break;
      default:
        break;
    }
  };

  // Stop while waiting out an earlier answer withdraws this message, rather
  // than stopping the earlier answer on the server.
  const stopWhileWaiting = () => {
    if (waitCard) withdrawn = true;
  };
  chatAbortController.signal.addEventListener('abort', stopWhileWaiting, { once: true });

  try {
    const lineStateAtSend = contextLine.state();
    const read = await capturePageContext(userMessage);
    sentCapture = read.capture;
    // Lexi was told only now that the tab can't be read: the turn ends with
    // the permission card. When the line already said so, the caption is
    // enough (one surface).
    permissionSurprise = sentCapture.reason === 'no_access' && lineStateAtSend !== 'blocked';
    setUserCaption(opts.userBubble, captionFor(sentCapture, { shot: !!(opts.inlineImages && opts.inlineImages.length) }));
    await streamProductChat({
      baseUrl: channelConfig.api_base,
      token: settings.extensionToken,
      conversationId: productConversationId,
      userMessage: withSelection(userMessage, sentCapture),
      pageContext: read.context,
      inlineImages: opts.inlineImages || [],
      sources: [],
      mode: 'chat',
      bridgeConnectionId,
      signal: chatAbortController.signal,
      onEvent,
    });
    handle.finalize();
    // A Stop that lands between reads ends the stream quietly rather than
    // with an AbortError; say so either way.
    if (withdrawn) {
      outcome = withdrawTurn(handle, opts);
    } else if (chatAbortController.signal.aborted) {
      outcome = 'stopped';
      cancelProductTurn();
      stopBrowserTurn(turnSince);
      renderer.appendSystemNote('Stopped.');
    } else if (streamError) {
      outcome = 'failed';
      appendFailureNote(noteFor(null, { streamMessage: streamError }), handle, userMessage, opts);
    } else if (permissionSurprise) {
      appendPagePermissionNote(sentCapture);
    }
  } catch (err) {
    handle.finalize();
    if (withdrawn) {
      outcome = withdrawTurn(handle, opts);
    } else if (err && err.name === 'AbortError') {
      outcome = 'stopped';
      cancelProductTurn();
      stopBrowserTurn(turnSince);
      renderer.appendSystemNote('Stopped.');
    } else if (err && err.name === 'AuthError') {
      outcome = 'failed';
      if (handle.pruneFailed()) handle.element.remove();
      handleRefusedRequest('Lexi’s chat service turned this message down.');
    } else {
      // A lost connection happens after Lexi accepted the message: it stays
      // a sent turn, and the box is not refilled (Retry resends it).
      outcome = err && err.name === 'ConnectionLostError' ? 'lost' : 'failed';
      appendFailureNote(noteFor(err, { draftKept: !!opts.draftKept }), handle, userMessage, opts);
    }
  } finally {
    if (waitCard) waitCard.remove();
    port?.postMessage({ type: MSG.BRIDGE_TURN_END });
    chatRunActive = false;
    chatAbortController = null;
    el.sendBtn.disabled = sessionExpired;
    showChatStop(false);
    applyTabSwitchAfterRun();
    refreshChatTitle();
  }
  return outcome;
}

/**
 * A note card (design spec D2): a dot for its kind, a title, a muted sub line
 * and its buttons (styled as the ask card's). `full` goes in the sub's tooltip
 * when the sub is a shortened server reason.
 */
function appendNoteCard({ dot, title, sub, full, actions = [] }) {
  const card = document.createElement('div');
  card.className = 'lexi-msg lexi-note-card';
  card.dataset.kind = dot;
  const dotEl = document.createElement('span');
  dotEl.className = 'lexi-note-dot';
  dotEl.setAttribute('aria-hidden', 'true');
  const text = document.createElement('div');
  text.className = 'lexi-note-text';
  const titleEl = document.createElement('span');
  titleEl.className = 'lexi-note-title';
  titleEl.textContent = title;
  text.appendChild(titleEl);
  if (sub) {
    const subEl = document.createElement('span');
    subEl.className = 'lexi-note-sub';
    subEl.textContent = sub;
    if (full && full !== sub) subEl.title = full;
    text.appendChild(subEl);
  }
  card.append(dotEl, text);
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'lexi-note-actions';
    if (actions.length > 1) card.classList.add('lexi-note-stacked');
    for (const action of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lexi-ask-btn';
      btn.textContent = action.label;
      // "Open in Lexi" opens a new tab: it carries the out arrow.
      if (action.out) {
        btn.classList.add('lexi-ask-out');
        btn.appendChild(svgIcon('out', 12));
      }
      btn.addEventListener('click', action.onClick);
      row.appendChild(btn);
    }
    card.appendChild(row);
  }
  el.messages.appendChild(card);
  el.messages.scrollTop = el.messages.scrollHeight;
  return card;
}

/** Only the latest failed turn keeps live buttons: older cards keep their text. */
function retireNoteCards() {
  for (const row of el.messages.querySelectorAll('.lexi-note-card .lexi-note-actions')) {
    row.closest('.lexi-note-card')?.classList.remove('lexi-note-stacked');
    row.remove();
  }
}

/** A failed turn: settle the stub, then its note card with Retry (and Open in
 * Lexi when the connection was lost mid-answer). */
/** A failed turn whose message never reached Lexi and is back in the box
 * (offline, busy): its bubble is dimmed, so the text is not shown twice as
 * if sent, and a send from the composer replaces it. */
let unsentTurn = null;
const UNSENT_KINDS = new Set(['offline', 'server-busy', 'busy']);

/** A new message from the composer: drop the unsent one it replaces, so the
 * same text is not in the log twice. */
function dropUnsentTurn() {
  if (!unsentTurn) return;
  const { bubble, card, stub } = unsentTurn;
  unsentTurn = null;
  removeUserBubble(bubble);
  if (card) card.remove();
  if (stub && stub.parentNode && !stub.textContent.trim()) stub.remove();
}

function appendFailureNote(note, handle, userMessage, opts) {
  if (handle.pruneFailed()) handle.element.remove();
  const actions = [];
  let card = null;
  const unsent = UNSENT_KINDS.has(note.kind) && opts.userBubble && opts.userBubble.parentNode;
  if (note.retry) {
    actions.push({
      label: 'Retry',
      onClick: () => {
        if (chatBusy()) return;
        card.remove();
        if (opts.userBubble) opts.userBubble.classList.remove('is-unsent');
        if (unsentTurn && unsentTurn.card === card) unsentTurn = null;
        if (opts.beforeRetry) opts.beforeRetry();
        oneTurn(async () => {
          if (!ensureReadyToSend()) return;
          const outcome = await sendToLexiChat(userMessage, opts);
          if ((outcome === 'failed' || outcome === 'withdrawn') && opts.draftKept) restoreDraft(userMessage);
        });
      },
    });
  }
  if (note.openInLexi) {
    const link = artifactDeepLink() || channelConfig.connect_origin || '';
    if (/^https?:\/\//i.test(link)) {
      actions.push({ label: 'Open in Lexi', out: true, onClick: () => chrome.tabs.create({ url: link }) });
    }
  }
  card = appendNoteCard({ dot: note.dot, title: note.title, sub: note.sub, full: note.full, actions });
  card.dataset.state = note.kind;
  if (unsent) {
    opts.userBubble.classList.add('is-unsent');
    unsentTurn = { bubble: opts.userBubble, card, stub: handle.element };
  } else {
    unsentTurn = null;
  }
  return card;
}

/** Cancel on the "still finishing" card: this message was never sent, so it
 * leaves the log and goes back in the box (sendLexiChatTurn puts it there). */
function withdrawTurn(handle, opts) {
  handle.element.remove();
  if (opts.userBubble && opts.userBubble.parentNode) removeUserBubble(opts.userBubble);
  return 'withdrawn';
}

/** The turn went without the page because Chrome would not let Lexi read the
 * tab: offer to allow this site. On the store build Chrome hides a blocked
 * tab's URL, so a per-site ask is only possible when the URL is known;
 * otherwise the card says to click the Lexi icon on the tab. */
function appendPagePermissionNote(capture) {
  const canAsk = !!(capture.access && capture.access.canRequest && capture.access.scope === 'site');
  const actions = canAsk
    ? [
        {
          label: 'Allow on this site',
          onClick: () => {
            // Straight from the click: Chrome needs the user gesture.
            requestSiteAccess(capture).then(async (granted) => {
              if (!granted) return;
              card.remove();
              if (currentTab && currentTab.id === capture.tabId) {
                await refreshCurrentTab();
                captureCurrentTab().catch(() => {});
              }
            });
          },
        },
      ]
    : [];
  const card = appendNoteCard({
    dot: 'warn',
    title: 'Lexi couldn’t read this tab.',
    sub: canAsk
      ? 'Your message was sent without the page.'
      : 'Your message was sent without the page. Click the Lexi icon in the toolbar on that tab, then ask again.',
    actions,
  });
  card.dataset.state = 'page-permission';
  card.dataset.captureNote = 'no_access';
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

/** The open chat's page in the Lexi web app (/chat/<public uuid>), or null. */
function chatPageUrl() {
  const appOrigin = channelConfig.connect_origin || '';
  const id = productConversationUuid || productConversationId;
  if (!appOrigin || !id) return null;
  return `${appOrigin}/chat/${encodeURIComponent(id)}`;
}

/** Best-effort Open-in-Lexi deep link for a streamed artifact card. */
function artifactDeepLink() {
  return chatPageUrl();
}

/** While a chat answer streams, the composer's Send button becomes Stop. */
function showChatStop(running) {
  el.sendBtn.hidden = running;
  el.chatStopBtn.hidden = !running;
  // Beside Stop the long placeholder is cut mid-word at 360.
  if (!pendingScreenshotAction) el.promptInput.placeholder = running ? 'Ask a follow-up…' : composerPlaceholder();
}

el.chatStopBtn.addEventListener('click', () => chatAbortController?.abort());

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  connectPort();
  populateModelPicker();
  renderQuickActions();
  restoreCarriedDraft().catch(() => {});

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

  // Register this panel's target tab with the SW. Must be the first
  // substantive Port message per the SW's Port contract.
  if (currentTab && currentTab.id !== undefined) {
    port?.postMessage({ type: MSG.PORT_HELLO, tabId: currentTab.id });
  }
  watchActiveTab();
  // A switch made while boot was still resolving fired before the listeners
  // existed; look once more now that they do.
  refreshCurrentTab();
  updateContextLineVisibility();
  probeContext({ force: true });
}

// Keep this already-open panel's cached channel config LIVE across a server-
// side channel flip. The background SW's periodic refresh (or any trusted
// context's refresh) writes the new config to chrome.storage.local, which
// fires this listener — without it, a panel left open across a flip would keep
// POSTing chat traffic (with the user's real bearer token) to the OLD
// backend until manually closed. Re-resolve via getActiveConfig() so the value
// is re-validated against the baked allowlist (never trust raw storage) before
// runProductChat/artifactDeepLink read it on the next turn.
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // The browser-use switch and its mode also live in Lexi's settings page.
    if (changes[STORAGE_KEYS.BRIDGE_ENABLED] || changes[STORAGE_KEYS.BRIDGE_MODE]) refreshBrowserEnableRow();
    if (!changes[LEXI_CHANNEL_CONFIG]) return;
    getActiveConfig()
      .then((cfg) => {
        if (cfg) channelConfig = cfg;
      })
      .catch(() => {});
  });
}

boot();
