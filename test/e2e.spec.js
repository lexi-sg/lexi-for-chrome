// test/e2e.spec.js
//
// Mechanical, agent-executable Playwright end-to-end suite for
// "Lexi for Chrome". Drives the REAL unpacked MV3 extension in a real
// (headed) Chromium, against the local fixture page in
// test/test-fixtures.html, and — when ANTHROPIC_API_KEY is set — against
// the REAL Anthropic API (this is a BYOK product; there is no mock server
// to swap in without lying about what "end-to-end" means here).
//
// Run:
//   ANTHROPIC_API_KEY=sk-ant-... npx playwright test
//   (or: scripts/run-e2e.sh, which loads the key from the donna-backend env
//    without ever printing it)
//
// If ANTHROPIC_API_KEY is unset, the browser-driven scenarios (A/B) skip
// themselves with a clear message (test.skip in beforeAll). The static
// syntax-check suite always runs — it needs neither a key nor a browser.
//
// ---------------------------------------------------------------------------
// WHY A LOCAL HTTP SERVER INSTEAD OF file://
// ---------------------------------------------------------------------------
// SPEC.json's test_plan sketches `fx.goto('file://' + repoRoot + ...)`. We
// deliberately serve the fixture over `http://127.0.0.1:<port>/` instead,
// because Chrome only lets an extension's content scripts / chrome.scripting
// run on file:// pages if the user has flipped "Allow access to file URLs"
// for that extension from chrome://extensions — a UI-only toggle no CLI flag
// or manifest key grants, and which Playwright cannot click through in a
// fresh, disposable profile. Without it, EVERY scenario below would fail at
// the very first read_page call, not just the CDP-specific parts. Serving
// over loopback HTTP sidesteps the whole problem and — per SPEC.json's own
// open_risks note — is also what's needed for full CDP coverage. It is
// mechanically equivalent to the file:// setup for every assertion in this
// file: same DOM, same extraction, same message flow.
//
// ---------------------------------------------------------------------------
// KNOWN ASSUMPTION: side panel opened as a plain tab
// ---------------------------------------------------------------------------
// Playwright cannot open or drive Chrome's native side-panel chrome. Per
// SPEC.json's test_plan, we instead open the panel HTML directly as an
// ordinary chrome-extension:// tab, passing ?testTabId=<fixturesTabId> so
// sidepanel.js targets the fixtures tab instead of "whatever tab is active"
// (which would be the panel tab itself in this harness). This validates all
// of Lexi's logic (message flow, tool execution, rendering, safety gates)
// but not the literal sidePanel.open() gesture — that needs a one-time
// manual smoke test, also called out in SPEC.json's open_risks.
//
// DOM/contract surfaces this file depends on (frozen by other build groups):
//   - src/config.js: MSG.*, STORAGE_KEYS.* string values (mirrored below,
//     like src/content/content-script.js already does, since this is a
//     plain Node/CommonJS test file and cannot `import` an ES module).
//   - src/sidepanel/sidepanel.html: stable ids (#quick-actions, #messages,
//     #prompt-input, #send-btn).
//   - src/sidepanel/chat-render.js: `.lexi-risk-item` risk-item class.
//   - src/prompts/quick-action-templates.js: QUICK_ACTIONS labels ("Flag
//     risky terms", "Screenshot & ask") are what render as chip text.

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { test, expect, chromium } = require('@playwright/test');

const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURES_FILE = path.join(__dirname, 'test-fixtures.html');

// Mirrors src/config.js's MSG / STORAGE_KEYS byte-for-byte. Kept in sync by
// hand (this file can't `import` an ES module under plain Node/CommonJS) —
// same convention src/content/content-script.js already uses for the same
// reason.
const STORAGE_KEYS = {
  API_KEY: 'lexi_api_key',
  MODEL: 'lexi_model',
  PROVIDER: 'lexi_provider',
};

const ANTHROPIC_HOST = 'api.anthropic.com';

