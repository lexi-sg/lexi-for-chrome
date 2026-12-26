// src/agent/tab-reuse.js
//
// Which of the user's tabs is "not in use": a page they would not miss if
// Lexi put something else in it. Used by the browser bridge (a new session
// may work in the user's active tab instead of opening another one) and by
// the side panel (a link in an answer opens in the current tab instead of a
// new one). Kept conservative on purpose: anything not on this list is in use.
//
// Pure ES module, no chrome.* calls, so the SW, the side panel and the tests
// share it.

import { CHANNELS } from '../config.js';

// The browser's own empty pages. `chrome://newtab` is what a new tab shows;
// `chrome://new-tab-page` is the WebUI it loads; Edge has its own.
const BLANK_URLS = new Set([
  'about:blank',
  'chrome://newtab/',
  'chrome://new-tab-page/',
  'chrome://new-tab-page-third-party/',
  'edge://newtab/',
  'brave://newtab/',
]);

/** Whether `url` is the browser's own empty page (a new tab, about:blank). */
export function isBlankUrl(url) {
  const raw = String(url || '').trim().replace(/[?#].*$/, '');
  return raw === 'about:blank' || BLANK_URLS.has(raw.replace(/\/?$/, '/'));
}

// Lexi's own web app pages that only exist for the extension: the sign-in
// handoff ("Connected! You can close this tab") and its siblings.
const LEXI_EXTENSION_PATH_RE = /^\/extension(\/|$)/;

function lexiAppOrigins() {
  const origins = new Set();
  for (const ch of Object.values(CHANNELS)) {
    for (const base of [ch.connect_origin, ch.connect_url, ch.api_base]) {
      try {
        origins.add(new URL(base).origin);
      } catch {
        // A malformed baked value never matches anything.
      }
    }
  }
  return origins;
}

// Extension pages a user can sit on in a normal tab and not miss. The side
// panel (opened as a tab only by the test harness) and the ask window are
// not: they are live UI.
const OWN_IDLE_PATHS = ['/src/options/options.html'];

/**
 * Whether `url` (a tab's url or pendingUrl) is a page that is not in use.
 * `extensionOrigin` is chrome-extension://<this id> (omit it outside the
 * extension). An unknown url (undefined: Chrome hides it without access) is
 * in use; an empty string is a tab that has not loaded anything yet.
 */
export function isUrlNotInUse(url, { extensionOrigin = null } = {}) {
  if (url === '') return true;
  if (typeof url !== 'string') return false;
  const raw = url.trim();
  if (!raw) return true;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/?$/, '/');
  if (parsed.protocol === 'about:') return parsed.pathname === 'blank';
  if (BLANK_URLS.has(normalized)) return true;
  if (parsed.protocol === 'chrome-extension:') {
    // Compared as scheme + host: some URL parsers give such a URL a null origin.
    const own = `${parsed.protocol}//${parsed.host}`;
    return !!extensionOrigin && own === String(extensionOrigin).replace(/\/$/, '') && OWN_IDLE_PATHS.includes(parsed.pathname);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return lexiAppOrigins().has(parsed.origin) && LEXI_EXTENSION_PATH_RE.test(parsed.pathname);
}

/** isUrlNotInUse for a chrome.tabs.Tab: its pending url counts first (a tab
 * still loading is going somewhere the user asked for). */
export function isTabNotInUse(tab, opts) {
  if (!tab) return false;
  if (tab.pendingUrl) return isUrlNotInUse(tab.pendingUrl, opts) && (tab.url === undefined || isUrlNotInUse(tab.url, opts));
  return isUrlNotInUse(tab.url, opts);
}
