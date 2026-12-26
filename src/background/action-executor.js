// src/background/action-executor.js
//
// Maps a single agent tool call to its execution path: CDP (primary, trusted
// input events dispatched by cdp-driver.js) when the debugger is attached, or
// a content-script synthetic-event FALLBACK when it isn't (no "debugger"
// permission granted for this origin yet, or another debugger -- e.g.
// DevTools -- already owns the tab). Every mutating action re-verifies the
// tab's origin immediately before dispatch (TOCTOU / mid-navigation defense)
// and hard-blocks typing into password/payment fields.
//
// Runs inside the service worker. service-worker.js's EXEC_TOOL handler
// delegates directly to execute() and relays the result back to the panel as
// TOOL_RESULT. Detaching the debugger at the end of a run is the caller's
// responsibility (cdp.detach / cdp.detachAll), not this module's.

import { MSG, LIMITS } from '../config.js';
import * as cdp from './cdp-driver.js';
import { isAgentEnabled, isDenylisted } from './permission-manager.js';
import { httpHostOf, isAllowedHost } from '../agent/host-scope.js';
import {
  executableRefusal,
  isExecutableMime,
  isExecutableName,
  pathBaseName,
  urlFileName,
} from './download-policy.js';
import { findInPdf, looksLikePdf, readTabPdf } from './pdf-reader.js';
import { keepInTab } from './same-tab.js';

/** Thrown internally when CDP is unavailable for this tab/origin and we must
 * fall back to the content-script synthetic-event path. Never leaks out of
 * execute() -- it's always translated into a fallback attempt or a plain
 * {ok:false, error} result. */
class NoDebuggerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NoDebuggerError';
  }
}

// Content scripts have no bundler and cannot use `import`; service-worker.js
// (and this module, independently, since it also needs to guarantee the
// content script is present before messaging it) injects them in dependency
// order via chrome.scripting.executeScript. Paths are extension-root-relative.
const CONTENT_SCRIPT_FILES = [
  'src/content/extract-text.js',
  'src/content/dom-index.js',
  'src/content/find-text.js',
  'src/content/overlay.js',
  'src/content/content-script.js',
];

function describeError(err) {
  if (!err) return 'Unknown error.';
  return err.message || String(err);
}

function isDebuggerUnavailable(err) {
  return err instanceof cdp.DebuggerBusyError || err instanceof NoDebuggerError;
}

/** Re-read the tab's current URL origin straight from chrome.tabs (no CDP
 * dependency -- this must work even before any debugger is attached). */
async function currentOrigin(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab?.url) return null;
  try {
    return new URL(tab.url).origin;
  } catch (_e) {
    return null;
  }
}

/** Ensure the content-script bundle is present in the tab, injecting it (in
 * dependency order) exactly once per navigation via the window.__lexiInjected
 * guard that content-script.js sets. */
async function ensureContentScript(tabId) {
  let injected = false;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => !!window.__lexiInjected,
    });
    injected = results?.[0]?.result === true;
  } catch (_e) {
    injected = false;
  }
  if (injected) return;
  await chrome.scripting.executeScript({
    target: { tabId },
    files: CONTENT_SCRIPT_FILES,
  });
}

async function resolveRef(tabId, ref) {
  await ensureContentScript(tabId);
  const res = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_RESOLVE_REF, ref });
  return res || { found: false };
}

/**
 * Stale-bbox / off-viewport guard for the CDP input path. CDP Input.* uses
 * viewport-relative CSS pixels, so an element scrolled below the fold has a
 * bbox center beyond innerHeight and a trusted click there would land on
 * nothing. If the freshly-resolved center is outside the viewport, scroll the
 * element into view (scrollIntoView is not security-sensitive and needs no
 * trusted event) and RE-RESOLVE so the caller dispatches at the element's real,
 * current in-viewport position. Returns the (possibly refreshed) refInfo. A
 * no-op when the element is already in view or the content script is too old to
 * report viewport dims (backward-compatible).
 */
