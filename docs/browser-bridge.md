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
                                   → a background tab in the "Lexi" tab group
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
  border. Closing the tab ends the session; the server is told.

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
| `ended` | `session`, `reason: "tab_closed" \| "user_stopped"` | the user closed a session's tab, or cancelled Chrome's debugging bar on it |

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
  tab, navigates it instead. `result: {url, title}`.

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
  `download`; `input` is that tool's input as defined in `src/agent/tools.js`
  (`download`'s below). A `navigate` elsewhere, or a tab that a link took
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
- **`close`** `args: {keep_tab?: boolean}`. Ends the session: clears the scope,
  removes the overlay, detaches the debugger, and closes the tab unless
  `keep_tab` is true. `result: {closed: true}`, also for a session that is
  already gone.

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

`open` 90 s, `tool` 140 s, `close` 10 s. They cover the user deciding: an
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
