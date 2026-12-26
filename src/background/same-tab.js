/**
 * src/background/same-tab.js
 *
 * Lexi works in one tab. A button that opens its page in a NEW tab
 * (target="_blank", window.open) would leave Lexi behind on the old page, and
 * Chrome's popup blocker usually drops the new tab altogether, because Lexi's
 * click carries no user gesture: the click "works" and nothing happens. So
 * right before Lexi clicks or presses Enter, the page is told, for a moment,
 * to open such pages in the tab it is in.
 */

/** How long after the action a page may still open something (a handler that
 * asks its server first, then calls window.open). */
const HOLD_MS = 2000;

/** Runs in the page's own world (window.open there is the page's). Must stay
 * self-contained: chrome.scripting serializes it. */
function openInThisTab(holdMs) {
  const KEY = '__lexiSameTab';
  if (window[KEY]) {
    window[KEY]();
    return;
  }
  const nativeOpen = window.open;
  const nativeSubmit = HTMLFormElement.prototype.submit;
  const undo = [];
  let timer = null;

  // Does this target name open another tab? Not when it names a frame here.
  const opensTab = (target) => {
    const name = String(target || '').trim();
    if (!name || /^_(self|parent|top)$/i.test(name)) return false;
    if (/^_blank$/i.test(name)) return true;
    return ![...document.querySelectorAll('iframe, frame')].some((f) => f.name === name);
  };
  const baseTarget = () => {
    const base = document.querySelector('base[target]');
    return base ? base.target : '';
  };
  const stayHere = (el, attr) => {
    const had = el.getAttribute(attr);
    el.setAttribute(attr, '_self');
    undo.push(() => (had === null ? el.removeAttribute(attr) : el.setAttribute(attr, had)));
  };
  const retargetForm = (form, submitter) => {
    const own = submitter && submitter.getAttribute('formtarget');
    if (own) {
      if (opensTab(own)) stayHere(submitter, 'formtarget');
    } else if (opensTab(form.getAttribute('target') || baseTarget())) {
      stayHere(form, 'target');
    }
  };

  const onClick = (event) => {
    const link = event.composedPath().find((n) => n instanceof Element && n.matches('a[href], area[href]'));
    if (link && opensTab(link.getAttribute('target') || baseTarget())) stayHere(link, 'target');
  };
  const onSubmit = (event) => {
    if (event.target instanceof HTMLFormElement) retargetForm(event.target, event.submitter);
  };
  const go = (url) => {
    let to = null;
    try {
      to = new URL(String(url), document.baseURI);
    } catch {
      return;
    }
    if (/^https?:$/.test(to.protocol)) window.location.assign(to.href);
  };
  // What the page gets for the window it "opened". Sending it somewhere sends
  // this tab there; writing into it, closing, printing or resizing it must not
  // touch the page Lexi is on.
  const openedWindow = () => {
    const bound = (obj, key) => (typeof obj[key] === 'function' ? obj[key].bind(obj) : obj[key]);
    const location = new Proxy({}, {
      get: (_t, key) => (key === 'assign' || key === 'replace' ? go : key === 'reload' ? () => {} : bound(window.location, key)),
      set: (_t, key, value) => {
        if (key === 'href') go(value);
        return true;
      },
    });
    const doc = new Proxy(document.implementation.createHTMLDocument(''), {
      get: (t, key) => (key === 'location' ? location : bound(t, key)),
      set: (t, key, value) => {
        if (key === 'location') go(value);
        else t[key] = value;
        return true;
      },
    });
    const win = {
      closed: false,
      opener: window,
      document: doc,
      get location() {
        return location;
      },
      set location(url) {
        go(url);
      },
      close() {
        win.closed = true;
      },
    };
    for (const name of [
      'focus', 'blur', 'print', 'stop', 'moveTo', 'moveBy', 'resizeTo', 'resizeBy', 'scrollTo', 'scrollBy',
      'postMessage', 'addEventListener', 'removeEventListener',
    ]) win[name] = () => {};
    return win;
  };
  const open = function (url, target, ...rest) {
    const elsewhere = target === undefined || target === null || target === '' || opensTab(target);
    let to = null;
    try {
      to = url ? new URL(String(url), document.baseURI) : null;
    } catch {
      to = null;
    }
    const blank = !to || to.href === 'about:blank';
    if (!elsewhere || (!blank && !/^https?:$/.test(to.protocol))) {
      return nativeOpen.call(window, url, target, ...rest);
    }
    if (!blank) go(to.href);
    return openedWindow();
  };
  const submit = function () {
    retargetForm(this, null);
    return nativeSubmit.call(this);
  };

  const stop = () => {
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('submit', onSubmit, true);
    if (window.open === open) window.open = nativeOpen;
    if (HTMLFormElement.prototype.submit === submit) HTMLFormElement.prototype.submit = nativeSubmit;
    for (const fn of undo.reverse()) fn();
    delete window[KEY];
  };
  const hold = () => {
    clearTimeout(timer);
    timer = setTimeout(stop, holdMs);
  };

  window.addEventListener('click', onClick, true);
  window.addEventListener('submit', onSubmit, true);
  window.open = open;
  HTMLFormElement.prototype.submit = submit;
  Object.defineProperty(window, KEY, { value: hold, configurable: true, enumerable: false });
  hold();
}

/** Until shortly after the next action, what the tab's page opens in a new
 * tab opens in this one. Best-effort: the action goes on without it. */
export async function keepInTab(tabId) {
  await chrome.scripting
    .executeScript({ target: { tabId }, world: 'MAIN', injectImmediately: true, func: openInThisTab, args: [HOLD_MS] })
    .catch(() => {});
}
