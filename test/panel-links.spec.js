// test/panel-links.spec.js
//
// Links in the side panel's chat answers (tester report: "links aren't
// clickable", Bombay HC cause list answer). Hermetic: a mock Lexi backend
// streams the answer over SSE, every site host resolves to a loopback server
// (--host-resolver-rules) and everything else resolves to nothing, so no
// request leaves the machine. Assertions are on chrome.tabs state read from
// the service worker.
//
// What a click on an http(s) link in an answer does (the panel handles it):
//   plain click / Enter: the panel's current tab when it is "not in use"
//     (src/agent/tab-reuse.js), else a new active tab right next to it;
//   Ctrl/Cmd-click or middle-click: a new background tab next to it;
//   any other scheme: nothing.
//
// Run: LEXI_PANEL_LINKS=1 xvfb-run -a npx playwright test --reporter=line

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const selfsigned = require('selfsigned');
const { test, expect, chromium } = require('@playwright/test');

const REPO_ROOT = path.resolve(__dirname, '..');

const STORAGE_KEYS = {
  AUTH_MODE: 'lexi_auth_mode',
  EXTENSION_TOKEN: 'lexi_extension_token',
  ACCOUNT_INFO: 'lexi_account_info',
};
const FAKE_TOKEN = 'lexiext_test_00000000000000000000000000000000';
const MOCK_ACCOUNT = { email: 'tester@lexi.sg', first_name: 'Tester', tier: 'paid' };

// Hosts that resolve to the loopback site servers: https ones to the TLS
// server, PLAIN_HOST to the plain http one.
const SITE_HOST = 'links.test';
const SITE = `https://${SITE_HOST}`;
const PLAIN_HOST = 'plain.test';
const PLAIN = `http://${PLAIN_HOST}`;
const HTTPS_HOSTS = [SITE_HOST, 'bombayhighcourt.gov.in', 'app.getlexi.io'];
// The tester's real link.
const BHC_URL = 'https://bombayhighcourt.gov.in/bhc/causelist/download?x=1&signature=abc';
const BHC_LABEL = 'Daily Main \u2014 HON\u2019BLE THE CHIEF JUSTICE';
const APOS_LABEL = "Supplementary \u2014 HON'BLE JUSTICE A. B. SHARMA";
const APOS_URL = `${SITE}/causelist?bench=2&date=25-12-2026&signature=a%2Fb`;
const PLAIN_URL = `${PLAIN}/plain?a=1&b=2`;
const BARE_URL = `${SITE}/bare?q=1&r=2`;
const ANGLE_URL = `${SITE}/angle?x=1`;
const SOURCE_URL = `${SITE}/source/act-2013`;
// The model wrote the page address as inline code (Delhi HC answer).
const CODE_URL = `${SITE}/web/cause-lists/cause-list?d=25`;
const CODE_LABEL = 'links.test/web/cause-lists/cause-list';
const LONG_URL = `${SITE}/web/cause-lists/daily-supplementary/court-no-12`;
const LONG_LABEL = 'links.test/web/cause-lists/…';
const CONNECT_PAGE = 'https://app.getlexi.io/extension/connect?state=test';

const LINK_ANSWER = [
  `Cause lists for today [WS1]:`,
  '',
  `- [${BHC_LABEL}](${BHC_URL})`,
  `- [${APOS_LABEL}](${APOS_URL})`,
  `- [Plain http list](${PLAIN_URL})`,
  `- Bare: ${BARE_URL}`,
  `- [Angle form](<${ANGLE_URL}>)`,
  `- [x](javascript:alert(1))`,
  `- Opened the page (\`${CODE_URL}\`) in this tab.`,
  `- Spaced ( ${LONG_URL} ) here.`,
  '- Command `npm test` and `javascript:alert(2)` stay code.',
  '',
  'Done.',
].join('\n');

