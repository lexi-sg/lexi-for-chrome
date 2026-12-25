// src/background/pdf-reader.js
//
// PDF tabs for the browser agent (read_page, find_text). Chrome shows a PDF
// in its own viewer, so the DOM text the content script reads is empty. The
// side panel reads such a tab with the vendored pdf.js; this does the same
// for tool calls: the tab fetches its own PDF bytes (extract-text.js
// extractFull, same origin, the user's cookies, 40 MB cap), and an offscreen
// document (src/offscreen/) parses them with src/sidepanel/pdf-text.js. A
// service worker cannot start pdf.js's own worker, hence the offscreen page.
//
// Parsed text is cached per URL (a few documents), so find_text after
// read_page does not download and parse the file again.

import { MSG } from '../config.js';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const OFFSCREEN_TARGET = 'lexi-offscreen';
const CACHE_MAX = 4;
const cache = new Map(); // url -> {pages, pagesRead, text}

let creating = null;

async function hasOffscreen() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error('This browser cannot open Lexi\'s PDF reader (no offscreen documents).');
  if (await hasOffscreen()) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['WORKERS'],
        justification: 'Read the text of a PDF the browser agent was asked to read, with the bundled pdf.js.',
      })
      .catch((err) => {
        // Another call won the race: the document exists, which is all we need.
        if (!/single offscreen|already/i.test(String(err && err.message))) throw err;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}

async function offscreenCall(message) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ ...message, target: OFFSCREEN_TARGET });
  if (!res) throw new Error('Lexi\'s PDF reader did not answer.');
  return res;
}

function remember(url, parsed) {
  cache.delete(url);
  cache.set(url, parsed);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function cacheKey(url) {
  return String(url || '').split('#')[0];
}

function pdfErrorText(why, size) {
  const w = String(why || '');
  if (w === 'too_large') {
    return `This PDF is too large for Lexi to read in the browser (${Math.round((size || 0) / 1048576)} MB, the limit is 40 MB). Use download to save it instead.`;
  }
  return `Lexi could not load this PDF (${w || 'unknown error'}).`;
}

/**
 * The text of the PDF the tab shows, page-marked ("[Page n]" before each
 * page), or of the one PDF a near-empty HTML page frames (extractFull's own
 * rule). Returns null when the tab is not a PDF. Throws an Error with a
 * readable message when it is one but cannot be read.
 */
export async function readTabPdf(tabId, { tabUrl = '' } = {}) {
  const cached = cache.get(cacheKey(tabUrl));
  if (cached) return cached;
  const raw = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_EXTRACT, full: true });
  const isPdf =
    String((raw && raw.contentType) || '').toLowerCase() === 'application/pdf' || !!(raw && (raw.pdf || raw.pdfError));
  if (!isPdf) return null;
  if (!raw.pdf) throw new Error(pdfErrorText(raw.pdfError || raw.error, raw.pdfSize));
  let res;
  try {
    res = await offscreenCall({ op: 'pdf_text', base64: raw.pdf.base64 });
  } catch (err) {
    throw new Error(`Lexi could not read this PDF (${(err && err.message) || err}).`);
  }
  if (!res.ok) throw new Error(`Lexi could not read this PDF (${res.error || 'pdf.js failed'}).`);
  const bodyChars = String(res.text || '').replace(/\[Page \d+\]/g, '').replace(/\s+/g, '').length;
  if (!bodyChars) {
    throw new Error(
      `This PDF (${res.pages} page${res.pages === 1 ? '' : 's'}) has no text layer, it is probably a scan. Use screenshot to look at the page shown.`,
    );
  }
  const parsed = { pages: res.pages, pagesRead: res.pagesRead, text: res.text, url: raw.pdfUrl || raw.url || tabUrl };
  remember(cacheKey(tabUrl), parsed);
  return parsed;
}

/** find_text's matcher over a PDF's text (paragraph and [Page n] page of
 * each hit; no refs). */
export async function findInPdf(parsed, query, maxResults) {
  const res = await offscreenCall({ op: 'find_lines', text: parsed.text, query, maxResults });
  if (!res.ok) throw new Error(res.error || 'find_text could not search the PDF.');
  return res.result;
}

/** Is the tab worth a PDF look? Its URL names a .pdf, or the page's own
 * content type (reported by the content script) says PDF. */
export function looksLikePdf(url, contentType) {
  if (String(contentType || '').toLowerCase() === 'application/pdf') return true;
  return /\.pdf(?:[?#]|$)/i.test(String(url || ''));
}

/** Test hook: forget cached PDFs. */
export function clearPdfCache() {
  cache.clear();
}
