# Chrome Web Store Listing — Lexi for Chrome

This file is the CWS-ready source of truth for the store listing copy, the
Privacy Practices tab, and the per-permission justifications. Copy the
relevant section into the Developer Dashboard field it's labeled with.

---

## Two-track submission (read first)

We ship the same product in two build tracks. Submit them in this order:

1. **Submit the LITE build first** — `dist/lexi-for-chrome-lite-1.0.0.zip`
   (built by `node scripts/build-lite.mjs`). This is the **chat-only** variant:
   sign in with your Lexi account and get the "see + answer" product (explain
   clauses, flag risky terms, dates, summaries, Screenshot & ask) with **Agent
   Mode compiled out**. Its manifest declares **no `debugger` permission and no
   `tabs` or `<all_urls>` optional permissions** at all, so it stays in the Chrome Web
   Store's **fast automated-review lane**. Get the core product live and in
   users' hands quickly.

2. **Then submit the FULL build as a version update** —
   `dist/lexi-for-chrome-1.0.0.zip` (built by `scripts/package.sh`). This adds
   the off-by-default, per-site **Agent Mode** and therefore declares the
   `debugger` permission at install (Chrome does not allow it as optional)
   plus the `tabs` / `<all_urls>` **optional** permissions. Expect a
   **manual review** because of `debugger`; the per-permission justifications
   further down this file are written for exactly that review.

Both builds share one codebase and the same signed-in account model. The
only differences in the lite build are a baked `AGENT_MODE_AVAILABLE = false`
flag (which removes every agent-mode entry point) and the trimmed manifest —
the store title, description, and all listing copy below apply verbatim to
both. Which ZIP is which:

| ZIP | Build command | Agent Mode | Optional permissions | Review lane |
|---|---|---|---|---|
| `dist/lexi-for-chrome-lite-1.0.0.zip` | `node scripts/build-lite.mjs` | compiled out | none | fast / automated |
| `dist/lexi-for-chrome-1.0.0.zip` | `scripts/package.sh` | included (off by default) | `tabs`, `<all_urls>` (+ `debugger` at install) | manual |

---

## Single purpose statement

> Lexi for Chrome is the Lexi you already use at work, now in a browser side
> panel. Sign in with your Lexi account and ask about the legal document or
> page you're viewing — explain a clause, flag risky terms, extract dates,
> summarize a judgment — answered by the same product pipeline that powers
> the Lexi web app, not a separate tool.

---

## Store title

**Lexi — The AI Operating System for Law**

## Category

Productivity

## Short description (CWS "Summary", 132-char limit)

> Sign in with your Lexi account for AI legal review, drafting & chat on any
> page — the same Lexi, everywhere you work.

## Detailed description

> Lexi for Chrome is the Lexi you already use at work — now living in your
> browser side panel, on whatever legal document you have open: a contract
> sent as a Google Doc, a scroll-forever Terms of Service, a lease, an NDA, a
> court judgment, or an e-filing form.
>
> **SIGN IN, THEN GO:** one click — "Sign in with Lexi" — hands the panel a
> secure session from your existing Lexi account. No API key to find, paste,
> or manage. Your questions run through the same chat pipeline as the Lexi
> web app, and every conversation you start here shows up in your Lexi chat
> history too — pick a thread up on your laptop, finish it from the panel.
>
> **WHAT IT DOES (see + answer):**
> - **Explain this clause** — plain-English, jurisdiction-neutral, jargon
>   defined.
> - **Flag risky terms** — a ranked risk list (auto-renewal, broad
>   indemnity, arbitration/class-waiver, unilateral amendment, liquidated
>   damages) with severity and location.
> - **Key dates & obligations** — a structured, copyable table.
> - **Summarize a judgment or statute** — holding, reasoning, disposition,
>   authorities.
> - **What am I agreeing to?** — a consumer-friendly bottom line before you
>   click "I agree".
> - **Screenshot & ask** — capture a chart, table, or signature block and
>   ask about it.
>
> **GROUNDED BY DESIGN:** the page's extracted text — and, only if you use
> Screenshot & ask, an image of the page — goes to your Lexi account's
> backend to generate the answer, the same way it would if you pasted that
> text into the Lexi web app. It is never sold and never used to train
> models on your data.
>
> **OPTIONAL AGENT MODE:** for power users, Lexi can also take actions in
> the browser (click, type, fill forms) to help with tasks like completing
> a filing. This is OFF by default, must be enabled per-site, shows a clear
> "Lexi is acting" indicator plus Chrome's own debugging banner, and asks
> once before it uses a site, unless you turn on Auto mode. It will never
> enter passwords or card details. Model access
> for Agent Mode follows your Lexi plan's tier, same as the rest of the
> product.
>
> **USAGE:** your extension usage counts against the same plan limits as
> your Lexi web app account — there's no separate free trial to unlock by
> installing the extension, and no separate bill either.
>
> Lexi is built by the team at getlexi.io. Lexi is not a law firm and does
> not provide legal advice; its output is informational only.

