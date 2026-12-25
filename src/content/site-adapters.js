// src/content/site-adapters.js
//
// Small per-site readers for legal sites whose page text is mostly not in the
// DOM (lazy-loaded provisions, SPA shells). Used by extract-text.js
// extractFull() (the side panel's chat capture) only; a reader that fails or
// returns under 200 chars falls back to the generic reader.
//
// CLASSIC SCRIPT, injected via chrome.scripting.executeScript (see
// service-worker.js CONTENT_SCRIPT_FILES). Publishes window.__lexi.siteAdapters:
//   [{ id, matches(location) -> bool, extract(document, location) -> Promise<string|null> }]
// Every fetch is same-origin from the user's tab (their cookies, e.g. SSO's
// AWS WAF token), nothing goes anywhere else.

(function () {
  if (window.__lexi && window.__lexi.siteAdapters) return;
  window.__lexi = window.__lexi || {};

  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise(function (_, reject) {
        setTimeout(function () { reject(new Error('timeout')); }, ms);
      }),
    ]);
  }

  // -------------------------------------------------------------------------
  // Singapore Statutes Online (sso.agc.gov.sg/Act/..., /SL/...)
  // The act's provisions are empty `div.dms` placeholders filled by the page's
  // own lazy loader from /Details/GetLazyLoadContent as the user scrolls
  // (?WholeDoc=1 only makes it load them all, it is not server-rendered).
  // This fills the still-empty ones the same way the site does, then reads
  // #legisContent.
  // -------------------------------------------------------------------------
  function ssoVars(doc) {
    var nodes = doc.querySelectorAll('.global-vars');
    for (var i = 0; i < nodes.length; i++) {
      try {
        var v = JSON.parse(nodes[i].getAttribute('data-json') || '{}');
        if (v && v.lazyLoadFilter) return v;
      } catch (e) { /* skip */ }
    }
    return null;
  }

  function ssoFill(doc, vars) {
    var url = vars.lazyLoadContentUrl || '/Details/GetLazyLoadContent';
    var filter = vars.lazyLoadFilter || {};
    var frags = vars.fragments || {};
    var holders = doc.querySelectorAll('#legisContent div.dms[data-field="seriesId"]');
    var jobs = [];
    for (var i = 0; i < holders.length && jobs.length < 120; i++) {
      (function (el) {
        var seriesId = el.getAttribute('data-term');
        if (!seriesId || seriesId === 'LEGISLATION_ABBREVIATIONS') return;
        if (el.textContent && el.textContent.trim().length > 20) return; // already loaded
        var frag = frags[seriesId];
        var params = new URLSearchParams();
        for (var k in filter) params.set(k, filter[k] === null || filter[k] === undefined ? '' : filter[k]);
        params.set('SeriesId', seriesId);
        if (frag) {
          if (frag.Item1) params.set('FragSysId', frag.Item1);
          if (frag.Item2) params.set('_', frag.Item2);
        }
        jobs.push(
          fetch(url + '?' + params.toString(), { credentials: 'include' })
            .then(function (r) { return r.ok ? r.text() : ''; })
            .then(function (html) {
              if (html && !(el.textContent && el.textContent.trim().length > 20)) el.innerHTML = html;
            })
            .catch(function () {})
        );
      })(holders[i]);
    }
    return Promise.all(jobs);
  }

  var sso = {
    id: 'sso',
    matches: function (loc) {
      return /(^|\.)sso\.agc\.gov\.sg$/i.test(loc.hostname) && /^\/(Act|SL|Acts-Supp|SL-Supp)\//i.test(loc.pathname);
    },
    extract: function (doc) {
      var root = doc.querySelector('#legisContent');
      var vars = ssoVars(doc);
      if (!root) return Promise.resolve(null);
      var fill = vars ? withTimeout(ssoFill(doc, vars), 20000).catch(function () {}) : Promise.resolve();
      return fill.then(function () {
        var legis = root.querySelector('#legis, .legis') || root;
        return legis.innerText || legis.textContent || null;
      });
    },
  };

  // -------------------------------------------------------------------------
  // India Code (indiacode.gov.in), DSpace 9 SPA. The act page shows a PDF card
  // and metadata; the act's full text is the item's TEXT bitstream (the PDF's
  // text layer), read through the site's own REST API.
  // -------------------------------------------------------------------------
  function getJson(url) {
    return fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function indiaCodeItemUrl(loc) {
    var m = /\/(?:act|items)\/([0-9a-f-]{36})/i.exec(loc.pathname);
    if (m) return '/server/api/core/items/' + m[1];
    var h = /\/handle\/(\d+\/\d+)/.exec(loc.pathname);
    if (h) return '/server/api/pid/find?id=hdl:' + h[1];
    return null;
  }

  function metaValue(item, key) {
    var md = (item && item.metadata) || {};
    return md[key] && md[key][0] ? md[key][0].value : '';
  }

  var indiaCode = {
    id: 'indiacode',
    matches: function (loc) {
      return /(^|\.)indiacode\.(gov|nic)\.in$/i.test(loc.hostname) && !!indiaCodeItemUrl(loc);
    },
    extract: function (doc, loc) {
      var itemUrl = indiaCodeItemUrl(loc);
      var item;
      return withTimeout(
        getJson(itemUrl)
          .then(function (it) {
            item = it;
            var self = it && it._links && it._links.self && it._links.self.href;
            var uuid = (it && it.uuid) || (self && self.split('/').pop());
            if (!uuid) throw new Error('no item');
            return getJson('/server/api/core/items/' + uuid + '/bundles?embed=bitstreams');
          })
          .then(function (bundles) {
            var list = (bundles && bundles._embedded && bundles._embedded.bundles) || [];
            var text = null;
            for (var i = 0; i < list.length; i++) {
              if (String(list[i].name).toUpperCase() === 'TEXT') text = list[i];
            }
            var streams = (text && text._embedded && text._embedded.bitstreams && text._embedded.bitstreams._embedded &&
              text._embedded.bitstreams._embedded.bitstreams) || [];
            if (!streams.length) return null;
            // Prefer the English text (Hindi copies are named H....pdf.txt).
            streams.sort(function (a, b) {
              return (/^H/.test(a.name) ? 1 : 0) - (/^H/.test(b.name) ? 1 : 0);
            });
            return fetch('/server/api/core/bitstreams/' + streams[0].uuid + '/content', { credentials: 'include' })
              .then(function (r) { return r.ok ? r.text() : null; });
          })
          .then(function (body) {
            if (!body) return null;
            var title = metaValue(item, 'dc.title');
            return (title ? title + '\n\n' : '') + body;
          }),
        20000
      ).catch(function () { return null; });
    },
  };

  window.__lexi.siteAdapters = [sso, indiaCode];
})();
