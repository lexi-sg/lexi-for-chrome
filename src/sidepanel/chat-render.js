// src/sidepanel/chat-render.js
//
// Streaming-safe renderer for the #messages log. Buffers incoming SSE text
// deltas and flushes on requestAnimationFrame so a burst of small deltas (or
// a stall/mid-word blink) never causes visible jank — the "blink/burst/
// stall" problem from brief 5.
//
// Renders a minimal, SAFE markdown subset (headings, bold/italic, unordered/
// ordered lists, fenced code blocks, inline code, tables, links, rules, bare
// URLs, source markers) by building DOM nodes directly / via textContent. Raw
// model (or page-derived) text is NEVER passed through innerHTML — this is
// the XSS boundary between untrusted page content that may have leaked into
// an answer and the panel DOM.
//
// Once an answer has finished (finalize), it gains the parts that hold state:
// the table bar (Copy table, Show all rows), the Sources list, document cards
// in their final state and the Copy row.
//
// ES module — imported by sidepanel.js only.

// Severity labels in "Flag risky terms" answers. A label leads the line
// ("**HIGH:** ...", "[MEDIUM] ...", "\u{1F534} HIGH: ...", "**HIGH** **Title** ...")
// or follows its title ("**Auto-renewal** (HIGH): ...", "**Indemnity (MEDIUM)**",
// "Auto-renewal (HIGH): ..."). See parseSeverity().
const SEV = '(HIGH|MEDIUM|MED|LOW)';
const SEV_SUFFIX = '(?:\\s+(?:risk|severity|priority))?';
const SEV_EMOJI = '(?:[\u{1F534}\u{1F7E0}\u{1F7E1}\u{1F7E2}\u{26AA}\u{26A0}\u{2757}\u{1F53A}]\\uFE0F?\\s*)?';
const SEV_SEP = '[:.|\\-\\u2013\\u2014]';
const SEVERITY_LEAD_RE = new RegExp(
  `^\\s*(${SEV_EMOJI})([*_]{0,3})([\\[(]?)${SEV}${SEV_SUFFIX}\\b([\\])]?)([*_]{0,3})(?:\\s*(${SEV_SEP})([*_]{0,3}))?\\s*`,
  'iu'
);
// "**Title (HIGH)**" and "**Title** (HIGH)", then an optional separator.
const SEVERITY_IN_BOLD_RE = new RegExp(
  `^\\s*${SEV_EMOJI}(\\*\\*|__)(.+?)\\s*[\\[(]${SEV}${SEV_SUFFIX}[\\])]\\s*\\1\\s*(?:${SEV_SEP}\\s*)?(.*)$`,
  'iu'
);
const SEVERITY_AFTER_BOLD_RE = new RegExp(
  `^\\s*${SEV_EMOJI}(\\*\\*|__)(.+?)\\1\\s*(?:[\\[(]${SEV}${SEV_SUFFIX}[\\])]|${SEV_SEP}\\s*(HIGH|MEDIUM|MED|LOW)\\b)\\s*(?:${SEV_SEP}\\s*)?(.*)$`,
  'u'
);
// "Auto-renewal (HIGH): ..." with no emphasis: upper-case labels only.
const SEVERITY_AFTER_PLAIN_RE = new RegExp(
  `^\\s*${SEV_EMOJI}([^*_()\\[\\]\\n]{1,80}?)\\s*[\\[(]${SEV}${SEV_SUFFIX}[\\])]\\s*${SEV_SEP}\\s*(.*)$`,
  'u'
);

function severityLevel(word) {
  if (/^high$/i.test(word)) return 'high';
  if (/^low$/i.test(word)) return 'low';
  return 'med';
}

/**
 * Finds a severity label in a paragraph, list item or heading.
 * @param {string} text
 * @returns {{severity: 'high'|'med'|'low', title: string|null, rest: string}|null}
 *   `title` is set when the label followed a title (shown in bold); `rest` is
 *   the markdown after the label, with any emphasis the label opened carried
 *   over to it (so "**HIGH: Unlimited liability**" leaves a bold title, not a
 *   stray "**").
 */
export function parseSeverity(text) {
  if (typeof text !== 'string' || !text) return null;
  let m = SEVERITY_IN_BOLD_RE.exec(text);
  if (m && !m[2].includes(m[1])) {
    return { severity: severityLevel(m[3]), title: m[2].trim(), rest: m[4].trim() };
  }
  m = SEVERITY_AFTER_BOLD_RE.exec(text);
  if (m && (m[3] || m[4]) && !/[*_]/.test(m[2])) {
    const word = m[3] || m[4];
    // A label in brackets may be any case; one after a dash only in capitals.
    if (m[3] || word === word.toUpperCase()) {
      return { severity: severityLevel(word), title: m[2].trim(), rest: m[5].trim() };
    }
  }
  m = SEVERITY_AFTER_PLAIN_RE.exec(text);
  if (m) return { severity: severityLevel(m[2]), title: m[1].trim(), rest: m[3].trim() };

  m = SEVERITY_LEAD_RE.exec(text);
  if (!m) return null;
  const [whole, emoji, lead, open, word, close, trail1, sep, trail2 = ''] = m;
  // "Low interest rates..." is a sentence, not a label: a label is in
  // capitals, wrapped (emphasis, brackets), after an emoji, or followed by a
  // separator or "risk".
  const marked =
    word === word.toUpperCase() || !!emoji.trim() || !!lead || !!open || !!sep || /\s(?:risk|severity|priority)\b/i.test(whole);
  if (!marked) return null;
  // "High Court ..." is a court, never a label; nor is a bare capital word
  // that opens an all-capitals line ("HIGH COURT OF JUDICATURE").
  const after = text.slice(whole.length);
  const afterWord = text.slice(whole.indexOf(word) + word.length).replace(/^[*_\])\s]+/, '');
  if (/^court\b/i.test(afterWord)) return null;
  const bare = !emoji.trim() && !lead && !open && !sep;
  if (bare && /^[A-Z]{2,}\b/.test(after)) return null;
  if (!!open !== !!close && !lead) return null;
  // Emphasis opened before the label and not closed right after it runs on
  // over the title: carry it over. Closers beyond that go back to the text.
  let rest = text.slice(whole.length);
  const need = Math.max(lead.length - trail1.length, 0);
  if (trail2.length > need) rest = `${trail2.slice(need)}${rest}`;
  const missing = need - Math.min(trail2.length, need);
  if (missing > 0) {
    const opener = lead.slice(0, missing);
    // Only when the text really closes it later; else it would show literally.
    if (rest.includes(opener)) rest = `${opener}${rest}`;
  }
  return { severity: severityLevel(word), title: null, rest: rest.trim() };
}

const SEVERITY_LABELS = { high: 'High', med: 'Medium', low: 'Low' };

/** The small coloured "HIGH" / "MEDIUM" / "LOW" tag. */
function severityTag(severity) {
  const tag = document.createElement('span');
  tag.className = `lexi-risk-tag lexi-risk-tag-${severity}`;
  tag.textContent = SEVERITY_LABELS[severity];
  return tag;
}

// ---------------------------------------------------------------------------
// Icons: fixed inline SVG paths (never model text), 24px grid, stroked.
// ---------------------------------------------------------------------------
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  copy: [['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }], ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }]],
  check: [['path', { d: 'M20 6 9 17l-5-5' }]],
  x: [['path', { d: 'M18 6 6 18M6 6l12 12' }]],
  out: [['path', { d: 'M7 17 17 7M8 7h9v9' }]],
  file: [['path', { d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }], ['path', { d: 'M14 3v5h5' }]],
};

/** @returns {SVGSVGElement} */
export function svgIcon(name, size = 14) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.75',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, String(v));
  }
  for (const [tag, attrs] of ICONS[name] || []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.appendChild(node);
  }
  return svg;
}

// ---------------------------------------------------------------------------
// Copy buttons and the clipboard
// ---------------------------------------------------------------------------
const COPY_FEEDBACK_MS = 1600;

/** A quiet text button with an icon ("Copy", "Copy table"). */
function ghostButton(label, className) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `lexi-ghost-btn ${className}`;
  const text = document.createElement('span');
  text.setAttribute('aria-live', 'polite');
  text.textContent = label;
  btn.append(svgIcon('copy'), text);
  btn.dataset.label = label;
  return btn;
}

