# Changelog

## 1.5.0

- Every permission Lexi needs, access to all sites and `tabs` included, is granted at install. The "Turn on" offers in the side panel and the "Let Lexi chat use this browser" switch in Settings are gone: signed in, Lexi chat can always use this browser. It still asks once per site, unless Auto is on.
- A task started on an empty new tab runs in that tab. Lexi uses the tab you are on, when it is empty, before a tab it opened earlier.
- The side panel shows nothing about the page any more. Gone: the line above the message box ("Reading …", "Little text on this page", "Can't read this page", "Partial: read n%") with its popover and "Don't send this page", the "With this page" / "Page not shared" line under a sent message, the "Lexi couldn't read this tab" card, "This answer can't use your browser", the hint beside the approval mode, and the connection status line in Settings. Lexi mentions a page it can't read only when the question is about that page.
- Screenshot & ask is cancelled with Escape or by clicking it again. On a tab Chrome won't let Lexi capture, the question goes without the screenshot.
- Lexi no longer gets stuck on a page whose button opens the next one in a new tab (`target="_blank"`, `window.open`), such as a home page with a CAPTCHA you can go past. Chrome blocked that new tab or Lexi stayed behind on the old one; now the page opens in the tab Lexi is in.
- Lexi sees buttons that are plain page elements with a click listener, and picture links by the picture's label.
- When a click brings up a dialog box ("You are leaving this site"), Lexi brings the tab to the front for you to answer it and then goes on, instead of hanging.
- While Lexi waits for you on a CAPTCHA, a link you open from that page in a new tab is where it goes on. A sign-in pop-up of another site stays yours, and Lexi goes on in the page behind it.
- In Auto mode, a click's reply names the page it led to, not the one it left.

## 1.4.3

- When Chrome has downloaded a new version of Lexi, the toolbar icon shows a dot and the side panel shows "Update ready" with a Restart Lexi button. Lexi does not restart while it is working, and the text in your message box is still there when you open the panel again. Left alone, the update installs once no Lexi page is open and no browser session is held.

## 1.4.2

- Stop in the side panel now also stops Lexi in the browser: the sessions that answer used end at once (scope cleared, the acting border and any waiting card off, debugger detached, the tab kept), a question on screen for them is withdrawn, and the server is told (`ended`, reason `user_stopped`). Later commands for them answer `user_stopped` until the next message.
- Closing Lexi's tab ends that session for good: the server hears `tab_closed` (also when the socket was down at the time), and Lexi does not open a tab for that session again for 2 minutes or until the next message; during the same side panel answer it does not reopen that site in another session either. A tool that was running when the tab closed says `tab_closed`.
- A click on a link to another site, or Enter / a submit that sends a form there, asks about that site before it runs; a no leaves the tab where it was. When a script moves the tab somewhere not allowed, Lexi asks as soon as it lands and a no takes the tab back.
- Signed out, the side panel shows only the sign-in screen: no composer, quick actions or Send.
- An open Settings page follows the browser switch when it is turned on from the side panel.
- Escape closes the +more menu and gives focus back to its button.

## 1.4.1

- Lexi chat works in the tab you are on when it shows nothing you would miss (a new tab, Lexi's "Connected!" sign-in page), and reuses a tab it opened earlier instead of opening a new one for every site.
- Links in Lexi's answers in the side panel open when clicked: in the current tab when it is not in use, else in a new tab next to it (Ctrl/Cmd-click or middle-click: in the background).
- On a CAPTCHA or a sign-in, Lexi chat can hand the tab to you with a short note on the page, and carries on by itself once you are through (bridge tools `focus_tab` and `wait_for_user`).
- The waiting note stays out of your way: it fades when the pointer comes near it, moves to the bottom of the page when it would cover the CAPTCHA or the box you are typing in, and keeps the reason to two lines (shorter still in a narrow window).
- A page address that Lexi writes as code in an answer is a link too, and long addresses show as a short "site/path" label (the full address shows on hover).

## 1.4.0

- PDF reading, selections, long documents, reconnect, sources, tables and the context line in the side panel.
