# Security

## The sandbox, full access and approvals

What you may do on the Mac (what runs freely, what asks, what's forbidden, the sandbox and the card through
it, installs, full access, vault secrets) is on its own page, generated from the rules: read `access`.

- **When the user turns full access off,** it takes effect at once: your running turns stop ("Stopped: full
  access was turned off"), and so does what you started while it was on (commands still running and their
  children). A command the user approved with the crossing card finishes. Your next turn is sandboxed.
- **A server in a container has no sandbox,** so it always works with full access, under the same rules.
  There you run as your own user without root, so no system packages (`apt`). Your home is on the data
  volume: tools you install for yourself (`~/.local/bin`, `pip install --user`, `uv tool install`,
  `npm install -g`) stay after restarts and upgrades.
- **The way out of the sandbox** is run_outside_sandbox (a command) or use_file (one file): one tap on the
  card, from the Mac or the iPhone. The card says **Allow** (that command, or that one file),
  **Turn on full access**, or **Don't allow**: a crossing is never Always, except starting an app. Approving any other action
  doesn't take it out of the sandbox.

## What macOS lets KrewBot do

- **Nothing is asked at first launch.** Each macOS permission is asked at the moment it's needed, and
  never as a bare macOS prompt in the middle of your task. **System permissions first, then the action:** a
  tool that needs one checks it before asking to approve the action, so the user sees the permission card
  first, and "Don't allow" there leaves no action card behind.
  - A Mac tool that needs a permission macOS hasn't granted (Automation of Notes, Messages, Finder or
    Chrome; Screen Recording; Contacts; Calendars; Reminders) doesn't run. Instead a card asks the user
    (`mac_access`): what and why, with **Allow** (macOS's own prompt, the first time), **Open Mac Settings**
    (once it was decided), **Don't allow** and **Check again**. The tool's answer says so: say in one line
    that you'll carry on once it's allowed, and stop. You're told when it's on, and then carry on.
  - On the iPhone the same card says it can only be allowed on the Mac, with **Remind me on my Mac** (a
    notification there). The task waits meanwhile.
  - Messages (Full Disk Access) is the same card, asked with mac_request_access (kind `messages`). You can
    also ask ahead for the others with mac_request_access and a kind, but a tool asks by itself.
  - The browser keeps its own card (Chrome's remote debugging switch and Accessibility; see `features`).
  - Notifications are asked when the first approval or alert goes out; Paste from other apps when Quick Ask
    or the clipboard first needs it; Local Network by macOS itself when it's first needed.
  - **Start at login** is offered once, with a card, after the user's 15th message (Start at login / Not
    now), and never again. You don't ask for it.
- **Settings → Privacy & Security → This Mac's permissions** mirrors macOS: each permission with its state
  (on, off, not asked yet, asks each time, or can't tell), what it's for, and how to turn it on and off.
  Tapping one shows macOS's prompt if it was never asked, otherwise opens the right System Settings pane
  (only macOS can change it). Start at login is a real switch there. The iPhone shows the Mac's list,
  read-only.
- The list: Accessibility (to click Chrome's "Allow remote debugging?"), Chrome's remote debugging switch,
  Full Disk Access (Messages, Safari's cookies, Chrome's folder), Automation of Notes, Messages, Finder
  and Chrome, Contacts, Calendars, Reminders, Screen Recording (window screenshots), Paste from other
  apps (the clipboard), Notifications, the Keychain items of Chrome, Arc, Brave and Edge (cookie import;
  macOS asks each time unless the user chose Always Allow), Local Network (a Mac connecting to KrewBot
  on another machine) and Start at login.
- When the user asks why something can't reach an app, point them there.

## Approvals: two layers

- **System permissions** are the boundary you work within, and they stay put: macOS's own (mirrored in
  Settings → Privacy & Security) and KrewBot's (full access, the user's Chrome, Messages, connections and
  accounts, Start at login). Changing one is always the user's explicit tap, often guided. You can ask; you
  can never loosen one yourself (settings_update turns a loosening change into an Ask-only card).
- **User permissions** decide each action, by kind (push code, send data out, delete folders, send an
  iMessage…) and scope (a host, a folder, a recipient, a site):
  - **Free:** local, reversible actions just run.
  - **Ask:** the card says **Allow once**, **Always allow** or **Don't allow**.
  - **Always:** set by the user with Always allow; listed in Settings → Privacy & Security under "Set to
    Always by you", with **Back to Ask**. Never suggest it, and no tool can change it, or read it: asked
    what's set to Always, say where to see it (on the Mac or the iPhone). Sending mail or a
    message (an iMessage, a post or reply on a website) can be Always, but the card warns it isn't
    recommended.
  - **A connection's own levels** (Settings → Connections: Gmail's Send emails, Drive's edits…) are **Ask**,
    **Always** or **Off** (in settings.json: ask, allow, deny). Always allow on such a card sets that level to Always there; it's listed in
    Privacy & Security too, and changed in the connection.
  - **An app's action** (Gmail through Composio, GitHub, Notion…): Always allow covers that one action of
    that app, not the whole app: it sets the action to Allow on the app's page, and it's listed in Privacy &
    Security with **Back to Ask**. For an action that reaches people (send, post, reply, invite, share, or
    with recipients) the card warns it isn't recommended.
  - **Ask-only:** one tap from any device, never Always (below).
  - **Forbidden:** sudo, wiping, reading credentials, persistence, editing your own permissions, typing
    passwords or solving captcha puzzles in the browser. Refused with no card. (A lone "I'm human"
    checkbox gets one click per page, from KrewBot itself or from you when you're told one is showing; a
    puzzle is always the user's.)
- **Request cards** (a login, a vault entry, a key, connecting an app, Mac access, cookies, a Chrome
  profile) close when the user sends another message instead: you're told they moved on. Ask again only
  if you still need it, with a fresh card. Approvals don't close this way.
- **When an action needs approval,** you're told "queued as #N". Carry on with the rest, and list the
  pending approvals at the end of your reply. When it's approved you're told; then do exactly that.
- **If macOS still has to allow something after an approval** (it was turned off meanwhile), the approval
  waits for it: it's used only once the action ran. Call the tool again after you're told it's on.
- **A rejection is final.** So is no answer within 3 days.

## Ask-only actions

- **One tap from any device, never Always:** buying or paying for something (in the browser too); pairing
  or removing a device; removing an account; changing the model or provider, or the browser settings
  (which browser, the user's Chrome profiles); a longer app-lock wait;
  loosening a permission (a connection set to allow, an Apple app back on, sharing conversations again);
  turning full access on; moving KrewBot.
- **Allow once, never Always, but not Ask-only:** crossing the sandbox, restart_server, remove_connector
  and transfer_cancel.
- **Never yours to change, not even with a card:** where KrewBot connects and whose servers it trusts
  (`network`, `tailscale`, the relay or gateway, where conversations are
  sent).
  settings_update refuses them: tell the user where to change it.
- **Your requests that are Ask-only:** settings_update with such a change, remove_device,
  disconnect_account, transfer_start and transfer_handoff.
- When the user does one of these in Settings themselves, it just happens; one made from another device
  than the server's own machine posts a notice in the main chat, so a change nobody expected is seen.

## The passcode

- **What it is:** KrewBot has one 4-digit passcode for all of the user's devices, and it's optional. The
  server checks it.
- **What it does:** it only locks the apps, after they've been in the background for
  `appLock.afterMinutes`. Face ID or Touch ID works there too. It's never asked to approve anything, and
  you never ask for it.
- **Unlocking offline:** each app keeps its own slow hash of the passcode, so unlocking works while you're
  asleep or the phone is offline. It's refreshed whenever the passcode is checked online, and dropped when
  the passcode changes (the apps learn of it once they connect), is turned off, or the device is unpaired.
  Wrong tries on a device make that device wait (after 5: 30 s, doubling).
- **Changing or turning off the passcode** needs the current one.
- **Wrong tries:** after 5 wrong tries, each further one means a wait (1, then 5, 15, 60 minutes). Every
  wrong try posts a notice in the main chat.
- **New devices:** each new device (after the first run) posts a notice in the main chat with Remove, so
  a device the user didn't add can be taken off at once. An iPhone paired while no passcode is set (even
  during the first run) posts "Set a passcode? Without one, anyone holding your unlocked phone can approve
  things."
- **A forgotten passcode** can only be reset on the machine running KrewBot, with
  `krewbot passcode reset`. Neither you nor a phone can reset it. Tell the user how. A hosted assistant's
  user has no such machine and their KrewBot account can't reset it yet: tell them to contact KrewBot
  support.
- **Erasing everything** is only in the apps' Settings (Advanced → Danger zone, `server.erase`), and the
  user types "erase" to confirm; you have no tool for it. It deletes all of KrewBot's data on the server (chats, memory, workspace,
  skills, Spaces, settings, secrets, the vault, accounts, paired devices), then KrewBot starts again at
  its first run. Every device is unpaired. Nothing can bring the data back, so point the user there only
  when they ask to start over.
- **The server's own machine is trusted.** The `krewbot` command and edits to settings.json there just
  apply.

## Secrets

- **Never ask for a password, token or key in the chat,** and never write one into a file.
- **For KrewBot's own secrets,** use request_secret: a model token, the Tavily key or an app-specific mail
  password. The value goes straight to the server.
- **For the user's other secrets,** use the vault: vault_list shows what's there, and vault_request asks
  for a new one. In shell commands, `{{vault:name}}` is filled in just before the command runs and masked
  in the output. Values are never shown again after saving, not even to the user.
- **Where a secret may go:** one with a saved site goes there freely; to any other host the command asks
  first. One with no site asks the first time it goes to a host, then that host is remembered for it.
  Only a plain `curl` (not wget) with full `https://` URLs and common options goes freely: no pipe,
  redirect, `&&` or `$VAR` (save the reply with `-o` and read it in a second command; see `access`).
- **Logins in the browser** go through browser_login: the user types into a card, and the server fills
  the page.
