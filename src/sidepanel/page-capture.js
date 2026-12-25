// src/sidepanel/page-capture.js
//
// What Lexi chat is told about the open tab. One capture per send (and on
// demand, e.g. for a context chip): reads the tab through the content script
// (extract-text.js extractFull), reads PDFs with the vendored pdf.js, and
// returns a structured state instead of null, so the panel can always say why
// a page was not shared.
//
// ES module, side panel context only.
//
// ---------------------------------------------------------------------------
// The capture state (PageCapture), for the panel UI / a context chip:
//
//   {
//     ok: boolean,              // page text was read and will be sent
//     reason: null | 'no_access' | 'file_access' | 'restricted' | 'pdf'
//           | 'little_text' | 'error',
//                               // no_access:   no host access on this tab
//                               //              (store build: no toolbar
//                               //              click / site grant yet)
//                               // file_access: file:// tab, "Allow access to
//                               //              file URLs" is off
//                               // restricted:  chrome://, Web Store, other
//                               //              pages Chrome never lets
//                               //              extensions read
//                               // pdf:         a PDF that could not be read
//                               // little_text: read, but under 2,000 chars
//                               //              (scan, image, lazy page);
//                               //              ok stays true
//                               // error:       anything else (see `error`)
//     kind: 'html' | 'pdf' | null,
//     tabId, url, title, origin, host,   // url/title may be '' without access
//     text: string,             // what is sent (window of the page), '' if !ok
//     chars: number,            // text.length
//     totalChars: number,       // the whole page's readable text
//     truncated: boolean,       // only part of the page is sent
//     percentRead: number,      // 0-100, chars / totalChars
//     focus: 'all' | 'selection' | 'reference' | 'scroll' | 'head' | null,
//                               // reference: the provision the question
//                               // names ("section 26D"), see findReference
//                               // which part a truncated page kept
//     ranges: [[start, end]],   // kept char ranges of the page text
//     selection: null | { text, words, chars, sentWords, trimmed },
//                               // words: the whole selection; sentWords:
//                               // what goes to Lexi (MAX_SELECTION_IN_MESSAGE)
//     pdf: null | { pages, pagesRead, pagesShared: number[] },
//     site: null | 'sso' | 'indiacode',  // site adapter that read the page
//     access: null | { canRequest, scope: 'site' | 'all_sites', origins,
//                      label },  // what requestSiteAccess() would ask for
//     excluded: boolean,        // "Don't send this page" is on: nothing read
//     favIconUrl: string,
//     error: string | null,
//     capturedAt: number,
//   }
//
// API:
//   capturePage(tab, { extract })      -> Promise<PageCapture>
//   getLastCapture()                   -> PageCapture | null
//   onCaptureChange(fn)                -> unsubscribe()
//   requestSiteAccess(capture)         -> Promise<boolean>   (call it straight
//                                         from a click handler: Chrome needs
//                                         the user gesture; no await before)
//   pageContextFor(capture)            -> /llm/chat metadata.page_context
//   withSelection(message, capture)    -> the user message with the selection
//   captureNote(capture)               -> { text, kind, canRequestAccess } | null
//   windowText(text, opts)             -> pure text-window helper (tests)
//   chipContext(capture, { shot })     -> the design spec's A6 render ctx:
//                                         { state, title, host, favIconUrl,
//                                           selectionWords, readPct, pages,
//                                           canRequestAccess, accessScope,
//                                           textChars }
//   setPageExcluded(tab, bool)         -> "Don't send this page": holds for
//   isPageExcluded(tab)                   this tab + URL (hash ignored) until
//   clearExclusionOnNavigation(tabId)     it navigates or the panel follows
//                                         another tab; nothing of it is sent
//   updateSelection(tabId, text)       -> live selection from the content
//                                         script (republished, cause
//                                         'selection')
//
// onCaptureChange listeners get (capture, cause), cause one of 'probe' |
// 'send' | 'selection' | 'exclude'. A capture made for a send is the record
// of what that message carried (design spec A3).
// ---------------------------------------------------------------------------

import { sanitize } from '../prompts/system-prompts.js';
import { extractPdfText } from './pdf-text.js';

/** Characters of page text sent per turn. The backend cuts page_context to
 * 12k tokens (o200k) itself, keeping only the head, so staying under that
 * keeps our choice of what to send intact. ~3.7 chars/token for English
 * legal text, leaving room for the note line. */