async function ensureRefInViewport(tabId, ref, refInfo) {
  const vp = refInfo && refInfo.viewport;
  if (!vp || !vp.h) return refInfo;
  const inView = (info) => {
    const { x, y, w, h } = info.bbox;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const v = info.viewport || vp;
    return cx >= 0 && cy >= 0 && cx <= v.w && cy <= v.h;
  };
  if (inView(refInfo)) return refInfo;
  // INSTANT scroll (never smooth): a smooth animation races the bbox re-read
  // below — the click would land at a mid-animation position and miss. The
  // dom-index marks every indexed element with data-lexi-ref, so it's
  // addressable from an injected func without a content-script round trip.
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: (r) => {
        const el = document.querySelector(`[data-lexi-ref="${CSS.escape(r)}"]`);
        if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      },
      args: [ref],
    })
    .catch(() => {});
  // Re-resolve until the bbox is in-viewport and stable across two consecutive
  // reads (guards against residual layout/scroll settling).
  let last = refInfo;
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 120));
    const fresh = await resolveRef(tabId, ref);
    if (!fresh || !fresh.found) return last;
    const stable = last.bbox && fresh.bbox.x === last.bbox.x && fresh.bbox.y === last.bbox.y;
    const done = inView(fresh) && stable;
    last = fresh;
    if (done) return fresh;
  }
  return last;
}

/** Lazily attach the debugger for a mutating action, but only if the user has
 * explicitly enabled agent actions on this origin. Throws NoDebuggerError
 * (caught by callers as a signal to use the synthetic-event fallback) rather
 * than a hard failure, since not having agent-mode enabled is an expected,
 * recoverable state -- not a bug. */
async function ensureAttached(tabId, origin) {
  if (cdp.isAttached(tabId)) return;
  if (!cdp.isCdpAvailable()) {
    throw new NoDebuggerError('chrome.debugger API is unavailable (optional permission not granted).');
  }
  let enabled = false;
  try {
    enabled = await isAgentEnabled(origin);
  } catch (_e) {
    enabled = false;
  }
  if (!enabled) {
    throw new NoDebuggerError('Agent actions are not enabled for this site; using the synthetic-event fallback.');
  }
  await cdp.attach(tabId);
}

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Decode a data: URL into a Blob WITHOUT fetch() — the extension CSP's
 * connect-src ('self' + api.anthropic.com only) blocks fetching data: URLs,
 * so a fetch(dataUrl) here would throw "Failed to fetch". */
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const meta = dataUrl.slice(0, comma);
  const mime = (/^data:([^;,]+)/.exec(meta) || [])[1] || 'image/png';
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** Downscale a data: PNG so its long edge is <= maxLongEdgePx (LIMITS.MAX_IMAGE_PX
 * by default), matching the vision cost-control policy in the spec. Exported
 * so service-worker.js's own CAPTURE_SCREENSHOT (perception) path can reuse
 * the exact same downscale behaviour as the screenshot TOOL path below. */
export async function downscaleDataUrl(dataUrl, maxLongEdgePx = LIMITS.MAX_IMAGE_PX) {
  const blob = dataUrlToBlob(dataUrl);
  const bitmap = await createImageBitmap(blob);
  const longEdge = Math.max(bitmap.width, bitmap.height);
  const scale = longEdge > maxLongEdgePx ? maxLongEdgePx / longEdge : 1;
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, width, height);
  const outBlob = await canvas.convertToBlob({ type: 'image/png' });
  const buffer = await outBlob.arrayBuffer();
  return {
    dataUrl: `data:image/png;base64,${arrayBufferToBase64(buffer)}`,
    width,
    height,
  };
}

// read_page's text cap, the same as extract-text.js extractReadable uses for
// every other page: ~LIMITS.MAX_TEXT_TOKENS at 4 chars a token, keeping the
// first 70% and the last 20%.
const MAX_TEXT_CHARS = LIMITS.MAX_TEXT_TOKENS * 4;

export function capReadText(text) {
  const s = String(text || '');
  if (s.length <= MAX_TEXT_CHARS) return { text: s, truncated: false };
  const head = s.slice(0, Math.floor(MAX_TEXT_CHARS * 0.7));
  const tail = s.slice(s.length - Math.floor(MAX_TEXT_CHARS * 0.2));
  return { text: `${head}\n\n…[truncated]…\n\n${tail}`, truncated: true };
}

