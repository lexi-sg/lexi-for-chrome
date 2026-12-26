# Browser bridge: Lexi chat drives the user's Chrome

Lexi's chat agent runs on the server. The bridge lets it use a tab in the
user's own Chrome, through this extension, once the user lets it, on any
website, the way an agent extension does: Chrome asks the user before Lexi
chat uses a site it hasn't used before, and before anything that changes a
page. The first use is SCC Online and Manupatra, to pin a judgment's reporter
citation, page and paragraph. A cloud browser can't do this: it doesn't have
the user's subscription logins, and firm subscriptions are often tied to the
office's IP.

A task typed in the side panel runs the same way: the panel sends the user's
words to Lexi chat (`POST /llm/chat`) with the open page as context, Lexi
decides whether the task needs the browser, and the panel offers the switch
below when it is off. The extension has no agent loop of its own. The panel
sends the open tab's id with the page, so a task on that page ("open the
second result", "fill in this form") runs in that tab, not a new one
(`open` with `tab_id`, below).

```
web chat → POST /api/chat (Deep Agents turn, any worker)
              │ browser tool call
              ▼
            Redis: command to the user's connection, result back to the tool
              ▲
              │ whichever worker holds the socket
   wss /api/extension/bridge/ws ⇄ extension service worker
                                   → ask the user in Chrome (a new site; not in Auto)
                                   → execTool (policy, run scope, denylist)
                                   → a tab: a spare Lexi tab, the user's idle tab,
                                     or a new background tab in the "Lexi" group
```

## What the user controls

- **The switch.** Options → "Lexi chat in this browser" → "Let Lexi chat use
  this browser". Turning it on asks Chrome for host access to all sites (a
  remote run has no click to grant `activeTab`). The bridge connects only
  while the user is signed in, the switch is on and Chrome still grants that
  access. Turning it off closes the connection.
- **The mode.** Under the side panel's message box, and in Options:
  - **Ask once per site** (the default). One yes to a site covers everything
    Lexi does there: submitting, sending, uploading, downloading, paying,
    deleting.
  - **Auto.** Nothing is asked, on any site. A download may be redirected to
    another site. The "Never" list below still holds, and programs and
    scripts are still refused. Sites used in Auto don't join the list.
    Switching Auto on answers the question on screen; switching it off makes
    open sessions ask about any site that isn't on the list.

  Only the user can change it, in Lexi's own pages: no command sets it.
- **Sites it can use without asking.** A list under the switch: SCC Online
  and Manupatra (off until ticked), plus every site the user picked "Always
  allow" for. Any other site is asked about first.
- **Asks in the side panel.** The question shows as a card in the panel's
  chat; with no panel open, a small Lexi window pops up instead (a panel
  closed mid-question moves it there):
  - before a session uses a site that isn't on the list (when it opens it,
    navigates to it, or finds its tab there after a link): "Always allow"
    (adds the site to the list), "Only this task" or "Don't allow".

  Closing the window, or no answer within 45 s, is a no. One question at a
  time; later ones wait their turn, and one an earlier "Always allow"
  already covers isn't asked. Only the side panel, or the ask page in its
  own window, can answer.
- **Run scope.** A session's tab is scoped to the sites the user let it use.
  Everything outside them is asked about, navigation included (in Auto it is
  let through).
- **Never.** Lexi's denylist (payment, checkout and credential pages) is
  refused outright, as are password and payment fields. Stored "always
  allow" grants from earlier versions do not apply to remote sessions.
- **Visible.** The tab sits in a green "Lexi" tab group with the red acting
  border (the user's own tab, when Lexi works in it, gets the border but stays
  where it is). Closing the tab ends the session; the server is told.
- **Few tabs.** A new session reuses a tab before it opens one: a tab Lexi
  opened earlier that no session holds now, else the user's active tab when
  it shows nothing they would miss (see `open`).
- **Their turn.** On a CAPTCHA or a sign-in, chat can hand the tab to the user
  (`wait_for_user`): it comes to the front with a banner saying what to do,
  Lexi does nothing there, and it carries on once they are through.

## Auth

1. `POST {api_base}/api/extension/bridge/ticket` with
   `Authorization: Bearer lexiext_…` → `200 {"ticket": "<opaque>", "expires_in": 60}`.
   401 means the extension token is invalid, expired or revoked.
2. Open `wss://{api_host}/api/extension/bridge/ws?ticket=<ticket>`. The ticket
   is single-use and expires after 60 s. A bad ticket closes the socket with
   code 4401.

