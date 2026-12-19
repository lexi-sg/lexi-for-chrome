// src/background/bridge-ask.js
//
// Asks the user before Lexi chat (the browser bridge) uses a site that is not
// on their list, and before it does anything Agent Mode would confirm
// (submit, pay, send, upload, download, delete). Chat runs on the server, so
// this is the only place the user can say yes.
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

import { BRIDGE_ASK_TIMEOUT_MS, BRIDGE_ACTION_LABELS as ACTION_LABELS } from '../config.js';

const ASK_PAGE = 'src/bridge/ask.html';
const PANEL_PAGE = 'src/sidepanel/sidepanel.html';

// Actions the user is asked about every time: no "Always" for them.
const ASK_EVERY_TIME = new Set(['PAY', 'DELETE']);

// id -> {finish(answer), windowId, inPanel, view, notify}
const pending = new Map();
let queue = Promise.resolve();

// {show(id, view) -> boolean, done(id, answer)}: set by the service worker.
let panelSurface = null;

/** How the service worker reaches its open side panels. */
export function setPanelSurface(surface) {
  panelSurface = surface;
}

/** A label for the action class, for the question and error messages. */
export function actionLabel(actionClass) {
  return ACTION_LABELS[actionClass] || `do “${String(actionClass || 'this').toLowerCase()}”`;
}

/** Whether the user may allow this action class on a site for good. */
export function canAlwaysAllow(actionClass) {
  return !ASK_EVERY_TIME.has(actionClass);
}

/**
 * What the user sees: {question, element?, typed?, about, choices}. Every
 * string is shown as text, never HTML (an element's name is the website's).
 * choices: [{answer: 'once'|'always'|'no', label, primary?}]
 */
export function askView(question) {
  if (question.kind === 'site') {
    const hosts = (question.hosts || []).join(', ');
    return {
      question: `Lexi wants to use ${hosts} in this browser`,
      about:
        'It works in a background tab in the “Lexi” tab group, signed in as you are on that site. ' +
        'It never types passwords, and asks again before it submits, sends, pays, uploads, downloads ' +
        'or deletes anything. Close the tab to stop it.',
      choices: [
        { answer: 'once', label: 'Allow for this task', primary: true },
        { answer: 'always', label: 'Always allow' },
        { answer: 'no', label: 'Don’t allow' },
      ],
    };
  }
  const host = question.host || 'this site';
  const choices = [{ answer: 'once', label: 'Allow', primary: true }];
  if (canAlwaysAllow(question.action)) {
    choices.push({ answer: 'always', label: `Always allow on ${host}` });
  }
  choices.push({ answer: 'no', label: 'Don’t allow' });
  return {
    question: `Lexi wants to ${actionLabel(question.action)} on ${host}`,
    element: question.file
      ? `File: “${String(question.file).slice(0, 120)}”`
      : question.element
        ? `On: “${String(question.element).slice(0, 120)}”`
        : '',
    typed: question.text ? `Text: “${String(question.text).slice(0, 200)}”` : '',
    about: 'Check the Lexi tab before you allow it. Nothing happens if you don’t answer.',
    choices,
  };
}

/**
 * ask(question, {settled}) -> Promise<'once' | 'always' | 'no' | 'settled'>
 *
 * question:
 *   {kind: 'site', hosts: string[]}                  — Allow for this task / Always / No
 *   {kind: 'action', host, action, element?, text?, file?} — Allow / Always (most) / No
 *
 * settled: checked when the question's turn comes, so a question queued
 * behind another that already answered it (an "Always allow") is not asked
 * again; true resolves 'settled'.
 * notify: see the header; never told about a question that was not shown.
 */
export function ask(question, { settled = null, notify = null } = {}) {
  const run = queue.then(async () => {
    if (settled && (await settled().catch(() => false))) return 'settled';
    return show(question, notify);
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

function show(question, notify = null) {
  const id = crypto.randomUUID();
  const view = askView(question);

  return new Promise((resolve) => {
    let timer = null;
    const entry = {
      windowId: null,
      inPanel: false,
      view,
      notify,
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