export const PAGE_TEXT_BUDGET = 44000;
/** Below this many characters a page is reported as 'little_text'. */
export const LITTLE_TEXT_CHARS = 2000;
/** Selection characters put into the message itself. */
export const MAX_SELECTION_IN_MESSAGE = 8000;

const RESTRICTED_SCHEMES = /^(chrome|chrome-extension|chrome-untrusted|devtools|edge|brave|opera|vivaldi|about|view-source|data|blob|javascript|chrome-search):/i;
const WEB_STORE_RE = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)(\/|$)/i;

let lastCapture = null;
const listeners = new Set();

export function getLastCapture() {
  return lastCapture;
}

export function onCaptureChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function publish(capture, cause = 'probe') {
  lastCapture = capture;
  for (const fn of listeners) {
    try {
      fn(capture, cause);
    } catch {
      /* a broken listener never breaks a send */
    }
  }
  return capture;
}

/** A selection as the panel reports it: its real word count (the content
 * script counts before capping) and the part that goes into the message. */
export function makeSelection(text, totalWords) {
  const t = String(text || '').trim();
  if (!t) return null;
  const sent = t.slice(0, MAX_SELECTION_IN_MESSAGE);
  const words = Math.max(Number(totalWords) || 0, wordCount(t));
  const sentWords = wordCount(sent);
  return { text: t, words, chars: t.length, sentWords, trimmed: sentWords < words };
}

export function wordCount(text) {
  const t = String(text || '').trim();
  return t ? t.split(/\s+/).length : 0;
}

function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

function fmt(n) {
  return Number(n || 0).toLocaleString('en-US');
}

/** Whether this build may ask Chrome for host access at runtime (the lite
 * build declares no optional host permissions). */
function optionalHostAccessDeclared() {
  try {
    const m = chrome.runtime.getManifest();
    return (m.optional_host_permissions || []).length > 0;
  } catch {
    return false;
  }
}

function accessFor(url) {
  const canRequest = optionalHostAccessDeclared();
  const origin = originOf(url);
  if (origin) {
    return { canRequest, scope: 'site', origins: [`${origin}/*`], label: hostOf(url) };
  }
  // Without host access (and without the optional "tabs" permission) Chrome
  // hides the tab's URL, so only "all sites" can be asked for.
  return { canRequest, scope: 'all_sites', origins: ['<all_urls>'], label: 'all sites' };
}

