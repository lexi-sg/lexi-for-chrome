// src/background/update-ready.js
//
// "Update ready": Chrome downloads a new version of Lexi in the background
// but installs it only while the extension is idle, and says nothing. Lexi is
// rarely idle (an open side panel, the bridge's socket), so a version could
// wait for a browser restart. This module tells the user instead: a dot on
// the toolbar icon and a bar in the side panel, whose button installs it. With
// nothing of Lexi open and no work in the browser, it installs by itself.
//
// Installing means chrome.runtime.reload(): it closes the side panel and
// clears chrome.storage.session (bridge sessions, a sign-in in progress).

import { MSG, UPDATE_READY_KEY, CONNECT_NONCE_KEY } from '../config.js';

const BADGE_COLOR = '#045b6c'; // the teal accent mark
const TITLE_READY = 'Open Lexi (update ready)';

/**
 * createUpdateReady(deps) -> {show, restart, installIfIdle}
 *
 * Call it while the service worker's module evaluates: the event listener has
 * to be there when Chrome starts the worker to deliver the event.
 *
 * deps:
 *   broadcast(message) - to every open side panel
 *   working()          - an answer or a browser command is running now
 *   settled()          - async; no browser session is held either
 */
export function createUpdateReady({ broadcast, working, settled }) {
  chrome.runtime.onUpdateAvailable.addListener(({ version }) => {
    markReady(version).catch(() => {});
  });

  async function markReady(version) {
    // Kept for a restarted service worker: Chrome sends the event once. The
    // reload that installs the update clears it.
    await chrome.storage.session.set({ [UPDATE_READY_KEY]: version });
    broadcast({ type: MSG.UPDATE_READY, version });
    await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
    await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    await chrome.action.setBadgeText({ text: '•' });
    await chrome.action.setTitle({ title: TITLE_READY });
  }

  /** The downloaded version waiting to be installed, or null. */
  async function readyVersion() {
    const data = await chrome.storage.session.get(UPDATE_READY_KEY);
    return data[UPDATE_READY_KEY] || null;
  }

  /** Tells a side panel that just opened. */
  async function show(port) {
    const version = await readyVersion();
    if (version) port.postMessage({ type: MSG.UPDATE_READY, version });
  }

  /** The user pressed "Restart Lexi". Replies only when it did not restart. */
  async function restart() {
    if (!(await readyVersion())) return { type: MSG.UPDATE_RESTART, ok: false, reason: 'none' };
    if (working()) return { type: MSG.UPDATE_RESTART, ok: false, reason: 'working' };
    chrome.runtime.reload();
    return null;
  }

  /** Installs a waiting update when the user would not notice: no Lexi page
   * open (panel, settings, a question's window), no sign-in under way, no
   * browser session. */
  async function installIfIdle() {
    if (!(await readyVersion())) return;
    const signIn = await chrome.storage.session.get(CONNECT_NONCE_KEY);
    if (signIn[CONNECT_NONCE_KEY]) return;
    if (!(await settled())) return;
    const open = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL', 'TAB', 'POPUP'] });
    if (open.length || working()) return;
    chrome.runtime.reload();
  }

  return { show, restart, installIfIdle };
}