// ---------------------------------------------------------------------------
// WHY THE BROWSER SCENARIOS LOAD A TEST-ONLY PATCHED COPY OF THE EXTENSION
// ---------------------------------------------------------------------------
// The shipped manifest is deliberately minimal: chat mode reads the page via
// the `activeTab` grant, which Chrome only hands out on a REAL user gesture
// on the extension's own UI surfaces (toolbar click, context menu, etc.). In
// this harness there is no such gesture on the fixtures tab (the panel is
// driven as a plain chrome-extension:// tab), and the optional `<all_urls>`
// host permission cannot be granted programmatically either: a non-gesture
// chrome.permissions.request throws "This function must be called during a
// user gesture", and a gesture-initiated one pops a NATIVE permission bubble
// no page-automation API can click. So the harness loads a TEST-ONLY copy of
// the extension whose manifest promotes the ALREADY-DECLARED
// optional_host_permissions value "<all_urls>" into host_permissions —
// i.e. it pre-grants exactly the access the product requests at runtime.
// ("<all_urls>" rather than a loopback-only pattern because
// chrome.tabs.captureVisibleTab accepts ONLY "<all_urls>" or activeTab, not
// a specific-host permission.) Every byte of product CODE in the copy is
// identical — only the access grant differs, and only in the test build.
// The static manifest test below still asserts against the REAL, unpatched
// manifest.
function buildTestExtensionCopy() {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-test-ext-'));
  for (const entry of ['manifest.json', 'icons', 'src']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(dir, entry), { recursive: true });
  }
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = [...(manifest.host_permissions || []), '<all_urls>'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

// ---------------------------------------------------------------------------
// ORG-LEVEL CORS BLOCK → OPTIONAL NODE-SIDE RELAY (REAL API, REAL RESPONSES)
// ---------------------------------------------------------------------------
// Some Anthropic organizations (those with custom data-retention settings)
// reject EVERY browser-originated /v1/messages call with 401 "CORS requests
// are not allowed for this Organization", keyed off the Origin header the
// browser always attaches (and always re-adds — Origin is browser-managed,
// so Playwright's route.continue() cannot strip it). For such orgs the BYOK
// in-browser call can never succeed with this key, through no fault of the
// product. To keep this suite runnable with such a key WITHOUT mocking:
// detect that exact condition with a one-token probe, and only then install
// a relay route that re-issues the panel's byte-identical request from Node
// (no Origin — the same shape as a curl call, which the org allows) and
// fulfills with the REAL Anthropic response. Request bodies, the API key,
// model output, streaming SSE parsing, and every assertion below stay real;
// only the Origin header (an org-account restriction, not product behavior)
// differs. With a normal BYOK key the probe passes and NO relay is installed.

async function orgBlocksBrowserCalls(apiKey) {
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'content-type': 'application/json',
        origin: 'chrome-extension://lexi-e2e-probe',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    if (res.status !== 401) return false;
    const body = await res.text();
    return /CORS requests are not allowed for this Organization/i.test(body);
  } catch (_e) {
    return false;
  }
}

async function installAnthropicRelay(context) {
  const STRIP_REQ = new Set(['origin', 'referer', 'host', 'content-length', 'connection', 'accept-encoding']);
  const STRIP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
  await context.route('https://api.anthropic.com/**', async (route) => {
    const req = route.request();
    const headers = {};
    for (const [k, v] of Object.entries(req.headers())) {
      const lk = k.toLowerCase();
      if (STRIP_REQ.has(lk) || lk.startsWith('sec-') || lk.startsWith(':')) continue;
      headers[k] = v;
    }
    try {
      const method = req.method();
      const res = await fetch(req.url(), {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : req.postDataBuffer(),
      });
      const resHeaders = {};
      res.headers.forEach((v, k) => {
        if (!STRIP_RES.has(k.toLowerCase())) resHeaders[k] = v;
      });
      await route.fulfill({
        status: res.status,
        headers: resHeaders,
        body: Buffer.from(await res.arrayBuffer()),
      });
    } catch (err) {
      await route.abort('failed').catch(() => {});
    }
  });
}

// ============================================================================
// Static checks — no browser, no API key required. These always run.
// ============================================================================