## Messages

JSON text frames. Unknown fields are ignored; unknown `type`s are ignored.

### Extension → server

| type | fields | when |
|---|---|---|
| `hello` | `protocol: 1`, `extension_version`, `sites: string[]`, `any_site: true` | first frame after open |
| `sites` | `sites: string[]`, `any_site: true` | the user's list changed |
| `ping` | — | every 20 s (also keeps the MV3 service worker alive) |
| `result` | `id`, `ok: true`, `result` / `ok: false`, `error`, `code` | reply to a `command` |
| `ended` | `session`, `reason: "tab_closed" \| "user_stopped"` | the user closed a session's tab, cancelled Chrome's debugging bar on it, or pressed Stop in the side panel (1.4.2) during an answer that used it. Sent after the next `hello` when the socket was down at the time |

`sites` are the sites the user lets Lexi chat use without asking: bare hosts,
lower-case, no `www.` (`scconline.com`, `manupatrafast.in`). A host covers
its subdomains.

`any_site: true` says the extension asks the user in Chrome about any other
site, so the server may offer browsing on any website. An extension that
doesn't send it (protocol 1 as first shipped) only works on its `sites` and
refuses anything that needs a confirmation.

### Server → extension

| type | fields |
|---|---|
| `welcome` | `connection_id` |
| `pong` | — |
| `command` | `id`, `session`, `op`, `args` |

`connection_id` names this socket. The side panel reads it from the service
worker (`GET_BRIDGE_STATUS`, field `connectionId`) right before each chat
POST, and before the re-POST after a busy (409) wait, and sends it as
`metadata.bridge_connection_id` (a string) on `POST /llm/chat`, so the turn's
browser commands go to the Chrome the user typed in, not to another profile
or machine signed in to the same account that connected later. A reconnect
gets a new id, and the next message carries it. The field is left out when
the user doesn't let Lexi use this browser or the bridge isn't connected; the
server then picks one of the user's connections as before. The server should
treat an id that isn't one of the user's live connections the same way.

`id` is unique per command; `session` is chosen by the server and groups the
commands on one tab. Lexi chat keeps a tab's `session` for the whole
conversation, so a later message goes on in the same tab; it ends when chat
closes it, the user closes the tab, or it goes unused for 5 minutes (below).

### Commands

- **`open`** `args: {url, allowed_hosts?: string[]}`. `url` is an absolute
  http(s) URL; `allowed_hosts` defaults to its host (without `www.`) and must
  cover it. Asks the user about any of `allowed_hosts` not on their list,
  then opens a background tab at `url` in the "Lexi" tab group, scoped to
  `allowed_hosts`, and waits for it to load. If the session already has a
  tab, navigates it instead. `result: {url, title, reused}`.

  A new session (no tab yet, or its tab is gone) does not always open a tab.
  After the ask (a no leaves every tab as it was), it takes, in order:

  1. a **spare Lexi tab**: a tab Lexi opened for an earlier session that no
     live session holds now (that session was closed with `keep_tab`,
     released after 5 idle minutes, stopped by the user, or ended) and that
     still exists; the most recently used one, those in the focused window
     first. It stays in the "Lexi" group. `reused: "lexi_tab"`.
  2. the **user's active tab** in the last-focused normal window, when it is
     not in use: a new tab page, `about:blank`, an empty tab, Lexi's own
     sign-in pages (`/extension/connect` and the rest of `/extension/` on
     app.getlexi.io / staging.getlexi.io), or the extension's settings page.
     The list is in one helper, `src/agent/tab-reuse.js`. The tab is treated
     like an offered tab (`userTab`): not moved into the group, navigated in
     place, shown with the acting border, and never closed by `close` or the
     idle sweep. `reused: "blank_tab"`. Chrome shows the extension a new
     tab's or `about:blank`'s address only with the optional `tabs`
     permission; without it such a tab counts as in use (Lexi's sign-in pages
     are seen either way).
  3. else a new background tab, as above. `reused: null`.

  A tab a live session holds is never taken. `reused` is `null` when the
  session navigated its own tab, and absent from extensions before 1.4.1, so
  the server reads a missing `reused` as `null`. Chat can use it to say it
  went on in the same tab.

  With `tab_id` (an integer), the session works in the user's own tab
  instead: the tab the side panel had open when it sent the message, given
  as `metadata.page_context.tab_id`. Only a tab the panel sent in the last
  30 minutes can be taken, else `blocked`. Asks the user about the site the
  tab is on now if it isn't on their list (`url` and `allowed_hosts` are not
  used), scopes the session to that site, and shows the acting border; the
  tab is not moved or reloaded, and `close` never closes it (`keep_tab` is
  ignored). A tab has one session: opening it again from another session
  lets the earlier one go. `result: {url, title, current_tab: true}`. An
  extension from before `tab_id` ignores it and opens a new tab at `url`,
  without `current_tab`, so the server sends the page's `url` too.