// A typical "Flag risky terms" answer, in the shapes models write it.
const RISK_ANSWER = [
  '#### Risky terms in this lease',
  '',
  '1. **Auto-renewal** (HIGH): renews for 12 months unless cancelled 90 days ahead.',
  '2. **Indemnity (MEDIUM)**: the tenant covers all claims, even the landlord\'s own.',
  '',
  '- **HIGH** **Unlimited liability** No cap on damages.',
  '- **LOW:** Notice by email only.',
  '',
  '**HIGH: Arbitration seat** abroad, in Singapore.',
  '',
  '### \u{1F534} HIGH: Arbitration',
  '',
  '##### Smaller heading',
  '',
  '###### Smallest heading',
  '',
  'HIGH COURT OF JUDICATURE AT BOMBAY stays a plain line.',
].join('\n');

const LINK_SOURCES = [{ marker: 'WS1', type: 'ws', title: 'Cause list source', url: SOURCE_URL }];

// ---------------------------------------------------------------------------
// Mock Lexi backend: session + /llm/chat (v2 block-SSE, same frame shape as
// account-mode.spec.js) + empty history.
// ---------------------------------------------------------------------------
function startMockBackend() {
  const calls = [];
  function writeSse(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
  function handleChat(req, res, body) {
    calls.push({ url: req.url, body });
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      /* empty */
    }
    const userMessage = parsed.user_message || '';
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    writeSse(res, 'stream_start', { conversation_id: 4242, public_uuid: `links-${calls.length}` });
    writeSse(res, 'block_start', { seq: 1, block_index: 0, block: { type: 'text', purpose: 'answer' } });
    writeSse(res, 'block_start', {
      seq: 1.1,
      block_index: 1,
      block: { type: 'tool_use', id: 'ws-1', name: 'web_search', status: 'running' },
    });
    writeSse(res, 'block_stop', {
      seq: 1.2,
      block_index: 1,
      final: { status: 'ok', result: { content: '...', sources: [] }, citations_lookup: LINK_SOURCES },
    });
    const done = (seq) => {
      writeSse(res, 'block_stop', { seq, block_index: 0, final: { status: 'done' } });
      writeSse(res, 'stream_complete', { seq: seq + 1 });
      res.end();
    };
    if (/SLOW_LINKS/.test(userMessage)) {
      // The link first, then a steady trickle of deltas for about 4 s: each
      // one re-renders the answer, as a long answer streams. (Spaces, so the
      // link stays where it is while the test aims at it.)
      writeSse(res, 'block_delta', {
        seq: 2,
        block_index: 0,
        delta: { kind: 'text', text: `- [Streaming link](${SITE}/streaming?z=1)\n\nMore text` },
      });
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        if (res.destroyed) return clearInterval(timer);
        if (n > 130) {
          clearInterval(timer);
          done(1000);
          return;
        }
        writeSse(res, 'block_delta', { seq: 2 + n, block_index: 0, delta: { kind: 'text', text: n === 130 ? ' Finished.' : ' ' } });
      }, 30);
      return;
    }
    if (/RISK_ANSWER/.test(userMessage)) {
      writeSse(res, 'block_delta', { seq: 2, block_index: 0, delta: { kind: 'text', text: RISK_ANSWER } });
      done(3);
      return;
    }
    writeSse(res, 'block_delta', { seq: 2, block_index: 0, delta: { kind: 'text', text: LINK_ANSWER } });
    done(3);
  }
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/extension/auth/session')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ account: MOCK_ACCOUNT, usage: { used: 1, limit: 100, period: 'month' }, models: [] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/llm/chat') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => handleChat(req, res, body));
      return;
    }
    if (req.method === 'GET' && /^\/llm\/chat\/[^/]+\/status/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"idle"}');
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/extension/chats')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return { server, calls };
}

// The sites the links point at: any path answers a small page, over TLS
// (self-signed, --ignore-certificate-errors) or plain http.
async function startSiteServers() {
  const page = (req, res) => {
    const u = String(req.url).replace(/[<>&"]/g, '');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Site ${u}</title><p>Page at ${u}</p>`);
  };
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'lexi-panel-links-test' }], { days: 1 });
  return { tls: https.createServer({ key: pems.private, cert: pems.cert }, page), plain: http.createServer(page) };
}