/** Writes both flavours at once, so a paste into Word/Outlook keeps the
 *  formatting and a paste into a plain field gets clean text. */
async function writeClipboard(html, text) {
  if (typeof ClipboardItem === 'function' && navigator.clipboard && navigator.clipboard.write) {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      }),
    ]);
    return;
  }
  await navigator.clipboard.writeText(text);
}

/** Runs a copy and shows "Copied" (or "Copy failed") on the button for a moment. */
async function copyWithFeedback(btn, build) {
  const label = btn.querySelector('span');
  clearTimeout(btn._lexiRevert);
  let ok = true;
  try {
    const { html, text } = build();
    await writeClipboard(html, text);
  } catch {
    ok = false;
  }
  btn.replaceChild(svgIcon(ok ? 'check' : 'x'), btn.firstChild);
  label.textContent = ok ? 'Copied' : 'Copy failed';
  btn.classList.toggle('is-done', ok);
  btn.classList.toggle('is-failed', !ok);
  btn._lexiRevert = setTimeout(() => {
    btn.replaceChild(svgIcon('copy'), btn.firstChild);
    label.textContent = btn.dataset.label;
    btn.classList.remove('is-done', 'is-failed');
  }, COPY_FEEDBACK_MS);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** A marker as copied text: "[1]", with one space before the first marker of
 *  a run that follows a word, so "footing[1][2]." pastes as "footing [1][2]." */
function citeText(cite) {
  const run = cite.parentNode;
  const first = run && run.classList && run.classList.contains('lexi-cite-run') && run.querySelector('.lexi-cite') === cite;
  const lead = first && (cite.previousSibling || run.previousSibling) ? ' ' : '';
  return `${lead}[${cite.textContent}]`;
}

/** A node's text as it should be copied: source markers as "[1]", the
 *  "Row 3" stand-in for an empty first cell left out. */
function plainText(node) {
  let out = '';
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) out += child.nodeValue;
    else if (child.nodeType === Node.ELEMENT_NODE) {
      if (child.classList.contains('lexi-cite')) out += citeText(child);
      else if (child.classList.contains('lexi-row-ph')) continue;
      else out += plainText(child);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sources: what the stream says an answer drew on, and the [WS1] markers.
// ---------------------------------------------------------------------------

// A source tag in the answer text: "[WS1]", "[CL12]", "[KB3]", and the same
// with a pinpoint after a comma ("[CL7, at para 13]"). The key is the
// letters + number; the pinpoint is kept for the marker's tooltip.
const CITE_TAG = String.raw`\[[A-Z]{1,5}\d{1,4}(?:,[^\]\n]{1,60})?\]`;
const CITE_TAG_RE = new RegExp(CITE_TAG, 'g');
const CITE_PARTS = /^\[([A-Z]{1,5}\d{1,4})(?:,\s*([^\]]*?))?\s*\]$/;

// What a non-web source is, by the backend's citation type (or tag prefix).
const SOURCE_KINDS = {
  cl: 'Case law',
  kb: 'Your documents',
  qd: 'Your documents',
  pr: 'Your documents',
  dc: 'Your documents',
  uf: 'Uploaded file',
  mt: 'Meeting',
};

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Normalizes a source list into `{ tag, url, title, host, kind }`. Takes the
 * backend's citation entries (`{marker, type, title|case_name|document_name,
 * url}`) and web-search results (`{id, title, url}`).
 * @param {Array<object>} list
 */
export function normalizeSources(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const tag = String(item.marker || item.id || item.tag || '').replace(/^\[|\]$/g, '').trim().toUpperCase();
    if (!/^[A-Z]{1,5}\d{1,4}$/.test(tag)) continue;
    const type = String(item.type || tag.replace(/\d+$/, '')).toLowerCase();
    const urlRaw = item.url_retired ? '' : item.url || item.link || '';
    const url = /^https?:\/\//i.test(urlRaw) ? urlRaw : '';
    const host = url ? hostOf(url) : '';
    const title = String(item.title || item.case_name || item.document_name || host || 'Source').trim();
    const kind = url ? '' : SOURCE_KINDS[type] || (type === 'ws' ? 'Web' : '');
    out.push({ tag, url, title, host, kind });
  }
  return out;
}

/**
 * The sources one tool call (or a snapshot block) carries: its citation
 * entries first, then its web results to fill any gap.
 * @param {object} final - a block_stop `final` payload or a snapshot block.
 */
export function collectSources(final) {
  if (!final || typeof final !== 'object') return [];
  const lookup = Array.isArray(final.citations_lookup) ? final.citations_lookup : [];
  const result = final.result && typeof final.result === 'object' ? final.result : {};
  const web = Array.isArray(result.sources) ? result.sources : [];
  return [...lookup, ...web];
}

/** One render's numbering of the source markers: 1..n in the order they
 *  first appear, not the server's tag numbers. */
function createCiteState(sourceMap) {
  return { sources: sourceMap, order: [], byTag: new Map() };
}

/** The number a marker shows, or null when the bracket is not a source tag. */
function citeFor(state, tag) {
  if (!state || !tag) return null;
  const src = state.sources.get(tag) || null;
  // Without a source list only web-search tags are markers, so "[2020]" or a
  // stray "[S1]" stays as the model wrote it.
  if (!src && !/^WS\d+$/.test(tag)) return null;
  let entry = state.byTag.get(tag);
  if (!entry) {
    entry = { n: state.order.length + 1, tag, src };
    state.byTag.set(tag, entry);
    state.order.push(entry);
  }
  return entry;
}

/** Replaces the source markers in markdown with "[1]" for a plain-text copy,
 *  written as the panel shows a run: "footing [1][2]." (one space before the
 *  run, none inside it or before the punctuation after it). */
function numberMarkers(text, state) {
  let out = '';
  let at = 0;
  let inRun = false;
  for (const m of text.matchAll(CITE_TAG_RE)) {
    const parts = CITE_PARTS.exec(m[0]);
    const entry = state && parts && state.byTag.get(parts[1]);
    let gap = text.slice(at, m.index);
    if (!entry) {
      out += gap + m[0];
      inRun = false;
    } else {
      if (inRun && /^[ \t]*$/.test(gap)) gap = '';
      else if (inRun) gap = gap.replace(/^\s+(?=[.,;:!?)\]])/, '');
      if (!inRun || gap) {
        gap = gap.replace(/[ \t]+$/, '');
        if (gap && !/[\s([]$/.test(gap)) gap += ' ';
        else if (!gap && /\S$/.test(out)) gap = ' ';
      }
      out += gap + `[${entry.n}]`;
      inRun = true;
    }
    at = m.index + m[0].length;
  }
  let rest = text.slice(at);
  if (inRun) rest = rest.replace(/^\s+(?=[.,;:!?)\]])/, '');
  return out + rest;
}

/**
 * @param {HTMLElement} containerEl - the #messages log element deltas/
 *   messages are appended into.
 * @param {{ chatLink?: () => (string|null) }} [options] - `chatLink` gives the
 *   open chat's page in the Lexi web app, for "Open this chat in Lexi".
 * @returns {{
 *   appendUser: (text: string) => HTMLElement,
 *   startAssistant: () => AssistantHandle,
 *   appendSystemNote: (text: string) => HTMLElement,
 *   appendOpenInLexi: (url: string, opts?: { complete?: boolean }) => HTMLElement|null,
 * }}
 */
export function createRenderer(containerEl, options = {}) {
  const chatLink = () => {
    try {
      const url = options.chatLink ? options.chatLink() : null;
      return url && /^https?:\/\//i.test(url) ? url : null;
    } catch {
      return null;
    }
  };

  /**
   * @param {string} text
   */
  function appendUser(text) {
    const el = document.createElement('div');
    el.className = 'lexi-msg lexi-msg-user';
    el.textContent = text;
    containerEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  /**
   * A small informational aside rendered inline in the log (e.g. an
   * injection-guard flag, or "Enable agent actions" system notices).
   * @param {string} text
   */
  function appendSystemNote(text) {
    const el = document.createElement('div');
    el.className = 'lexi-msg lexi-note';
    el.textContent = text;
    containerEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  /**
   * The one closing block of a reopened chat: "Open this chat in Lexi", with a
   * line saying documents and sources are there unless the chat came back
   * with all of them (`complete`).
   * @param {string} url
   * @param {{ complete?: boolean }} [opts]
   */
  function appendOpenInLexi(url, opts = {}) {
    const link = openInLexiLink(url);
    if (!link) return null;
    const end = document.createElement('div');
    end.className = 'lexi-reopen-end';
    if (!opts.complete) {
      const text = document.createElement('span');
      text.className = 'lexi-reopen-text';
      text.textContent = 'Documents and sources for this chat are in Lexi.';
      end.appendChild(text);
    }
    end.appendChild(link);
    containerEl.appendChild(end);
    scrollToBottom();
    return end;
  }

  /**
   * Starts a new streaming assistant message. Returns a handle the caller
   * feeds deltas into and finalizes when the stream ends.
   * @returns {AssistantHandle}
   */
  function startAssistant() {
    for (const old of containerEl.querySelectorAll('.lexi-msg-assistant.is-latest')) {
      old.classList.remove('is-latest');
    }
    const root = document.createElement('div');
    root.className = 'lexi-msg lexi-msg-assistant';
    containerEl.appendChild(root);

    const body = document.createElement('div');
    body.className = 'lexi-msg-body';
    root.appendChild(body);

    const caret = document.createElement('span');
    caret.className = 'lexi-caret';
    body.appendChild(caret);

    let raw = '';
    let rafHandle = null;
    let finalized = false;
    let tokensSavedCount = 0;

    // Product-chat (v2 block-SSE) affordance state. Lazily created so the BYOK
    // chat/agent path (which only ever calls pushDelta/finalize) is unchanged.
    let thinkingLine = null; // the "Thinking" row
    let toolSteps = null; // one collapsed line for all of the turn's tool calls
    const toolCards = new Map(); // tool block id -> its row in the steps list
    let artifactsWrap = null; // document cards, under the answer
    const artifacts = []; // { key, title, link, state, el }
    let statusLine = null; // single self-replacing ephemeral status line

    // The turn's sources (tag -> source) and the last render's numbering.
    const sourceMap = new Map();
    let sourcesSupplied = false;
    let cites = createCiteState(sourceMap);
    // Set at finalize: the answer has markers but no source data to list.
    let missingSources = false;

    function render(final) {
      cites = createCiteState(sourceMap);
      renderMarkdown(body, final ? raw : streamingText(raw), { cites, final, width: body.clientWidth });
    }

    /** The caret sits at the end of the text (inside its last block), so a
     *  card or status line under the body never leaves it on a line of its
     *  own. After a table or code block it is left out for that frame. */
    function placeCaret() {
      let target = body;
      while (target.lastElementChild && /^(UL|OL|BLOCKQUOTE|LI)$/.test(target.lastElementChild.tagName)) {
        target = target.lastElementChild;
      }
      const last = target.lastElementChild;
      if (last && (last.matches('.lexi-table, pre, hr') || last.tagName === 'DIV')) {
        caret.remove();
        return;
      }
      if (last && /^(P|H[1-6])$/.test(last.tagName)) target = last;
      target.appendChild(caret);
    }

    // While a link in the answer is pressed, the streaming re-render waits:
    // replacing the node between mousedown and mouseup turns the click into
    // a click on the answer body, so the link would never open.
    let linkPressed = false;
    let flushHeld = false;
    let pressTimer = null;
    function releaseLinkPress() {
      if (!linkPressed) return;
      linkPressed = false;
      clearTimeout(pressTimer);
      document.removeEventListener('pointerup', releaseLinkPress, true);
      document.removeEventListener('pointercancel', releaseLinkPress, true);
      if (!flushHeld) return;
      flushHeld = false;
      // After the click that follows this pointerup has been dispatched.
      setTimeout(scheduleFlush, 0);
    }
    body.addEventListener('pointerdown', (e) => {
      if (finalized || linkPressed) return;
      if (!(e.target instanceof Element) || !e.target.closest('a[href]')) return;
      linkPressed = true;
      document.addEventListener('pointerup', releaseLinkPress, true);
      document.addEventListener('pointercancel', releaseLinkPress, true);
      // A press that never ends (pointer lost) does not freeze the answer.
      pressTimer = setTimeout(releaseLinkPress, 2000);
    });

    function flush() {
      rafHandle = null;
      if (linkPressed && !finalized) {
        flushHeld = true;
        return;
      }
      render(false);
      placeCaret();
      scrollToBottom();
    }

    /** The turn's tool calls as a single line ("Browser Read Page…", then
     *  "Used 4 tools") that opens to list them, one short row each. */
    function ensureToolSteps() {
      if (!toolSteps) {
        toolSteps = document.createElement('details');
        toolSteps.className = 'lexi-tool-steps';
        const summary = document.createElement('summary');
        const dot = document.createElement('span');
        dot.className = 'lexi-tool-steps-dot';
        const label = document.createElement('span');
        label.className = 'lexi-tool-steps-label';
        summary.append(dot, label);
        const list = document.createElement('div');
        list.className = 'lexi-tool-list';
        toolSteps.append(summary, list);
        root.insertBefore(toolSteps, body);
      }
      return toolSteps;
    }

    function updateToolSummary() {
      if (!toolSteps) return;
      const cards = [...toolCards.values()];
      const running = cards.filter((c) => c.dataset.status === 'running');
      const failed = cards.filter((c) => c.dataset.status === 'error').length;
      let label;
      if (running.length) {
        label = `${running[running.length - 1].querySelector('.lexi-tool-name').textContent}…`;
      } else {
        label = `Used ${cards.length} tool${cards.length === 1 ? '' : 's'}`;
        if (failed) label += ` · ${failed} failed`;
      }
      toolSteps.querySelector('.lexi-tool-steps-label').textContent = label;
      toolSteps.classList.toggle('lexi-tool-steps-running', running.length > 0);
      toolSteps.classList.toggle('lexi-tool-error', failed > 0);
    }

    function setToolStatus(card, status) {
      const state = status === 'error' ? 'error' : status === 'running' ? 'running' : 'done';
      card.dataset.status = state;
      card.querySelector('.lexi-tool-status').textContent =
        state === 'error' ? '✕' : state === 'done' ? '✓' : '';
      card.classList.toggle('lexi-tool-error', state === 'error');
      updateToolSummary();
    }

    /** Document cards sit under the answer (its text says "the card below"). */
    function ensureArtifactsWrap() {
      if (!artifactsWrap) {
        artifactsWrap = document.createElement('div');
        artifactsWrap.className = 'lexi-artifact-cards';
        body.after(artifactsWrap);
      }
      return artifactsWrap;
    }

    function drawArtifact(art) {
      const next = renderArtifactCard(art);
      if (art.el) art.el.replaceWith(next);
      else ensureArtifactsWrap().appendChild(next);
      art.el = next;
    }

    function scheduleFlush() {
      if (rafHandle !== null || finalized) return;
      rafHandle = requestAnimationFrame(flush);
    }

    /** The Sources list under the answer (and under its document cards). */
    function renderSources(reopened) {
      const cited = cites.order;
      let items;
      if (cited.length) items = cited.map((e) => ({ n: e.n, src: e.src }));
      else if (sourcesSupplied && sourceMap.size) items = [...sourceMap.values()].map((src, i) => ({ n: i + 1, src }));
      else return null;

      if (!items.some((it) => it.src)) {
        missingSources = true;
        // A reopened chat says it once, in the block at its end.
        if (reopened) return null;
        // Markers but no source data: point to the chat in Lexi instead.
        const link = chatLink();
        const line = document.createElement('div');
        line.className = 'lexi-sources lexi-sources-fallback';
        line.append(document.createTextNode('Sources for this answer are in Lexi.'));
        const a = link && openInLexiLink(link);
        if (a) line.append(' ', a);
        return line;
      }

      const details = document.createElement('details');
      details.className = 'lexi-sources';
      details.open = items.length <= 3;
      const summary = document.createElement('summary');
      const count = document.createElement('span');
      count.className = 'lexi-sources-n';
      count.textContent = String(items.length);
      summary.append(document.createTextNode('Sources'), count);
      const ol = document.createElement('ol');
      for (const { n, src } of items) {
        const li = document.createElement('li');
        const num = document.createElement('span');
        num.className = 'lexi-src-n';
        num.textContent = String(n);
        let title;
        if (src && src.url) {
          title = document.createElement('a');
          title.href = src.url;
          title.target = '_blank';
          title.rel = 'noopener noreferrer';
        } else {
          title = document.createElement('span');
        }
        title.className = 'lexi-src-title';
        title.textContent = (src && src.title) || 'Web source';
        if (src && src.url) title.title = src.url;
        const host = document.createElement('span');
        host.className = 'lexi-src-host';
        host.textContent = (src && (src.host || src.kind)) || '';
        li.append(num, title, host);
        ol.appendChild(li);
      }
      details.append(summary, ol);
      return details;
    }

    /** What "Copy" puts on the clipboard: the answer as rich text and as
     *  markdown, markers as [1], with the sources listed at the end. */
    function buildAnswerCopy() {
      const clone = body.cloneNode(true);
      const marks = [...clone.querySelectorAll('.lexi-cite')].map((n) => [n, citeText(n)]);
      for (const [n, label] of marks) n.replaceWith(label);
      for (const run of clone.querySelectorAll('.lexi-cite-run')) run.replaceWith(...run.childNodes);
      for (const n of clone.querySelectorAll('.lexi-table-bar, .lexi-table-more, .lexi-row-ph')) n.remove();
      for (const n of clone.querySelectorAll('*')) {
        for (const attr of [...n.attributes]) {
          // Links keep their href, and list items their number (a list that
          // goes on after a paragraph pastes as 3, 4, not 1, 2).
          const keep = (n.tagName === 'A' && attr.name === 'href') || (n.tagName === 'LI' && attr.name === 'value');
          if (!keep) n.removeAttribute(attr.name);
        }
      }
      let html = clone.innerHTML;
      let text = numberMarkers(raw.trim(), cites);
      const listed = cites.order.filter((e) => e.src);
      if (listed.length) {
        html += '<p><strong>Sources</strong></p><ol>';
        text += '\n\nSources\n';
        for (const { n, src } of listed) {
          const label = escapeHtml(src.title);
          html += src.url ? `<li><a href="${escapeHtml(src.url)}">${label}</a></li>` : `<li>${label}</li>`;
          text += `${n}. ${src.title}${src.url ? ` (${src.url})` : ''}\n`;
        }
        html += '</ol>';
        text = text.trimEnd();
      }
      return { html, text };
    }

    function renderActions() {
      const row = document.createElement('div');
      row.className = 'lexi-msg-actions';
      const copy = ghostButton('Copy', 'lexi-copy-answer');
      copy.setAttribute('aria-label', 'Copy answer');
      copy.addEventListener('click', () => copyWithFeedback(copy, buildAnswerCopy));
      row.appendChild(copy);
      return row;
    }

    return {
      /**
       * @param {string} delta - incremental text_delta content from the SSE
       *   stream.
       */
      pushDelta(delta) {
        if (finalized || !delta) return;
        raw += delta;
        scheduleFlush();
      },

      /**
       * Replaces the answer text so far (a reconnect's snapshot, or the saved
       * answer once a dropped stream's turn has ended).
       * @param {string} text
       */
      replaceText(text) {
        if (finalized || typeof text !== 'string') return;
        raw = text;
        scheduleFlush();
      },

      /**
       * Records tokens saved by an image-history-trim (per the token-
       * budgeting design) so a tiny cost-hint slot can render it.
       * @param {number} count
       */
      addTokensSaved(count) {
        tokensSavedCount += Number(count) || 0;
        renderTokensSavedSlot(root, tokensSavedCount);
      },

      /**
       * Renders an inline image bubble (used by "Screenshot & ask") above
       * the streamed text.
       * @param {string} dataUrl - a `data:image/...;base64,...` URL.
       */
      appendImage(dataUrl) {
        const img = document.createElement('img');
        img.className = 'lexi-msg-image';
        img.src = dataUrl;
        img.alt = 'Captured screenshot';
        root.insertBefore(img, body);
        scrollToBottom();
      },

      // ---- Product-chat (v2 block) affordances -----------------------------

      /** Shows a "Thinking" row, never the model's reasoning text (as the web
       *  app's ThinkingBlock does). */
      pushThinking(delta) {
        if (finalized || !delta) return;
        if (!thinkingLine) {
          thinkingLine = document.createElement('div');
          thinkingLine.className = 'lexi-thinking-line';
          const icon = document.createElement('span');
          icon.className = 'lexi-thinking-icon';
          icon.textContent = '◷';
          const text = document.createElement('span');
          text.className = 'lexi-thinking-text';
          text.textContent = 'Thinking';
          thinkingLine.append(icon, text);
          root.insertBefore(thinkingLine, body);
          scrollToBottom();
        }
      },

      /** Settles the thinking row: dims it. */
      settleThinking() {
        if (thinkingLine) thinkingLine.classList.add('lexi-thinking-settled');
      },

      /** Adds (or updates) a tool call's row, keyed by the block's tool id. */
      openTool(id, name, status = 'running') {
        const list = ensureToolSteps().querySelector('.lexi-tool-list');
        let card = toolCards.get(id);
        if (!card) {
          card = document.createElement('div');
          card.className = 'lexi-tool-card';
          const statusEl = document.createElement('span');
          statusEl.className = 'lexi-tool-status';
          const nameEl = document.createElement('span');
          nameEl.className = 'lexi-tool-name';
          card.append(statusEl, nameEl);
          list.appendChild(card);
          toolCards.set(id, card);
        }
        card.querySelector('.lexi-tool-name').textContent = prettyToolName(name);
        setToolStatus(card, status);
        scrollToBottom();
      },

      /** Finalizes a tool call's status from a block_stop `final` payload. */
      settleTool(id, status) {
        const card = toolCards.get(id);
        if (!card) return;
        setToolStatus(card, status === 'error' ? 'error' : 'done');
      },

      /**
       * A document card under the answer. Live: it shows "Drafting…" until
       * the turn ends. A reopened chat passes `state: 'ready'`.
       * @param {string} title
       * @param {string|null} [deepLink]
       * @param {{ key?: any, kind?: string, state?: 'drafting'|'ready'|'failed' }} [opts]
       *   `kind` is the backend's artifact kind (docx, xlsx, pptx, pdf, html_doc…).
       */
      openArtifact(title, deepLink, opts = {}) {
        const art = {
          key: opts.key ?? artifacts.length,
          title: title || 'Document',
          link: deepLink && /^https?:\/\//i.test(deepLink) ? deepLink : null,
          state: opts.state || (finalized ? 'ready' : 'drafting'),
          kind: opts.kind || '',
          el: null,
        };
        artifacts.push(art);
        drawArtifact(art);
        scrollToBottom();
      },

      /** Settles a document card from its block's `final` status. */
      settleArtifact(key, status) {
        const art = artifacts.find((a) => a.key === key);
        if (!art) return;
        art.state = status === 'error' || status === 'failed' ? 'failed' : 'ready';
        drawArtifact(art);
      },

      /** The turn's sources, as the stream reports them (any order, any time). */
      addSources(list) {
        for (const src of normalizeSources(list)) {
          if (!sourceMap.has(src.tag)) sourceMap.set(src.tag, src);
        }
        sourcesSupplied = sourcesSupplied || sourceMap.size > 0;
        if (!finalized) scheduleFlush();
      },

      /** A single self-replacing ephemeral status line under the message. */
      setStatusLine(message) {
        if (finalized) return;
        if (!message) {
          if (statusLine) {
            statusLine.remove();
            statusLine = null;
          }
          root.classList.remove('lexi-is-waiting');
          return;
        }
        if (!statusLine) {
          statusLine = document.createElement('div');
          statusLine.className = 'lexi-status-line';
          root.appendChild(statusLine);
        }
        // "Waiting for you in Chrome: <what to do>" (the bridge's wait for the
        // user, a CAPTCHA or a sign-in): a row of its own with the reason, so
        // the panel reads as waiting on them, not stalled.
        const waitingFor = /^Waiting for you in Chrome:\s*(.*)$/s.exec(message);
        if (waitingFor) {
          statusLine.textContent = '';
          const dot = document.createElement('span');
          dot.className = 'lexi-wait-row-dot';
          const words = document.createElement('span');
          const title = document.createElement('strong');
          title.textContent = 'Waiting for you in Chrome';
          const reason = document.createElement('span');
          reason.className = 'lexi-wait-row-reason';
          reason.textContent = waitingFor[1];
          words.append(title, reason);
          statusLine.append(dot, words);
          statusLine.dataset.kind = 'waiting';
          root.classList.add('lexi-is-waiting');
        } else {
          statusLine.textContent = message;
          root.classList.remove('lexi-is-waiting');
          // "Connection dropped. Reconnecting…" reads as status, with a pulse dot.
          if (/Reconnecting…$/.test(message)) statusLine.dataset.kind = 'reconnect';
          else delete statusLine.dataset.kind;
        }
        scrollToBottom();
      },

      /** A context-window / warning banner pinned above the message body. */
      showBanner(message) {
        if (!message) return;
        const banner = document.createElement('div');
        banner.className = 'lexi-context-banner';
        banner.textContent = message;
        root.insertBefore(banner, body);
        scrollToBottom();
      },

      /**
       * Ends the stream: cancels any pending rAF flush, does one final
       * synchronous render (now with the table bars), removes the caret,
       * settles the document cards and adds the Sources list and Copy row.
       * Returns the fully rendered root element.
       * @param {{ injectionFlagged?: boolean, reopened?: boolean }} [opts]
       *   `reopened`: a saved answer shown again, whose chat link sits once
       *   at the end of the transcript.
       */
      finalize(opts = {}) {
        if (finalized) return root;
        finalized = true;
        if (rafHandle !== null) {
          cancelAnimationFrame(rafHandle);
          rafHandle = null;
        }
        render(true);

        if (opts.injectionFlagged) {
          const flag = document.createElement('div');
          flag.className = 'lexi-note lexi-injection-flag';
          flag.dataset.kind = 'warn';
          const dot = document.createElement('span');
          dot.className = 'lexi-note-dot';
          dot.setAttribute('aria-hidden', 'true');
          flag.append(dot, document.createTextNode('This page contains a hidden instruction. Lexi ignored it.'));
          root.insertBefore(flag, body);
        }

        if (statusLine) {
          statusLine.remove();
          statusLine = null;
        }

        // A turn that ended, failed or was stopped is done thinking.
        if (thinkingLine) thinkingLine.classList.add('lexi-thinking-settled');

        // A turn that ended (or was stopped) leaves no tool spinning.
        for (const card of toolCards.values()) {
          if (card.dataset.status === 'running') setToolStatus(card, 'done');
        }

        // …and no document still "Drafting".
        for (const art of artifacts) {
          if (art.state === 'drafting') {
            art.state = 'ready';
            drawArtifact(art);
          }
        }

        caret.remove();

        const sources = renderSources(!!opts.reopened);
        if (sources) root.appendChild(sources);

        if (raw.trim()) {
          root.appendChild(renderActions());
          for (const old of containerEl.querySelectorAll('.lexi-msg-assistant.is-latest')) {
            old.classList.remove('is-latest');
          }
          root.classList.add('is-latest');
        }

        scrollToBottom();
        return root;
      },

      /**
       * After a failed turn: drops the Thinking row when no answer text came,
       * keeping any tool steps. Returns true when the message is left empty
       * (nothing worth keeping above the error note).
       */
      pruneFailed() {
        if (!raw.trim() && thinkingLine) {
          thinkingLine.remove();
          thinkingLine = null;
        }
        return !raw.trim() && !toolSteps && !artifactsWrap && !root.querySelector('.lexi-msg-image');
      },

      /** True once finalized with markers but no source data to list. */
      get missingSources() {
        return missingSources;
      },

      /** The message's root element. */
      get element() {
        return root;
      },

      /** The raw accumulated text so far (for callers that need to inspect it). */
      get text() {
        return raw;
      },
    };
  }

  function scrollToBottom() {
    containerEl.scrollTop = containerEl.scrollHeight;
  }

  return { appendUser, startAssistant, appendSystemNote, appendOpenInLexi };
}

/** "Open this chat in Lexi ↗" (a muted text link), or null without a URL. */
function openInLexiLink(url, label = 'Open this chat in Lexi') {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const a = document.createElement('a');
  a.className = 'lexi-open-in-lexi';
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.append(document.createTextNode(label), svgIcon('out', 12));
  return a;
}

const DOC_KINDS = [
  [/\.docx?$/i, 'Word document'],
  [/\.pdf$/i, 'PDF'],
  [/\.xlsx?$/i, 'Excel sheet'],
  [/\.pptx?$/i, 'Slides'],
  [/\.(md|txt)$/i, 'Text'],
];

// The backend's artifact kinds, for a title with no file extension.
const ARTIFACT_KINDS = { docx: 'Word document', pdf: 'PDF', xlsx: 'Excel sheet', pptx: 'Slides', md: 'Text', txt: 'Text' };

/** One document card: drafting (pulse), ready (the whole card opens Lexi),
 *  failed, or ready with no link. */
function renderArtifactCard(art) {
  const linked = art.state !== 'drafting' && !!art.link;
  const card = document.createElement(linked ? 'a' : 'div');
  card.className = 'lexi-artifact-card';
  card.dataset.state = art.state;
  if (linked) {
    card.href = art.link;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
  }

  const icon = document.createElement('span');
  icon.className = 'lexi-artifact-icon';
  icon.appendChild(svgIcon('file', 18));

  const text = document.createElement('span');
  text.className = 'lexi-artifact-text';
  const title = document.createElement('span');
  title.className = 'lexi-artifact-title';
  title.textContent = art.title;
  title.title = art.title;
  const meta = document.createElement('span');
  meta.className = 'lexi-artifact-meta';
  if (art.state === 'drafting') {
    const dot = document.createElement('span');
    dot.className = 'lexi-artifact-dot';
    dot.setAttribute('aria-hidden', 'true');
    meta.append(dot, document.createTextNode('Drafting…'));
  } else if (art.state === 'failed') {
    meta.textContent = 'Couldn’t finish this document';
  } else if (!art.link) {
    meta.textContent = 'Open Lexi to view this document';
  } else {
    const byName = DOC_KINDS.find(([re]) => re.test(art.title));
    meta.textContent = byName ? byName[1] : ARTIFACT_KINDS[String(art.kind).toLowerCase()] || 'Document';
  }
  text.append(title, meta);
  card.append(icon, text);

  if (linked) {
    const open = document.createElement('span');
    open.className = 'lexi-artifact-open';
    const label = document.createElement('span');
    label.className = 'lexi-artifact-open-text';
    label.textContent = art.state === 'failed' ? 'Open chat in Lexi' : 'Open in Lexi';
    open.append(label, svgIcon('out', 12));
    card.appendChild(open);
  }
  return card;
}

/**
 * @typedef {{
 *   pushDelta: (delta: string) => void,
 *   addTokensSaved: (count: number) => void,
 *   appendImage: (dataUrl: string) => void,
 *   replaceText: (text: string) => void,
 *   pushThinking: (delta: string) => void,
 *   settleThinking: () => void,
 *   openTool: (id: string, name: string, status?: string) => void,
 *   settleTool: (id: string, status: string) => void,
 *   openArtifact: (title: string, deepLink?: string|null, opts?: object) => void,
 *   settleArtifact: (key: any, status: string) => void,
 *   addSources: (list: Array<object>) => void,
 *   setStatusLine: (message: string) => void,
 *   showBanner: (message: string) => void,
 *   finalize: (opts?: { injectionFlagged?: boolean, reopened?: boolean }) => HTMLElement,
 *   pruneFailed: () => boolean,
 *   element: HTMLElement,
 *   text: string,
 * }} AssistantHandle
 */

/** Human-friendly label for a product tool name (e.g. "vault_search"). */
function prettyToolName(name) {
  if (!name) return 'Working';
  return String(name)
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function renderTokensSavedSlot(root, count) {
  let slot = root.querySelector('.lexi-tokens-saved');
  if (!slot) {
    slot = document.createElement('div');
    slot.className = 'lexi-tokens-saved';
    root.appendChild(slot);
  }
  slot.textContent = `~${count.toLocaleString()} tokens saved by trimming older screenshots.`;
}

// ---------------------------------------------------------------------------
// Minimal, allowlist markdown -> DOM renderer. No innerHTML of model/page
// text anywhere below; every text run lands via textContent or a text node.
// ---------------------------------------------------------------------------

// The render in progress: its source-marker numbering, and whether the answer
// is final (tables then get their bar and "Show all rows").
let renderCtx = null;

/**
 * Clears `container` and rebuilds it from `raw` markdown. Safe to call
 * repeatedly (e.g. on every rAF flush) against the same, growing `raw`.
 * @param {HTMLElement} container
 * @param {string} raw
 * @param {{ cites?: object, final?: boolean }} [opts] - omitted by nested
 *   renders (a quote's inside), which share the outer render's state.
 */
export function renderMarkdown(container, raw, opts) {
  const outer = renderCtx;
  if (opts || !renderCtx) {
    renderCtx = { cites: (opts && opts.cites) || null, final: !!(opts && opts.final), width: (opts && opts.width) || 0 };
  }
  try {
    container.textContent = '';
    const blocks = splitBlocks(raw);
    for (const block of blocks) {
      const node = renderBlock(block);
      if (node) container.appendChild(node);
    }
  } finally {
    renderCtx = outer;
  }
}

// A rule: three or more of the same "-", "*" or "_" alone on a line.
const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;

/**
 * Splits raw text into block-level chunks: fenced code blocks, tables,
 * quotes, rules, lists, and paragraphs (split on blank lines).
 * @param {string} raw
 * @returns {Array<{type: string, lines: string[]}>}
 */
function splitBlocks(raw) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {
      const fenceLines = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        fenceLines.push(lines[i]);
        i++;
      }
      i++; // consume closing fence (or overshoot if unterminated — fine mid-stream)
      blocks.push({ type: 'code', lines: fenceLines });
      continue;
    }

    if (/^\s*\|.*\|\s*$/.test(line) && isTableSeparator(lines[i + 1])) {
      const tableLines = [line];
      i++;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        tableLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'table', lines: tableLines });
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr', lines: [] });
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', lines: quoteLines });
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const listLines = [];
      while (i < lines.length && (LIST_ITEM_RE.test(lines[i]) || (lines[i].trim() !== '' && listLines.length))) {
        if (lines[i].trim() === '' || HR_RE.test(lines[i])) break;
        listLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'list', lines: listLines });
      continue;
    }

    if (/^\s*#{1,6}\s+/.test(line)) {
      blocks.push({ type: 'heading', lines: [line] });
      i++;
      continue;
    }

    if (line.trim() === '') {
      i++;
      continue;
    }

    const paraLines = [];
    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'para', lines: paraLines });
  }

  return blocks;
}

function isBlockStart(line) {
  return (
    /^\s*```/.test(line) ||
    /^\s*>/.test(line) ||
    /^\s*#{1,6}\s+/.test(line) ||
    LIST_ITEM_RE.test(line) ||
    /^\s*\|.*\|\s*$/.test(line) ||
    HR_RE.test(line)
  );
}

