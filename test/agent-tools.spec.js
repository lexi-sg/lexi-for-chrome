// test/agent-tools.spec.js
//
// Hermetic tests for the service worker's tool executor and policy gate, which
// the browser bridge runs on: find_text (whole-page search with paragraph/page
// context), wait_for, select_option, a run's host allowlist (scope), and the
// sign-in / CAPTCHA page signals. No ANTHROPIC_API_KEY, no live network: the
// fixture pages are served from loopback.
//
// Run: LEXI_AGENT_TOOLS=1 npx playwright test
// (opt-in behind LEXI_AGENT_TOOLS, like the other non-default suites — see
// playwright.config.js).
//
// 127.0.0.1 and localhost reach the same fixture server; scoped runs allow
// 127.0.0.1 only, so localhost stands in for "a site outside the scope".

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const http = require('node:http');
const { test, expect, chromium } = require('@playwright/test');
const { makePdf } = require('./make-pdf.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const FIND_TEXT_FILE = path.join(REPO_ROOT, 'src', 'content', 'find-text.js');
const LEGACY_FIXTURES_FILE = path.join(__dirname, 'test-fixtures.html');

// The quote the suite looks for: it sits in paragraph 27 of the judgment
// fixture, past the stretch read_page cuts from long pages, after the
// reporter's page-412 marker, with a footnote mark inside it.
const TARGET_QUOTE =
  'the right to be heard before an adverse order is passed is an essential facet of fairness in every proceeding';
const TARGET_PARA = '27';
const TARGET_PAGE = '412';

// ---------------------------------------------------------------------------
// Matcher (pure) — find-text.js loaded under node:vm
// ---------------------------------------------------------------------------

function loadFindText() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(FIND_TEXT_FILE, 'utf8'), sandbox);
  return sandbox.__lexi.findText;
}

const JUDGMENT_LINES = [
  'IN THE SUPREME COURT OF INDIA',
  '1. Natural justice.',
  '2. Livelihood.',
  '3. Costs.',
  '1. This appeal arises from the order of the High Court dated 12.03.2019.',
  '2. The appellant contends that the right to life under Article 21 includes the right to livelihood.',
  '3. Section 5 of the Act reads:',
  '(1) Every person shall be heard.',
  '(2) No order shall be passed without notice.',
  '4. We have considered the rival submissions [*345] and find that the eviction was arbitrary.',
  '5. Two questions arise:',
  '1. Whether the eviction was lawful?',
  '2. Whether compensation is due?',
  '6. For the reasons above, the appeal is allowed.',
  'Page 346',
  '7. No order as to costs. The Court directs consti- tution of a committee.',
];

test.describe('find_text matcher (pure)', () => {
  const ft = loadFindText();
  const paras = ft.buildParas(JUDGMENT_LINES.map((text) => ({ text })));

  function find(query) {
    const res = ft.matchQuote(paras, query);
    return { ...res, results: res.hits.map((h) => ft.describeHit(paras, h)) };
  }

  test('normalization folds case, curly quotes, footnote marks, hyphens and spacing', () => {
    const norm = (s) => ft.normalizeWithMap(s).text;
    expect(norm('The  “Right” to Life¹')).toBe('the "right" to life');
    expect(norm('consti-\n tution of self-defence[12]')).toBe('constitution of selfdefence');
    expect(ft.queryFragments('“The appellant contends … the right to livelihood.”')).toEqual([
      'the appellant contends',
      'the right to livelihood',
    ]);
  });

  test('numbered paragraphs: the body numbering wins; quoted sub-clauses and inner lists stay inside their paragraph', () => {
    const labels = paras.map((p) => p.label);
    // Headnotes 1-3, then the judgment's own 1-7. "(1)", "(2)" (a quoted
    // section) and the "1.", "2." list inside paragraph 5 are not paragraphs.
    expect(labels).toEqual([null, '1', '2', '3', '1', '2', '3', '4', '5', '6', '7']);
    expect(paras[6].text).toContain('(1) Every person shall be heard.');
    expect(paras[8].text).toContain('1. Whether the eviction was lawful?');
  });

  test('exact match reports the paragraph and the page marker in effect', () => {
    const r = find('find that the eviction was arbitrary');
    expect(r.match).toBe('exact');
    expect(r.results[0]).toMatchObject({ para: '4', page: '345' });
    expect(find('the appeal is allowed').results[0]).toMatchObject({ para: '6', page: '345' });
    expect(find('No order as to costs').results[0]).toMatchObject({ para: '7', page: '346' });
  });

  test('a quote across two paragraphs is a span ("1-2")', () => {
    const r = find('dated 12.03.2019. The appellant contends');
    expect(r.match).toBe('span');
    expect(r.results[0].para).toBe('1-2');
  });

  test('"..." skips omitted words; hyphenated line breaks still match', () => {
    expect(find('The appellant contends ... the right to livelihood').results[0].para).toBe('2');
    expect(find('constitution of a committee').results[0].para).toBe('7');
  });

  test('near-verbatim text is a fuzzy match at >= 0.90; anything weaker is not_found', () => {
    const r = find('the right to life under article 21 include the right of livelyhood');
    expect(r.match).toBe('fuzzy');
    expect(r.score).toBeGreaterThanOrEqual(0.9);
    expect(r.results[0].para).toBe('2');
    const miss = find('the right to property under article 300A includes compensation for land');
    expect(miss.match).toBe('not_found');
    expect(miss.results).toEqual([]);
  });

  test('every exact occurrence is returned in document order', () => {
    const r = find('order');
    expect(r.match).toBe('exact');
    expect(r.total).toBe(3);
    expect(r.results.map((x) => x.para)).toEqual(['1', '3', '7']);
  });
});

