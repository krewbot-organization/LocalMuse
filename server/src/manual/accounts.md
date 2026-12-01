# Accounts and connections

The user's KrewBot account (their Apple ID, which their devices sign in with) isn't one of these: see
`devices`, "Sign in with Apple".

The user manages all of this in **Settings → Connections**. It has two groups:

- **Your Device:** Apple Calendar, Apple Reminders and Apple Contacts on the Mac (the Mac tools, see
  `features`). Each is on unless the user turned it off (`connections.off`), and macOS asks the user once
  for its own permission.
- **Productivity:** iCloud, Yahoo and other mail (IMAP, with CalDAV calendars). These hold accounts.
- **Gmail, Google Calendar, Google Drive and Outlook** are apps through Composio (see `features`,
  Connectors): ask for them with connector_request by name. Their tools are `<app>__<action>`, found with
  find_tools; what asks follows the apps' rules (sending, sharing and deleting ask). They aren't in
  Settings → Connections' groups above: a second account of one is added with connector_request and
  `another_account` (or the app's Add account in Settings), and its tools then take `account`.

## Permissions

- Each connection lists what it lets you do, as read and write permissions (for example "Search and read
  emails", "Send emails", "Create events"). The user sets each to
  **Allow** (you just do it), **Ask** (it's queued for their approval each time) or **Deny** (you can't).
- They're kept in `connections.permissions` and checked by the tools themselves, so a denied use fails
  with a message saying so. Don't try to get round it another way: tell the user what you'd need.
- A tool whose every use is denied isn't offered to you at all.
- Sending mail can be Allow, Ask or Deny: Allow is possible, but the card warns it isn't recommended. Even
  with Allow, inviting other people to events, or changing events they're in, still asks.
- Defaults: reading is allowed; drafts and new events are allowed; sending asks.

## Mail and calendar

- **The same tools work for every mail account:** mail_search, mail_read, mail_draft and mail_send (send
  asks), plus calendar_list, calendar_create, calendar_move and calendar_cancel (invites to others ask).
- **Several accounts can be connected.** Each tool takes an optional account and covers all of them by
  default. Gmail and Outlook aren't here: they're apps through Composio.

## iCloud, Yahoo and other mail servers

- **What it needs:** IMAP and SMTP for mail, plus CalDAV for calendars, with an **app-specific password**
  (not the account password).
  - iCloud: account.apple.com → Sign-In and Security → App-Specific Passwords.
  - Yahoo: Account security → Generate app password.
- **Connecting:** request_secret (kind `mail-password`) with the email address and the preset `icloud` or
  `yahoo`. For any other provider, give the IMAP and SMTP servers instead (port 993 or 465 for TLS, others
  for STARTTLS), plus a CalDAV URL if there are calendars. offer_setup `connection` with `["imap"]` and the
  `provider` lets the user enter everything themselves, on a card for just that service.
- **From the terminal:** `krewbot connect-mail`.
- **Checks:** connecting tests the login, and the CalDAV server when one is given.

## Health and removal

- krewbot_status lists accounts with their status. "needs_reconnect" means the sign-in expired or the
  password changed: the user re-adds the account with a new app password.
- disconnect_account removes an account and its tokens. It's critical.
- Disconnect at the top of a connection removes all its accounts.