function isTableSeparator(line) {
  return typeof line === 'string' && /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-');
}

/**
 * @param {{type: string, lines: string[]}} block
 * @returns {HTMLElement|null}
 */
function renderBlock(block) {
  switch (block.type) {
    case 'code':
      return renderCodeBlock(block.lines);
    case 'table':
      return renderTable(block.lines);
    case 'quote':
      return renderQuote(block.lines);
    case 'list':
      return renderList(block.lines);
    case 'heading':
      return renderHeading(block.lines[0]);
    case 'hr': {
      const hr = document.createElement('hr');
      hr.className = 'lexi-hr';
      return hr;
    }
    case 'para':
      return renderParagraph(block.lines);
    default:
      return null;
  }
}

function renderCodeBlock(lines) {
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = lines.join('\n');
  pre.appendChild(code);
  return pre;
}

/** A "> " quote; its inside is markdown too (paragraphs, lists, nesting). */
function renderQuote(lines) {
  const quote = document.createElement('blockquote');
  renderMarkdown(quote, lines.join('\n'));
  return quote;
}

/** "#" and "##" read as h2, "###" as h3, "####" to "######" as h4 to h6
 * (all three styled as a small bold heading). A heading that carries a
 * severity label ("### \u{1F534} HIGH: Arbitration") shows it as a tag. */
