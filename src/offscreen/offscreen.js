// src/offscreen/offscreen.js
//
// The browser agent's PDF reader. The service worker (src/background/
// pdf-reader.js) creates this offscreen document on demand and sends it the
// bytes of the PDF a tab shows (fetched inside the tab by extract-text.js,
// same as the side panel). Here they go through the same pdf.js path the
// side panel uses (src/sidepanel/pdf-text.js), so read_page and find_text on
// a PDF tab see the text with [Page n] markers.
//
// Only answers messages addressed to it ({target: 'lexi-offscreen'}).

import { extractPdfText } from '../sidepanel/pdf-text.js';

const TARGET = 'lexi-offscreen';

async function handle(message) {
  if (message.op === 'pdf_text') {
    const parsed = await extractPdfText(String(message.base64 || ''), message.maxPages ? { maxPages: message.maxPages } : {});
    return { ok: true, pages: parsed.pages, pagesRead: parsed.pagesRead, text: parsed.text };
  }
  if (message.op === 'find_lines') {
    const ft = window.__lexi && window.__lexi.findText;
    if (!ft || typeof ft.findInText !== 'function') return { ok: false, error: 'find_text is not loaded.' };
    return { ok: true, result: ft.findInText(String(message.text || ''), message.query, message.maxResults) };
  }
  return { ok: false, error: `Unknown offscreen op: ${message.op}` };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== TARGET) return false;
  if (!sender || sender.id !== chrome.runtime.id) return false;
  handle(message)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true;
});
