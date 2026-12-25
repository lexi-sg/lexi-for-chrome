// test/account-mode.spec.js
//
// Hermetic account-mode + product-chat verification. UNLIKE test/e2e.spec.js
// (which drives the real Anthropic API for Agent Mode / BYOK), this suite
// mocks the LEXI PRODUCT BACKEND with a local http server that emits the v2
// block-SSE frames per REAL_LEXI_SPEC.json's event map, so it is fully
// deterministic and needs no live network access, no ANTHROPIC_API_KEY, and
// no staging credentials. It seeds chrome.storage.local with
// AUTH_MODE='account' + a fake lexiext_ token (the "account-mode
// token-injection" e2e seam byok_fate documents as the PRIMARY seam for
// product-chat tests) and points LEXI_API_BASE at the mock via a test-only
// patched copy of src/config.js (same pattern buildTestExtensionCopy() in
// e2e.spec.js uses for manifest.json — identical product code, one
// intentional config deviation).
//
// Run: npx playwright test test/account-mode.spec.js
// (playwright.config.js's testMatch only auto-discovers e2e.spec.js/
// lite.spec.js by default — this file is run explicitly, by name, exactly
// like the referee instructions specify.)

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { test, expect, chromium } = require('@playwright/test');

const REPO_ROOT = path.resolve(__dirname, '..');
const { makePdf } = require('./make-pdf.js');
const FIXTURES_FILE = path.join(__dirname, 'test-fixtures.html');

// Mirrors src/config.js's MSG / STORAGE_KEYS byte-for-byte (plain
// Node/CommonJS test file — cannot `import` an ES module).
const STORAGE_KEYS = {
  AUTH_MODE: 'lexi_auth_mode',
  EXTENSION_TOKEN: 'lexi_extension_token',
  ACCOUNT_INFO: 'lexi_account_info',
};

const FAKE_TOKEN = 'lexiext_test_00000000000000000000000000000000';
const MOCK_ACCOUNT = { email: 'harshit@lexi.sg', first_name: 'Harshit', tier: 'paid' };
const MOCK_USAGE = { used: 3, limit: 100, period: 'month' };
const ANSWER_TEXT =
  'This lease has a risky auto-renewal clause and a broad indemnification clause worth flagging.';
const FOLLOW_UPS = ['What does the indemnification clause require?', 'Can the tenant terminate early?'];
// The model's reasoning, streamed before the answer; the panel shows only "Thinking".
const THINKING_TEXT = 'Investigating the renewal clause before answering.';
// A TOOL_STEPS answer's tool calls: [block id, tool name].
const TOOL_CALLS = [
  ['tool-1', 'browser_open_tab'],
  ['tool-2', 'browser_find_text'],
  ['tool-3', 'browser_read_page'],
];
// The user's earlier chats, as GET /api/extension/chats lists them.
const HISTORY = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Vishaka on Indian Kanoon',
    updated_at: new Date().toISOString(),
    messages: [
      { role: 'user', text: 'Find Vishaka v. State of Rajasthan.' },
      {
        role: 'assistant',
        text: 'Found it: **Vishaka v. State of Rajasthan**, (1997) 6 SCC 241 [WS1]. The case note is in the card below.',
        // Not sent by the backend today (saved messages are text only); the
        // panel shows them when it is.
        artifacts: [{ title: 'Vishaka_Case_Note.docx', kind: 'docx' }],
      },
    ],
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Lease renewal question',
    updated_at: '2026-11-02T10:00:00Z',
    messages: [{ role: 'user', text: 'Is the renewal automatic?' }],
  },
];

// A dropped answer: what streamed before the drop, and the rest after reconnect.
const DROP_HEAD = 'The lease runs for';
const DROP_TAIL = ' three years and renews automatically.';
// The earlier turn's answer a 409'd send waits out, and the waiting line.
const BUSY_TITLE = 'Lexi is still finishing your previous answer.';
const BUSY_SUB = 'Your message will send as soon as it’s done.';

// The name Lexi gives a new chat, once it has made one.
const NEW_CHAT_NAME = 'A fresh question about the lease';

// Markdown an answer may carry: a bold citation around an italic case name,
// italics holding bold, _underscore_ italics next to a snake_case word, HTML
// that must stay text, and a quoted passage with a nested quote and a list.
const MARKDOWN_ANSWER = [
  'Authorities cited:',
  '',
  '- ***Nilabati Behera v. State of Orissa*, (1993) 2 SCC 746:** compensation as a public-law remedy.',
  '- **_Vishaka_ guidelines** bind *every **employer** until* legislation, per _Article 141_; see file_name_here.',
  '- **<b>not html</b>** stays text.',
  '',
  'Its first sentence is:',
  '',
  '> “All employers should take appropriate steps',
  '> to prevent sexual harassment.”',
  '> > Nested',
  '> 1. one',
  '',
  'After the quote.',
].join('\n');

// A Key dates answer: a four-column table with 14 rows (one empty cell, one
// citation), then a two-column table.
const KEY_DATES_ROWS = [
  ['Customer', 'Must cease accessing Cloud Products and delete copies', 'On termination or expiry', 'Section 14.5'],
  ['Atlassian', 'Must delete Customer Data', 'Following expiration or termination', 'Unless prohibited by Law'],
  ['Customer', 'Must notify Atlassian of unauthorized access [WS1]', 'Promptly on becoming aware', '-'],
  ...Array.from({ length: 11 }, (_, i) => ['Both Parties', `Obligation ${i + 4}`, `Within ${i + 4} days`, 'None stated']),
];
const TABLE_ANSWER = [
  'Key dates and obligations:',
  '',
  '| Party | Obligation | Deadline / trigger | Condition |',
  '|---|---|---|---|',
  ...KEY_DATES_ROWS.map((r) => `| ${r.join(' | ')} |`),
  '',
  '| Term | Meaning |',
  '|---|---|',
  '| Effective date | October 1, 2026 |',
  '| Notice period | 30 days |',
].join('\n');

// Eight records with a unique first column: collapsed to 4, no category head.
const TABLE8_ANSWER = [
  '| Clause | Obligation | Deadline | Condition |',
  '|---|---|---|---|',
  ...Array.from({ length: 8 }, (_, i) => `| Clause ${i + 1} | Duty ${i + 1} | Day ${i + 1} | None |`),
].join('\n');

// A web-search answer: the tool's stop carries the sources, the text cites
// them out of order and repeats one; "[2020] SGCA 1" is not a source tag.
const WEB_SOURCES = [
  { marker: 'WS3', type: 'ws', title: 'Sexual Harassment of Women at Workplace Act, 2013', url: 'https://www.indiacode.nic.in/handle/123456789/2104' },
  { marker: 'WS4', type: 'ws', title: 'Vishaka v. State of Rajasthan', url: 'https://indiankanoon.org/doc/1031794/' },
];
const WEB_RESULT_SOURCES = [
  { id: 'WS5', title: 'Workplace harassment law in India', url: 'https://www.livelaw.in/top-stories/posh-act-explained' },
  { id: 'WS4', title: 'Duplicate that must not win', url: 'https://example.com/dup' },
];
const CITE_ANSWER = [
  'The Act came out of the Vishaka guidelines [WS5][WS3][WS4].',
  '',
  '---',
  '',
  'Courts still read it with *Vishaka* in mind [WS3], as in [2020] SGCA 1 and `13 August 1997`.',
  '',
  'Full text (see https://indiankanoon.org/doc/1031794/).',
].join('\n');

