// src/content/extract-text.js
//
// Readability-lite main-content text extraction.
//
// CLASSIC SCRIPT — injected via chrome.scripting.executeScript, NOT an ES
// module. Do not use `import`/`export`. Publishes its API on the shared
// `window.__lexi` namespace so content-script.js (injected after this file,
// per service-worker.js's fixed injection order) can call it.
//
// window.__lexi.extractText.extractReadable() -> {text, truncated, title, url}
// window.__lexi.extractText.extractFull() -> Promise<{text, totalChars, title,
//   url, contentType, selection, selectionOffset, anchorOffset, site, pdf?}>
//   (the side panel's page capture: whole text, windowed by the panel)

(function () {
  if (window.__lexi && window.__lexi.extractText) {
    // Already installed by a previous injection into this page — no-op.
    return;
  }
  window.__lexi = window.__lexi || {};

  // Mirrors LIMITS.MAX_TEXT_TOKENS (12000) from src/config.js at ~4 chars/token.
  // Content scripts cannot `import` config.js (see config.js header comment),
  // so this cap is intentionally duplicated here as a literal.
  var MAX_TEXT_CHARS = 48000;

  var REMOVE_SELECTOR =
    'script, style, noscript, nav, aside, header, footer, ' +
    '[aria-hidden="true"], [hidden]';

  var CONTENT_CLASS_RE = /article|content|post|prose|main/i;

  function collapseWhitespace(str) {
    return String(str || '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // innerText only reflects real rendered/layout state — a fully detached
  // clone always reports "" for innerText in Chromium. So the clone is
  // stitched into the live document (off-screen, non-interactive) just long
  // enough to read its rendered text, then removed. Never left in the DOM.
  function withRenderedClone(node, fn) {
    var container = document.createElement('div');
    container.style.cssText =
      'all: initial !important;' +
      'position: fixed !important;' +
      'top: 0 !important;' +
      'left: -999999px !important;' +
      'width: 1024px !important;' +
      'height: auto !important;' +
      'pointer-events: none !important;' +
      'z-index: -1 !important;';
    container.appendChild(node);
    var root = document.documentElement || document.body;
    root.appendChild(container);
    try {
      return fn(container);
    } finally {
      if (container.parentNode) {
        container.parentNode.removeChild(container);
      }
    }
  }

  function textLengthOf(el) {
    var t = el.innerText;
    return t ? t.length : 0;
  }

  function pickContentRoot(root) {
    var candidates = [];

    var article = root.querySelector('article');
    if (article) candidates.push(article);

    var main = root.querySelector('main');
    if (main) candidates.push(main);

    var roleMain = root.querySelector('[role="main"]');
    if (roleMain) candidates.push(roleMain);

    var classCandidates = root.querySelectorAll('[class]');
    for (var i = 0; i < classCandidates.length; i++) {
      var el = classCandidates[i];
      if (CONTENT_CLASS_RE.test(el.className) && textLengthOf(el) > 200) {
        candidates.push(el);
      }
    }

    if (!candidates.length) return root;

    var best = candidates[0];
    var bestLen = textLengthOf(best);
    for (var j = 1; j < candidates.length; j++) {
      var len = textLengthOf(candidates[j]);
      if (len > bestLen) {
        best = candidates[j];
        bestLen = len;
      }
    }
    return best;
  }

  /** The page's readable text, whitespace-collapsed, not truncated. */
  function readableRaw() {
    var bodySource = document.body;
    if (!bodySource) return '';
    var clone = bodySource.cloneNode(true);

    // Strip structural noise before measuring/selecting a content root.
    var toRemove = clone.querySelectorAll(REMOVE_SELECTOR);
    for (var i = 0; i < toRemove.length; i++) {
      var el = toRemove[i];
      if (el.parentNode) el.parentNode.removeChild(el);
    }

    var rawText = withRenderedClone(clone, function (container) {
      var root = pickContentRoot(container.firstChild || container);
      return root.innerText || root.textContent || '';
    });
    return collapseWhitespace(rawText);
  }

  function extractReadable() {
    var title = document.title || '';
    var url = location.href;
    if (!document.body) {
      return { text: '', truncated: false, title: title, url: url };
    }
    var text = readableRaw();
    var truncated = false;

    if (text.length > MAX_TEXT_CHARS) {
      var headLen = Math.floor(MAX_TEXT_CHARS * 0.7);
      var tailLen = Math.floor(MAX_TEXT_CHARS * 0.2);
      var head = text.slice(0, headLen);
      var tail = text.slice(text.length - tailLen);
      text = head + '\n\n…[truncated]…\n\n' + tail;
      truncated = true;
    }

    return { text: text, truncated: truncated, title: title, url: url };
  }

  // -------------------------------------------------------------------------
  // Full capture for the side panel's chat (src/sidepanel/page-capture.js).
  // Returns the WHOLE readable text (up to FULL_TEXT_CAP) plus where the
  // user's selection and scroll position sit in it, so the panel can choose
  // which part to send instead of always keeping head + tail.
  // -------------------------------------------------------------------------

  var FULL_TEXT_CAP = 1500000;
  var MAX_SELECTION_CHARS = 20000;
  var MAX_PDF_BYTES = 40 * 1024 * 1024;

  function isPdfDocument() {
    return String(document.contentType || '').toLowerCase() === 'application/pdf';
  }

  /** An HTML page that only frames a PDF (court sites often do): the PDF's
   * URL, if it is the page's one embedded PDF. */
  function embeddedPdfUrl() {
    var nodes = document.querySelectorAll('embed[src], object[data], iframe[src]');
    var found = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var src = n.getAttribute('src') || n.getAttribute('data') || '';
      var type = String(n.getAttribute('type') || '').toLowerCase();
      if (type === 'application/pdf' || /\.pdf(?:[?#]|$)/i.test(src)) {
        try { found.push(new URL(src, location.href).href); } catch (e) { /* skip */ }
      }
    }
    return found.length === 1 ? found[0] : null;
  }

  function readSelection() {
    try {
      var sel = window.getSelection ? String(window.getSelection() || '') : '';
      sel = collapseWhitespace(sel);
      return sel.length > MAX_SELECTION_CHARS ? sel.slice(0, MAX_SELECTION_CHARS) : sel;
    } catch (e) {
      return '';
    }
  }

  /** Words in the whole selection, before the cap (the panel says when only
   * part of it goes to Lexi). */
  function selectionWordCount() {
    try {
      var sel = window.getSelection ? String(window.getSelection() || '').trim() : '';
      return sel ? sel.split(/\s+/).length : 0;
    } catch (e) {
      return 0;
    }
  }

  /** Where `needle` (already whitespace-collapsed) starts in `text`, or -1.
   * Tries the whole needle, then its first 200 / 60 chars and its longest
   * line, since innerText and Selection#toString differ around block breaks. */
  function locate(text, needle) {
    if (!needle) return -1;
    var tries = [needle, needle.slice(0, 200), needle.slice(0, 60)];
    var lines = needle.split('\n').sort(function (a, b) { return b.length - a.length; });
    if (lines[0] && lines[0].length >= 20) tries.push(lines[0].slice(0, 120));
    for (var i = 0; i < tries.length; i++) {
      var t = tries[i].trim();
      if (t.length < 12 && i > 0) continue;
      var at = text.indexOf(t);
      if (at !== -1) return at;
    }
    return -1;
  }

  /** ~120 chars of the text near the top third of the viewport, when the user
   * has scrolled down; '' at the top of the page. */
  function viewportAnchorText() {
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if ((window.scrollY || 0) < vh * 0.5) return '';
    var x = Math.round((window.innerWidth || 800) / 2);
    var ys = [0.35, 0.5, 0.2, 0.65];
    for (var k = 0; k < ys.length; k++) {
      var node = null;
      var offset = 0;
      var y = Math.round(vh * ys[k]);
      if (document.caretRangeFromPoint) {
        var range = document.caretRangeFromPoint(x, y);
        if (range) {
          node = range.startContainer;
          offset = range.startOffset;
        }
      }
      if (!node) {
        node = document.elementFromPoint(x, y);
        offset = 0;
      }
      if (!node) continue;
      var out = '';
      if (node.nodeType === 3) {
        out = String(node.data || '').slice(0, Math.max(0, offset) + 160);
      }
      var start = node.nodeType === 3 ? node : node.firstChild || node;
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      walker.currentNode = start;
      var guard = 0;
      while (collapseWhitespace(out).length < 120 && guard++ < 50) {
        var next = walker.nextNode();
        if (!next) break;
        out += ' ' + next.data;
      }
      out = collapseWhitespace(out);
      if (out.length >= 30) return out.slice(0, 160);
    }
    return '';
  }

  function scrollRatio() {
    var el = document.scrollingElement || document.documentElement;
    var max = el ? el.scrollHeight - (window.innerHeight || 0) : 0;
    return max > 0 ? Math.min(1, Math.max(0, (window.scrollY || 0) / max)) : 0;
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var s = String(reader.result || '');
        var comma = s.indexOf(',');
        resolve(comma === -1 ? s : s.slice(comma + 1));
      };
      reader.onerror = function () { reject(reader.error || new Error('read failed')); };
      reader.readAsDataURL(blob);
    });
  }

  function xhrBlob(url) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'blob';
      xhr.onload = function () {
        if (xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) resolve(xhr.response);
        else reject(new Error('HTTP ' + xhr.status));
      };
      xhr.onerror = function () { reject(new Error('could not load the file')); };
      xhr.send();
    });
  }

  /** The PDF's bytes, fetched from inside the tab (same origin, the user's
   * cookies), as base64 for the panel's pdf.js. */
  function readPdfBytes(url) {
    url = url || location.href;
    var load = /^file:/i.test(url)
      ? xhrBlob(url)
      : fetch(url, { credentials: 'include' }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.blob();
        });
    return load.then(function (blob) {
      if (!blob || !blob.size) throw new Error('empty file');
      if (blob.size > MAX_PDF_BYTES) {
        var err = new Error('too_large');
        err.size = blob.size;
        throw err;
      }
      return blobToBase64(blob).then(function (b64) {
        return { base64: b64, size: blob.size };
      });
    });
  }

  function extractFull(opts) {
    opts = opts || {};
    var title = document.title || '';
    var url = location.href;
    var base = {
      text: '',
      totalChars: 0,
      title: title,
      url: url,
      contentType: String(document.contentType || ''),
      selection: '',
      selectionOffset: -1,
      anchorOffset: -1,
      scrollRatio: 0,
      site: null,
    };

    if (isPdfDocument()) {
      base.contentType = 'application/pdf';
      // The panel already parsed this PDF (a probe after a tab switch or a
      // second message): skip the download.
      if (opts.noPdfBytes) return Promise.resolve(base);
      return readPdfBytes().then(
        function (pdf) { base.pdf = pdf; return base; },
        function (err) {
          base.pdfError = String((err && err.message) || err);
          if (err && err.size) base.pdfSize = err.size;
          return base;
        }
      );
    }

    var adapters = (window.__lexi && window.__lexi.siteAdapters) || [];
    var adapter = null;
    for (var i = 0; i < adapters.length; i++) {
      try {
        if (adapters[i].matches(location)) { adapter = adapters[i]; break; }
      } catch (e) { /* ignore a broken adapter */ }
    }

    var textPromise = adapter
      ? Promise.resolve()
          .then(function () { return adapter.extract(document, location); })
          .then(function (t) { return t ? collapseWhitespace(t) : null; })
          .catch(function () { return null; })
      : Promise.resolve(null);

    return textPromise.then(function (adapted) {
      var text = adapted;
      if (text && text.length >= 200) {
        base.site = adapter.id;
      } else {
        text = extractReadable.raw();
      }
      if (text.length < 2000) {
        var framed = embeddedPdfUrl();
        if (framed) {
          return readPdfBytes(framed).then(
            function (pdf) {
              base.contentType = 'application/pdf';
              base.pdf = pdf;
              base.pdfUrl = framed;
              return base;
            },
            function () { return finish(text); }
          );
        }
      }
      return finish(text);
    });

    function finish(text) {
      base.totalChars = text.length;
      if (text.length > FULL_TEXT_CAP) text = text.slice(0, FULL_TEXT_CAP);
      base.text = text;
      base.selection = readSelection();
      base.selectionWords = selectionWordCount();
      base.selectionOffset = locate(text, base.selection);
      base.scrollRatio = scrollRatio();
      base.anchorOffset = locate(text, viewportAnchorText());
      return base;
    }
  }

  extractReadable.raw = readableRaw;

  window.__lexi.extractText = {
    extractReadable: extractReadable,
    extractFull: extractFull,
    collapseWhitespace: collapseWhitespace,
    isPdfDocument: isPdfDocument,
    embeddedPdfUrl: embeddedPdfUrl,
  };
})();
