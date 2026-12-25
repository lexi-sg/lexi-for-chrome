# Changelog

## 1.4.1

- Lexi chat works in the tab you are on when it shows nothing you would miss (a new tab, Lexi's "Connected!" sign-in page), and reuses a tab it opened earlier instead of opening a new one for every site.
- Links in Lexi's answers in the side panel open when clicked: in the current tab when it is not in use, else in a new tab next to it (Ctrl/Cmd-click or middle-click: in the background).
- On a CAPTCHA or a sign-in, Lexi chat can hand the tab to you with a short note on the page, and carries on by itself once you are through (bridge tools `focus_tab` and `wait_for_user`).
- The waiting note stays out of your way: it fades when the pointer comes near it, moves to the bottom of the page when it would cover the CAPTCHA or the box you are typing in, and keeps the reason to two lines (shorter still in a narrow window).
- A page address that Lexi writes as code in an answer is a link too, and long addresses show as a short "site/path" label (the full address shows on hover).

## 1.4.0

- PDF reading, selections, long documents, reconnect, sources, tables and the context line in the side panel.
