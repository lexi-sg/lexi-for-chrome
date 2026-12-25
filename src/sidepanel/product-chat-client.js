// src/sidepanel/product-chat-client.js
//
// The PRODUCT-CHAT transport — Chat mode's account-mode pipe. Speaks to the
// real Lexi product chat endpoint (POST /llm/chat, v2 block-SSE), NOT the
// Anthropic-shaped proxy. This is what makes extension Chat mode "the same
// chat the web app has": the GP v2 orchestrator owns the system prompt, model
// tiers, tools, citations, and persistence server-side; the client sends only
// the user's message + page context and renders the streamed blocks.
//
// Entirely separate from anthropic-client.js (Agent Mode's Anthropic-shaped
// wire). Mirrors the web app's useSSEStream.readSSEBody line-splitter +
// seq-gate so reconnect replay is idempotent.
//
// Backend contract (lexi-backend app/chat/api/former_llm.py, generations.py,
// chats/service/generation_lock.py):
// - POST /llm/chat streams the turn. The generation keeps running server-side
//   when the client's connection drops.
// - GET /llm/chat/{id}/status: while generating, an SSE stream (a `snapshot`
//   event with the content/blocks so far, then the live events); otherwise
//   JSON {status: idle|completed|failed|cancelled, messages: [...oldest first]}.
// - A send while the conversation's turn still runs (the sender's own
//   included) is HTTP 409 {detail: {code: "generation_in_progress"}}.
//
// ES module — imported by sidepanel.js only.

import { CHAT_PATH } from '../config.js';
import { AuthError, ApiError } from '../agent/anthropic-client.js';

// Reconnect backoff bounds (mirror the web attemptReconnect contract).
const RECONNECT_CEILING_MS = 120_000;
const RECONNECT_MAX_DELAY_MS = 16_000;
const RECONNECT_BASE_DELAY_MS = 1000;
// Waiting out an earlier turn that still holds the conversation (a 409).
const BUSY_WAIT_CEILING_MS = 120_000;
const BUSY_WAIT_MAX_DELAY_MS = 4000;

export const RECONNECTING_TEXT = 'Connection dropped. Reconnecting…';

/** The connection dropped mid-answer and could not be re-attached. */
export class ConnectionLostError extends Error {
  constructor(message = 'Lost the connection to Lexi before the answer finished.') {
    super(message);
    this.name = 'ConnectionLostError';
  }
}