async function tabUrlOf(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab?.url || '';
  } catch (_e) {
    return '';
  }
}

/** The PDF the tab shows (or the one PDF a near-empty page frames), parsed
 * with pdf.js; null when the tab is not a PDF. `page` is the content
 * script's ordinary CS_EXTRACT answer, if there is one. Throws on a PDF that
 * cannot be read, so the caller fails instead of returning empty text. */
async function tabPdf(tabId, page) {
  const url = await tabUrlOf(tabId);
  const suspect = looksLikePdf(url, page?.contentType) || !!page?.embeddedPdf;
  if (!suspect) return null;
  return readTabPdf(tabId, { tabUrl: url });
}

/** Runs in the page (the content scripts' isolated world): what tabPdf
 * needs, without extracting the whole text. */
function pagePdfFacts() {
  const et = window.__lexi && window.__lexi.extractText;
  const contentType = String(document.contentType || '');
  let embeddedPdf = false;
  try {
    const short = !document.body || (document.body.innerText || '').length < 2000;
    embeddedPdf = !!(short && et && et.embeddedPdfUrl && et.embeddedPdfUrl());
  } catch (_e) {
    embeddedPdf = false;
  }
  return { contentType, embeddedPdf };
}

async function pdfProbe(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: pagePdfFacts });
    return res?.result || null;
  } catch (_e) {
    return null;
  }
}

async function execReadPage(input, tabId) {
  const mode = input?.mode || 'both';
  await ensureContentScript(tabId);
  const out = { text: '', truncated: false, elements: [] };
  if (mode === 'text' || mode === 'both') {
    const page = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_EXTRACT, mode });
    out.text = page?.text || '';
    out.truncated = !!page?.truncated;
    const pdf = await tabPdf(tabId, page);
    if (pdf) {
      const capped = capReadText(pdf.text);
      out.text = capped.text;
      out.truncated = capped.truncated;
      out.pdf = { pages: pdf.pages, pagesRead: pdf.pagesRead };
      if (pdf.pagesRead < pdf.pages) out.truncated = true;
    }
  }
  if (mode === 'interactive' || mode === 'both') {
    const idx = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_INDEX });
    out.elements = idx?.elements || [];
    out.signals = idx?.signals || null;
  }
  return out;
}

async function execFindText(input, tabId) {
  const query = String(input?.query || '').trim();
  if (!query) return { ok: false, error: 'find_text needs a non-empty query.' };
  await ensureContentScript(tabId);
  const page = await pdfProbe(tabId);
  let pdf = null;
  try {
    pdf = await tabPdf(tabId, page);
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
  if (pdf) {
    try {
      return { ok: true, result: await findInPdf(pdf, query, input?.max_results) };
    } catch (err) {
      return { ok: false, error: describeError(err) };
    }
  }
  const res = await chrome.tabs.sendMessage(tabId, {
    type: MSG.CS_FIND_TEXT,
    query,
    maxResults: input?.max_results,
  });
  if (!res || res.error || !res.result) {
    return { ok: false, error: res?.error || 'find_text could not read the page.' };
  }
  return { ok: true, result: res.result };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve once the tab has finished loading (or after `timeoutMs`). The
 * short grace period lets a navigation that was just requested flip the tab
 * to "loading" before the first look. Returns the tab's final url/title. */
async function settleTab(tabId, timeoutMs = LIMITS.NAV_SETTLE_MS) {
  const started = Date.now();
  await delay(300);
  let tab = await chrome.tabs.get(tabId);
  while (tab.status !== 'complete' && Date.now() - started < timeoutMs) {
    await delay(200);
    tab = await chrome.tabs.get(tabId);
  }
  return { url: tab.url || null, title: tab.title || '', loaded: tab.status === 'complete' };
}

/** Runs in the page: is the wait_for condition met yet? */
function pageMeetsCondition(text, selector) {
  try {
    if (selector && !document.querySelector(selector)) return { matched: false };
    if (text) {
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!norm(document.body && document.body.innerText).includes(norm(text))) return { matched: false };
    }
    return { matched: true };
  } catch (err) {
    return { matched: false, error: `Invalid selector: ${err.message}` };
  }
}

async function probeCondition(tabId, cond) {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || null;
  if (cond.urlContains && !(url || '').includes(cond.urlContains)) return { matched: false, url };
  if (!cond.text && !cond.selector) return { matched: tab.status === 'complete', url };
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageMeetsCondition,
      args: [cond.text, cond.selector],
    });
    return { ...(res?.result || { matched: false }), url };
  } catch (_e) {
    return { matched: false, url }; // mid-navigation: no document to look at yet
  }
}

