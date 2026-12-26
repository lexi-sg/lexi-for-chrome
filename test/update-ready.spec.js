// test/update-ready.spec.js
//
// A new version of Lexi is downloaded (src/background/update-ready.js): the
// dot on the toolbar icon, the bar in the side panel, and the restart that
// installs it. Chrome's own event is fired by hand (onUpdateAvailable.dispatch),
// and the "new version" is a version bump in the unpacked copy's manifest,
// which chrome.runtime.reload() picks up. Hermetic: every host but loopback
// resolves to nothing.
//
// Run: LEXI_UPDATE=1 npx playwright test

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { test, expect, chromium } = require('@playwright/test');

const REPO_ROOT = path.resolve(__dirname, '..');
const NEXT = '99.0.0';

let context;
let sw;
let extDir;
let userDataDir;
let extensionId;

test.beforeEach(async () => {
  extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-update-ext-'));
  for (const entry of ['manifest.json', 'icons', 'src']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(extDir, entry), { recursive: true });
  }
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-update-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: process.env.LEXI_BROWSER_CHANNEL || 'chromium',
    args: [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
  extensionId = new URL(sw.url()).host;
  // Chrome disables an unpacked extension that reloads with developer mode off.
  const page = context.pages()[0] || (await context.newPage());
  await page.goto('chrome://extensions');
  await page.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await page.goto('about:blank');
  // Set once the worker's module has run, so its listeners are there.
  await expect.poll(() => sw.evaluate(() => !!self.__lexiCdp && chrome.runtime.onUpdateAvailable.hasListeners())).toBe(true);
});

test.afterEach(async () => {
  await context?.close().catch(() => {});
  for (const dir of [userDataDir, extDir]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** Chrome has downloaded NEXT: the copy on disk is bumped, the event fired. */
async function updateDownloaded() {
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.version = NEXT;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  await sw.evaluate((version) => chrome.runtime.onUpdateAvailable.dispatch({ version }), NEXT);
  await expect.poll(() => sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('•');
}

async function openPanel() {
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 360, height: 700 });
  await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html`);
  return panel;
}

const tick = () => sw.evaluate(() => chrome.alarms.onAlarm.dispatch({ name: 'keepalive' }));

/** Runs `act` and returns the version the extension restarted into. */
async function versionAfterRestart(act) {
  const restarted = context.waitForEvent('serviceworker', { timeout: 15000 });
  await act();
  const next = await restarted;
  return next.evaluate(async () => ({
    version: chrome.runtime.getManifest().version,
    badge: await chrome.action.getBadgeText({}),
    waiting: (await chrome.storage.session.get('lexi_update_ready')).lexi_update_ready || null,
  }));
}

/** The same service worker is still running a moment later. */
async function expectNoRestart(act) {
  let restarted = false;
  context.once('serviceworker', () => (restarted = true));
  await act();
  await new Promise((r) => setTimeout(r, 2000));
  expect(restarted).toBe(false);
  expect(await sw.evaluate(() => chrome.runtime.getManifest().version)).not.toBe(NEXT);
}

test('an open panel shows the bar, and Restart Lexi installs the update', async () => {
  const panel = await openPanel();
  await expect(panel.locator('#update-bar')).toBeHidden();
  await updateDownloaded();
  await expect(panel.locator('#update-bar')).toBeVisible();
  await expect(panel.locator('#update-bar')).toContainText('Update ready');
  expect(await sw.evaluate(() => chrome.action.getTitle({}))).toBe('Open Lexi (update ready)');
  if (process.env.LEXI_SHOTS) {
    for (const colorScheme of ['light', 'dark']) {
      await panel.emulateMedia({ colorScheme });
      await panel.screenshot({ path: path.join(process.env.LEXI_SHOTS, `update-bar-${colorScheme}.png`) });
    }
  }
  const after = await versionAfterRestart(() => panel.locator('#update-restart-btn').click().catch(() => {}));
  expect(after).toEqual({ version: NEXT, badge: '', waiting: null });
});

test('a panel opened later shows the bar; ✕ puts it off there', async () => {
  await updateDownloaded();
  const panel = await openPanel();
  await expect(panel.locator('#update-bar')).toBeVisible();
  await panel.locator('#update-later-btn').click();
  await expect(panel.locator('#update-bar')).toBeHidden();
  await sw.evaluate((version) => chrome.runtime.onUpdateAvailable.dispatch({ version }), NEXT);
  await panel.waitForTimeout(500);
  await expect(panel.locator('#update-bar')).toBeHidden();
  expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('•');
});

test('no restart while Lexi answers in another panel', async () => {
  const other = await openPanel();
  await other.evaluate(() => {
    window.turnPort = chrome.runtime.connect({ name: 'lexi-sidepanel' });
  });
  const panel = await openPanel();
  await updateDownloaded();
  await other.evaluate(() => window.turnPort.postMessage({ type: 'PANEL_BUSY', busy: true }));
  await expectNoRestart(() => panel.locator('#update-restart-btn').click());
  await expect(panel.locator('#update-bar-sub')).toContainText('still working');
  await other.evaluate(() => window.turnPort.postMessage({ type: 'PANEL_BUSY', busy: false }));
  const after = await versionAfterRestart(() => panel.locator('#update-restart-btn').click().catch(() => {}));
  expect(after.version).toBe(NEXT);
});

test('it installs by itself only with no Lexi page open and no sign-in under way', async () => {
  const panel = await openPanel();
  await updateDownloaded();
  await expectNoRestart(tick);
  await panel.close();
  await sw.evaluate(() => chrome.storage.session.set({ lexi_connect_nonce: 'n' }));
  await expectNoRestart(tick);
  await sw.evaluate(() => chrome.storage.session.remove('lexi_connect_nonce'));
  const after = await versionAfterRestart(tick);
  expect(after.version).toBe(NEXT);
});

test('it does not install by itself right after a message was sent from a panel that then closed', async () => {
  const panel = await openPanel();
  await updateDownloaded();
  await panel.evaluate(() => {
    window.turnPort = chrome.runtime.connect({ name: 'lexi-sidepanel' });
    window.turnPort.postMessage({ type: 'BRIDGE_TURN_START' });
  });
  await panel.waitForTimeout(300);
  await panel.close();
  await expectNoRestart(tick);
});

test('a sign-in under way survives Restart Lexi', async () => {
  const panel = await openPanel();
  await updateDownloaded();
  await sw.evaluate(() => chrome.storage.session.set({ lexi_connect_nonce: 'n' }));
  const restarted = context.waitForEvent('serviceworker', { timeout: 15000 });
  await panel.locator('#update-restart-btn').click().catch(() => {});
  const next = await restarted;
  await expect.poll(() => next.evaluate(async () => (await chrome.storage.session.get('lexi_connect_nonce')).lexi_connect_nonce)).toBe('n');
  expect(await next.evaluate(async () => (await chrome.storage.local.get('lexi_restart_carry')).lexi_restart_carry)).toBeUndefined();
});

test('chat history opens over the bar', async () => {
  await sw.evaluate(() => chrome.storage.local.set({ lexi_auth_mode: 'account', lexi_extension_token: 'lexiext_test_0' }));
  const panel = await openPanel();
  await updateDownloaded();
  await expect(panel.locator('#update-bar')).toBeVisible();
  await panel.locator('#history-btn').click();
  await panel.locator('#history-close').click(); // refused by Playwright when covered
  await expect(panel.locator('#history-panel')).toBeHidden();
});

test('nothing restarts when no update is waiting', async () => {
  await expectNoRestart(tick);
});