/** HTTP 409 generation_in_progress: an earlier turn still runs in this chat. */
export class GenerationBusyError extends ApiError {
  constructor(message = 'Lexi is still finishing the previous answer in this chat.', opts = {}) {
    super(message, { status: 409, ...opts });
    this.name = 'GenerationBusyError';
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (aborted(signal)) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Stream one product-chat turn. Resolves when a terminal event
 * (stream_complete / error / cancel) has been observed OR the caller aborts.
 * A dropped connection is re-attached through the status endpoint; a send
 * that finds an earlier turn still running waits for it, then sends.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl                 - Lexi API origin (active channel's api_base)
 * @param {string} opts.token                   - opaque lexiext_ Bearer token
 * @param {number|string} opts.conversationId   - 0 for a new conversation
 * @param {string} opts.userMessage
 * @param {{url?:string,title?:string,text?:string}|null} [opts.pageContext]
 * @param {Array<{base64:string,media_type?:string}>} [opts.inlineImages]
 * @param {string[]} [opts.sources]             - tools_to_be_invoked hints
 * @param {'chat'|'deep'|'draft'} [opts.mode]
 * @param {string|null|(()=>Promise<string|null>)} [opts.bridgeConnectionId] -
 *   this browser's bridge connection (the `welcome` frame's id), so browser
 *   commands for the turn go to this Chrome and not another one signed in to
 *   the same account. A function is called before every POST (a send that
 *   waited out a busy chat may go on a newer connection).
 * @param {(evt:object)=>void} opts.onEvent     - normalized-event sink
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{conversationId:number|string}>}
 */
export async function streamProductChat({
  baseUrl,
  token,
  conversationId,
  userMessage,
  pageContext,
  inlineImages,
  sources,
  mode,
  bridgeConnectionId,
  onEvent,
  signal,
}) {
  const url = `${baseUrl}${CHAT_PATH}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'text/event-stream',
    'content-type': 'application/json',
  };
  const body = {
    user_message: userMessage,
    conversation_id: conversationId || 0,
    metadata: {
      source_channel: 'chrome_extension',
      page_context: pageContext || null,
      inline_images: inlineImages || [],
      tools_to_be_invoked: sources || [],
      deep_think: mode === 'deep',
      draft_mode: mode === 'draft',
    },
  };
  const post = async () => {
    // Omitted when this browser has no live bridge connection: the server
    // then picks one of the user's connections itself.
    const id = typeof bridgeConnectionId === 'function'
      ? await (async () => bridgeConnectionId())().catch(() => null)
      : bridgeConnectionId;
    if (typeof id === 'string' && id) body.metadata.bridge_connection_id = id;
    else delete body.metadata.bridge_connection_id;
    return fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  };

  // Per-turn stream state (shared with reconnect passes).
  const st = { convId: conversationId || 0, lastSeq: 0, terminal: false };

  let response = await post();
  if (response.status === 409 && st.convId) {
    // An earlier turn in this chat still runs server-side (e.g. one whose
    // stream dropped). Wait for it to end, then send this message.
    // The panel shows its "still finishing" card between busy_wait true/false.
    onEvent({ type: 'busy_wait', waiting: true });
    let idle = false;
    try {
      idle = await waitUntilIdle({ baseUrl, headers, convId: st.convId, signal });
    } finally {
      onEvent({ type: 'busy_wait', waiting: false });
    }
    if (aborted(signal)) return { conversationId: st.convId };
    if (!idle) throw new GenerationBusyError();
    response = await post();
  }
  await throwForStatus(response);
  const dropped = await readSSEBody(response.body, st, onEvent, signal);

  // Reconnect-on-drop: the initial POST closed or failed without a terminal
  // event (network change, sleep/wake, Container Apps idle timeout). The
  // server keeps generating, so re-attach through the status endpoint.
  if (!st.terminal && !aborted(signal)) {
    if (!st.convId) {
      // Dropped before stream_start named the conversation: nothing to re-attach to.
      throw new ConnectionLostError();
    }
    if (dropped) onEvent({ type: 'status_line', message: RECONNECTING_TEXT });
    await reconnect({ baseUrl, headers, st, onEvent, signal });
  }

  return { conversationId: st.convId };
}

function aborted(signal) {
  return !!(signal && signal.aborted);
}

async function throwForStatus(response) {
  if (response.ok) return;
  if (response.status === 401) {
    throw new AuthError('Your Lexi session ended.', { status: 401 });
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    /* not JSON */
  }
  if (response.status === 409) {
    const code = body && body.detail && typeof body.detail === 'object' ? body.detail.code : null;
    if (!code || code === 'generation_in_progress') throw new GenerationBusyError(undefined, { body });
  }
  throw new ApiError(`Lexi chat returned HTTP ${response.status}.`, { status: response.status, body });
}

function statusUrl(baseUrl, convId) {
  return `${baseUrl}${CHAT_PATH}/${encodeURIComponent(convId)}/status`;
}

/**
 * Reconnect to an in-flight generation via GET /llm/chat/{id}/status, exp
 * backoff 1s -> 16s, up to a 120s wall-clock ceiling. Re-subscribes (and
 * seq-gates via the shared state) if the response is a live SSE stream; a
 * JSON answer means the generation ended while we were away, and carries the
 * saved answer, which replaces what was shown.
 */
async function reconnect({ baseUrl, headers, st, onEvent, signal }) {
  const statusHeaders = { Authorization: headers.Authorization, Accept: 'text/event-stream' };
  const start = Date.now();
  let delay = RECONNECT_BASE_DELAY_MS;

  while (!st.terminal && Date.now() - start < RECONNECT_CEILING_MS) {
    await sleep(delay, signal);
    delay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
    if (aborted(signal)) return;

    let resp;
    try {
      resp = await fetch(statusUrl(baseUrl, st.convId), { headers: statusHeaders, signal });
    } catch (err) {
      if (aborted(signal)) return;
      continue; // transient (still offline) — keep retrying until the ceiling
    }
    if (resp.status === 401) throw new AuthError('Your Lexi session ended.', { status: 401 });
    if (!resp.ok) continue; // 5xx while the backend restarts: try again

    const contentType = resp.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream') && resp.body) {
      const dropped = await readSSEBody(resp.body, st, onEvent, signal);
      if (!dropped) delay = RECONNECT_BASE_DELAY_MS; // a clean close: look again soon
      // Loop again if it closed without terminating.
      continue;
    }
    // Non-SSE JSON: the generation already ended (or there is none).
    let data = null;
    try {
      data = await resp.json();
    } catch {
      /* unreadable: treat as ended */
    }
    if (data && data.status === 'generating') continue;
    st.terminal = true;
    const status = (data && data.status) || 'idle';
    if (status === 'failed') {
      onEvent({ type: 'error', message: 'Lexi couldn’t finish this answer.' });
    } else if (status === 'cancelled') {
      onEvent({ type: 'cancel' });
    } else {
      const text = savedAnswerText(data && data.messages);
      if (text) onEvent({ type: 'replace_text', content: text });
      onEvent({ type: 'complete', data: data || {} });
    }
    return;
  }
  if (!st.terminal && !aborted(signal)) throw new ConnectionLostError();
}

/**
 * Waits until the conversation has no running turn (status JSON other than
 * "generating"). A live SSE answer from the status endpoint is read and
 * dropped: it is the earlier turn, already shown (or in history).
 * @returns {Promise<boolean>} true once idle; false at the ceiling.
 */
async function waitUntilIdle({ baseUrl, headers, convId, signal }) {
  const statusHeaders = { Authorization: headers.Authorization, Accept: 'text/event-stream' };
  const start = Date.now();
  let delay = RECONNECT_BASE_DELAY_MS;
  while (Date.now() - start < BUSY_WAIT_CEILING_MS) {
    if (aborted(signal)) return false;
    let resp = null;
    try {
      resp = await fetch(statusUrl(baseUrl, convId), { headers: statusHeaders, signal });
    } catch {
      /* offline for a moment: try again */
    }
    if (resp && resp.status === 401) throw new AuthError('Your Lexi session ended.', { status: 401 });
    if (resp && resp.ok) {
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('text/event-stream') && resp.body) {
        const other = { convId, lastSeq: 0, terminal: false };
        // Read the earlier answer to its end (or a drop); the next look says.
        await readSSEBody(resp.body, other, () => {}, signal);
      } else {
        let data = null;
        try {
          data = await resp.json();
        } catch {
          /* unreadable */
        }
        if (!data || data.status !== 'generating') return true;
      }
    }
    await sleep(delay, signal);
    delay = Math.min(delay * 2, BUSY_WAIT_MAX_DELAY_MS);
  }
  return false;
}

/** The text of the assistant answer after the last user message, as saved. */
function savedAnswerText(messages) {
  if (!Array.isArray(messages) || !messages.length) return '';
  const last = messages[messages.length - 1];
  if (!last || last.is_user_message) return '';
  const fromBlocks = blocksText(last.content_blocks);
  if (fromBlocks) return fromBlocks;
  return String(last.display_content || last.content || '');
}

/** Joins the text blocks of a v2 block list, as the live stream would show them. */
export function blocksText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

/**
 * Reads an SSE ReadableStream to completion, parsing `event:`/`data:` line
 * pairs and dispatching each through the event map (mirror of the web app's
 * readSSEBody). Mutates `st` (convId/lastSeq/terminal) as it goes.
 *
 * A read that fails for any reason other than the caller's abort (Chrome's
 * "network error" TypeError on ERR_NETWORK_CHANGED, sleep/wake, a proxy reset)
 * is a dropped connection: it resolves `true` so the caller can re-attach.
 * An abort (Stop) still rejects.
 * @returns {Promise<boolean>} true when the connection dropped mid-stream.
 */
async function readSSEBody(streamBody, st, onEvent, signal) {
  if (!streamBody) return false;
  const reader = streamBody.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventType = null;
  let dropped = false;

  const onAbort = () => reader.cancel().catch(() => {});
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (aborted(signal) || (err && err.name === 'AbortError')) throw err;
        dropped = true;
        break;
      }
      const { done, value } = chunk;
      if (done) {
        if (buffer.trim()) eventType = processLines(buffer.split('\n'), eventType, st, onEvent);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      eventType = processLines(lines, eventType, st, onEvent);
      if (st.terminal) {
        reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return dropped;
}

/**
 * Processes a batch of raw SSE lines. Returns the carried event-type (so the
 * caller threads it across chunk boundaries, exactly like the web reader).
 */
function processLines(lines, eventType, st, onEvent) {
  let currentType = eventType;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('event:')) {
      currentType = trimmed.slice(6).trim();
    } else if (trimmed.startsWith('data:')) {
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || !currentType) continue;
      let data;
      try {
        data = JSON.parse(dataStr);
      } catch {
        continue;
      }
      dispatch(currentType, data, st, onEvent);
    }
  }
  return currentType;
}

// ---------------------------------------------------------------------------
// Event map — product SSE -> normalized events the panel/renderer consume.
// Seq-gated events (content_delta, block_start/delta/stop) are dropped when
// their seq <= the last applied one, so an idempotent reconnect replay is safe.
// Ephemeral events (tool_progress/build_tally/segment_title) carry no seq and
// are never gated. follow_up_questions is ignored: the panel suggests none.
// ---------------------------------------------------------------------------

function seqGate(st, data) {
  const seq = typeof data.seq === 'number' ? data.seq : null;
  if (seq === null) return true; // ungated
  if (seq <= st.lastSeq) return false;
  st.lastSeq = seq;
  return true;
}

function dispatch(type, data, st, onEvent) {
  switch (type) {
    case 'stream_start':
      if (data.conversation_id !== undefined && data.conversation_id !== null) {
        st.convId = data.conversation_id;
      }
      onEvent({ type: 'stream_start', conversationId: st.convId, publicUuid: data.public_uuid || null });
      break;

    // Legacy v1 cumulative/incremental text (seq-gated).
    case 'content_delta':
      if (!seqGate(st, data)) break;
      onEvent({ type: 'text', delta: data.content ?? '' });
      break;
    case 'token':
      onEvent({ type: 'text', delta: data.token ?? '' });
      break;

    case 'snapshot':
      st.lastSeq = data.seq ?? st.lastSeq;
      onEvent({ type: 'snapshot', content: data.content ?? '', blocks: data.blocks || [] });
      break;

    // v2 block streaming (seq-gated).
    case 'block_start':
      if (!seqGate(st, data)) break;
      onEvent(mapBlockStart(data));
      break;
    case 'block_delta':
      if (!seqGate(st, data)) break;
      onEvent(mapBlockDelta(data));
      break;
    case 'block_stop':
      if (!seqGate(st, data)) break;
      onEvent({ type: 'block_stop', blockIndex: data.block_index, final: data.final || null });
      break;

    // Ephemeral status lines (never seq-gated).
    case 'tool_progress':
      onEvent({ type: 'status_line', message: data.message || '', current: data.current, total: data.total });
      break;
    case 'build_tally':
      onEvent({ type: 'status_line', message: summarizeTally(data.rows), rows: data.rows || [] });
      break;
    case 'segment_title':
      onEvent({ type: 'status_line', message: data.segment_title || '' });
      break;

    case 'status':
      if (data.status === 'warning') onEvent({ type: 'banner', message: data.message || '' });
      else onEvent({ type: 'status_line', message: data.message || '' });
      break;

    // Live agentic narration the GP v2 pipeline emits for tool/search/
    // translation runs and the deep-research pipeline. Without these the
    // extension panel shows a blank assistant bubble with no progress while
    // the web app renders full step-by-step status for the same turn.
    case 'agent_status':
      if (data.message) onEvent({ type: 'status_line', message: data.message });
      break;
    case 'tool_status': {
      const msg = (data.messages && data.messages[0]) || data.message || data.tool_name || '';
      if (msg) onEvent({ type: 'status_line', message: msg });
      break;
    }
    case 'research_step':
      if (data.label || data.message) onEvent({ type: 'status_line', message: data.label || data.message });
      break;
    // Model reasoning (Deep-Think / drafting). Rendered into the same
    // collapsed thinking affordance the v2 block path uses.
    case 'thinking_delta':
    case 'self_thinking_delta':
      onEvent({ type: 'thinking', delta: data.delta ?? data.text ?? data.content ?? '' });
      break;

    case 'stream_complete':
      st.terminal = true;
      onEvent({ type: 'complete', data });
      break;
    case 'cancel':
      st.terminal = true;
      onEvent({ type: 'cancel' });
      break;
    case 'error':
      st.terminal = true;
      onEvent({ type: 'error', message: (data && data.error) || 'Lexi hit an error.' });
      break;

    default:
      // Unknown/future events are ignorable (liveness only) — like the web reader.
      break;
  }
}

function mapBlockStart(data) {
  const block = data.block || {};
  const bi = data.block_index;
  if (block.type === 'text') {
    return { type: 'block_start', blockIndex: bi, kind: 'text', purpose: block.purpose || 'answer' };
  }
  if (block.type === 'thinking') {
    return { type: 'block_start', blockIndex: bi, kind: 'thinking' };
  }
  if (block.type === 'tool_use') {
    return {
      type: 'block_start',
      blockIndex: bi,
      kind: 'tool',
      toolId: block.id,
      name: block.name,
      status: block.status || 'running',
    };
  }
  if (block.type === 'artifact') {
    return {
      type: 'block_start',
      blockIndex: bi,
      kind: 'artifact',
      artifactId: block.artifact_id,
      title: block.title || 'Draft',
      artifactKind: block.kind,
      version: block.version || null,
    };
  }
  if (block.type === 'interaction_request') {
    // Lexi stopped to ask the user something (its ask_user card).
    return {
      type: 'block_start',
      blockIndex: bi,
      kind: 'question',
      title: block.title || '',
      context: block.context || '',
      questions: Array.isArray(block.questions) ? block.questions : [],
    };
  }
  return { type: 'block_start', blockIndex: bi, kind: block.type || 'unknown' };
}

/**
 * Lexi's question card as text for the answer bubble: the panel has no card
 * of its own, and the user answers in the message box.
 */
export function questionCardText({ title, context, questions }) {
  const lines = [];
  if (title) lines.push(`**${title}**`);
  if (context) lines.push(context);
  const many = questions.length > 1;
  questions.forEach((q, i) => {
    if (!q || !q.prompt) return;
    lines.push(`${many ? `${i + 1}. ` : ''}${q.prompt}`);
    for (const option of q.options || []) {
      if (!option || !option.label) continue;
      lines.push(`- ${option.label}${option.description ? `: ${option.description}` : ''}`);
    }
  });
  if (!lines.length) return '';
  lines.push('Reply below to answer.');
  return `\n\n${lines.join('\n\n')}\n`;
}

function mapBlockDelta(data) {
  const bi = data.block_index;
  const delta = data.delta || {};
  switch (delta.kind) {
    case 'text':
      return { type: 'block_delta', blockIndex: bi, kind: 'text', delta: delta.text || '' };
    case 'thinking':
      return { type: 'block_delta', blockIndex: bi, kind: 'thinking', delta: delta.text || '' };
    case 'input_json':
      return { type: 'block_delta', blockIndex: bi, kind: 'input_json', partialJson: delta.partial_json || '' };
    case 'artifact_content':
      return { type: 'block_delta', blockIndex: bi, kind: 'artifact_content', delta: delta.text || '' };
    default:
      return { type: 'block_delta', blockIndex: bi, kind: delta.kind || 'unknown' };
  }
}

function summarizeTally(rows) {
  if (!Array.isArray(rows) || !rows.length) return 'Building…';
  return rows
    .map((r) => `${r.label || r.key}: ${r.value ?? 0}${r.total ? `/${r.total}` : ''}`)
    .join(' · ');
}