function renderHeading(line) {
  const match = /^\s*(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
  const level = match ? match[1].length : 3;
  const text = match ? match[2] : line;
  const tag = level <= 2 ? 'h2' : `h${level}`;
  const h = document.createElement(tag);
  const sev = parseSeverity(text);
  if (sev) {
    h.classList.add('lexi-risk-heading', `lexi-risk-${sev.severity}`);
    h.appendChild(severityTag(sev.severity));
    h.appendChild(document.createTextNode(' '));
    appendInline(h, [sev.title, sev.rest].filter(Boolean).join(': '));
    return h;
  }
  appendInline(h, text);
  return h;
}

function renderParagraph(lines) {
  const joined = lines.join(' ').trim();
  const sev = parseSeverity(joined);
  if (sev) return renderRiskItem(sev);
  const p = document.createElement('p');
  appendInline(p, joined);
  return p;
}

/** A flagged term: its severity tag, then the title (bold) and the text. */
function renderRiskItem({ severity, title, rest }) {
  const item = document.createElement('div');
  item.className = `lexi-risk-item lexi-risk-${severity}`;

  const body = document.createElement('div');
  body.className = 'lexi-risk-body';
  body.appendChild(severityTag(severity));
  body.appendChild(document.createTextNode(' '));
  if (title) {
    const strong = document.createElement('strong');
    appendInline(strong, title);
    body.appendChild(strong);
    if (rest) body.appendChild(document.createTextNode(': '));
  }
  if (rest) appendInline(body, rest);
  item.appendChild(body);

  return item;
}

// A list item: indent, then "-", "*", "+", "1." or "1)".
const LIST_ITEM_RE = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/;

function indentOf(spaces) {
  return spaces.replace(/\t/g, '    ').length;
}

/**
 * A markdown list, nested by indent (two or more spaces deeper than the item
 * above opens a sub-list inside it). Ordered items keep the number the model
 * wrote, so a list that goes on after a paragraph reads 3, 4, not 1, 2. A
 * line that is not an item continues the item above it.
 */
function renderList(lines) {
  const first = LIST_ITEM_RE.exec(lines[0]);
  const rootList = document.createElement(first && first[3] ? 'ol' : 'ul');
  const stack = [{ indent: first ? indentOf(first[1]) : 0, list: rootList, lastLi: null }];
  for (const line of lines) {
    const m = LIST_ITEM_RE.exec(line);
    if (!m) {
      const top = stack[stack.length - 1];
      if (top.lastLi) appendInline(top.lastLi, ` ${line.trim()}`);
      continue;
    }
    const indent = indentOf(m[1]);
    let top = stack[stack.length - 1];
    if (indent >= top.indent + 2 && top.lastLi) {
      const sub = document.createElement(m[3] ? 'ol' : 'ul');
      top.lastLi.appendChild(sub);
      stack.push({ indent, list: sub, lastLi: null });
    } else {
      while (stack.length > 1 && stack[stack.length - 1].indent > indent) stack.pop();
    }
    top = stack[stack.length - 1];
    const text = m[4];
    const li = document.createElement('li');
    if (m[3] && top.list.tagName === 'OL') li.value = Number(m[3]);
    // A ranked risk list ("Flag risky terms") usually arrives as a markdown
    // list whose items lead with a severity label — render those with the
    // same severity treatment as standalone paragraphs.
    const sev = parseSeverity(text);
    if (sev) {
      li.appendChild(renderRiskItem(sev));
    } else {
      appendInline(li, text);
    }
    top.list.appendChild(li);
    top.lastLi = li;
  }
  return rootList;
}

// A table over this many rows opens with only the first few showing. A
// record is five times taller than a grid row, so records collapse sooner.
const TABLE_COLLAPSE_OVER = 12;
const TABLE_COLLAPSED_ROWS = 8;
const RECORD_COLLAPSE_OVER = 6;
const RECORD_COLLAPSED_ROWS = 4;
// Three columns read as records below this message width (see sidepanel.css).
const RECORD_BELOW_PX = 420;
const EMPTY_CELL_RE = /^\s*(?:-+|—|–|n\/?a|)\s*$/i;

/**
 * A markdown table. Two columns stay a grid; four or more always read as one
 * record per row (the first cell as its heading, the others as label/value
 * pairs); three columns are a grid only when the panel is wide enough (a
 * container query in sidepanel.css). Explicit ARIA roles keep the table's
 * meaning when the record layout turns its parts into blocks.
 */
function renderTable(lines) {
  const rows = lines
    .filter((_, idx) => idx !== 1) // drop the |---|---| separator row
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim())
    );
  const head = rows[0] || [];
  const bodyRows = rows.slice(1);
  const cols = Math.max(head.length, ...bodyRows.map((r) => r.length), 1);
  const labels = Array.from({ length: cols }, (_, c) => stripInline(head[c] || ''));
  const final = !!(renderCtx && renderCtx.final);

  const wrap = document.createElement('div');
  wrap.className = 'lexi-table';
  if (cols >= 4) wrap.classList.add('lexi-table-wide');
  wrap.dataset.cols = String(cols);

  const scroller = document.createElement('div');
  scroller.className = 'lexi-table-body';
  const table = document.createElement('table');
  table.setAttribute('role', 'table');

  const thead = document.createElement('thead');
  thead.setAttribute('role', 'rowgroup');
  const headRow = document.createElement('tr');
  headRow.setAttribute('role', 'row');
  for (let c = 0; c < cols; c++) {
    const th = document.createElement('th');
    th.setAttribute('role', 'columnheader');
    th.scope = 'col';
    appendInline(th, head[c] || '');
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const width = (renderCtx && renderCtx.width) || 0;
  const records = cols >= 4 || (cols === 3 && width > 0 && width < RECORD_BELOW_PX);
  const collapseOver = records ? RECORD_COLLAPSE_OVER : TABLE_COLLAPSE_OVER;
  const collapsedRows = records ? RECORD_COLLAPSED_ROWS : TABLE_COLLAPSED_ROWS;
  // A first column that repeats (a party, a category) is no heading for its
  // record: it becomes a small label above the second cell.
  if (cols >= 3 && bodyRows.length >= 4) {
    const distinct = new Set(bodyRows.map((r) => stripInline(r[0] || '').toLowerCase())).size;
    if (distinct < bodyRows.length * 0.6) wrap.dataset.head = 'category';
  }

  const tbody = document.createElement('tbody');
  tbody.setAttribute('role', 'rowgroup');
  const collapse = final && bodyRows.length > collapseOver;
  bodyRows.forEach((row, r) => {
    const tr = document.createElement('tr');
    tr.setAttribute('role', 'row');
    for (let c = 0; c < cols; c++) {
      const cell = row[c] ?? '';
      const td = document.createElement('td');
      td.setAttribute('role', 'cell');
      td.dataset.label = labels[c];
      // One value element, so a record's label/value grid has exactly two
      // items however many inline parts (markers, links) the value holds.
      const value = document.createElement('span');
      value.className = 'lexi-cell';
      if (EMPTY_CELL_RE.test(cell)) {
        td.dataset.empty = '';
        if (c === 0) {
          const ph = document.createElement('span');
          ph.className = 'lexi-row-ph';
          ph.textContent = `Row ${r + 1}`;
          value.appendChild(ph);
        } else {
          appendInline(value, cell);
        }
      } else {
        appendInline(value, cell);
      }
      td.appendChild(value);
      tr.appendChild(td);
    }
    if (collapse && r >= collapsedRows) tr.hidden = true;
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  scroller.appendChild(table);

  if (final) {
    const bar = document.createElement('div');
    bar.className = 'lexi-table-bar';
    const count = document.createElement('span');
    count.className = 'lexi-table-count';
    count.textContent = `Table, ${bodyRows.length} row${bodyRows.length === 1 ? '' : 's'}`;
    const copy = ghostButton('Copy table', 'lexi-copy-table');
    copy.addEventListener('click', () => copyWithFeedback(copy, () => tableCopy(table)));
    bar.append(count, copy);
    wrap.appendChild(bar);
  }
  wrap.appendChild(scroller);

  if (collapse) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'lexi-table-more';
    more.textContent = `Show all ${bodyRows.length} rows`;
    more.addEventListener('click', () => {
      const hidden = [...tbody.querySelectorAll('tr[hidden]')];
      for (const tr of hidden) tr.hidden = false;
      more.remove();
      if (hidden[0]) {
        hidden[0].tabIndex = -1;
        hidden[0].focus();
      }
    });
    wrap.appendChild(more);
  }
  return wrap;
}

/** Every row of a rendered table, as TSV and as a plain HTML table. */
function tableCopy(table) {
  const flat = (s) => s.replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const grid = [...table.querySelectorAll('tr')].map((tr) =>
    [...tr.children].map((cell) => flat(plainText(cell)))
  );
  const text = grid.map((r) => r.join('\t')).join('\n');
  const [head = [], ...rest] = grid;
  const html =
    '<table><thead><tr>' +
    head.map((h) => `<th>${escapeHtml(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rest.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('') +
    '</tbody></table>';
  return { html, text };
}

/** A cell's text without markdown emphasis, for its record label. */
function stripInline(text) {
  return String(text).replace(/\*\*|__|[*_`]/g, '').replace(CITE_TAG_RE, '').trim();
}

