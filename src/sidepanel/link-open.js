// src/sidepanel/link-open.js
//
// Links in chat answers open through the panel, not through the anchor's own
// default action (target=_blank behaves differently in Chrome's side panel
// than in a tab, and a re-render can swallow the click). One delegated
// listener on the messages log:
//
//   plain click / Enter: in the tab the panel is attached to when that tab
//     is "not in use" (src/agent/tab-reuse.js), else in a new active tab
//     right next to it;
//   Ctrl/Cmd-click or middle-click: a new background tab next to it;
//   anything that is not http(s): nothing.
//
// The anchors keep their href (hover, copy link) and rel.

import { isTabNotInUse } from '../agent/tab-reuse.js';

/** Whether `href` is an http(s) url. */
export function isWebUrl(href) {
  try {
    const { protocol } = new URL(href);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

async function getTab(tabId) {
  if (typeof tabId !== 'number') return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

/**
 * Opens `url` from the panel. `tabId` is the tab the panel is attached to.
 * `background`: a new tab that does not take focus (Ctrl/Cmd/middle click).
 * Resolves to 'current' or 'new'.
 */
export async function openAnswerLink(url, { tabId, background = false } = {}) {
  if (!isWebUrl(url)) return null;
  const tab = await getTab(tabId);
  // A hidden url (no access to the tab) counts as in use.
  if (!background && tab && isTabNotInUse(tab, { extensionOrigin: location.origin })) {
    try {
      await chrome.tabs.update(tab.id, { url });
      return 'current';
    } catch {
      // The tab went away: fall through to a new one.
    }
  }
  const props = { url, active: !background };
  if (tab) {
    props.index = tab.index + 1;
    props.windowId = tab.windowId;
  }
  try {
    await chrome.tabs.create(props);
  } catch {
    // Its window closed in between: anywhere is better than nowhere.
    await chrome.tabs.create({ url, active: !background });
  }
  return 'new';
}

/**
 * Handles every link click inside `container` (the messages log).
 * `getTabId()` returns the id of the tab the panel is attached to.
 */
export function installAnswerLinks(container, getTabId) {
  function linkFor(e) {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    return a && container.contains(a) ? a : null;
  }
  function handle(e, background) {
    const a = linkFor(e);
    if (!a) return;
    e.preventDefault();
    // a.href is resolved: a relative or odd value is never http(s) here.
    const url = a.href;
    if (!isWebUrl(url)) return;
    openAnswerLink(url, { tabId: getTabId(), background }).catch(() => {});
  }
  container.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    handle(e, e.ctrlKey || e.metaKey);
  });
  container.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    handle(e, true);
  });
}