/**
 * wait_for — poll until the page shows `text`, has an element matching
 * `selector`, and/or its URL contains `url_contains` (all given conditions
 * must hold). With no condition it waits for the page to finish loading.
 * A timeout is a normal result ({matched:false}), not a tool failure.
 */
async function execWaitFor(input, tabId) {
  const requested = Number(input?.timeout_ms) || LIMITS.WAIT_DEFAULT_MS;
  const timeoutMs = Math.min(Math.max(requested, 250), LIMITS.WAIT_MAX_MS);
  const cond = {
    text: String(input?.text || '').trim(),
    selector: String(input?.selector || '').trim(),
    urlContains: String(input?.url_contains || '').trim(),
  };
  const started = Date.now();
  let probe = { matched: false, url: null };
  for (;;) {
    probe = await probeCondition(tabId, cond);
    if (probe.error) return { ok: false, error: probe.error };
    if (probe.matched) return { ok: true, result: { matched: true, waited_ms: Date.now() - started, url: probe.url } };
    if (Date.now() - started >= timeoutMs) break;
    await delay(250);
  }
  return { ok: true, result: { matched: false, timed_out: true, waited_ms: Date.now() - started, url: probe.url } };
}

/** captureVisibleTab can only photograph the tab the user is currently
 * looking at in that window. In real side-panel usage the target tab IS the
 * active tab, so this is a straight capture. If the target tab is NOT active
 * (the ?testTabId harness, or the user switched tabs mid-run), briefly
 * activate it, capture, and restore the previously active tab — photographing
 * whatever unrelated tab happens to be focused would be silently wrong. */
async function captureTargetTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.active) {
    return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  }
  const [prevActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  await chrome.tabs.update(tabId, { active: true });
  // Give the newly-activated tab a moment to paint before capturing.
  await new Promise((resolve) => setTimeout(resolve, 350));
  try {
    return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } finally {
    if (prevActive && prevActive.id !== undefined && prevActive.id !== tabId) {
      await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {});
    }
  }
}

async function execScreenshot(input, tabId) {
  const fullPage = !!input?.fullPage;
  await ensureContentScript(tabId);
  await chrome.tabs.sendMessage(tabId, { type: MSG.CS_HIDE_FOR_TOOL }).catch(() => {});
  try {
    let dataUrl;
    if (fullPage) {
      const origin = await currentOrigin(tabId);
      await ensureAttached(tabId, origin);
      const base64 = await cdp.captureFullPage(tabId);
      dataUrl = `data:image/png;base64,${base64}`;
    } else {
      dataUrl = await captureTargetTab(tabId);
    }
    return await downscaleDataUrl(dataUrl, LIMITS.MAX_IMAGE_PX);
  } finally {
    await chrome.tabs.sendMessage(tabId, { type: MSG.CS_SHOW_AFTER_TOOL }).catch(() => {});
  }
}

