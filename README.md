# Lexi for Chrome

**The Lexi you use at work, on every page.** Sign in with your Lexi account
and get legal review, contract analysis, and legal drafting help — explain a
clause, flag risky terms, extract key dates, summarize a judgment, or ask
about a screenshot — grounded in whatever page you're actually looking at,
powered by the same product pipeline as the Lexi web app. Conversations you
start here show up in your Lexi chat history too.

Built by the team at [getlexi.io](https://getlexi.io).

> Lexi is not a law firm and does not provide legal advice. Its output is
> informational only — always confirm anything important with a qualified
> lawyer in your jurisdiction.

Lexi is jurisdiction-neutral by default: it never assumes a country or
legal system unless the page or you say so.

---

## What it is

Lexi lives in Chrome's native side panel (not a popup — it stays open while
you browse and re-anchors to whatever tab is active). Point it at a lease, a
Terms of Service page, an NDA, a court judgment, or an e-filing form and ask:

- **Explain this clause** — plain-English, jargon defined, jurisdiction-neutral.
- **Flag risky terms** — a ranked risk list (auto-renewal, broad indemnity,
  arbitration/class-waiver, unilateral amendment, liquidated damages, …)
  with severity and where each clause appears.
- **Key dates & obligations** — a structured, copyable table.
- **Summarize a judgment or statute** — holding, reasoning, disposition,
  cited authorities (or scope/provisions/definitions for a statute).
- **What am I agreeing to?** — a consumer-friendly bottom line before you
  click "I agree".
- **Screenshot & ask** — capture a chart, table, signature block, or scanned
  exhibit and ask about it directly.

Chat mode runs on the same GP v2 pipeline as the Lexi web app — the same
model tiers, the same tools, the same conversation store. A thread you start
in the panel is a thread you can keep going from app.getlexi.io, and vice
versa.

