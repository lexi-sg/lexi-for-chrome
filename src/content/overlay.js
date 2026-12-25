// src/content/overlay.js
//
// Injected UI: the red "agent acting" page border/pill. Lexi finds elements
// by the dom-index refs it reads as text, so nothing is drawn around them.
//
// CLASSIC SCRIPT — no `import`/`export`. Publishes on window.__lexi.
// Renders into a single shadow-DOM host so page CSS can never bleed in (or
// out) and the whole thing can be hidden in one line before a screenshot.
//
// window.__lexi.overlay.setActing(on)
// window.__lexi.overlay.setWaiting(text | null)  - "Lexi is waiting" banner;
//   the acting border/pill step aside while it shows. Like everything here it
//   never takes a click: the user works the page underneath.
// window.__lexi.overlay.hide()
// window.__lexi.overlay.restore()

(function () {
  if (window.__lexi && window.__lexi.overlay) {
    return;
  }
  window.__lexi = window.__lexi || {};

  var HOST_ID = 'lexi-overlay-host';

  // The side panel's type (--lexi-font in src/sidepanel/sidepanel.css), so the
  // banner reads as Lexi on any page.
  var FONT_STACK =
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif';

  // The banner's fixed second sentence. The bridge sends "<reason> " + this;
  // it gets its own line so narrow windows can leave it out.
  var WAIT_MORE = 'Lexi will continue on its own when you are done.';
  // Pointer within the card plus this many px: the card fades.
  var FADE_SLOP = 8;

  var CSS_TEXT =
    ':host { all: initial; }' +
    '.lexi-acting-border {' +
    '  position: fixed; top: 0; left: 0; right: 0; height: 4px;' +
    '  background: #DC2626; display: none; pointer-events: none;' +
    '}' +
    '.lexi-acting-border.lexi-on {' +
    '  display: block; animation: lexi-pulse 1.4s ease-in-out infinite;' +
    '}' +
    '.lexi-acting-pill {' +
    '  position: fixed; top: 10px; left: 50%; transform: translateX(-50%);' +
    '  background: #DC2626; color: #fff;' +
    '  font: 600 12px -apple-system, "Segoe UI", Roboto, sans-serif;' +
    '  padding: 6px 14px; border-radius: 999px; display: none;' +
    '  align-items: center; gap: 6px; pointer-events: none;' +
    '  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);' +
    '}' +
    '.lexi-acting-pill.lexi-on { display: flex; }' +
    // Waiting for the user: calm, not an alarm. A quiet border and a dark
    // card under the top edge, out of the way of the page's own controls:
    // it fades almost away under the pointer and docks at the bottom when it
    // would sit on the CAPTCHA or the field the user is typing in.
    '.lexi-wait-border {' +
    '  position: fixed; top: 0; left: 0; right: 0; height: 2px;' +
    '  background: #D6A23A; display: none; pointer-events: none;' +
    '}' +
    '.lexi-wait-card {' +
    '  position: fixed; top: 12px; left: 50%; transform: translateX(-50%);' +
    '  box-sizing: border-box; width: max-content; max-width: min(520px, calc(100vw - 24px));' +
    '  background: rgba(17, 24, 39, 0.94); color: #F3F4F6;' +
    '  font: 400 13px/1.45 ' + FONT_STACK + ';' +
    '  padding: 10px 14px 10px 12px; border-radius: 10px; display: none;' +
    '  align-items: flex-start; gap: 10px; pointer-events: none;' +
    '  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28);' +
    '  border: 1px solid rgba(255, 255, 255, 0.08);' +
    '  opacity: 1; transition: opacity 150ms ease;' +
    '}' +
    '.lexi-wait-card.lexi-wait-docked { top: auto; bottom: 16px; }' +
    '.lexi-wait-card.lexi-wait-faded { opacity: 0.12; }' +
    '.lexi-wait-words { min-width: 0; }' +
    '.lexi-wait-dot {' +
    '  flex: none; width: 8px; height: 8px; margin-top: 6px; border-radius: 50%;' +
    '  background: #D6A23A; animation: lexi-wait-pulse 1.6s ease-in-out infinite;' +
    '}' +
    '.lexi-wait-title { display: block; font-weight: 600; color: #FFFFFF; }' +
    '.lexi-wait-text {' +
    '  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;' +
    '  overflow: hidden; color: #D1D5DB;' +
    '}' +
    '.lexi-wait-more { display: block; color: #D1D5DB; }' +
    '.lexi-wait-text:empty, .lexi-wait-more:empty { display: none; }' +
    '@media (max-width: 480px) {' +
    '  .lexi-wait-card { padding: 8px 12px; font-size: 12px; }' +
    '  .lexi-wait-dot { margin-top: 5px; }' +
    '  .lexi-wait-more { display: none; }' +
    '}' +
    '.lexi-waiting .lexi-wait-border { display: block; }' +
    '.lexi-waiting .lexi-wait-card { display: flex; }' +
    '.lexi-acting-border.lexi-paused, .lexi-acting-pill.lexi-paused { display: none !important; }' +
    '@media (prefers-reduced-motion: reduce) {' +
    '  .lexi-wait-dot, .lexi-acting-border, .lexi-acting-dot { animation: none; }' +
    '  .lexi-wait-card { transition: none; }' +
    '}' +
    '.lexi-acting-dot {' +
    '  width: 7px; height: 7px; border-radius: 50%; background: #fff;' +
    '  animation: lexi-pulse 1.2s ease-in-out infinite;' +
    '}' +
    '@keyframes lexi-pulse {' +
    '  0%, 100% { opacity: 1; }' +
    '  50% { opacity: 0.35; }' +
    '}' +
    '@keyframes lexi-wait-pulse {' +
    '  0%, 100% { opacity: 1; }' +
    '  50% { opacity: 0.55; }' +
    '}';

  var hostEl = null;
  var shadowRoot = null;
  var actingBorder = null;
  var actingPill = null;
  var waitWrap = null;
  var waitCard = null;
  var waitText = null;
  var waitMore = null;
  var waiting = false;
  var pointerFrame = 0;
  var lastPointer = null;
  var wasHidden = false;

  function ensureHost() {
    if (hostEl && hostEl.isConnected && shadowRoot) return shadowRoot;

    hostEl = document.getElementById(HOST_ID);
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.style.cssText =
        'all: initial !important; position: fixed !important; top: 0 !important;' +
        'left: 0 !important; width: 0 !important; height: 0 !important;' +
        'z-index: 2147483647 !important;';
      (document.documentElement || document.body).appendChild(hostEl);
    }

    shadowRoot = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });

    if (!shadowRoot.querySelector('style')) {
      var style = document.createElement('style');
      style.textContent = CSS_TEXT;
      shadowRoot.appendChild(style);
    }

    actingBorder = shadowRoot.querySelector('.lexi-acting-border');
    if (!actingBorder) {
      actingBorder = document.createElement('div');
      actingBorder.className = 'lexi-acting-border';
      shadowRoot.appendChild(actingBorder);
    }

    actingPill = shadowRoot.querySelector('.lexi-acting-pill');
    if (!actingPill) {
      actingPill = document.createElement('div');
      actingPill.className = 'lexi-acting-pill';
      var dot = document.createElement('span');
      dot.className = 'lexi-acting-dot';
      var label = document.createElement('span');
      label.className = 'lexi-acting-label';
      label.textContent = 'Lexi is acting';
      actingPill.appendChild(dot);
      actingPill.appendChild(label);
      shadowRoot.appendChild(actingPill);
    }

    waitWrap = shadowRoot.querySelector('.lexi-wait');
    if (!waitWrap) {
      waitWrap = document.createElement('div');
      waitWrap.className = 'lexi-wait';
      var waitBorder = document.createElement('div');
      waitBorder.className = 'lexi-wait-border';
      var card = document.createElement('div');
      card.className = 'lexi-wait-card';
      card.setAttribute('role', 'status');
      card.setAttribute('aria-live', 'polite');
      var waitDot = document.createElement('span');
      waitDot.className = 'lexi-wait-dot';
      var words = document.createElement('span');
      words.className = 'lexi-wait-words';
      var title = document.createElement('span');
      title.className = 'lexi-wait-title';
      title.textContent = 'Lexi is waiting for you';
      var text = document.createElement('span');
      text.className = 'lexi-wait-text';
      var more = document.createElement('span');
      more.className = 'lexi-wait-more';
      words.appendChild(title);
      words.appendChild(text);
      words.appendChild(more);
      card.appendChild(waitDot);
      card.appendChild(words);
      waitWrap.appendChild(waitBorder);
      waitWrap.appendChild(card);
      shadowRoot.appendChild(waitWrap);
    }
    waitCard = waitWrap.querySelector('.lexi-wait-card');
    waitText = waitWrap.querySelector('.lexi-wait-text');
    waitMore = waitWrap.querySelector('.lexi-wait-more');

    return shadowRoot;
  }

  function overlaps(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  function shownRect(el) {
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    if (r.bottom <= 0 || r.top >= window.innerHeight) return null; // scrolled out of view
    return r;
  }

  /** Rects the card must not cover: every visible CAPTCHA (the same check
   *  domIndex uses to call one blocking) and the field that has focus. */
  function keepClearRects() {
    var rects = [];
    var found = [];
    try {
      var dom = window.__lexi && window.__lexi.domIndex;
      found = dom && dom.captchaElements ? dom.captchaElements() : [];
    } catch (_e) {
      found = [];
    }
    for (var i = 0; i < found.length; i++) {
      var r = shownRect(found[i].el);
      if (r) rects.push(r);
    }
    var active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && active !== hostEl) {
      var tag = active.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'iframe' || active.isContentEditable) {
        var ar = shownRect(active);
        if (ar) rects.push(ar);
      }
    }
    return rects;
  }

  /** Top of the page unless that would cover a CAPTCHA or the focused field;
   *  then the bottom. Measured where the card would sit at the top. */
  function placeCard() {
    var r = waitCard.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return; // hidden for a screenshot: keep where it is
    var atTop = { left: r.left, right: r.right, top: 12, bottom: 12 + r.height };
    var clear = keepClearRects();
    var docked = false;
    for (var i = 0; i < clear.length; i++) {
      if (overlaps(atTop, clear[i])) {
        docked = true;
        break;
      }
    }
    waitCard.classList.toggle('lexi-wait-docked', docked);
  }

  function checkPointer() {
    pointerFrame = 0;
    if (!waiting || !lastPointer) return;
    var r = waitCard.getBoundingClientRect();
    var x = lastPointer.x;
    var y = lastPointer.y;
    var near =
      x >= r.left - FADE_SLOP && x <= r.right + FADE_SLOP && y >= r.top - FADE_SLOP && y <= r.bottom + FADE_SLOP;
    waitCard.classList.toggle('lexi-wait-faded', near);
  }

  function onPointerMove(e) {
    lastPointer = { x: e.clientX, y: e.clientY };
    if (!pointerFrame) pointerFrame = requestAnimationFrame(checkPointer);
  }

  function onPointerOut(e) {
    // Left the window: nothing to get out of the way of.
    if (!e.relatedTarget) {
      lastPointer = null;
      waitCard.classList.remove('lexi-wait-faded');
    }
  }

  function listenPointer(on) {
    if (on) {
      document.addEventListener('mousemove', onPointerMove, { passive: true, capture: true });
      document.addEventListener('mouseout', onPointerOut, { passive: true, capture: true });
    } else {
      document.removeEventListener('mousemove', onPointerMove, { capture: true });
      document.removeEventListener('mouseout', onPointerOut, { capture: true });
      if (pointerFrame) cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      lastPointer = null;
      waitCard.classList.remove('lexi-wait-faded');
    }
  }

  /** The reason (clamped to two lines) and the fixed sentence (its own line,
   *  left out in narrow windows). */
  function splitWaitText(text) {
    var t = text.replace(/\s+/g, ' ').trim();
    if (t === WAIT_MORE) return { reason: t, more: '' };
    if (t.slice(-WAIT_MORE.length) === WAIT_MORE) {
      return { reason: t.slice(0, -WAIT_MORE.length).trim(), more: WAIT_MORE };
    }
    return { reason: t, more: '' };
  }

  // Waiting for the user: the banner shows and the acting border/pill step
  // aside (they come back with the banner's end; setActing is untouched).
  // Called again on every poll while the wait lasts: the card re-checks where
  // it should sit each time.
  function setWaiting(text) {
    ensureHost();
    var on = typeof text === 'string' && text.length > 0;
    if (on) {
      var parts = splitWaitText(text);
      if (waitText.textContent !== parts.reason) waitText.textContent = parts.reason;
      if (waitMore.textContent !== parts.more) waitMore.textContent = parts.more;
    }
    waitWrap.classList.toggle('lexi-waiting', on);
    actingBorder.classList.toggle('lexi-paused', on);
    actingPill.classList.toggle('lexi-paused', on);
    if (on) placeCard();
    else waitCard.classList.remove('lexi-wait-docked');
    if (on !== waiting) {
      waiting = on;
      listenPointer(on);
    }
    if (on && lastPointer) checkPointer();
  }

  function setActing(on) {
    ensureHost();
    var isOn = !!on;
    actingBorder.classList.toggle('lexi-on', isOn);
    actingPill.classList.toggle('lexi-on', isOn);
  }

  function hide() {
    ensureHost();
    wasHidden = hostEl.style.display === 'none';
    hostEl.style.setProperty('display', 'none', 'important');
  }

  function restore() {
    if (!hostEl) return;
    if (!wasHidden) {
      hostEl.style.removeProperty('display');
    }
  }

  window.__lexi.overlay = {
    setActing: setActing,
    setWaiting: setWaiting,
    hide: hide,
    restore: restore,
  };
})();