async function execScroll(input, tabId) {
  const direction = input?.direction || 'down';
  const ref = input?.ref;
  // With a live debugger session, a plain up/down page scroll goes through a
  // TRUSTED wheel event (Input.dispatchMouseEvent mouseWheel) so pages that
  // only honor real wheel input (virtualized / infinite lists) still scroll.
  // Scrolling a specific ref into view and top/bottom jumps stay on the exact
  // synthetic path (scrollIntoView / scrollTo need no trusted event).
  if (cdp.isAttached(tabId) && !ref && (direction === 'up' || direction === 'down')) {
    try {
      const vp = await cdp.viewportSize(tabId);
      const dy = Math.round(vp.h * 0.8) * (direction === 'up' ? -1 : 1);
      await cdp.scrollWheel(tabId, Math.round(vp.w / 2), Math.round(vp.h / 2), 0, dy);
      return { ok: true, scrolled: direction, viaCdp: true };
    } catch (_e) {
      // fall through to the synthetic path below
    }
  }
  await ensureContentScript(tabId);
  const res = await chrome.tabs.sendMessage(tabId, {
    type: MSG.CS_SYNTHETIC_ACTION,
    action: 'scroll',
    direction,
    ref,
  });
  return res || { ok: true };
}

async function execGoBack(tabId) {
  await chrome.tabs.goBack(tabId);
  const page = await settleTab(tabId);
  return { wentBack: true, ...page };
}