// ---------------------------------------------------------------------------
// Mock product backend — a real local http.Server (not a Playwright route
// stub) implementing exactly the two endpoints account-mode chat needs:
// GET /api/extension/auth/session (account chip + usage meter) and
// POST /llm/chat (v2 block-SSE). Records every request so tests can assert
// on headers/body (Bearer auth, page_context, no x-api-key).
// ---------------------------------------------------------------------------
function startMockBackend() {
  const calls = [];
  // A SLOW_STREAM answer starts and then hangs until the client goes away.
  const slow = { closed: false };
  // Flipped by a TRIGGER_DEAD chat message: the token is revoked, so the
  // session endpoint answers 401 too.
  let sessionDead = false;
  // How often the panel has asked for a new chat's name (see below).
  let newChatLooks = 0;
  // What GET /llm/chat/{id}/status answers next: 'idle' (JSON), 'resume'
  // (SSE: snapshot + the rest of a dropped answer), 'done' (JSON: the turn
  // ended while the client was away, with the saved answer) or 'busy' (SSE:
  // an earlier turn finishing slowly, then idle).
  let statusPlan = 'idle';
  // A BUSY_ONCE / BUSY_HOLD message answers 409 the first time it is sent.
  const busyServed = new Set();

  function writeSse(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  function handleSession(req, res) {
    calls.push({ url: req.url, method: req.method, headers: req.headers, body: '' });
    if (sessionDead) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Invalid or expired token' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ account: MOCK_ACCOUNT, usage: MOCK_USAGE, models: ['claude-sonnet-5'] }));
  }

  function handleChat(req, res, body) {
    calls.push({ url: req.url, method: req.method, headers: req.headers, body });
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      /* malformed body — fall through with {} */
    }
    const userMessage = parsed.user_message || '';

    if (/BUSY_ONCE|BUSY_HOLD/.test(userMessage) && !busyServed.has(userMessage)) {
      // The earlier turn still holds the conversation's generation lock.
      busyServed.add(userMessage);
      statusPlan = /BUSY_HOLD/.test(userMessage) ? 'hold' : 'busy';
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          detail: { code: 'generation_in_progress', message: 'Still answering in this conversation' },
        }),
      );
      return;
    }

    if (/TRIGGER_DEAD/.test(userMessage)) sessionDead = true;
    if (/TRIGGER_503/.test(userMessage)) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"detail":"Service Unavailable"}');
      return;
    }
    if (/LOST_EARLY/.test(userMessage)) {
      // The connection dies before stream_start names the conversation.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': keep-alive\n\n');
      setTimeout(() => res.socket && res.socket.destroy(), 200);
      return;
    }
    if (/TRIGGER_401|TRIGGER_DEAD/.test(userMessage)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Invalid or expired token' }));
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    // A message that goes on with an opened chat (sent by its uuid) streams in that chat.
    const publicUuid = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : 'mock-conv-uuid';
    writeSse(res, 'stream_start', { conversation_id: 4242, public_uuid: publicUuid });
    writeSse(res, 'thinking_delta', { delta: THINKING_TEXT });
    writeSse(res, 'block_start', { seq: 1, block_index: 0, block: { type: 'text', purpose: 'answer' } });

    if (/TOOL_STEPS/.test(userMessage)) {
      // Three tool calls (the second fails, the third never stops), then the answer.
      TOOL_CALLS.forEach(([id, name], i) => {
        writeSse(res, 'block_start', {
          seq: 10 + i * 2,
          block_index: i + 1,
          block: { type: 'tool_use', id, name, status: 'running' },
        });
        if (i < 2) {
          writeSse(res, 'block_stop', {
            seq: 11 + i * 2,
            block_index: i + 1,
            final: { status: i === 1 ? 'error' : 'ok' },
          });
        }
      });
    }

    if (/DROP_MIDWAY|DROP_DONE/.test(userMessage)) {
      // Part of the answer, then the connection dies (as on ERR_NETWORK_CHANGED).
      // The server goes on generating; the status endpoint has the rest.
      writeSse(res, 'block_delta', { seq: 2, block_index: 0, delta: { kind: 'text', text: DROP_HEAD } });
      statusPlan = /DROP_DONE/.test(userMessage) ? 'done' : 'resume';
      setTimeout(() => res.socket && res.socket.destroy(), 300);
      return;
    }

    if (/STREAM_ERROR/.test(userMessage)) {
      writeSse(res, 'error', { error: 'Lexi hit an error while answering.' });
      res.end();
      return;
    }

    if (/CITE_SAMPLE/.test(userMessage)) {
      // Seqs below the answer's (2), so the client's seq gate keeps the text.
      writeSse(res, 'block_start', {
        seq: 1.1,
        block_index: 1,
        block: { type: 'tool_use', id: 'ws-1', name: 'web_search', status: 'running' },
      });
      writeSse(res, 'block_stop', {
        seq: 1.2,
        block_index: 1,
        final: { status: 'ok', result: { content: '…', sources: WEB_RESULT_SOURCES }, citations_lookup: WEB_SOURCES },
      });
    }

    if (/ARTIFACT_SAMPLE/.test(userMessage)) {
      writeSse(res, 'block_start', {
        seq: 1.1,
        block_index: 1,
        block: { type: 'artifact', artifact_id: 'art-1', kind: 'docx', title: 'Vishaka_Case_Note.docx', version: 1 },
      });
      writeSse(res, 'block_stop', { seq: 1.2, block_index: 1, final: null });
    }

    if (/SLOW_STREAM/.test(userMessage)) {
      writeSse(res, 'block_delta', { seq: 2, block_index: 0, delta: { kind: 'text', text: 'The lease runs for' } });
      res.on('close', () => {
        slow.closed = true;
      });
      return; // never finishes on its own
    }

    const finish = () => {
      writeSse(res, 'block_delta', {
        seq: 2,
        block_index: 0,
        delta: {
          kind: 'text',
          text: /MARKDOWN_SAMPLE/.test(userMessage)
            ? MARKDOWN_ANSWER
            : /TABLE8_SAMPLE/.test(userMessage)
              ? TABLE8_ANSWER
            : /TABLE_SAMPLE/.test(userMessage)
              ? TABLE_ANSWER
              : /CITE_SAMPLE/.test(userMessage)
                ? CITE_ANSWER
                : /ARTIFACT_SAMPLE/.test(userMessage)
                  ? 'I drafted the case note. Open it in Lexi from the card below.'
                  : ANSWER_TEXT,
        },
      });
      writeSse(res, 'block_stop', { seq: 3, block_index: 0, final: { status: 'done' } });
      writeSse(res, 'follow_up_questions', { follow_up_questions: FOLLOW_UPS });
      writeSse(res, 'stream_complete', { seq: 4 });
      res.end();
    };
    // SLOW_REPLY holds the answer open, so a test can act mid-answer.
    if (/SLOW_REPLY/.test(userMessage)) setTimeout(finish, 2500);
    else finish();
  }

  function handleStatus(req, res) {
    calls.push({ url: req.url, method: req.method, headers: req.headers, body: '' });
    const plan = statusPlan;
    if (plan === 'hold') {
      // An earlier answer that keeps going until the client leaves.
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      writeSse(res, 'snapshot', { seq: 1, content: 'Earlier answer', messages: [] });
      res.on('close', () => {
        statusPlan = 'idle';
      });
      return;
    }
    if (plan === 'resume' || plan === 'busy') {
      statusPlan = 'idle';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (plan === 'resume') {
        writeSse(res, 'snapshot', {
          seq: 2,
          content: DROP_HEAD,
          blocks: [{ type: 'text', text: DROP_HEAD }],
          messages: [],
        });
        writeSse(res, 'block_delta', { seq: 3, block_index: 0, delta: { kind: 'text', text: DROP_TAIL } });
        writeSse(res, 'block_stop', { seq: 4, block_index: 0, final: { status: 'done' } });
        writeSse(res, 'stream_complete', { seq: 5 });
        res.end();
        return;
      }
      // An earlier answer finishing: slow enough for the waiting line to show.
      writeSse(res, 'snapshot', { seq: 1, content: 'Earlier answer', messages: [] });
      setTimeout(() => {
        writeSse(res, 'stream_complete', { seq: 2 });
        res.end();
      }, 1500);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (plan === 'done') {
      statusPlan = 'idle';
      res.end(
        JSON.stringify({
          status: 'completed',
          messages: [
            { is_user_message: true, content: 'DROP_DONE question' },
            {
              is_user_message: false,
              content: DROP_HEAD + DROP_TAIL,
              content_blocks: [{ type: 'text', text: DROP_HEAD + DROP_TAIL }],
            },
          ],
        }),
      );
      return;
    }
    res.end(JSON.stringify({ status: 'idle', messages: [] }));
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && /^\/llm\/chat\/[^/]+\/status/.test(req.url)) {
      handleStatus(req, res);
      return;
    }
    if (req.method === 'POST' && /^\/llm\/chat\/[^/]+\/cancel/.test(req.url)) {
      calls.push({ url: req.url, method: req.method, headers: req.headers, body: '' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"cancelled"}');
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/extension/auth/session')) {
      handleSession(req, res);
      return;
    }
    if (req.method === 'POST' && req.url === '/llm/chat') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => handleChat(req, res, body));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/extension/chats')) {
      calls.push({ url: req.url, method: req.method, headers: req.headers, body: '' });
      // A new chat (the mock's own uuid) is named in the background: the
      // first look finds no name yet, the next one has it.
      if (req.url.startsWith('/api/extension/chats/mock-conv-uuid/messages')) {
        newChatLooks += 1;
        const name = newChatLooks > 1 ? NEW_CHAT_NAME : 'Untitled chat';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'mock-conv-uuid', name, messages: [] }));
        return;
      }
      const opened = /^\/api\/extension\/chats\/([^/?]+)\/messages/.exec(req.url);
      const chat = opened && HISTORY.find((c) => c.id === decodeURIComponent(opened[1]));
      if (opened && !chat) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"detail":"Chat not found"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chat
            ? { id: chat.id, name: chat.name, messages: chat.messages }
            : HISTORY.map(({ id, name, updated_at }) => ({ id, name, updated_at })),
        ),
      );
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  return { server, calls, slow, resetNewChatLooks: () => (newChatLooks = 0) };
}

// ---------------------------------------------------------------------------
// Test-only extension copy: identical product code, config.js's staging
// apiBase rewritten to the mock server's loopback origin (mirrors
// buildTestExtensionCopy()'s manifest-only patch in e2e.spec.js), plus the
// same `<all_urls>` host_permissions promotion so content-script injection
// works against the loopback fixtures page.
// ---------------------------------------------------------------------------
function buildAccountModeExtensionCopy(mockOrigin, { strict = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-account-mode-ext-'));
  for (const entry of ['manifest.json', 'icons', 'src']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(dir, entry), { recursive: true });
  }

  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // strict: the store's permission model (no host access to pages until the
  // user grants it); only the mock backend is reachable.
  manifest.host_permissions = [
    ...(manifest.host_permissions || []),
    ...(strict ? [] : ['<all_urls>']),
    `${mockOrigin}/*`,
  ];
  const csp = manifest.content_security_policy || {};
  if (csp.extension_pages && !csp.extension_pages.includes(mockOrigin)) {
    csp.extension_pages = `${csp.extension_pages} ${mockOrigin}`;
  }
  manifest.content_security_policy = csp;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  // The backend channel is now RUNTIME-resolved (getActiveConfig): with no
  // cached LEXI_CHANNEL_CONFIG the extension falls back to the baked
  // DEFAULT_CHANNEL ('production'), so point CHANNELS.production.api_base at the
  // mock. (In production this host is baked + allowlisted; here we rewrite the
  // baked default itself, which getActiveConfig returns without an allowlist
  // check — the loopback mock would fail the allowlist if fed through the
  // fetched-config path, so it MUST be the baked default that carries it.)
  const configPath = path.join(dir, 'src', 'config.js');
  let configSrc = fs.readFileSync(configPath, 'utf8');
  const before = configSrc;
  configSrc = configSrc.replace(
    /api_base:\s*'https:\/\/api\.getlexi\.io'/,
    `api_base: '${mockOrigin}'`,
  );
  if (configSrc === before) {
    throw new Error('buildAccountModeExtensionCopy: failed to patch CHANNELS.production.api_base — config.js shape changed');
  }
  // Neutralize the control-plane URL so the startup refreshChannelConfig() can
  // never reach (and cache) the REAL prod runtime-config — which would override
  // the baked-default patch above and send chat to real prod instead of the
  // mock. Pointing it at an unimplemented mock path makes the fetch 404, so the
  // refresh fails safe and getActiveConfig keeps returning the patched default.
  const beforeUrl = configSrc;
  configSrc = configSrc.replace(
    /export const RUNTIME_CONFIG_URL = '[^']*';/,
    `export const RUNTIME_CONFIG_URL = '${mockOrigin}/__no_runtime_config__';`,
  );
  if (configSrc === beforeUrl) {
    throw new Error('buildAccountModeExtensionCopy: failed to patch RUNTIME_CONFIG_URL — config.js shape changed');
  }
  fs.writeFileSync(configPath, configSrc, 'utf8');

  return dir;
}