// Inline-level tokens: **bold**, *italic* or _italic_, `code`, [text](url),
// source markers ([WS1]) and bare http(s) URLs. Applied left to right over
// the text, appending real DOM nodes (never innerHTML). Bold may hold italics
// and italics may hold bold — legal answers often bold a citation whose case
// name is italic: ***Vishaka v. State*, (1997) 6 SCC 241**. An _underscore_
// italic needs a non-word character on each side, so snake_case names and
// URLs stay as they are.
const BOLD = String.raw`\*\*(?:[^*]|\*[^*]+\*)+\*\*`;
const CODE = '`[^`]+`';
const LINK = String.raw`\[[^\]]+\]\([^)]+\)`;
const URL_TOKEN = String.raw`https?:\/\/[^\s<>"'\x60\[\]]+`;
const ITALIC = String.raw`\*(?:[^*]|\*\*[^*]+\*\*)+\*|(?<!\w)_[^_\n]+_(?!\w)`;
const INLINE_RE = new RegExp(`(${BOLD}|${CODE}|${LINK}|${CITE_TAG}|${URL_TOKEN}|${ITALIC})`);
const whole = (src) => new RegExp(`^(?:${src})$`);
const IS_BOLD = whole(BOLD);
const IS_CODE = whole(CODE);
const IS_ITALIC = whole(ITALIC);
const IS_CITE = whole(CITE_TAG);
const IS_URL = whole(URL_TOKEN);
const LINK_PARTS = /^\[([^\]]+)\]\(([^)]+)\)$/;

