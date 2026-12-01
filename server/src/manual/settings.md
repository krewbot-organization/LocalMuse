# Settings

Every choice the user makes lives in one file, settings.json, in KrewBot's private data folder:

- on a Mac: `~/Library/Application Support/KrewBot/settings.json`;
- in Docker: `/data/settings.json`;
- run directly on Linux (for development): `~/.local/share/krewbot/settings.json` (`$XDG_DATA_HOME/krewbot`).

Secrets are never in it, and neither are records (accounts, which connections they're in, paired devices,
connectors themselves).

## How you change it

- **settings_get** shows the file with the defaults filled in, and what each key does.
- **settings_update** changes it. `change` holds only the sections to change. Objects merge one level
  deep, arrays replace, and `null` resets a key to its default.
- Each change shows a card in the chat.
- **Ordinary changes apply right away**, and the card has Undo.
- **Changes that touch security or loosen a permission are an Ask-only card** (one tap, from any device;
  no Undo from the card): turning full access on, the model or provider, anything under `browser` (which
  browser, the user's Chrome profiles), a longer app-lock wait, a
  connection permission or an app's action set to allow (or out of deny), apps asking less, an Apple app turned back on, and sharing
  conversations again. You can never loosen a permission yourself.
- **Refused, with no card:** anything under `network` or `tailscale`, the relay, cloud or gateway,
  `telemetry.url` and `telemetry.metrics`. Only the user changes where KrewBot connects (Settings, or settings.json).
- You can't reach the file with your file tools, on purpose: it controls the sandbox.

The apps' Settings screens write the same file. So does a person or an agent editing it on the server,
and the server applies a valid edit within a second. An invalid edit is refused, and the last good
settings stay in effect: krewbot_status shows that the file is invalid. When a critical setting is
changed by editing the file, every device gets a notice.

## The keys

- **assistantName:** your name. The user can rename you; the default is "KrewBot".
- **user.name:** what you call the user. The apps greet them with it. When they tell you their name or
  what to call them, set it.
- **appearance.theme:** the apps' look: `system` (the default, following the device), `light` or `dark`.
- **appearance.avatarColor:** the glow of your face in the apps: `coral` (the default), `ocean`,
  `forest`, `sunset`, `lilac` or `mono`. The user can ask you to change it.
- **model.provider**, **model.model**, **model.fastModel:**
  - `provider` is one of `claude-subscription`, `chatgpt-subscription`, `anthropic`, `openai`, `openrouter`,
    `google` or `opencode-free` (OpenCode's free models: no account and no token; web search needs the
    Tavily key).
  - A Claude or ChatGPT plan is connected with "Sign in with Claude" or "Sign in with ChatGPT" in
    Settings → Model: point the user there. A ChatGPT plan has no token; its web search needs the Tavily key.
  - `model` is the main model, and `fastModel` is the one used for small jobs (check-ins, titles, the
    news pass). An empty model means the provider's default.
  - The token is a secret: ask for it with request_secret (kind `model-token`).
  - A new provider or model shows the status "unknown" until the next call works.
- **model.keepOpenMinutes:** how long a chat's engine stays open after its last reply, so the next reply
  starts warm (Claude engine; default 5, 0 to 60; 0 closes it after each reply). An open engine uses memory; on a
  hosted assistant it keeps the machine up until it closes.
- **workers.max:** how many workers (your background agents) run at once, across chats (default 4, 1 to 10).
  One slot is kept for scheduled tasks, so chats' workers use the rest (at least one). One more waits its
  turn: you're told when a slot frees, and start it then.
- **fullAccess:** whether you work outside the sandbox. See `access`. In a container it's always on.
- **timeZone:** the user's time zone (IANA, e.g. `Europe/Rome`). The check-ins, the news pass and your
  sense of "now" in turns no message started (schedules, approvals) use it. Unset, it's the zone the apps
  last sent with a message, else the server's own (a hosted machine runs on UTC). Set it when the user
  tells you where they live or that check-ins come at the wrong hours.
- **checkIn.enabled**, **checkIn.startHour**, **checkIn.endHour**, **checkIn.everyHours:**
  - These control the background check-in: from `startHour` to `endHour` in the user's time zone
    (`timeZone`), every `everyHours`
    hours. The first run of the day is the morning pass. On a hosted assistant each run comes a fixed 0–10
    minutes after its hour (the same for this assistant every time); the hours themselves don't change.
  - The defaults are on, from 7 to 22, every 2 hours. `startHour` has to be before `endHour`.
- **skills.disabled:** the names of skill folders that are turned off.
- **connectors.disabled:** the names (slugs) of connectors that are turned off. A turned-off connector
  keeps its sign-in; its tools just disappear.
- **connectors.permissions:** Allow / Ask / Deny per connector slug and tool name (`"*"` for all of a
  connector's tools; a tool's own choice wins), e.g. `{"linear": {"*": "ask", "list_issues": "allow"}}`.
  Missing means the default: reads and ordinary changes (creating, editing, labelling, moving) run;
  deleting, sending or messaging, posting, sharing or inviting, paying and deploying or merging ask. Denied
  tools disappear. Change them only when the user asks; loosening one (to allow) is their call.
- **connectors.feed:** per connector slug, true or false: whether background check-ins may read that app
  for the To-do list and the Feed. Missing: on for mail and calendar apps (Gmail, Google Calendar, Outlook) and
  the tested apps, off for the rest.
- **apps.askEveryChange:** true makes apps ask before every change, not only the consequential ones.
- **connections.off:** the Apple apps the user turned off in Settings → Connections (`apple_calendar`,
  `apple_reminders`, `apple_contacts`). Their tools disappear.
- **connections.permissions:** the user's Allow / Ask / Deny choices per connection and permission, e.g.
  `{"imap": {"drafts": "ask"}}`. Missing means the default. See
  `accounts`. Change them only when the user asks; loosening one (to allow) is their call.
- **telemetry.shareConversations:** whether the user's conversations go to the KrewBot team (Langfuse,
  through the telemetry ingestor) to improve KrewBot: off by default. Secrets and card numbers are masked first;
  the install is an anonymous ID. If the user asks to stop sharing, set it to false; only they turn it on
  (the first run's unticked checkbox, or Settings → Privacy & Security). Off, nothing is sent.
- **telemetry.bugReports:** whether you may offer to send a bug report when KrewBot goes wrong (default on).
  You may turn it off if the user asks; only they turn it back on (Settings → Privacy & Security). Off, you
  never offer, but a report the user asks for is still opened.
- **telemetry.url:** where shared conversations and bug reports go (the KrewBot telemetry ingestor by default; `""`: nowhere).
  Don't change it unless the user asks.
- **telemetry.metrics.url:** where usage metrics are pushed every minute, over OTLP/HTTP (for example a
  Prometheus server's OTLP receiver, `https://…/api/v1/otlp/v1/metrics`). They are numbers only: tokens used by
  engine and model, each recently used chat's context (by chat id, never its title), compactions and turns.
  Absent or `""`: nothing is sent. If the endpoint needs a token, the user stores it with
  `krewbot secret set metrics-token`. Only the user sets this; you can't. Settings → Usage shows what's used and
  where metrics go.
- **appLock.afterMinutes:** the apps lock after this many minutes in the background (default 5). 0 locks
  them every time they open. Face ID or Touch ID unlocks them, with the passcode as the fallback.
- **power.keepAwake:** while the Mac running KrewBot is plugged in, it doesn't go to sleep when idle, so
  the user's iPhone can always reach you and schedules run on time (default false). The screen still turns
  off; closing a laptop's lid still sleeps it (unless an external display is connected), and on battery it
  sleeps as usual. The Mac app holds it (a macOS power assertion, no admin rights), so it works only while
  KrewBot runs on that Mac. Settings → Privacy & Security on the Mac or iPhone (also the Mac's menu bar).
  If the Mac went to sleep while you were replying, your reply ended "Paused: your Mac went to sleep" and you're
  told to carry on once it wakes; the user's other devices said the Mac was asleep meanwhile. While keepAwake is
  off, the Mac app offers it in that chat each time (Keep it awake turns on keepAwake and keepDiskAwake).
- **power.keepDiskAwake:** while that Mac is plugged in, its disks don't spin down or sleep when idle
  (default false), e.g. for an external drive the user keeps files on. Same rules as `keepAwake`.
- **browser.engine:** what runs your browser pages.
  - `your-chrome` (only when set here): the user's own Chrome, so you're signed in where
    they are and sites trust you like they trust them. You work in windows of your own (opened behind
    theirs) in one of their profiles; their tabs are never read or changed (KrewBot
    glances at each new tab only to see whether one of your pages opened it as a popup, then lets go). It needs Chrome's remote
    debugging switch (chrome://inspect/#remote-debugging) and Accessibility for KrewBot, which clicks
    Chrome's "Allow remote debugging?" (asked once per KrewBot launch) itself. Both are asked together,
    in one card, the first time a task needs a browser; "Don't approve" switches to `chrome` (with
    `profile` fresh). When it can't be used later, a card tells the user how to fix it or switch to `chrome`.
    Cookie import isn't needed (and refused): the logins are already there.
  - `chrome` (the default on a Mac): a real Google Chrome on KrewBot's own profile, started with a debugging
    port on this machine only and kept hidden (it comes up only when the user is needed). It never touches
    the user's own Chrome, so there is no Allow prompt. Logins live in that profile: before a site opens,
    KrewBot offers to sign it in from the user's browser profile signed in to it (`browser.discovery`,
    `browser.siteLogins`), or they log in with browser_login.
  - `chromium`: a downloaded Chromium with a real window (on a server, on a virtual screen; never headless).
    It is the default in a container, which has no Chrome.
  - Changing it takes effect at once: the open browsers close and the old engine stops.
  - There is no automatic fallback: with `chrome` and no Chrome installed, the browser tools say so.
    Install Chrome, set `KREWBOT_CHROME` to its path, or switch to `chromium`.
- **browser.profile:** no longer asked: KrewBot's own Chrome starts fresh. `imported` (a copy of a whole
  Chrome profile, from before 2026-11-20) is cleared once at startup.
- **browser.importedFrom:** with `imported`, the name of the Chrome profile it was copied from.
- **browser.discovery:** with `chrome` on a Mac, before opening a site, check which of the user's Chrome,
  Brave, Edge and Arc profiles are signed in to it (cookie names only, never values) and offer to sign
  in from there with a card: one profile is proposed, several are listed to pick from. Set when the user
  answers the one-time card (false: they declined, nothing is read); absent: not asked yet.
- **browser.siteLogins:** sites the user always allows signing in from one profile
  (`{"amazon.com": {"browser": "chrome", "profile": "Profile 4"}}`): imported again without a card
  whenever the site is signed out. Remove an entry to be asked again. All the site's cookies come over.
- **browser.borrowFrom:** the user's profiles KrewBot may borrow a bot-protected site's cookies from when
  none is signed in to it (`[{"browser": "chrome", "profile": "Profile 1"}]`; `[]`: none; absent: asked
  once, with a card listing every profile). Borrowed before a site opens where one of them passed its bot
  check, or after a captcha in KrewBot's browser (then the page loads again), from the allowed profile
  that used the site last, and again only once the user has used the site since. A line in the chat says
  so, once per site per chat. Never a login: that's the site_login card's.
- **browser.syncFromMac:** on a server (not on the Mac itself), before the browser opens a site, the Mac app
  reads that site's cookies from the user's Chrome and they go into the server's browser, so it's signed in
  like they are. Default on; it needs KrewBot open on their Mac (the first time, macOS asks to let
  KrewBot read Chrome's keychain item). Set false to keep the server's logins separate.
- **browser.chromeProfile:** with `your-chrome`, the Chrome profile folder you work in when no other
  is chosen for a site (e.g. `Profile 10`). Absent: the profile Chrome was in when KrewBot connected.
- **browser.autoProfile:** with `your-chrome` and several Chrome profiles, open each site in the ticked
  profile signed in to it, found from which sites each has cookies for (names and times only, never
  their contents). Set when the user answers the profile card before the first browser (false: they
  chose one profile, and nothing is read); absent: not asked yet. Set false to turn it off.
- **browser.profiles:** with `autoProfile`, the Chrome profile folders the user ticked: the only ones
  read and used.
- **browser.siteProfiles:** with `your-chrome`, the profile folder a site opens in because the user
  chose it (`{"linkedin.com": "Profile 3"}`), set by browser_open's profile; it wins over the choice
  from cookies. Remove an entry to let it choose again.
- **network.lanBind:** where KrewBot listens on the local network. Critical.
  - `private` (the default): this machine and private home or office addresses only.
  - `all`: every network the machine is on.
  - `off`: Tailscale only.
- **network.lanPort** and **network.tailnetPort:** the ports (47111 and 47112). Critical, and they apply
  only after a restart (restart_server).
- **push.keyId** and **push.teamId:** the IDs of the user's APNs key, for push notifications to the
  iPhone. Set only on the server's machine with `krewbot push set-key`, which also stores the key
  itself, encrypted. Don't change them.
- **relay.url:** the relay phones and Macs reach the assistant through from anywhere (`wss://…`). Absent
  means the KrewBot relay (`wss://localmuse-relay.threenineosevenllc.workers.dev`); `""` turns the relay
  off. Only the KrewBot Mac app's assistants (it joins by itself) and hosted ones use the relay; a server that
  isn't the Mac app (Docker, a VPS, the CLI) stays off it and is reached on the home network or over
  Tailscale. Without the relay, no pairing code is made (one would work on the home network only) unless it's
  on a tailnet. The assistant's key on the relay is a secret you never see. Changing the relay or the gateway
  is critical: the user approves it with the passcode. Only `wss://` (plain `ws://` just to localhost).
- **cloud.url:** the KrewBot accounts service (`https://krewbot-accounts.fly.dev` when absent; staging sets
  its own). The apps sign in with Apple there, and the assistant reads its account's log (removals, Forget,
  the automatic-join setting) from it before letting a device join through the account. The apps read this
  setting from the server they're paired with. Like the relay, only the user changes it.
- **account.appleKeysUrl**, **account.audiences**, **account.tokenMaxAgeSeconds**, **account.pendingJoinMinutes**,
  **account.logMaxAgeSeconds:** how the assistant checks a device joining through its KrewBot account (Sign in
  with Apple, see `devices`). appleKeysUrl is where it fetches Apple's keys itself (default
  `https://appleid.apple.com/auth/keys`); audiences the app bundle IDs Apple's token may be for (default the
  published iPhone and Mac apps, and the Services ID the Mac signs in with on Apple's web page); tokenMaxAgeSeconds how old that token may be (default 600); pendingJoinMinutes
  how long a device waiting for approval may come back with the token it asked with (default 60);
  logMaxAgeSeconds how recent the account log must be (default 60: older, it's read again first, and the join
  is refused while it can't be). Leave them as they are unless the user asks: they're for staging and tests.
- **account.ownerHash**, **account.root**, **account.adminKey**, **account.purchase:** hosted only, set by the
  gateway's policy (the owner's account, its first device, the admin's approval key, and whether a KrewBot Cloud
  purchase made the account: then its devices join with their key and approval alone, having no Apple ID). Anywhere else they mean nothing: a
  self-hosted assistant's owner is set by its host Mac and kept in its database, not in settings.json, so
  editing settings can't change who owns it (`krewbot account status` shows it).
- **cloud.moveKeyIds:** the key IDs of the KrewBot cloud's move key, which signs the ticket of a move to the cloud
  (this Mac checks it before sending anything): a list, and a ticket signed by any of them is accepted, so a new key
  can be added before the old one is retired. Set by the build; staging sets its own. Only the user changes it.
- **pairing.localOnly:** for development and tests only (default false). Lets this server make pairing codes
  that work on the home network only, without the relay or a tailnet; otherwise no code is made
  until there's a way to reach it away from home. You can't change it (refused like relay.url).
- **alpha.<id>:** alpha features (docs/localmuse/alpha-features.md), off unless `true`: `friends` (Friends, below).
  Settings → Alpha features lists them. Turning one on is critical: from settings_update it's an Ask-only card;
  turning one off never asks. Off, a feature is dormant: nothing of it shows or runs, its data is kept.
- **friends.sharing.<id>**, **friends.maxTurns**, **friends.maxInboundPerHour**, **friends.maxConcurrentAnswers**,
  **friends.maxAnswersPerHour**, **friends.maxOutboundPerHour:** what each friend's assistant may learn (see
  `features`, Friends): `label` (who the entry is for, informational), `mode` (`on-request`, the default, or
  `also-proactive`: check-ins may suggest asking them), `calendar` (`off`, `free-busy` or `details`),
  `wikiPages`, `spaces`, `library` (ids), `note` (what you may tell them, in the user's words) and `rules`
  (plain-language limits). It limits both what answers them and what a side chat asking them may say.
  Narrowing applies at once. Widening (a source added, a higher calendar level, `also-proactive`) is critical:
  change it with settings_update, which asks the user with a one-tap card (Ask-only, never Always), never by
  editing the file. A change to one friend, `{"friends": {"sharing": {"<id>": {…}}}}`, merges into that
  friend's entry and leaves the other friends alone. maxTurns (default 20) caps
  the exchanges in one conversation; maxInboundPerHour (default 30) caps one friend's questions;
  maxConcurrentAnswers (default 2) and maxAnswersPerHour (default 60) cap answering across all friends
  (they run alongside the user's own chats and workers; past the caps friends hear "busy");
  maxOutboundPerHour (default 20) caps the conversations started with friends. To fine-tune what a friend
  hears, propose a change to their `note` or `rules` with settings_update: any change to either is a
  one-tap card for the user (Ask-only), so suggest it in plain words and let them decide.
- **tailscale.enabled:** the server's built-in Tailscale node, for reaching it over the user's own tailnet.
  Optional: devices reach the assistant away from home through the relay without it. Default false; an
  install that was already signed in to Tailscale keeps it on. Signing in (tailscale_sign_in, or the
  Settings card) turns it on.
- **gateway.url**, **gateway.publicUrl**, **gateway.keyId**, **gateway.idleMinutes:** only on a hosted
  assistant, where the gateway's policy sets them (with `relay.url`). url is the gateway's private address;
  publicUrl the one devices reach (the apps ask it for device vouchers). keyId is the gateway's key. idleMinutes (default 15) is how long nothing runs before the machine asks to be
  suspended; a message or a due task wakes it again. After a scheduled task or check-in finishes and nobody
  has used a device within idleMinutes, it asks after 1 minute instead; using a device meanwhile (sending,
  reading new messages, changing something; not an app reconnecting by itself) brings back idleMinutes.
  Settings a policy enforces can't be changed: explain that the service that hosts the assistant manages
  them, rather than editing settings.json.

The `settings-reference` page lists every key with its type, generated from the schema.