// Test-only copy: identical product code, the baked api_base and runtime
// config URL pointed at the mock (as in account-mode.spec.js), host access
// granted up front. `tabsPermission` also grants the optional "tabs"
// permission, without which Chrome hides the url of about:blank and new tab
// pages from the extension.
function buildExtensionCopy(mockOrigin, { tabsPermission = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-panel-links-ext-'));
  for (const entry of ['manifest.json', 'icons', 'src']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(dir, entry), { recursive: true });
  }
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = [...(manifest.host_permissions || []), '<all_urls>', `${mockOrigin}/*`];
  if (tabsPermission) {
    manifest.permissions = [...(manifest.permissions || []), 'tabs'];
    manifest.optional_permissions = (manifest.optional_permissions || []).filter((p) => p !== 'tabs');
  }
  const csp = manifest.content_security_policy || {};
  if (csp.extension_pages && !csp.extension_pages.includes(mockOrigin)) {
    csp.extension_pages = `${csp.extension_pages} ${mockOrigin}`;
  }
  manifest.content_security_policy = csp;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const configPath = path.join(dir, 'src', 'config.js');
  let src = fs.readFileSync(configPath, 'utf8');
  const before = src;
  src = src.replace(/api_base:\s*'https:\/\/api\.getlexi\.io'/, `api_base: '${mockOrigin}'`);
  src = src.replace(/export const RUNTIME_CONFIG_URL = '[^']*';/, `export const RUNTIME_CONFIG_URL = '${mockOrigin}/__no_runtime_config__';`);
  if (src === before) throw new Error('buildExtensionCopy: config.js shape changed');
  fs.writeFileSync(configPath, src, 'utf8');
  return dir;
}

/**
 * Launches the extension with a site tab (the panel's current tab) and the
 * panel opened as a tab pinned to it (?testTabId), then sends one question
 * whose answer is LINK_ANSWER. Returns helpers for the tests.
 */