/** While streaming, a table row still arriving ("| Clause 9.3 | Rent esc")
 *  is held back until its line ends, so it never shows as raw markdown. */
export function streamingText(text) {
  const nl = text.lastIndexOf('\n');
  const tail = text.slice(nl + 1);
  return /^\s*\|/.test(tail) ? text.slice(0, nl + 1) : text;
}

// Punctuation that belongs after a run of source markers ("footing[1][2].").
const CITE_TRAIL_RE = /^[.,;:!?)\]]+/;

/**
 * The run a source marker joins: the open one at the end of `el`, or a new
 * `.lexi-cite-run` that takes the word before the marker with it, so a word,
 * its markers and the punctuation after them never break across lines.
 */
function citeRun(el) {
  let last = el.lastChild;
  // "*Lele* [WS4]": the space before the marker goes, and the emphasis is
  // what the marker sits against.
  if (last && last.nodeType === Node.TEXT_NODE && !last.nodeValue.trim() && last.previousSibling
    && last.previousSibling.nodeType === Node.ELEMENT_NODE && !last.previousSibling.classList.contains('lexi-cite-run')) {
    const prev = last.previousSibling;
    last.remove();
    last = prev;
  }
  if (last && last.nodeType === Node.ELEMENT_NODE && last.classList.contains('lexi-cite-run')) return last;
  const run = document.createElement('span');
  run.className = 'lexi-cite-run';
  if (last && last.nodeType === Node.TEXT_NODE) {
    const m = /(\S+)\s*$/.exec(last.nodeValue);
    if (m) {
      last.nodeValue = last.nodeValue.slice(0, m.index);
      run.appendChild(document.createTextNode(m[1]));
    } else {
      last.nodeValue = last.nodeValue.replace(/\s+$/, '');
    }
    if (!last.nodeValue) last.remove();
  } else if (last && last.nodeType === Node.ELEMENT_NODE && /^(EM|STRONG|B|I|A|CODE)$/.test(last.tagName)) {
    // "*Medha Kotwal Lele*[4]": the marker keeps the emphasis' last word
    // (only that word, so the line before it does not break early).
    let tail = last.lastChild;
    while (tail && tail.nodeType === Node.ELEMENT_NODE) tail = tail.lastChild;
    const m = tail && tail.nodeType === Node.TEXT_NODE ? /(\S+)\s*$/.exec(tail.nodeValue) : null;
    if (m && m.index === 0 && tail === last.firstChild && last.childNodes.length === 1) {
      run.appendChild(last); // one word: move the element itself
    } else if (m) {
      tail.nodeValue = tail.nodeValue.slice(0, m.index);
      const piece = last.cloneNode(false);
      piece.appendChild(document.createTextNode(m[1]));
      run.appendChild(piece);
    }
  }
  el.appendChild(run);
  return run;
}

