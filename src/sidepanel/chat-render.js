// src/sidepanel/chat-render.js
//
// Streaming-safe renderer for the #messages log. Buffers incoming SSE text
// deltas and flushes on requestAnimationFrame so a burst of small deltas (or
// a stall/mid-word blink) never causes visible jank — the "blink/burst/
// stall" problem from brief 5.
//
// Renders a minimal, SAFE markdown subset (headings, bold/italic, unordered/
// ordered lists, fenced code blocks, inline code, tables, links) by building
// DOM nodes directly / via textContent. Raw model (or page-derived) text is
// NEVER passed through innerHTML — this is the XSS boundary between
// untrusted page content that may have leaked into an answer and the panel
// DOM.
//
// ES module — imported by sidepanel.js only.

// Matches a leading severity label — optionally wrapped in markdown emphasis
// ("**HIGH** — …", "*MED:* …") — at the start of a paragraph or list item.
const SEVERITY_RE = /^\s*[*_]{0,3}(HIGH|MED(?:IUM)?|LOW)[*_]{0,3}\b[\s:.\-–—]*/i;

/**
 * @param {HTMLElement} containerEl - the #messages log element deltas/
 *   messages are appended into.
 * @returns {{
 *   appendUser: (text: string) => HTMLElement,
 *   startAssistant: () => AssistantHandle,
 *   appendSystemNote: (text: string) => HTMLElement,
 * }}
 */
