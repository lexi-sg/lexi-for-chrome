// src/sidepanel/context-line.js
//
// The context line above the composer (design spec section A): one quiet
// line saying what Lexi will read with the next message, a detail popover,
// and the caption under each sent user bubble (A3).
//
// It only renders. The state comes from page-capture.js chipContext() (the
// A6 contract); actions are callbacks the panel wires up:
//
//   createContextLine({ root, pop, live, actions }) -> {
//     render(ctx),        // ctx from chipContext(), or null (hide the line)
//     setChecking(bool),  // a probe is taking long: dim, never blank
//     setVisible(bool),   // signed out, session ended, history open: hide
//     setAllowPending(bool), setAllowDeclined(bool), announce(text),
//     closePopover(), state()
//   }
//   actions: { allow(btn), exclude(), include(), screenshot(), cancelShot() }
//   allow() must call chrome.permissions.request straight from the click.
//
// ES module, side panel context only.

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  camera: '<rect x="3" y="7" width="18" height="13" rx="2"/><circle cx="12" cy="13.5" r="3.2"/><path d="M9 7l1.2-2h3.6L15 7"/>',
};

function svgIcon(name, size = 14) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON_PATHS[name];
  return svg;
}

export { svgIcon };

const THIN_ACTION_CHARS = 200;

