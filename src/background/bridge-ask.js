// src/background/bridge-ask.js
//
// Asks the user before Lexi chat (the browser bridge) uses a site that is not
// on their list. One yes to a site covers everything Lexi does there. In Auto
// mode the bridge asks nothing. Chat runs on the server, so this is the only
// place the user can say yes.
//
// Where: in the side panel, as a card in the chat, when a panel is open (the
// service worker gives setPanelSurface() a way to post to its panels). With
// no panel open, in a small Chrome window instead; a panel that closes while
// it asks moves the question to that window. One question at a time; closing
// the window, or no answer within BRIDGE_ASK_TIMEOUT_MS, is a no.
//
// Only Lexi's own pages can answer: the side panel, or the ask page in the
// window opened for that question (answerAsk checks the sender), so a content
// script or a web page cannot approve anything.
//
// notify(state), when given, hears where the question is while it waits:
// {waiting: true, where: 'panel' | 'window', question} when it is shown (again
// when a closing panel moves it to a window), {waiting: false, answer} when it
// ends. The bridge passes it on to the server, so the chat that asked can tell
// the user to answer in Chrome.

import { BRIDGE_ASK_TIMEOUT_MS } from '../config.js';

const ASK_PAGE = 'src/bridge/ask.html';
const PANEL_PAGE = 'src/sidepanel/sidepanel.html';

// id -> {finish(answer), windowId, inPanel, view, notify}
const pending = new Map();
let queue = Promise.resolve();

// {show(id, view) -> boolean, done(id, answer)}: set by the service worker.
let panelSurface = null;

/** How the service worker reaches its open side panels. */
export function setPanelSurface(surface) {
  panelSurface = surface;
}

/** What the user sees: {question, about, choices}, shown as text, never HTML.
 * choices: [{answer: 'once'|'always'|'no', label, primary?}] */
export function askView({ hosts = [] }) {
  return {
    question: `Lexi wants to use ${hosts.join(', ')} in this browser`,
    about:
      'Lexi asks once per site. Your yes covers everything it does there, signed in as you are: submitting, ' +
      'sending, uploading, downloading, paying and deleting. It never types passwords. Close its tab to stop it.',
    choices: [
      { answer: 'always', label: 'Always allow', primary: true },
      { answer: 'once', label: 'Only this task' },
      { answer: 'no', label: 'Don’t allow' },
    ],
  };
}

/**
 * ask(question, {settled}) -> Promise<'once' | 'always' | 'no' | 'settled'>
 *
 * question: {hosts: string[]}, the site Lexi wants to use.
 *
 * settled: checked when the question's turn comes, so a question queued
 * behind another that already answered it (an "Always allow", Auto turned on)
 * is not asked again; true resolves 'settled'.
 * notify: see the header; never told about a question that was not shown.
 * owner: the bridge session asking, so dropAsks() can withdraw it on Stop.
 */
export function ask(question, { settled = null, notify = null, owner = null } = {}) {
  const run = queue.then(async () => {
    if (settled && (await settled().catch(() => false))) return 'settled';
    return show(question, notify, owner);
  });
  queue = run.catch(() => {});
  return run;
}

function tell(entry, state) {
  if (typeof entry.notify !== 'function') return;
  try {
    entry.notify(state);
  } catch {
    // Telling the server is best effort: the question stands either way.
  }
}

function shown(entry) {
  tell(entry, { waiting: true, where: entry.inPanel ? 'panel' : 'window', question: entry.view.question });
}

function show(question, notify = null, owner = null) {
  const id = crypto.randomUUID();
  const view = askView(question);

  return new Promise((resolve) => {
    let timer = null;
    const entry = {
      windowId: null,
      inPanel: false,
      view,
      notify,
      owner,
      finish(answer) {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        if (entry.windowId !== null) chrome.windows.remove(entry.windowId).catch(() => {});
        if (entry.inPanel && panelSurface) panelSurface.done(id, answer);
        tell(entry, { waiting: false, answer });
        resolve(answer);
      },
    };
    pending.set(id, entry);
    timer = setTimeout(() => entry.finish('no'), BRIDGE_ASK_TIMEOUT_MS);
    entry.inPanel = !!(panelSurface && panelSurface.show(id, view));
    if (!entry.inPanel) openWindow(id, entry);
    shown(entry);
  });
}

function openWindow(id, entry) {
  const params = new URLSearchParams({ id, view: JSON.stringify(entry.view) });
  chrome.windows
    .create({
      url: chrome.runtime.getURL(`${ASK_PAGE}?${params}`),
      type: 'popup',
      width: 460,
      height: 380,
      focused: true,
    })
    .then((win) => {
      entry.windowId = win.id;
      if (!pending.has(id)) chrome.windows.remove(win.id).catch(() => {});
    })
    .catch(() => entry.finish('no'));
}

/** The user turned Auto on: the question on screen needs no answer. */
export function settleAsks() {
  for (const entry of [...pending.values()]) entry.finish('settled');
}

/** The user stopped the sessions in `owners` (side panel Stop): their
 * questions on screen are withdrawn, as a no. */
export function dropAsks(owners) {
  const set = owners instanceof Set ? owners : new Set(owners || []);
  for (const entry of [...pending.values()]) {
    if (entry.owner !== null && set.has(entry.owner)) entry.finish('no');
  }
}

/** The last side panel closed: its open questions move to a window. */
export function panelsGone() {
  for (const [id, entry] of pending) {
    if (!entry.inPanel || entry.windowId !== null) continue;
    entry.inPanel = false;
    openWindow(id, entry);
    shown(entry);
  }
}

/**
 * An answer. Accepted only from the side panel (for a question shown there)
 * or from the ask page in the window opened for that question; returns
 * whether it was.
 */
export function answerAsk(id, answer, sender) {
  const entry = pending.get(id);
  if (!entry || !sender) return false;
  const url = String(sender.url || '');
  const fromPanel = entry.inPanel && url.startsWith(chrome.runtime.getURL(PANEL_PAGE));
  const fromWindow =
    url.startsWith(chrome.runtime.getURL(ASK_PAGE)) && !!sender.tab && sender.tab.windowId === entry.windowId;
  if (!fromPanel && !fromWindow) return false;
  entry.finish(['once', 'always'].includes(answer) ? answer : 'no');
  return true;
}

/** Questions waiting in the side panel, for a panel that opens meanwhile. */
export function panelQuestions() {
  return [...pending].filter(([, e]) => e.inPanel).map(([id, e]) => ({ id, view: e.view }));
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const entry of [...pending.values()]) {
    if (entry.windowId === windowId) entry.finish('no');
  }
});