- **`tool`** `args: {name, input}`. Runs one tool on the session's tab.
  `name` is one of `read_page`, `find_text`, `click`, `type_text`,
  `select_option`, `press_key`, `scroll`, `navigate`, `go_back`, `wait_for`,
  `download`, and since 1.4.1 `focus_tab` and `wait_for_user`; `input` is
  that tool's input as defined in `src/agent/tools.js` (`download`'s,
  `focus_tab`'s and `wait_for_user`'s below). An extension before 1.4.1
  answers the last two `bad_request` "Unknown tool: ...": the server falls
  back to telling the user in chat (`hello`'s `extension_version` says which
  it is talking to). A `navigate` elsewhere, or a tab that a link took
  elsewhere, asks about the new site first. Nothing else is asked.
  `result` is the tool's result plus `page: {url, title}` (where the tab is
  after the call).
- **`download`** (a `tool`) `input: {url?}`. Saves a file into the user's
  Chrome Downloads folder with `chrome.downloads`, so it is fetched with
  their cookies: `url` (absolute http(s)), or by default the page the tab
  shows (a PDF open in it). A `url` on a site the session doesn't use yet asks
  about that site first, and a no is `declined`; downloads on a site the user
  allowed aren't asked about. Waits up to
  20 s for the download to finish. `result: {filename, bytes, state, url}`:
  `filename` is the saved file's name without its folder, `bytes` what was
  received, `state` `complete`, or `in_progress` when it is still going
  after 20 s (it carries on in Chrome). Programs and scripts are refused: a
  `url` whose file name is one (`.exe`, `.msi`, `.bat`, `.ps1`, `.js`,
  `.vbs`, `.jar`, `.apk`, `.dmg`, `.sh` and the like) is `blocked` before
  anything is asked; one that only shows itself once Chrome has it (its saved
  name or its MIME type) is cancelled, its file deleted and erased from
  Chrome's list, and the call is `tool_failed`. So is a download that Chrome
  follows through a redirect to a host off the session's sites: it is
  cancelled and erased, never asked about (in Auto, only when that host is on
  the denylist). Both checks keep watching a
  download that is still going after the reply. A download Chrome refuses or
  that fails is `tool_failed`; a `url` (or tab page) that isn't http(s) is
  `bad_request`, asked about nowhere. Needs the `downloads` permission; an
  extension from before it answers `bad_request` "Unknown tool: download".
- **New tabs and dialog boxes.** What a `click`, `press_key` or submitted
  `type_text` would open in a new tab opens in the session's tab instead
  (`src/background/same-tab.js`): Chrome's popup blocker drops most tabs opened
  by a click without a user gesture, and the session has one tab. When the page
  answers the action with a dialog box (alert / confirm), the tab is brought to
  the front and the command waits up to 60 s for the user to answer it, else it
  is `tool_failed` and says so.
- **`focus_tab`** (a `tool`, 1.4.1) `input: {}`. Makes the session's tab the
  active tab of its window and focuses that window. `result: {page}`.
- **`wait_for_user`** (a `tool`, 1.4.1) `input: {timeout_ms?, reason?}`.
  Hands the tab to the user, for a CAPTCHA or a sign-in only they can get
  past: brings it to the front (as `focus_tab`) and shows a banner on the page,
  "Lexi is waiting for you" over `reason` (a short instruction such as "solve
  the CAPTCHA, then press Search"; a default from the page's signal when
  empty) and "Lexi carries on by itself once you are through." The banner and
  the acting border never take a click or a key, and Lexi does nothing on the
  tab meanwhile: any other `tool` call on the session is `tool_failed`.
  The banner comes back on every page the user reaches while it waits. A tab the
  user opens from the page (a link or button to another tab) becomes the
  session's tab, and the wait goes on there; the old one stays open, and the
  session goes back to it when the new one closes during the wait (a pop-up:
  also after it). A pop-up of another site (a sign-in there) is left to the
  user: the session stays on the page that opened it.
  It ends when the user is through, either
  - no blocking signal shows (the `read_page` signals `captcha` / `loginWall`
    with `blocking: true`) AND the page changed since the wait started (it
    loaded again or moved to another URL, or the challenge that showed at the
    start went away), `how: "navigated"` or `"cleared"`; or
  - the user pressed a button or sent a form there and the page's text then
    changed and held still for a second (a result loaded in place, under a
    fresh CAPTCHA), `how: "submitted"`;

  or after `timeout_ms` (default 90000, at most 120000), `how: "timeout"`.
  `result: {done, how, signals, page}`: `done` is false only on the timeout,
  `signals` what the page shows last. The session's idle clock is kept fresh
  meanwhile. The user closing the tab is `tab_closed`; the session closed
  meanwhile is `no_session`. Afterwards the banner goes and the acting border
  comes back.
