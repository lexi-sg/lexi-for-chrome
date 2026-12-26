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
const { pathToFileURL } = require('node:url');
const { test, expect, chromium } = require('@playwright/test');
const { makePdf } = require('./make-pdf.js');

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

function captchaHtml(action, buttonType, { top = false } = {}) {
  const img = (n) =>
    `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#eee"/><text x="14" y="27" font-size="20" font-family="monospace">x7Kq${n}</text></svg>`,
    )}`;
  const inPlace = `document.getElementById('result').textContent = 'WP 123/2026 is listed on 2 January 2027.';
document.getElementById('captcha_image').src = ${JSON.stringify(img(2))}; document.getElementById('captcha_code').value = '';`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Case status</title>
<style>body{font:15px/1.5 Georgia,serif;margin:0;padding:${top ? '8px 16px' : '72px 40px'};background:#f7f5ef;color:#222}
${top ? 'h1{display:none}form{margin:0 auto}' : ''}
form{background:#fff;border:1px solid #ddd;padding:20px;max-width:420px}label{display:block;margin:10px 0}
input{font:inherit;padding:4px 6px}button{font:inherit;padding:6px 16px}</style></head>
<body><h1>Case status</h1>
<form ${action ? `action="${action}" method="get"` : 'onsubmit="return false"'}>
<label>Case number <input name="case" value="WP 123/2026"></label>
<img id="captcha_image" alt="captcha" src="${img(1)}" width="120" height="40">
<label>Enter the code shown <input name="captcha_code" id="captcha_code"></label>
<button type="${buttonType}" ${buttonType === 'button' ? `onclick="${inPlace.replace(/"/g, '&quot;')}"` : ''}>Search</button>
</form><p id="result"></p></body></html>`;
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
  // A case-status form behind a CAPTCHA, the way eCourts asks for one.
  '/captcha': captchaHtml('/captcha-done', 'submit'),
  // The same, but Search loads the result in place and shows a fresh CAPTCHA.
  '/captcha-ajax': captchaHtml(null, 'button'),
  // The CAPTCHA right at the top of the page, where the waiting card sits.
  '/captcha-top': captchaHtml('/captcha-done', 'submit', { top: true }),
  // A home page with a CAPTCHA on its sign-in box, and every kind of button that
  // leads past it to the case status page.
  '/gate': `<!doctype html><html><head><meta charset="utf-8"><title>Court home</title></head>
<body><h1>Court home</h1>
<form action="/thanks"><img id="captcha_image" alt="captcha" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="120" height="40">
<label>Code <input name="captcha_code"></label><button>Sign in</button></form>
<p><a href="/captcha-done" target="_blank">New tab link</a>
<a href="/captcha-done"><img alt="Picture link" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40"></a></p>
<form action="/captcha-done" target="_blank"><button>New tab form</button></form>
<button type="button" onclick="window.open('/captcha-done')">Window open</button>
<button type="button" onclick="window.open('/captcha-done', 'status', 'width=500,height=400')">Popup window</button>
<button type="button" onclick="const w = window.open('', '_blank'); w.location.href = '/captcha-done'">Window then address</button>
<button type="button" onclick="setTimeout(() => window.open('/captcha-done'), 400)">Late window</button>
<button type="button" onclick="window.open('https://manupatrafast.in/results')">Window elsewhere</button>
<button type="button" onclick="const w = window.open('', '_blank'); w.document.write('<h1>Print copy</h1>'); w.document.close(); w.focus(); w.print(); w.close(); document.getElementById('printed').textContent = 'Printed: ' + w.closed">Print view</button>
<p id="printed"></p>
<button type="button" onclick="window.open('https://manupatrafast.in/results', 'signin', 'width=500,height=400')">Sign in elsewhere</button>
<button type="button" onclick="window.open('/gate-signin', 'signin', 'width=500,height=400')">Sign in here</button>
<button type="button" onclick="if (confirm('You are leaving this page.')) location.href = '/captcha-done'">Asks first</button>
<div id="plain" style="cursor:pointer;width:160px"><span>Case status tile</span></div>
<script>document.getElementById('plain').addEventListener('click', () => { location.href = '/captcha-done'; });</script>
</body></html>`,
  // A sign-in pop-up of the page's own site: it stays blocked, then sends the page that
  // opened it on and closes itself.
  '/gate-signin': `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head>
<body><h1>Sign in</h1><img id="captcha_image" alt="captcha" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="120" height="40">
<button type="button" onclick="opener.location.href = '/captcha-done'; window.close()">Finish</button></body></html>`,
  '/captcha-done': `<!doctype html><html><head><meta charset="utf-8"><title>Case status: result</title></head>
<body><h1>Case status</h1><p>WP 123/2026 is listed on 2 January 2027.</p></body></html>`,
  // Ways off the site: a link, a form sent elsewhere, and a script that moves
  // the tab (no href or form to see before the click).
  '/external': `<!doctype html><html><head><meta charset="utf-8"><title>Links out</title></head>
<body><p><a href="https://manupatrafast.in/">Other site</a></p>
<p><a href="/results">Same site</a></p>
<form action="https://manupatrafast.in/results" method="get"><input type="search" name="q" aria-label="Search elsewhere"></form>
<button type="button" onclick="location.href = 'https://manupatrafast.in/results'">Go elsewhere</button>
</body></html>`,
  '/thanks': `<!doctype html><html><head><meta charset="utf-8"><title>Thanks</title></head>
<body><p>Thanks for your feedback.</p></body></html>`,
  '/login': `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head>