function baseState(tab) {
  const url = (tab && tab.url) || '';
  return {
    ok: false,
    reason: null,
    kind: null,
    tabId: tab ? tab.id : null,
    url,
    title: (tab && tab.title) || '',
    origin: originOf(url),
    host: hostOf(url),
    text: '',
    chars: 0,
    totalChars: 0,
    truncated: false,
    percentRead: 0,
    focus: null,
    ranges: [],
    selection: null,
    pdf: null,
    site: null,
    access: null,
    excluded: false,
    favIconUrl: (tab && tab.favIconUrl) || '',
    error: null,
    capturedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// "Don't send this page"
// ---------------------------------------------------------------------------

let exclusion = null; // {tabId, url}

function pageKey(url) {
  return String(url || '').split('#')[0];
}

/** Turns "Don't send this page" on or off for the tab's current page. */
export function setPageExcluded(tab, excluded) {
  if (!tab) return;
  exclusion = excluded ? { tabId: tab.id, url: pageKey(tab.url) } : null;
  const c = lastCapture && lastCapture.tabId === tab.id ? { ...lastCapture } : baseState(tab);
  c.excluded = !!excluded;
  publish(c, 'exclude');
}

/** Whether the tab's current page is held back. A different tab or URL ends
 * the hold. */
export function isPageExcluded(tab) {
  if (!exclusion || !tab) return false;
  if (tab.id !== exclusion.tabId) {
    exclusion = null;
    return false;
  }
  // Without host access Chrome hides the URL; then only a navigation event
  // (clearExclusionOnNavigation) ends the hold.
  if (tab.url && exclusion.url && pageKey(tab.url) !== exclusion.url) {
    exclusion = null;
    return false;
  }
  return true;
}

/** Call on a navigation of the tab (tabs.onUpdated status 'loading' or a URL
 * change) or when the panel follows another tab. */
export function clearExclusionOnNavigation(tabId) {
  if (exclusion && (tabId === undefined || tabId === exclusion.tabId)) exclusion = null;
}

/** The tab's selection changed (content-script event): update the state the
 * context line reads without a full capture. */
export function updateSelection(tabId, text, totalWords) {
  if (!lastCapture || lastCapture.tabId !== tabId || lastCapture.excluded) return;
  const c = { ...lastCapture, selection: makeSelection(text, totalWords) };
  publish(c, 'selection');
}

// A tab that is mid-navigation answers with a torn-down frame or an empty
// document; wait for it to finish loading (up to ~4 s) and read it once more.
const TRANSIENT_RE = /Frame with ID|was removed|Could not establish connection|Receiving end does not exist|No tab with id|document.*unloaded|Timed out/i;

async function tabStatus(tabId) {
  try {
    return (await chrome.tabs.get(tabId)).status;
  } catch {
    return null;
  }
}

async function waitForTabLoaded(tabId, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await tabStatus(tabId)) !== 'loading') return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function extractWithRetry(tab, run) {
  try {
    const raw = await run();
    const empty = raw && !raw.text && !raw.pdf && !raw.pdfError && raw.contentType !== 'application/pdf';
    if (empty && (await tabStatus(tab.id)) === 'loading') {
      await waitForTabLoaded(tab.id);
      return await run();
    }
    return raw;
  } catch (err) {
    const msg = (err && err.message) || String(err);
    const loading = (await tabStatus(tab.id)) === 'loading';
    if (!TRANSIENT_RE.test(msg) && !loading) throw err;
    await waitForTabLoaded(tab.id);
    return run();
  }
}

// Parsed PDFs by URL, so a probe or a follow-up message doesn't download and
// parse the same file again.
const pdfCache = new Map();
const PDF_CACHE_MAX = 4;

function cachePdf(url, parsed) {
  if (!url) return;
  pdfCache.delete(url);
  pdfCache.set(url, parsed);
  while (pdfCache.size > PDF_CACHE_MAX) pdfCache.delete(pdfCache.keys().next().value);
}

function classifyError(message, url) {
  const m = String(message || '');
  if (/^file:/i.test(url) || /Cannot access contents of url "file:/i.test(m)) return 'file_access';
  if (/cannot be scripted|extensions gallery|Cannot access a chrome|chrome:\/\/|chrome-extension:\/\/|edge:\/\/|about:/i.test(m)) {
    return 'restricted';
  }
  if (/cannot access contents|must request permission|Missing host permission|Cannot access/i.test(m)) return 'no_access';
  return 'error';
}

async function fileAccessAllowed() {
  try {
    return await chrome.extension.isAllowedFileSchemeAccess();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Text window: what part of a long page is sent
// ---------------------------------------------------------------------------

function snapStart(text, at) {
  if (at <= 0) return 0;
  const nl = text.lastIndexOf('\n', at);
  return nl !== -1 && at - nl < 400 ? nl + 1 : at;
}

function snapEnd(text, at) {
  if (at >= text.length) return text.length;
  const nl = text.indexOf('\n', at);
  return nl !== -1 && nl - at < 400 ? nl : at;
}

function mergeRanges(ranges) {
  const sorted = ranges.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/**
 * Picks up to `budget` characters of `text`. With a focus offset (selection
 * or scroll position) it keeps a short head, a window around the focus and a
 * short tail; without one, the head and the tail. Gaps are marked in the text
 * so Lexi knows something was left out and roughly how much.
 * @param {string} text
 * @param {{budget?: number, focusOffset?: number, focusLength?: number,
 *   focusKind?: 'selection'|'scroll'}} [opts]
 */
export function windowText(text, opts = {}) {
  const src = String(text || '');
  const n = src.length;
  const budget = Math.max(1000, opts.budget || PAGE_TEXT_BUDGET);
  if (n <= budget) {
    return { text: src, truncated: false, keptChars: n, totalChars: n, percentRead: 100, ranges: n ? [[0, n]] : [], focus: 'all' };
  }
  const focusOffset = Number.isFinite(opts.focusOffset) ? opts.focusOffset : -1;
  let ranges;
  let focus;
  if (focusOffset >= 0 && focusOffset < n) {
    const focusLength = Math.max(0, Math.min(opts.focusLength || 0, Math.floor(budget * 0.6)));
    const headLen = Math.min(Math.floor(budget * 0.12), 5000);
    const tailLen = Math.min(Math.floor(budget * 0.04), 1500);
    const winLen = budget - headLen - tailLen;
    // A bit more after the focus than before: clauses read forwards.
    const before = Math.floor((winLen - focusLength) * 0.35);
    let ws = Math.max(0, focusOffset - before);
    let we = ws + winLen;
    if (we > n) {
      we = n;
      ws = Math.max(0, n - winLen);
    }
    ranges = [
      [0, headLen],
      [ws, we],
      [n - tailLen, n],
    ];
    focus = opts.focusKind || 'selection';
  } else {
    const headLen = Math.floor(budget * 0.78);
    const tailLen = budget - headLen;
    ranges = [
      [0, headLen],
      [n - tailLen, n],
    ];
    focus = 'head';
  }
  ranges = mergeRanges(
    ranges.map(([s, e], i) => [i === 0 ? 0 : snapStart(src, s), i === ranges.length - 1 && e >= n ? n : snapEnd(src, e)]),
  );
  let out = '';
  let kept = 0;
  let cursor = 0;
  for (const [s, e] of ranges) {
    if (s > cursor) {
      const gap = s - cursor;
      out += `${out ? '\n\n' : ''}[… ${fmt(gap)} characters of the page not shared here (${Math.max(1, Math.round((gap / n) * 100))}%) …]\n\n`;
    }
    out += src.slice(s, e);
    kept += e - s;
    cursor = e;
  }
  if (cursor < n) {
    const gap = n - cursor;
    out += `\n\n[… ${fmt(gap)} characters of the page not shared here (${Math.max(1, Math.round((gap / n) * 100))}%) …]`;
  }
  return {
    text: out,
    truncated: true,
    keptChars: kept,
    totalChars: n,
    percentRead: Math.max(1, Math.min(99, Math.round((kept / n) * 100))),
    ranges,
    focus,
  };
}

// ---------------------------------------------------------------------------
// Provision the question names ("section 26D", "clause 40A", "art. 21")
// ---------------------------------------------------------------------------

const REF_RE = /\b(?:sections?|secs?\.?|ss?\.|clauses?|cl\.|articles?|arts?\.|rules?|regulations?|regs?\.|paragraphs?|paras?\.?)\s*(\d{1,4}[A-Z]{0,3}(?:\(\d+[a-z]?\))?)/i;

function escapeRe(x) {
  return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Where the provision a question names starts in the page text, or -1. Of
 * all its headings, picks the one followed by the most text before the next
 * numbered heading: the body, not its line in a table of contents.
 */
export function findReference(text, query) {
  const m = REF_RE.exec(String(query || ''));
  if (!m) return -1;
  const num = m[1].replace(/\(.*$/, '');
  const head = new RegExp(
    `(?:^|\\n)[ \\t]*(?:(?:Section|Sec\\.?|Clause|Article|Art\\.|Rule|Regulation|Paragraph|Para\\.?)[ \\t]+)?${escapeRe(num)}(?![0-9A-Za-z])(?:[.:—–-]|[ \\t]+(?=[A-Z(]))`,
    'gi',
  );
  const nextHead = /\n[ \t]*(?:(?:Section|Clause|Article|Rule|Regulation|Paragraph)[ \t]+)?\d{1,4}[A-Z]{0,3}[.:](?:[ \t—–-]|\()/gi;
  const hits = [];
  let hit;
  let guard = 0;
  while ((hit = head.exec(text)) && guard++ < 400) {
    const at = hit.index + (text[hit.index] === '\n' ? 1 : 0);
    nextHead.lastIndex = at + hit[0].length;
    const next = nextHead.exec(text);
    const run = (next ? next.index : text.length) - at;
    // The heading's title words ("Interpretation-clause"): a provision's
    // heading appears in the table of contents and again over its body, while
    // footnotes ("2. Subs. by Act 3 of 1951") don't repeat.
    const after = text.slice(at + hit[0].length, at + hit[0].length + 60).split('\n')[0];
    const key = after.toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').slice(0, 2).join(' ');
    hits.push({ at, run, key });
  }
  if (!hits.length) return -1;
  const counts = new Map();
  for (const h of hits) if (h.key.length >= 6) counts.set(h.key, (counts.get(h.key) || 0) + 1);
  // The table of contents comes first: its title, when it repeats, is the one.
  const first = hits[0];
  const tocTitle = (counts.get(first.key) || 0) >= 2 ? first.key : null;
  const pool = tocTitle ? hits.filter((h) => h.key === tocTitle) : hits;
  return pool.reduce((a, b) => (b.run > a.run ? b : a)).at;
}

/** A smaller budget for text that tokenizes densely (Devanagari, Tamil, CJK). */
function budgetFor(text) {
  const sample = String(text || '').slice(0, 20000);
  if (!sample) return PAGE_TEXT_BUDGET;
  let nonAscii = 0;
  for (let i = 0; i < sample.length; i++) if (sample.charCodeAt(i) > 0x24f) nonAscii++;
  const ratio = nonAscii / sample.length;
  return Math.floor(PAGE_TEXT_BUDGET * (1 - 0.6 * ratio));
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/**
 * Captures the tab for a chat turn.
 * @param {chrome.tabs.Tab|{id:number,url?:string,title?:string}} tab
 * @param {{extract: (tabId:number) => Promise<object>}} deps - `extract`
 *   asks the service worker for EXTRACT_PAGE {full:true} and rejects with
 *   Chrome's error when the tab can't be scripted.
 * @returns {Promise<PageCapture>}
 */
export async function capturePage(tab, { extract, cause = 'probe', query = '' } = {}) {
  let r = await captureInner(tab, extract, query);
  // "Don't send this page" pressed while this read was running: the hold
  // wins, so nothing of the page is published or sent.
  if (!r.excluded && isPageExcluded(tab)) r = { ...baseState(tab), excluded: true };
  return publish(r, cause);
}

async function captureInner(tab, extract, query) {
  const state = baseState(tab);
  const publish = (x) => x; // the outer capturePage publishes once
  if (!tab || tab.id === undefined || tab.id === null) {
    state.reason = 'error';
    state.error = 'No tab';
    return publish(state);
  }
  if (isPageExcluded(tab)) {
    // Nothing is read: not the text, the selection, or anything else.
    state.excluded = true;
    return publish(state);
  }
  if (state.url && (RESTRICTED_SCHEMES.test(state.url) || WEB_STORE_RE.test(state.url))) {
    state.reason = 'restricted';
    return publish(state);
  }
  if (/^file:/i.test(state.url) && !(await fileAccessAllowed())) {
    state.reason = 'file_access';
    state.kind = /\.pdf(?:[?#]|$)/i.test(state.url) ? 'pdf' : null;
    return publish(state);
  }

  let raw;
  const cachedPdf = state.url ? pdfCache.get(pageKey(state.url)) : null;
  try {
    raw = await extractWithRetry(tab, () => extract(tab.id, { noPdfBytes: !!cachedPdf }));
  } catch (err) {
    state.error = (err && err.message) || String(err);
    state.reason = classifyError(state.error, state.url);
    if (state.reason === 'no_access') state.access = accessFor(state.url);
    return publish(state);
  }
  raw = raw || {};
  state.url = raw.url || state.url;
  state.title = raw.title || state.title;
  state.origin = originOf(state.url);
  state.host = hostOf(state.url);

  if (raw.error && !raw.text && !raw.pdf && !raw.pdfError) {
    state.reason = 'error';
    state.error = raw.error;
    return publish(state);
  }

  if (raw.selection) {
    state.selection = makeSelection(raw.selection, raw.selectionWords);
  }

  if (String(raw.contentType || '').toLowerCase() === 'application/pdf' || raw.pdf || raw.pdfError) {
    return publish(await capturePdf(state, raw, cachedPdf));
  }

  state.kind = 'html';
  state.site = raw.site || null;
  const full = sanitize(raw.text || '');
  const selOffset = Number.isFinite(raw.selectionOffset) ? raw.selectionOffset : -1;
  const anchor = Number.isFinite(raw.anchorOffset) ? raw.anchorOffset : -1;
  let focusOffset = -1;
  let focusLength = 0;
  let focusKind;
  if (selOffset >= 0) {
    focusOffset = selOffset;
    focusLength = state.selection ? state.selection.chars : 0;
    focusKind = 'selection';
  } else if (full.length > PAGE_TEXT_BUDGET && findReference(full, query) >= 0) {
    focusOffset = findReference(full, query);
    focusKind = 'reference';
  } else if (anchor >= 0) {
    focusOffset = anchor;
    focusKind = 'scroll';
  } else if (raw.scrollRatio > 0.15) {
    focusOffset = Math.floor(raw.scrollRatio * full.length);
    focusKind = 'scroll';
  }
  const win = windowText(full, { budget: budgetFor(full), focusOffset, focusLength, focusKind });
  applyWindow(state, win, Math.max(raw.totalChars || 0, full.length));
  state.ok = state.chars > 0;
  if (!state.ok) state.reason = 'little_text';
  else if (state.totalChars < LITTLE_TEXT_CHARS) state.reason = 'little_text';
  return publish(state);
}

function applyWindow(state, win, totalChars) {
  state.text = win.text;
  state.chars = win.text.length;
  state.totalChars = totalChars;
  state.truncated = win.truncated || totalChars > win.totalChars;
  state.percentRead = state.truncated ? Math.max(1, Math.min(99, Math.round((win.keptChars / totalChars) * 100))) : 100;
  state.focus = win.focus;
  state.ranges = win.ranges;
}

async function capturePdf(state, raw, cached) {
  state.kind = 'pdf';
  if (raw.pdfUrl) state.pdfUrl = raw.pdfUrl;
  if (!raw.pdf && !cached) {
    const why = String(raw.pdfError || 'could not load the file');
    if (/^file:/i.test(state.url)) {
      state.reason = 'file_access';
    } else {
      state.reason = 'pdf';
    }
    state.error = why === 'too_large' ? `The PDF is too large to read here (${Math.round((raw.pdfSize || 0) / 1048576)} MB).` : why;
    return state;
  }
  let parsed = raw.pdf ? null : cached;
  try {
    if (!parsed) {
      parsed = await extractPdfText(raw.pdf.base64);
      cachePdf(pageKey(state.url), parsed);
    }
  } catch (err) {
    state.reason = 'pdf';
    state.error = (err && err.message) || String(err);
    return state;
  }
  const full = sanitize(parsed.text);
  const textChars = parsed.pageTexts.reduce((sum, t) => sum + t.length, 0);
  const win = windowText(full, { budget: budgetFor(full) });
  applyWindow(state, win, full.length);
  if (parsed.pagesRead < parsed.pages) state.truncated = true;
  // Page offsets shift slightly under sanitize (NFKC); map ranges by marker.
  const pagesShared = [];
  for (let p = 1; p <= parsed.pagesRead; p++) {
    if (win.text.includes(`[Page ${p}]\n`)) pagesShared.push(p);
  }
  state.pdf = { pages: parsed.pages, pagesRead: parsed.pagesRead, pagesShared };
  state.ok = textChars > 0;
  if (textChars < LITTLE_TEXT_CHARS) state.reason = 'little_text';
  if (!state.ok) {
    state.text = '';
    state.chars = 0;
  }
  return state;
}

/**
 * Asks Chrome for read access to the capture's site (or all sites, when the
 * URL is hidden). Must be called synchronously from a user gesture (a click
 * in the panel): no await before it.
 * @returns {Promise<boolean>} granted
 */
export function requestSiteAccess(capture) {
  const access = (capture && capture.access) || accessFor(capture && capture.url);
  if (!access.canRequest) return Promise.resolve(false);
  return chrome.permissions.request({ origins: access.origins }).catch(() => false);
}

// ---------------------------------------------------------------------------
// What is sent
// ---------------------------------------------------------------------------

function pagesLabel(list) {
  if (!list.length) return 'none';
  const parts = [];
  let start = list[0];
  let prev = list[0];
  for (let i = 1; i <= list.length; i++) {
    const p = list[i];
    if (p === prev + 1) {
      prev = p;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = p;
    prev = p;
  }
  return parts.join(', ');
}

/** The bracketed line put at the top of page_context.text, telling Lexi how
 * the page was read (the backend shows only url, title and text). */
function modelNote(c) {
  const where = c.kind === 'pdf' ? 'this PDF' : 'this page';
  const noUpload = 'The Lexi side panel has no file upload; for a scan or image the user can use the panel’s “Screenshot & ask” action.';
  if (!c.ok) {
    const why = {
      no_access: 'the extension does not have access to this site yet (the user can allow it from the panel or click the Lexi toolbar icon on the tab)',
      file_access: 'it is a local file and “Allow access to file URLs” is off for Lexi in chrome://extensions',
      restricted: 'Chrome does not let extensions read this kind of page',
      pdf: `the PDF could not be read${c.error ? ` (${c.error})` : ''}`,
      little_text: 'no text could be extracted (it may be a scan or an image)',
      error: `reading it failed${c.error ? ` (${c.error})` : ''}`,
    }[c.reason] || 'it could not be read';
    return `[Lexi for Chrome: the text of the user’s open tab was NOT shared, because ${why}. Nothing here is page text. Do not guess its contents; tell the user briefly why. ${noUpload}]`;
  }
  const bits = [];
  if (c.kind === 'pdf' && c.pdf) {
    bits.push(`PDF, ${c.pdf.pages} page${c.pdf.pages === 1 ? '' : 's'}; text extracted with page markers like [Page 2], cite pages by them`);
    if (c.truncated) bits.push(`only pages ${pagesLabel(c.pdf.pagesShared)} are included here (about ${c.percentRead}% of the text)`);
  } else if (c.truncated) {
    const around = { selection: ', around the user’s selection', reference: ', around the provision the user’s question names', scroll: ', around where the user is scrolled to' }[c.focus] || '';
    bits.push(`long page (${fmt(c.totalChars)} characters); only about ${c.percentRead}% is included here${around}, gaps are marked; if the answer may be in a part not shared, say so and ask the user to select that part`);
  }
  if (c.site === 'sso') bits.push('full text of the legislation read from Singapore Statutes Online');
  if (c.site === 'indiacode') bits.push('section text read from India Code');
  if (c.reason === 'little_text') {
    bits.push(`only ${fmt(c.totalChars)} characters of text could be read from ${where}; it may be mostly a scan, images or content that loads later. ${noUpload}`);
  }
  return bits.length ? `[Lexi for Chrome: ${bits.join('. ')}.]\n\n` : '';
}

/**
 * The /llm/chat `metadata.page_context` for a capture. The backend reads url,
 * title, text and tab_id (others are ignored today, sent for when it reads
 * them); a tab that was not read still goes, flagged, with a note as its text.
 */
export function pageContextFor(c) {
  if (!c || c.tabId === null || c.tabId === undefined || c.excluded) return null;
  const ctx = {
    url: c.url || '',
    title: c.title || '',
    text: c.ok ? `${modelNote(c)}${c.text}` : modelNote(c),
    readable: !!c.ok,
    reason: c.reason,
    kind: c.kind,
    truncated: !!c.truncated,
    total_chars: c.totalChars,
    chars_shared: c.chars,
    percent_read: c.percentRead,
  };
  if (c.ok) ctx.tab_id = c.tabId;
  if (c.selection) ctx.selection = c.selection.text.slice(0, MAX_SELECTION_IN_MESSAGE);
  if (c.pdf) ctx.pdf_pages = c.pdf.pages;
  if (c.site) ctx.site = c.site;
  return ctx;
}

/** The user's message with their page selection in front, unless the message
 * already carries it (the selection-aware quick actions quote it). */
export function withSelection(message, c) {
  const sel = c && !c.excluded && c.selection && c.selection.text;
  if (!sel) return message;
  const probe = sel.slice(0, 80);
  if (String(message || '').includes(probe)) return message;
  const quoted = sel.length > MAX_SELECTION_IN_MESSAGE ? `${sel.slice(0, MAX_SELECTION_IN_MESSAGE)} …` : sel;
  const n = c.selection.words;
  const count = c.selection.trimmed
    ? `${fmt(n)} words; only the first ${fmt(c.selection.sentWords)} are included here`
    : `${n} word${n === 1 ? '' : 's'}`;
  return `The user has selected this text on the page (${count}):\n"""\n${quoted}\n"""\n\n${message}`;
}

/** A short plain-text note for the panel, or null when there is nothing to
 * say. `kind` is the reason (or 'truncated'); callers may show it once. */
export function captureNote(c) {
  if (!c || c.excluded) return null;
  const host = c.host || 'this site';
  if (!c.ok) {
    const canRequestAccess = !!(c.access && c.access.canRequest && c.access.scope === 'site');
    const text = {
      no_access: canRequestAccess
        ? `Lexi can’t read this tab yet, so your question went without the page. Allow Lexi on ${host}, or click the Lexi icon in the toolbar while on the tab.`
        : 'Lexi can’t read this tab yet, so your question went without the page. Click the Lexi icon in the toolbar while on the tab, then ask again.',
      file_access: 'Lexi can’t read local files until “Allow access to file URLs” is on for Lexi in chrome://extensions. Your question went without the file.',
      restricted: 'Chrome doesn’t let extensions read this page, so your question went without it.',
      pdf: `Lexi couldn’t read this PDF${c.error ? ` (${c.error})` : ''}. Try Screenshot & ask for the page you can see.`,
      little_text: 'Lexi found no text on this page (it may be a scan or an image). Try Screenshot & ask.',
      error: `Lexi couldn’t read this page${c.error ? ` (${c.error})` : ''}, so your question went without it.`,
    }[c.reason];
    return text ? { text, kind: c.reason, canRequestAccess } : null;
  }
  if (c.reason === 'little_text') {
    return {
      text: `Lexi could read only ${fmt(c.totalChars)} characters on this ${c.kind === 'pdf' ? 'PDF' : 'page'}. If what you mean is a scan, an image or still loading, try Screenshot & ask.`,
      kind: 'little_text',
      canRequestAccess: false,
    };
  }
  if (c.truncated) {
    const around = { selection: ' around your selection', reference: ' around the part your question names', scroll: ' around where you are scrolled' }[c.focus] || '';
    const what = c.kind === 'pdf' && c.pdf ? `pages ${pagesLabel(c.pdf.pagesShared)} of ${c.pdf.pages}` : `about ${c.percentRead}%`;
    return {
      text: `Long ${c.kind === 'pdf' ? 'PDF' : 'page'}: Lexi read ${what}${around}. Select the part you mean to focus it.`,
      kind: 'truncated',
      canRequestAccess: false,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Context line render contract (design spec A6)
// ---------------------------------------------------------------------------

/** Text under which a page shows Screenshot & ask inline (spec A2 `thin`). */
export const THIN_ACTION_CHARS = 200;

/**
 * Maps a capture to the context line's ctx. Precedence (spec A2): off > shot
 * > unavailable > blocked > selection > pdf / pdf-unreadable > thin >
 * partial > page.
 * @param {PageCapture|null} c
 * @param {{shot?: boolean}} [opts] - Screenshot & ask is armed
 */
export function chipContext(c, { shot = false } = {}) {
  const ctx = {
    state: 'checking',
    title: (c && c.title) || '',
    host: (c && c.host) || '',
    favIconUrl: (c && c.favIconUrl) || '',
    selectionWords: (c && c.selection && c.selection.words) || 0,
    selectionSentWords: (c && c.selection && c.selection.sentWords) || 0,
    selectionTrimmed: !!(c && c.selection && c.selection.trimmed),
    readPct: c ? (c.truncated ? c.percentRead : 100) : 0,
    pages: (c && c.pdf && c.pdf.pages) || null,
    canRequestAccess: false,
    accessScope: (c && c.access && c.access.scope) || null,
    textChars: (c && c.totalChars) || 0,
    reason: (c && c.reason) || null,
  };
  if (!c) return ctx;
  if (c.excluded) return { ...ctx, state: 'off' };
  if (shot) return { ...ctx, state: 'shot' };
  if (c.reason === 'restricted' || c.reason === 'file_access' || c.reason === 'error') {
    return { ...ctx, state: 'unavailable' };
  }
  if (c.reason === 'no_access') {
    // canRequestAccess: Chrome can be asked from a click. With the URL hidden
    // (no access yet, no "tabs" permission) the only grant possible is
    // accessScope 'all_sites'; the line may prefer "click the Lexi icon".
    return { ...ctx, state: 'blocked', canRequestAccess: !!(c.access && c.access.canRequest) };
  }
  if (c.kind === 'pdf' && (!c.ok || c.reason === 'pdf' || c.totalChars < THIN_ACTION_CHARS)) {
    return { ...ctx, state: 'pdf-unreadable' };
  }
  if (c.ok && ctx.selectionWords > 0) return { ...ctx, state: 'selection' };
  if (c.kind === 'pdf') return { ...ctx, state: 'pdf' };
  if (c.reason === 'little_text' || !c.ok) return { ...ctx, state: 'thin' };
  if (c.truncated) return { ...ctx, state: 'partial' };
  return { ...ctx, state: 'page' };
}