- **`close`** `args: {keep_tab?: boolean}`. Ends the session: clears the scope,
  removes the overlay, detaches the debugger, and closes the tab unless
  `keep_tab` is true (a Lexi tab kept is a spare the next session reuses).
  `result: {closed: true}`, also for a session that is already gone.

### When the user ends a session (1.4.2)

- **Closing the tab.** The session ends (`ended`, `tab_closed`) and Lexi does
  not open a tab for it again: an `open` or `tool` for that session answers
  `tab_closed` for 2 minutes (`BRIDGE_USER_ENDED_MS`) or until the user sends
  the next message from the side panel. While the side panel answer that was
  running goes on, an `open` of the same site in a new session is
  `tab_closed` too. A tool that was running when the tab closed is `tab_closed`.
- **Stop in the side panel.** Every session the answer started or used (a
  command since the user's send), and any `wait_for_user`, ends at once:
  scope cleared, acting border and waiting card off, debugger detached, the
  tab kept. A question on screen for one of them is withdrawn. The server
  hears `ended` with `user_stopped`; later commands for those sessions answer
  code `user_stopped` until the next message. (The extension cannot tell two
  answers running at once apart: a web chat turn that used the browser in the
  same moment is stopped too.)
- **Leaving the site by a click.** Before `click` on a link to another host,
  `type_text` with `submit`, or `press_key` Enter that sends a form to
  another host, the extension asks about that host (not in Auto); a no is
  `declined` and the tab stays put. After `click`, `press_key`, `type_text`
  and `select_option`, if the tab landed on a host the session may not use (a
  script or redirect), it asks then; a no takes the tab back and is `declined`.

A session nobody uses for 5 minutes is released the same way (tab kept), so a
turn that dies without `close` doesn't leave the tab scoped and bordered.

### Error codes (`result` with `ok: false`)

| code | meaning |
|---|---|
| `declined` | the user said no in Chrome (or closed the ask, or didn't answer); nothing was done |
| `no_session` | `tool` for a session with no tab (never opened, closed, or released) |
| `tab_closed` | the user closed the session's tab |
| `blocked` | the policy blocked it (denylist, a browser-internal page) |
| `bad_request` | unknown op or tool, missing args, a URL that isn't http(s), or `url` outside `allowed_hosts` |
| `tool_failed` | the tool ran and failed (element gone, a password field refused, the page changed while the user was deciding, …); `error` says why |
| `site_not_enabled` | extensions without `any_site` only: the URL or `allowed_hosts` has no host the user switched on |
| `needs_confirmation` | extensions without `any_site` only: the action needs a confirmation they can't ask for |

### Timeouts (server side)

`open` 90 s, `tool` 140 s, `close` 10 s (`wait_for_user` waits at most
120 s, so it answers inside the `tool` timeout). They cover the user deciding: an
ask waits up to 45 s, a `tool` may ask twice (the site, then the action), and
on the extension `wait_for` waits up to 20 s, navigation settles up to 10 s,
a new tab loads up to 30 s and a `download` waits up to 20 s (two asks and
the wait, 110 s, stay under 140 s; a slower download answers `in_progress`).

## Backend routing (lexi-backend)

The socket and the chat turn usually live in different processes, so commands
and results go through Redis, the way chat cancel already does:

- presence per user: which connections are live, their sites, whether they
  ask about other sites (`any_site`), last ping;
- one command channel per connection, subscribed by the worker holding the
  socket before presence lists the connection;
- one result channel per command id, subscribed by the tool before it sends
  the command.

Each SUBSCRIBE is awaited until Redis confirms it: a PUBLISH before then
reaches no one, and on the staging cluster a reply sent 20 ms after an
unconfirmed SUBSCRIBE was lost about a third of the time.