<body><form action="/session" method="post">
<label>Email <input name="email" type="email"></label>
<label>Password <input name="password" type="password"></label>
</form></body></html>`,
};

const ORDER_PDF_PATH = '/files/order.pdf';
// A court cause list with a text layer: what read_page must return text for.
const CAUSE_LIST_PATH = '/files/cause-list.pdf';
const CAUSE_LIST_PDF = makePdf([
  ['SUPREME COURT OF INDIA', 'DAILY CAUSE LIST FOR 2 JANUARY 2027', 'COURT NO. 1'],
  ['Item 7: Civil Appeal 4567/2026 Rao v State of Example', 'For orders on the application for stay'],
]);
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
const SITE_HOSTS = ['www.scconline.com', 'scconline.com', 'indiankanoon.org', 'manupatrafast.in', 'app.getlexi.io'];
// Lexi's "Connected! You can close this tab" page after sign-in.
const CONNECT_PAGE = 'https://app.getlexi.io/extension/connect?state=test';
const CONNECT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Lexi</title></head>
<body><h1>Connected!</h1><p>You can close this tab.</p></body></html>`;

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
    if (host !== 'indiankanoon.org' && pathname === CAUSE_LIST_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': CAUSE_LIST_PDF.length });
      res.end(CAUSE_LIST_PDF);
      return;
    }
    if (host === 'app.getlexi.io') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CONNECT_HTML);
      return;
    }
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
  const state = {
    ticketCalls: [],
    tickets: new Set(),
    frames: [],
    closes: [],
    socket: null,
    chats: [],
    cancels: [],
    connections: 0,
    connectionId: null,
  };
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
      // A new id per connection, like the server: a reconnect gets a new one.
      state.connections += 1;
      state.connectionId = `conn-${state.connections}`;
      ws.send(JSON.stringify({ type: 'welcome', connection_id: state.connectionId }));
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
  // The optional "tabs" permission granted, as after the user allows it: only
  // then does Chrome show the extension a new tab's or about:blank's url, so
  // only then can such a tab be reused (the "Connected!" page needs nothing).
  manifest.permissions = [...new Set([...(manifest.permissions || []), 'tabs'])];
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

  // The 5-minute idle release, shortened on demand by a test
  // (globalThis.__lexiIdleMs in the service worker).
  const bridgePath = path.join(dir, 'src', 'background', 'bridge-client.js');
  const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
  const idleSwap = 'const cutoff = Date.now() - SESSION_IDLE_MS;';
  if (!bridgeSrc.includes(idleSwap)) throw new Error('buildTestExtensionCopy: bridge-client.js idle sweep changed');
  fs.writeFileSync(bridgePath, bridgeSrc.replace(idleSwap, 'const cutoff = Date.now() - (globalThis.__lexiIdleMs || SESSION_IDLE_MS);'));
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
      // Playwright turns the popup blocker off; the user's Chrome has it on.
      ignoreDefaultArgs: ['--disable-popup-blocking'],
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, ...args],
    });
    const [sw] = context.serviceWorkers();
    return { context, sw: sw || (await context.waitForEvent('serviceworker', { timeout: 15000 })) };
  }
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel,
    ignoreDefaultArgs: ['--disable-extensions', '--disable-popup-blocking'],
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
    // The user is on a real page: a blank first tab would be reused by the
    // first session (see "reusing tabs" below).
    const first = context.pages()[0] || (await context.newPage());
    await first.goto(`${KANOON}/`, { waitUntil: 'load' });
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

  test('read_page on a PDF tab returns the PDF text with page markers; a PDF with no text fails instead of empty success', async () => {
    const opened = await mock.command('open', 'pdfr', { url: `${SCC}${CAUSE_LIST_PATH}`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    const read = await mock.command('tool', 'pdfr', { name: 'read_page', input: { mode: 'text' } });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    expect(read.result.pdf).toEqual({ pages: 2, pagesRead: 2 });
    expect(read.result.truncated).toBe(false);
    expect(read.result.text).toContain('[Page 1]\nSUPREME COURT OF INDIA');
    expect(read.result.text).toContain('[Page 2]\nItem 7: Civil Appeal 4567/2026 Rao v State of Example');

    const found = await mock.command('tool', 'pdfr', { name: 'find_text', input: { query: 'application for stay' } });
    expect(found.ok, JSON.stringify(found)).toBe(true);
    expect(found.result.results[0]).toMatchObject({ page: '2' });

    // order.pdf is one blank page: nothing to read, said so.
    const nav = await mock.command('tool', 'pdfr', { name: 'navigate', input: { url: `${SCC}${ORDER_PDF_PATH}` } });
    expect(nav.ok, JSON.stringify(nav)).toBe(true);
    const blank = await mock.command('tool', 'pdfr', { name: 'read_page', input: { mode: 'text' } });
    expect(blank.ok).toBe(false);
    expect(blank.error).toMatch(/no text layer/);
    expect(await mock.command('close', 'pdfr', {})).toMatchObject({ ok: true });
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

  // Case 091: a click must not reach a site the user did not allow before
  // they are asked.
  test('a click or submit that leaves for a site not allowed asks first; no leaves the tab where it was', async () => {
    const stored = await sw.evaluate((k) => chrome.storage.local.get(k), [STORAGE_KEYS.BRIDGE_SITES, STORAGE_KEYS.BRIDGE_MODE]);
    await setStorage({ [STORAGE_KEYS.BRIDGE_SITES]: ['scconline.com'], [STORAGE_KEYS.BRIDGE_MODE]: 'ask' });
    const tabUrl = () =>
      sw.evaluate(async () => {
        const { lexi_bridge_sessions: all } = await chrome.storage.session.get('lexi_bridge_sessions');
        const tab = await chrome.tabs.get(all.nav1.tabId);
        return tab.pendingUrl || tab.url;
      });
    try {
      const opened = await mock.command('open', 'nav1', { url: `${SCC}/external`, allowed_hosts: ['scconline.com'] });
      expect(opened.ok, JSON.stringify(opened)).toBe(true);

      // A link to another site: asked BEFORE the click; no stays put.
      const link = await refByName('nav1', 'Other site');
      const denied = await answering('#deny', () => mock.command('tool', 'nav1', { name: 'click', input: { ref: link } }));
      expect(denied.question).toContain('Lexi wants to use manupatrafast.in');
      expect(denied.reply).toMatchObject({ ok: false, code: 'declined' });
      await new Promise((r) => setTimeout(r, 800));
      expect(await tabUrl()).toBe(`${SCC}/external`);

      // A form sent to another site (type, then Enter): asked first too.
      const box = await refByName('nav1', 'Search elsewhere');
      const submit = await answering('#deny', () =>
        mock.command('tool', 'nav1', { name: 'type_text', input: { ref: box, text: 'Rao', submit: true } }),
      );
      expect(submit.reply).toMatchObject({ ok: false, code: 'declined' });
      await new Promise((r) => setTimeout(r, 800));
      expect(await tabUrl()).toBe(`${SCC}/external`);

      // A same-site link asks nothing.
      const same = await mock.command('tool', 'nav1', { name: 'click', input: { ref: await refByName('nav1', 'Same site') } });
      expect(same.ok, JSON.stringify(same)).toBe(true);
      await expect.poll(tabUrl).toBe(`${SCC}/results`);
      expect(askPages()).toHaveLength(0);
      expect((await mock.command('tool', 'nav1', { name: 'navigate', input: { url: `${SCC}/external` } })).ok).toBe(true);

      // A script that moves the tab can't be seen before the click: Lexi asks
      // as soon as it lands, and a no takes the tab back.
      const button = await refByName('nav1', 'Go elsewhere');
      const moved = await answering('#deny', () => mock.command('tool', 'nav1', { name: 'click', input: { ref: button } }));
      expect(moved.reply).toMatchObject({ ok: false, code: 'declined' });
      expect(moved.reply.error).toContain('went back');
      await expect.poll(tabUrl, { timeout: 10000 }).toBe(`${SCC}/external`);

      // Allowed for this task, the link is followed.
      const again = await refByName('nav1', 'Other site');
      const allowed = await answering('#allow', () => mock.command('tool', 'nav1', { name: 'click', input: { ref: again } }));
      expect(allowed.reply.ok, JSON.stringify(allowed.reply)).toBe(true);
      await expect.poll(tabUrl, { timeout: 10000 }).toBe(`${MANUPATRA}/`);
    } finally {
      await mock.command('close', 'nav1', {});
      await setStorage(stored);
    }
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
    expect(after).toMatchObject({ ok: false, code: 'tab_closed' });
  });

  // Case 105: the user closing Lexi's tab is the end of it.
  test('a tab the user closed is not opened again for that session; the spare list drops it', async () => {
    const opened = await mock.command('open', 'cl1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    const tabId = await sw.evaluate(() =>
      chrome.storage.session.get('lexi_bridge_sessions').then((d) => d.lexi_bridge_sessions.cl1.tabId),
    );
    await sw.evaluate((id) => chrome.tabs.remove(id), tabId);
    await expect
      .poll(() => mock.state.frames.filter((f) => f.type === 'ended' && f.session === 'cl1').map((f) => f.reason), {
        timeout: 10000,
      })
      .toEqual(['tab_closed']);
    const spares = await sw.evaluate(() =>
      chrome.storage.session.get('lexi_bridge_lexi_tabs').then((d) => Object.keys(d.lexi_bridge_lexi_tabs || {}).map(Number)),
    );
    expect(spares).not.toContain(tabId);

    const tabCount = () => sw.evaluate(() => chrome.tabs.query({}).then((t) => t.length));
    const count = await tabCount();
    // The server retrying the same session gets tab_closed, and no tab opens.
    const reopen = await mock.command('open', 'cl1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(reopen).toMatchObject({ ok: false, code: 'tab_closed' });
    expect(reopen.error).toContain('will not open it again');
    expect(await mock.command('tool', 'cl1', { name: 'read_page', input: {} })).toMatchObject({ ok: false, code: 'tab_closed' });
    await new Promise((r) => setTimeout(r, 1000));
    expect(await tabCount()).toBe(count);
    // Only one `ended` for it.
    expect(mock.state.frames.filter((f) => f.type === 'ended' && f.session === 'cl1')).toHaveLength(1);
  });

  // -- reusing tabs (1.4.1) ---------------------------------------------

  // The tabs Lexi opened that no session holds (spares), and every tab.
  const lexiTabIds = () =>
    sw.evaluate(() => chrome.storage.session.get('lexi_bridge_lexi_tabs').then((d) => Object.keys(d.lexi_bridge_lexi_tabs || {}).map(Number)));
  const allTabs = () =>
    sw.evaluate(async () =>
      Promise.all(
        (await chrome.tabs.query({})).map(async (t) => ({
          id: t.id,
          url: t.url || t.pendingUrl || '',
          active: t.active,
          group: t.groupId === -1 ? null : (await chrome.tabGroups.get(t.groupId)).title,
        })),
      ),
    );
  const tabById = async (id) => (await allTabs()).find((t) => t.id === id);
  // Close every spare Lexi tab, so a test starts with none.
  async function dropSpares() {
    for (const id of await lexiTabIds()) await sw.evaluate((t) => chrome.tabs.remove(t).catch(() => {}), id);
    await expect.poll(lexiTabIds).toEqual([]);
  }
  // A page the user is looking at (the active tab of the focused window).
  async function userPage(url) {
    const page = await context.newPage();
    if (url) await page.goto(url, { waitUntil: 'load' });
    await page.bringToFront();
    return page;
  }
  const pageForTab = async (tabId) => {
    const { url } = await tabById(tabId);
    return context.pages().find((p) => p.url() === url);
  };

  test('which pages count as not in use (one helper, shared with the side panel)', async () => {
    const { isUrlNotInUse, isTabNotInUse } = await import(pathToFileURL(path.join(REPO_ROOT, 'src/agent/tab-reuse.js')).href);
    const ext = 'chrome-extension://abcdefghijklmnop';
    for (const url of [
      'about:blank',
      'chrome://newtab/',
      'chrome://new-tab-page/',
      'edge://newtab/',
      '',
      'https://app.getlexi.io/extension/connect?state=x',
      'https://staging.getlexi.io/extension/connect',
      'https://app.getlexi.io/extension/',
      `${ext}/src/options/options.html`,
    ]) {
      expect(isUrlNotInUse(url, { extensionOrigin: ext }), url).toBe(true);
    }
    for (const url of [
      undefined,
      null,
      'https://app.getlexi.io/',
      'https://app.getlexi.io/chat/123',
      'https://app.getlexi.io/extensionish',
      'https://evil.example/extension/connect',
      'https://services.ecourts.gov.in/',
      'chrome://settings/',
      'chrome://extensions/',
      'about:srcdoc',
      'file:///home/me/a.pdf',
      `${ext}/src/sidepanel/sidepanel.html`,
      `${ext}/src/bridge/ask.html`,
      'chrome-extension://otherextension/src/options/options.html',
      'not a url',
    ]) {
      expect(isUrlNotInUse(url, { extensionOrigin: ext }), String(url)).toBe(false);
    }
    // A blank tab already on its way somewhere is in use.
    expect(isTabNotInUse({ url: 'about:blank', pendingUrl: 'https://www.scconline.com/' })).toBe(false);
    expect(isTabNotInUse({ url: 'chrome://newtab/' })).toBe(true);
    expect(isTabNotInUse(null)).toBe(false);
  });

  test('a new session works in the user\'s tab when it shows Lexi\'s "Connected!" page, and says so', async () => {
    await dropSpares();
    const page = await userPage(CONNECT_PAGE);
    const before = (await allTabs()).length;
    const reply = await mock.command('open', 'r1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result).toMatchObject({ url: `${SCC}/`, title: 'SCC Online', reused: 'blank_tab' });
    expect(page.url()).toBe(`${SCC}/`); // navigated in place
    expect((await allTabs()).length).toBe(before); // no new tab
    const tabs = await sessionTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({ active: true, group: null }); // the user's tab, not moved into the group
    // The acting border shows there as on any session tab.
    await expect(page.locator('#lexi-overlay-host .lexi-acting-border.lexi-on')).toHaveCount(1);
    const read = await mock.command('tool', 'r1', { name: 'read_page', input: { mode: 'interactive' } });
    expect(read.ok, JSON.stringify(read)).toBe(true);

    // It is the user's tab: close never closes it, and it is not a spare.
    expect(await mock.command('close', 'r1', { keep_tab: false })).toMatchObject({ ok: true });
    expect(await tabById(tabs[0].id)).toBeTruthy();
    expect(await lexiTabIds()).toEqual([]);
    await page.close();
  });

  // Needs the optional "tabs" permission (granted in this test copy): without
  // it Chrome hides a blank tab's url and the tab counts as in use.
  test('a blank tab is reused too; a tab showing a real page is not', async () => {
    const blank = await userPage(null);
    expect(blank.url()).toBe('about:blank');
    const reply = await mock.command('open', 'r2', { url: `${SCC}/results`, allowed_hosts: ['scconline.com'] });
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result.reused).toBe('blank_tab');
    await expect.poll(() => blank.url()).toBe(`${SCC}/results`);
    expect(await mock.command('close', 'r2', {})).toMatchObject({ ok: true });

    // The same tab now shows a site: the next session opens its own tab.
    const opened = await mock.command('open', 'r3', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    expect(opened.result.reused).toBeNull();
    expect(blank.url()).toBe(`${SCC}/results`);
    expect(await mock.command('close', 'r3', {})).toMatchObject({ ok: true }); // closes the tab it opened
    await blank.close();
  });

  test('a declined site leaves the tab it would have reused untouched', async () => {
    const page = await userPage(CONNECT_PAGE);
    const before = await allTabs();
    const refused = await answering('#deny', () =>
      mock.command('open', 'r4', { url: `${MANUPATRA}/`, allowed_hosts: ['manupatrafast.in'] }),
    );
    expect(refused.reply).toMatchObject({ ok: false, code: 'declined' });
    expect(page.url()).toBe(CONNECT_PAGE);
    await expect(page.locator('#lexi-overlay-host .lexi-acting-border.lexi-on')).toHaveCount(0);
    expect((await allTabs()).length).toBe(before.length);
    await page.close();
  });

  test('a tab Lexi opened is reused once no session holds it (kept at close, or released when idle); a held one never', async () => {
    await dropSpares();
    const user = await userPage(`${SCC}/feedback`); // in use: never reused
    const first = await mock.command('open', 'r5', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(first.result.reused).toBeNull();
    const [lexiTab] = await lexiTabIds();
    expect(await tabById(lexiTab)).toMatchObject({ group: 'Lexi', active: false });

    // r5 holds it: another session gets a tab of its own.
    const second = await mock.command('open', 'r6', { url: `${SCC}/results`, allowed_hosts: ['scconline.com'] });
    expect(second.result.reused).toBeNull();
    const held = await lexiTabIds();
    expect(held).toHaveLength(2);
    expect((await tabById(lexiTab)).url).toBe(`${SCC}/`);

    // Closed with keep_tab: r5's tab is a spare, and the next session takes it.
    expect(await mock.command('close', 'r5', { keep_tab: true })).toMatchObject({ ok: true });
    const third = await mock.command('open', 'r7', { url: `${SCC}/judgment/2019-4-scc-123`, allowed_hosts: ['scconline.com'] });
    expect(third.ok, JSON.stringify(third)).toBe(true);
    expect(third.result).toMatchObject({ reused: 'lexi_tab', url: `${SCC}/judgment/2019-4-scc-123` });
    expect(await tabById(lexiTab)).toMatchObject({ url: `${SCC}/judgment/2019-4-scc-123`, group: 'Lexi' });
    expect(await lexiTabIds()).toHaveLength(2); // no third tab
    expect(user.url()).toBe(`${SCC}/feedback`);

    // Idle release (5 min in the product; shortened here) frees both tabs; the
    // next session reuses one of them and opens nothing new.
    await sw.evaluate(() => {
      globalThis.__lexiIdleMs = 1;
    });
    await setStorage({ [STORAGE_KEYS.BRIDGE_SITES]: ['scconline.com', 'indiankanoon.org', 'example.org'] });
    const liveSessions = () =>
      sw.evaluate(() => chrome.storage.session.get('lexi_bridge_sessions').then((d) => Object.keys(d.lexi_bridge_sessions || {})));
    await expect.poll(liveSessions).not.toContain('r7');
    await sw.evaluate(() => {
      globalThis.__lexiIdleMs = 0;
    });
    await setStorage({ [STORAGE_KEYS.BRIDGE_SITES]: ['scconline.com', 'indiankanoon.org'] });
    expect(await mock.command('tool', 'r7', { name: 'read_page', input: {} })).toMatchObject({ ok: false, code: 'no_session' });
    expect(await lexiTabIds()).toHaveLength(2); // both tabs kept, now spares
    const tabsBefore = (await allTabs()).length;
    const fourth = await mock.command('open', 'r8', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(fourth.result.reused).toBe('lexi_tab');
    expect((await allTabs()).length).toBe(tabsBefore);
    expect(held).toContain((await sessionTabs()).find((t) => t.url === `${SCC}/` && t.group === 'Lexi').id);
    expect(await mock.command('close', 'r8', {})).toMatchObject({ ok: true });
    await dropSpares();
    await user.close();
  });

  test('a downloaded update does not restart Lexi while a session holds a tab', async () => {
    expect((await mock.command('open', 'u1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] })).ok).toBe(true);
    await sw.evaluate(() => {
      globalThis.__lexiSameWorker = true;
      chrome.runtime.onUpdateAvailable.dispatch({ version: '99.0.0' });
    });
    await expect.poll(() => sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('•');
    await sw.evaluate(() => chrome.alarms.onAlarm.dispatch({ name: 'keepalive' }));
    await new Promise((r) => setTimeout(r, 1500));
    expect(await sw.evaluate(() => globalThis.__lexiSameWorker)).toBe(true);
    // No update waits for the tests after this one.
    await sw.evaluate(async () => {
      await chrome.storage.session.remove('lexi_update_ready');
      await chrome.action.setBadgeText({ text: '' });
    });
    expect(await mock.command('close', 'u1', {})).toMatchObject({ ok: true });
  });

  // -- focus_tab, wait_for_user (1.4.1) ------------------------------------

  test('focus_tab brings the session\'s background tab to the front', async () => {
    const user = await userPage(`${SCC}/feedback`);
    const opened = await mock.command('open', 'w1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(opened.result.reused).toBeNull();
    const [tab] = await lexiTabIds();
    expect(await tabById(tab)).toMatchObject({ active: false });
    const focused = await mock.command('tool', 'w1', { name: 'focus_tab', input: {} });
    expect(focused.ok, JSON.stringify(focused)).toBe(true);
    expect(focused.result.page).toMatchObject({ url: `${SCC}/`, title: 'SCC Online' });
    expect(await tabById(tab)).toMatchObject({ active: true });
    await user.close();
  });

  test('wait_for_user hands the tab over on a CAPTCHA and carries on once the user is through', async () => {
    const nav = await mock.command('tool', 'w1', { name: 'navigate', input: { url: `${SCC}/captcha` } });
    expect(nav.ok, JSON.stringify(nav)).toBe(true);
    const other = await userPage(`${SCC}/feedback`); // the user is elsewhere
    const [tab] = await lexiTabIds();
    const read = await mock.command('tool', 'w1', { name: 'read_page', input: { mode: 'interactive' } });
    expect(read.result.signals.captcha).toMatchObject({ blocking: true });

    const waiting = mock.command('tool', 'w1', {
      name: 'wait_for_user',
      input: { timeout_ms: 60000, reason: 'solve the CAPTCHA, then press Search' },
    });
    await expect.poll(async () => (await tabById(tab)).active).toBe(true); // brought to the front
    const page = await pageForTab(tab);
    const card = page.locator('#lexi-overlay-host .lexi-wait-card');
    await expect(card).toBeVisible();
    await expect(card).toHaveText(/Lexi is waiting for you\s*Solve the CAPTCHA, then press Search\.\s*Lexi will continue on its own when you are done\./);
    await expect(page.locator('#lexi-overlay-host .lexi-acting-pill')).toBeHidden(); // not "Lexi is acting" now

    // Lexi does nothing on the tab meanwhile.
    const busy = await mock.command('tool', 'w1', { name: 'read_page', input: {} });
    expect(busy).toMatchObject({ ok: false, code: 'tool_failed' });

    // Screenshots for the design review (desktop and phone width).
    fs.mkdirSync('/tmp/t2210/shots', { recursive: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: '/tmp/t2210/shots/ext-wait-1440.png' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: '/tmp/t2210/shots/ext-wait-390.png' });
    await page.setViewportSize({ width: 1280, height: 800 });

    // The user types the code and presses Search: the banner never gets in
    // the way (Playwright refuses to click a covered element).
    await page.locator('#captcha_code').click();
    await page.locator('#captcha_code').fill('x7Kq1');
    await page.getByRole('button', { name: 'Search' }).click();
    const reply = await waiting;
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result).toMatchObject({ done: true, how: 'navigated', page: { title: 'Case status: result' } });
    expect(reply.result.signals.captcha).toBeNull();
    await expect(page.locator('#lexi-overlay-host .lexi-wait-card')).toBeHidden();
    const after = await mock.command('tool', 'w1', { name: 'read_page', input: { mode: 'text' } });
    expect(after.result.text).toContain('listed on 2 January 2027');
    await other.close();
  });

  // The waiting card keeps out of the user's way (design review, 1.4.1).
  const LONG_REASON =
    'Type the characters shown in the picture into the box under it, then press Search to load the case status. ' +
    'If the picture is hard to read, refresh it first and try the new one.';
  /** The card, the CAPTCHA image and its input, as viewport rects. */
  const waitGeometry = (page) =>
    page.evaluate(() => {
      const root = document.getElementById('lexi-overlay-host').shadowRoot;
      const card = root.querySelector('.lexi-wait-card');
      const text = root.querySelector('.lexi-wait-text');
      const more = root.querySelector('.lexi-wait-more');
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
      };
      return {
        card: r(card),
        captcha: [r(document.getElementById('captcha_image')), r(document.getElementById('captcha_code'))],
        docked: card.classList.contains('lexi-wait-docked'),
        faded: card.classList.contains('lexi-wait-faded'),
        opacity: Number(getComputedStyle(card).opacity),
        bottomGap: window.innerHeight - card.getBoundingClientRect().bottom,
        textLines: Math.round(text.clientHeight / parseFloat(getComputedStyle(text).lineHeight)),
        clamped: text.scrollHeight > text.clientHeight + 1,
        moreShown: getComputedStyle(more).display !== 'none' && more.textContent.length > 0,
        font: getComputedStyle(card).fontFamily,
      };
    });
  const overlapsAny = (a, list) => list.some((b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);

  test('the waiting card docks at the bottom when the CAPTCHA is at the top', async () => {
    await mock.command('tool', 'w1', { name: 'navigate', input: { url: `${SCC}/captcha-top` } });
    const [tab] = await lexiTabIds();
    const page = await pageForTab(tab);
    await page.setViewportSize({ width: 1440, height: 900 });
    const waiting = mock.command('tool', 'w1', { name: 'wait_for_user', input: { timeout_ms: 60000, reason: 'solve the CAPTCHA, then press Search' } });
    await expect(page.locator('#lexi-overlay-host .lexi-wait-card')).toBeVisible();
    await expect.poll(async () => (await waitGeometry(page)).docked).toBe(true);
    const g = await waitGeometry(page);
    expect(Math.round(g.bottomGap)).toBe(16);
    expect(overlapsAny(g.card, g.captcha)).toBe(false);
    expect(g.font).toMatch(/^-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter/);
    fs.mkdirSync('/tmp/t2210/shots', { recursive: true });
    await page.screenshot({ path: '/tmp/t2210/shots/v2-wait-docked-1440.png' });
    await page.locator('#captcha_code').fill('x7Kq1');
    await page.getByRole('button', { name: 'Search' }).click();
    expect((await waiting).result).toMatchObject({ done: true, how: 'navigated' });
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test('the waiting card fades under the pointer, clamps a long reason to 2 lines and stays off the CAPTCHA at 390', async () => {
    await mock.command('tool', 'w1', { name: 'navigate', input: { url: `${SCC}/captcha` } });
    const [tab] = await lexiTabIds();
    const page = await pageForTab(tab);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.mouse.move(1300, 800);
    const waiting = mock.command('tool', 'w1', { name: 'wait_for_user', input: { timeout_ms: 60000, reason: LONG_REASON } });
    const card = page.locator('#lexi-overlay-host .lexi-wait-card');
    await expect(card).toBeVisible();
    let g = await waitGeometry(page);
    expect(g.docked).toBe(false);
    expect(Math.round(g.card.top)).toBe(12);
    expect(g.card.right - g.card.left).toBeLessThanOrEqual(520);
    expect(g.textLines).toBe(2);
    expect(g.clamped).toBe(true);
    expect(g.moreShown).toBe(true);
    expect(g.opacity).toBe(1);
    await page.screenshot({ path: '/tmp/t2210/shots/v2-wait-1440.png' });

    // Pointer over the card (or within 8px of it): it fades to .12.
    await page.mouse.move((g.card.left + g.card.right) / 2, (g.card.top + g.card.bottom) / 2, { steps: 4 });
    await expect.poll(async () => (await waitGeometry(page)).opacity).toBeCloseTo(0.12, 2);
    await page.screenshot({ path: '/tmp/t2210/shots/v2-wait-hover-1440.png' });
    await page.mouse.move(g.card.right + 6, g.card.bottom + 6);
    await expect.poll(async () => (await waitGeometry(page)).faded).toBe(true);
    await page.mouse.move(g.card.right + 40, g.card.bottom + 120, { steps: 4 });
    await expect.poll(async () => (await waitGeometry(page)).opacity).toBe(1);

    // Phone width: smaller type, the fixed sentence left out, reason still 2 lines,
    // and never on the CAPTCHA.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => (await waitGeometry(page)).moreShown).toBe(false);
    g = await waitGeometry(page);
    expect(g.textLines).toBe(2);
    expect(g.clamped).toBe(true);
    expect(g.card.right - g.card.left).toBeLessThanOrEqual(390 - 24);
    expect(overlapsAny(g.card, g.captcha)).toBe(false);
    await page.screenshot({ path: '/tmp/t2210/shots/v2-wait-390-3line.png' });

    await page.locator('#captcha_code').fill('x7Kq1');
    await page.getByRole('button', { name: 'Search' }).click();
    expect((await waiting).result).toMatchObject({ done: true, how: 'navigated' });
    await expect(card).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test('wait_for_user also ends when the result loads in place under a fresh CAPTCHA, and times out when nobody comes', async () => {
    await mock.command('tool', 'w1', { name: 'navigate', input: { url: `${SCC}/captcha-ajax` } });
    const [tab] = await lexiTabIds();
    const waiting = mock.command('tool', 'w1', { name: 'wait_for_user', input: { timeout_ms: 60000, reason: 'Solve the CAPTCHA' } });
    const page = await pageForTab(tab);
    await expect(page.locator('#lexi-overlay-host .lexi-wait-card')).toBeVisible();
    await page.locator('#captcha_code').fill('x7Kq1');
    await page.getByRole('button', { name: 'Search' }).click();
    const reply = await waiting;
    expect(reply.result).toMatchObject({ done: true, how: 'submitted' });
    expect(reply.result.signals.captcha).toMatchObject({ blocking: true }); // a fresh one shows

    const started = Date.now();
    const timedOut = await mock.command('tool', 'w1', { name: 'wait_for_user', input: { timeout_ms: 2500 } });
    expect(timedOut.ok, JSON.stringify(timedOut)).toBe(true);
    expect(timedOut.result).toMatchObject({ done: false, how: 'timeout', page: { url: `${SCC}/captcha-ajax` } });
    expect(timedOut.result.signals.captcha).toMatchObject({ blocking: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2400);
    await expect(page.locator('#lexi-overlay-host .lexi-wait-card')).toBeHidden();
    // Lexi has the tab again: the acting border is back.
    await expect(page.locator('#lexi-overlay-host .lexi-acting-pill')).toBeVisible();
  });

  // -- a page with a CAPTCHA and a button past it ----------------------------

  for (const name of [
    'New tab link', 'Picture link', 'New tab form', 'Window open', 'Popup window', 'Window then address',
    'Late window', 'Case status tile',
  ]) {
    test(`a CAPTCHA page is left by its own button, in the same tab: ${name}`, async () => {
      const sid = `gate-${name}`;
      expect((await mock.command('open', sid, { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] })).ok).toBe(true);
      const tabsBefore = (await allTabs()).length;
      const reply = await mock.command('tool', sid, { name: 'click', input: { ref: await refByName(sid, name) } });
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      // The reply itself names the page reached, but for one opened late.
      if (name !== 'Late window') expect(reply.result.page.url).toMatch(/\/captcha-done\??$/);
      const there = await mock.command('tool', sid, { name: 'wait_for', input: { text: 'is listed on', timeout_ms: 5000 } });
      expect(there.result).toMatchObject({ matched: true });
      expect((await allTabs()).length).toBe(tabsBefore);
      await mock.command('close', sid, {});
    });
  }

  test('a button that opens another site is asked about, and a no takes the tab back', async () => {
    await mock.command('open', 'gate-out', { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] });
    const ref = await refByName('gate-out', 'Window elsewhere');
    const { reply, question } = await answering('#deny', () =>
      mock.command('tool', 'gate-out', { name: 'click', input: { ref } }));
    expect(question).toContain('manupatrafast.in');
    expect(reply).toMatchObject({ ok: false, code: 'declined' });
    const read = await mock.command('tool', 'gate-out', { name: 'read_page', input: { mode: 'text' } });
    expect(read.result.page.url).toBe(`${SCC}/gate`);
    await mock.command('close', 'gate-out', {});
  });

  test('a dialog box that holds the page up brings the tab to the front; the click goes on once it is answered', async () => {
    await mock.command('open', 'gate-ask', { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] });
    const ref = await refByName('gate-ask', 'Asks first');
    const page = context.pages().find((p) => p.url() === `${SCC}/gate`);
    const tab = (await allTabs()).find((t) => t.url === `${SCC}/gate`);
    expect(tab.active).toBe(false);
    const shown = page.waitForEvent('dialog');
    const clicking = mock.command('tool', 'gate-ask', { name: 'click', input: { ref } });
    const dialog = await shown;
    await expect.poll(async () => (await tabById(tab.id)).active, { timeout: 10000 }).toBe(true);
    await dialog.accept();
    const reply = await clicking;
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result.page.url).toBe(`${SCC}/captcha-done`);
    await mock.command('close', 'gate-ask', {});
  });

  test('what a page does to the window it opened does not touch the page Lexi is on', async () => {
    await mock.command('open', 'gate-print', { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] });
    const ref = await refByName('gate-print', 'Print view');
    const reply = await mock.command('tool', 'gate-print', { name: 'click', input: { ref } });
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    const read = await mock.command('tool', 'gate-print', { name: 'read_page', input: { mode: 'text' } });
    expect(read.result.page.url).toBe(`${SCC}/gate`);
    expect(read.result.text).toContain('Court home');
    expect(read.result.text).toContain('Printed: true');
    expect(read.result.text).not.toContain('Print copy');
    await mock.command('close', 'gate-print', {});
  });

  test('a dialog box that comes up late in an action is noticed too', async () => {
    await mock.command('open', 'gate-late', { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] });
    const ref = await refByName('gate-late', 'Asks first');
    const page = context.pages().find((p) => p.url() === `${SCC}/gate`);
    const tab = (await allTabs()).find((t) => t.url === `${SCC}/gate`);
    // The click itself reaches the page only after the first look for a dialog box.
    await sw.evaluate(() => {
      const send = chrome.tabs.sendMessage;
      chrome.tabs.sendMessage = async (id, msg, ...rest) => {
        if (msg && msg.action === 'click') {
          chrome.tabs.sendMessage = send;
          await new Promise((r) => setTimeout(r, 5000));
        }
        return send.call(chrome.tabs, id, msg, ...rest);
      };
    });
    const shown = page.waitForEvent('dialog');
    const clicking = mock.command('tool', 'gate-late', { name: 'click', input: { ref } });
    const dialog = await shown;
    expect((await tabById(tab.id)).active).toBe(false);
    await expect.poll(async () => (await tabById(tab.id)).active, { timeout: 10000 }).toBe(true);
    await dialog.accept();
    const reply = await clicking;
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result.page.url).toBe(`${SCC}/captcha-done`);
    await mock.command('close', 'gate-late', {});
  });

  test('wait_for_user: a sign-in pop-up that closes itself leaves the session on the page that opened it', async () => {
    await mock.command('open', 'gate-pop', { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] });
    const page = context.pages().find((p) => p.url() === `${SCC}/gate`);
    const tab = (await allTabs()).find((t) => t.url === `${SCC}/gate`);
    const waiting = mock.command('tool', 'gate-pop', { name: 'wait_for_user', input: { timeout_ms: 25000 } });
    await expect.poll(async () => (await tabById(tab.id)).active).toBe(true);
    await page.waitForTimeout(1200); // the waiting card is up

    // Another site's pop-up is the user's; the wait stays where it is.
    const [elsewhere] = await Promise.all([context.waitForEvent('page'), page.getByText('Sign in elsewhere').click()]);
    await elsewhere.waitForLoadState();
    await page.waitForTimeout(1500);
    await expect(elsewhere.locator('#lexi-overlay-host')).toHaveCount(0);
    await elsewhere.close();

    // The site's own: the wait goes there, and back when it closes itself.
    const [signIn] = await Promise.all([context.waitForEvent('page'), page.getByText('Sign in here').click()]);
    await expect(signIn.locator('#lexi-overlay-host')).toHaveCount(1, { timeout: 10000 });
    // Still a window of its own, in front of the user.
    expect(await sw.evaluate(async () => {
      const [popup] = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] });
      return popup && popup.tabs[0].url;
    })).toBe(`${SCC}/gate-signin`);
    await signIn.getByText('Finish').click();
    const reply = await waiting;
    expect(reply, JSON.stringify(reply)).toMatchObject({
      ok: true, result: { done: true, how: 'navigated', page: { url: `${SCC}/captcha-done` } },
    });
    const read = await mock.command('tool', 'gate-pop', { name: 'read_page', input: { mode: 'text' } });
    expect(read.result.text).toContain('is listed on');
    expect((await tabById(tab.id)).url).toBe(`${SCC}/captcha-done`);
    await mock.command('close', 'gate-pop', {});
  });

  test('wait_for_user goes on in the tab the user opened from the CAPTCHA page', async () => {
    await mock.command('open', 'gate-wait', { url: `${SCC}/gate`, allowed_hosts: ['scconline.com'] });
    const page = context.pages().find((p) => p.url() === `${SCC}/gate`);
    const old = (await allTabs()).find((t) => t.url === `${SCC}/gate`);
    const waiting = mock.command('tool', 'gate-wait', { name: 'wait_for_user', input: { timeout_ms: 20000 } });
    await expect.poll(async () => (await tabById(old.id)).active).toBe(true);
    await page.waitForTimeout(1200); // the waiting card is up
    await page.getByText('New tab link').click();
    const reply = await waiting;
    expect(reply.result).toMatchObject({ done: true, how: 'navigated', page: { url: `${SCC}/captcha-done` } });
    const read = await mock.command('tool', 'gate-wait', { name: 'read_page', input: { mode: 'text' } });
    expect(read.result.text).toContain('is listed on');
    // The page left behind is the user's again: still open, no waiting card.
    expect((await tabById(old.id)).url).toBe(`${SCC}/gate`);
    await mock.command('close', 'gate-wait', {});
    await sw.evaluate((id) => chrome.tabs.remove(id), old.id);
  });

  test('wait_for_user says tab_closed when the user closes the tab', async () => {
    const [tab] = await lexiTabIds();
    const waiting = mock.command('tool', 'w1', { name: 'wait_for_user', input: { timeout_ms: 30000 } });
    await expect.poll(async () => (await tabById(tab)).active).toBe(true);
    await sw.evaluate((id) => chrome.tabs.remove(id), tab);
    expect(await waiting).toMatchObject({ ok: false, code: 'tab_closed' });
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
    await expect(panel.locator('#prompt-input')).toHaveAttribute('placeholder', /give Lexi a task/);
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

  test('a message names this browser\'s bridge connection, and a reconnect\'s new one after it', async () => {
    // Two Chromes signed in to one account: the server routes the turn's
    // browser commands to the connection the message names.
    const { page, panel } = await openPanel();
    await expect.poll(() => mock.state.socket && mock.state.connectionId).toBeTruthy();
    const first = mock.state.connectionId;
    let before = mock.state.chats.length;
    await panel.locator('#prompt-input').fill('What does this page say?');
    await panel.locator('#send-btn').click();
    await expect.poll(() => mock.state.chats.length).toBe(before + 1);
    expect(mock.state.chats[before].body.metadata.bridge_connection_id).toBe(first);
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });

    // The server drops the socket; the bridge reconnects with a new id.
    mock.state.socket.close(1012, 'restart');
    await expect.poll(() => mock.state.connectionId, { timeout: 30000 }).not.toBe(first);
    const second = mock.state.connectionId;
    before = mock.state.chats.length;
    await panel.locator('#prompt-input').fill('And the next one?');
    await panel.locator('#send-btn').click();
    await expect.poll(() => mock.state.chats.length, { timeout: 20000 }).toBe(before + 1);
    expect(mock.state.chats[before].body.metadata.bridge_connection_id).toBe(second);
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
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

  const sessionsNow = () => sw.evaluate(() => chrome.storage.session.get('lexi_bridge_sessions').then((d) => d.lexi_bridge_sessions || {}));
  const endedFor = (session) => mock.state.frames.filter((f) => f.type === 'ended' && f.session === session).map((f) => f.reason);

  // Case 104: Stop in the panel also stops Lexi in the browser.
  test('Stop also ends Lexi in the browser: scope, acting border and a wait end at once; the tab stays; the server hears', async () => {
    const { page, panel } = await openPanel();
    await panel.locator('#prompt-input').fill('SLOW_TASK fill in the case form.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#chat-stop-btn')).toBeVisible({ timeout: 20000 });
    const opened = await mock.command('open', 'stop1', { url: `${SCC}/captcha`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    const tabId = (await sessionsNow()).stop1.tabId;
    const lexiPage = await pageForTab(tabId);
    await expect(lexiPage.locator('#lexi-overlay-host .lexi-acting-border.lexi-on')).toHaveCount(1);
    const waiting = mock.command('tool', 'stop1', { name: 'wait_for_user', input: { timeout_ms: 60000 } });
    await expect(lexiPage.locator('#lexi-overlay-host .lexi-wait-card')).toBeVisible();

    await panel.locator('#chat-stop-btn').click();
    expect(await waiting).toMatchObject({ ok: false, code: 'user_stopped' });
    await expect.poll(() => endedFor('stop1')).toEqual(['user_stopped']);
    await expect(lexiPage.locator('#lexi-overlay-host .lexi-wait-card')).toBeHidden();
    await expect(lexiPage.locator('#lexi-overlay-host .lexi-acting-border.lexi-on')).toHaveCount(0);
    // ... and it stays off: the wait's end does not bring the border back.
    await new Promise((r) => setTimeout(r, 1500));
    await expect(lexiPage.locator('#lexi-overlay-host .lexi-acting-border.lexi-on')).toHaveCount(0);
    expect((await sessionsNow()).stop1).toBeUndefined();
    const scopes = await sw.evaluate(() => chrome.storage.session.get('lexi_run_scopes').then((d) => d.lexi_run_scopes || {}));
    expect(scopes[tabId]).toBeUndefined();
    expect(await sw.evaluate((id) => chrome.tabs.get(id).then(() => true, () => false), tabId)).toBe(true);
    // Nothing more runs there for that turn.
    expect(await mock.command('tool', 'stop1', { name: 'read_page', input: {} })).toMatchObject({ ok: false, code: 'user_stopped' });
    expect(await mock.command('open', 'stop1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] })).toMatchObject({
      ok: false,
      code: 'user_stopped',
    });

    // The next message lets Lexi use the browser again.
    await panel.locator('#prompt-input').fill('What does this page say?');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
    const again = await mock.command('open', 'stop1', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    await mock.command('close', 'stop1', {});
    await panel.close();
    await page.close();
  });

  test('during an answer, a tab the user closed is not reopened on that site by another session either', async () => {
    const { page, panel } = await openPanel();
    await panel.locator('#prompt-input').fill('SLOW_TASK open the judgment.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#chat-stop-btn')).toBeVisible({ timeout: 20000 });
    const opened = await mock.command('open', 'cl2', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    await sw.evaluate((id) => chrome.tabs.remove(id), (await sessionsNow()).cl2.tabId);
    await expect.poll(() => endedFor('cl2')).toEqual(['tab_closed']);
    const retry = await mock.command('open', 'cl3', { url: `${SCC}/results`, allowed_hosts: ['scconline.com'] });
    expect(retry).toMatchObject({ ok: false, code: 'tab_closed' });
    expect((await sessionsNow()).cl3).toBeUndefined();
    await panel.locator('#chat-stop-btn').click();
    await expect(panel.locator('#messages')).toContainText('Stopped.');
    // A session the user already ended is not told again.
    await new Promise((r) => setTimeout(r, 500));
    expect(endedFor('cl2')).toEqual(['tab_closed']);

    // The user's next message: the site and the session can be used again.
    await panel.locator('#prompt-input').fill('Open it again please.');
    await panel.locator('#send-btn').click();
    await expect(panel.locator('#messages')).toContainText(CHAT_ANSWER, { timeout: 20000 });
    const back = await mock.command('open', 'cl2', { url: `${SCC}/`, allowed_hosts: ['scconline.com'] });
    expect(back.ok, JSON.stringify(back)).toBe(true);
    await mock.command('close', 'cl2', {});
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

  test('Escape closes +more and gives focus back; an open settings page follows the switch the panel turns on', async () => {
    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: false });
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/src/options/options.html`);
    const settingsSwitch = options.locator('#bridge-enabled');
    await expect(settingsSwitch).not.toBeChecked();
    const { page, panel } = await openPanel();

    const more = panel.locator('#quick-actions-more');
    const menu = panel.locator('#secondary-actions-menu');
    await more.click();
    await expect(menu).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await panel.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(more).toBeFocused();

    // Turned on from the panel's +more, the settings page already open shows ON.
    await more.click();
    await panel.locator('#secondary-actions-menu .lexi-menu-sep button').click();
    await expect.poll(() => !!mock.state.socket, { timeout: 15000 }).toBe(true);
    await expect(settingsSwitch).toBeChecked();
    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: false });
    await expect(settingsSwitch).not.toBeChecked();
    await options.close();
    await panel.close();
    await page.close();
  });

  // Restarts the extension, so it comes after the tests that share its state.
  test('Restart Lexi for an update gives the tabs back, and keeps what the user ended and typed', async () => {
    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: true });
    await expect.poll(() => !!mock.state.socket, { timeout: 15000 }).toBe(true);
    // Chrome disables an unpacked extension that reloads with developer mode off.
    const settings = await context.newPage();
    await settings.goto('chrome://extensions');
    await settings.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
    await settings.close();

    const { page, panel } = await openPanel();
    await panel.locator('#prompt-input').fill('A question not sent yet');
    const sites = { allowed_hosts: ['scconline.com'] };
    expect((await mock.command('open', 'rs1', { url: `${SCC}/results`, ...sites })).ok).toBe(true);
    expect((await mock.command('open', 'rs2', { url: `${SCC}/feedback`, ...sites })).ok).toBe(true);
    const tabOf = (id) =>
      sw.evaluate((s) => chrome.storage.session.get('lexi_bridge_sessions').then((d) => d.lexi_bridge_sessions[s].tabId), id);
    const held = await pageForTab(await tabOf('rs1'));
    await expect(held.locator('#lexi-overlay-host .lexi-acting-pill')).toBeVisible();
    await sw.evaluate((id) => chrome.tabs.remove(id), await tabOf('rs2')); // the user closes it
    await expect.poll(() => mock.state.frames.some((f) => f.type === 'ended' && f.session === 'rs2')).toBe(true);

    await sw.evaluate(() => chrome.runtime.onUpdateAvailable.dispatch({ version: '99.0.0' }));
    const before = mock.state.connections;
    const restarted = context.waitForEvent('serviceworker', { timeout: 15000 });
    await panel.locator('#update-restart-btn').click().catch(() => {});
    sw = await restarted;
    await expect.poll(() => mock.state.connections > before && !!mock.state.socket, { timeout: 15000 }).toBe(true);

    await expect(held.locator('#lexi-overlay-host .lexi-acting-pill')).toBeHidden();
    expect(await mock.command('open', 'rs2', { url: `${SCC}/feedback`, ...sites })).toMatchObject({ ok: false, code: 'tab_closed' });
    await page.bringToFront();
    const again = await openPanel();
    await expect(again.panel.locator('#prompt-input')).toHaveValue('A question not sent yet');
    for (const p of [again.panel, again.page, page, held]) await p.close();
    // Off again, as the test before left it.
    await setStorage({ [STORAGE_KEYS.BRIDGE_ENABLED]: false });
    await expect.poll(() => mock.state.socket).toBeNull();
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
