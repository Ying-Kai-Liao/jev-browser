---
name: jev-login
description: Set up or check the logins of the jev-browser session, so later browser tasks don't hit sign-in walls. Use when the user says /jev-login, asks to log in to their sites in the browser, to add or remove a site from their login list, or to see which logins have expired. Needs the jev-browser tools with a visible window and a persistent profile.
---

# Logging the jev-browser session in to the user's sites

The user signs in themselves, in the jev-browser window. You never see or type their passwords,
and Jev only answers "is someone signed in?". With a persistent profile the logins last across
restarts, until the site expires them.

## The site list

`~/.jev-browser/sites.json`, an array of `{ "name": "...", "url": "..." }`. `url` is a page that
shows a sign-in wall when signed out and the account when signed in (a home page or inbox, not
the sign-in form). If the file is missing, create it with:

```json
[
  { "name": "Instagram", "url": "https://www.instagram.com/" },
  { "name": "Gmail", "url": "https://mail.google.com/" },
  { "name": "GitHub", "url": "https://github.com/" }
]
```

To add or remove a site, edit the file and show the user the new list.

## `/jev-login` (set up)

1. Read the list. Tell the user, in one line, that the browser window will open each site and
   they should switch to it.
2. For each site, one at a time: `browser_login(url)`.
   - `already_logged_in` → note it, next site.
   - `logged_in` → note it, next site.
   - `timeout` → ask the user whether to keep waiting (call `browser_login()` with no url),
     skip the site, or stop.
   - `needs_headed` → stop. jev-browser needs `JEV_BROWSER_HEADED=1` and
     `JEV_BROWSER_PROFILE` (plugin settings: "Show the browser window" and a browser profile),
     then a reconnect (`/mcp`).
3. Finish with a short table: site, result.

## `/jev-login status` (check only)

For each site, `browser_open(url)` and then `browser_check("Is someone signed in to this site?
Yes if the page shows a signed-in view such as a feed, inbox, dashboard or account menu; no if
it shows a sign-in form or sign-in wall.")`. ≥0.85 is signed in, ≤0.15 is signed out; anything
in between, look with `browser_snapshot(interactive: true)`. Report a table and offer
`/jev-login` for the signed-out ones. Don't open a sign-in flow in status mode.

## Rules

- Never ask for a password, 2FA code or recovery code in chat, and never put one in `values`.
  If the user pastes one anyway, don't use it, and suggest they change it.
- Leave CAPTCHAs and "is this you?" prompts to the user. Don't click through them.
- Once a site is signed in, Jev reads its pages (feeds, inboxes) to make decisions, and that
  content goes to the TypeSafe API. Passwords are redacted, page content is not. Say this once
  when a site with private content is added.
- One process at a time: Chrome locks the profile while it is open. If the browser fails to
  start with a profile-lock error, another jev-browser (or Chrome) is using that profile.
