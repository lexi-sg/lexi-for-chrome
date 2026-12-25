// src/sidepanel/pdf-text.js
//
// PDF text extraction for the side panel's page capture, with the vendored
// pdf.js (src/vendor/pdfjs, loaded on demand, worker from this extension's
// own URL; nothing remote). The bytes come from the tab itself
// (extract-text.js fetches them same-origin with the user's cookies), so no
// host permission or CSP connect-src entry is needed here.
//
// ES module, side panel context only.

const PDFJS_URL = '../vendor/pdfjs/pdf.min.mjs';
const WORKER_PATH = 'src/vendor/pdfjs/pdf.worker.min.mjs';
/** Pages read at most; past this the rest is reported as not read. */
export const MAX_PDF_PAGES = 400;

let pdfjsPromise = null;

function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_URL).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(WORKER_PATH);
      return lib;
    });
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** One page's text: items in reading order, line breaks where pdf.js says. */
function pageText(content) {
  let out = '';
  for (const item of content.items || []) {
    if (typeof item.str !== 'string') continue;
    out += item.str;
    if (item.hasEOL) out += '\n';
    else if (item.str && !/\s$/.test(item.str)) out += ' ';
  }
  return out
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts the text of a PDF given as base64.
 * @returns {Promise<{pages: number, pagesRead: number, pageTexts: string[],
 *   text: string, pageOffsets: number[]}>} `text` joins every page as
 *   "[Page n]\n<text>"; pageOffsets[i] is where page i+1 starts in it.
 */
export async function extractPdfText(base64, { maxPages = MAX_PDF_PAGES } = {}) {
  const lib = await loadPdfJs();
  const task = lib.getDocument({
    data: base64ToBytes(base64),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    stopAtErrors: false,
  });
  const doc = await task.promise;
  try {
    const pages = doc.numPages;
    const pagesRead = Math.min(pages, maxPages);
    const pageTexts = [];
    for (let n = 1; n <= pagesRead; n++) {
      try {
        const page = await doc.getPage(n);
        pageTexts.push(pageText(await page.getTextContent()));
        page.cleanup();
      } catch {
        pageTexts.push('');
      }
    }
    let text = '';
    const pageOffsets = [];
    pageTexts.forEach((t, i) => {
      if (text) text += '\n\n';
      pageOffsets.push(text.length);
      text += `[Page ${i + 1}]\n${t}`;
    });
    return { pages, pagesRead, pageTexts, text, pageOffsets };
  } finally {
    Promise.resolve(task.destroy()).catch(() => {});
  }
}
