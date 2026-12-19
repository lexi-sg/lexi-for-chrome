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

    return shadowRoot;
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
    hide: hide,
    restore: restore,
  };
})();
