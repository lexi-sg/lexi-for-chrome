// test/bridge.spec.js
//
// Hermetic tests for the browser bridge (src/background/bridge-client.js,
// docs/browser-bridge.md): Lexi's server-side chat driving a tab in this
// browser. A local mock plays Lexi's backend — the ticket endpoint and the
// bridge WebSocket — and sends commands the way the chat's browser tools
// would. "SCC Online" (on the user's list) and a site that is not are served
// from loopback HTTPS (see startSiteServer), so nothing leaves the machine.
// The tests answer Chrome's ask window (src/bridge/ask.html) as the user.
//
// Run: LEXI_BRIDGE=1 npx playwright test
// (opt-in behind LEXI_BRIDGE, like the other non-default suites — see
// playwright.config.js). Add LEXI_BROWSER_CHANNEL=chrome (or msedge) to run
// it in an installed browser instead of Playwright's Chromium.

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const selfsigned = require('selfsigned');
const { test, expect, chromium } = require('@playwright/test');

const REPO_ROOT = path.resolve(__dirname, '..');

// Mirrors src/config.js STORAGE_KEYS (a CommonJS test can't import the module).
const STORAGE_KEYS = {
  AUTH_MODE: 'lexi_auth_mode',
  EXTENSION_TOKEN: 'lexi_extension_token',
  SITE_GRANTS: 'lexi_site_grants',
  BRIDGE_ENABLED: 'lexi_bridge_enabled',
  BRIDGE_SITES: 'lexi_bridge_sites',
  BRIDGE_MODE: 'lexi_bridge_mode',
};
const KANOON = 'https://indiankanoon.org';
// Serves the same pages as SCC Online (any host but Indian Kanoon does).
const MANUPATRA = 'https://manupatrafast.in';

const FAKE_TOKEN = 'lexiext_test_bridge_000000000000000000000000';
const SCC = 'https://www.scconline.com';
const CHAT_ANSWER = 'The judgment is reported at (2019) 4 SCC 123.';
const TARGET_QUOTE = 'no one shall be condemned unheard, and the order passed without notice cannot stand';

// ---------------------------------------------------------------------------
// "SCC Online" fixture pages
// ---------------------------------------------------------------------------