// Shapes seen in judgment text taken from court PDFs (indiankanoon.org): the
// number in its own column, footnote bodies that start with a number, and
// citations that open with a year.
test.describe('find_text matcher — PDF-derived judgment text (pure)', () => {
  const ft = loadFindText();
  const labelsOf = (lines) => ft.buildParas(lines.map((text) => ({ text }))).map((p) => p.label);

  test('a bare number counts when set off by spaces, or by one space before a sentence', () => {
    const lines = [
      '97         The petitioners rely on the covenants India has ratified under Articles 14 and',
      '21 of the Constitution, read with the Directive Principles.',
      '98         Those covenants are recognised rules and principles.',
      '99         The obligations extend to privacy and dignity.',
      '100 The human rights treaties require equal protection of the law.',
      '101 The Committee has said that other status includes orientation.',
    ];
    // "21 of the Constitution" is a wrapped line, not paragraph 21.
    expect(labelsOf(lines)).toEqual(['97', '98', '99', '100', '101']);
  });

  test('footnote bodies are not paragraphs: their numbers were cited earlier glued to a word', () => {
    const lines = [
      'Author: Example J',
      '1      The petitioners challenge the provision in its present form.',
      '2      The provision was enacted in another epoch.4',
      '3      History owes an apology to the members of this community.5 Its reach was harsh.6',
      '4      Maneka Gandhi v Union of India, (1978) 1 SCC 248.',
      '5      Kharak Singh v State of UP, AIR 1963 SC 1295.',
      '6      Gobind v State of MP, (1975) 2 SCC 148.',
    ];
    const paras = ft.buildParas(lines.map((text) => ({ text })));
    expect(paras.map((p) => p.label)).toEqual([null, '1', '2', '3']);
    expect(paras[3].text).toContain('Kharak Singh v State of UP');
  });

  test('a footnote printed between two paragraphs never stands in for the paragraph with its number', () => {
    const lines = [
      '1      The petitioners challenge the provision in its present form.',
      '2      The provision was enacted in another epoch.4',
      '3      History owes an apology to the members of this community.5',
      '4      Maneka Gandhi v Union of India, (1978) 1 SCC 248.',
      '5      Kharak Singh v State of UP, AIR 1963 SC 1295.',
      '4      The respondents defend the provision as a reasonable restriction.',
      '5      We are unable to accept that defence.',
    ];
    expect(labelsOf(lines)).toEqual(['1', '2', '3', '4', '5']);
  });

  test('a later run must restart the numbering or carry it on; citation years are not numbers', () => {
    const lines = [
      '1      The petitioners challenge the provision in its present form.',
      '2      The provision was enacted in another epoch.',
      '3      Its reach was harsh.',
      'Notes',
      '229    Dominic McGoldrick, The Development and Status of Sexual Orientation (2016).',
      '230    Bowers, at para 190.',
      '231    National Coalition, at para 32.',
    ];
    expect(labelsOf(lines)).toEqual(['1', '2', '3']);
    expect(labelsOf(['Notes', '(1970) 1 SCC 248', '(1971) 2 SCC 1', '(1973) 4 SCC 225'])).toEqual([null]);
  });
});

// ---------------------------------------------------------------------------
// Fixture pages
// ---------------------------------------------------------------------------

const FILLER_WORDS = (
  'record submission tribunal evidence statute notice hearing counsel petition reasoning ' +
  'precedent jurisdiction remand affidavit inquiry finding compliance authority discretion'
).split(' ');

function filler(n, sentences) {
  const out = [];
  for (let s = 0; s < sentences; s += 1) {
    const words = [];
    for (let w = 0; w < 14; w += 1) words.push(FILLER_WORDS[(n * 7 + s * 5 + w * 3) % FILLER_WORDS.length]);
    out.push(`In paragraph ${n} the ${words.join(' ')} were examined at stage ${s + 1}.`);
  }
  return out.join(' ');
}