There is one mode. Ask about the page, or tell Lexi to do something in your
browser (open a tab, search a site, read a judgment): once you switch on
**Let Lexi use this browser**, the same chat agent does it in a tab of its
own — see [Lexi acting in the browser](#lexi-acting-in-the-browser) below.

---

## Install

### From the Chrome Web Store

_(Coming soon — pending review. Until then, use Load unpacked below.)_

### Load unpacked (development)

1. Clone this repo.
2. Open `chrome://extensions` in Chrome (120+).
3. Toggle **Developer mode** on (top right).
4. Click **Load unpacked** and select the repo root (the folder containing
   `manifest.json`).
5. Pin the Lexi icon to your toolbar, click it (or use the side panel picker)
   to open the panel — you'll land on onboarding with a single **Sign in
   with Lexi** button.
6. The toolbar icons are checked in under `icons/`; see [Icons](#icons) to
   regenerate them from the web app's.

No build step. No bundler. No `npm install` required to run the extension
itself — everything is vanilla ES modules loaded directly by the browser.
(`npm install` is only needed for the Playwright e2e tests — see
[Testing](#testing-the-playwright-e2e-suite).)

---

## Sign in with your Lexi account

Lexi for Chrome is a full client of the Lexi product, not a standalone
tool with its own key. Onboarding is one step:

1. Click **Sign in with Lexi** in the panel.
2. A new tab opens to your Lexi account's connect page. If you're already
   signed in to Lexi in your browser, this resolves instantly with no
   further clicks; otherwise it shows the normal Lexi sign-in.
3. The tab hands the extension a scoped, revocable session token and closes
   itself. The panel flips to an account chip (your email + a usage meter)
   and you're in chat.

There is no API key to find, paste, or manage, and no separate model picker
in chat mode — the server picks the right model tier for the task, same as
the web app. Your extension usage counts against the **same plan limits**
as your Lexi account elsewhere; installing the extension doesn't grant a
fresh free trial.

**Session & sign-out:** the session is a 90-day sliding token, not your
password. Click **Sign out** in the account chip to end it immediately, or
revoke it remotely any time from `app.getlexi.io/account` → "Connected
extensions" (useful if you signed in on a machine you no longer control).
A revoked or expired session shows an inline "sign in again" banner and
disables the composer — it never silently falls back to anything else.

> Note for contributors: a hidden, dev-only "bring your own key" mode is
> retained purely as a deterministic seam for the Playwright e2e suite (see
> [Testing](#testing-the-playwright-e2e-suite)). It is never surfaced in the
> product UI and no normal user encounters it.

---

## Privacy promises

See [PRIVACY.md](./PRIVACY.md) for the full plain-language policy. In short:

- **Sign in once, session lives on your device.** Your Lexi session token,
  preferences and the sites you let Lexi use live only in
  `chrome.storage.local` on your device.
- **Grounded through your own Lexi account.** Page content you ask about
  goes to Lexi's backend under your signed-in account — the same pipeline
  the web app uses — never sold, never used to train models.
- **Your conversations sync, nothing else does.** Chats you start here join
  your normal Lexi chat history. There is no separate analytics or tracking
  layer beyond the usage metering your plan already has.
- **Lexi acting in your browser is opt-in and reversible.** It is off until
  you switch it on, it asks you once for each site (unless you turn on Auto,
  which never asks), and it never touches password or payment fields.

---

## Architecture sketch

Three always-available runtime contexts plus a just-in-time CDP (Chrome
DevTools Protocol) layer, all vanilla ES modules — zero build step. For a
signed-in user everything runs on Lexi chat; the extension has no agent of its
own:

- **Chat** → `product-chat-client.js` streams the real product pipeline
  (`POST /llm/chat`, the same GP v2 orchestrator, tools, and conversation
  store the web app uses) with the panel's Lexi session token as a Bearer
  credential, and the open page as context.
- **Acting in the browser** → the same chat agent, on the server, decides
  when a task needs the browser and does it in a tab (the tab you are on when
  it shows nothing you would miss, a tab Lexi opened earlier, or a new
  background tab in the "Lexi" tab group), through the browser bridge
  ([docs/browser-bridge.md](./docs/browser-bridge.md)). It needs "Let Lexi
  use this browser" (the panel offers it; the same switch is in Options),
  and Chrome asks the user before a new site and before anything that
  changes a page. Stop also cancels the turn on the server.
- **Own Anthropic key** (a UI-less escape hatch, used by the e2e suite) →
  `anthropic-client.js` answers from the page with read-only tools. It
  cannot click or type.

```
┌─────────────────────────────┐        Port "lexi-sidepanel"        ┌───────────────────────────────┐
│   SIDE PANEL                │◄────────────────────────────────────►│   SERVICE WORKER               │
│   src/sidepanel/*           │  EXTRACT_PAGE / PAGE_CONTENT         │   src/background/*              │
│   src/agent/*                │  CAPTURE_SCREENSHOT / SCREENSHOT_    │   - port registry + heartbeat   │
│   src/prompts/*              │    RESULT                            │   - CDP session (chrome.debugger)│
│                              │  EXEC_TOOL / TOOL_RESULT             │   - screenshot capture           │
│  - chat UI + streaming render│  GET_BRIDGE_STATUS                   │   - content-script relay         │
│  - product-chat-client (chat)│  CHECK_SITE_POLICY /                │   - permission-manager + bridge  │
│  - Anthropic client (own-key  │    SITE_POLICY_RESULT               │   - alarms keepalive (30s)       │
│    chat, read-only tools)     │                                      │   - sign-in handoff              │
│  - offer: let Lexi use this   │                                      │     (onMessageExternal)          │
│    browser                    │  GET_SETTINGS / SETTINGS             │                                  │
│  - streams the chat answer    │  SIGN_IN_START / GET_SESSION / …     │                                  │
└─────────────────────────────┘                                      └───────────────┬─────────────────┘
                                                                      tabs.sendMessage │  chrome.debugger
                                                                                       ▼                  ▼
                                                                       ┌───────────────────────┐  ┌──────────────────┐
                                                                       │  CONTENT SCRIPTS        │  │  CDP LAYER        │
                                                                       │  src/content/*          │  │  cdp-driver.js +  │
                                                                       │  (injected on demand,    │  │  action-executor  │
                                                                       │   ISOLATED world)        │  │  .js              │
                                                                       │  - extract-text.js       │  │  trusted click/   │
                                                                       │    (Readability-lite)    │  │  type/key events  │
                                                                       │  - dom-index.js          │  │  at CDP-reported  │
                                                                       │    (set-of-marks index)  │  │  bbox coords      │
                                                                       │  - overlay.js (numbered  │  │  (only on a site  │
                                                                       │    boxes + acting pill)  │  │   it was turned   │
                                                                       │  - content-script.js     │  │   on for; content-│
                                                                       │    (message router +     │  │   script synthetic│
                                                                       │    synthetic-action       │  │   events are the  │
                                                                       │    FALLBACK)             │  │   FALLBACK)       │
                                                                       └───────────────────────┘  └──────────────────┘
```

**Message flow, in one line:** Panel talks to the SW over a long-lived Port
(`PORT_NAME = "lexi-sidepanel"`); the SW talks to content scripts via
`chrome.tabs.sendMessage` (`CS_*` messages); the SW also handles the sign-in
handoff via `chrome.runtime.onMessageExternal` from Lexi's own connect page.
Actions on a page are content-script synthetic DOM events
(`CS_SYNTHETIC_ACTION`), or trusted CDP input events via `chrome.debugger`
on a site where that was turned on (see below). The chat request itself is
made **from the side panel**, never the service worker — side panels have no
30-second teardown ceiling, so the streaming fetch lives where it's safe to
run long.

The complete, authoritative message-type contract (every `MSG.*` constant
above) lives in [`src/config.js`](./src/config.js) — that file is the single
source of truth other modules are built against.

### Lexi acting in the browser

Lexi does nothing in the browser until the user switches on **Let Lexi use
this browser**. From then on its chat agent works in a tab of its own, and
every command passes the service worker's `execTool` gate:

- Each site is asked about once, and a yes covers everything there. In
  **Auto** mode nothing is asked. The blocks below hold in both.
- Reading and browsing never ask: read, find, screenshot, scroll, wait, a
  site's own search (typing the query and running it, when the form holds
  nothing but search boxes), following a plain link (by click or Enter), an
  Enter with nothing focused, another page of the same site, and going back.
  So a read-only task runs without a prompt.
- Typing into password, one-time-code, CAPTCHA or payment fields is
  **hard-blocked**.
- A static denylist (`DENYLIST` in `src/config.js`) hard-blocks acting
  entirely on financial/banking/checkout, adult, and known
  credential/2FA/identity-provider hosts.
- **Sign-in walls and CAPTCHAs are the user's.** `dom-index.js`
  `detectSignals` flags a blocking sign-in form, a "session expired" notice
  or a CAPTCHA on every page read, and Lexi stops and tells the user to
  clear it.
- **Run scope (host allowlist).** A run is scoped to the sites the user
  allowed. The service worker blocks every action outside them, including
  navigation to them. The scope lives in `chrome.storage.session` and is
  cleared when the run ends.
- `overlay.js` paints a pulsing red border on the page while Lexi works in
  it.

**The debugger.** `debugger` is declared at install, because Chrome does not
allow it as an optional permission. Lexi attaches it (trusted `isTrusted`
input, with Chrome's "started debugging this browser" infobar) only on a site
where the user turned on agent actions in an earlier version; Options lists
those sites and can remove them. Nothing turns a new site on, so everywhere
else actions are synthetic DOM events.

### Lexi chat in this browser (browser bridge)

Lexi's chat agent runs on the server, but once the user turns on Options →
**Lexi chat in this browser** it can use a tab in the user's own Chrome, on
any website. That's how chat gets a judgment's reporter citation, page and
paragraph through the user's own SCC Online or Manupatra subscription.
Turning it on requests host access to all sites; while the user is signed in
and it's on, the service worker keeps a WebSocket open to Lexi
(`src/background/bridge-client.js`). Before chat uses a site that isn't on
the user's "use without asking" list, Lexi asks the user in the side panel's
chat, or in a small Lexi window when no panel is open
(`src/background/bridge-ask.js`, `src/bridge/ask.html`); no answer is a no.
"Always allow" puts a site on the list; Settings can take it off. **Auto**,
under the side panel's message box and in Settings, turns the asking off
altogether. Chat's commands run through the `execTool` gate above, in a
background tab in a green "Lexi" tab group, scoped to the sites the user
allowed. A new session reuses a tab before it opens one (a spare Lexi tab,
or the user's tab when it is not in use: `src/agent/tab-reuse.js`). On a
CAPTCHA or sign-in, chat can hand the tab to the user (`wait_for_user`): a
banner on the page says what to do, and the session carries on once they
are through. Stored Agent Mode grants don't apply. A task typed in the side
panel runs the same way as one typed on app.getlexi.io. Closing the tab ends
the session.
Protocol and backend routing: [docs/browser-bridge.md](./docs/browser-bridge.md).

The tools the service worker runs (`src/background/action-executor.js`):
`read_page`, `screenshot`, `click`, `type_text`, `select_option` (native
`<select>` dropdowns, by label or value), `press_key`, `scroll`, `navigate` /
`go_back` (both wait for the page to load), `find_text` and `wait_for`.
`find_text` (`src/content/find-text.js`) searches the page's *whole* rendered
text, which `read_page` truncates on long pages. It tries an exact match,
then a span across two paragraphs, then a fuzzy match at >= 0.90, and never
guesses. Each match comes back with a short snippet, the nearest heading, the
numbered paragraph and page marker in effect (when the page has them, e.g. a
judgment's para numbers), and a ref to scroll to. `wait_for` waits for text, a
CSS selector and/or a URL fragment.

See `permissions.justifications` for the exact per-permission rationale, and
[STORE_LISTING.md](./STORE_LISTING.md) for the Chrome Web Store–facing
version of the same disclosures.

### Base permissions (always requested)

| Permission | Why |
|---|---|
| `sidePanel` | Hosts the entire UI — a side panel page. |
| `activeTab` | Temporary, user-gesture-scoped read access to only the tab you're actively viewing — no persistent all-sites access. Keeps the base install in the CWS fast-review lane. |
| `scripting` | Injects the read-only text/element extraction content scripts into the active tab on user action only — never in the background. |
| `storage` | Your Lexi session token, preferences, and the sites you let Lexi use — `chrome.storage.local` only, never `sync`. |
| `alarms` | A 30s keepalive ping so the service worker survives a multi-step task. No background network activity. |
| `host_permissions: https://api.getlexi.io/*` | Sends the page content you asked about (plus your session token) to Lexi's own backend, which runs the same pipeline as the web app to generate your answer. |
| `debugger` | Declared at install (Chrome does not allow it as optional). Attached only to a tab on a site where you turned on agent actions in an earlier version, for trusted CDP click/type/scroll. Off everywhere else; Options lists those sites and can remove them. |

### Optional permissions (requested just-in-time)

| Permission | Why |
|---|---|
| `tabs` | Optional, not requested today ("Compare with the other tab" is hidden until the panel can send a second tab). |
| `host_permissions: <all_urls>` (optional) | Only requested when you switch on "Let Lexi use this browser": Lexi works in a tab you did not click on, so `activeTab` does not cover it. Which sites it may use is still asked site by site. |

---

## File / build-group map

The codebase was built in parallel build groups against a single spec
(`SPEC.json` / `REAL_LEXI_SPEC.json`); this map is the fastest way to find
something.

| Build group | Files | What it covers |
|---|---|---|
| `foundation` | `manifest.json`, `src/config.js` | Manifest + the `MSG`/`MODELS`/`LIMITS`/`STORAGE_KEYS`/`DENYLIST`/`CSS_TOKENS` single source of truth. |
| `service-worker` | `src/background/service-worker.js`, `permission-manager.js`, `update-ready.js` | Port registry, message router, site-policy gate, sign-in handoff (`onMessageExternal`), the "Update ready" cue and restart. |
| `cdp-tools` | `src/background/cdp-driver.js`, `action-executor.js` | Chrome DevTools Protocol driver + tool→CDP/fallback mapping with TOCTOU origin re-checks. |
| `bridge` | `src/background/bridge-client.js`, `bridge-ask.js`, `src/bridge/ask.html`, `docs/browser-bridge.md` | The browser bridge: Lexi's server-side chat driving a tab in the user's Chrome over a WebSocket, asking the user in Chrome before a new site or a risky action. |
| `own-key-chat` | `src/agent/anthropic-client.js`, `tools.js`, `host-scope.js` | Own-key chat's Anthropic client and read-only tool schemas, and a run's host allowlist helpers (shared with the SW). |
| `product-chat` | `src/sidepanel/product-chat-client.js` | Lexi chat's transport — streams the real `/llm/chat` product pipeline and drives `chat-render.js`. |
| `providers-nano` | `src/agent/gemini-nano.js` | Optional keyless on-device (Chrome built-in Prompt API) tier. |
| `content-perception` | `src/content/content-script.js`, `extract-text.js`, `dom-index.js`, `find-text.js`, `overlay.js` | Classic (non-module) content scripts injected in dependency order: `extract-text.js` → `dom-index.js` → `find-text.js` → `overlay.js` → `content-script.js`. |
| `sidepanel-ui` | `src/sidepanel/sidepanel.html`, `.css`, `.js`, `chat-render.js` | The panel UI, its controller, and the streaming-safe renderer. |
| `prompts` | `src/prompts/system-prompts.js`, `quick-action-templates.js` | Own-key chat's system prompt and the 6 flagship quick-action templates (Lexi chat's prompts live on the server). |
| `options-onboarding` | `src/options/options.html`, `options.js` | Account sign-in state, usage meter, settings, per-site grant management. |
| `docs` | `README.md`, `STORE_LISTING.md`, `PRIVACY.md` | This file, the CWS listing copy, and the privacy policy. |
| `test-harness` | `test/e2e.spec.js`, `test/lite.spec.js`, `test/test-fixtures.html` | The Playwright end-to-end suite. |

**Important build note (no bundler):** content scripts are injected via
`chrome.scripting.executeScript` as classic scripts, in dependency order —
they cannot use `import`/`export`. Side panel, options, and the service
worker ARE ES modules (`type: "module"`) and use `import`/`export` freely.

---

## Builds

Two Chrome Web Store packages come out of the same source, gated by the
`AGENT_MODE_AVAILABLE` build flag in `src/config.js`:

```bash
scripts/package.sh          # FULL build  → dist/lexi-for-chrome-1.0.0.zip
node scripts/build-lite.mjs # LITE build  → dist/lexi-for-chrome-lite-1.0.0.zip
```

- **`scripts/package.sh` — full build.** Chat + off-by-default, per-site Agent
  Mode. Declares `debugger` at install plus the optional `tabs` /
  `<all_urls>` permissions (requested just-in-time), so CWS reviews it
  manually.
- **`node scripts/build-lite.mjs` — chat-only lite build.** Stages the source
  with `AGENT_MODE_AVAILABLE` rewritten to `false` (removing every agent-mode
  entry point) and strips `debugger` and the optional permissions from the
  manifest. No
  `debugger` permission means the fast automated-review lane.

Why two tracks: shipping the lite build first gets the core "see + answer"
product live quickly through fast review, then the full Agent-Mode build
follows as a version update through manual review. Both tracks require the
same "Sign in with Lexi" onboarding. See [STORE_LISTING.md](./STORE_LISTING.md)
for the submission order. (`dist/` is gitignored; verify the lite build in a
browser with `scripts/run-lite-e2e.sh`.)

## Testing (the Playwright e2e suite)

```bash
npm install                      # installs @playwright/test once
ANTHROPIC_API_KEY=sk-ant-...  npx playwright test
```

- Tests launch the unpacked extension in a real (headed) Chromium via
  `chromium.launchPersistentContext` with
  `--load-extension=<repo root>` — MV3 extensions require a real browser
  context, not headless-old.
- Live model-call scenarios use the hidden, dev-only BYOK seam described in
  [Sign in with your Lexi account](#sign-in-with-your-lexi-account) — a real
  user never sees this path; it exists only so the suite can drive a
  deterministic model call without minting a live Lexi account session per
  run. If `ANTHROPIC_API_KEY` is unset, those scenarios skip with a clear
  message rather than failing noisily (no key is bundled or required to load
  the extension itself).
- Two scenarios are covered end-to-end against
  `test/test-fixtures.html`: (A) Q&A / flag-risk on a lease excerpt with
  seeded HIGH-severity clauses, including a hidden prompt-injection string
  to verify the injection guard; (B) Screenshot & ask, asserting an
  `image` content block reaches the model.
- Full scenario detail and pass criteria live in the header comment of
  `test/e2e.spec.js` and in `SPEC.json`'s `test_plan`.
- `LEXI_AGENT_TOOLS=1 npx playwright test` runs the hermetic tool-executor
  and policy suite (`test/agent-tools.spec.js`), which needs no API key. It covers the
  `find_text` matcher under node, then the real extension against loopback
  fixture pages: a long judgment, a cascading-dropdown form, a sign-in page
  and a CAPTCHA page. It also covers `wait_for`, `select_option`, run-scope
  enforcement, page signals and trusted typing.
- `LEXI_BRIDGE=1 npx playwright test` runs the hermetic browser-bridge suite
  (`test/bridge.spec.js`): a mock Lexi backend (ticket endpoint + bridge
  WebSocket) drives the real extension through open → search → `find_text` →
  close on a loopback-served "SCC Online", and checks the asks in Chrome (a new
  site: only this task, always allow, don't allow, closing the window), that
  nothing is asked on an allowed site or in Auto,
  the password-field refusal and the connection lifecycle.
- `LEXI_UPDATE=1 npx playwright test` runs `test/update-ready.spec.js`: a
  downloaded update shows the dot and the side panel's bar, and the restart
  installs it, never while Lexi works.
- Where Playwright's own Chromium can't start (managed Windows machines that
  block unsigned binaries), `LEXI_BROWSER_CHANNEL=msedge` runs the bridge
  suite in the installed Edge instead.

A note on scope: Playwright cannot drive Chrome's *native* side panel
chrome (the panel surface itself), so the suite opens the panel as a direct
`chrome-extension://<id>/src/sidepanel/sidepanel.html?testTabId=...` tab.
This validates all panel logic but not the literal "click the toolbar icon
to open the panel" gesture — that's a one-time manual smoke test.

---

## Icons

`icons/icon16.png` … `icon128.png` are the Lexi web app's own app icons (the
black Lexi mark on a `#FAFAFA` rounded tile, as app.getlexi.io uses). Regenerate
them from lexi-frontend with:

```bash
../lexi-backend/venv/bin/python scripts/make-icons.py ~/lexi/lexi-frontend/public/icons
```

16 and 32 copy the web app's favicons; 48 and 128 are scaled from its
512px icon. The side panel draws no logo of its own: Chrome's panel header
already shows the icon and the name above it. `icons/lexi-mark.svg` is the
mark alone, used as a mask for the teal accent mark in the empty chat.

---

## Screenshots

| Q&A grounded in the page | Flag risky terms |
|---|---|
| ![Side panel Q&A on a lease](docs/screenshots/panel-chat.png) | ![Risk cards with severity](docs/screenshots/quick-actions.png) |

| Sign in with Lexi |
|---|
| ![Sign in with Lexi onboarding](docs/screenshots/options-onboarding.png) |

---

## Links

- Product / company: [getlexi.io](https://getlexi.io)
- Privacy policy: [PRIVACY.md](./PRIVACY.md)
- Chrome Web Store listing copy: [STORE_LISTING.md](./STORE_LISTING.md)
- Manage a signed-in extension: `app.getlexi.io/account` → "Connected
  extensions"

No secrets are committed to this repository. Your Lexi session token lives
only in `chrome.storage.local` on your own machine.