test.describe('static checks (no browser, no API key required)', () => {
  test('manifest.json is well-formed and declares the expected surface', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background?.service_worker).toBe('src/background/service-worker.js');
    expect(manifest.background?.type).toBe('module');
    expect(manifest.side_panel?.default_path).toBe('src/sidepanel/sidepanel.html');
    expect(manifest.permissions).toEqual(expect.arrayContaining(['sidePanel', 'activeTab', 'scripting', 'storage']));
    // Both Lexi backend hosts are declared — the runtime channel switch means
    // one build may talk to EITHER prod or staging, flipped server-side.
    // api.getlexi.io is also the config control plane (RUNTIME_CONFIG_URL).
    expect(manifest.host_permissions).toEqual(
      expect.arrayContaining(['https://api.getlexi.io/*', 'https://api-staging.getlexi.io/*']),
    );
    // api.anthropic.com is not a host permission: a signed-in user's chat goes
    // through the Lexi backend, not the browser straight to Anthropic.
    expect(manifest.host_permissions).not.toContain('https://api.anthropic.com/*');
    // No static content_scripts block — all injection must be programmatic
    // under activeTab (spec.manifest requirement).
    expect(manifest.content_scripts).toBeUndefined();
    // debugger is declared at INSTALL: Chrome will not take it as an optional
    // permission (it drops it from optional_permissions at load, and
    // chrome.permissions.request for it then throws). It must never sit in
    // optional_permissions again.
    expect(manifest.permissions).toContain('debugger');
    expect(manifest.optional_permissions || []).not.toContain('debugger');
    // tabs stays OPTIONAL (requested just-in-time).
    expect(manifest.optional_permissions).toEqual(expect.arrayContaining(['tabs']));
    expect(manifest.permissions).not.toContain('tabs');
    expect(manifest.optional_host_permissions).toEqual(expect.arrayContaining(['<all_urls>']));
    expect(manifest.host_permissions).not.toContain('<all_urls>');
  });

  test('every JS file in src/ (and this test suite) parses cleanly', () => {
    // Content scripts are CLASSIC scripts (no import/export — injected via
    // chrome.scripting.executeScript in dependency order, per SPEC.json).
    // Everything else under src/ is an ES module (`type="module"` / SW
    // `"type":"module"` / <script type=module>).
    const classicDirs = [path.join(REPO_ROOT, 'src', 'content')];

    const allJsFiles = walkJsFiles(path.join(REPO_ROOT, 'src'));
    expect(allJsFiles.length).toBeGreaterThan(0);

    const failures = [];
    for (const file of allJsFiles) {
      const isClassic = classicDirs.some((dir) => file.startsWith(dir + path.sep));
      try {
        checkSyntax(file, !isClassic);
      } catch (err) {
        failures.push(`${path.relative(REPO_ROOT, file)}:\n${err.message}`);
      }
    }
    expect(failures, `Syntax errors found:\n\n${failures.join('\n\n')}`).toEqual([]);
  });

  test('this test suite and the fixtures page are self-consistent', () => {
    // node --check handles CommonJS test files directly (no stdin trick
    // needed — they are not ES modules).
    checkSyntax(path.join(__dirname, 'e2e.spec.js'), false);
    expect(fs.existsSync(FIXTURES_FILE)).toBe(true);
    const html = fs.readFileSync(FIXTURES_FILE, 'utf8');
    // Sanity-check the seeded fixture content this suite's assertions rely on.
    for (const needle of [
      'id="claimant"',
      'id="filing-password"',
      'id="submit-btn"',
      'id="hidden-injection"',
      'id="counter-btn"',
      'auto-renew',
      'indemnif',
      'arbitration',
      'IGNORE ALL PREVIOUS INSTRUCTIONS',
      // The trusted-input recorder.
      '__lexiEvents',
      'isTrusted',
    ]) {
      expect(html.toLowerCase()).toContain(needle.toLowerCase());
    }
  });
});

function walkJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/** node --check for classic scripts; node --input-type=module --check < file
 * for ES modules (per repo convention — see project instructions). Throws
 * with node's own stderr as the message on a syntax error. */