function judgmentHtml() {
  const paras = [];
  for (let n = 1; n <= 40; n += 1) {
    let body = filler(n, 14);
    if (n === 9) {
      paras.push(`<p>${n}. Section 11 of the Act reads:</p>`);
      paras.push('<p class="quote">(1) Every person shall be heard.</p>');
      paras.push(`<p class="quote">(2) No order shall be passed without notice. ${body}</p>`);
      continue;
    }
    if (n === 15) {
      paras.push(`<p>${n}. The questions are: ${body}</p>`);
      paras.push('<p>1. Whether the notice was valid?</p>');
      paras.push('<p>2. Whether the order was reasoned?</p>');
      continue;
    }
    if (n === 16) body = `The notice under Section 11 was never served on the appellant. ${body}`;
    if (n === 26) body = `${body} <span class="pagebreak">Page ${TARGET_PAGE}</span> The respondent relied on the record.`;
    if (n === 27) {
      body =
        `${filler(n, 6)} We hold that the right to be heard<sup>3</sup> before an adverse order is passed is an ` +
        `essential facet of fairness in every proceeding. ${filler(n + 100, 6)}`;
    }
    paras.push(`<p>${n}. ${body}</p>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>State v. Example (Judgment)</title></head>
<body>
<header><nav><form role="search" action="/search"><input id="site-search" name="searchText" placeholder="Search judgments"><button>Search</button></form></nav></header>
<main>
<h1>State v. Example</h1>
<h2>Headnotes</h2>
<p>1. Natural justice requires a hearing.</p>
<p>2. Reasoned orders.</p>
<p>3. Costs.</p>
<h2>JUDGMENT</h2>
${paras.join('\n')}
</main>
</body></html>`;
}

const FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Land records</title></head>
<body>
<form role="search" action="/search" onsubmit="return false"><input id="q" name="q" placeholder="Search records"><button type="button">Search</button></form>
<p><label for="district">District</label>
<select id="district"><option value="">Select district</option><option value="pune">Pune</option><option value="nashik">Nashik</option><option value="nagpur">Nagpur</option></select></p>
<p><label for="tehsil">Tehsil</label><select id="tehsil"><option value="">Select tehsil</option></select></p>
<p><label for="remarks">Remarks</label><textarea id="remarks"></textarea></p>
<p><label for="otp">Enter OTP</label><input id="otp" name="otpCode"></p>
<p><button id="delete-btn" type="button">Delete record</button></p>
<form id="lookup" action="/form" method="get"><input name="survey" aria-label="Survey number"><button>Go</button></form>
<p><input id="legacy" aria-label="Legacy lookup"></p>
<p style="position:relative"><span id="lang-label">EN</span>
<select id="lang" aria-label="Language" style="opacity:0;position:absolute;left:0;top:0;width:60px">
<option value="en">English</option><option value="hi">Hindi</option><option value="mr">Marathi</option></select></p>
<p id="status">Nothing selected</p>
<script>
  document.getElementById('legacy').addEventListener('keydown', (e) => {
    if (e.keyCode === 13) document.getElementById('status').textContent = 'Legacy lookup: ' + e.target.value;
  });
  document.getElementById('lang').addEventListener('change', (e) => {
    document.getElementById('lang-label').textContent = e.target.value.toUpperCase();
  });
  const TEHSILS = { pune: ['Haveli', 'Mulshi', 'Maval'], nashik: ['Igatpuri'], nagpur: ['Kamptee'] };
  const district = document.getElementById('district');
  const tehsil = document.getElementById('tehsil');
  district.addEventListener('change', () => {
    tehsil.innerHTML = '<option value="">Select tehsil</option>';
    setTimeout(() => {
      for (const name of TEHSILS[district.value] || []) {
        const o = document.createElement('option');
        o.value = name.toLowerCase();
        o.textContent = name;
        tehsil.appendChild(o);
      }
    }, 600);
  });
  tehsil.addEventListener('change', () => {
    document.getElementById('status').textContent =
      'Selected: ' + district.options[district.selectedIndex].text + ' / ' + tehsil.options[tehsil.selectedIndex].text;
  });
</script>
</body></html>`;

// Judgment text as indiankanoon.org serves PDF-derived judgments: several
// paragraphs packed into one <p>, set apart only by blank lines in the text,
// the number in its own column, footnote bodies between paragraphs, and an
// inline heading inside a block wrapper (as on wikipedia.org).
const PDF_JUDGMENT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Petitioner v Union of India</title></head>
<body><h1>Petitioner v Union of India</h1>
<div class="heading-wrap"><h2 style="display:inline">Opinion of the Court</h2> <a href="#top">[edit]</a></div>
<p>

1      The petitioners challenge the provision under Articles 14 and
21 of the Constitution as it stood when the petitions were filed.


2      The provision was enacted in another epoch.4


3      History owes an apology to the members of this community and their families.5


4      Maneka Gandhi v Union of India, (1978) 1 SCC 248.


5      Kharak Singh v State of UP, AIR 1963 SC 1295.</p>
<p>4      The respondents defend the provision as a reasonable restriction on liberty.</p>
<p>5      We are unable to accept that defence for the reasons that follow.</p>
</body></html>`;

const LOGIN_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head>
<body><h1>Sign in to continue</h1>
<form onsubmit="return false"><label>Email <input type="email" name="email"></label>
<label>Password <input type="password" name="password"></label><button>Sign in</button></form>
</body></html>`;

const CAPTCHA_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Verify</title></head>
<body><h1>Search records</h1>
<p><img id="captchaImage" src="/no-such-image.png" alt="captcha" width="120" height="40"></p>
<p><label>Type the characters <input name="txtCaptcha"></label></p>
</body></html>`;

// Links a read-only task follows without a prompt, and ones that act.
const LINKS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Links</title></head>
<body><h1 id="top">Results</h1>
<p><a href="/judgment">Kesavananda Bharati v. State of Kerala</a></p>
<p><a href="/logout">Sign out</a></p>
<p><a href="javascript:void(0)">Open panel</a></p>
<p><a href="/judgment.pdf" download>Get the PDF</a></p>
<p><a href="#top">Back to top</a></p>
<p><a href="/items/7" data-method="post">Mark item 7</a></p>
</body></html>`;


// Fields the agent must never fill (QA #2223 found the first four marked
// sensitive:false), next to look-alikes it must still fill: eCourts case and
// CNR numbers, a search box, an Indian postal "PIN code", a ration card.
const SENSITIVE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Fields</title></head>
<body>
<form id="pay" onsubmit="return false">
<p><label for="cardno">Credit card number</label><input id="cardno" name="field1"></p>
<p><label>Expiry month <select id="expm" autocomplete="cc-exp-month"><option>01</option><option>02</option></select></label></p>
<p><label for="expy">Expiry year</label><select id="expy" name="y"><option>2027</option><option>2028</option></select></p>
<p><label for="paynote">Card number and CVV</label><textarea id="paynote"></textarea></p>
<p><label for="cvv">CVV</label><input id="cvv" name="c" inputmode="numeric"></p>
<p><input id="iban" placeholder="IBAN"></p>
<p><span id="acct-l">Bank account number</span><input id="acct" aria-labelledby="acct-l"></p>
<p><label for="atmpin">ATM PIN</label><input id="atmpin" name="pin1"></p>
<div id="cardedit" contenteditable="true" role="textbox" aria-label="Card number" style="min-height:20px;border:1px solid #ccc"></div>
</form>
<p><label for="otpbox">Verification code</label><textarea id="otpbox"></textarea></p>
<p><label for="otpname">Code</label><input id="otpname" name="one_time_code"></p>
<p><input id="cap" name="txtCaptchaAnswer" aria-label="Characters shown"></p>
<hr>
<p><label for="caseno">Case number</label><input id="caseno"></p>
<p><label for="cnr">CNR number</label><input id="cnr" name="cnr_number"></p>
<p><input id="find" type="search" aria-label="Search card payments"></p>
<p><label for="q2">Search</label><input id="q2" name="q"></p>
<p><label for="pincode">PIN code</label><input id="pincode" name="pin_code"></p>
<p><label for="ration">Ration card number</label><input id="ration"></p>
<p><label for="licexp">Licence expiry date</label><input id="licexp"></p>
<p><label for="remarks2">Remarks</label><textarea id="remarks2">my password is not here</textarea></p>
<p><label for="court">Court</label><select id="court"><option>Password Court</option><option>High Court</option></select></p>
</body></html>`;

// A password field with a form that shows SUBMITTED when it is sent, and a
// password field inside a shadow root.
const PASSWORD_FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Portal sign in</title></head>
<body><h1>Portal</h1>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'SUBMITTED'">
<label>User <input id="user" name="user"></label>
<label>Password <input id="pw" type="password" name="pw"></label>
<label>OTP <input id="otp" name="otp"></label>
<button type="submit">Sign in</button>
</form>
<div id="host"></div>
<p id="status">idle</p>
<script>
  const root = document.getElementById('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<input id="shadowpw" type="password" aria-label="Shadow password">';
</script>
</body></html>`;

// A cause list PDF long enough to be cut like any long page, and one with
// no text layer (a scan).
const CAUSE_LIST_PAGES = [];
for (let p = 1; p <= 40; p += 1) {
  const lines = [`HIGH COURT OF JUDICATURE AT BOMBAY  CAUSE LIST  PAGE ${p}`];
  for (let i = 1; i <= 30; i += 1) {
    const item = (p - 1) * 30 + i;
    lines.push(`${item}. WP/${1000 + item}/2026 Petitioner ${item} versus State of Maharashtra and others, for admission`);
  }
  if (p === 23) lines.push('Before the Hon\'ble Chief Justice: the matter of Sunita Rao v Municipal Corporation is taken up at 2.30 pm');
  CAUSE_LIST_PAGES.push(lines);
}
const CAUSE_LIST_PDF = makePdf(CAUSE_LIST_PAGES);
const SHORT_PDF = makePdf([['SUPREME COURT OF INDIA', 'Daily cause list for 2 January 2027'], ['Court No. 1', 'Item 4: Civil Appeal 123/2026']]);
const SCAN_PDF = makePdf([[]]);

function startFixtureServer() {
  const pdfs = { '/cause-list.pdf': CAUSE_LIST_PDF, '/short.pdf': SHORT_PDF, '/scan.pdf': SCAN_PDF };
  const pages = {
    '/sensitive': SENSITIVE_HTML,
    '/password-form': PASSWORD_FORM_HTML,
    '/links': LINKS_HTML,
    '/judgment': judgmentHtml(),
    '/pdf-judgment': PDF_JUDGMENT_HTML,
    '/form': FORM_HTML,
    '/login': LOGIN_HTML,
    '/captcha': CAPTCHA_HTML,
    '/fixtures': fs.readFileSync(LEGACY_FIXTURES_FILE, 'utf8'),
  };
  return http.createServer((req, res) => {
    const pdf = pdfs[(req.url || '').split('?')[0]];
    if (pdf) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': Buffer.byteLength(pdf) });
      res.end(pdf);
      return;
    }
    const page = pages[(req.url || '').split('?')[0]];
    if (!page) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Test-only extension copy: identical product code; <all_urls> host access so
// content scripts inject into the loopback fixtures without a user gesture.
function buildTestExtensionCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-agent-tools-ext-'));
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
// Browser suite
// ---------------------------------------------------------------------------

test.describe('agent tools — real extension, loopback fixtures', () => {
  test.describe.configure({ mode: 'serial' });

  let context;
  let sw;
  let page; // the tab the agent works on
  let panel; // an extension page that talks to the SW over the panel Port
  let tabId;
  let fixtureServer;
  let fixturePort;
  let userDataDir;
  let extDir;

  const allowedUrl = (p) => `http://127.0.0.1:${fixturePort}${p}`;
  const offScopeUrl = (p) => `http://localhost:${fixturePort}${p}`;

  test.beforeAll(async () => {
    fixtureServer = startFixtureServer();
    fixturePort = await listen(fixtureServer);
    extDir = buildTestExtensionCopy();
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-agent-tools-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel: 'chromium',
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--no-first-run'],
    });
    [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionId = new URL(sw.url()).host;

    page = await context.newPage();
    await page.goto(allowedUrl('/judgment'), { waitUntil: 'load' });
    tabId = await sw.evaluate(
      () => new Promise((resolve) => chrome.tabs.query({ active: true, lastFocusedWindow: true }, (t) => resolve(t[0]?.id))),
    );
    expect(tabId).toBeTruthy();

    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html?testTabId=${tabId}`, {
      waitUntil: 'load',
    });
    // A Port of our own: each request carries a requestId the SW echoes back.
    await panel.evaluate(() => {
      const port = chrome.runtime.connect({ name: 'lexi-sidepanel' });
      const waiting = new Map();
      port.onMessage.addListener((msg) => {
        const done = msg && waiting.get(msg.requestId);
        if (done) {
          waiting.delete(msg.requestId);
          done(msg);
        }
      });
      window.__port = port;
      window.__sw = (message) =>
        new Promise((resolve) => {
          const requestId = crypto.randomUUID();
          waiting.set(requestId, resolve);
          port.postMessage({ ...message, requestId });
        });
    });
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (fixtureServer) await new Promise((resolve) => fixtureServer.close(resolve));
    for (const dir of [userDataDir, extDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const sw$ = (message) => panel.evaluate((m) => window.__sw(m), message);
  const post = (message) => panel.evaluate((m) => window.__port.postMessage(m), message);
  const exec = (name, input = {}) => sw$({ type: 'EXEC_TOOL', tabId, toolUseId: `t_${Date.now()}`, name, input });
  const policy = (actionClass, name, input = {}, approvalMode = 'manual') =>
    sw$({ type: 'CHECK_SITE_POLICY', tabId, actionClass, approvalMode, name, input });

  async function gotoTab(url) {
    await page.goto(url, { waitUntil: 'load' });
  }

  async function refByName(name) {
    const res = await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'interactive' });
    const el = (res.elements || []).find((e) => e.name === name);
    expect(el, `no element named "${name}" in ${JSON.stringify((res.elements || []).map((e) => e.name))}`).toBeTruthy();
    return el;
  }

  test('find_text finds a quote read_page cut from a long page, with para, page, heading and a ref', async () => {
    await gotoTab(allowedUrl('/judgment'));
    const read = await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'text' });
    expect(read.truncated).toBe(true);
    expect(read.text).not.toContain('essential facet of fairness');

    const found = await exec('find_text', { query: `“${TARGET_QUOTE}.”` });
    expect(found.ok, found.error).toBe(true);
    expect(found.result.match).toBe('exact');
    expect(found.result.results[0]).toMatchObject({ para: TARGET_PARA, page: TARGET_PAGE, heading: 'JUDGMENT' });
    expect(found.result.results[0].snippet).toContain('essential facet of fairness');
    expect(found.result.results[0].snippet.length).toBeLessThan(300);
    // The whole paragraph comes too, cut to a window around the match when long.
    const paraText = found.result.results[0].text;
    expect(paraText).toContain('before an adverse order is passed is an essential facet of fairness in every proceeding');
    expect(paraText).toMatch(/In paragraph 127 the [^.]+ were examined at stage 1\./);
    expect(paraText.length).toBeLessThanOrEqual(1502);

    // The ref scrolls the paragraph into view.
    const ref = found.result.results[0].ref;
    expect(ref).toMatch(/^e\d+$/);
    expect((await exec('scroll', { direction: 'down', ref })).ok).toBe(true);
    await expect
      .poll(() => page.evaluate((r) => {
        const rect = document.querySelector(`[data-lexi-ref="${r}"]`).getBoundingClientRect();
        return rect.top < window.innerHeight && rect.bottom > 0;
      }, ref))
      .toBe(true);

    // Numbering survives the quoted "(1)"/"(2)" and the inner "1."/"2." list.
    const p16 = await exec('find_text', { query: 'The notice under Section 11 was never served on the appellant' });
    expect(p16.result.results[0].para).toBe('16');

    const fuzzy = await exec('find_text', {
      query: 'the right to be heard before an adverse order is made is an essential facet of fairness in every proceedings',
    });
    expect(fuzzy.result.match).toBe('fuzzy');
    expect(fuzzy.result.results[0].para).toBe(TARGET_PARA);

    const missing = await exec('find_text', { query: 'the doctrine of legitimate expectation binds the state in contract' });
    expect(missing.result).toMatchObject({ match: 'not_found', results: [] });
  });

  test('find_text on PDF-derived text: packed paragraphs, footnotes between them, an inline heading', async () => {
    await gotoTab(allowedUrl('/pdf-judgment'));
    const apology = await exec('find_text', { query: 'History owes an apology to the members of this community' });
    expect(apology.result.results[0]).toMatchObject({ para: '3', heading: 'Opinion of the Court' });
    expect((await exec('find_text', { query: 'a reasonable restriction on liberty' })).result.results[0].para).toBe('4');
    expect((await exec('find_text', { query: 'We are unable to accept that defence' })).result.results[0].para).toBe('5');
    // A footnote body belongs to the paragraph it is printed under, and the
    // wrapped "21 of the Constitution" is still paragraph 1.
    expect((await exec('find_text', { query: 'Kharak Singh v State of UP' })).result.results[0].para).toBe('3');
    expect((await exec('find_text', { query: 'as it stood when the petitions were filed' })).result.results[0].para).toBe('1');
  });

  test('without the debugger, Enter still submits a form and reaches keyCode handlers; a transparent select is usable', async () => {
    await gotoTab(allowedUrl('/form'));
    // Enter in a field outside a search is a SUBMIT: put the user's approval
    // of this one call on record, then execute under the same tool-use id.
    const approvedSubmit = async (toolUseId, input) => {
      await panel.evaluate(
        async ({ origin, id }) => {
          const { grantSite } = await import('/src/background/permission-manager.js');
          await grantSite(origin, { classes: ['SUBMIT'], duration: 'once', toolUseId: id });
        },
        { origin: new URL(allowedUrl('/')).origin, id: toolUseId },
      );
      return sw$({ type: 'EXEC_TOOL', tabId, toolUseId, name: 'type_text', input });
    };
    const legacy = await refByName('Legacy lookup');
    const typedLegacy = await approvedSubmit('t_legacy', { ref: legacy.ref, text: 'S-12', submit: true });
    expect(typedLegacy.ok, typedLegacy.error).toBe(true);
    expect(typedLegacy.result).toMatchObject({ submitted: true, fallback: true });
    await expect(page.locator('#status')).toHaveText('Legacy lookup: S-12');

    // Laid transparently over a styled label, the way wikipedia.org does it.
    const lang = await refByName('Language');
    const picked = await exec('select_option', { ref: lang.ref, option: 'Marathi' });
    expect(picked.result.selected).toEqual({ value: 'mr', label: 'Marathi' });
    await expect(page.locator('#lang-label')).toHaveText('MR');

    const survey = await refByName('Survey number');
    const typed = await approvedSubmit('t_survey', { ref: survey.ref, text: '42/1', submit: true });
    expect(typed.ok, typed.error).toBe(true);
    await expect(page).toHaveURL(/\/form\?survey=42%2F1$/);
  });

  test('select_option drives a cascading dropdown; wait_for waits for the next one to fill', async () => {
    await gotoTab(allowedUrl('/form'));
    const district = await refByName('District');
    const picked = await exec('select_option', { ref: district.ref, option: 'pune' });
    expect(picked.ok, picked.error).toBe(true);
    expect(picked.result.selected).toEqual({ value: 'pune', label: 'Pune' });

    const waited = await exec('wait_for', { selector: '#tehsil option[value="haveli"]', timeout_ms: 5000 });
    expect(waited.result).toMatchObject({ matched: true });
    expect(waited.result.waited_ms).toBeGreaterThan(300);

    const tehsil = await refByName('Tehsil');
    const miss = await exec('select_option', { ref: tehsil.ref, option: 'Baramati' });
    expect(miss.result.selected).toBeNull();
    expect(miss.result.options).toEqual(['Select tehsil', 'Haveli', 'Mulshi', 'Maval']);

    expect((await exec('select_option', { ref: tehsil.ref, option: 'Haveli' })).ok).toBe(true);
    await expect(page.locator('#status')).toHaveText('Selected: Pune / Haveli');

    const timedOut = await exec('wait_for', { text: 'This never appears', timeout_ms: 600 });
    expect(timedOut.ok).toBe(true);
    expect(timedOut.result).toMatchObject({ matched: false, timed_out: true });

    const bad = await exec('wait_for', { selector: '###', timeout_ms: 600 });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/Invalid selector/);

    expect((await exec('wait_for', { text: 'Selected: Pune' })).result.matched).toBe(true);
  });

  test('a scoped run: allowed sites run without prompts, risky actions still confirm, everything else is blocked', async () => {
    await gotoTab(allowedUrl('/form'));
    const search = await refByName('Search records');
    const remarks = await refByName('Remarks');

    // Unscoped baseline: manual mode confirms a click and a non-search submit;
    // a search runs without a prompt anywhere.
    expect((await policy('CLICK', 'click', {})).decision).toBe('confirm');
    expect((await policy('SUBMIT', 'type_text', { ref: remarks.ref, text: 'x', submit: true })).decision).toBe('confirm');
    expect((await policy('SUBMIT', 'type_text', { ref: search.ref, text: 'x', submit: true })).decision).toBe('allow');

    // AGENT_START over a content-script-style one-off message must NOT set a scope.
    await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'AGENT_START', tabId: id, allowedHosts: ['127.0.0.1'] }), tabId);
    expect((await policy('CLICK', 'click', {})).decision).toBe('confirm');

    post({ type: 'AGENT_START', tabId, task: 'scope test', allowedHosts: ['http://127.0.0.1/', 'com', '*'] });
    await expect.poll(async () => (await policy('CLICK', 'click', {})).decision).toBe('allow');
    expect((await policy('SELECT', 'select_option', {})).decision).toBe('allow');
    expect((await policy('READ', 'find_text', {})).decision).toBe('allow');
    expect((await policy('SUBMIT', 'type_text', { ref: search.ref, text: 'x', submit: true })).decision).toBe('allow');
    expect((await policy('SUBMIT', 'type_text', { ref: remarks.ref, text: 'x', submit: true })).decision).toBe('confirm');
    expect((await policy('DELETE', 'click', {})).decision).toBe('confirm');
    expect((await policy('NAVIGATE_NEW_DOMAIN', 'navigate', { url: allowedUrl('/judgment') })).decision).toBe('allow');
    const offNav = await policy('NAVIGATE_NEW_DOMAIN', 'navigate', { url: offScopeUrl('/form') });
    expect(offNav.decision).toBe('block');
    expect(offNav.reason).toMatch(/outside this run's allowed sites/);

    // The SW enforces it at execution too: off the allowed hosts, acting is
    // refused while reading still works.
    const navOff = await exec('navigate', { url: offScopeUrl('/form') });
    expect(navOff.ok).toBe(false);
    await gotoTab(offScopeUrl('/form'));
    const offDelete = await refByName('Delete record');
    const clickOff = await exec('click', { ref: offDelete.ref });
    expect(clickOff.ok).toBe(false);
    expect(clickOff.error).toMatch(/outside this run's allowed sites/);
    expect((await exec('read_page', { mode: 'interactive' })).ok).toBe(true);
    expect((await exec('go_back', {})).ok).toBe(true);

    await sw$({ type: 'AGENT_STOP', tabId });
    expect((await policy('CLICK', 'click', {})).decision).toBe('confirm');
  });

  test('manual mode: looking and browsing never ask, changing the page does, a denylisted site stays blocked', async () => {
    await gotoTab(allowedUrl('/form'));
    const looks = [
      ['READ', 'read_page'],
      ['READ', 'find_text'],
      ['SCREENSHOT', 'screenshot'],
      ['SCROLL', 'scroll'],
      ['WAIT', 'wait_for'],
    ];
    for (const [actionClass, name] of looks) {
      expect((await policy(actionClass, name, {})).decision, name).toBe('allow');
    }
    expect((await policy('CLICK', 'click', {})).decision).toBe('confirm');
    expect((await policy('TYPE', 'type_text', {})).decision).toBe('confirm');
    expect((await policy('KEY', 'press_key', { keys: 'Tab' })).decision).toBe('confirm');
    expect((await policy('DELETE', 'click', {}, 'trusted')).decision).toBe('confirm');

    // A site's own search is browsing: typing the query, keys in the box,
    // Enter, and the search button. A form that holds more than search boxes
    // still asks.
    const search = await refByName('Search records');
    const searchBtn = (await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'interactive' })).elements.find(
      (e) => e.name === 'Search' && e.role === 'button',
    );
    expect((await policy('TYPE', 'type_text', { ref: search.ref, text: 'survey 42' })).decision).toBe('allow');
    expect((await policy('SUBMIT', 'type_text', { ref: search.ref, text: 'x', submit: true })).decision).toBe('allow');
    expect((await policy('CLICK', 'click', { ref: searchBtn.ref })).decision).toBe('allow');
    expect((await policy('CLICK', 'click', { ref: search.ref })).decision).toBe('allow');
    await page.focus('#q');
    expect((await policy('SUBMIT', 'press_key', { keys: 'Enter' })).decision).toBe('allow');
    expect((await policy('KEY_PRESS', 'press_key', { keys: 'ctrl+a' })).decision).toBe('allow');
    const remarks = await refByName('Remarks');
    const survey = await refByName('Survey number');
    const go = await refByName('Go');
    expect((await policy('TYPE', 'type_text', { ref: remarks.ref, text: 'x' })).decision).toBe('confirm');
    expect((await policy('SUBMIT', 'type_text', { ref: survey.ref, text: '42/1', submit: true })).decision).toBe('confirm');
    expect((await policy('CLICK', 'click', { ref: go.ref })).decision).toBe('confirm');
    await page.focus('#remarks');
    expect((await policy('KEY_PRESS', 'press_key', { keys: 'Backspace' })).decision).toBe('confirm');

    // A paging key only scrolls.
    const classes = await panel.evaluate(async () => {
      const { classifyAction } = await import('/src/background/permission-manager.js');
      return ['PageDown', 'End', 'ctrl+a', 'Enter', 'Tab'].map((keys) => classifyAction('press_key', { keys }));
    });
    expect(classes).toEqual(['SCROLL', 'SCROLL', 'SELECT_TEXT', 'SUBMIT', 'KEY']);
    expect((await policy('SELECT_TEXT', 'press_key', { keys: 'ctrl+a' })).decision).toBe('allow');

    const downloadClass = await panel.evaluate(async () => {
      const { classifyAction } = await import('/src/background/permission-manager.js');
      return classifyAction('download', { url: 'https://example.com/order.pdf' });
    });
    expect(downloadClass).toBe('DOWNLOAD');
    for (const mode of ['manual', 'auto', 'trusted']) {
      expect((await policy('DOWNLOAD', 'download', {}, mode)).decision, mode).toBe('confirm');
    }
    const refused = await panel.evaluate(async () => {
      const { isExecutableName, isExecutableMime, urlFileName } = await import('/src/background/download-policy.js');
      const names = ['setup.exe', 'SETUP.EXE', 'a.tar.msi', 'run.ps1', 'x.bat.', 'order.pdf', 'brief.docx', 'notes', 'C:\\dl\\tool.sh'];
      const mimes = ['application/x-msdownload', 'Application/Java-Archive; charset=binary', 'application/pdf', 'application/octet-stream', ''];
      const urls = ['https://www.scconline.com/', 'https://example.com/dl/setup%2Eexe?x=1', 'https://example.com/order.pdf'];
      return {
        names: names.filter(isExecutableName),
        mimes: mimes.filter(isExecutableMime),
        urls: urls.map(urlFileName),
      };
    });
    expect(refused).toEqual({
      names: ['setup.exe', 'SETUP.EXE', 'a.tar.msi', 'run.ps1', 'x.bat.', 'C:\\dl\\tool.sh'],
      mimes: ['application/x-msdownload', 'Application/Java-Archive; charset=binary'],
      urls: ['', 'setup.exe', 'order.pdf'],
    });

    // Plain links are browsing; links that act still ask.
    await gotoTab(allowedUrl('/links'));
    const links = (await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'interactive' })).elements;
    const linkRef = (name) => links.find((e) => e.name === name).ref;
    expect((await policy('CLICK', 'click', { ref: linkRef('Kesavananda Bharati v. State of Kerala') })).decision).toBe('allow');
    for (const name of ['Sign out', 'Open panel', 'Get the PDF', 'Back to top', 'Mark item 7']) {
      expect((await policy('CLICK', 'click', { ref: linkRef(name) })).decision, name).toBe('confirm');
    }
    // Enter on a focused plain link follows it; with focus on the page itself
    // it has no form to submit. Both browse. Enter on a link that acts, or any
    // other key with nothing focused, still asks.
    const enter = () => policy('SUBMIT', 'press_key', { keys: 'Enter' });
    await page.focus('a[href="/judgment"]');
    expect((await enter()).decision).toBe('allow');
    await page.focus('a[href="/logout"]');
    expect((await enter()).decision).toBe('confirm');
    await page.evaluate(() => document.activeElement.blur());
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    expect((await enter()).decision).toBe('allow');
    expect((await policy('KEY', 'press_key', { keys: 'Tab' })).decision).toBe('confirm');

    // Another page of the same site and going back are browsing; another
    // site, or a same-site address that acts, still asks.
    const nav = (actionClass, url) => policy(actionClass, 'navigate', { url });
    expect((await nav('NAVIGATE_SAME_DOMAIN', allowedUrl('/judgment'))).decision).toBe('allow');
    expect((await nav('NAVIGATE_NEW_DOMAIN', allowedUrl('/judgment'))).decision).toBe('allow');
    expect((await nav('NAVIGATE_SAME_DOMAIN', allowedUrl('/logout'))).decision).toBe('confirm');
    expect((await nav('NAVIGATE_NEW_DOMAIN', offScopeUrl('/judgment'))).decision).toBe('confirm');
    expect((await nav('NAVIGATE_SAME_DOMAIN', offScopeUrl('/judgment'))).decision).toBe('confirm');
    expect((await policy('NAVIGATE_BACK', 'go_back', {})).decision).toBe('allow');
    await gotoTab(allowedUrl('/form'));

    await page.route('https://www.paypal.com/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Sign in</title><p>Pay</p>' }),
    );
    try {
      await gotoTab('https://www.paypal.com/signin');
      for (const [actionClass, name] of looks) {
        expect((await policy(actionClass, name, {})).decision, name).toBe('block');
      }
    } finally {
      await page.unroute('https://www.paypal.com/**');
    }
  });

  test('page signals: sign-in walls and CAPTCHAs are flagged; OTP and CAPTCHA fields are untouchable', async () => {
    const signalsAt = async (url) => {
      await gotoTab(url);
      return (await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'interactive' })).signals;
    };
    expect((await signalsAt(allowedUrl('/login'))).loginWall).toMatchObject({ blocking: true });
    expect(await signalsAt(allowedUrl('/judgment'))).toEqual({ loginWall: null, captcha: null });
    // The original e-filing fixture has a password field inside a longer form.
    expect((await signalsAt(allowedUrl('/fixtures'))).loginWall).toBeNull();
    expect((await signalsAt(allowedUrl('/captcha'))).captcha).toMatchObject({ blocking: true });

    await gotoTab(allowedUrl('/form'));
    const otp = await refByName('Enter OTP');
    expect(otp.sensitive).toBe(true);
    const typed = await exec('type_text', { ref: otp.ref, text: '123456' });
    expect(typed.ok).toBe(false);
    await expect(page.locator('#otp')).toHaveValue('');
  });

  test('sensitive fields: card, expiry, payment and OTP textareas and selects are refused; case numbers, search and PIN codes are not', async () => {
    await gotoTab(allowedUrl('/sensitive'));
    const res = await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'interactive' });
    const byId = {};
    for (const el of res.elements || []) {
      const id = await page.evaluate((r) => document.querySelector(`[data-lexi-ref="${r}"]`)?.id || '', el.ref);
      if (id) byId[id] = el;
    }
    const sensitive = ['cardno', 'expm', 'expy', 'paynote', 'cvv', 'iban', 'acct', 'atmpin', 'otpbox', 'otpname', 'cap'];
    const plain = ['caseno', 'cnr', 'find', 'q2', 'pincode', 'ration', 'licexp', 'remarks2', 'court'];
    for (const id of sensitive) {
      expect(byId[id], `#${id} in the index`).toBeTruthy();
      expect(byId[id].sensitive, `#${id} sensitive`).toBe(true);
    }
    for (const id of plain) {
      expect(byId[id], `#${id} in the index`).toBeTruthy();
      expect(byId[id].sensitive, `#${id} not sensitive`).toBe(false);
    }

    // The tools refuse them: type into the card input / payment textarea /
    // OTP textarea, pick a payment expiry.
    for (const id of ['cardno', 'paynote', 'otpbox']) {
      const typed = await exec('type_text', { ref: byId[id].ref, text: '4111111111111111' });
      expect(typed.ok, id).toBe(false);
      expect(typed.error).toBe('Refusing to type into a password or payment field. Call ask_user instead.');
      await expect(page.locator(`#${id}`)).toHaveValue('');
    }
    for (const id of ['expm', 'expy']) {
      const picked = await exec('select_option', { ref: byId[id].ref, option: id === 'expm' ? '02' : '2028' });
      expect(picked.ok, id).toBe(false);
    }
    await expect(page.locator('#expm')).toHaveValue('01');
    await expect(page.locator('#expy')).toHaveValue('2027');

    // ...and still fill the plain ones.
    const caseNo = await exec('type_text', { ref: byId.caseno.ref, text: 'WP 123/2026' });
    expect(caseNo.ok, JSON.stringify(caseNo)).toBe(true);
    await expect(page.locator('#caseno')).toHaveValue('WP 123/2026');
    const pin = await exec('type_text', { ref: byId.pincode.ref, text: '151001' });
    expect(pin.ok, JSON.stringify(pin)).toBe(true);
  });

  test('press_key without the debugger: no characters or Enter into a focused password, OTP or card field; Tab and arrows still work', async () => {
    const refusal = 'Refusing to type into a password or payment field. Call ask_user instead.';
    // Enter is a SUBMIT: put the user's approval of the call on record (as
    // in the QA run), so the sensitive-field rule is what stops it.
    let n = 0;
    const pressApproved = async (keys) => {
      const toolUseId = `t_key_${Date.now()}_${(n += 1)}`;
      await panel.evaluate(
        async ({ origin, id }) => {
          const { grantSite } = await import('/src/background/permission-manager.js');
          await grantSite(origin, { classes: ['SUBMIT', 'KEY', 'SELECT_TEXT'], duration: 'once', toolUseId: id });
        },
        { origin: new URL(allowedUrl('/')).origin, id: toolUseId },
      );
      return sw$({ type: 'EXEC_TOOL', tabId, toolUseId, name: 'press_key', input: { keys } });
    };
    await gotoTab(allowedUrl('/password-form'));
    for (const sel of ['#pw', '#otp']) {
      await page.focus(sel);
      for (const keys of ['a', 'Enter', 'Backspace', 'ctrl+v', 'shift+A', 'Space']) {
        const r = await pressApproved(keys);
        expect(r.ok, `${sel} ${keys}`).toBe(false);
        expect(r.error).toBe(refusal);
      }
      await expect(page.locator(sel)).toHaveValue('');
    }
    await expect(page.locator('#status')).toHaveText('idle');

    // A password field inside a shadow root counts too.
    await page.focus('#host >> #shadowpw');
    expect((await pressApproved('x')).error).toBe(refusal);

    // Navigation keys only move focus or the caret.
    await page.focus('#pw');
    for (const keys of ['Tab', 'shift+Tab', 'Escape', 'ArrowLeft', 'End']) {
      const r = await exec('press_key', { keys });
      expect(r.ok, `${keys}: ${JSON.stringify(r)}`).toBe(true);
    }
    await expect(page.locator('#status')).toHaveText('idle');

    // Not a sensitive field: keys go through as before.
    await page.focus('#user');
    const plainKey = await pressApproved('a');
    expect(plainKey.ok, JSON.stringify(plainKey)).toBe(true);

    // A contenteditable card box (not in the element index) is guarded too.
    await gotoTab(allowedUrl('/sensitive'));
    await page.focus('#cardedit');
    expect((await pressApproved('4')).error).toBe(refusal);
    await expect(page.locator('#cardedit')).toHaveText('');
  });

  test('read_page on a PDF tab returns its text with [Page n] markers, cut like a long page; find_text finds the page', async () => {
    await gotoTab(allowedUrl('/short.pdf'));
    const short = await exec('read_page', { mode: 'text' });
    expect(short.ok, JSON.stringify(short)).toBe(true);
    expect(short.result.truncated).toBe(false);
    expect(short.result.pdf).toEqual({ pages: 2, pagesRead: 2 });
    expect(short.result.text).toMatch(/^\[Page 1\]\nSUPREME COURT OF INDIA/);
    expect(short.result.text).toContain('[Page 2]\nCourt No. 1');
    expect(short.result.text).toContain('Item 4: Civil Appeal 123/2026');

    await gotoTab(allowedUrl('/cause-list.pdf'));
    const both = await exec('read_page', { mode: 'both' });
    expect(both.ok, JSON.stringify(both).slice(0, 300)).toBe(true);
    const long = both.result;
    expect(long.pdf).toEqual({ pages: 40, pagesRead: 40 });
    expect(long.truncated).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(48000 + 40);
    expect(long.text).toContain('…[truncated]…');
    expect(long.text.startsWith('[Page 1]\nHIGH COURT OF JUDICATURE AT BOMBAY')).toBe(true);
    expect(long.text).toContain('[Page 40]');
    expect(long.text).toContain('1200. WP/2200/2026');

    // find_text searches the whole PDF, including the part read_page cut.
    expect(long.text).not.toContain('Sunita Rao');
    const found = await exec('find_text', { query: 'the matter of Sunita Rao v Municipal Corporation' });
    expect(found.ok, JSON.stringify(found)).toBe(true);
    expect(found.result.match).toBe('exact');
    expect(found.result.results[0]).toMatchObject({ page: '23', ref: null });
    expect(found.result.results[0].snippet).toContain('Sunita Rao');

    // A PDF with no text layer fails clearly instead of returning nothing.
    await gotoTab(allowedUrl('/scan.pdf'));
    const scan = await exec('read_page', { mode: 'text' });
    expect(scan.ok).toBe(false);
    expect(scan.error).toMatch(/no text layer/);
    const scanFind = await exec('find_text', { query: 'anything' });
    expect(scanFind.ok).toBe(false);

    // An ordinary page still reads from the DOM.
    await gotoTab(allowedUrl('/form'));
    const html = await exec('read_page', { mode: 'text' });
    expect(html.ok).toBe(true);
    expect(html.result.pdf).toBeUndefined();
    expect(html.result.text).toContain('District');
  });

});