## Keywords

legal AI · legal review · contract review · contract analysis · legal
drafting · judgment summary · legal research · law OS / legal operating
system · terms of service · AI legal assistant · clause explainer · risk
flagging · Claude · BYOK · side panel · legal document analysis

---

## Guardrail-integrity statement (CWS Aug-1-2026 rule)

Lexi does not claim, imply, or attempt to bypass, jailbreak, or circumvent
the safety guardrails of any AI service. Chat-mode requests run through
Lexi's own backend using the same product pipeline and provider agreements
as the Lexi web app; Agent Mode calls a dedicated Lexi-operated relay that
forwards to the underlying model provider's standard, documented API. In
both cases the account making the call is Lexi's own, gated by your signed-in
session and plan tier — never a workaround of, or a change to, the
underlying model's own behavior. Agent Mode's confirmation gates and
hard-blocked action list (below) are *additional* restrictions layered on
top.

---

## Data disclosure (prominent, user-facing — also shown in-product on the
## sign-in/onboarding page)

> **What data is sent, when, and to whom.**
>
> Lexi for Chrome requires signing in with your Lexi account (the same
> account you'd use at app.getlexi.io). Once signed in:
>
> - When you ask Lexi a question, the current page's extracted text — and,
>   only if you use the "Screenshot & ask" action, a downscaled image of the
>   page — is sent to Lexi's backend under your account. Lexi's backend runs
>   the same pipeline that powers the Lexi web app and forwards the
>   necessary model calls to our AI providers to generate the answer.
> - Conversations you start in the extension are saved to your Lexi account
>   — the same chat history the web app shows — so they carry over between
>   the two. This is intentional: it's the same Lexi, not a separate,
>   disposable tool.
> - If you enable the optional Agent Mode on a specific site, the same kind
>   of perception data (page text, the interactive-element index, and
>   occasionally a screenshot) is sent through Lexi's backend to decide what
>   action to take next; the action itself (a click, a keystroke, a scroll)
>   is executed locally in your browser and never leaves your machine.
>
> Your signed-in session is a single-purpose, revocable extension token —
> not your password — stored only in `chrome.storage.local` on your device.
> You can end it any time from the panel ("Sign out") or remotely from
> app.getlexi.io/account ("Connected extensions"); either kills the session
> instantly.
>
> Lexi does not run third-party analytics, ad-tech, or tracking SDKs. Using
> the extension records the same account-level usage (turns/tokens used
> against your plan) the web app already meters — visible to you in the
> panel's account chip — never sold, never used to train models.

---

## Agent Mode — off by default, per-site opt-in (data-use relevant excerpt)

> Agent Mode (the ability for Lexi to click, type, or navigate on your
> behalf) is **off by default on every site**. To use it, you must
> explicitly click "Enable agent actions on this site" for that specific
> site, which asks Chrome for access to that site. Lexi only attaches
> Chrome's debugger to a tab on a site you enabled, and only for the task. While active, Chrome's own unsuppressable "this extension is
> debugging this browser" banner stays visible for the entire duration —
> this is deliberately embraced as the primary transparency signal — and
> Lexi additionally shows its own red "Lexi is acting — `<intent>`" bar
> with a persistent Stop button, plus a pulsing red border drawn on the
> page itself. Lexi asks you once before it uses a site; your yes covers
> everything it does there: submitting forms, sending messages, uploading,
> downloading, making a payment or deleting something. If you turn on Auto
> mode (off by default), Lexi uses any site and does all of these without
> asking. Typing into password or payment-card fields is hard-blocked in
> every mode, Auto included. Revoking a site's grant (from the options page) is
> immediate and also removes the associated Chrome permission if no other
> site still needs it.

---

## Trust signal — published attack-success-rate

> Like other AI browser agents, Lexi is exposed to prompt-injection attempts
> hidden in page content (e.g., invisible text instructing the model to
> "ignore previous instructions"). Lexi treats all page-derived content as
> untrusted data (wrapped and never followed as instructions) and screens
> for known injection patterns on the way in and scans its own output for
> leaked injected instructions on the way out. We publish a
> prompt-injection attack-success-rate measured against our own red-team
> evaluation harness as an ongoing trust signal, and treat this as
> mitigation, not elimination — Agent Mode should be treated as a beta
> capability and used with the confirmation gates on.

---

## Permissions — Privacy Practices tab justifications

Use these strings verbatim in the Developer Dashboard's per-permission
justification fields.

### Required permissions

**`sidePanel`**
> The entire product is a side-panel chat UI; this key hosts sidepanel.html.

**`activeTab`**
> Grants temporary, user-gesture-scoped access to only the tab the user is
> actively viewing so Lexi can extract that page's text to answer legal
> questions — no persistent all-sites access. This keeps the base extension
> in the Chrome Web Store fast-review lane.

**`scripting`**
> Injects the read-only text/element extraction content scripts into the
> active tab on user action (clicking a quick action or the toolbar icon)
> to read the page the user asked about. Never injected in the background.

**`storage`**
> Stores the user's signed-in Lexi session token (`chrome.storage.local`
> with `setAccessLevel TRUSTED_CONTEXTS` so content scripts can never read
> it), account info, model/approval-mode preferences, and per-site
> agent-mode grants. Nothing is sent anywhere except to Lexi's own backend
> under that account.