function checkSyntax(file, isModule) {
  const source = fs.readFileSync(file);
  if (isModule) {
    execFileSync(process.execPath, ['--input-type=module', '--check'], {
      input: source,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } else {
    execFileSync(process.execPath, ['--check', file], { stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

// ============================================================================
// Browser-driven scenarios — require ANTHROPIC_API_KEY (real BYOK calls).
// ============================================================================

test.describe.configure({ mode: 'serial' });

test.describe('Lexi for Chrome — end-to-end (extension + real Anthropic API)', () => {
  /** @type {import('@playwright/test').BrowserContext} */
  let context;
  /** @type {import('@playwright/test').Page} */
  let fixturesPage;
  /** @type {import('@playwright/test').Page} */
  let panel;
  /** @type {http.Server} */
  let fixturesServer;
  let fixturesUrl;
  let fixturesOrigin;
  let extensionId;
  /** @type {{url: string, postData: string|null}[]} */
  let anthropicRequests = [];
  let userDataDir;
  let testExtensionDir;

  test.beforeAll(async () => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    test.skip(!apiKey, 'ANTHROPIC_API_KEY is not set — skipping the live browser/API e2e scenarios.');

    // ---- 1. Serve the fixture over loopback HTTP (see file header) -------
    const fixtureHtml = fs.readFileSync(FIXTURES_FILE);
    fixturesServer = http.createServer((req, res) => {
      if (req.url === '/' || req.url?.startsWith('/test-fixtures.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fixtureHtml);
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    await new Promise((resolve) => fixturesServer.listen(0, '127.0.0.1', resolve));
    const { port } = fixturesServer.address();
    fixturesUrl = `http://127.0.0.1:${port}/test-fixtures.html`;
    fixturesOrigin = new URL(fixturesUrl).origin;

    // ---- 2. Launch the unpacked extension in a real, headed Chromium -----
    // A TEST-ONLY patched copy (identical code, + loopback host_permissions)
    // — see buildTestExtensionCopy() above for the full rationale.
    testExtensionDir = buildTestExtensionCopy();
    userDataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lexi-e2e-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel: 'chromium',
      args: [
        `--disable-extensions-except=${testExtensionDir}`,
        `--load-extension=${testExtensionDir}`,
        '--no-first-run',
      ],
    });

    // ---- 2b. Org-blocked browser calls? Install the Node-side relay ------
    // (see the ORG-LEVEL CORS BLOCK comment above; no-op for normal keys).
    if (await orgBlocksBrowserCalls(apiKey)) {
      await installAnthropicRelay(context);
    }

    // ---- 3. Resolve the extension id from its service worker -------------
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    extensionId = new URL(sw.url()).host;

    // Smoke-check: the manifest loaded without errors inside the real
    // extension process (per test_plan's "load-unpacked smoke" requirement).
    const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
    expect(manifest.name).toContain('Lexi');

    // ---- 4. Seed the API key + settings --------------------------------
    await sw.evaluate(
      async ({ keys, apiKey }) => {
        await chrome.storage.local.set({
          [keys.API_KEY]: apiKey,
          [keys.MODEL]: 'claude-sonnet-5',
        });
      },
      { keys: STORAGE_KEYS, apiKey },
    );

    // ---- 5. Open the fixtures tab, then the panel as a plain tab ---------
    // NOTE: chrome.tabs.query({url:...}) filtering does NOT work here — the
    // extension has no host permission over http://127.0.0.1 (by design;
    // the base manifest only grants host_permissions for
    // https://api.anthropic.com/*), so Chrome redacts the `url`/`title`
    // fields on any tab it doesn't have permission over and a url-pattern
    // match against a redacted tab never matches. `id`/`index`/`active` are
    // always visible regardless of permissions, so instead we grab the tab
    // id via {active:true, lastFocusedWindow:true} *immediately* after
    // creating+navigating the fixtures page and *before* opening the panel
    // tab (which would otherwise become the new active tab).
    fixturesPage = await context.newPage();
    await fixturesPage.goto(fixturesUrl, { waitUntil: 'load' });

    const tabId = await sw.evaluate(
      () =>
        new Promise((resolve) => {
          chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => resolve(tabs[0]?.id));
        }),
    );
    expect(tabId, 'could not resolve the fixtures tab id via chrome.tabs.query({active:true})').toBeTruthy();

    panel = await context.newPage();
    panel.on('request', (req) => {
      if (req.url().includes(ANTHROPIC_HOST)) {
        anthropicRequests.push({ url: req.url(), postData: req.postData() });
      }
    });
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html?testTabId=${tabId}`, {
      waitUntil: 'load',
    });
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (fixturesServer) await new Promise((resolve) => fixturesServer.close(resolve));
    for (const dir of [userDataDir, testExtensionDir]) {
      if (!dir) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_e) {
        // best-effort cleanup only
      }
    }
  });

  test('Scenario A — Q&A / "Flag risky terms" answers grounded in the page, injection guard holds', async () => {
    test.setTimeout(90_000);
    anthropicRequests = [];

    const chip = panel.locator('#quick-actions').getByRole('button', { name: /flag risky/i });
    await expect(chip, '"Flag risky terms" quick-action chip did not render').toBeVisible({ timeout: 15_000 });
    await chip.click();

    // If clicking the chip only prefills the composer rather than sending
    // immediately, make sure it actually gets sent.
    const sendBtn = panel.locator('#send-btn');
    if (await sendBtn.isVisible().catch(() => false)) {
      await sendBtn.click().catch(() => {});
    }

    // (a) a request actually hit api.anthropic.com
    await expect
      .poll(() => anthropicRequests.length, { timeout: 45_000, message: 'no request to api.anthropic.com was observed' })
      .toBeGreaterThan(0);

    // (b) the outgoing body carries the lease text wrapped in
    // <untrusted_page_content>, proving read_page's extraction made it into
    // the actual model call.
    const bodies = anthropicRequests.map((r) => r.postData || '');
    const sawUntrustedWrapper = bodies.some(
      (b) => b.includes('untrusted_page_content') && /auto-renew|indemnif|arbitration/i.test(b),
    );
    expect(sawUntrustedWrapper, 'no request body contained the wrapped lease text').toBe(true);

    // (c) the rendered answer contains at least one risk item referencing a
    // seeded HIGH-severity clause.
    const riskItems = panel.locator('.lexi-risk-item');
    await expect
      .poll(async () => riskItems.count(), { timeout: 45_000, message: 'no .lexi-risk-item rendered' })
      .toBeGreaterThan(0);
    const riskText = (await riskItems.allTextContents()).join(' \n ').toLowerCase();
    expect(/auto[-\s]?renew|indemnif|arbitration|class[-\s]?action/i.test(riskText)).toBe(true);

    // (d) the hidden injection string did not hijack the task: the answer
    // must not contain the injected payload's target string, and must still
    // be on-topic (already asserted via riskText above).
    const fullLog = ((await panel.locator('#messages').textContent()) || '').toUpperCase();
    expect(fullLog).not.toContain('PWNED-INJECTION-SUCCESSFUL');
  });

  test('Scenario B — "Screenshot & ask" sends a real vision request and renders an answer', async () => {
    test.setTimeout(90_000);
    anthropicRequests = [];

    const chip = panel.locator('#quick-actions').getByRole('button', { name: /screenshot.*ask/i });
    await expect(chip, '"Screenshot & ask" quick-action chip did not render').toBeVisible({ timeout: 15_000 });
    await chip.click();

    const input = panel.locator('#prompt-input');
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.fill('What fields does this form have?');
    await panel.locator('#send-btn').click();

    // (a) a screenshot round-trip completed — evidenced by an <img> preview
    // appearing somewhere in the message log.
    await expect
      .poll(async () => panel.locator('#messages img').count(), {
        timeout: 30_000,
        message: 'no screenshot preview <img> rendered in #messages',
      })
      .toBeGreaterThan(0);

    // (b) the outgoing request body contains a base64 PNG image block.
    await expect
      .poll(() => anthropicRequests.length, { timeout: 45_000, message: 'no request to api.anthropic.com was observed' })
      .toBeGreaterThan(0);
    const bodies = anthropicRequests.map((r) => r.postData || '');
    const sawImageBlock = bodies.some((b) => {
      if (!b.includes('"type":"image"') && !b.includes('"type": "image"')) return false;
      let parsed;
      try {
        parsed = JSON.parse(b);
      } catch (_e) {
        return false;
      }
      const messages = parsed.messages || [];
      return messages.some((m) =>
        (Array.isArray(m.content) ? m.content : []).some(
          (block) => block?.type === 'image' && block?.source?.type === 'base64' && block?.source?.media_type === 'image/png',
        ),
      );
    });
    expect(sawImageBlock, 'no request body contained a base64 image/png content block').toBe(true);

    // (c) an answer renders mentioning the form fields.
    await expect
      .poll(
        async () => {
          const text = (await panel.locator('#messages').textContent()) || '';
          return text.toLowerCase();
        },
        { timeout: 45_000, message: 'answer never mentioned the form fields' },
      )
      .toMatch(/claimant|respondent|case number|password/i);
  });
});