// Trusted input (chrome.debugger granted and Agent Mode enabled on the site):
// type_text clicks the field for real and inserts text, so it must select what
// the field held first or the text lands wherever the click put the caret.
test.describe('agent tools — trusted typing', () => {
  let context;
  let page;
  let panel;
  let tabId;
  let fixtureServer;
  let fixtureOrigin;
  let userDataDir;
  let extDir;

  test.beforeAll(async () => {
    fixtureServer = startFixtureServer();
    fixtureOrigin = `http://127.0.0.1:${await listen(fixtureServer)}`;
    extDir = buildTestExtensionCopy();
    const manifestPath = path.join(extDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.permissions = [...new Set([...(manifest.permissions || []), 'debugger'])];
    manifest.optional_permissions = (manifest.optional_permissions || []).filter((p) => p !== 'debugger');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexi-trusted-typing-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel: 'chromium',
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--no-first-run'],
    });
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    await sw.evaluate(
      (origin) =>
        chrome.storage.local.set({
          lexi_site_grants: { [origin]: { agentEnabled: true, classes: [], expiresAt: null, onceGrants: [] } },
        }),
      fixtureOrigin,
    );
    page = await context.newPage();
    await page.goto(`${fixtureOrigin}/form`, { waitUntil: 'load' });
    tabId = await sw.evaluate(
      () => new Promise((resolve) => chrome.tabs.query({ active: true, lastFocusedWindow: true }, (t) => resolve(t[0]?.id))),
    );
    panel = await context.newPage();
    await panel.goto(`chrome-extension://${new URL(sw.url()).host}/src/sidepanel/sidepanel.html?testTabId=${tabId}`);
    await panel.evaluate(() => {
      const port = chrome.runtime.connect({ name: 'lexi-sidepanel' });
      const waiting = new Map();
      port.onMessage.addListener((msg) => {
        const done = msg && waiting.get(msg.requestId);
        if (done) {
          waiting.delete(msg.requestId);
          done(msg);
        }
      });
      window.__sw = (message) =>
        new Promise((resolve) => {
          const requestId = crypto.randomUUID();
          waiting.set(requestId, resolve);
          port.postMessage({ ...message, requestId });
        });
    });
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (fixtureServer) await new Promise((resolve) => fixtureServer.close(resolve));
    for (const dir of [userDataDir, extDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('type_text replaces what the field held; an empty string clears it', async () => {
    const sw$ = (message) => panel.evaluate((m) => window.__sw(m), message);
    const exec = (name, input) => sw$({ type: 'EXEC_TOOL', tabId, toolUseId: `t_${Date.now()}`, name, input });
    await page.fill('#q', 'Maneka Gandhi v Union of India');
    const elements = (await sw$({ type: 'EXTRACT_PAGE', tabId, mode: 'interactive' })).elements;
    const search = elements.find((e) => e.name === 'Search records');

    const typed = await exec('type_text', { ref: search.ref, text: 'Vishaka' });
    expect(typed.ok, JSON.stringify(typed)).toBe(true);
    expect(typed.result.fallback).toBeUndefined(); // the trusted path ran
    expect(await page.inputValue('#q')).toBe('Vishaka');

    const cleared = await exec('type_text', { ref: search.ref, text: '' });
    expect(cleared.ok, JSON.stringify(cleared)).toBe(true);
    expect(await page.inputValue('#q')).toBe('');
  });

  test('press_key with the debugger (trusted keys): a focused password field gets no characters and no Enter', async () => {
    const sw$ = (message) => panel.evaluate((m) => window.__sw(m), message);
    const exec = (name, input) => sw$({ type: 'EXEC_TOOL', tabId, toolUseId: `t_${Date.now()}`, name, input });
    let n = 0;
    const pressApproved = async (keys) => {
      const toolUseId = `t_tkey_${Date.now()}_${(n += 1)}`;
      await panel.evaluate(
        async ({ origin, id }) => {
          const { grantSite } = await import('/src/background/permission-manager.js');
          await grantSite(origin, { classes: ['SUBMIT', 'KEY', 'SELECT_TEXT'], duration: 'once', toolUseId: id });
        },
        { origin: fixtureOrigin, id: toolUseId },
      );
      return sw$({ type: 'EXEC_TOOL', tabId, toolUseId, name: 'press_key', input: { keys } });
    };
    await page.goto(`${fixtureOrigin}/password-form`, { waitUntil: 'load' });
    await page.focus('#pw');
    for (const keys of ['a', 'Enter', 'ctrl+v']) {
      const r = await pressApproved(keys);
      expect(r.ok, `${keys}: ${JSON.stringify(r)}`).toBe(false);
      expect(r.error).toBe('Refusing to type into a password or payment field. Call ask_user instead.');
    }
    expect(await page.inputValue('#pw')).toBe('');
    await expect(page.locator('#status')).toHaveText('idle');

    const tab = await pressApproved('Tab');
    expect(tab.ok, JSON.stringify(tab)).toBe(true);
    expect(tab.result.fallback).toBeUndefined(); // the trusted path ran
    // Tab moved focus to the OTP box: still sensitive.
    expect((await pressApproved('1')).ok).toBe(false);
    expect(await page.inputValue('#otp')).toBe('');

    // In a plain field the trusted key goes in.
    await page.focus('#user');
    const typed = await pressApproved('k');
    expect(typed.ok, JSON.stringify(typed)).toBe(true);
    expect(await page.inputValue('#user')).toBe('k');
  });
});