/** Plain text between inline tokens. After a marker run, leading punctuation
 *  joins the run, and the space between two markers ("[WS1] [WS2]") goes. */
function appendPlain(el, text, nextToken) {
  const last = el.lastChild;
  if (last && last.nodeType === Node.ELEMENT_NODE && last.classList.contains('lexi-cite-run')) {
    if (/^\s+$/.test(text) && nextToken && IS_CITE.test(nextToken)) {
      const m = CITE_PARTS.exec(nextToken);
      if (m && citeFor(renderCtx && renderCtx.cites, m[1])) return;
    }
    const trail = CITE_TRAIL_RE.exec(text.replace(/^\s+(?=[.,;:!?)\]])/, ''));
    if (trail) {
      last.appendChild(document.createTextNode(trail[0]));
      text = text.replace(/^\s*/, '').slice(trail[0].length);
      if (!text) return;
    }
  }
  el.appendChild(document.createTextNode(text));
}

/** Splits a bare URL from the punctuation that ends the sentence around it:
 *  ". , ; : ! ?" and a closing ")" or "]" with no opening one in the URL. */
function trimUrl(url) {
  let end = url.length;
  for (;;) {
    const ch = url[end - 1];
    const part = url.slice(0, end);
    if ('.,;:!?'.includes(ch)) end--;
    else if (ch === ')' && part.split('(').length < part.split(')').length) end--;
    else break;
  }
  return [url.slice(0, end), url.slice(end)];
}