export function createRenderer(containerEl) {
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
   * Starts a new streaming assistant message. Returns a handle the caller
   * feeds deltas into and finalizes when the stream ends.
   * @returns {AssistantHandle}
   */
  function startAssistant() {
    const root = document.createElement('div');
    root.className = 'lexi-msg lexi-msg-assistant';
    containerEl.appendChild(root);

    const body = document.createElement('div');
    body.className = 'lexi-msg-body';
    root.appendChild(body);

    const caret = document.createElement('span');
    caret.className = 'lexi-caret';
    root.appendChild(caret);

    let raw = '';
    let rafHandle = null;
    let finalized = false;
    let tokensSavedCount = 0;

    // Product-chat (v2 block-SSE) affordance state. Lazily created so the BYOK
    // chat/agent path (which only ever calls pushDelta/finalize) is unchanged.
    let thinkingLine = null; // the "Thinking" row
    let toolSteps = null; // one collapsed line for all of the turn's tool calls
    const toolCards = new Map(); // tool block id -> its row in the steps list
    let artifactsWrap = null; // "Drafting …" cards
    let statusLine = null; // single self-replacing ephemeral status line

    function flush() {
      rafHandle = null;
      renderMarkdown(body, raw);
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
        root.insertBefore(toolSteps, artifactsWrap || body);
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

    function ensureArtifactsWrap() {
      if (!artifactsWrap) {
        artifactsWrap = document.createElement('div');
        artifactsWrap.className = 'lexi-artifact-cards';
        root.insertBefore(artifactsWrap, body);
      }
      return artifactsWrap;
    }

    function scheduleFlush() {
      if (rafHandle !== null || finalized) return;
      rafHandle = requestAnimationFrame(flush);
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

      /** Renders a "Drafting {title}" artifact card with an Open-in-Lexi link. */
      openArtifact(title, deepLink) {
        const wrap = ensureArtifactsWrap();
        const card = document.createElement('div');
        card.className = 'lexi-artifact-card';
        const label = document.createElement('span');
        label.className = 'lexi-artifact-label';
        label.textContent = `Drafting ${title || 'document'}`;
        card.appendChild(label);
        if (deepLink && /^https?:\/\//i.test(deepLink)) {
          const a = document.createElement('a');
          a.className = 'lexi-artifact-link';
          a.textContent = 'Open in Lexi';
          a.href = deepLink;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          card.appendChild(a);
        }
        wrap.appendChild(card);
        scrollToBottom();
      },

      /** A single self-replacing ephemeral status line under the message. */
      setStatusLine(message) {
        if (finalized) return;
        if (!message) {
          if (statusLine) {
            statusLine.remove();
            statusLine = null;
          }
          return;
        }
        if (!statusLine) {
          statusLine = document.createElement('div');
          statusLine.className = 'lexi-status-line';
          root.insertBefore(statusLine, caret);
        }
        statusLine.textContent = message;
        scrollToBottom();
      },

      /** A context-window / warning banner pinned above the message body. */
      showBanner(message) {
        if (!message) return;
        const banner = document.createElement('div');
        banner.className = 'lexi-context-banner';
        banner.textContent = message;
        root.insertBefore(banner, root.firstChild);
        scrollToBottom();
      },

      /**
       * Ends the stream: cancels any pending rAF flush, does one final
       * synchronous render, removes the caret, and returns the fully
       * rendered root element.
       * @param {{ injectionFlagged?: boolean }} [opts]
       */
      finalize(opts = {}) {
        if (finalized) return root;
        finalized = true;
        if (rafHandle !== null) {
          cancelAnimationFrame(rafHandle);
          rafHandle = null;
        }
        renderMarkdown(body, raw);

        if (opts.injectionFlagged) {
          const flag = document.createElement('div');
          flag.className = 'lexi-injection-flag';
          flag.textContent = 'This page contains a hidden instruction. Lexi ignored it.';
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

        caret.remove();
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

  return { appendUser, startAssistant, appendSystemNote };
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
 *   openArtifact: (title: string, deepLink?: string) => void,
 *   setStatusLine: (message: string) => void,
 *   showBanner: (message: string) => void,
 *   finalize: (opts?: { injectionFlagged?: boolean }) => HTMLElement,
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

/**
 * Clears `container` and rebuilds it from `raw` markdown. Safe to call
 * repeatedly (e.g. on every rAF flush) against the same, growing `raw`.
 * @param {HTMLElement} container
 * @param {string} raw
 */
export function renderMarkdown(container, raw) {
  container.textContent = '';
  const blocks = splitBlocks(raw);
  for (const block of blocks) {
    const node = renderBlock(block);
    if (node) container.appendChild(node);
  }
}

/**
 * Splits raw text into block-level chunks: fenced code blocks, tables,
 * quotes, lists, and paragraphs (split on blank lines).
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

    if (/^\s*>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', lines: quoteLines });
      continue;
    }

    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const listLines = [];
      while (i < lines.length && (/^\s*([-*]|\d+\.)\s+/.test(lines[i]) || (lines[i].trim() !== '' && listLines.length))) {
        if (lines[i].trim() === '') break;
        listLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'list', lines: listLines });
      continue;
    }

    if (/^\s*#{1,3}\s+/.test(line)) {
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
    /^\s*#{1,3}\s+/.test(line) ||
    /^\s*([-*]|\d+\.)\s+/.test(line) ||
    /^\s*\|.*\|\s*$/.test(line)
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

function renderHeading(line) {
  const match = /^\s*(#{1,3})\s+(.*)$/.exec(line);
  const level = match ? match[1].length : 3;
  const text = match ? match[2] : line;
  const h = document.createElement(`h${Math.min(level + 1, 3)}`);
  appendInline(h, text);
  return h;
}

function renderParagraph(lines) {
  const joined = lines.join(' ').trim();
  const severityMatch = SEVERITY_RE.exec(joined);
  if (severityMatch) {
    return renderRiskItem(severityMatch[1], joined.slice(severityMatch[0].length));
  }
  const p = document.createElement('p');
  appendInline(p, joined);
  return p;
}

function renderRiskItem(severityRaw, rest) {
  const severity = /high/i.test(severityRaw)
    ? 'high'
    : /low/i.test(severityRaw)
      ? 'low'
      : 'med';

  const item = document.createElement('div');
  item.className = `lexi-risk-item lexi-risk-${severity}`;

  const dot = document.createElement('span');
  dot.className = 'lexi-risk-dot';
  item.appendChild(dot);

  const body = document.createElement('div');
  body.className = 'lexi-risk-body';
  appendInline(body, rest);
  item.appendChild(body);

  return item;
}

function renderList(lines) {
  const ordered = /^\s*\d+\.\s+/.test(lines[0]);
  const list = document.createElement(ordered ? 'ol' : 'ul');
  for (const line of lines) {
    const text = line.replace(/^\s*([-*]|\d+\.)\s+/, '');
    const li = document.createElement('li');
    // A ranked risk list ("Flag risky terms") usually arrives as a markdown
    // list whose items lead with a severity label — render those with the
    // same severity treatment as standalone paragraphs.
    const severityMatch = SEVERITY_RE.exec(text);
    if (severityMatch) {
      li.appendChild(renderRiskItem(severityMatch[1], text.slice(severityMatch[0].length)));
    } else {
      appendInline(li, text);
    }
    list.appendChild(li);
  }
  return list;
}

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

  const wrap = document.createElement('div');
  wrap.className = 'lexi-table-scroll';
  const table = document.createElement('table');

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const cell of rows[0] || []) {
    const th = document.createElement('th');
    appendInline(th, cell);
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const row of rows.slice(1)) {
    const tr = document.createElement('tr');
    for (const cell of row) {
      const td = document.createElement('td');
      appendInline(td, cell);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  wrap.appendChild(table);
  return wrap;
}

// Inline-level tokens: **bold**, *italic* or _italic_, `code`, [text](url).
// Applied left to right over the text, appending real DOM nodes (never
// innerHTML). Bold may hold italics and italics may hold bold — legal answers
// often bold a citation whose case name is italic: ***Vishaka v. State*, (1997)
// 6 SCC 241**. An _underscore_ italic needs a non-word character on each side,
// so snake_case names and URLs stay as they are.
const BOLD = String.raw`\*\*(?:[^*]|\*[^*]+\*)+\*\*`;
const CODE = '`[^`]+`';
const LINK = String.raw`\[[^\]]+\]\([^)]+\)`;
const ITALIC = String.raw`\*(?:[^*]|\*\*[^*]+\*\*)+\*|(?<!\w)_[^_\n]+_(?!\w)`;
const INLINE_RE = new RegExp(`(${BOLD}|${CODE}|${LINK}|${ITALIC})`);
const whole = (src) => new RegExp(`^(?:${src})$`);
const IS_BOLD = whole(BOLD);
const IS_CODE = whole(CODE);
const IS_ITALIC = whole(ITALIC);
const LINK_PARTS = /^\[([^\]]+)\]\(([^)]+)\)$/;

/**
 * Appends the inline-formatted rendering of `text` as child nodes of `el`.
 * @param {HTMLElement} el
 * @param {string} text
 */
function appendInline(el, text) {
  const parts = String(text ?? '').split(INLINE_RE);
  parts.forEach((part, index) => {
    if (!part) return;
    // split() puts the matched tokens at odd indexes, plain text between.
    if (index % 2 === 0) {
      el.appendChild(document.createTextNode(part));
      return;
    }

    if (IS_BOLD.test(part)) {
      const strong = document.createElement('strong');
      appendInline(strong, part.slice(2, -2));
      el.appendChild(strong);
      return;
    }

    if (IS_CODE.test(part)) {
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      el.appendChild(code);
      return;
    }

    const linkMatch = LINK_PARTS.exec(part);
    if (linkMatch) {
      const a = document.createElement('a');
      a.textContent = linkMatch[1];
      // Only allow http(s) targets; anything else renders as plain text to
      // avoid a javascript: URL sneaking through from injected page content.
      if (/^https?:\/\//i.test(linkMatch[2])) {
        a.href = linkMatch[2];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
      el.appendChild(a);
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