**`alarms`**
> A 30s keepalive ping so the service worker survives a multi-step agent
> task; also powers optional scheduled re-checks. No background network
> activity.

**`tabGroups`** (full build only)
> Puts the tab Lexi works in, when the user has let Lexi chat use their
> browser (off by default) and chat looks something up for them (e.g. a
> judgment on SCC Online or Manupatra), into a labelled "Lexi" tab group, so
> the user can always see which tab Lexi is using. Lexi never groups or
> reads the user's other tabs.

**`offscreen`** (full build only)
> When Lexi chat, using the user's browser, is asked to read a PDF (a court
> cause list or judgment open in Chrome's PDF viewer), a hidden extension page
> extracts its text with the bundled pdf.js, the same reader the side panel
> uses. The PDF never leaves the browser for this step; nothing is loaded
> from the network.

**Host permission `https://api.getlexi.io/*`**
> Sends the signed-in user's page content (and, for Screenshot & ask, a
> screenshot) plus their Lexi session token to Lexi's own backend, which
> runs the same product pipeline as the Lexi web app to generate the
> answer and to relay Agent Mode's model calls.

### `debugger` (declared at install; used only on sites the user enables)

**`debugger`**
> Declared at install because Chrome does not allow `debugger` as an
> optional permission. Lexi attaches it only to a tab on a site where the
> user explicitly clicked "Enable agent actions on this site", and only
> while a task they started is running. Uses the Chrome DevTools Protocol to
> send trusted click/type/scroll events so Lexi can help complete tasks
> like filling a court e-filing form. Chrome's visible debugging infobar
> stays up the entire time as the transparency signal; the session is
> detached immediately after each task. Off by default, per-site,
> revocable.

### Optional permissions (requested just-in-time, never at install)

**`tabs`**
> OPTIONAL, requested only for the 'Compare with the other tab' feature so
> Lexi can read the title/URL of the user's other open tab to compare two
> contract drafts.

**Optional host permission `<all_urls>`**
> OPTIONAL, requested for the site only when the user enables
> agent actions on a site outside `activeTab` scope, so the agent can act
> across a multi-page legal portal flow the user initiated. Also requested
> when the user turns on "Let Lexi chat use this browser" (off by default),
> so Lexi chat can read pages such as judgments through the user's own
> subscriptions. Even then, Chrome shows the user a Lexi window asking
> before chat uses any site that isn't on the user's own list, unless the
> user turned on Auto mode.

### Cross-origin messaging

**`externally_connectable` → `https://app.getlexi.io/extension/connect`**
> Lets the one-click "Sign in with Lexi" flow hand the extension a session
> token from a page the user opened themselves on their own Lexi account
> (app.getlexi.io) — no copy/pasting of credentials, no third-party site
> can reach this channel.

---

## Privacy Practices tab — quick-answer checklist

| CWS question | Answer |
|---|---|
| Does this item collect or use personal data? | Yes. Signing in shares your Lexi account identity (email) with the extension, and the page content/screenshots you choose to ask about are sent to Lexi's own backend under that account to generate answers or drive an agent action you requested. |
| Is data sold to third parties? | No. |
| Is data used for purposes unrelated to the item's core functionality? | No. Page content/screenshots are used only to answer the user's question or perform the user-requested agent action; account usage is recorded only to enforce the user's existing plan limits. Never sold, never used to train models. |
| Is data used to determine creditworthiness or for lending purposes? | No. |
| Certify compliance with the Developer Program Policies | Yes — no remote code execution beyond the declared Lexi/Anthropic API hosts, no obfuscated code, single narrow purpose, minimal permissions requested (optional ones just-in-time), no guardrail-bypass claims. |

---

## Support / links

- Homepage: https://getlexi.io
- Privacy policy: see [`PRIVACY.md`](./PRIVACY.md) in this repository (link
  to its hosted/raw URL from the Developer Dashboard's Privacy Policy URL
  field once published).
- Manage or revoke a signed-in extension any time: app.getlexi.io/account →
  "Connected extensions."
- Support contact: via getlexi.io.