function fmt(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function words(n) {
  return `${fmt(n)} word${n === 1 ? '' : 's'}`;
}

function clampPct(p) {
  return Math.min(99, Math.max(1, Math.round(Number(p) || 0)));
}

/** Whether "Allow on this site" can be offered: Chrome can be asked for this
 * one site. On the store build Chrome hides a blocked tab's URL, so the scope
 * is usually 'all_sites' and the line says to click the Lexi icon instead. */
function canAllowSite(ctx) {
  return !!(ctx.canRequestAccess && ctx.accessScope === 'site' && ctx.host);
}

function thinInline(ctx) {
  return ctx.state === 'thin' && (ctx.textChars || 0) < THIN_ACTION_CHARS;
}

/** Lead text per state (spec A2). */
export function leadFor(ctx) {
  switch (ctx.state) {
    case 'page':
      return 'Reading';
    case 'selection':
      return ctx.selectionTrimmed
        ? `Reading ${fmt(ctx.selectionSentWords)} of ${fmt(ctx.selectionWords)} selected words`
        : `Reading selection (${words(ctx.selectionWords)})`;
    case 'partial':
      return `Partial: read ${clampPct(ctx.readPct)}% of a long page`;
    case 'pdf':
      return 'Reading PDF';
    case 'pdf-unreadable':
      return 'Can’t read this PDF yet';
    case 'thin':
      return 'Little text on this page';
    case 'blocked':
      return 'Can’t read this tab';
    case 'unavailable':
      return 'Can’t read this page';
    case 'off':
      return 'Not sending this page';
    case 'shot':
      return 'Screenshot of what’s on screen';
    default:
      return '';
  }
}

/** The muted text after the lead, or '' when the state shows none. */
function titleFor(ctx) {
  switch (ctx.state) {
    case 'page':
    case 'selection':
    case 'off':
      return ctx.title || ctx.host || '';
    case 'pdf': {
      const pages = ctx.pages ? ` (${ctx.pages} page${ctx.pages === 1 ? '' : 's'})` : '';
      return `${ctx.title || 'PDF'}${pages}`;
    }
    case 'thin':
      return thinInline(ctx) ? '' : ctx.title || '';
    case 'blocked':
      return canAllowSite(ctx) ? '' : 'Click the Lexi icon on the tab';
    default:
      return '';
  }
}

/** The popover sentence (spec A4). */
function sentenceFor(ctx) {
  switch (ctx.state) {
    case 'page':
      return 'Lexi will read this page with your next message.';
    case 'selection':
      return ctx.selectionTrimmed
        ? `Your selection is long. Lexi will read its first ${fmt(ctx.selectionSentWords)} words, plus the page for context. Select a shorter part to focus on it.`
        : 'Lexi will read the text you selected, plus the page for context.';
    case 'partial':
      return 'This page is too long to read in one go. Lexi read the start and the end. Select the part you need and Lexi will read that.';
    case 'pdf':
      return 'Lexi will read the text of this PDF.';
    case 'pdf-unreadable':
      return 'Lexi can’t read the text of this PDF. Screenshot & ask reads what is on screen.';
    case 'thin':
      return 'Lexi found very little text here. It may be an image or a scan. Screenshot & ask reads what is on screen.';
    case 'blocked':
      return canAllowSite(ctx)
        ? `Chrome has not given Lexi access to ${ctx.host}. Allow it once and Lexi can read pages on this site.`
        : 'Chrome has not given Lexi access to this tab. Click the Lexi icon in the toolbar while on the tab, and Lexi can read it.';
    case 'unavailable':
      if (ctx.reason === 'file_access') {
        return 'Lexi can’t read local files until “Allow access to file URLs” is on for Lexi in chrome://extensions.';
      }
      if (ctx.reason === 'error') return 'Lexi couldn’t read this page. Reload it and try again.';
      return 'Chrome does not let extensions read this kind of page.';
    case 'off':
      return 'Your next messages go to Lexi without this page.';
    default:
      return '';
  }
}

/** Popover buttons: [{label, action, primary}] (spec A4). */
function popActionsFor(ctx) {
  const out = [];
  if (ctx.state === 'blocked' && canAllowSite(ctx)) out.push({ label: 'Allow on this site', action: 'allow', primary: true });
  if (ctx.state === 'pdf-unreadable' || ctx.state === 'thin') {
    out.push({ label: 'Screenshot & ask', action: 'screenshot', primary: true });
  }
  if (ctx.state === 'off') out.push({ label: 'Include this page', action: 'include', primary: true });
  if (['page', 'selection', 'partial', 'pdf', 'thin'].includes(ctx.state)) {
    out.push({ label: 'Don’t send this page', action: 'exclude', primary: false });
  }
  return out;
}

/** The inline pill: {label, action, ariaLabel} | null. */
function inlineActionFor(ctx) {
  if (ctx.state === 'blocked' && canAllowSite(ctx)) return { label: 'Allow on this site', action: 'allow' };
  if (ctx.state === 'pdf-unreadable' || thinInline(ctx)) return { label: 'Screenshot & ask', action: 'screenshot' };
  if (ctx.state === 'off') return { label: 'Include', action: 'include', ariaLabel: 'Include this page again' };
  return null;
}

function hasToggle(state) {
  return ['page', 'selection', 'partial', 'pdf', 'thin', 'shot'].includes(state);
}

const WARN_STATES = new Set(['partial', 'pdf-unreadable', 'thin', 'blocked']);

/** What the live region says when the kind of state changes (spec A5). */
function announcementFor(prev, ctx) {
  if (!prev || prev.state === ctx.state) {
    if (ctx.state === 'selection' && prev && prev.selectionWords !== ctx.selectionWords) {
      return `Reading your selection, ${words(ctx.selectionWords)}.`;
    }
    return '';
  }
  if (prev.state === 'off') return 'This page will be sent again.';
  if (prev.state === 'blocked' && ctx.state !== 'unavailable') return 'Lexi can read this page now.';
  switch (ctx.state) {
    case 'blocked':
      return 'Lexi can’t read this tab.';
    case 'selection':
      return `Reading your selection, ${words(ctx.selectionWords)}.`;
    case 'partial':
      return `Lexi read ${clampPct(ctx.readPct)}% of this long page.`;
    case 'off':
      return 'This page will not be sent.';
    default:
      return '';
  }
}

/**
 * The caption under a sent user bubble (spec A3).
 * @param {object|null} capture - the PageCapture the message carried
 * @param {{shot?: boolean}} opts
 */
export function captionFor(capture, { shot = false } = {}) {
  if (shot) return 'With a screenshot';
  if (!capture || capture.excluded || !capture.ok) return 'Page not shared';
  if (capture.selection && capture.selection.words > 0) {
    const sel = capture.selection;
    return sel.trimmed
      ? `With part of your selection (${fmt(sel.sentWords)} of ${fmt(sel.words)} words)`
      : `With your selection (${words(sel.words)})`;
  }
  if (capture.kind === 'pdf') return 'With this PDF';
  if (capture.truncated) return `With ${clampPct(capture.percentRead)}% of this page`;
  return 'With this page';
}

export function createContextLine({ root, pop, live, actions }) {
  const main = root.querySelector('.lexi-ctx-main');
  const iconSlot = root.querySelector('.lexi-ctx-icon-slot');
  const leadEl = root.querySelector('.lexi-ctx-lead');
  const titleEl = root.querySelector('.lexi-ctx-title');
  const actionBtn = root.querySelector('.lexi-ctx-action');
  const toggleBtn = root.querySelector('.lexi-ctx-toggle');
  toggleBtn.replaceChildren(svgIcon('x', 12));

  let ctx = null;
  let visible = true;
  let allowPending = false;
  let allowDeclined = false;
  let selectionTimer = null;

  function run(action, btn) {
    if (action === 'allow') return actions.allow(btn);
    if (action === 'screenshot') return actions.screenshot();
    if (action === 'include') return actions.include();
    if (action === 'exclude') return actions.exclude();
    return undefined;
  }

  function announce(text) {
    if (!text || !live) return;
    // Re-set so the same sentence twice is still read out.
    live.textContent = '';
    setTimeout(() => {
      live.textContent = text;
    }, 50);
  }

  function drawIcon() {
    const s = ctx.state;
    let node;
    if (WARN_STATES.has(s)) {
      node = document.createElement('span');
      node.className = 'lexi-ctx-dot';
      node.setAttribute('aria-hidden', 'true');
    } else if (s === 'pdf') {
      node = svgIcon('file');
      node.classList.add('lexi-ctx-icon');
    } else if (s === 'shot') {
      node = svgIcon('camera');
      node.classList.add('lexi-ctx-icon');
    } else if (s === 'unavailable' || !ctx.favIconUrl) {
      node = svgIcon('globe');
      node.classList.add('lexi-ctx-icon', 'lexi-ctx-globe');
    } else {
      node = document.createElement('img');
      node.className = 'lexi-ctx-icon';
      node.width = 14;
      node.height = 14;
      node.alt = '';
      node.addEventListener('error', () => {
        const globe = svgIcon('globe');
        globe.classList.add('lexi-ctx-icon', 'lexi-ctx-globe');
        node.replaceWith(globe);
      });
      node.src = ctx.favIconUrl;
    }
    iconSlot.replaceChildren(node);
  }

  function draw() {
    root.hidden = !visible || !ctx || ctx.state === 'checking';
    if (!ctx || ctx.state === 'checking') return;
    root.dataset.state = ctx.state;
    drawIcon();
    leadEl.textContent = leadFor(ctx);
    const title = titleFor(ctx);
    titleEl.textContent = title;
    titleEl.hidden = !title;
    main.title = [leadFor(ctx), ctx.title].filter(Boolean).join(': ');
    main.disabled = ctx.state === 'shot';

    const inline = inlineActionFor(ctx);
    actionBtn.hidden = !inline;
    if (inline) {
      actionBtn.dataset.action = inline.action;
      const pending = inline.action === 'allow' && allowPending;
      actionBtn.textContent = pending ? 'Allowing…' : inline.label;
      actionBtn.disabled = pending;
      if (inline.ariaLabel) actionBtn.setAttribute('aria-label', inline.ariaLabel);
      else actionBtn.removeAttribute('aria-label');
    }

    toggleBtn.hidden = !hasToggle(ctx.state);
    toggleBtn.setAttribute('aria-label', ctx.state === 'shot' ? 'Cancel screenshot' : 'Don’t send this page');
    if (!pop.hidden) drawPopover();
  }

  function drawPopover() {
    pop.replaceChildren();
    const t = document.createElement('div');
    t.className = 'lexi-pop-title';
    t.textContent = ctx.title || leadFor(ctx);
    pop.appendChild(t);
    if (ctx.host) {
      const h = document.createElement('div');
      h.className = 'lexi-pop-host';
      h.textContent = ctx.host;
      pop.appendChild(h);
    }
    const b = document.createElement('div');
    b.className = 'lexi-pop-body';
    b.textContent = sentenceFor(ctx);
    pop.appendChild(b);
    if (ctx.state === 'blocked' && allowDeclined) {
      const d = document.createElement('div');
      d.className = 'lexi-pop-body';
      d.dataset.declined = 'true';
      d.textContent = 'Access was not given. You can still send your message without the page.';
      pop.appendChild(d);
    }
    const list = popActionsFor(ctx);
    if (list.length) {
      const row = document.createElement('div');
      row.className = 'lexi-pop-actions';
      for (const a of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = a.primary ? 'lexi-ask-btn lexi-ask-primary' : 'lexi-ask-btn';
        btn.dataset.action = a.action;
        const pending = a.action === 'allow' && allowPending;
        btn.textContent = pending ? 'Allowing…' : a.label;
        btn.disabled = pending;
        btn.addEventListener('click', () => {
          // Allow runs before anything else: Chrome needs the click.
          const r = run(a.action, btn);
          closePopover({ focus: a.action !== 'exclude' && a.action !== 'include' });
          return r;
        });
        row.appendChild(btn);
      }
      pop.appendChild(row);
    }
  }

  function openPopover() {
    if (!ctx || ctx.state === 'checking' || ctx.state === 'shot') return;
    drawPopover();
    pop.hidden = false;
    main.setAttribute('aria-expanded', 'true');
    const first = pop.querySelector('button:not([disabled])');
    if (first) first.focus();
    else {
      pop.tabIndex = -1;
      pop.focus();
    }
  }

  function closePopover({ focus = true } = {}) {
    if (pop.hidden) return;
    pop.hidden = true;
    main.setAttribute('aria-expanded', 'false');
    if (focus && !root.hidden) main.focus();
  }

  main.addEventListener('click', () => {
    if (pop.hidden) openPopover();
    else closePopover();
  });

  actionBtn.addEventListener('click', () => {
    const action = actionBtn.dataset.action;
    run(action, actionBtn);
    if (action === 'include') {
      // Focus goes back to the toggle once the line is redrawn (spec A5).
      requestAnimationFrame(() => {
        if (!toggleBtn.hidden) toggleBtn.focus();
      });
    }
  });

  toggleBtn.addEventListener('click', () => {
    if (ctx && ctx.state === 'shot') {
      actions.cancelShot();
      return;
    }
    actions.exclude();
    requestAnimationFrame(() => {
      if (!actionBtn.hidden) actionBtn.focus();
    });
  });

  pop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePopover();
      return;
    }
    if (e.key === 'Tab') {
      const items = [...pop.querySelectorAll('button:not([disabled])')];
      if (!items.length) {
        e.preventDefault();
        return;
      }
      const i = items.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) {
        e.preventDefault();
        items[items.length - 1].focus();
      } else if (!e.shiftKey && i === items.length - 1) {
        e.preventDefault();
        items[0].focus();
      }
    }
  });

  document.addEventListener('mousedown', (e) => {
    if (pop.hidden) return;
    if (pop.contains(e.target) || main.contains(e.target)) return;
    closePopover({ focus: false });
  });

  return {
    render(next) {
      const prev = ctx;
      ctx = next;
      if (next && prev && next.state !== prev.state) {
        if (next.state !== 'blocked') allowDeclined = false;
      }
      draw();
      if (!next || next.state === 'checking') return;
      const text = announcementFor(prev, next);
      if (!text) return;
      clearTimeout(selectionTimer);
      if (next.state === 'selection') {
        // Wait until the user stops dragging (spec A5).
        selectionTimer = setTimeout(() => announce(text), 800);
      } else {
        announce(text);
      }
    },
    setChecking(on) {
      root.classList.toggle('is-checking', !!on);
    },
    setVisible(on) {
      visible = !!on;
      if (!visible) closePopover({ focus: false });
      draw();
    },
    setAllowPending(on) {
      allowPending = !!on;
      if (ctx) draw();
    },
    setAllowDeclined(on) {
      allowDeclined = !!on;
      if (ctx) draw();
    },
    announce,
    closePopover,
    state: () => (ctx && visible && !root.hidden ? ctx.state : null),
  };
}