async function execNavigate(input, tabId) {
  // Compare the LIVE origin against the origin captured when the tool call was
  // queued (input.originAtQueue, when the caller passes it), so the
  // TOCTOU window actually spans the classify → confirm → dispatch gap. Reading
  // currentOrigin twice back-to-back here would be a no-op — there is no
  // intervening async work for a navigation to race with.
  const originBefore = input.originAtQueue || (await currentOrigin(tabId));
  const originNow = await currentOrigin(tabId);
  if (originBefore && originNow && originBefore !== originNow) {
    return { ok: false, error: 'tab navigated mid-action, aborted' };
  }
  try {
    await chrome.tabs.update(tabId, { url: input.url });
    const page = await settleTab(tabId);
    return { ok: true, result: { navigatedTo: input.url, ...page } };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}

async function execClick(input, tabId) {
  // Queue-time origin (input.originAtQueue, when the caller passes it) so the
  // re-check below spans the whole time-of-check to
  // time-of-use window, including ensureAttached's real attach round trip.
  const originBefore = input.originAtQueue || (await currentOrigin(tabId));
  let refInfo = await resolveRef(tabId, input.ref);
  if (!refInfo.found) {
    return { ok: false, error: `Element ${input.ref} was not found on the page (it may have scrolled away or changed).` };
  }
  if (refInfo.sensitive) {
    return { ok: false, error: 'Refusing to click a sensitive (password/payment) field. Call ask_user instead.' };
  }
  refInfo = await ensureRefInViewport(tabId, input.ref, refInfo);
  const { x, y, w, h } = refInfo.bbox;
  const cx = x + w / 2;
  const cy = y + h / 2;
  try {
    await ensureAttached(tabId, await currentOrigin(tabId));
    // Re-verify the origin immediately before dispatch — AFTER the debugger
    // attach (the one genuinely slow async step) — so a navigation during
    // attach can't land a trusted click on the new, unverified page.
    const originNow = await currentOrigin(tabId);
    if (originBefore && originNow && originBefore !== originNow) {
      return { ok: false, error: 'tab navigated mid-action, aborted' };
    }
    await keepInTab(tabId);
    await cdp.clickAt(tabId, cx, cy, input.button || 'left');
    return { ok: true, result: { clicked: input.ref } };
  } catch (err) {
    if (isDebuggerUnavailable(err)) {
      const originNow = await currentOrigin(tabId);
      if (originBefore && originNow && originBefore !== originNow) {
        return { ok: false, error: 'tab navigated mid-action, aborted' };
      }
      await keepInTab(tabId);
      const res = await chrome.tabs.sendMessage(tabId, {
        type: MSG.CS_SYNTHETIC_ACTION, action: 'click', ref: input.ref,
      });
      if (res?.ok) return { ok: true, result: { clicked: input.ref, fallback: true } };
      return { ok: false, error: res?.error || 'Synthetic click fallback failed.' };
    }
    return { ok: false, error: describeError(err) };
  }
}

async function execTypeText(input, tabId) {
  const originBefore = input.originAtQueue || (await currentOrigin(tabId));
  let refInfo = await resolveRef(tabId, input.ref);
  if (!refInfo.found) {
    return { ok: false, error: `Element ${input.ref} was not found on the page (it may have scrolled away or changed).` };
  }
  if (refInfo.sensitive) {
    return { ok: false, error: SENSITIVE_TYPE_REFUSAL };
  }
  refInfo = await ensureRefInViewport(tabId, input.ref, refInfo);
  const { x, y, w, h } = refInfo.bbox;
  const cx = x + w / 2;
  const cy = y + h / 2;
  try {
    await ensureAttached(tabId, await currentOrigin(tabId));
    // Re-verify origin after the attach round trip, immediately before dispatch.
    const originNow = await currentOrigin(tabId);
    if (originBefore && originNow && originBefore !== originNow) {
      return { ok: false, error: 'tab navigated mid-action, aborted' };
    }
    await cdp.clickAt(tabId, cx, cy);
    // The text replaces what the field held, as in the fallback path: select
    // its contents so the inserted text overwrites them (the click alone
    // leaves the caret wherever it landed).
    const text = input.text ?? '';
    await chrome.tabs
      .sendMessage(tabId, { type: MSG.CS_SYNTHETIC_ACTION, action: 'selectContents', ref: input.ref })
      .catch(() => {});
    if (text) await cdp.typeText(tabId, text);
    else await cdp.pressKeys(tabId, 'Backspace');
    if (input.submit) {
      await keepInTab(tabId);
      await cdp.pressKeys(tabId, 'Enter');
    }
    return { ok: true, result: { typed: input.ref, submitted: !!input.submit } };
  } catch (err) {
    if (isDebuggerUnavailable(err)) {
      const originNow = await currentOrigin(tabId);
      if (originBefore && originNow && originBefore !== originNow) {
        return { ok: false, error: 'tab navigated mid-action, aborted' };
      }
      const typeRes = await chrome.tabs.sendMessage(tabId, {
        type: MSG.CS_SYNTHETIC_ACTION, action: 'type', ref: input.ref, text: input.text ?? '',
      });
      if (!typeRes?.ok) {
        return { ok: false, error: typeRes?.error || 'Synthetic type fallback failed.' };
      }
      if (input.submit) {
        await keepInTab(tabId);
        await chrome.tabs.sendMessage(tabId, {
          type: MSG.CS_SYNTHETIC_ACTION, action: 'keys', ref: input.ref, keys: 'Enter',
        }).catch(() => {});
      }
      return { ok: true, result: { typed: input.ref, submitted: !!input.submit, fallback: true } };
    }
    return { ok: false, error: describeError(err) };
  }
}

/** select_option — pick an option in a native <select> by its label or
 * value. Always a synthetic value-set + input/change (the browser draws the
 * option list itself, so a trusted click cannot pick from it). */
async function execSelectOption(input, tabId) {
  const originBefore = input.originAtQueue || (await currentOrigin(tabId));
  const refInfo = await resolveRef(tabId, input.ref);
  if (!refInfo.found) {
    return { ok: false, error: `Element ${input.ref} was not found on the page (it may have scrolled away or changed).` };
  }
  if (refInfo.sensitive) {
    return { ok: false, error: 'Refusing to change a sensitive field. Call ask_user instead.' };
  }
  const originNow = await currentOrigin(tabId);
  if (originBefore && originNow && originBefore !== originNow) {
    return { ok: false, error: 'tab navigated mid-action, aborted' };
  }
  const res = await chrome.tabs.sendMessage(tabId, {
    type: MSG.CS_SYNTHETIC_ACTION,
    action: 'select',
    ref: input.ref,
    option: String(input.option ?? ''),
  });
  if (!res?.ok) return { ok: false, error: res?.error || 'Selecting the option failed.' };
  return { ok: true, result: res.result };
}

// Keys that only move focus, the caret or the page. press_key may send these
// while a sensitive field has focus; anything else there (a character, Enter,
// Backspace, a ctrl/alt/meta shortcut such as paste) is refused. Mirrors
// NAVIGATION_KEYS in src/content/content-script.js.
const NAVIGATION_KEYS = new Set([
  'tab', 'escape', 'esc', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
]);

const SENSITIVE_TYPE_REFUSAL = 'Refusing to type into a password or payment field. Call ask_user instead.';

/** Is `keys` (e.g. "Tab", "shift+Tab", "ctrl+v", "a") navigation only? */
export function isNavigationKeys(keys) {
  const parts = String(keys || '').split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return false;
  const main = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (mods.some((m) => m !== 'shift')) return false;
  return NAVIGATION_KEYS.has(main);
}

/** Does keyboard focus in the tab sit in a password / OTP / CAPTCHA /
 * payment field? null when the page could not be asked. */
async function focusIsSensitive(tabId) {
  try {
    await ensureContentScript(tabId);
    const info = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_FIELD_INFO, ref: null });
    if (!info || info.error) return null;
    return !!info.sensitive;
  } catch (_e) {
    return null;
  }
}