async function launchSuite({ tabsPermission = false } = {}) {
  const env = {};
  const servers = await startSiteServers();
  env.servers = [servers.tls, servers.plain];
  await new Promise((r) => servers.tls.listen(0, '127.0.0.1', r));
  await new Promise((r) => servers.plain.listen(0, '127.0.0.1', r));
  const tlsPort = servers.tls.address().port;
  const plainPort = servers.plain.address().port;

  const mock = startMockBackend();
  env.servers.push(mock.server);
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const mockOrigin = `http://127.0.0.1:${mock.server.address().port}`;

  env.extDir = buildExtensionCopy(mockOrigin, { tabsPermission });
  env.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-panel-links-'));
  const rules = [
    ...HTTPS_HOSTS.map((h) => `MAP ${h} 127.0.0.1:${tlsPort}`),
    `MAP ${PLAIN_HOST} 127.0.0.1:${plainPort}`,
    'MAP * ~NOTFOUND',
    'EXCLUDE 127.0.0.1',
  ].join(', ');
  env.context = await chromium.launchPersistentContext(env.userDataDir, {
    headless: false,
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${env.extDir}`,
      `--load-extension=${env.extDir}`,
      '--no-first-run',
      `--host-resolver-rules=${rules}`,
      '--ignore-certificate-errors',
    ],
  });
  let [sw] = env.context.serviceWorkers();
  if (!sw) sw = await env.context.waitForEvent('serviceworker', { timeout: 15_000 });
  env.sw = sw;
  env.extensionId = new URL(sw.url()).host;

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

  const page = env.context.pages()[0] || (await env.context.newPage());
  await page.goto(`${SITE}/current`, { waitUntil: 'load' });
  env.currentTabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  expect(env.currentTabId).toBeTruthy();
  for (const p of env.context.pages()) if (p !== page) await p.close();

  const panel = await env.context.newPage();
  env.panel = panel;
  await panel.goto(`chrome-extension://${env.extensionId}/src/sidepanel/sidepanel.html?testTabId=${env.currentTabId}`);
  env.panelTabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  expect(env.panelTabId).not.toBe(env.currentTabId);

  /** All tabs, in order, as { id, index, url, active, windowId }. */
  env.tabs = () =>
    sw.evaluate(async () =>
      (await chrome.tabs.query({})).map((t) => ({
        id: t.id,
        index: t.index,
        url: t.pendingUrl || t.url,
        active: t.active,
        windowId: t.windowId,
      })),
    );
  /** Closes every tab but the panel and the current tab, then points the
   *  current tab at `url`. */
  env.resetTabs = async (url) => {
    await sw.evaluate(
      async ({ keep, current, url }) => {
        const all = await chrome.tabs.query({});
        const extra = all.filter((t) => !keep.includes(t.id)).map((t) => t.id);
        if (extra.length) await chrome.tabs.remove(extra);
        await chrome.tabs.update(current, { url });
        // Wait for it to commit, so the panel's check sees the new page.
        for (let i = 0; i < 100; i++) {
          const t = await chrome.tabs.get(current);
          if (t.status === 'complete' && !t.pendingUrl) break;
          await new Promise((r) => setTimeout(r, 50));
        }
      },
      { keep: [env.panelTabId, env.currentTabId], current: env.currentTabId, url },
    );
    await panel.bringToFront();
  };
  env.waitForTabCount = async (count) => {
    await expect.poll(async () => (await env.tabs()).length, { timeout: 10_000 }).toBe(count);
    return env.tabs();
  };
  /** A moment for anything else to happen (a second tab, a navigation). */
  env.settle = () => panel.waitForTimeout(700);
  env.answer = () => panel.locator('.lexi-msg-assistant').last();
  env.answerLink = (name) => env.answer().getByRole('link', { name, exact: true });

  env.close = async () => {
    if (env.context) await env.context.close();
    for (const s of env.servers) await new Promise((r) => s.close(r));
    for (const dir of [env.userDataDir, env.extDir]) {
      try {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  };

  // One answer full of links, used by the tests.
  await panel.locator('#prompt-input').fill('List the Bombay HC cause lists LINKS');
  await panel.locator('#send-btn').click();
  await expect(env.answerLink(BHC_LABEL)).toBeVisible({ timeout: 20_000 });
  await expect(env.answer().locator('.lexi-sources')).toBeVisible({ timeout: 10_000 });
  return env;
}

/** Clicks `locator` and expects the current tab to go to `url`, no new tab. */
async function expectOpensInCurrentTab(env, click, url) {
  const before = await env.tabs();
  await click();
  await expect.poll(async () => (await env.tabs()).find((t) => t.id === env.currentTabId)?.url, { timeout: 10_000 }).toBe(url);
  await env.settle();
  expect((await env.tabs()).length).toBe(before.length);
}

/** Clicks and expects one new tab right after the current one; returns it. */
async function expectOpensNewTab(env, click, url, { active }) {
  const before = await env.tabs();
  const current = before.find((t) => t.id === env.currentTabId);
  await click();
  const after = await env.waitForTabCount(before.length + 1);
  const opened = after.find((t) => !before.some((b) => b.id === t.id));
  expect(opened.url).toBe(url);
  expect(opened.active).toBe(active);
  expect(opened.index).toBe(current.index + 1);
  expect(opened.windowId).toBe(current.windowId);
  // The current tab was left alone.
  expect(after.find((t) => t.id === env.currentTabId).url).toBe(current.url);
  await env.settle();
  expect((await env.tabs()).length).toBe(before.length + 1);
  return opened;
}

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('side panel answer links (store permissions: host access, no "tabs")', () => {
  /** @type {Awaited<ReturnType<typeof launchSuite>>} */
  let env;
  test.beforeAll(async () => {
    env = await launchSuite();
  });
  test.afterAll(async () => {
    if (env) await env.close();
  });

  test('links keep their href and rel; the javascript: one is plain text', async () => {
    await expect(env.answerLink(BHC_LABEL)).toHaveAttribute('href', BHC_URL);
    await expect(env.answerLink(BHC_LABEL)).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(env.answerLink(APOS_LABEL)).toHaveAttribute('href', APOS_URL);
    await expect(env.answerLink('Plain http list')).toHaveAttribute('href', PLAIN_URL);
    await expect(env.answerLink('links.test/bare')).toHaveAttribute('href', BARE_URL);
    await expect(env.answerLink('links.test/bare')).toHaveAttribute('title', BARE_URL);
    await expect(env.answerLink('Angle form')).toHaveAttribute('href', ANGLE_URL);
    await expect(env.answer().locator('a[href^="javascript"]')).toHaveCount(0);
    const jsItem = env.answer().locator('li', { hasText: /^x\)?$/ });
    await expect(jsItem).toHaveCount(1);
    await expect(jsItem.locator('a')).toHaveCount(0);
  });

  test('current tab on the options page, url hidden (no "tabs" permission): counts as in use, new tab', async () => {
    await env.resetTabs(`chrome-extension://${env.extensionId}/src/options/options.html`);
    expect((await env.tabs()).find((t) => t.id === env.currentTabId).url).toBeUndefined();
    await expectOpensNewTab(env, () => env.answerLink(BHC_LABEL).click(), BHC_URL, { active: true });
  });

  test('current tab on a Lexi connect page: the link opens in it, no new tab', async () => {
    await env.resetTabs(CONNECT_PAGE);
    await expectOpensInCurrentTab(env, () => env.answerLink(APOS_LABEL).click(), APOS_URL);
  });

  test('current tab on about:blank with its url hidden (no "tabs" permission): counts as in use, new tab', async () => {
    await env.resetTabs('about:blank');
    // What the panel sees: no url.
    expect((await env.tabs()).find((t) => t.id === env.currentTabId).url).toBeUndefined();
    await expectOpensNewTab(env, () => env.answerLink('Plain http list').click(), PLAIN_URL, { active: true });
  });

  test('current tab on a real site: a new active tab right next to it', async () => {
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answerLink(BHC_LABEL).click(), BHC_URL, { active: true });
  });

  test('plain http link from a real site: a new active tab', async () => {
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answerLink('Plain http list').click(), PLAIN_URL, { active: true });
  });

  test('ctrl-click: a background tab next to the current one, even when the current one is not in use', async () => {
    await env.resetTabs(CONNECT_PAGE);
    await expectOpensNewTab(env, () => env.answerLink(APOS_LABEL).click({ modifiers: [MOD] }), APOS_URL, { active: false });
  });

  test('middle-click: a background tab next to the current one', async () => {
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answerLink(BHC_LABEL).click({ button: 'middle' }), BHC_URL, { active: false });
  });

  test('a bare URL and an <url> link open', async () => {
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answerLink('links.test/bare').click(), BARE_URL, { active: true });
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answerLink('Angle form').click(), ANGLE_URL, { active: true });
  });

  test('a page address written as inline code is a short link; other code stays code', async () => {
    const item = env.answer().locator('li', { hasText: 'Opened the page' });
    await expect(item).toHaveText('Opened the page (links.test/web/cause-lists/cause-list) in this tab.');
    const link = item.getByRole('link', { name: CODE_LABEL, exact: true });
    await expect(link).toHaveAttribute('href', CODE_URL);
    await expect(link).toHaveAttribute('title', CODE_URL);
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(item.locator('code')).toHaveCount(0);
    // A long bare address: cut at a path segment; spaces inside the brackets go.
    const spaced = env.answer().locator('li', { hasText: 'Spaced' });
    await expect(spaced).toHaveText(`Spaced (${LONG_LABEL}) here.`);
    await expect(spaced.getByRole('link', { name: LONG_LABEL, exact: true })).toHaveAttribute('href', LONG_URL);
    // Not an address: still code. javascript: in backticks: code, never a link.
    const codeItem = env.answer().locator('li', { hasText: 'stay code' });
    await expect(codeItem.locator('code')).toHaveText(['npm test', 'javascript:alert(2)']);
    await expect(codeItem.locator('a')).toHaveCount(0);
    // For the design review.
    fs.mkdirSync('/tmp/t2210/shots', { recursive: true });
    await env.panel.setViewportSize({ width: 420, height: 760 });
    await item.scrollIntoViewIfNeeded();
    await link.hover();
    await env.panel.screenshot({ path: '/tmp/t2210/shots/v2-panel-links.png' });
    await env.panel.mouse.move(0, 0);
  });

  test('the inline-code address opens on click', async () => {
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answerLink(CODE_LABEL).click(), CODE_URL, { active: true });
    await env.resetTabs(CONNECT_PAGE);
    await expectOpensInCurrentTab(env, () => env.answerLink(CODE_LABEL).click(), CODE_URL);
  });

  test('a source marker and a Sources list link open', async () => {
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answer().locator('a.lexi-cite').first().click(), SOURCE_URL, { active: true });
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(env, () => env.answer().locator('.lexi-sources a[href]').first().click(), SOURCE_URL, { active: true });
  });

  test('Enter on a focused link works like a click', async () => {
    await env.resetTabs(CONNECT_PAGE);
    await expectOpensInCurrentTab(
      env,
      async () => {
        await env.answerLink('Plain http list').focus();
        await env.panel.keyboard.press('Enter');
      },
      PLAIN_URL,
    );
    await env.resetTabs(`${SITE}/current`);
    await expectOpensNewTab(
      env,
      async () => {
        await env.answerLink('Plain http list').focus();
        await env.panel.keyboard.press('Enter');
      },
      PLAIN_URL,
      { active: true },
    );
  });

  test('the javascript: text does nothing', async () => {
    await env.resetTabs(`${SITE}/current`);
    const before = await env.tabs();
    const dialogs = [];
    env.panel.on('dialog', (d) => {
      dialogs.push(d.message());
      d.dismiss().catch(() => {});
    });
    await env.answer().locator('li', { hasText: /^x\)?$/ }).click();
    await env.answer().locator('li', { hasText: /^x\)?$/ }).click({ button: 'middle' });
    await env.settle();
    expect(dialogs).toEqual([]);
    const after = await env.tabs();
    expect(after.length).toBe(before.length);
    expect(after.find((t) => t.id === env.currentTabId).url).toBe(`${SITE}/current`);
  });

  test('a link clicked while the answer is still streaming opens', async () => {
    await env.resetTabs(`${SITE}/current`);
    await env.panel.locator('#prompt-input').fill('SLOW_LINKS please');
    await env.panel.locator('#send-btn').click();
    const link = env.answerLink('Streaming link');
    await expect(link).toBeVisible({ timeout: 15_000 });
    // Wait for the log's smooth scroll to settle, so the press and the
    // release land on the same spot.
    let last = null;
    await expect
      .poll(async () => {
        const y = await env.panel.evaluate(() => {
          const a = [...document.querySelectorAll('.lexi-msg-assistant a')].pop();
          return a ? Math.round(a.getBoundingClientRect().y) : null;
        });
        const stable = y !== null && y === last;
        last = y;
        return stable;
      }, { timeout: 5000, intervals: [150] })
      .toBe(true);
    await expectOpensNewTab(
      env,
      async () => {
        // A human click: press, hold ~150 ms (several re-renders), release.
        let box = null;
        // The streaming answer replaces its nodes every frame until pressed.
        for (let i = 0; i < 50 && !box; i++) box = await link.boundingBox({ timeout: 1000 }).catch(() => null);
        await env.panel.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await env.panel.mouse.down();
        await env.panel.waitForTimeout(150);
        await env.panel.mouse.up();
      },
      `${SITE}/streaming?z=1`,
      { active: true },
    );
    // The answer was still streaming and goes on to finish.
    await env.panel.bringToFront();
    await expect(env.answer()).toContainText('Finished.', { timeout: 15_000 });
  });

  // Last: it adds an answer, and the tests above aim at the links one.
  test('a risk answer shows its severity tags, clean bold titles and h4 to h6 headings', async () => {
    const panel = env.panel;
    await panel.locator('#prompt-input').fill('Flag risky terms RISK_ANSWER');
    await panel.locator('#send-btn').click();
    const answer = env.answer();
    await expect(answer.locator('h6')).toHaveText('Smallest heading', { timeout: 20_000 });
    await expect(answer.locator('h4')).toHaveText('Risky terms in this lease');
    await expect(answer.locator('h5')).toHaveText('Smaller heading');
    // No literal markdown left anywhere.
    expect(await answer.innerText()).not.toMatch(/\*\*|#{2,}/);

    const items = answer.locator('.lexi-risk-item');
    await expect(items).toHaveCount(5);
    const tags = await items.locator('.lexi-risk-tag').allTextContents();
    expect(tags).toEqual(['High', 'Medium', 'High', 'Low', 'High']);
    await expect(items.nth(0).locator('.lexi-risk-tag')).toBeVisible();
    await expect(items.nth(0).locator('.lexi-risk-tag')).toHaveCSS('text-transform', 'uppercase');
    await expect(items.nth(0).locator('strong')).toHaveText('Auto-renewal');
    await expect(items.nth(0)).toHaveClass(/lexi-risk-high/);
    await expect(items.nth(1).locator('strong')).toHaveText('Indemnity');
    await expect(items.nth(1)).toHaveClass(/lexi-risk-med/);
    await expect(items.nth(2).locator('strong')).toHaveText('Unlimited liability');
    await expect(items.nth(3)).toContainText('Notice by email only.');
    await expect(items.nth(4).locator('strong')).toHaveText('Arbitration seat');

    const heading = answer.locator('h3.lexi-risk-heading');
    await expect(heading.locator('.lexi-risk-tag')).toHaveText('High');
    await expect(heading).toHaveText('High Arbitration');
    // A court's name is never a label.
    await expect(answer.locator('p', { hasText: 'HIGH COURT OF JUDICATURE' })).toHaveCount(1);

    const shots = process.env.LEXI_SHOTS_DIR || '/tmp/t2210/shots';
    fs.mkdirSync(shots, { recursive: true });
    await answer.scrollIntoViewIfNeeded();
    await answer.screenshot({ path: path.join(shots, 'v4-risk.png') });
  });

});

