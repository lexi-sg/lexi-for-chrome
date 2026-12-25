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
    // card under the top edge, out of the way of the page's own controls.
    '.lexi-wait-border {' +
    '  position: fixed; top: 0; left: 0; right: 0; height: 3px;' +
    '  background: #D6A23A; display: none; pointer-events: none;' +
    '}' +
    '.lexi-wait-card {' +
    '  position: fixed; top: 12px; left: 50%; transform: translateX(-50%);' +
    '  box-sizing: border-box; width: max-content; max-width: min(560px, calc(100vw - 24px));' +
    '  background: rgba(17, 24, 39, 0.94); color: #F3F4F6;' +
    '  font: 400 13px/1.45 -apple-system, "Segoe UI", Roboto, sans-serif;' +
    '  padding: 10px 14px 10px 12px; border-radius: 10px; display: none;' +
    '  align-items: flex-start; gap: 10px; pointer-events: none;' +
    '  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28);' +
    '  border: 1px solid rgba(255, 255, 255, 0.08);' +
    '}' +
    '.lexi-wait-dot {' +
    '  flex: none; width: 8px; height: 8px; margin-top: 6px; border-radius: 50%;' +
    '  background: #D6A23A; animation: lexi-pulse 2.4s ease-in-out infinite;' +
    '}' +
    '.lexi-wait-title { display: block; font-weight: 600; color: #FFFFFF; }' +
    '.lexi-wait-text { display: block; color: #D1D5DB; }' +
    '.lexi-waiting .lexi-wait-border { display: block; }' +
    '.lexi-waiting .lexi-wait-card { display: flex; }' +
    '.lexi-acting-border.lexi-paused, .lexi-acting-pill.lexi-paused { display: none !important; }' +
    '@media (prefers-reduced-motion: reduce) {' +
    '  .lexi-wait-dot, .lexi-acting-border, .lexi-acting-dot { animation: none; }' +
    '}' +
    '.lexi-acting-dot {' +
    '  width: 7px; height: 7px; border-radius: 50%; background: #fff;' +
    '  animation: lexi-pulse 1.2s ease-in-out infinite;' +
    '}' +
    '@keyframes lexi-pulse {' +
    '  0%, 100% { opacity: 1; }' +
    '  50% { opacity: 0.35; }' +
    '}';

  var hostEl = null;
  var shadowRoot = null;
  var actingBorder = null;
  var actingPill = null;
  var waitWrap = null;
  var waitText = null;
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
      var title = document.createElement('span');
      title.className = 'lexi-wait-title';
      title.textContent = 'Lexi is waiting for you';
      var text = document.createElement('span');
      text.className = 'lexi-wait-text';
      words.appendChild(title);
      words.appendChild(text);
      card.appendChild(waitDot);
      card.appendChild(words);
      waitWrap.appendChild(waitBorder);
      waitWrap.appendChild(card);
      shadowRoot.appendChild(waitWrap);
    }
    waitText = waitWrap.querySelector('.lexi-wait-text');

    return shadowRoot;
  }

  // Waiting for the user: the banner shows and the acting border/pill step
  // aside (they come back with the banner's end; setActing is untouched).
  function setWaiting(text) {
    ensureHost();
    var on = typeof text === 'string' && text.length > 0;
    if (on) waitText.textContent = text;
    waitWrap.classList.toggle('lexi-waiting', on);
    actingBorder.classList.toggle('lexi-paused', on);
    actingPill.classList.toggle('lexi-paused', on);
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