/** The sensitive-field rule for a key press, checked against the field that
 * has focus right now. Returns an error result, or null to go ahead. */
async function pressKeyRefusal(keys, tabId) {
  if (isNavigationKeys(keys)) return null;
  const sensitive = await focusIsSensitive(tabId);
  if (sensitive === null) {
    return { ok: false, error: 'Could not check which field has focus, so the key press was not sent. Click the field you mean first.' };
  }
  return sensitive ? { ok: false, error: SENSITIVE_TYPE_REFUSAL } : null;
}

async function execPressKey(input, tabId) {
  const originBefore = input.originAtQueue || (await currentOrigin(tabId));
  const early = await pressKeyRefusal(input.keys, tabId);
  if (early) return early;
  try {
    await ensureAttached(tabId, await currentOrigin(tabId));
    const originNow = await currentOrigin(tabId);
    if (originBefore && originNow && originBefore !== originNow) {
      return { ok: false, error: 'tab navigated mid-action, aborted' };
    }
    // Focus can move while the debugger attaches: look again right before
    // the trusted key event goes out.
    const late = await pressKeyRefusal(input.keys, tabId);
    if (late) return late;
    await keepInTab(tabId);
    await cdp.pressKeys(tabId, input.keys);
    return { ok: true, result: { pressed: input.keys } };
  } catch (err) {
    if (isDebuggerUnavailable(err)) {
      const late = await pressKeyRefusal(input.keys, tabId);
      if (late) return late;
      await keepInTab(tabId);
      const res = await chrome.tabs.sendMessage(tabId, {
        type: MSG.CS_SYNTHETIC_ACTION, action: 'keys', keys: input.keys,
      });
      if (res?.ok) return { ok: true, result: { pressed: input.keys, fallback: true } };
      if (res && /password\/payment field/.test(res.error || '')) return { ok: false, error: SENSITIVE_TYPE_REFUSAL };
      return { ok: false, error: res?.error || 'Synthetic key-press fallback failed.' };
    }
    return { ok: false, error: describeError(err) };
  }
}

function downloadState(id) {
  return chrome.downloads
    .search({ id })
    .then(([item]) => item || null)
    .catch(() => null);
}

async function discardDownload(id) {
  await chrome.downloads.cancel(id).catch(() => {});
  const item = await downloadState(id);
  if (item && item.state === 'complete' && item.exists !== false) {
    await chrome.downloads.removeFile(id).catch(() => {});
  }
  await chrome.downloads.erase({ id }).catch(() => {});
}

function downloadRefusal(item, allowedHosts) {
  const finalUrl = item.finalUrl || item.url || '';
  const host = httpHostOf(finalUrl);
  if (allowedHosts.length && finalUrl && !isAllowedHost(host, allowedHosts)) {
    const where = host || finalUrl.split(':')[0] || 'another site';
    return `The download was redirected to ${where}, which is not one of the sites this browsing session may use (${allowedHosts.join(', ')}), so Lexi cancelled it and removed it from Chrome.`;
  }
  if (host && isDenylisted(`https://${host}`)) {
    return `The download was redirected to ${host}, which is on Lexi’s denylist, so Lexi cancelled it and removed it from Chrome.`;
  }
  const name = pathBaseName(item.filename) || urlFileName(finalUrl);
  if (isExecutableName(name) || isExecutableName(urlFileName(finalUrl)) || isExecutableMime(item.mime)) {
    return `${executableRefusal(name)} Lexi cancelled it and removed it from Chrome.`;
  }
  return '';
}