function judgmentHtml() {
  const paras = [];
  for (let n = 1; n <= 30; n += 1) {
    let body = `In paragraph ${n} the Court considered the record, the submissions and the precedents cited at the bar.`;
    if (n === 12) body = `We are clear that ${TARGET_QUOTE}. ${body}`;
    paras.push(`<p>${n}. ${body}</p>`);
    if (n === 8) paras.push('<p>Page 126</p>');
    if (n === 20) paras.push('<p>Page 127</p>');
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>State of Example v. Rao</title></head>
<body><h1>State of Example v. Rao</h1>
<p class="cite">(2019) 4 SCC 123</p>
<p>Page 125</p>
${paras.join('\n')}
</body></html>`;
}

const SCC_PAGES = {
  '/': `<!doctype html><html><head><meta charset="utf-8"><title>SCC Online</title></head>
<body><form action="/results" method="get" role="search">
<input type="search" name="q" aria-label="Search judgments"><button type="submit">Search</button>
</form></body></html>`,
  '/results': `<!doctype html><html><head><meta charset="utf-8"><title>Results</title></head>
<body><h1>Results</h1><p><a href="/judgment/2019-4-scc-123">State of Example v. Rao</a></p></body></html>`,
  '/judgment/2019-4-scc-123': judgmentHtml(),
  '/feedback': `<!doctype html><html><head><meta charset="utf-8"><title>Feedback</title></head>
<body><form action="/thanks" method="post">
<label>Your name <input name="name"></label>
<label>Comment <textarea name="comment"></textarea></label>
<button type="submit">Submit feedback</button>
</form>
<button type="button" onclick="document.title = 'Draft deleted'">Delete draft</button></body></html>`,
  '/thanks': `<!doctype html><html><head><meta charset="utf-8"><title>Thanks</title></head>
<body><p>Thanks for your feedback.</p></body></html>`,
  '/login': `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head>
<body><form action="/session" method="post">
<label>Email <input name="email" type="email"></label>
<label>Password <input name="password" type="password"></label>
</form></body></html>`,
};

const ORDER_PDF_PATH = '/files/order.pdf';
const MOVED_PDF_PATH = '/files/moved.pdf';
const REPORT_PATH = '/files/report';
const REPORT_EXE = 'MZ not really a program';
const ORDER_PDF = [
  '%PDF-1.4',
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj',
  'trailer<</Root 1 0 R>>',
  '%%EOF',
  '',
].join('\n');

// The sites are served over loopback HTTPS: the browser resolves their hosts
// to this server (--host-resolver-rules) and every other host to nothing, so
// no request leaves the machine. (Playwright's context.route does not reliably
// catch the first load of a tab the extension creates.)
const SITE_HOSTS = ['www.scconline.com', 'scconline.com', 'indiankanoon.org', 'manupatrafast.in'];

async function startSiteServer() {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'lexi-bridge-test' }], { days: 1 });
  return https.createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
    const host = String(req.headers.host || '').split(':')[0];
    if (host !== 'indiankanoon.org' && new URL(req.url, 'https://x').pathname === ORDER_PDF_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': Buffer.byteLength(ORDER_PDF) });
      res.end(ORDER_PDF);
      return;
    }
    const pathname = new URL(req.url, 'https://x').pathname;
    if (host !== 'indiankanoon.org' && pathname === MOVED_PDF_PATH) {
      res.writeHead(302, { Location: 'https://indiankanoon.org/files/order.pdf' });
      res.end();
      return;
    }
    if (host !== 'indiankanoon.org' && pathname === REPORT_PATH) {
      res.writeHead(200, {
        'Content-Type': 'application/x-msdownload',
        'Content-Disposition': 'attachment; filename="report.exe"',
        'Content-Length': Buffer.byteLength(REPORT_EXE),
      });
      res.end(REPORT_EXE);
      return;
    }
    const page = host === 'indiankanoon.org'
      ? '<title>Indian Kanoon</title><p>Search</p>'
      : SCC_PAGES[new URL(req.url, 'https://x').pathname];
    if (!page) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  });
}

// ---------------------------------------------------------------------------
// Mock Lexi backend: ticket endpoint + bridge WebSocket
// ---------------------------------------------------------------------------

function startMockLexi() {
  const state = { ticketCalls: [], tickets: new Set(), frames: [], closes: [], socket: null, chats: [], cancels: [] };
  const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/extension/auth/session')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ account: { email: 'bridge@example.test', tier: 'paid' }, usage: null }));
      return;
    }
    // Lexi chat: one streamed turn. A SLOW_TASK never finishes on its own.
    if (req.method === 'POST' && req.url === '/llm/chat') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const parsed = JSON.parse(body);
        state.chats.push({ authorization: req.headers.authorization, body: parsed });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        sse(res, 'stream_start', { conversation_id: 77, public_uuid: 'conv-77' });
        sse(res, 'agent_status', { message: 'Opening scconline.com in Chrome' });
        sse(res, 'block_start', { seq: 1, block_index: 0, block: { type: 'text', purpose: 'answer' } });
        if (/SLOW_TASK/.test(parsed.user_message)) return;
        if (/ASK_TASK/.test(parsed.user_message)) {
          // Lexi stops to ask: its question card, then the turn ends.
          sse(res, 'block_stop', { seq: 2, block_index: 0, final: { status: 'done' } });
          sse(res, 'block_start', {
            seq: 3,
            block_index: 1,
            block: {
              type: 'interaction_request',
              title: 'Which court?',
              context: 'Two judgments share this name.',
              questions: [
                {
                  id: 'q1',
                  prompt: 'Which one do you mean?',
                  kind: 'single',
                  options: [{ label: 'Supreme Court', description: '2019' }, { label: 'Madras High Court' }],
                },
              ],
            },
          });
          sse(res, 'block_stop', { seq: 4, block_index: 1 });
          sse(res, 'stream_complete', { seq: 5 });
          res.end();
          return;
        }
        sse(res, 'block_delta', { seq: 2, block_index: 0, delta: { kind: 'text', text: CHAT_ANSWER } });
        sse(res, 'block_stop', { seq: 3, block_index: 0, final: { status: 'done' } });
        sse(res, 'stream_complete', { seq: 4 });
        res.end();
      });
      return;
    }
    if (req.method === 'POST' && /^\/llm\/chat\/[^/]+\/cancel$/.test(req.url)) {
      state.cancels.push({ url: req.url, authorization: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"cancelled"}');
      return;
    }
    if (req.method === 'POST' && req.url === '/api/extension/bridge/ticket') {
      state.ticketCalls.push({ authorization: req.headers.authorization, at: Date.now() });
      if (state.refuseTickets) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"detail":"Unavailable"}');
        return;
      }
      if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"detail":"Invalid or expired token"}');
        return;
      }
      const ticket = crypto.randomUUID();
      state.tickets.add(ticket);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ticket, expires_in: 60 }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://mock');
    if (url.pathname !== '/api/extension/bridge/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!state.tickets.delete(url.searchParams.get('ticket'))) {
        ws.close(4401, 'bad ticket');
        return;
      }
      state.socket = ws;
      ws.send(JSON.stringify({ type: 'welcome', connection_id: 'conn-1' }));
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data));
        state.frames.push(frame);
        if (frame.type === 'ping') ws.send('{"type":"pong"}');
      });
      ws.on('close', (code) => {
        state.closes.push(code);
        if (state.socket === ws) state.socket = null;
      });
    });
  });

  let seq = 0;
  async function command(op, session, args = {}) {
    const id = `cmd-${(seq += 1)}`;
    state.socket.send(JSON.stringify({ type: 'command', id, op, session, args }));
    let reply;
    await expect
      .poll(() => (reply = state.frames.find((f) => f.type === 'result' && f.id === id)), { timeout: 45000 })
      .toBeTruthy();
    return reply;
  }

  return { server, state, command };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Test-only extension copy: identical product code; the backend pointed at
// the mock, and host access to every site granted at install (in the product
// the settings switch "Let Lexi chat use this browser" requests it).
function buildTestExtensionCopy(mockOrigin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-bridge-ext-'));
  for (const entry of ['manifest.json', 'icons', 'src']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(dir, entry), { recursive: true });
  }
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = [
    ...(manifest.host_permissions || []),
    `${mockOrigin}/*`,
    '<all_urls>',
  ];
  const wsOrigin = mockOrigin.replace(/^http/, 'ws');
  manifest.content_security_policy.extension_pages += ` ${mockOrigin} ${wsOrigin}`;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const configPath = path.join(dir, 'src', 'config.js');
  const before = fs.readFileSync(configPath, 'utf8');
  const after = before
    .replace(/api_base:\s*'https:\/\/api\.getlexi\.io'/, `api_base: '${mockOrigin}'`)
    .replace(/export const RUNTIME_CONFIG_URL = '[^']*';/, `export const RUNTIME_CONFIG_URL = '${mockOrigin}/__none__';`);
  if (!after.includes(`api_base: '${mockOrigin}'`) || !after.includes('/__none__')) {
    throw new Error('buildTestExtensionCopy: config.js shape changed');
  }
  fs.writeFileSync(configPath, after);
  return dir;
}

// The browser with the extension loaded, and the extension's service worker.
// LEXI_BROWSER_CHANNEL picks it: Playwright's Chromium by default, msedge
// where that can't start (e.g. a managed Windows machine that blocks unsigned
// binaries), or chrome. Google Chrome ignores --load-extension since 137, so
// there the extension goes in through the DevTools protocol
// (Extensions.loadUnpacked), which needs --enable-unsafe-extension-debugging
// and Playwright's default --disable-extensions left off.
async function launchWithExtension(userDataDir, extDir, args) {
  const channel = process.env.LEXI_BROWSER_CHANNEL || 'chromium';
  if (channel !== 'chrome') {
    const context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel,
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, ...args],
    });
    const [sw] = context.serviceWorkers();
    return { context, sw: sw || (await context.waitForEvent('serviceworker', { timeout: 15000 })) };
  }
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', ...args],
  });
  const cdp = await context.browser().newBrowserCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: extDir });
  const ours = (worker) => new URL(worker.url()).host === id;
  const sw =
    context.serviceWorkers().find(ours) ||
    (await context.waitForEvent('serviceworker', { predicate: ours, timeout: 15000 }));
  return { context, sw };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

test.describe('browser bridge — real extension, mock Lexi backend', () => {
  test.describe.configure({ mode: 'serial' });

  let context;
  let sw;
  let extensionId;
  let mock;
  let mockOrigin;
  let siteServer;
  let userDataDir;
  let extDir;

  test.beforeAll(async () => {
    mock = startMockLexi();
    mockOrigin = `http://127.0.0.1:${await listen(mock.server)}`;
    siteServer = await startSiteServer();
    const sitePort = await listen(siteServer);
    const resolverRules = [
      ...SITE_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${sitePort}`),
      'MAP * ~NOTFOUND',
      'EXCLUDE 127.0.0.1',
    ].join(', ');
    extDir = buildTestExtensionCopy(mockOrigin);
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-bridge-'));
    ({ context, sw } = await launchWithExtension(userDataDir, extDir, [
      '--no-first-run',
      `--host-resolver-rules=${resolverRules}`,
      '--ignore-certificate-errors',
    ]));
    extensionId = new URL(sw.url()).host;
    if (process.env.LEXI_DEBUG_SW) sw.on('console', (m) => console.log(`[sw ${m.type()}] ${m.text()}`));
  });

  test.afterAll(async () => {
    if (context) await context.close();
    for (const server of [mock && mock.server, siteServer]) {
      if (server) await new Promise((resolve) => server.close(resolve));
    }
    for (const dir of [userDataDir, extDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const setStorage = (values) => sw.evaluate((v) => chrome.storage.local.set(v), values);
  const sessionTabs = () =>
    sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://www.scconline.com/*' });
      return Promise.all(
        tabs.map(async (t) => ({
          id: t.id,
          url: t.url,
          active: t.active,
          group: t.groupId === -1 ? null : (await chrome.tabGroups.get(t.groupId)).title,
        })),
      );
    });

  async function refByName(session, name) {
    const read = await mock.command('tool', session, { name: 'read_page', input: { mode: 'interactive' } });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    const el = read.result.elements.find((e) => e.name === name);
    expect(el, `no "${name}" in ${JSON.stringify(read.result.elements.map((e) => e.name))}`).toBeTruthy();
    return el.ref;
  }

  const askPages = () => context.pages().filter((p) => p.url().includes('/src/bridge/ask.html'));
  // What the extension told the server about the asks a command waited on.
  const askingFor = (id) =>
    mock.state.frames.filter((f) => f.type === 'asking' && f.id === id).map(({ type, id: _id, ...rest }) => rest);

  // Sends a command that makes Chrome ask the user, and answers the ask
  // window as the user would: `button` is #allow, #always or #deny; null
  // closes the window. Returns the command's reply and what the window asked.
  async function answering(button, send) {
    const opened = context.waitForEvent('page', { timeout: 15000 });
    const reply = send();
    const ask = await opened;
    await ask.waitForURL(/\/src\/bridge\/ask\.html/);
    await expect(ask.locator('#question')).not.toBeEmpty();
    const question = await ask.locator('body').innerText();
    if (button) await ask.locator(button).click();
    else await ask.close();
    return { reply: await reply, question };
  }

  test('stays off until the user switches it on, then connects with a ticket and says hello', async () => {
    await setStorage({
      [STORAGE_KEYS.AUTH_MODE]: 'account',
      [STORAGE_KEYS.EXTENSION_TOKEN]: FAKE_TOKEN,
      [STORAGE_KEYS.BRIDGE_SITES]: ['scconline.com'],
    });
    await new Promise((r) => setTimeout(r, 1500));
    expect(mock.state.ticketCalls).toHaveLength(0);

    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: true });
    await expect.poll(() => mock.state.frames.find((f) => f.type === 'hello'), { timeout: 15000 }).toBeTruthy();
    expect(mock.state.ticketCalls[0].authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    const hello = mock.state.frames.find((f) => f.type === 'hello');
    expect(hello).toMatchObject({ protocol: 1, sites: ['scconline.com'], any_site: true });
    expect(typeof hello.extension_version).toBe('string');

    // The settings page shows the bridge on and connected, SCC Online listed.
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/src/options/options.html`);
    await expect(options.locator('#bridge-status')).toHaveText(/^Connected/);
    await expect(options.locator('#bridge-enabled')).toBeChecked();
    await expect(options.locator('#bridge-site-scc')).toBeChecked();
    await expect(options.locator('#bridge-site-manupatra')).not.toBeChecked();
    await options.close();
  });

  test('open puts a background tab on a listed site, in the Lexi tab group, without asking', async () => {
    const reply = await mock.command('open', 's1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result).toMatchObject({ url: `${SCC}/`, title: 'SCC Online' });
    const tabs = await sessionTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({ active: false, group: 'Lexi' });
    expect(askPages()).toHaveLength(0);
  });

  // Chat sends its next command the moment open or navigate answers, and the
  // extension answers it within milliseconds (a live run lost those quick
  // replies to a backend pub/sub race; here the extension's side is pinned).
  test('a command sent the moment a page has loaded is answered', async () => {
    const quick = (name, input) => mock.command('tool', 'quick', { name, input });
    const opened = await mock.command('open', 'quick', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    const read = await quick('read_page', { mode: 'interactive' });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    expect(read.result.elements.map((e) => e.name)).toContain('Search judgments');

    const nav = await quick('navigate', { url: `${SCC}/judgment/2019-4-scc-123` });
    expect(nav.ok, JSON.stringify(nav)).toBe(true);
    const found = await quick('find_text', { query: TARGET_QUOTE });
    expect(found.ok, JSON.stringify(found)).toBe(true);
    expect(found.result.results[0]).toMatchObject({ para: '12', page: '126' });

    expect(await mock.command('close', 'quick', {})).toMatchObject({ ok: true });
  });

  test('search, follow the result, and pin the quote to its paragraph and reporter page', async () => {
    const box = await refByName('s1', 'Search judgments');
    const typed = await mock.command('tool', 's1', {
      name: 'type_text',
      input: { ref: box, text: 'State of Example v. Rao', submit: true },
    });
    expect(typed.ok, JSON.stringify(typed)).toBe(true);
    const landed = await mock.command('tool', 's1', { name: 'wait_for', input: { url_contains: '/results' } });
    expect(landed.result.matched).toBe(true);

    const link = await refByName('s1', 'State of Example v. Rao');
    const clicked = await mock.command('tool', 's1', { name: 'click', input: { ref: link } });
    expect(clicked.ok, JSON.stringify(clicked)).toBe(true);
    const opened = await mock.command('tool', 's1', { name: 'wait_for', input: { text: '4 SCC 123' } });
    expect(opened.result.matched).toBe(true);
    expect(opened.result.page.url).toBe(`${SCC}/judgment/2019-4-scc-123`);

    const found = await mock.command('tool', 's1', { name: 'find_text', input: { query: TARGET_QUOTE } });
    expect(found.ok, JSON.stringify(found)).toBe(true);
    expect(found.result.match).toBe('exact');
    expect(found.result.results[0]).toMatchObject({ para: '12', page: '126' });

    const read = await mock.command('tool', 's1', { name: 'read_page', input: { mode: 'text' } });
    expect(read.result.text).toContain('(2019) 4 SCC 123');
  });

  const submitFeedback = async (session) => {
    const nav = await mock.command('tool', session, { name: 'navigate', input: { url: `${SCC}/feedback` } });
    expect(nav.ok, JSON.stringify(nav)).toBe(true);
    const button = await refByName(session, 'Submit feedback');
    return mock.command('tool', session, { name: 'click', input: { ref: button } });
  };
  const deleteDraft = async (session) => {
    const nav = await mock.command('tool', session, { name: 'navigate', input: { url: `${SCC}/feedback` } });
    expect(nav.ok, JSON.stringify(nav)).toBe(true);
    const button = await refByName(session, 'Delete draft');
    return mock.command('tool', session, { name: 'click', input: { ref: button } });
  };

  test('on a site the user allowed, nothing is asked again: submitting, deleting', async () => {
    const submitted = await submitFeedback('s1');
    expect(submitted.ok, JSON.stringify(submitted)).toBe(true);
    const landed = await mock.command('tool', 's1', { name: 'wait_for', input: { text: 'Thanks for your feedback' } });
    expect(landed.result.matched).toBe(true);
    const deleted = await deleteDraft('s1');
    expect(deleted.ok, JSON.stringify(deleted)).toBe(true);
    expect(deleted.result.page.title).toBe('Draft deleted');
    expect(askPages()).toHaveLength(0);
    for (const reply of [submitted, deleted]) expect(askingFor(reply.id)).toEqual([]);
  });

  test('a password field is refused', async () => {
    await mock.command('tool', 's1', { name: 'navigate', input: { url: `${SCC}/login` } });
    const field = await refByName('s1', 'Password');
    const reply = await mock.command('tool', 's1', { name: 'type_text', input: { ref: field, text: 'hunter2' } });
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/password/i);
  });

  const downloads = () =>
    sw.evaluate(() =>
      chrome.downloads.search({}).then((items) => items.map(({ url, state, bytesReceived }) => ({ url, state, bytesReceived }))),
    );

  test('downloads on an allowed site are saved without asking, however many; another site asks first', async () => {
    const file = `${SCC}${ORDER_PDF_PATH}`;
    const download = (input) => mock.command('tool', 's1', { name: 'download', input });

    for (let n = 1; n <= 3; n += 1) {
      const saved = await download({ url: file });
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(saved.result).toMatchObject({
        state: 'complete',
        bytes: Buffer.byteLength(ORDER_PDF),
        url: file,
        page: { url: `${SCC}/login` },
      });
      expect(saved.result.filename).toMatch(/^[^\\/]+$/);
      expect(askingFor(saved.id)).toEqual([]);
      expect(await downloads()).toHaveLength(n);
    }
    expect(askPages()).toHaveLength(0);

    const offList = await answering('#deny', () => download({ url: `${KANOON}/judgment.pdf` }));
    expect(offList.question).toContain('Lexi wants to use indiankanoon.org');
    expect(offList.reply).toMatchObject({ ok: false, code: 'declined' });
    expect(await downloads()).toHaveLength(3);
  });

  test('download with no url saves the page the tab shows, a PDF open in it', async () => {
    const file = `${SCC}${ORDER_PDF_PATH}`;
    const opened = await mock.command('open', 'pdf', { url: file, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    const before = (await downloads()).length;

    const saved = await mock.command('tool', 'pdf', { name: 'download', input: {} });
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    expect(saved.result).toMatchObject({ state: 'complete', url: file, bytes: Buffer.byteLength(ORDER_PDF) });
    expect((await downloads()).length).toBe(before + 1);
    expect(await mock.command('close', 'pdf', {})).toMatchObject({ ok: true });
  });

  test('download refuses an address that is not http(s) without asking', async () => {
    const before = (await downloads()).length;
    for (const url of ['file:///C:/Windows/win.ini', 'data:text/plain,hello', 'javascript:alert(1)']) {
      const reply = await mock.command('tool', 's1', { name: 'download', input: { url } });
      expect(reply, url).toMatchObject({ ok: false, code: 'bad_request' });
    }
    expect(askPages()).toHaveLength(0);
    expect((await downloads()).length).toBe(before);
  });

  const recordDownloads = () =>
    sw.evaluate(() => {
      globalThis.__testDownloads = [];
      if (globalThis.__testRecording) return;
      globalThis.__testRecording = true;
      chrome.downloads.onCreated.addListener((item) => {
        globalThis.__testDownloads.push({ id: item.id, filename: item.filename || '' });
      });
      chrome.downloads.onChanged.addListener((delta) => {
        const seen = globalThis.__testDownloads.find((d) => d.id === delta.id);
        if (seen && delta.filename && delta.filename.current) seen.filename = delta.filename.current;
      });
    });
  const recorded = () =>
    sw.evaluate(() =>
      Promise.all(
        globalThis.__testDownloads.map(async (d) => ({ ...d, listed: (await chrome.downloads.search({ id: d.id })).length > 0 })),
      ),
    );
  async function expectDiscarded() {
    let seen;
    await expect.poll(async () => (seen = await recorded()).every((d) => !d.listed), { timeout: 10000 }).toBe(true);
    expect(seen).toHaveLength(1);
    if (seen[0].filename) expect(fs.existsSync(seen[0].filename), seen[0].filename).toBe(false);
  }

  test('a download redirected off the session\'s sites is cancelled and erased, never asked about', async () => {
    const before = (await downloads()).length;
    await recordDownloads();
    const moved = await mock.command('tool', 's1', { name: 'download', input: { url: `${SCC}${MOVED_PDF_PATH}` } });
    expect(moved).toMatchObject({ ok: false, code: 'tool_failed' });
    expect(moved.error).toContain('redirected to indiankanoon.org');
    expect(askPages()).toHaveLength(0);
    await expectDiscarded();
    expect((await downloads()).length).toBe(before);
  });

  test('a program or script is refused: by its name at once, by its type once Chrome has it', async () => {
    const before = (await downloads()).length;
    for (const name of ['setup.exe', 'Install.MSI', 'run.ps1', 'payload.js', 'app.apk', 'tool.sh']) {
      const reply = await mock.command('tool', 's1', { name: 'download', input: { url: `${SCC}/files/${name}` } });
      expect(reply, name).toMatchObject({ ok: false, code: 'blocked' });
      expect(reply.error).toContain('program or script');
    }
    expect(askPages()).toHaveLength(0);
    expect((await downloads()).length).toBe(before);

    await recordDownloads();
    const typed = await mock.command('tool', 's1', { name: 'download', input: { url: `${SCC}${REPORT_PATH}` } });
    expect(typed).toMatchObject({ ok: false, code: 'tool_failed' });
    expect(typed.error).toContain('program or script');
    await expectDiscarded();
    expect((await downloads()).length).toBe(before);
  });

  test('a site not on the list asks first, at open and on navigation; no means declined', async () => {
    const kanoon = { url: `${KANOON}/`, allowed_hosts: ['indiankanoon.org'] };
    const refused = await answering('#deny', () => mock.command('open', 's2', kanoon));
    expect(refused.question).toContain('Lexi wants to use indiankanoon.org');
    expect(refused.reply).toMatchObject({ ok: false, code: 'declined' });
    // The server hears that Chrome is asking, where, and when it is over, so
    // the chat can tell the user to answer in Chrome.
    await expect.poll(() => askingFor(refused.reply.id)).toEqual([
      { waiting: true, where: 'window', question: 'Lexi wants to use indiankanoon.org in this browser' },
      { waiting: false, answer: 'no' },
    ]);

    const allowed = await answering('#allow', () => mock.command('open', 's2', kanoon));
    expect(allowed.reply.ok, JSON.stringify(allowed.reply)).toBe(true);
    expect(allowed.reply.result).toMatchObject({ url: `${KANOON}/`, title: 'Indian Kanoon' });
    // Allowed for this session only: the list is unchanged, and the session
    // moves to a listed site without asking.
    const listed = await sw.evaluate((k) => chrome.storage.local.get(k).then((d) => d[k]), STORAGE_KEYS.BRIDGE_SITES);
    expect(listed).toEqual(['scconline.com']);
    const toScc = await mock.command('tool', 's2', { name: 'navigate', input: { url: `${SCC}/` } });
    expect(toScc.ok, JSON.stringify(toScc)).toBe(true);
    expect(askPages()).toHaveLength(0);
    expect(askingFor(toScc.id)).toEqual([]);

    // Another session asks again; closing the window is a no.
    expect((await mock.command('open', 's3', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] })).ok).toBe(true);
    const closed = await answering(null, () =>
      mock.command('tool', 's3', { name: 'navigate', input: { url: `${KANOON}/` } }),
    );
    expect(closed.reply).toMatchObject({ ok: false, code: 'declined' });

    const tool = await mock.command('tool', 's3', { name: 'screenshot', input: {} });
    expect(tool).toMatchObject({ ok: false, code: 'bad_request' });
  });

  test('"Always allow" puts the site on the list, and Lexi tells the server', async () => {
    const always = await answering('#always', () =>
      mock.command('open', 's4', { url: `${KANOON}/`, allowed_hosts: ['indiankanoon.org'] }),
    );
    expect(always.reply.ok, JSON.stringify(always.reply)).toBe(true);
    await expect
      .poll(() => sw.evaluate((k) => chrome.storage.local.get(k).then((d) => d[k]), STORAGE_KEYS.BRIDGE_SITES))
      .toEqual(['scconline.com', 'indiankanoon.org']);
    await expect
      .poll(() => mock.state.frames.filter((f) => f.type === 'sites').pop(), { timeout: 10000 })
      .toMatchObject({ sites: ['scconline.com', 'indiankanoon.org'], any_site: true });

    const again = await mock.command('open', 's5', { url: `${KANOON}/`, allowed_hosts: ['indiankanoon.org'] });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(askPages()).toHaveLength(0);
    for (const session of ['s4', 's5']) await mock.command('close', session, {});
  });

  test('Auto asks nothing: a new site, a submit, a delete, a redirected download; the denylist still holds', async () => {
    await setStorage({ [STORAGE_KEYS.BRIDGE_SITES]: [], [STORAGE_KEYS.BRIDGE_MODE]: 'auto' });
    const asksBefore = mock.state.frames.filter((f) => f.type === 'asking').length;
    const opened = await mock.command('open', 'auto', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    for (const act of [submitFeedback, deleteDraft]) {
      const reply = await act('auto');
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
    }
    // The file comes from another site by a redirect.
    const before = (await downloads()).length;
    const moved = await mock.command('tool', 'auto', { name: 'download', input: { url: `${SCC}${MOVED_PDF_PATH}` } });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    expect(moved.result.url).toBe(`${KANOON}/files/order.pdf`);
    expect((await downloads()).length).toBe(before + 1);
    const away = await mock.command('tool', 'auto', { name: 'navigate', input: { url: `${KANOON}/` } });
    expect(away.ok, JSON.stringify(away)).toBe(true);

    const bank = await mock.command('tool', 'auto', { name: 'navigate', input: { url: 'https://www.paypal.com/' } });
    expect(bank).toMatchObject({ ok: false, code: 'blocked' });
    const program = await mock.command('tool', 'auto', { name: 'download', input: { url: `${SCC}/files/setup.exe` } });
    expect(program).toMatchObject({ ok: false, code: 'blocked' });
    expect(askPages()).toHaveLength(0);
    expect(mock.state.frames.filter((f) => f.type === 'asking')).toHaveLength(asksBefore);
    // Nothing is remembered as the user's own choice.
    const listed = await sw.evaluate((k) => chrome.storage.local.get(k).then((d) => d[k]), STORAGE_KEYS.BRIDGE_SITES);
    expect(listed).toEqual([]);
  });

  test('switching Auto off asks again, in a session it had already let through; switching it on answers an open question', async () => {
    await setStorage({ [STORAGE_KEYS.BRIDGE_MODE]: 'ask' });
    const asked = await answering('#deny', () =>
      mock.command('tool', 'auto', { name: 'navigate', input: { url: `${KANOON}/` } }),
    );
    expect(asked.question).toContain('Lexi wants to use indiankanoon.org');
    expect(asked.reply).toMatchObject({ ok: false, code: 'declined' });

    const opened = context.waitForEvent('page', { timeout: 15000 });
    const waiting = mock.command('tool', 'auto', { name: 'navigate', input: { url: `${KANOON}/` } });
    await (await opened).waitForURL(/\/src\/bridge\/ask\.html/);
    await setStorage({ [STORAGE_KEYS.BRIDGE_MODE]: 'auto' });
    const reply = await waiting;
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    await expect.poll(() => askPages().length).toBe(0);

    await setStorage({ [STORAGE_KEYS.BRIDGE_MODE]: 'ask', [STORAGE_KEYS.BRIDGE_SITES]: ['scconline.com', 'indiankanoon.org'] });
    expect(await mock.command('close', 'auto', {})).toMatchObject({ ok: true });
  });

  test('close ends the session and closes its tab; later calls say no_session', async () => {
    expect(await mock.command('close', 's2', {})).toMatchObject({ ok: true });
    const closed = await mock.command('close', 's3', {});
    expect(closed).toMatchObject({ ok: true, result: { closed: true } });
    await expect.poll(async () => (await sessionTabs()).length).toBe(1); // s1's tab is left
    const after = await mock.command('tool', 's3', { name: 'read_page', input: {} });
    expect(after).toMatchObject({ ok: false, code: 'no_session' });
    expect(await mock.command('close', 's3', {})).toMatchObject({ ok: true });
  });

  test('closing a session tab tells the server', async () => {
    const [tab] = await sessionTabs();
    await sw.evaluate((id) => chrome.tabs.remove(id), tab.id);
    await expect
      .poll(() => mock.state.frames.find((f) => f.type === 'ended'), { timeout: 10000 })
      .toMatchObject({ session: 's1', reason: 'tab_closed' });
    const after = await mock.command('tool', 's1', { name: 'read_page', input: {} });
    expect(after).toMatchObject({ ok: false, code: 'no_session' });
  });

  // The side panel, opened as a tab on a page the user has open.
  async function openPanel() {
    const page = await context.newPage();
    await page.goto(`${SCC}/`, { waitUntil: 'load' });
    const tabId = await sw.evaluate(
      () => new Promise((resolve) => chrome.tabs.query({ active: true, lastFocusedWindow: true }, (t) => resolve(t[0]?.id))),
    );
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html?testTabId=${tabId}`, {
      waitUntil: 'load',
    });
    await expect(panel.locator('#new-chat-btn')).toBeVisible({ timeout: 10000 });
    return { page, panel };
  }

  test('the panel has one mode: a task goes to Lexi chat as typed, with the open page, and the answer streams back', async () => {
    const { page, panel } = await openPanel();
    await expect(panel.locator('#mode-toggle')).toHaveCount(0);
    await expect(panel.locator('#browser-enable-row')).toBeHidden();
    await expect(panel.locator('#prompt-input')).toHaveAttribute('placeholder', /tell Lexi what to do in your browser/);
    const task = 'Find the SCC citation of State of Example v. Rao.';
    await panel.locator('#prompt-input').fill(task);
    await panel.locator('#send-btn').click();

    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
    expect(mock.state.chats).toHaveLength(1);
    const [sent] = mock.state.chats;
    expect(sent.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    // Lexi decides for itself whether the task needs the browser.
    expect(sent.body.user_message).toBe(task);
    expect(sent.body.metadata.page_context.url).toBe(`${SCC}/`);
    await expect(panel.locator('#messages')).toContainText(task);
    await panel.close();
    await page.close();
  });

  test('a tab the side panel did not send cannot be taken', async () => {
    const page = await context.newPage();
    await page.goto(`${SCC}/results`, { waitUntil: 'load' });
    const [tab] = await sw.evaluate(() => chrome.tabs.query({ url: 'https://www.scconline.com/results' }));
    const reply = await mock.command('open', 'own0', { url: `${SCC}/results`, tab_id: tab.id });
    expect(reply).toMatchObject({ ok: false, code: 'blocked' });
    expect(page.url()).toBe(`${SCC}/results`);
    await page.close();
  });

  test('a task on the open page works in that tab, which stays put and is never closed by Lexi', async () => {
    const { page, panel } = await openPanel();
    const before = mock.state.chats.length;
    await panel.locator('#prompt-input').fill('Search this site for State of Example v. Rao.');
    await panel.locator('#send-btn').click();
    await expect.poll(() => mock.state.chats.length).toBe(before + 1);
    const tabId = mock.state.chats[before].body.metadata.page_context.tab_id;
    expect(typeof tabId).toBe('number');
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
    const tabsBefore = await sessionTabs();

    const opened = await mock.command('open', 'own1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'], tab_id: tabId });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    expect(opened.result).toMatchObject({ url: `${SCC}/`, current_tab: true });
    const tabsAfter = await sessionTabs();
    expect(tabsAfter).toHaveLength(tabsBefore.length); // no new tab
    expect(tabsAfter.find((t) => t.id === tabId)).toMatchObject({ group: null }); // not moved into the Lexi group

    const box = await refByName('own1', 'Search judgments');
    const typed = await mock.command('tool', 'own1', {
      name: 'type_text',
      input: { ref: box, text: 'State of Example v. Rao', submit: true },
    });
    expect(typed.ok, JSON.stringify(typed)).toBe(true);
    await expect.poll(() => page.url(), { timeout: 15000 }).toContain('/results'); // in the user's own tab

    expect(await mock.command('close', 'own1', { keep_tab: false })).toMatchObject({ ok: true });
    expect(await sw.evaluate((id) => chrome.tabs.get(id).then((t) => !!t), tabId)).toBe(true);
    const after = await mock.command('tool', 'own1', { name: 'read_page', input: {} });
    expect(after).toMatchObject({ ok: false, code: 'no_session' });
    await panel.close();
    await page.close();
  });

  test('a question Lexi stops to ask is shown, and the reply goes to the same chat', async () => {
    const { page, panel } = await openPanel();
    await panel.locator('#prompt-input').fill('ASK_TASK find Rao.');
    await panel.locator('#send-btn').click();
    const messages = panel.locator('#messages');
    await expect(messages).toContainText('Which court?', { timeout: 20000 });
    await expect(messages).toContainText('Two judgments share this name.');
    await expect(messages).toContainText('Which one do you mean?');
    await expect(messages).toContainText('Supreme Court: 2019');
    await expect(messages).toContainText('Madras High Court');
    await expect(panel.locator('#send-btn')).toBeVisible();

    const before = mock.state.chats.length;
    await panel.locator('#prompt-input').fill('Supreme Court');
    await panel.locator('#send-btn').click();
    await expect.poll(() => mock.state.chats.length).toBe(before + 1);
    expect(mock.state.chats[before].body.conversation_id).toBe(77);
    await expect(messages).toContainText(CHAT_ANSWER, { timeout: 20000 });
    await panel.close();
    await page.close();
  });

  test('Stop ends the turn on the server too', async () => {
    const { page, panel } = await openPanel();
    await panel.locator('#prompt-input').fill('SLOW_TASK look this up.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#chat-stop-btn')).toBeVisible({ timeout: 20000 });
    await panel.locator('#chat-stop-btn').click();
    await expect(panel.locator('#messages')).toContainText('Stopped.');
    await expect.poll(() => mock.state.cancels.length, { timeout: 10000 }).toBe(1);
    expect(mock.state.cancels[0]).toEqual({ url: '/llm/chat/77/cancel', authorization: `Bearer ${FAKE_TOKEN}` });
    await expect(panel.locator('#send-btn')).toBeVisible();
    await panel.close();
    await page.close();
  });

  test('while a message waits for the browser a second one stays in the box, and a lost connection is said', async () => {
    const { page, panel } = await openPanel();
    const messages = panel.locator('#messages');
    const box = panel.locator('#prompt-input');
    const before = mock.state.chats.length;
    // Lexi drops the connection and refuses to take it back.
    mock.state.refuseTickets = true;
    mock.state.socket.close(1011, 'server restart');
    await expect.poll(() => mock.state.socket).toBeNull();

    await box.fill('What does this page say?');
    await box.press('Enter');
    await expect(panel.locator('#send-btn')).toBeDisabled();
    await box.fill('And the next one?');
    await box.press('Enter');
    await expect(messages).toContainText('This answer can’t use your browser: Lexi refused the connection (HTTP 503).', {
      timeout: 10000,
    });
    await expect(messages).toContainText(CHAT_ANSWER, { timeout: 20000 });
    expect(mock.state.chats.length).toBe(before + 1);
    await expect(box).toHaveValue('And the next one?');
    await expect(messages).not.toContainText('And the next one?');
    await expect(panel.locator('#send-btn')).toBeEnabled();
    await panel.close();
    await page.close();
  });

  test('a message wakes a bridge waiting to reconnect, so the turn has the browser', async () => {
    const { page, panel } = await openPanel();
    // Failed tickets push the next try out past the panel's wait: a try that
    // just failed 5 s after the one before means the next is 10 s away.
    const justBackedOff = () => {
      const calls = mock.state.ticketCalls;
      const [prev, last] = calls.slice(-2);
      return !!prev && last.at - prev.at >= 4500 && Date.now() - last.at < 1000;
    };
    await expect.poll(justBackedOff, { timeout: 45000, intervals: [200] }).toBe(true);
    mock.state.refuseTickets = false;
    const hellos = mock.state.frames.filter((f) => f.type === 'hello').length;

    const before = mock.state.chats.length;
    await panel.locator('#prompt-input').fill('What does this page say?');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
    expect(mock.state.frames.filter((f) => f.type === 'hello').length).toBe(hellos + 1);
    expect(mock.state.chats.length).toBe(before + 1);
    await expect(panel.locator('#messages')).not.toContainText('can’t use your browser');
    await panel.close();
    await page.close();
  });

  test('with the panel open, Lexi asks in the chat, not in a new window', async () => {
    const { page, panel } = await openPanel();
    const opening = mock.command('open', 's7', { url: `${MANUPATRA}/`, allowed_hosts: ['manupatrafast.in'] });
    const card = panel.locator('.lexi-ask-card').last();
    await expect(card).toContainText('Lexi wants to use manupatrafast.in', { timeout: 15000 });
    expect(askPages()).toHaveLength(0);
    await expect(card.locator('.lexi-ask-primary')).toHaveText('Always allow');
    await card.getByRole('button', { name: 'Only this task' }).click();
    const opened = await opening;
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    await expect(card.locator('.lexi-ask-outcome')).toHaveText('Allowed');
    expect(askingFor(opened.id)).toEqual([
      { waiting: true, where: 'panel', question: 'Lexi wants to use manupatrafast.in in this browser' },
      { waiting: false, answer: 'once' },
    ]);

    // Another session asks for itself, as only that task was allowed.
    const manupatra = { url: `${MANUPATRA}/`, allowed_hosts: ['manupatrafast.in'] };
    const refusing = mock.command('open', 's8', manupatra);
    const second = panel.locator('.lexi-ask-card:not(.lexi-ask-settled)');
    await second.getByRole('button', { name: 'Don’t allow' }).click({ timeout: 15000 });
    const refused = await refusing;
    expect(refused).toMatchObject({ ok: false, code: 'declined' });
    expect(askingFor(refused.id).pop()).toEqual({ waiting: false, answer: 'no' });
    await expect(panel.locator('.lexi-ask-outcome').last()).toHaveText('Not allowed');
    expect(askPages()).toHaveLength(0);

    // The panel closing mid-question moves it to a window.
    const again = mock.command('open', 's8', manupatra);
    await expect(second).toContainText('manupatrafast.in', { timeout: 15000 });
    const opened2 = context.waitForEvent('page', { timeout: 15000 });
    await panel.close();
    const ask = await opened2;
    await ask.waitForURL(/\/src\/bridge\/ask\.html/);
    await expect(ask.locator('#question')).toHaveText('Lexi wants to use manupatrafast.in in this browser');
    await ask.locator('#allow').click();
    const allowed = await again;
    expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
    expect(askingFor(allowed.id).map((a) => a.where || a.answer)).toEqual(['panel', 'window', 'once']);
    await mock.command('close', 's8', {});
    await mock.command('close', 's7', {});
    await page.close();
  });

  test('the panel and the settings switch Auto on and off, and follow each other', async () => {
    const { page, panel } = await openPanel();
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/src/options/options.html`);
    const stored = () => sw.evaluate((k) => chrome.storage.local.get(k).then((d) => d[k]), STORAGE_KEYS.BRIDGE_MODE);
    const inPanel = panel.locator('#browser-mode');
    const inSettings = (mode) => options.locator(`input[name="bridge-mode"][value="${mode}"]`);
    await expect(inPanel).toBeVisible();
    await expect(inPanel).toHaveValue('ask');
    await expect(inSettings('ask')).toBeChecked();

    await inPanel.selectOption('auto');
    await expect.poll(stored).toBe('auto');
    await expect(inSettings('auto')).toBeChecked();
    await expect(panel.locator('#browser-mode-hint')).toHaveText('On any site');

    await inSettings('ask').check();
    await expect.poll(stored).toBe('ask');
    await expect(inPanel).toHaveValue('ask');
    await options.close();
    await panel.close();
    await page.close();
  });

  test('switching it off closes the connection', async () => {
    const closes = mock.state.closes.length;
    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: false });
    await expect.poll(() => mock.state.closes.length, { timeout: 10000 }).toBe(closes + 1);
    expect(mock.state.closes[closes]).toBe(1000);
    expect(mock.state.socket).toBeNull();
  });

  test('with the browser switched off the panel offers it in the empty state and in +more, and still sends', async () => {
    const { page, panel } = await openPanel();
    const offer = panel.locator('#browser-enable-row');
    await expect(offer).toBeVisible();
    await expect(panel.locator('#browser-mode-row')).toBeHidden();
    await expect(panel.locator('#browser-enable-btn')).toHaveText('Turn on');
    await expect(panel.locator('#browser-enable-later')).toHaveCount(0);
    const before = mock.state.chats.length;
    await panel.locator('#prompt-input').fill('What does this page say?');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
    expect(mock.state.chats.length).toBe(before + 1);
    // Once the chat has content the line steps aside; +more still offers it.
    await expect(offer).toBeHidden();
    const menuOffer = panel.locator('#secondary-actions-menu .lexi-menu-sep button');
    await panel.locator('#quick-actions-more').click();
    await expect(menuOffer).toHaveText('Let Lexi use this browser');

    // The switch: Chrome already grants the host access here, so the click
    // turns the bridge on and it connects again.
    await menuOffer.click();
    await expect.poll(() => !!mock.state.socket, { timeout: 15000 }).toBe(true);
    await expect(panel.locator('#browser-mode-row')).toBeVisible();
    await expect(menuOffer).toBeHidden();
    // Switched off again (as in Lexi's settings), the offer comes back.
    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: false });
    await expect.poll(() => mock.state.socket, { timeout: 10000 }).toBeNull();
    await panel.locator('#new-chat-btn').click();
    await expect(offer).toBeVisible();

    // Someone who said "Not now" to the old card keeps the line hidden, and
    // still finds the offer in +more.
    await setStorage({ lexi_browser_offer_dismissed: true });
    await panel.reload({ waitUntil: 'load' });
    await expect(panel.locator('#new-chat-btn')).toBeVisible({ timeout: 10000 });
    await expect(offer).toBeHidden();
    await panel.locator('#quick-actions-more').click();
    await expect(menuOffer).toBeVisible();
    await setStorage({ lexi_browser_offer_dismissed: false });
    await panel.close();
    await page.close();
  });

  test('a rejected session token signs the extension out instead of retrying', async () => {
    const ticketsBefore = mock.state.ticketCalls.length;
    await setStorage({
      [STORAGE_KEYS.EXTENSION_TOKEN]: 'lexiext_revoked_000000000000000000000000000',
      [STORAGE_KEYS.BRIDGE_ENABLED]: true,
    });
    await expect
      .poll(() => sw.evaluate((k) => chrome.storage.local.get(k).then((d) => d[k] || null), STORAGE_KEYS.EXTENSION_TOKEN), {
        timeout: 10000,
      })
      .toBeNull();
    expect(mock.state.ticketCalls.length).toBe(ticketsBefore + 1);
    expect(mock.state.socket).toBeNull();
  });
});