test.describe('side panel answer links (with the optional "tabs" permission)', () => {
  /** @type {Awaited<ReturnType<typeof launchSuite>>} */
  let env;
  test.beforeAll(async () => {
    env = await launchSuite({ tabsPermission: true });
  });
  test.afterAll(async () => {
    if (env) await env.close();
  });

  test('current tab on about:blank: the link opens in it, no new tab', async () => {
    await env.resetTabs('about:blank');
    await expectOpensInCurrentTab(env, () => env.answerLink(BHC_LABEL).click(), BHC_URL);
  });

  test('current tab on the options page: the link opens in it, no new tab', async () => {
    await env.resetTabs(`chrome-extension://${env.extensionId}/src/options/options.html`);
    await expectOpensInCurrentTab(env, () => env.answerLink(APOS_LABEL).click(), APOS_URL);
  });

  test('current tab on the new tab page: the link opens in it, no new tab', async () => {
    await env.resetTabs('chrome://newtab/');
    await expectOpensInCurrentTab(env, () => env.answerLink('Plain http list').click(), PLAIN_URL);
  });

  test('ctrl-click from about:blank: still a background tab', async () => {
    await env.resetTabs('about:blank');
    await expectOpensNewTab(env, () => env.answerLink(BHC_LABEL).click({ modifiers: [MOD] }), BHC_URL, { active: false });
  });
});