function watchDownload(id, timeoutMs, allowedHosts) {
  return new Promise((resolve) => {
    let settled = false;
    let stopped = false;
    const settle = (item, refusal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ item, refusal });
    };
    const stop = () => {
      if (stopped) return false;
      stopped = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      return true;
    };
    const look = async () => {
      const item = await downloadState(id);
      if (stopped) return;
      const refusal = item ? downloadRefusal(item, allowedHosts) : '';
      if (refusal) {
        if (!stop()) return;
        await discardDownload(id);
        settle(item, refusal);
      } else if (!item || item.state !== 'in_progress') {
        if (stop()) settle(item, '');
      }
    };
    const onChanged = (delta) => {
      if (delta.id === id) look();
    };
    const timer = setTimeout(async () => settle(await downloadState(id), ''), timeoutMs);
    chrome.downloads.onChanged.addListener(onChanged);
    look();
  });
}

async function execDownload(input, tabId, allowedHosts = []) {
  const tab = await chrome.tabs.get(tabId);
  let url;
  try {
    url = new URL(String(input?.url || tab.url || tab.pendingUrl || ''));
  } catch (_e) {
    return { ok: false, error: 'download needs an absolute http(s) URL.' };
  }
  if (!/^https?:$/.test(url.protocol)) {
    return { ok: false, error: `Only http(s) files can be downloaded, not ${url.protocol} ones.` };
  }
  if (allowedHosts.length && !isAllowedHost(httpHostOf(url.href), allowedHosts)) {
    return { ok: false, error: `${url.hostname} is not one of the sites this browsing session may use.` };
  }
  if (isExecutableName(urlFileName(url.href))) return { ok: false, error: executableRefusal(urlFileName(url.href)) };
  if (!chrome.downloads) return { ok: false, error: 'This browser has not given Lexi the downloads permission.' };
  let id;
  try {
    id = await chrome.downloads.download({ url: url.href });
  } catch (err) {
    return { ok: false, error: `Chrome refused the download: ${describeError(err)}` };
  }
  const { item, refusal } = await watchDownload(id, LIMITS.DOWNLOAD_WAIT_MS, allowedHosts);
  if (refusal) return { ok: false, error: refusal };
  if (!item) return { ok: false, error: 'The download disappeared from Chrome (cancelled or removed).' };
  if (item.state === 'interrupted') {
    return { ok: false, error: `The download failed in Chrome (${item.error || 'interrupted'}).` };
  }
  return {
    ok: true,
    result: {
      filename: pathBaseName(item.filename),
      bytes: item.bytesReceived,
      state: item.state,
      url: item.finalUrl || item.url || url.href,
    },
  };
}

/**
 * Execute a single tool call. Returns {ok, result?, error?}.
 *
 * toolName is one of read_page, screenshot, click, type_text, select_option,
 * press_key, scroll, navigate, go_back, find_text, wait_for, download.
 * Own-key chat's ask_user and finish never reach here: the panel handles
 * them itself.
 */
export async function execute(toolName, input, tabId, { allowedHosts = [] } = {}) {
  try {
    switch (toolName) {
      case 'read_page':
        return { ok: true, result: await execReadPage(input, tabId) };
      case 'screenshot':
        return { ok: true, result: await execScreenshot(input, tabId) };
      case 'scroll':
        return { ok: true, result: await execScroll(input, tabId) };
      case 'go_back':
        return { ok: true, result: await execGoBack(tabId) };
      case 'navigate':
        return await execNavigate(input, tabId);
      case 'click':
        return await execClick(input, tabId);
      case 'type_text':
        return await execTypeText(input, tabId);
      case 'press_key':
        return await execPressKey(input, tabId);
      case 'select_option':
        return await execSelectOption(input, tabId);
      case 'find_text':
        return await execFindText(input, tabId);
      case 'wait_for':
        return await execWaitFor(input, tabId);
      case 'download':
        return await execDownload(input, tabId, Array.isArray(allowedHosts) ? allowedHosts : []);
      default:
        return { ok: false, error: `Unknown tool: ${toolName}` };
    }
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}