test.describe('account mode — hermetic product-chat (mocked backend)', () => {
  /** @type {import('@playwright/test').BrowserContext} */
  let context;
  /** @type {import('@playwright/test').Page} */
  let fixturesPage;
  /** @type {import('@playwright/test').Page} */
  let panel;
  /** @type {http.Server} */
  let fixturesServer;
  /** @type {http.Server} */
  let mockServer;
  let mockCalls;
  let mockSlow;
  let resetNewChatLooks;
  let fixturesUrl;
  let mockOrigin;
  let extensionId;
  let userDataDir;
  let testExtensionDir;

  test.beforeAll(async () => {
    // ---- 1. Serve the fixture (lease clauses) over loopback HTTP ----------
    const fixtureHtml = fs.readFileSync(FIXTURES_FILE);
    fixturesServer = http.createServer((req, res) => {
      if (req.url === '/' || req.url?.startsWith('/test-fixtures.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fixtureHtml);
      } else if (req.url?.startsWith('/other/')) {
        // A second page per name, for the tab-following test.
        const name = req.url.slice('/other/'.length).replace(/[^a-z0-9-]/gi, '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<title>Other page ${name}</title><p>Security deposit schedule for page ${name}.</p>`);
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    await new Promise((resolve) => fixturesServer.listen(0, '127.0.0.1', resolve));
    fixturesUrl = `http://127.0.0.1:${fixturesServer.address().port}/test-fixtures.html`;

    // ---- 2. Start the mock product backend --------------------------------
    const mock = startMockBackend();
    mockServer = mock.server;
    mockCalls = mock.calls;
    mockSlow = mock.slow;
    resetNewChatLooks = mock.resetNewChatLooks;
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    mockOrigin = `http://127.0.0.1:${mockServer.address().port}`;

    // ---- 3. Launch the extension (test-only copy, apiBase -> mock) --------
    testExtensionDir = buildAccountModeExtensionCopy(mockOrigin);
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-account-mode-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel: 'chromium',
      args: [
        `--disable-extensions-except=${testExtensionDir}`,
        `--load-extension=${testExtensionDir}`,
        '--no-first-run',
      ],
    });

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    extensionId = new URL(sw.url()).host;

    const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
    expect(manifest.name).toContain('Lexi');

    // ---- 4. Seed account-mode storage (the primary e2e seam) --------------
    await sw.evaluate(
      async ({ keys, token, account }) => {
        await chrome.storage.local.set({
          [keys.AUTH_MODE]: 'account',
          [keys.EXTENSION_TOKEN]: token,
          [keys.ACCOUNT_INFO]: account,
        });
      },
      { keys: STORAGE_KEYS, token: FAKE_TOKEN, account: MOCK_ACCOUNT },
    );

    // ---- 5. Open the fixtures tab, then the panel as a plain tab ----------
    fixturesPage = await context.newPage();
    await fixturesPage.goto(fixturesUrl, { waitUntil: 'load' });

    const tabId = await sw.evaluate(
      () =>
        new Promise((resolve) => {
          chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => resolve(tabs[0]?.id));
        }),
    );
    expect(tabId, 'could not resolve the fixtures tab id').toBeTruthy();

    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html?testTabId=${tabId}`, {
      waitUntil: 'load',
    });
  });

  test.afterAll(async () => {
    if (context) await context.close();
    for (const server of [fixturesServer, mockServer]) {
      if (server) await new Promise((resolve) => server.close(resolve));
    }
    for (const dir of [userDataDir, testExtensionDir]) {
      if (!dir) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup only */
      }
    }
  });

  test('signed in: chat history and new chat show, and no account email chip', async () => {
    await expect(panel.locator('#new-chat-btn'), 'new chat stayed hidden in account mode').toBeVisible({ timeout: 10_000 });
    await expect(panel.locator('#history-btn')).toBeVisible();
    await expect(panel.locator('#account-chip')).toHaveCount(0);
    await expect(panel.locator('body')).not.toContainText(MOCK_ACCOUNT.email);

    // Sign-in screen must NOT be showing once authenticated.
    await expect(panel.locator('#signin-screen')).toBeHidden();
  });

  test('a chat send POSTs /llm/chat with Bearer auth + page_context carrying the fixture lease text', async () => {
    mockCalls.length = 0;

    await panel.locator('#prompt-input').fill('Flag anything risky in this lease.');
    await panel.locator('#composer').locator('#send-btn').click();

    await expect
      .poll(() => mockCalls.filter((c) => c.url === '/llm/chat').length, {
        timeout: 15_000,
        message: 'no POST /llm/chat request reached the mock backend',
      })
      .toBeGreaterThan(0);

    const chatCall = mockCalls.find((c) => c.url === '/llm/chat');
    expect(chatCall.method).toBe('POST');
    expect(chatCall.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(chatCall.headers['x-api-key'], 'chat-mode request must NOT carry a raw x-api-key header').toBeUndefined();

    const parsedBody = JSON.parse(chatCall.body);
    expect(parsedBody.metadata.source_channel).toBe('chrome_extension');
    expect(parsedBody.metadata.page_context, 'page_context missing from the request body').toBeTruthy();
    expect(/auto-renew|indemnif|arbitration/i.test(parsedBody.metadata.page_context.text)).toBe(true);
  });

  test('streamed v2 block-SSE frames render the answer, its reasoning shows only as "Thinking", and no follow-up questions are suggested', async () => {
    const messages = panel.locator('#messages');
    await expect
      .poll(async () => (await messages.textContent()) || '', {
        timeout: 15_000,
        message: 'streamed answer text never rendered into #messages',
      })
      .toEqual(expect.stringContaining('auto-renewal'));

    await expect(messages.locator('.lexi-thinking-text').last()).toHaveText('Thinking');
    await expect(messages).not.toContainText(THINKING_TEXT);

    // The backend still sends its follow-up questions after the answer; the
    // panel shows none of them.
    await expect(panel.locator('#send-btn')).toBeVisible({ timeout: 10_000 });
    await panel.waitForTimeout(1000);
    for (const q of FOLLOW_UPS) await expect(messages).not.toContainText(q);
  });

  test('while an answer streams, Send becomes Stop; Stop ends it and brings Send back', async () => {
    await panel.locator('#prompt-input').fill('SLOW_STREAM: how long is the lease?');
    await panel.locator('#send-btn').click();

    const answer = panel.locator('.lexi-msg-assistant').last();
    await expect(answer).toContainText('The lease runs for', { timeout: 15_000 });
    await expect(panel.locator('#chat-stop-btn')).toBeVisible();
    await expect(panel.locator('#chat-stop-btn')).toHaveText('Stop');
    await expect(panel.locator('#send-btn')).toBeHidden();

    await panel.locator('#chat-stop-btn').click();
    await expect(panel.locator('#messages .lexi-note').last()).toHaveText('Stopped.', { timeout: 10_000 });
    await expect(panel.locator('#chat-stop-btn')).toBeHidden();
    await expect(panel.locator('#send-btn')).toBeVisible();
    await expect(panel.locator('#send-btn')).toBeEnabled();
    await expect(answer).toContainText('The lease runs for');
    await expect.poll(() => mockSlow.closed, { message: 'the stopped answer kept its connection open' }).toBe(true);
  });

  test('answers render nested bold/italic and quoted passages, never raw markers', async () => {
    await panel.locator('#prompt-input').fill('MARKDOWN_SAMPLE please.');
    await panel.locator('#send-btn').click();

    const body = panel.locator('.lexi-msg-assistant .lexi-msg-body').last();
    await expect(body).toContainText('After the quote.', { timeout: 15_000 });
    expect(await body.innerHTML()).toBe(
      [
        '<p>Authorities cited:</p>',
        '<ul>',
        '<li><strong><em>Nilabati Behera v. State of Orissa</em>, (1993) 2 SCC 746:</strong> compensation as a public-law remedy.</li>',
        '<li><strong><em>Vishaka</em> guidelines</strong> bind <em>every <strong>employer</strong> until</em> legislation, per <em>Article 141</em>; see file_name_here.</li>',
        '<li><strong>&lt;b&gt;not html&lt;/b&gt;</strong> stays text.</li>',
        '</ul>',
        '<p>Its first sentence is:</p>',
        '<blockquote>',
        '<p>“All employers should take appropriate steps to prevent sexual harassment.”</p>',
        '<blockquote><p>Nested</p></blockquote>',
        '<ol><li value="1">one</li></ol>',
        '</blockquote>',
        '<p>After the quote.</p>',
      ].join(''),
    );
    const text = await body.innerText();
    expect(text).not.toContain('*');
    expect(text).not.toMatch(/^>/m);
  });

  /** Records what the Copy buttons put on the clipboard (both flavours). */
  async function stubClipboard(page) {
    await page.evaluate(() => {
      window.__clip = [];
      navigator.clipboard.write = async (items) => {
        for (const item of items) {
          const out = {};
          for (const type of item.types) out[type] = await (await item.getType(type)).text();
          window.__clip.push(out);
        }
      };
    });
  }
  const lastClip = (page) => page.evaluate(() => window.__clip[window.__clip.length - 1]);

  test('tables: four columns read as records at 400px, two stay a grid; long record tables open on 4 rows; Copy table gives TSV + HTML', async () => {
    const size = panel.viewportSize();
    await panel.setViewportSize({ width: 400, height: 900 });
    await stubClipboard(panel);
    await panel.locator('#prompt-input').fill('TABLE_SAMPLE please.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });

    const msg = panel.locator('.lexi-msg-assistant').last();
    const wide = msg.locator('.lexi-table[data-cols="4"]');
    const narrow = msg.locator('.lexi-table[data-cols="2"]');
    await expect(wide).toHaveCount(1);
    await expect(narrow).toHaveCount(1);
    await expect(wide.locator('.lexi-table-count')).toHaveText('Table, 14 rows');

    // Records: no sideways scroll, the cells of a row stacked, each labelled.
    const fits = await wide.evaluate((n) => n.scrollWidth <= n.clientWidth + 1);
    expect(fits, 'the 4-column table scrolls sideways').toBe(true);
    const firstRow = wide.locator('tbody tr').first();
    const cells = firstRow.locator('td');
    const boxes = await Promise.all([0, 1, 2, 3].map((i) => cells.nth(i).boundingBox()));
    for (let i = 1; i < 4; i++) expect(boxes[i].y).toBeGreaterThan(boxes[i - 1].y);
    expect(await cells.nth(2).getAttribute('data-label')).toBe('Deadline / trigger');
    expect(await cells.nth(2).evaluate((n) => getComputedStyle(n, '::before').content)).toBe('"Deadline / trigger"');
    await expect(cells.nth(2)).toBeVisible();
    // The empty "-" cell is left out of its record.
    await expect(wide.locator('tbody tr').nth(2).locator('td').nth(3)).toBeHidden();
    // The citation in a cell is a marker, not raw text.
    await expect(wide).not.toContainText('[WS1]');

    // Two columns: a real grid.
    expect(await narrow.locator('td').first().evaluate((n) => getComputedStyle(n).display)).toBe('table-cell');
    const r = await narrow.locator('tbody tr').first().locator('td').evaluateAll((ns) => ns.map((n) => n.getBoundingClientRect().y));
    expect(Math.abs(r[0] - r[1])).toBeLessThan(2);

    // A repeating first column (Customer, Atlassian, Both Parties…) is a
    // category label, not the record's heading; the 2-column grid has none.
    await expect(wide).toHaveAttribute('data-head', 'category');
    await expect(narrow).not.toHaveAttribute('data-head', /.*/);
    const label = await firstRow.locator('td').first().evaluate((n) => getComputedStyle(n).fontSize);
    expect(label).toBe('11.5px');

    // 14 records: 4 shown, then "Show all".
    const rows = wide.locator('tbody tr');
    await expect(rows.nth(3)).toBeVisible();
    await expect(rows.nth(4)).toBeHidden();
    const more = wide.locator('.lexi-table-more');
    await expect(more).toHaveText('Show all 14 rows');

    // Copy table copies every row, hidden ones too.
    await wide.locator('.lexi-copy-table').click();
    await expect(wide.locator('.lexi-copy-table')).toContainText('Copied');
    const clip = await lastClip(panel);
    const tsv = clip['text/plain'].split('\n');
    expect(tsv).toHaveLength(15);
    expect(tsv[0]).toBe('Party\tObligation\tDeadline / trigger\tCondition');
    expect(tsv[1]).toBe(KEY_DATES_ROWS[0].join('\t'));
    expect(tsv[3]).toBe('Customer\tMust notify Atlassian of unauthorized access [1]\tPromptly on becoming aware\t-');
    expect(tsv[14]).toBe(KEY_DATES_ROWS[13].join('\t'));
    expect(clip['text/html']).toContain('<table><thead><tr><th>Party</th>');
    expect(clip['text/html']).toContain('<td>Section 14.5</td>');

    await more.click();
    await expect(rows.nth(13)).toBeVisible();
    await expect(more).toHaveCount(0);
    await expect(rows.nth(4)).toBeFocused();

    await panel.setViewportSize(size);
  });

  test('tables: eight records show 4 and Show all; a unique first column stays the heading', async () => {
    await panel.locator('#prompt-input').fill('TABLE8_SAMPLE please.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    const table = panel.locator('.lexi-msg-assistant').last().locator('.lexi-table[data-cols="4"]');
    await expect(table.locator('.lexi-table-count')).toHaveText('Table, 8 rows');
    await expect(table).not.toHaveAttribute('data-head', /.*/);
    const rows = table.locator('tbody tr');
    await expect(rows.nth(3)).toBeVisible();
    await expect(rows.nth(4)).toBeHidden();
    await expect(table.locator('.lexi-table-more')).toHaveText('Show all 8 rows');
  });

  test('web sources: [WS] markers become numbered links in order, a Sources list follows; rules, bare links and Copy answer work', async () => {
    await stubClipboard(panel);
    await panel.locator('#prompt-input').fill('CITE_SAMPLE please.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });

    const msg = panel.locator('.lexi-msg-assistant').last();
    const body = msg.locator('.lexi-msg-body');
    await expect(body).not.toContainText('[WS');
    await expect(body).toContainText('[2020] SGCA 1');
    const cites = body.locator('.lexi-cite');
    // [WS5][WS3][WS4] then [WS3] again: 1 2 3 2.
    await expect(cites).toHaveText(['1', '2', '3', '2']);
    await expect(cites.nth(0)).toHaveAttribute('href', WEB_RESULT_SOURCES[0].url);
    await expect(cites.nth(1)).toHaveAttribute('href', WEB_SOURCES[0].url);
    // The citation entry wins over a web result with the same id.
    await expect(cites.nth(2)).toHaveAttribute('href', WEB_SOURCES[1].url);
    await expect(cites.nth(2)).toHaveAttribute('aria-label', 'Source 3: Vishaka v. State of Rajasthan');
    await expect(cites.nth(0)).toHaveAttribute('target', '_blank');

    const sources = msg.locator('details.lexi-sources');
    await expect(sources).toHaveAttribute('open', '');
    await expect(sources.locator('summary')).toHaveText('Sources3');
    await expect(sources.locator('.lexi-src-title')).toHaveText([
      WEB_RESULT_SOURCES[0].title,
      WEB_SOURCES[0].title,
      WEB_SOURCES[1].title,
    ]);
    await expect(sources.locator('.lexi-src-host')).toHaveText(['livelaw.in', 'indiacode.nic.in', 'indiankanoon.org']);
    // Order inside the message: body, then sources, then the Copy row.
    const order = await msg.evaluate((n) => [...n.children].map((c) => c.className));
    expect(order.slice(-3)).toEqual(['lexi-msg-body', 'lexi-sources', 'lexi-msg-actions']);

    // A marker run holds the word before it and the punctuation after it, so
    // it never breaks across lines; no space is left before the first marker.
    const runs = body.locator('.lexi-cite-run');
    await expect(runs).toHaveText(['guidelines123.', 'mind2,']);
    expect(await runs.first().evaluate((n) => getComputedStyle(n).whiteSpace)).toBe('nowrap');
    expect(await body.locator('p').first().textContent()).toBe('The Act came out of the Vishaka guidelines123.');
    expect(await body.locator('p').first().evaluate((n) => /[\u00a0\u2060]/.test(n.textContent))).toBe(false);

    // A rule and a bare link (trailing ")." outside it); inline code stays code.
    await expect(body.locator('hr.lexi-hr')).toHaveCount(1);
    const auto = body.locator('a', { hasText: 'indiankanoon.org/doc/1031794' });
    await expect(auto).toHaveAttribute('href', 'https://indiankanoon.org/doc/1031794/');
    await expect(auto).toHaveText('indiankanoon.org/doc/1031794');
    expect(await body.locator('p').last().textContent()).toBe('Full text (see indiankanoon.org/doc/1031794).');
    await expect(body.locator('code')).toHaveText('13 August 1997');

    // Copy answer: markdown + rich text, markers as [n], sources listed.
    const copy = msg.locator('.lexi-copy-answer');
    await expect(copy).toBeVisible();
    await copy.click();
    await expect(copy).toContainText('Copied');
    const clip = await lastClip(panel);
    expect(clip['text/plain']).toContain('The Act came out of the Vishaka guidelines [1][2][3].');
    expect(clip['text/plain']).toContain('[2020] SGCA 1');
    expect(clip['text/plain']).toContain(`Sources\n1. ${WEB_RESULT_SOURCES[0].title} (${WEB_RESULT_SOURCES[0].url})`);
    expect(clip['text/html']).toContain('guidelines [1][2][3].');
    expect(clip['text/html']).toContain('in mind [2], as in');
    expect(clip['text/plain']).toContain('in mind [2], as in');
    expect(clip['text/html']).toContain('<hr>');
    expect(clip['text/html']).toContain(`<li><a href="${WEB_SOURCES[1].url}">`);
    expect(clip['text/html']).not.toContain('class=');
    expect(clip['text/html']).not.toContain('Thinking');
    await expect(copy).toContainText('Copy', { timeout: 5_000 });
    await expect(copy).not.toContainText('Copied', { timeout: 5_000 });

    // Only the latest answer keeps its Copy row showing without hover.
    const older = panel.locator('.lexi-msg-assistant:not(.is-latest) .lexi-msg-actions').last();
    await panel.mouse.move(0, 0);
    expect(await older.evaluate((n) => getComputedStyle(n).opacity)).toBe('0');
    expect(await msg.locator('.lexi-msg-actions').evaluate((n) => getComputedStyle(n).opacity)).toBe('1');
  });

  test('a drafted document shows as a card under the answer that opens the chat in Lexi', async () => {
    await panel.locator('#prompt-input').fill('ARTIFACT_SAMPLE please.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    const msg = panel.locator('.lexi-msg-assistant').last();
    const card = msg.locator('a.lexi-artifact-card');
    await expect(card).toHaveAttribute('data-state', 'ready');
    await expect(card.locator('.lexi-artifact-title')).toHaveText('Vishaka_Case_Note.docx');
    await expect(card.locator('.lexi-artifact-meta')).toHaveText('Word document');
    await expect(card.locator('.lexi-artifact-open')).toHaveText('Open in Lexi');
    expect(await card.getAttribute('href')).toMatch(/^https:\/\/app\.getlexi\.io\/chat\/mock-conv-uuid$/);
    await expect(msg.locator('.lexi-msg-body')).toHaveText('I drafted the case note. Open it in Lexi from the card below.');
    const next = await msg.locator('.lexi-msg-body').evaluate((n) => n.nextElementSibling.className);
    expect(next).toBe('lexi-artifact-cards');
  });

  test('a narrow panel: a one-line placeholder, a chip fade that lifts at the end; settings keep labels beside their values', async () => {
    const narrow = await context.newPage();
    await narrow.setViewportSize({ width: 320, height: 720 });
    await narrow.goto(panel.url(), { waitUntil: 'load' });
    await expect(narrow.locator('#new-chat-btn')).toBeVisible({ timeout: 10_000 });
    const input = await narrow.locator('#prompt-input').evaluate((n) => ({ sh: n.scrollHeight, ch: n.clientHeight }));
    expect(input.sh).toBeLessThanOrEqual(input.ch);
    const chips = narrow.locator('#quick-actions');
    await expect(chips).toHaveClass(/has-more/);
    await chips.evaluate((n) => { n.scrollLeft = n.scrollWidth; });
    await expect(chips).not.toHaveClass(/has-more/);
    await chips.evaluate((n) => { n.scrollLeft = 0; });
    await expect(chips).toHaveClass(/has-more/);
    await narrow.close();

    const settings = await context.newPage();
    await settings.setViewportSize({ width: 400, height: 800 });
    await settings.goto(`chrome-extension://${extensionId}/src/options/options.html`, { waitUntil: 'load' });
    await expect(settings.locator('#account-signed-in')).toBeVisible({ timeout: 10_000 });
    const box = (sel) => settings.locator(sel).boundingBox();
    const plan = await box('#account-tier-text');
    const planLabel = await box('#account-signed-in .field-row .muted >> nth=0');
    expect(Math.abs(plan.y - planLabel.y)).toBeLessThan(4);
    const toggle = await box('#bridge-enabled');
    const toggleLabel = await box('label[for="bridge-enabled"]');
    expect(toggle.x).toBeGreaterThan(toggleLabel.x + toggleLabel.width);
    expect(Math.abs(toggle.y - toggleLabel.y)).toBeLessThan(12);
    await settings.setViewportSize({ width: 320, height: 800 });
    await settings.locator('#nano-download-btn').evaluate((n) => { n.hidden = false; });
    const nanoLabel = await box('label[for="nano-tier-toggle"]');
    const nanoNote = await box('#nano-tier-note');
    const download = await box('#nano-download-btn');
    expect(nanoNote.width).toBeGreaterThan(200);
    expect(download.y).toBeGreaterThanOrEqual(nanoNote.y + nanoNote.height);
    expect(nanoLabel.height).toBeLessThan(40);
    await settings.close();
  });

  test('the panel follows the active tab, holds it during an answer, and a pinned panel stays put', async () => {
    const sw = context.serviceWorkers()[0];
    const tabs = (fn, arg) => sw.evaluate(fn, arg);
    const origin = new URL(fixturesUrl).origin;
    const fixturesTab = await tabs((url) => chrome.tabs.query({ url }).then((t) => t[0]), fixturesUrl);
    const otherTab = await tabs(
      ({ windowId, url }) => chrome.tabs.create({ windowId, url, active: false }),
      { windowId: fixturesTab.windowId, url: `${origin}/other/one` },
    );
    await expect.poll(() => tabs((id) => chrome.tabs.get(id).then((t) => t.status), otherTab.id)).toBe('complete');
    const activate = (id) => tabs((tabId) => chrome.tabs.update(tabId, { active: true }), id);

    // A real side panel lives in the window it follows; this one is a tab in
    // a window of its own, so it is pointed at the fixtures window.
    const opened = context.waitForEvent('page', (p) => p.url().includes('testWindowId='));
    await tabs(
      (url) => chrome.windows.create({ url, focused: false }),
      `chrome-extension://${extensionId}/src/sidepanel/sidepanel.html?testWindowId=${fixturesTab.windowId}`,
    );
    const follow = await opened;
    await follow.waitForLoadState('load');

    // The page a message carries is the page the panel is reading.
    const sentUrl = async (page, text) => {
      mockCalls.length = 0;
      await page.locator('#prompt-input').fill(text);
      await page.locator('#send-btn').click();
      await expect.poll(() => mockCalls.filter((c) => c.url === '/llm/chat').length, { timeout: 15_000 }).toBe(1);
      const body = JSON.parse(mockCalls.find((c) => c.url === '/llm/chat').body);
      await expect(page.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
      return body.metadata.page_context.url;
    };
    const reads = (page, url) => expect.poll(() => sentUrl(page, 'Which page is this?'), { timeout: 30_000 }).toBe(url);

    await activate(fixturesTab.id);
    await reads(follow, fixturesUrl);
    await activate(otherTab.id);
    await reads(follow, `${origin}/other/one`);
    // The pinned (?testTabId=) panel stays on its tab.
    await reads(panel, fixturesUrl);

    // Navigating the followed tab moves the panel with it, text and all.
    await tabs(({ id, url }) => chrome.tabs.update(id, { url }), { id: otherTab.id, url: `${origin}/other/two` });
    await reads(follow, `${origin}/other/two`);
    const pageContext = JSON.parse(mockCalls.find((c) => c.url === '/llm/chat').body).metadata.page_context;
    expect(pageContext.text).toContain('Security deposit schedule for page two');

    // A switch made mid-answer waits for the answer to finish, then applies.
    await follow.locator('#prompt-input').fill('SLOW_REPLY please.');
    await follow.locator('#send-btn').click();
    await expect(follow.locator('#send-btn')).toBeDisabled();
    await activate(fixturesTab.id);
    await expect(follow.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    await reads(follow, fixturesUrl);

    await follow.close();
    await tabs((id) => chrome.tabs.remove(id), otherTab.id);
  });

  test('an answer’s tool calls show as one line that opens to a short list', async () => {
    await panel.locator('#prompt-input').fill('TOOL_STEPS: find the judgment.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });

    const steps = panel.locator('.lexi-msg-assistant').last().locator('.lexi-tool-steps');
    await expect(steps).toHaveCount(1);
    // Settled: the one still running when the answer ended counts as done.
    await expect(steps.locator('summary')).toHaveText('Used 3 tools · 1 failed');
    const rows = steps.locator('.lexi-tool-card');
    await expect(rows.first()).toBeHidden(); // closed until the user opens it
    const closedHeight = await steps.evaluate((n) => n.getBoundingClientRect().height);
    expect(closedHeight, 'the closed tool line takes more than one line').toBeLessThan(26);

    await steps.locator('summary').click();
    await expect(rows).toHaveText(['✓Browser Open Tab', '✕Browser Find Text', '✓Browser Read Page']);
    await expect(rows.nth(1)).toHaveClass(/lexi-tool-error/);
    await steps.locator('summary').click();
  });

  test('chat history lists the user’s chats; one opens and the next message goes on with it', async () => {
    mockCalls.length = 0;
    await expect(panel.locator('#history-btn')).toBeVisible();
    await expect(panel.locator('#new-chat-btn')).toBeVisible();

    await panel.locator('#history-btn').click();
    const items = panel.locator('#history-list .history-item');
    await expect(items).toHaveCount(2, { timeout: 10_000 });
    await expect(items.locator('.history-name')).toHaveText(HISTORY.map((c) => c.name));
    const listCall = mockCalls.find((c) => c.url.startsWith('/api/extension/chats'));
    expect(listCall.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);

    await items.first().click();
    await expect(panel.locator('#history-panel')).toBeHidden();
    const messages = panel.locator('#messages');
    await expect(messages.locator('.lexi-msg-user')).toHaveText([HISTORY[0].messages[0].text]);
    await expect(messages.locator('.lexi-msg-assistant strong')).toHaveText('Vishaka v. State of Rajasthan');
    await expect(messages).not.toContainText('auto-renewal'); // the earlier log is gone
    // Its document card, a plain marker (no saved sources) with no per-answer
    // sources line, and one closing block for the whole chat.
    const reopened = messages.locator('.lexi-msg-assistant').first();
    await expect(reopened.locator('a.lexi-artifact-card .lexi-artifact-title')).toHaveText('Vishaka_Case_Note.docx');
    await expect(reopened.locator('a.lexi-artifact-card')).toHaveAttribute('data-state', 'ready');
    await expect(reopened.locator('span.lexi-cite')).toHaveText('1');
    await expect(messages.locator('.lexi-sources-fallback, .lexi-sources')).toHaveCount(0);
    const end = messages.locator(':scope > .lexi-reopen-end');
    await expect(end).toHaveCount(1);
    await expect(messages.locator(':scope > :last-child')).toHaveClass('lexi-reopen-end');
    await expect(end.locator('.lexi-reopen-text')).toHaveText('Documents and sources for this chat are in Lexi.');
    const openInLexi = end.locator('a.lexi-open-in-lexi');
    await expect(openInLexi).toHaveText('Open this chat in Lexi');
    await expect(openInLexi).toHaveAttribute('href', `https://app.getlexi.io/chat/${HISTORY[0].id}`);
    await expect(panel.locator('#chat-title')).toHaveText(HISTORY[0].name);

    await panel.locator('#prompt-input').fill('What did it hold?');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    const sent = JSON.parse(mockCalls.filter((c) => c.url === '/llm/chat').pop().body);
    expect(sent.conversation_id).toBe(HISTORY[0].id);

    // The chat now open is marked in the list.
    await panel.locator('#history-btn').click();
    await expect(items.first()).toHaveAttribute('aria-current', 'true');
    await panel.keyboard.press('Escape');
    await expect(panel.locator('#history-panel')).toBeHidden();
  });

  test('new chat empties the log and the next message starts a new conversation, titled once Lexi names it', async () => {
    const title = panel.locator('#chat-title');
    await panel.locator('#new-chat-btn').click();
    await expect(panel.locator('#messages .lexi-msg')).toHaveCount(0);
    await expect(title).toHaveText('New chat');
    await expect(title).toHaveClass(/is-new/);

    mockCalls.length = 0;
    resetNewChatLooks();
    await panel.locator('#prompt-input').fill('A fresh question.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    const sent = JSON.parse(mockCalls.find((c) => c.url === '/llm/chat').body);
    expect(sent.conversation_id).toBe(0);

    // Not named yet on the first look; the panel asks again and shows it.
    await expect(title).toHaveText(NEW_CHAT_NAME, { timeout: 10_000 });
    await expect(title).not.toHaveClass(/is-new/);
    const looks = mockCalls.filter((c) => c.url.startsWith('/api/extension/chats/mock-conv-uuid/messages'));
    expect(looks.length).toBeGreaterThan(1);
    expect(looks[0].headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
  });

  test('the browser offer is one line in the empty state, and stays in +more and /browser after the first message', async () => {
    await panel.locator('#new-chat-btn').click();
    await expect(panel.locator('#messages .lexi-msg')).toHaveCount(0);
    const row = panel.locator('#browser-enable-row');
    await expect(row).toBeVisible();
    await expect(row).toHaveText('Lexi can also open tabs, search and click for you. Turn on');
    await expect(panel.locator('#browser-enable-later')).toHaveCount(0);
    await expect(panel.locator('#cost-hint')).toHaveCount(0);
    const height = await row.evaluate((n) => n.getBoundingClientRect().height);
    expect(height).toBeLessThan(40);

    await panel.locator('#quick-actions-more').click();
    const offer = panel.locator('#secondary-actions-menu .lexi-menu-sep button');
    await expect(offer).toHaveText('Let Lexi use this browser');
    await panel.locator('#quick-actions-more').click();

    await panel.locator('#prompt-input').fill('/brow');
    await expect(panel.locator('#slash-menu .lexi-slash-item')).toHaveText(['/browserLet Lexi open tabs and click for you']);
    await panel.locator('#prompt-input').fill('');

    await panel.locator('#prompt-input').fill('Hello.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    await expect(row).toBeHidden();
  });

  test('new chat mid-answer stops the answer first', async () => {
    await panel.locator('#prompt-input').fill('SLOW_REPLY: long one.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#chat-stop-btn')).toBeVisible({ timeout: 10_000 });

    await panel.locator('#new-chat-btn').click();
    await expect(panel.locator('#chat-stop-btn')).toBeHidden({ timeout: 10_000 });
    await expect(panel.locator('#messages .lexi-msg')).toHaveCount(0);
  });

  test('an answer whose connection drops mid-way reconnects through status and finishes in place', async () => {
    mockCalls.length = 0;
    await panel.locator('#prompt-input').fill('DROP_MIDWAY: how long is the lease?');
    await panel.locator('#send-btn').click();

    const body = panel.locator('.lexi-msg-assistant .lexi-msg-body').last();
    await expect(body).toHaveText(DROP_HEAD + DROP_TAIL, { timeout: 20_000 });
    const statusCalls = mockCalls.filter((c) => /^\/llm\/chat\/4242\/status/.test(c.url));
    expect(statusCalls.length, 'the panel never re-attached through the status endpoint').toBeGreaterThan(0);
    expect(statusCalls[0].headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    // No error, no second send, the text not doubled by the snapshot, and Thinking settled.
    await expect(panel.locator('#messages .lexi-note-card')).toHaveCount(0);
    await expect(panel.locator('#messages')).not.toContainText('Something went wrong');
    expect(mockCalls.filter((c) => c.url === '/llm/chat').length).toBe(1);
    await expect(panel.locator('.lexi-thinking-line').last()).toHaveClass(/lexi-thinking-settled/);
    await expect(panel.locator('#send-btn')).toBeEnabled();
  });

  test('a turn that ended while the connection was down shows the saved answer', async () => {
    await panel.locator('#prompt-input').fill('DROP_DONE: and the renewal?');
    await panel.locator('#send-btn').click();
    const body = panel.locator('.lexi-msg-assistant .lexi-msg-body').last();
    await expect(body).toHaveText(DROP_HEAD + DROP_TAIL, { timeout: 20_000 });
    await expect(panel.locator('#messages .lexi-note-card')).toHaveCount(0);
  });

  test('a send that finds the previous answer still running (409) waits for it, then sends', async () => {
    mockCalls.length = 0;
    await panel.locator('#prompt-input').fill('BUSY_ONCE: is there a break clause?');
    await panel.locator('#send-btn').click();

    const wait = panel.locator('#messages .lexi-note-card[data-kind="wait"]');
    await expect(wait.locator('.lexi-note-title')).toHaveText(BUSY_TITLE, { timeout: 10_000 });
    await expect(wait.locator('.lexi-note-sub')).toHaveText(BUSY_SUB);
    await expect(wait.locator('button')).toHaveText('Cancel');
    const answer = panel.locator('.lexi-msg-assistant').last();
    await expect(answer.locator('.lexi-msg-body')).toHaveText(ANSWER_TEXT, { timeout: 20_000 });
    await expect(wait).toHaveCount(0);
    const sends = mockCalls.filter((c) => c.url === '/llm/chat');
    expect(sends.length, 'the message was not sent again once Lexi was free').toBe(2);
    expect(JSON.parse(sends[1].body).user_message).toBe('BUSY_ONCE: is there a break clause?');
    await expect(panel.locator('#messages')).not.toContainText('HTTP 409');
    await expect(panel.locator('#messages .lexi-note-card')).toHaveCount(0);
  });

  test('an offline send keeps the message in the box, says so plainly, and Retry sends it', async () => {
    const question = 'Who pays for repairs under this lease?';
    const usersBefore = await panel.locator('.lexi-msg-user').count();
    await context.setOffline(true);
    try {
      await panel.locator('#prompt-input').fill(question);
      await panel.locator('#send-btn').click();
      const note = panel.locator('#messages .lexi-note-card').last();
      await expect(note.locator('.lexi-note-title')).toHaveText('You’re offline, or Lexi can’t be reached.', {
        timeout: 15_000,
      });
      await expect(note.locator('.lexi-note-sub')).toHaveText('Your message is still in the box.');
      await expect(note).toHaveAttribute('data-kind', 'error');
      await expect(panel.locator('#prompt-input')).toBeFocused();
      await expect(panel.locator('#prompt-input')).toHaveValue(question);
      await expect(note.locator('button.lexi-ask-btn')).toHaveText('Retry');
    } finally {
      await context.setOffline(false);
    }

    mockCalls.length = 0;
    await panel.locator('#messages .lexi-note-card').last().locator('button').click();
    await expect(panel.locator('.lexi-msg-assistant .lexi-msg-body').last()).toHaveText(ANSWER_TEXT, {
      timeout: 15_000,
    });
    await expect(panel.locator('#messages .lexi-note-card')).toHaveCount(0);
    await expect(panel.locator('#prompt-input')).toHaveValue('');
    expect(JSON.parse(mockCalls.find((c) => c.url === '/llm/chat').body).user_message).toBe(question);
    // Retry did not post the question a second time in the log.
    await expect(panel.locator('.lexi-msg-user')).toHaveCount(usersBefore + 1);
  });

  test('a server error mid-answer settles Thinking, keeps the message, and offers Retry', async () => {
    await panel.locator('#prompt-input').fill('STREAM_ERROR: summarise the lease.');
    await panel.locator('#send-btn').click();
    const note = panel.locator('#messages .lexi-note-card').last();
    await expect(note.locator('.lexi-note-title')).toHaveText('Something went wrong.', { timeout: 15_000 });
    await expect(note.locator('.lexi-note-sub')).toHaveText('Try again. (Lexi hit an error while answering)');
    await expect(note.locator('button')).toHaveText('Retry');
    // The failed stub had no answer: its Thinking row is gone, not left spinning.
    await expect(panel.locator('#messages > :nth-last-child(2)')).toHaveClass(/lexi-msg-meta/);
    await expect(panel.locator('#messages > :nth-last-child(3)')).toHaveClass(/lexi-msg-user/);
    await expect(panel.locator('#prompt-input')).toHaveValue('STREAM_ERROR: summarise the lease.');
    await panel.locator('#prompt-input').fill('');
  });

  test('a new send leaves older note cards without buttons; a 503 says Lexi is busy', async () => {
    await panel.locator('#prompt-input').fill('TRIGGER_503 please.');
    await panel.locator('#send-btn').click();
    const busy = panel.locator('#messages .lexi-note-card').last();
    await expect(busy.locator('.lexi-note-title')).toHaveText('Lexi is busy right now.', { timeout: 15_000 });
    await expect(busy).toHaveAttribute('data-kind', 'warn');
    await expect(busy.locator('.lexi-note-sub')).toHaveText('Try again in a moment.');
    await expect(busy.locator('button')).toHaveText('Retry');
    // The earlier STREAM_ERROR card lost its Retry when this turn started.
    await expect(panel.locator('#messages .lexi-note-card button')).toHaveCount(1);
    await panel.locator('#prompt-input').fill('');
  });

  test('Cancel while waiting out the previous answer puts the message back and leaves that answer running', async () => {
    mockCalls.length = 0;
    const question = 'BUSY_HOLD: one more thing.';
    // The 503 message above never reached Lexi: this send replaces it.
    await expect(panel.locator('.lexi-msg-user.is-unsent')).toHaveCount(1);
    const usersBefore = (await panel.locator('.lexi-msg-user').count()) - 1;
    await panel.locator('#prompt-input').fill(question);
    await panel.locator('#send-btn').click();
    const wait = panel.locator('#messages .lexi-note-card[data-kind="wait"]');
    await expect(wait.locator('button')).toHaveText('Cancel', { timeout: 10_000 });
    await wait.locator('button').click();
    await expect(wait).toHaveCount(0);
    await expect(panel.locator('#prompt-input')).toHaveValue(question);
    await expect(panel.locator('.lexi-msg-user')).toHaveCount(usersBefore);
    await expect(panel.locator('#messages')).not.toContainText('Stopped.');
    await expect(panel.locator('#send-btn')).toBeEnabled();
    expect(mockCalls.filter((c) => /\/cancel$/.test(c.url)).length, 'Cancel stopped the earlier answer').toBe(0);
    await panel.locator('#prompt-input').fill('');
  });

  test('a connection lost before the answer started offers Retry and Open in Lexi', async () => {
    await panel.locator('#new-chat-btn').click();
    await panel.locator('#prompt-input').fill('LOST_EARLY: what is the notice period?');
    await panel.locator('#send-btn').click();
    const lost = panel.locator('#messages .lexi-note-card').last();
    await expect(lost.locator('.lexi-note-title')).toHaveText('Lost the connection while answering.', { timeout: 15_000 });
    await expect(lost.locator('.lexi-note-sub')).toHaveText('The answer may have finished in Lexi.');
    await expect(lost.locator('button')).toHaveText(['Retry', 'Open in Lexi']);
    // Lexi accepted the message before the connection went: it stays a sent
    // turn with its caption, and the box stays empty (Retry resends).
    await expect(panel.locator('#prompt-input')).toHaveValue('');
    const bubble = panel.locator('.lexi-msg-user').last();
    await expect(bubble).not.toHaveClass(/is-unsent/);
    await expect(bubble).toHaveText('LOST_EARLY: what is the notice period?');
    await expect(panel.locator('#messages .lexi-msg-meta').last()).toBeVisible();
    await expect(panel.locator('#messages .lexi-msg-meta').last()).toHaveText(/^(With|Page not shared)/);
    // Typing something new keeps the sent turn in the log.
    const usersBefore = await panel.locator('.lexi-msg-user').count();
    await panel.locator('#prompt-input').fill('And the rent?');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('.lexi-msg-user')).toHaveCount(usersBefore + 1, { timeout: 15_000 });
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    await panel.locator('#prompt-input').fill('');
  });

  test('a chat 401 while the session is still valid keeps the user signed in', async () => {
    await panel.locator('#prompt-input').fill('TRIGGER_401 please.');
    await panel.locator('#composer').locator('#send-btn').click();

    await expect(panel.locator('#messages')).toContainText('You’re still signed in', { timeout: 15_000 });
    await expect(panel.locator('#key-banner')).toBeHidden();
    await expect(panel.locator('#new-chat-btn')).toBeVisible();
    await expect(panel.locator('#send-btn')).toBeEnabled();
    const stored = await panel.evaluate(() => chrome.storage.local.get('lexi_extension_token'));
    expect(stored.lexi_extension_token).toBe(FAKE_TOKEN);
  });

  test('a 401 with a revoked token flips the session-expiry banner and disables the composer', async () => {
    await panel.locator('#prompt-input').fill('TRIGGER_DEAD please.');
    await panel.locator('#composer').locator('#send-btn').click();

    const banner = panel.locator('#key-banner');
    await expect(banner, 'session-expiry banner never appeared after a 401').toBeVisible({ timeout: 15_000 });
    await expect(panel.locator('#key-banner-text')).toContainText(/session ended/i);

    await expect
      .poll(() => panel.locator('#send-btn').isDisabled(), {
        timeout: 5_000,
        message: 'composer send button was not disabled after session expiry',
      })
      .toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Page reading (task 2174): what a message carries about the open tab. PDFs
// with page markers, the selection on a typed question, long-page windowing
// metadata, "little text", "don't send this page", and, on the store's
// permission model, a tab Lexi has no access to (flagged, never silent).
// ---------------------------------------------------------------------------

const CLAUSE_40A =
  'Clause 40A. Termination for convenience. Either party may terminate this Agreement for convenience on fifteen (15) days written notice to the other party.';

function longMsaHtml() {
  const para = (n) =>
    `<p>Clause ${n}. The Supplier shall perform the Services described in Schedule ${n} with reasonable skill and care, ` +
    `in accordance with Good Industry Practice and the Service Levels, and shall keep records of performance for audit. </p>`;
  const parts = [];
  for (let n = 1; n <= 520; n++) {
    parts.push(para(n));
    if (n === 260) parts.push(`<p id="c40a">${CLAUSE_40A}</p>`);
  }
  return `<!doctype html><title>Master Services Agreement</title><main><h1>Master Services Agreement</h1>${parts.join('')}</main>`;
}

const NDA_PDF = makePdf([
  ['MUTUAL NON-DISCLOSURE AGREEMENT', '1. Parties. Acme Pte Ltd and Beta LLP.', '2. Purpose. Evaluating a possible deal.'],
  ['6. Term. This Agreement lasts three (3) years from the Effective Date.', '7. Return of materials on request.'],
  ['9. Governing law. The laws of Singapore govern this Agreement.', '10. Signatures.'],
]);

function startPageFixtures() {
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/nda.pdf')) {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(NDA_PDF);
    } else if (url.startsWith('/msa.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(longMsaHtml());
    } else if (url.startsWith('/short.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<title>Exhibit B (scan)</title><main><p>Exhibit B. Scanned copy attached.</p><img alt="" src="data:,"></main>');
    } else if (url.startsWith('/lease.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(FIXTURES_FILE));
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return server;
}

async function launchPageReading({ strict = false } = {}) {
  const fixtures = startPageFixtures();
  await new Promise((resolve) => fixtures.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fixtures.address().port}`;
  const mock = startMockBackend();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const mockOrigin = `http://127.0.0.1:${mock.server.address().port}`;
  const extDir = buildAccountModeExtensionCopy(mockOrigin, { strict });
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-page-reading-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: 'chromium',
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--no-first-run'],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = new URL(sw.url()).host;
  await sw.evaluate(
    async ({ keys, token, account }) => {
      await chrome.storage.local.set({
        [keys.AUTH_MODE]: 'account',
        [keys.EXTENSION_TOKEN]: token,
        [keys.ACCOUNT_INFO]: account,
      });
    },
    { keys: STORAGE_KEYS, token: FAKE_TOKEN, account: MOCK_ACCOUNT },
  );

  /** Opens `url` in a tab and a panel pinned to it. */
  async function openWithPanel(url) {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'load' }).catch(() => {}); // a PDF viewer may never fire load
    await expect
      .poll(() => sw.evaluate((u) => chrome.tabs.query({}).then((t) => t.some((x) => x.status === 'complete')), url))
      .toBe(true);
    const tabId = await sw.evaluate(
      () => new Promise((resolve) => chrome.tabs.query({ active: true, lastFocusedWindow: true }, (t) => resolve(t[0]?.id))),
    );
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html?testTabId=${tabId}`, { waitUntil: 'load' });
    await expect(panel.locator('#new-chat-btn')).toBeVisible({ timeout: 10_000 });
    return { page, panel, tabId };
  }

  async function send(panel, text) {
    const before = mock.calls.filter((c) => c.url === '/llm/chat').length;
    await panel.locator('#prompt-input').fill(text);
    await panel.locator('#send-btn').click();
    await expect.poll(() => mock.calls.filter((c) => c.url === '/llm/chat').length, { timeout: 30_000 }).toBe(before + 1);
    await expect(panel.locator('#send-btn')).toBeEnabled({ timeout: 15_000 });
    const call = mock.calls.filter((c) => c.url === '/llm/chat')[before];
    return JSON.parse(call.body);
  }

  async function close() {
    await context.close();
    for (const server of [fixtures, mock.server]) await new Promise((resolve) => server.close(resolve));
    for (const dir of [userDataDir, extDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  return { context, sw, origin, openWithPanel, send, close };
}

test.describe('page reading: what a message carries about the tab', () => {
  let env;
  test.beforeAll(async () => {
    env = await launchPageReading();
  });
  test.afterAll(async () => {
    if (env) await env.close();
  });

  test('a PDF tab is read with pdf.js, with [Page n] markers Lexi can cite', async () => {
    const { panel } = await env.openWithPanel(`${env.origin}/nda.pdf`);
    const body = await env.send(panel, 'How long does clause 6 last?');
    const ctx = body.metadata.page_context;
    expect(ctx, JSON.stringify(ctx)).toMatchObject({ readable: true });
    expect(ctx.kind).toBe('pdf');
    expect(ctx.pdf_pages).toBe(3);
    expect(ctx.text).toContain('[Page 1]');
    expect(ctx.text).toMatch(/\[Page 2\]\n6\. Term\. This Agreement lasts three \(3\) years/);
    expect(ctx.text).toContain('[Page 3]');
    expect(ctx.text).toContain('Governing law');
    expect(ctx.text).toMatch(/^\[Lexi for Chrome: PDF, 3 pages/);
    const chip = await panel.evaluate(() => globalThis.lexiPageCapture.context());
    expect(chip.state).toBe('pdf');
    expect(chip.pages).toBe(3);
    // A second message reuses the parsed PDF.
    const again = await env.send(panel, 'And clause 9?');
    expect(again.metadata.page_context.text).toContain('[Page 3]');
    await panel.close();
  });

  test('a typed question carries the page selection, and a long page is windowed around it, with metadata', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/msa.html`);
    // Probe first (as the context line does), then select: the selection
    // reaches the panel's state before anything is sent.
    await panel.evaluate(() => globalThis.lexiPageCapture.probe());
    await page.evaluate(() => {
      const el = document.getElementById('c40a');
      el.scrollIntoView();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await expect
      .poll(() => panel.evaluate(() => globalThis.lexiPageCapture.context()), { timeout: 10_000 })
      .toMatchObject({ state: 'selection', selectionWords: CLAUSE_40A.split(/\s+/).length });

    const body = await env.send(panel, 'Explain this clause. Is a 15 day notice period normal?');
    expect(body.user_message).toContain('The user has selected this text on the page');
    expect(body.user_message).toContain('fifteen (15) days written notice');
    expect(body.user_message).toMatch(/Is a 15 day notice period normal\?$/);
    const ctx = body.metadata.page_context;
    expect(ctx.selection).toContain('Clause 40A');
    expect(ctx.truncated).toBe(true);
    expect(ctx.total_chars).toBeGreaterThan(100000);
    expect(ctx.percent_read).toBeGreaterThan(0);
    expect(ctx.percent_read).toBeLessThan(100);
    expect(ctx.text.length).toBeLessThan(48000);
    // The middle clause is in the window, the gaps are marked, and Lexi is told.
    expect(ctx.text).toContain('Clause 40A. Termination for convenience');
    expect(ctx.text).toMatch(/\[… [\d,]+ characters of the page not shared here \(\d+%\) …\]/);
    expect(ctx.text).toContain('Clause 1. The Supplier');
    expect(ctx.text).toMatch(/around the user’s selection/);
    const state = await panel.evaluate(() => globalThis.lexiPageCapture.last());
    expect(state).toMatchObject({ ok: true, truncated: true, focus: 'selection' });
    expect(state.percentRead).toBe(ctx.percent_read);
    // The caption under the question records what it carried.
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText(/^With your selection \(\d+ words\)$/);

    // No selection, scrolled to the clause: the window follows the scroll.
    await page.evaluate(() => {
      window.getSelection().removeAllRanges();
      document.getElementById('c40a').scrollIntoView({ block: 'center' });
    });
    const scrolled = await env.send(panel, 'What does the clause on screen say?');
    expect(scrolled.user_message).toBe('What does the clause on screen say?');
    expect(scrolled.metadata.page_context.text).toContain('Clause 40A. Termination for convenience');
    expect(scrolled.metadata.page_context.selection).toBeUndefined();
    await page.close();
    await panel.close();
  });

  test('a page with little text says so and points to Screenshot & ask', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/short.html`);
    const body = await env.send(panel, 'What does this exhibit say?');
    const ctx = body.metadata.page_context;
    expect(ctx.readable).toBe(true);
    expect(ctx.reason).toBe('little_text');
    expect(ctx.text).toContain('Screenshot & ask');
    expect((await panel.evaluate(() => globalThis.lexiPageCapture.context())).state).toBe('thin');
    await expect(panel.locator('#context-chip')).toHaveAttribute('data-state', 'thin');
    await expect(panel.locator('#context-chip .lexi-ctx-lead')).toHaveText('Little text on this page');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText('With this page');
    await page.close();
    await panel.close();
  });

  test('“Don’t send this page” sends nothing of it until the tab navigates', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await panel.evaluate(() => globalThis.lexiPageCapture.exclude(true));
    expect((await panel.evaluate(() => globalThis.lexiPageCapture.context())).state).toBe('off');
    await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.body);
      window.getSelection().addRange(range);
    });
    const body = await env.send(panel, 'Anything risky?');
    expect(body.metadata.page_context ?? null).toBeNull();
    expect(body.user_message).toBe('Anything risky?');
    // Navigating ends the hold.
    await page.goto(`${env.origin}/short.html`);
    await expect.poll(() => panel.evaluate(() => globalThis.lexiPageCapture.isExcluded())).toBe(false);
    const after = await env.send(panel, 'And now?');
    expect(after.metadata.page_context.readable).toBe(true);
    await page.close();
    await panel.close();
  });

  test('a chrome:// tab is reported as restricted, and the question still goes', async () => {
    const { page, panel } = await env.openWithPanel('chrome://version');
    const body = await env.send(panel, 'What is this?');
    const ctx = body.metadata.page_context;
    expect(ctx.readable).toBe(false);
    expect(ctx.reason).toBe('restricted');
    expect(ctx.text).toContain('NOT shared');
    await expect(panel.locator('#context-chip')).toHaveAttribute('data-state', 'unavailable');
    await expect(panel.locator('#context-chip .lexi-ctx-lead')).toHaveText('Can’t read this page');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText('Page not shared');
    await page.close();
    await panel.close();
  });

  test('“Compare with the other tab” is not offered', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await expect(panel.locator('#secondary-actions-menu')).not.toContainText('Compare with the other tab');
    await panel.locator('#prompt-input').fill('/comp');
    await expect(panel.locator('#slash-menu')).not.toContainText('compare');
    await page.close();
    await panel.close();
  });
});

test.describe('context line: what the next message reads', () => {
  let env;
  test.beforeAll(async () => {
    env = await launchPageReading();
  });
  test.afterAll(async () => {
    if (env) await env.close();
  });

  const line = (panel) => panel.locator('#context-chip');
  const lead = (panel) => panel.locator('#context-chip .lexi-ctx-lead');

  test('a full page reads "Reading" + title; the popover, Don’t send and Include work; captions record each send', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await expect(line(panel)).toHaveAttribute('data-state', 'page', { timeout: 15_000 });
    await expect(lead(panel)).toHaveText('Reading');
    const title = await page.title();
    await expect(panel.locator('#context-chip .lexi-ctx-title')).toHaveText(title);
    await expect(panel.locator('#context-chip .lexi-ctx-toggle')).toHaveAttribute('aria-label', 'Don’t send this page');
    // The line sits inside the composer, above the input card.
    expect(await panel.evaluate(() => document.getElementById('composer').firstElementChild.id)).toBe('context-chip');

    await env.send(panel, 'Who are the parties?');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText('With this page');

    // Popover: title, host, sentence, Don't send this page.
    await panel.locator('#context-chip .lexi-ctx-main').click();
    const pop = panel.locator('#context-pop');
    await expect(pop).toBeVisible();
    await expect(pop.locator('.lexi-pop-title')).toHaveText(title);
    await expect(pop.locator('.lexi-pop-host')).toHaveText(/^127\.0\.0\.1:\d+$/);
    await expect(pop.locator('.lexi-pop-body')).toHaveText('Lexi will read this page with your next message.');
    await expect(pop.locator('button')).toHaveText(['Don’t send this page']);
    await expect(pop.locator('button')).toBeFocused();
    await pop.locator('button').click();
    await expect(pop).toBeHidden();
    await expect(line(panel)).toHaveAttribute('data-state', 'off');
    await expect(lead(panel)).toHaveText('Not sending this page');
    const include = panel.locator('#context-chip .lexi-ctx-action');
    await expect(include).toHaveText('Include');
    await expect(include).toHaveAttribute('aria-label', 'Include this page again');
    await expect(panel.locator('#context-chip .lexi-ctx-toggle')).toBeHidden();
    await expect(panel.locator('#context-live')).toHaveText('This page will not be sent.');

    const held = await env.send(panel, 'And the rent?');
    expect(held.metadata.page_context ?? null).toBeNull();
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText('Page not shared');

    await include.click();
    await expect(line(panel)).toHaveAttribute('data-state', 'page');
    await expect(panel.locator('#context-live')).toHaveText('This page will be sent again.');
    // The x toggle also holds the page back.
    await panel.locator('#context-chip .lexi-ctx-toggle').click();
    await expect(line(panel)).toHaveAttribute('data-state', 'off');
    await expect(include).toBeFocused();
    await include.click();
    await expect(line(panel)).toHaveAttribute('data-state', 'page');
    await page.close();
    await panel.close();
  });

  test('a long page reads "Partial: read n%", a selection reads "Reading selection (n words)"', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/msa.html`);
    await expect(line(panel)).toHaveAttribute('data-state', 'partial', { timeout: 15_000 });
    await expect(lead(panel)).toHaveText(/^Partial: read \d{1,2}% of a long page$/);
    await expect(panel.locator('#context-chip .lexi-ctx-dot')).toHaveCount(1);
    await expect(panel.locator('#context-chip .lexi-ctx-title')).toBeHidden();
    const sent = await env.send(panel, 'Summarise the payment terms.');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText(`With ${sent.metadata.page_context.percent_read}% of this page`);

    await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('c40a'));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await expect(line(panel)).toHaveAttribute('data-state', 'selection', { timeout: 10_000 });
    const words = await page.evaluate(() => String(window.getSelection()).trim().split(/\s+/).length);
    await expect(lead(panel)).toHaveText(`Reading selection (${words.toLocaleString('en-US')} words)`);
    await expect(panel.locator('#context-live')).toHaveText(`Reading your selection, ${words} words.`, { timeout: 5_000 });
    await env.send(panel, 'Is this clause normal?');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText(`With your selection (${words} words)`);
    await page.close();
    await panel.close();
  });

  test('a PDF reads "Reading PDF" with its pages', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/nda.pdf`);
    await expect(line(panel)).toHaveAttribute('data-state', 'pdf', { timeout: 20_000 });
    await expect(lead(panel)).toHaveText('Reading PDF');
    await expect(panel.locator('#context-chip .lexi-ctx-title')).toHaveText(/\(3 pages\)$/);
    await expect(panel.locator('#context-chip svg.lexi-ctx-icon')).toHaveCount(1);
    await env.send(panel, 'How long does clause 6 last?');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText('With this PDF');
    await page.close();
    await panel.close();
  });

  test('little text offers Screenshot & ask; armed, the line reads the screenshot state and x cancels it', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/short.html`);
    await expect(line(panel)).toHaveAttribute('data-state', 'thin', { timeout: 15_000 });
    await expect(lead(panel)).toHaveText('Little text on this page');
    const action = panel.locator('#context-chip .lexi-ctx-action');
    await expect(action).toHaveText('Screenshot & ask');
    await action.click();
    await expect(line(panel)).toHaveAttribute('data-state', 'shot');
    await expect(lead(panel)).toHaveText('Screenshot of what’s on screen');
    await expect(panel.locator('#prompt-input')).toHaveAttribute('placeholder', 'Ask about what’s on screen…');
    const cancel = panel.locator('#context-chip .lexi-ctx-toggle');
    await expect(cancel).toHaveAttribute('aria-label', 'Cancel screenshot');
    await cancel.click();
    await expect(line(panel)).toHaveAttribute('data-state', 'thin');
    await expect(panel.locator('#prompt-input')).not.toHaveAttribute('placeholder', 'Ask about what’s on screen…');
    await page.close();
    await panel.close();
  });

  test('a page Chrome never lets extensions read is "Can’t read this page", with no toggle', async () => {
    const { page, panel } = await env.openWithPanel('chrome://version');
    await expect(line(panel)).toHaveAttribute('data-state', 'unavailable', { timeout: 15_000 });
    await expect(lead(panel)).toHaveText('Can’t read this page');
    await expect(panel.locator('#context-chip .lexi-ctx-toggle')).toBeHidden();
    await panel.locator('#context-chip .lexi-ctx-main').click();
    await expect(panel.locator('#context-pop .lexi-pop-body')).toHaveText('Chrome does not let extensions read this kind of page.');
    await page.close();
    await panel.close();
  });

  test('a blocked site with a known URL offers Allow on this site; access lost mid-turn ends with one card', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await expect(line(panel)).toHaveAttribute('data-state', 'page', { timeout: 15_000 });
    await expect(lead(panel)).toHaveText('Reading');
    await panel.evaluate(() =>
      globalThis.lexiPanelTest.renderLine({
        state: 'blocked', title: 'Lease', host: 'portal.example.com', favIconUrl: '',
        canRequestAccess: true, accessScope: 'site',
      }),
    );
    await expect(lead(panel)).toHaveText('Can’t read this tab');
    await expect(panel.locator('#context-chip .lexi-ctx-action')).toHaveText('Allow on this site');
    await expect(panel.locator('#context-chip .lexi-ctx-title')).toBeHidden();
    await expect(panel.locator('#context-live')).toHaveText('Lexi can’t read this tab.');
    await panel.locator('#context-chip .lexi-ctx-main').click();
    await expect(panel.locator('#context-pop .lexi-pop-body')).toHaveText(
      'Chrome has not given Lexi access to portal.example.com. Allow it once and Lexi can read pages on this site.',
    );
    await panel.keyboard.press('Escape');
    await panel.evaluate(() =>
      globalThis.lexiPanelTest.permissionCard({ access: { canRequest: true, scope: 'site' }, tabId: -1 }),
    );
    const card = panel.locator('[data-capture-note="no_access"]');
    await expect(card.locator('.lexi-note-title')).toHaveText('Lexi couldn’t read this tab.');
    await expect(card.locator('.lexi-note-sub')).toHaveText('Your message was sent without the page.');
    await expect(card.locator('button')).toHaveText('Allow on this site');
    await expect(card).toHaveAttribute('data-kind', 'warn');
    await page.close();
    await panel.close();
  });

  test('a selection longer than what is sent says so: line, caption and message', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/msa.html`);
    await expect(line(panel)).toHaveAttribute('data-state', 'partial', { timeout: 15_000 });
    const total = await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('main'));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      return String(window.getSelection()).trim().split(/\s+/).length;
    });
    await expect(lead(panel)).toHaveText(/^Reading [\d,]+ of [\d,]+ selected words$/, { timeout: 10_000 });
    const text = await lead(panel).innerText();
    const [sent, all] = text.match(/[\d,]+/g).map((n) => Number(n.replace(/,/g, '')));
    expect(all).toBe(total);
    expect(sent).toBeLessThan(all);
    await panel.locator('#context-chip .lexi-ctx-main').click();
    await expect(panel.locator('#context-pop .lexi-pop-body')).toContainText('Your selection is long.');
    await panel.keyboard.press('Escape');
    const body = await env.send(panel, 'Summarise this.');
    expect(body.user_message).toContain(`only the first ${sent.toLocaleString('en-US')} are included here`);
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText(
      `With part of your selection (${sent.toLocaleString('en-US')} of ${all.toLocaleString('en-US')} words)`,
    );
    await page.close();
    await panel.close();
  });

  test('rendering: a marker after emphasis keeps its word; a half-received table row is held back; Copy failed is marked', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    const out = await panel.evaluate(async () => {
      const m = await import(chrome.runtime.getURL('src/sidepanel/chat-render.js'));
      const box = document.createElement('div');
      box.style.width = '320px';
      document.body.appendChild(box);
      const r = m.createRenderer(box, {});
      const h = r.startAssistant();
      h.pushDelta('Later enforced in *Medha Kotwal Lele*[WS4]. Done.');
      h.finalize();
      const h2 = r.startAssistant();
      h2.pushDelta('Enforced in *Medha Kotwal Lele* [WS4].');
      h2.finalize();
      const spaced = box.querySelectorAll('.lexi-cite-run')[1];
      const run = box.querySelector('.lexi-cite-run');
      return {
        runHtml: run ? run.innerHTML : null,
        emBefore: run && run.previousSibling ? run.previousSibling.textContent : null,
        spacedHtml: spaced ? spaced.innerHTML : null,
        held: m.streamingText('Intro\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | half'),
        notTable: m.streamingText('A sentence | with a bar'),
      };
    });
    expect(out.runHtml).toMatch(/^<em>Lele<\/em><span class="lexi-cite"[^>]*>1<\/span>\.$/);
    expect(out.emBefore).toBe('Medha Kotwal ');
    expect(out.spacedHtml).toMatch(/^<em>Lele<\/em><span class="lexi-cite"[^>]*>1<\/span>\.$/);
    expect(out.held.endsWith('| 1 | 2 |\n')).toBe(true);
    expect(out.notTable).toBe('A sentence | with a bar');

    // Copy failed: x icon and the error class.
    await panel.evaluate(() => {
      navigator.clipboard.write = () => Promise.reject(new Error('denied'));
      navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    });
    await env.send(panel, 'Who are the parties?');
    const copy = panel.locator('.lexi-copy-answer').last();
    await copy.click();
    await expect(copy).toHaveText('Copy failed');
    await expect(copy).toHaveClass(/is-failed/);
    await page.close();
    await panel.close();
  });

  test('numbered lists keep their numbers and nest sub-points, in the panel and in Copy', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    const out = await panel.evaluate(async () => {
      const m = await import(chrome.runtime.getURL('src/sidepanel/chat-render.js'));
      const box = document.createElement('div');
      document.body.appendChild(box);
      const r = m.createRenderer(box, {});
      const h = r.startAssistant();
      h.pushDelta(
        '1. Duty of the employer.\n   - Notify the policy\n   - Train staff\n2. Complaints Committee.\n   headed by a woman\n\nThe Act adds:\n\n3. Annual report\n4. Third-party harassment',
      );
      h.finalize();
      const body = box.querySelector('.lexi-msg-body') || box;
      const ols = [...body.querySelectorAll(':scope > ol')];
      let copied = null;
      navigator.clipboard.write = async (items) => {
        copied = await (await items[0].getType('text/html')).text();
      };
      box.querySelector('.lexi-copy-answer').click();
      await new Promise((res) => setTimeout(res, 200));
      return {
        lists: ols.map((ol) => [...ol.children].map((li) => li.value)),
        nested: ols[0] ? [...ols[0].children[0].querySelectorAll(':scope > ul > li')].map((li) => li.textContent) : null,
        cont: ols[0] ? ols[0].children[1].firstChild.textContent + ols[0].children[1].textContent.slice(-17) : null,
        copied,
      };
    });
    expect(out.lists).toEqual([[1, 2], [3, 4]]);
    expect(out.nested).toEqual(['Notify the policy', 'Train staff']);
    expect(out.cont).toContain('headed by a woman');
    expect(out.copied).toContain('<li value="3">');
    expect(out.copied).toMatch(/<li value="1">Duty of the employer\.<ul><li>Notify the policy<\/li>/);
    await page.close();
    await panel.close();
  });

  test('clicking a half-visible quick action does not slide the chip strip', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await panel.setViewportSize({ width: 360, height: 800 });
    await expect(line(panel)).toHaveAttribute('data-state', 'page', { timeout: 15_000 });
    const strip = panel.locator('#quick-actions');
    expect(await strip.evaluate((n) => n.scrollLeft)).toBe(0);
    const last = strip.locator('.lexi-chip').last();
    const box = await last.boundingBox();
    const stripBox = await strip.boundingBox();
    // Click the visible sliver of the last chip.
    await panel.mouse.click(Math.min(box.x + 10, stripBox.x + stripBox.width - 4), box.y + box.height / 2);
    await panel.waitForTimeout(300);
    expect(await strip.evaluate((n) => n.scrollLeft)).toBe(0);
    await page.close();
    await panel.close();
  });

  test('the line hides while chat history is open', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await expect(line(panel)).toBeVisible({ timeout: 15_000 });
    await panel.locator('#history-btn').click();
    await expect(line(panel)).toBeHidden();
    await page.close();
    await panel.close();
  });
});

test.describe('page reading on the store permission model (no host access)', () => {
  let env;
  test.beforeAll(async () => {
    env = await launchPageReading({ strict: true });
  });
  test.afterAll(async () => {
    if (env) await env.close();
  });

  test('a tab without access is flagged no_access, the panel says so with an allow action, and the question still goes', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    // The line says so before anything is sent, with the allow action.
    const line = panel.locator('#context-chip');
    await expect(line).toHaveAttribute('data-state', 'blocked', { timeout: 15_000 });
    await expect(line.locator('.lexi-ctx-lead')).toHaveText('Can’t read this tab');
    await expect(line.locator('.lexi-ctx-dot')).toHaveCount(1);
    // Store permission model: Chrome hides the tab's URL, so no per-site ask
    // is possible; the line points to the toolbar icon instead.
    await expect(line.locator('.lexi-ctx-action')).toBeHidden();
    await expect(line.locator('.lexi-ctx-title')).toHaveText('Click the Lexi icon on the tab');
    await expect(line.locator('.lexi-ctx-toggle')).toBeHidden();
    await line.locator('.lexi-ctx-main').click();
    await expect(panel.locator('#context-pop .lexi-pop-body').first()).toHaveText(
      'Chrome has not given Lexi access to this tab. Click the Lexi icon in the toolbar while on the tab, and Lexi can read it.',
    );
    await expect(panel.locator('#context-pop button')).toHaveCount(0);
    await expect(panel.locator('#context-pop')).toBeFocused();
    await panel.keyboard.press('Escape');
    await expect(panel.locator('#context-pop')).toBeHidden();
    await expect(line.locator('.lexi-ctx-main')).toBeFocused();
    const body = await env.send(panel, 'Who are the parties?');
    expect(body.user_message).toBe('Who are the parties?');
    const ctx = body.metadata.page_context;
    expect(ctx.readable).toBe(false);
    expect(ctx.reason).toBe('no_access');
    expect(ctx.text).toMatch(/NOT shared, because the extension does not have access to this site yet/);
    expect(ctx.tab_id).toBeUndefined();
    // The line said so before the send, so the turn adds no second card;
    // the caption records it.
    await expect(panel.locator('#context-chip')).toHaveAttribute('data-state', 'blocked');
    await expect(panel.locator('.lexi-msg-meta').last()).toHaveText('Page not shared');
    await expect(panel.locator('[data-capture-note="no_access"]')).toHaveCount(0);
    const chip = await panel.evaluate(() => globalThis.lexiPageCapture.context());
    expect(chip.state).toBe('blocked');
    expect(chip.canRequestAccess).toBe(true);
    const state = await panel.evaluate(() => globalThis.lexiPageCapture.last());
    expect(state.access.origins.length).toBe(1);
    await page.close();
    await panel.close();
  });
  test('signed out, the sign-in screen stands alone: no composer, quick actions or Send; signed in again they come back', async () => {
    const { page, panel } = await env.openWithPanel(`${env.origin}/lease.html`);
    await expect(panel.locator('#composer')).toBeVisible();
    const saved = await env.sw.evaluate(() =>
      chrome.storage.local.get(['lexi_auth_mode', 'lexi_extension_token', 'lexi_account_info']),
    );
    await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SIGN_OUT' }));
    await expect(panel.locator('#signin-screen')).toBeVisible({ timeout: 10_000 });
    await expect(panel.locator('#composer')).toBeHidden();
    await expect(panel.locator('#quick-actions-wrap')).toBeHidden();
    await expect(panel.locator('#prompt-input')).toBeDisabled();
    await expect(panel.locator('#send-btn')).toBeDisabled();

    await env.sw.evaluate((v) => chrome.storage.local.set(v), saved);
    await panel.reload({ waitUntil: 'load' });
    await expect(panel.locator('#signin-screen')).toBeHidden({ timeout: 10_000 });
    await expect(panel.locator('#composer')).toBeVisible();
    await expect(panel.locator('#quick-actions-wrap')).toBeVisible();
    await expect(panel.locator('#prompt-input')).toBeEnabled();
    await expect(panel.locator('#send-btn')).toBeEnabled();
    await page.close();
    await panel.close();
  });
});