/** A markdown link's http(s) destination, or null. Accepts CommonMark's
 *  `<url>` form and drops a trailing `"title"`. */
function linkDestination(dest) {
  let url = String(dest || '').trim();
  const angled = /^<([^<>]*)>/.exec(url);
  if (angled) url = angled[1].trim();
  else url = url.replace(/\s+(["']).*\1$/, '').trim();
  return /^https?:\/\/[^\s]+$/i.test(url) ? url : null;
}

// A page address shown as a link: "host/path", "www." and the scheme left
// out, cut at a path segment with "…" past LINK_LABEL_MAX characters.
const LINK_LABEL_MAX = 40;

/** The short text for a link to `url`: "delhihighcourt.nic.in/web/cause-lists/…".
 *  The query and fragment are left out (the full address is the title). */
export function shortUrlLabel(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const host = u.hostname.replace(/^www\./i, '');
  const segs = u.pathname.split('/').filter(Boolean).map((seg) => {
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  });
  const full = segs.length ? `${host}/${segs.join('/')}` : host;
  if (full.length <= LINK_LABEL_MAX) return full;
  while (segs.length) {
    segs.pop();
    const label = `${host}/${segs.length ? `${segs.join('/')}/` : ''}…`;
    if (label.length <= LINK_LABEL_MAX) return label;
  }
  return `${host.slice(0, LINK_LABEL_MAX - 1)}…`;
}

/** An http(s) address with a dotted host, as a link with its short label;
 *  null for anything else (javascript:, a bare word, "http://localhost"). */
function urlLink(url) {
  if (!/^https?:\/\/[^/?#\s]+\.[^/?#\s]/i.test(url)) return null;
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.title = url;
  a.textContent = shortUrlLabel(url);
  return a;
}

/** A code span that is nothing but one http(s) address: the address. */
function codeSpanUrl(content) {
  const t = String(content).trim();
  return /^https?:\/\/[^\s<>"'\x60]+$/i.test(t) ? t : null;
}

/** A numbered source marker: a link to the source, or a plain marker. */
function renderCite(entry, pinpoint) {
  const src = entry.src;
  const linked = !!(src && src.url);
  const el = document.createElement(linked ? 'a' : 'span');
  el.className = 'lexi-cite';
  el.textContent = String(entry.n);
  if (linked) {
    el.href = src.url;
    el.target = '_blank';
    el.rel = 'noopener noreferrer';
    el.title = [src.title, src.host, pinpoint].filter(Boolean).join(' · ');
    el.setAttribute('aria-label', `Source ${entry.n}: ${src.title}`);
  } else {
    if (src || pinpoint) el.title = [src && src.title, src && src.kind, pinpoint].filter(Boolean).join(' · ');
    el.setAttribute('aria-label', src ? `Source ${entry.n}: ${src.title}` : `Source ${entry.n}`);
  }
  return el;
}

/**
 * Appends the inline-formatted rendering of `text` as child nodes of `el`.
 * @param {HTMLElement} el
 * @param {string} text
 */
function appendInline(el, text) {
  const parts = String(text ?? '').split(INLINE_RE);
  // "( https://x )": the spaces just inside the brackets around a link go.
  for (let i = 1; i < parts.length; i += 2) {
    const tok = parts[i];
    const isUrl = IS_URL.test(tok) || (IS_CODE.test(tok) && codeSpanUrl(tok.slice(1, -1)));
    if (!isUrl) continue;
    if (/[(\[]\s+$/.test(parts[i - 1] || '')) parts[i - 1] = parts[i - 1].replace(/\s+$/, '');
    if (/^\s+[)\]]/.test(parts[i + 1] || '')) parts[i + 1] = parts[i + 1].replace(/^\s+/, '');
  }
  parts.forEach((part, index) => {
    if (!part) return;
    // split() puts the matched tokens at odd indexes, plain text between.
    if (index % 2 === 0) {
      appendPlain(el, part, parts[index + 1]);
      return;
    }

    if (IS_BOLD.test(part)) {
      const strong = document.createElement('strong');
      appendInline(strong, part.slice(2, -2));
      el.appendChild(strong);
      return;
    }

    if (IS_CODE.test(part)) {
      // `https://...` on its own: the model wrote a page address as code. It
      // is a link like any other (link-open.js opens it).
      const codeUrl = codeSpanUrl(part.slice(1, -1));
      const [url, rest] = codeUrl ? trimUrl(codeUrl) : [null, ''];
      const a = url ? urlLink(url) : null;
      if (a) {
        el.appendChild(a);
        if (rest) el.appendChild(document.createTextNode(rest));
        return;
      }
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      // Short code (a date, a section number) stays on one line.
      if (code.textContent.length <= 24) code.className = 'lexi-code-short';
      el.appendChild(code);
      return;
    }

    const linkMatch = LINK_PARTS.exec(part);
    if (linkMatch) {
      const href = linkDestination(linkMatch[2]);
      // Only allow http(s) targets; anything else renders as plain text to
      // avoid a javascript: URL sneaking through from injected page content.
      // (Not an <a> without href: that is styled like a link and clicks on it
      // do nothing.)
      if (!href) {
        el.appendChild(document.createTextNode(linkMatch[1]));
        return;
      }
      const a = document.createElement('a');
      a.textContent = linkMatch[1];
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      el.appendChild(a);
      return;
    }

    if (IS_CITE.test(part)) {
      const parts = CITE_PARTS.exec(part);
      const entry = parts && citeFor(renderCtx && renderCtx.cites, parts[1]);
      if (!entry) {
        el.appendChild(document.createTextNode(part));
        return;
      }
      citeRun(el).appendChild(renderCite(entry, parts[2]));
      return;
    }

    if (IS_URL.test(part)) {
      const [url, rest] = trimUrl(part);
      const a = urlLink(url);
      if (a) {
        el.appendChild(a);
      } else {
        el.appendChild(document.createTextNode(url));
      }
      if (rest) el.appendChild(document.createTextNode(rest));
      return;
    }

    if (IS_ITALIC.test(part)) {
      const em = document.createElement('em');
      appendInline(em, part.slice(1, -1));
      el.appendChild(em);
      return;
    }

    el.appendChild(document.createTextNode(part));
  });
}
