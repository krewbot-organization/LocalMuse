# KrewBot design

KrewBot (working name) is an open-source personal assistant for professionals. It runs on your own Mac or
your own server, and you use it from the Mac and the iPhone. Chats are the same everywhere, and switching
devices is seamless.

The numbered sections are stable references for the code. Dated observations describe the version
tested then. Follow the domain guides for current behavior and the [glossary](../../GLOSSARY.md)
for ownership and consent terms. For changes, follow the [verification process](../../verification/README.md).

- Companion documents:
  - [workers.md](workers.md) covers interactive work, lifetime and recovery.
  - [permissions.md](permissions.md) covers policy and the lifetime of a decision.
  - [browser.md](browser.md) covers sign-in, permission cards and returning control.
  - [feed-design.md](feed-design.md): the Feed in detail, with the review's changes appended.
  - [cua.md](cua.md) covers Mac desktop control through Cua Driver (alpha).
  - [ideas.md](ideas.md): Ideas, what the assistant offers to build or do for you.
- **Status (2026-11-10):** phases 1–4 (§20) are built, except voice calls (paused, §16). Push
  notifications are built for self-built and TestFlight apps (direct APNs); the push relay isn't. Sections marked "not yet" or "deferred" describe planned work.
- Any mechanism not described here needs explicit approval before it is built.

---

## 1. Product shape

- **One person per server.** Open source; everyone pairs their own Mac and iPhone.
- **Positioning:** a personal assistant for professionals. No work-shaped structure is invented up front.
- **Mac app modes:**
  - **Host:** the Mac app runs the server and is its own client.
  - **Connect:** the Mac app is a client of another server (a container/VPS or another Mac).
  - One server holds the data at a time. Moving between servers is a live migration (§17).
- **Container:** the same server runs headless in a Docker image, serving Macs and iPhones.
- **One build everywhere.** The Mac app's server, the container and a cloud VM run the same code. The only
  thing it learns about where it runs is whether that's the user's own Mac, from the operating system,
  decided once in `main.ts`. Without a Mac the agent always has full access (no sandbox, §9), the browser is
  the downloaded Chromium (§14) with its own sandbox wherever the machine allows it (checked at start: a container
  blocks the user namespaces it needs, a bare Linux machine usually doesn't), the Apple apps come from a connected Mac app (§13), any paired device sets
  the server up, and it can't move itself (§17).
- **Five interfaces** hold what differs between deployments. Each has a default here and a contract test
  in `server/test/contract/` that every implementation passes. The entry file chooses them:
  - **Authenticator** (who is calling): the device tokens from pairing (§4).
  - **Reachability** (how devices get here): the home network, Tailscale and pairing codes (§4).
  - **Notifier** (alerts for devices that aren't connected): APNs with the owner's key (§16).
  - **ModelAccess** (how the agent reaches a model): the local key proxy (§6).
  - **WakeClock** (when there's work next, and whether some is running): the server's own timers. Each
    source of timed work (schedules, the check-in, the look, the news pass, approvals' reminders) reports its next
    due time, and running turns hold the machine awake, so a host that suspends idle machines knows when
    to wake this one.

## 2. Stack

| Part | Choice |
| --- | --- |
| Mac app | Native SwiftUI. A menu bar app that keeps running. |
| iPhone app | Native SwiftUI |
| Shared client code | A Swift client-core package: connection, cache, protocol types, Keychain, QR |
| Server | TypeScript on **Bun** (single executable, built-in SQLite). Bundled in the Mac app; headless in the container. |
| Agent engines | **OpenCode 2** (`opencode serve` + `@opencode/client`, pinned to an exact 2.x; moved from 1.19.5 on 2026-11-23) or the **Claude Agent SDK**, behind one model-runtime interface (§6) |
| Tailscale | A small **Go helper using `tsnet`**, bundled in the Mac app and the container image (§4) |
| Browser | The user's own Chrome or Chrome on its own profile over CDP, or Chromium with a real window on a server (§14) |

- **All business logic is in the TypeScript server.** The Swift apps are thin clients that handle:
  - the UI, connection and cache;
  - QR codes, notifications and the Keychain;
  - the Mac-native tools (§13).
- **Repository:** one repo holds the Mac app, the iPhone app, the server and the container.
- **Platforms and extension points (2026-11-10):** code for running assistants on more than one
  platform stays in this repo. Each platform's code sits in its own folder behind core interfaces, is
  chosen in one composition root per deployment, and extension points are named for what they do. The
  rules are in AGENTS.md ("Platforms and extension points").
- **Deferred:** versioning, signing and notarization, Sparkle, TestFlight/App Store, registry publishing and
  protocol-compatibility checks.

## 3. Protocol

- **One WebSocket per device**, using JSON-RPC 2.0, with sequence-number catch-up on reconnect.
- **Types are defined in TypeScript with TypeBox**, and the server validates every request.
- **The Swift Codable types are hand-written.** Shared JSON fixtures are tested on both sides; there is no
  code generation.
- **The apps never see engine internals.** The server translates everything into KrewBot's own protocol,
  and anything that isn't mapped is not shown.
- **The protocol is the only thing server and apps share** (`server/src/protocol`: models, events, method
  params and results, HTTP bodies). It imports no server code, and in the end-to-end tests every result and
  event is checked against its schema. Routes and rules are in `protocol/README.md`.
- **Sending is safe to retry.** `messages.send` takes an optional ID chosen by the app. Sending again with
  the same ID in the same chat returns the stored message and starts no second turn. The app matches
  delivery by ID. Only a receipt without an ID can match an in-flight message by text.
- **A newer database is refused.** A server that finds a database from a newer version (a higher schema
  number) stops with "Update KrewBot" rather than misread it.

## 4. Connectivity and pairing

On iPhone, use the sidebar + for one assistant or the switcher for several.
Add an assistant → Connect your own opens the same PairingView as first setup.
Scan or paste a link. Cancel retains the current pairing even after a late permission response.
Settings uses the same active assistant. Devices lists clients and allows an authorized
device to copy a short-lived invitation. This iPhone cannot remove itself there.
Forgetting a self-hosted assistant in Settings retires its device record. An offline
request stays in the device Keychain outside the active list until confirmed or reset.
Account sign-out preserves independent Mac pairings. A cloud owner manages the plan
through Account, including when a server is unavailable. Reset on this iPhone clears
local data only. See verification/models/phone_{pairing,navigation,access}.py,
PhoneAsDeviceUITests, SeveralAssistantsTests and AccountTests.

**Connections:**

- **Same Wi-Fi:** a direct connection using a pinned self-signed certificate (its fingerprint is in the QR)
  and Bonjour rediscovery.
- **Away from home: the relay (approved 2026-11-12).** Devices reach the assistant from anywhere through the
  KrewBot relay (below). `relay.url` defaults to the KrewBot relay; `""` turns it off. The Mac app's server
  joins it by itself before its first pairing QR (see "Joining the relay at first run"); since 2026-11-28 no server joins by email, and one that isn't the Mac app (no DeviceCheck, no
  gateway) doesn't link to the relay at all: it's reached at home or over Tailscale. So
  nothing else is needed: no Tailscale app on the phone, no tailnet settings.
- **Tailscale is optional (approved 2026-11-12):** for people who want KrewBot on their own tailnet. The
  built-in node runs only with `tailscale.enabled` (settings.json, default false) or a `TS_AUTHKEY`; signing
  in (the card, `tailscale.login`) turns the setting on, and `tailscale.setEnabled` turns it off or on. An
  install that was already signed in (a stored tailnet name) keeps it on when it updates. The system
  Tailscale is still used when it's there (below), whatever the setting. In the apps the Tailscale card is
  under Settings → Advanced ("Reach it over your own tailnet"), and the Connect-mode Mac starts its dialer
  only for a server whose link or addresses reach a tailnet. `krewbot status` shows the relay, and
  Tailscale only when it's on or the system one carries KrewBot. As built before that:
  - The Mac app and the container embed Tailscale through the `tsnet` Go helper. It serves HTTPS on the
    node's ts.net name using `ListenTLS`, and reverse-proxies to the Bun server. That needs MagicDNS and
    HTTPS certificates on in the tailnet: until they are, the helper reports the reason as its error and
    keeps retrying. It fetches the certificate as soon as it serves, so a phone's first connection
    doesn't wait for it.
  - The Mac does **not** need the Tailscale app. The embedded copy runs in userspace as a separate node, so
    it coexists with an installed Tailscale app.
  - **The system Tailscale wins (approved 2026-11-08):** when the Mac (not a headless container) already
    has a Tailscale address (the Tailscale app is connected, `100.64.0.0/10` on an interface), the LAN
    listener also binds it and the server advertises it, with the same pinned certificate as the LAN. No second sign-in, MagicDNS or
    HTTPS certificates are needed, and the embedded node isn't started. It starts only while there's no
    system Tailscale (checked every 10 s). `tailscale.status` says which one carries KrewBot (`via`).
    With `network.lanBind` `off` the system address isn't used.
  - **Names, not IPs, for the iPhone (approved 2026-11-10):** iOS App Transport Security refuses the
    self-signed certificate even after the app's pin matches; `NSAllowsLocalNetworking` exempts `.local`
    names and home-network IPs, but not Tailscale's `100.x` addresses. So
    while the system Tailscale carries KrewBot and its tailnet has HTTPS certificates on, the server asks
    it for the machine's own ts.net name and certificate (`tailscale cert`, again daily; Tailscale renews it)
    and the LAN listener serves that certificate to clients asking for the name (SNI), the pinned one
    otherwise. Addresses list the ts.net name first, then `<LocalHostName>.local` (Bonjour, while bound to
    a home-network address), then the IPs. The iPhone app sets only `NSAllowsLocalNetworking`; ts.net
    names use system trust with no pin. The ts.net name appears in public
    certificate-transparency logs.
  - The iPhone uses the Tailscale app. The app guides the user through installing it and suggests VPN On
    Demand.
  - The Mac in Connect mode reaches a VPS through `tsnet` dialing.
- **Server node names:** `krewbot1`, `krewbot2` and so on.
  - A new server takes the lowest free number.
  - After joining, the server reads its real name, and if Tailscale added a suffix (`-1`) it moves to the
    next free number.
- **Tailscale sign-in:**
  - The container prints a login link (or uses an auth key) next to the pairing QR, only while Tailscale is
    on.
  - The agent has two MCP tools: "Tailscale status" and "start Tailscale sign-in". The latter shows a secure
    card with the link or an auth-key field, and its contents go straight to the server. The agent sees only
    "connected as … / not connected".
  - The same card is in Settings.
  - The app warns about Tailscale's 180-day key expiry.
- **Keep awake:** a visible "Keep Mac awake while plugged in" toggle, off by default. Missed schedules catch
  up on wake. The phone shows "Your Mac is asleep". Since 2026-11-15 it's settings.json `power.keepAwake`
  (was the Mac app's own preference, moved there once), so the iPhone sees and changes it too, in Settings →
  Privacy & Security, with `power.keepDiskAwake` (the disks don't sleep). The Mac app in Host mode holds
  an IOKit assertion for each (`PreventUserIdleSystemSleep`, `PreventDiskIdle`; no admin rights, unlike
  `pmset`) only while on AC power, checked every 30 s, and releases it on battery, when turned off, or in
  Connect mode. This is the Mac's own sleep, separate from the server's wake clock (which tells a hosted
  machine's gateway when it may suspend).
- **Rejected for now:** iroh with our own relays, and an API Gateway relay. The transport stays behind an
  interface.
- **The relay (approved 2026-11-11, being built; the relay's protocol is its own):** phones and Macs reach
  the assistant from anywhere through a public relay (WebRTC, TURN when direct fails), in place of Tailscale
  and the LAN certificate. Built so far: the assistant's identity, a P-256 key made on first start and kept
  in the secrets as `relay-identity` (its ID, the `aid`, is what devices pin; a live migration takes it
  along); registration with the relay (`relay.url` in settings.json; RPC `relay.status`; the email-code
  registration, `krewbot relay register/confirm` and `relay.registerStart/register`, were removed 2026-11-28). The server remembers only the address it registered with, to show it. Signed objects
  use `jose` and are checked against the relay's vectors (`protocol/fixtures/relay/`).
  The link and sessions: with `relay.url` set, the server keeps one WebSocket to the relay (it reconnects
  with backoff; `relay.status` shows `ready`/`connecting`/`off` and why it isn't up). For each device that
  knocks, it checks the device's proof and its credential: a pairing ticket (10 minutes, from the pairing
  QR, at most 3 tries) or a pass (30 days, for one device key; refused once the device is removed). Then it
  offers a WebRTC data channel (`node-datachannel`); the offer's and answer's DTLS fingerprints are signed
  by each side's pinned key, and a mismatch ends the session. A description must declare exactly one
  fingerprint (an extra line would let a relay use its own certificate), and once the channel opens the
  certificate the handshake actually used is compared with the signed one too. Nothing the relay sends can
  crash the server (a bad message ends its session); sessions are capped (32, 4 per device key; a device at
  its own cap that comes back with its pass takes its oldest session's place, approved 2026-11-12, while a
  ticket never bumps one), must say hello within 30 s, and each proof is accepted once. On the channel the device says
  `{t:"hello", name, platform}`; a device that came with a ticket adds `secret`, the pairing secret from
  the same QR, which the relay never sees (the server keeps only its hash). Only a hello with the right
  secret pairs the device (its key as `did`) and spends the ticket, so whoever merely forwarded or copied
  the ticket (a malicious relay) can't pair with it, and its failed tries don't burn the real one. A hello the server refuses (no hello, a
  wrong secret, a removed or unknown device) gets `{t:"refused", code}` (`no_hello`, `bad_secret`,
  `unknown_device`) before the channel closes (approved 2026-11-12): the apps ask to pair again only for
  `bad_secret` and `unknown_device` (`no_hello` is retried), and treat a channel that just closes before
  the pass as a drop they retry. Then it
  gets `{t:"pass", pass, deviceId}` and then speaks the same JSON-RPC and events as over the WebSocket, as an ordinary connected
  device. Once the channel is open the server tells the relay `{t:"connected"}` and the relay lets the
  session go (decided 2026-11-12: detach once connected): it sends the device `{t:"connected"}` and closes
  its socket, and the relay's idle timeout no longer applies, so a quiet chat isn't cut after 60 s. From
  then on the channel is the connection; a peer that goes `disconnected` gets 15 s (`LOST_PEER_MS`) before
  the session ends. WebRTC can take half a minute to notice a peer that vanished (often never saying
  `disconnected`), so once paired each end sends the text message `ping` every 5 s and ends a channel it
  has heard nothing on for 15 s (approved 2026-11-12; pings never reach the RPC). Either way and the device reconnects with its pass and catches up with `sync.since`. A connected
  phone doesn't hold a hosted machine awake: it suspends when idle and the reconnect wakes it. In the
  apps the relay is a second route for the same `Connection` (JSON-RPC over a WebSocket or over the
  data channel, `RelayChannel`), and `Session` picks it (`Routing`): the direct addresses together (3 s
  each when the relay can take over), and the relay 1 s later, or as soon as they have all failed. The first to
  connect wins and the others are cancelled and closed, so away from home the phone doesn't wait for home
  addresses that never answer. The head start keeps a phone at home from opening relay sessions it won't use
  (the relay limits connects per device). An address that says the device was removed ends it, whatever the
  relay says; the relay's own refusal waits until the addresses have had their time. The Mac running the server
  tries its own loopback address by itself first. A device paired through the relay has no token and uses
  only the relay (hosted assistants). The relay route lives in the device's `ServerCredentials` (relay URL,
  the pinned assistant key, the pass; Keychain). Session's one reconnect loop serves either route: after a
  drop it backs off 1, 2, 4 … 30 s between failed tries, tries at once on a new network or when the app
  comes to the foreground (a connected session then probes its connection and drops it if it doesn't
  answer in 5 s), catches up with `sync.since`, and stops only when the pairing can't work as it stands
  (shown as "pair again"). Both apps take a relay link wherever they take a pairing link: pasted, scanned (iPhone),
  or clicked (`krewbot://`, registered by both apps; `PairingLink` tells `?d=` from `?a=`). A clicked
  link always asks first (approved 2026-11-12): any web page can open one, and a paired assistant gets the
  Mac's tools, so the app names who and where (server name and ID, or assistant ID and relay host) and
  pairs only on Pair; it never switches the Mac's mode by itself, and does nothing while already paired.
  Pasted and scanned links pair at once (the person put them there). **Files through the relay
  (approved 2026-11-12):** attachments and Library files are plain HTTP on the direct route; the relay route
  has no HTTP, so each upload or download gets a data channel of its own (label `file`) that the device opens
  on the session's peer connection once it has its pass (`server/src/relay/files.ts`, `Relay/ChannelFiles.swift`).
  The device sends one JSON request as text: `{op:"upload", name, mime, size}` followed by the file as binary
  messages of at most 64 KiB, or `{op:"attachment"|"library", id}`. The assistant answers an upload with
  `{ok:true, attachment}`, a download with `{ok:true, size, mime, name}` followed by exactly `size` bytes,
  and either with the HTTP route's error and status (`{error, status}`); the device closes the channel when
  it has its answer. Binary, so nothing is base64'd, and each sender waits while more than 1 MiB is buffered
  until it drains under 256 KiB (WebRTC's buffered-amount-low event), so a file never floods the RPC beside
  it. It does what the HTTP routes do with the same stores: the 25 MB limit, names and types, a removed
  device refused at each request (401), at most 4 transfers at once per session (429), and a channel idle
  for 120 s is closed. Channels other than `file`, or opened before the hello, are closed. File traffic
  counts as hearing from the other end for the silence check. The apps take this path only when the
  connection is on the relay route (`Connection.endpoint` is nil). One WebRTC message is at most 256 KiB (iOS's SCTP limit), so a bigger frame
  goes in pieces (approved 2026-11-12; `server/src/relay/framing.ts`, `Relay/Framing.swift`): each piece is
  a text message `~<id>:<index>:<count>\n<up to 64 KiB of the UTF-8 text, cut on a character boundary>`,
  sent back to back on the ordered channel, and the other end joins them (at most 16 MiB; pieces out of
  order or too big end the channel). A whole frame is JSON, so it never starts with `~`. Only the two ends
  do this: the relay never carries data. The Mac build
  ships the native addon next to the server, signed by the app's team, and loads it from there with library
  validation on (`server/scripts/compile.ts`, audit #28). `test/e2e/relay-e2e.test.ts` runs the whole path
  against the real relay (sibling checkout, or `RELAY_URL` for the Cloudflare build under `wrangler dev`)
  with a simulated phone. Registration codes are bound to the assistant: `relay.registerStart` sends the
  same signed `lm-register` as the confirm, so someone else's wrong codes for that address can't use up
  its tries. Its claims carry `eh` (C6, 2026-11-13), the base64url SHA-256 of the canonical email (trimmed,
  lowercased), which binds the request to that address's account so it can't be replayed for another. **Both routes in one QR (approved 2026-11-12):** a self-hosted server that uses a relay and is
  registered with it puts the relay route in its pairing link next to the direct one:
  `krewbot://pair?d=…&a=&k=&t=&s=&r=` (apps that don't know it read only `d`). The pairing code and the
  ticket pair one device: whichever is used first spends the other (`pairing_codes.ticket_jti`). On the
  home network the app pairs directly and sends its relay key (`PairRequest.deviceKey`) with `proof`, an
  `lm-proof {did, aid, nonce, iat}` signed by that key, nonce `"pair:" + sha256hex(code)`, at most 60 s old
  (2026-11-13: a key nobody proved holding is refused before the code is spent, with 400
  `{error:"bad_proof"}`: most often the device's clock is off, and the apps say "Check this device's date
  and time is set automatically, then try again."); the server knows
  the device by that key from then on and returns its pass with its token (`PairResponse.relay`), so the
  app keeps both routes (`Routing`: the direct addresses, and the relay a moment later). The app takes the relay route only for
  the assistant the QR names. If no address answers, it pairs through the relay with the ticket instead
  (relay only, as a hosted assistant). A device key a re-paired device brings back, with a good proof,
  shows it's the same device (2026-11-13): the old record that held the key is removed (its sockets close,
  its passes stop admitting it) and the key moves to the new one; only the Mac running the server's key is
  never moved. **Once any device pairs (2026-11-13), every other open code and the
  tickets bound to them stop working.** The first-run QR of a server with no device lasts 24 hours, and its
  ticket the same (each start drops the open codes and prints a fresh one); its expiry is printed with the
  date when it isn't today. Not yet: dropping the TLS listener.
  **A new device is said in the main chat (2026-11-13):** a notice card, "New device added: {name}
  ({iPhone|Mac|CLI})." (level `info`), with `notice.action {kind:"removeDevice", deviceId}`: the apps show
  Remove on it while that device is still paired (never on the device's own copy), which is `devices.remove`
  with the same confirmation and passcode as Devices → Remove; an error (already removed) is shown as it
  comes. A security signal, needing action only if it wasn't the user. Not for the host device, a device
  proving the key of one already here (its old record is replaced), a pass renewal or relay.enroll, or
  before the first run is done (the user is pairing their own devices). A move's own Mac pairing with the new
  server does get it: its link comes from `krewbot pair` there, as by hand, and nothing tells the two apart.
  `action` is optional: older apps decode the card without it.
  **A slow wake never unpairs a phone (approved 2026-11-12):** the assistant's reject carries a code
  (`{t:"reject", session, code}`): `bad_pass` (the pass doesn't verify: expired past its grace, not ours, another
  device's; or a malformed ticket), `unknown_device` (a pass we signed for a device that's gone),
  `busy` (the session id is in use) or `too_many` (the assistant's session cap, or a ticket at the device's
  own cap, where no eviction applies). The relay passes those four on, sends `timeout` when the assistant
  doesn't accept within 15 s, and `rejected` for anything else (the relay's protocol). The
  apps stop reconnecting (`unauthorized`, "pair again") only for `bad_pass`, `unknown_device` and
  `bad_secret` (`Routing.terminalRelayCodes`); `too_many_devices` (the device cap, below) stops them too, but
  isn't "pair again": the person's next action tries again. Everything else (`timeout`, `busy`, `too_many`,
  `rejected`, `no_hello`, `asleep`, `rate_limited`, …) is retried with the usual backoff. An `asleep` that says
  why (`reason: "monthly_limit"`, `resetsAt`: the gateway refused the wake because the month's hours are used
  up) shows "Monthly limit reached, resets on Dec 1" (the day in the person's time zone and locale) instead of
  "Your assistant is asleep and couldn't be woken", on the iPhone and the Mac alike (also as a message's "Not
  sent" reason). `reason: "subscription_ended"` says the assistant is paused because its owner's KrewBot Cloud
  subscription ended (its data is kept); `reason: "not_starting"` (the hosted assistant keeps failing as it
  starts) says "Your assistant isn't starting. We've been told and are looking into it.", offers no "Pair
  again" (it can't help), and a Mac connects as soon as the relay says the assistant is up. Both are retried, and
  while either is shown a message waiting to go doesn't say "Starting your assistant…". The relay says
  `not_starting` only for an hour after a failed start; a knock after that starts the assistant again, and
  meanwhile the relay says a plain `asleep`. So once a session has seen `not_starting`, a plain `asleep` is still
  shown as not starting (same words, still no "Pair again") until a connect succeeds or the relay refuses for
  another reason (paused, monthly limit, unpaired, …); a network error or a dropped connection in between doesn't
  end it. It's only what's shown: a call that needs the connection still waits for the wake as for any `asleep`.
  It's kept in memory only. It stays while the session is paused (an iPhone in the background, or another
  assistant brought to the front) and while it dozes on its own account (a hosted Mac's network change, the wait
  after no TURN); it's forgotten when the session stops, when the assistant says goodnight, and an hour after the
  relay last said `not_starting` (an assistant that still isn't starting says so again within that hour, so one
  that's simply asleep later isn't shown as not starting).
  On the first run's list of the account's assistants, a row that isn't starting, or is being woken, is joined
  again every 30 s while the list shows, one knock each time and never with Apple's sheet: a fresh sign-in or an
  approved device's key. A device that has neither (its sign-in is more than 9 minutes old and it isn't approved)
  shows "Add your assistant" instead (one tap, one Face ID). A knock the network loses (a timeout, a dropped
  connection, no TURN) keeps the row being joined again. A row the relay rate-limits, a busy assistant, or one
  limited by the month's hours or the account's device vouchers isn't joined again by itself. Any other reason, or none, keeps today's text. "Pair again" and "Unpair this
  device…" always ask first, on the iPhone and the Mac: "Forget {name} on this iPhone/Mac? You'll need a new
  code or to sign in again to reconnect.", and forget the credentials only on Forget. The unpaired message names the
  way back for the route: relay only (hosted) "…Sign in with Apple again, or Add device on a paired Mac."; with a
  direct route "…Pair it again from your Mac (Devices → Add device)." No raw codes are shown.
- **Joining the relay at first run (approved 2026-11-12):** a self-hosted server that hasn't joined the relay
  asks before its first pairing QR, so the QR carries both routes. On the Mac, the add-a-device screens
  (iPhone, another Mac, Devices) show the join step first when `relay.status` says it needs joining (a relay
  is set, not registered, not hosted, and not joining by itself). A published Mac's server joins by DeviceCheck
  by itself at first start ("The Mac's server joins by DeviceCheck" below), so the step shows only if that
  can't be done (Try again; a self-built Mac: Tailscale). While that join is under way the add-a-device
  screens wait for it ("Setting up…", with "Sign in to KrewBot instead"); the QR shows once it has joined. Once it
  has failed (a quiet wait included: it can last hours), the join step shows instead. **No local-only codes (2026-11-21):** a code that works on the home network only isn't offered
  anywhere, since it confused people and local-only isn't a real use: no Skip and no "Show the code now"; when the Mac's
  own join couldn't reach Apple or the relay, the step also offers Try again on the Mac running it (a DeviceCheck
  join now, not at the next scheduled try; here and in Settings), and a refused Try again is kept like the Mac's
  own tries. A join that couldn't reach Apple or the relay is also tried at once when Add device opens
  ("Setting up…") and when the Mac is back online (a new network): the hour-to-two-days backoff was made for
  renewals, where the held lm-attest still works, and only keeps it from repeating on a timer; these tries,
  and Try again, don't push the server's own next try further out when they again can't reach Apple or the
  relay; waits the relay names (a full pool, `device_limit`, `device_banned`) still hold; every step has Cancel; a self-built app shows its code once its tailnet is up; a banned Mac shows
  only its notice. The server decides: Add device asks it for the code first and shows the join step only when
  it refuses. It refuses `pairing.create` until the relay is joined (a move's registration counts) or a
  Tailscale name is listed (not a tailnet IP: an iPhone refuses it), and a container prints a code only then.
  `pairing.localOnly` is for development and tests, and the agent can't change it. Settings → Connections → Away from home shows the same step, or the
  link's state. A container or VPS doesn't join the relay (2026-11-28): it's reached at home or
  over Tailscale. **Sign in with Apple (2026-11-28):** the email step, the mailed 6-digit code,
  `relay.registerAccount` and `krewbot relay join-account` are gone. The KrewBot account is a Sign in with
  Apple account (Settings → Account, the same on the iPhone and the Mac; its token in the Keychain, never handed
  to the server; the app uses it for a call it makes for its server, such as a move to the cloud, only when
  the server's `cloud.url` is the accounts service the token came from, else `other_cloud`, and a published app
  follows a server's `cloud.url` only to the publisher's accounts services, `PublishedBuild.accountsOrigins`,
  from the security review); how it reaches assistants is under **Sign in with Apple** in §4 below. A device past the
  monthly limit signs in too: the accounts service's `/v1/account/voucher` gives it an `lm-gwvoucher` it
  attests with, as a hosted device does.
  **Proof of work:** before registering, the server GETs `/v1/register/challenge` and solves it
  (SHA-256 of the challenge and a nonce with the asked leading zero bits, in slices that yield to the event
  loop); a relay with no challenge endpoint or 0 bits gets none, more than 32 bits is refused, and a
  `bad_pow` gets one more try with a fresh challenge.
- **Device attestation (approved 2026-11-15; the relay's protocol):** the
  KrewBot relay serves only devices it has attested: an iPhone by App Attest (a Secure Enclave key made
  for the published app, attested by Apple once, and an assertion on every relay connect and watch), a Mac
  by DeviceCheck (a token the relay checks with Apple). It applies to the relay only: direct connections on
  the home network are unchanged. The relay answers with an `lm-attest` (90 days) that the app keeps in its
  Keychain (`Relay/DeviceAttestation.swift`) and sends with every relay connect and watch.
  - **When:** at pairing. A device that paired on the home network attests right after, as soon as it has
    the relay route (from the pairing link, or `relay.enroll`), while still at home, so any sign-in
    happens at setup. Otherwise the first relay connect without one is refused `attest_required` before
    anything else happens; the app attests and connects again, so a QR pairs as before. With less than
    30 days left (plus 0–14 days chosen at random with each lm-attest, so renewals spread out) it renews in the
    background, after a relay connect or at home alike (same device key: never counts as a new device). A failed
    renewal waits before the next (an hour, doubling to two days, or the relay's Retry-After), kept in the
    Keychain across launches; the lm-attest still works meanwhile. The attest's client data binds what it's sent
    with: `lm-attest:<challenge>:<did>:<t>:<p>:<v>` (hashes of the DeviceCheck token, the previous lm-attest and
    the voucher, as the relay's protocol says); a `bad_previous` forgets the stored lm-attest and
    attests afresh. Proof of work is solved in slices that yield and can be cancelled; an iPhone refuses more
    than 24 bits (a Mac 28). All of this is invisible: the person sees nothing unless it can't be done.
  - **One new device a month:** each Apple device makes at most one new relay identity per calendar month
    (DeviceCheck's bit, flipped by the relay). A real device rarely needs a second: reinstalling keeps the
    device key. Past it, the app asks once, leading with the reason: "This iPhone was already set up with
    KrewBot this month, so sign in to KrewBot to use it away from home." then Sign in with Apple, or
    "Continue as <account>" when this device is signed in already. Signed in, the app asks the accounts
    service `POST /v1/account/voucher {token, did}` → `{voucher}` (an lm-gwvoucher the admin signs: no
    gateway) and attests with it as a hosted device does; one account vouches for at most 3 devices a month.
    A refusal is said in words, never a raw code: "This account has confirmed <limit> devices this month.
    You can add another on <day> or use another account." (the refusal's `limit` and `resetsAt`, the day in
    the person's time zone); signed out elsewhere: sign in again. At
    pairing it's part of the pairing screen; if the QR ran out meanwhile: "Scan the code again." Later (a device
    paired earlier, on its next relay connect or watch, on the iPhone and the Mac) the app stops asking the
    relay and Apple (no watch, no connects, no attestation; remembered in the Keychain, with the month: in the
    next calendar month (UTC) plain attestation is tried again; meanwhile one plain attestation about daily,
    jittered and invisible, so an operator's waiver at the relay reaches the device within a
    day) and Devices shows "Away from home: sign in to
    KrewBot" with a button that opens the step, also when the device list isn't there (offline); the connection
    banner and the loading screen have "Sign in to KrewBot" too. Right after a pairing (or enrolling) at home whose
    first attestation says `device_limit`, the sign-in opens by itself, once, unless a passcode is set (never over
    the app lock); otherwise it never opens by itself (review of 2026-11-16, item 9). A device joining with Apple
    (self-hosted or hosted) past the limit asks the account for its voucher at once, no step: the join's relay
    connect says `device_limit`, the app attests with `/v1/account/voucher`'s and connects again; the
    account's vouchers used, its row says until when. A hosted user's paired device that later needs one
    (its lm-attest lost) gets it from its gateway (`lm-gwvoucher`): the account's status gives hosted assistants,
    shared ones too, their gateway URL (`gatewayUrl`), and the app asks it
    `POST <gateway>/v1/device/voucher {aid, did, proof, pass}` → `{voucher}`
    (`proof`: an lm-proof by the device key, nonce `"voucher:" + did`); only if that fails does it ask the accounts
    service (the hosted gateway, 3 vouchers per customer a month). A paired device without the account's URL
    learns the gateway's public address from server info (`gatewayUrl`, settings.json `gateway.publicUrl`,
    which the gateway's policy sets).
  - **Only the publisher's relays get Apple's material (review of 2026-11-16, item 1):** a published app sends
    DeviceCheck tokens, App Attest attestations and assertions only to the relays
    pinned next to the publisher's team (`PublishedBuild.relayOrigins`: production
    `wss://localmuse-relay.threenineosevenllc.workers.dev` and staging
    `wss://krewbot-relay-staging.threenineosevenllc.workers.dev`). Another relay gets none: connects carry an
    empty `attest` (an `ATTEST=off` relay lets them in), and one that asks for attestation is home only for the
    device (`relay_not_allowed`). The Mac app makes its server's DeviceCheck token (`mac_devicecheck_token`,
    given the server's relay) under the same rule. A test runner or command-line tool isn't judged.
  - **Always the `attest` field (item 7):** the apps' connects and watches and the server's link hello always
    carry `attest`, empty without one; the relay answers a socket without it `unsupported_version` ("Update
    KrewBot…"), so apps and servers from before attestation are told to update.
  - **The Mac's server joins by DeviceCheck, by itself (decisions of 2026-11-16):** at first start, as soon
    as the published Mac app running it connects, the server asks it for a DeviceCheck token (the Mac tools'
    bridge, below) and registers with `POST /v1/register/device {registration, challenge, pow, deviceCheck}`:
    the account and the assistant's lm-attest in one step, nothing asked. `relay.url ""` opts out (no join).
    While it can, `relay.status` says `byDevice` and the apps show no join step; a failure is kept with its
    code (`retry: {at, error}`): `apple_unavailable` and `identity_pool_full` are waited out quietly (the step
    still offers Try again), any other (`device_limit`, `bad_token`, `relay_not_allowed`, …)
    shows the join step's error. Containers, VPS installs and self-built apps don't join (2026-11-28);
    the relay keeps one account per DeviceCheck-registered assistant.
    `relay.status` says `registeredBy: "device"`. (`relay.registerDevice {deviceCheck, voucher?}`, host only,
    registers with a token the Mac app made: its Try again and tries when back online.) Past `device_limit`
    (one new relay identity a Mac a month, its device and its assistant together), a Mac signed in to a KrewBot
    account sends the account's voucher for its aid (`v1/account/voucher`, counted like a device's), which the
    relay takes in place of the month's allowance (2026-12-08).
  - **A banned Mac:** a Mac the relay banned (`device_banned` at its join) can't join (1304
    `DeviceBanned`); the join step, Settings and
    `krewbot relay status` show "This Mac can't use KrewBot away from home." and the assistant's full ID
    (selectable, Copy) to send to the support contact (`SUPPORT_CONTACT` / `AttestError.supportContact`:
    info@krewbot.com), since the relay's unban needs the whole ID. The server asks again
    about weekly. A banned iPhone or Mac shows its own full device ID (did) the same way in Devices, and tries
    one attestation about weekly (7 days plus up to 10%) in case the ban was lifted (item 18).
  - **Moved off its Mac (item 6):** an assistant registered by DeviceCheck that runs without a Mac now (a live
    migration to Docker or a VPS) can't renew that way. Moved to the cloud it's registered by the gateway (a hosted assistant);
    moved to a container or VPS it's cut from the relay at its next renewal and reached at home or over
    Tailscale.
  - **The assistant's own lm-attest (approved 2026-11-16; the relay's protocol):** the relay also vouches for assistants, with an `lm-attest` whose claims carry `aid` and a
    kind: `devicecheck` (a published Mac's server), `email` (joined by email before Sign in with Apple; renewed by account) or `gateway` (hosted). The
    server keeps it in the secrets with its identity (`relay/attest.ts`, secret `relay-attest`; a live migration
    takes both), sends it in the link's hello (`{t:"hello", jws, attest}`) and with every telemetry upload
    (`LM-Attest`, §21).
    - **When:** with joining. On a Mac the server asks the app running it for a DeviceCheck token over the Mac
      tools' bridge (non-agent tool `mac_devicecheck_token {relay}`, listed only by the published app where
      DeviceCheck works, answered only for the publisher's relays, and taken only from the host Mac's
      connection) and joins (as above): the registration's answer carries the lm-attest. There's no
      account-less admission any more (the relay removed it): an lm-attest of kind `devicecheck` an older
      server got that way joins at the next start. Every registration answer's lm-attest is kept. A hosted
      machine reads its first from the gateway's file `/run/secrets/krewbot_attest` (next to its identity
      key, `0400` like it); the newer (higher `iat`) of that and the stored one wins, since a boot rewrites the
      file with the one from the machine's creation. Containers and self-built apps without a published Mac
      get none.
    - **Renewal:** like the iPhone's: under 30 days left, less 0–14 days derived from the lm-attest itself;
      `POST /v1/attest` with `previous` (and, for `devicecheck`, a fresh token from the Mac app; with no app
      connected it waits for it). Without an lm-attest, or after `bad_previous`, an aid registered to an account
      renews by account (`email`/`gateway` without `previous`), and a DeviceCheck-registered one registers again
      with a fresh token (no new identity).
    - **Failures are quiet** (`apple_unavailable`, `identity_pool_full`, `device_limit`, anything else): no
      message; the server waits an hour, doubling to two days (or the relay's Retry-After; `device_banned`: 7
      days; `device_limit`: a day, so an operator's waiver reaches it within a day), plus up to 10% at random, kept in the database with the code (`relay.attestRetry`),
      `relay.status` shows the lm-attest (`attest: {kind, exp}`) and the wait (`retry: {at,
      error}`), which is how the apps know when to show the join step. Meanwhile telemetry goes unverified.
    - **On the link:** `attest_required` renews (or admits afresh) and links again at once when that brought a
      new one; otherwise the usual backoff. `assistant_banned` stops the link: the server doesn't link (kept as
      `relay.assistantBanned`), and tries one renewal or registration about weekly (7 days plus up to 10%), so
      an operator's account unban recovers it by itself: the try goes through, the ban is forgotten and it
      links again. `relay.status` says
      `linkError: "assistant_banned"`, and the apps show it as a device's ban: "Home network only" (a hosted
      assistant: can't be reached through KrewBot). A DeviceCheck join refused `assistant_banned` answers RPC
      1304 (`DeviceBanned`).
  - **Apple unreachable, or the relay's identity pool full:** (`apple_unavailable`; `identity_pool_full`, 429
    with Retry-After to the next UTC midnight plus 0–6 h) the app waits quietly before asking again (30 s
    doubling to 5 minutes, or the Retry-After, plus up to 10% at random, kept in the Keychain), and the Mac's
    watch gives up after 5 such answers until the person or the network starts it again. Never the email step
    for these. While it waits the connection error stays quiet for 3 minutes, then: "This iPhone isn't set up
    for use away from home yet. KrewBot finishes setting it up by itself." (hosted: "…isn't set up to reach
    your assistant yet…"), with the time of the next try when it's more than 5 minutes off, and no "Pair again"
    (it wouldn't help); Devices says the same. Any other error from Apple's API is worded the same way. Devices that already attested aren't affected (using an `lm-attest`
    never calls Apple). The Mac's server join (`relay.registerDevice`) answers these with RPC error 1305
    (`TryLater`, data `{error, retryAfter?}`), a ban with 1304 (`DeviceBanned`), and the month's limit with
    its own code (1303 `DeviceLimit`, also for a token Apple didn't vouch for, `bad_token`).
  - **Unsupported or banned:** an iPhone without App Attest, a Mac without DeviceCheck, or a device the
    relay banned (`device_banned`, for that hardware until the operator lifts it) uses its assistant on the home network only,
    and says so once: "This device can't use KrewBot away from home." Devices shows "Home network only". The
    app remembers it and stops asking (no watch, no connects, nothing retried): a ban for every relay, unsupported
    per relay, asked again once Apple's service is there (an OS update). A hosted assistant has no home
    network: there the app says "KrewBot can't be used on this iPhone." (at pairing and after), and Devices
    shows no "Home network only".
  - **App Attest keys:** a key generated but not yet attested by Apple is kept (Keychain) and attested again
    after Apple's `serverUnavailable` (or an interrupted try), as Apple asks; once Apple attested a key it
    can't be attested again, so if the relay then refuses that attestation, or Apple calls the key invalid,
    the next try uses a new key.
  - **Self-built apps (approved 2026-11-15):** Apple's DeviceCheck tokens and App Attest keys are bound to the
    team that signed the app, and the relay accepts only the published apps' (`ATTEST_APP_IDS`). So an app
    built from source by someone else can't use the relay. The app reads its own signature at run time (Mac:
    the code signature's team ID; iPhone: its Keychain access group's App ID prefix) and compares it and its
    bundle ID with the published ones (`Relay/PublishedBuild.swift`). A self-built app asks neither Apple nor
    the relay: its devices are home only (`self_built`), saying "This build of KrewBot can't use the
    KrewBot relay. Reach your assistant over your own tailnet instead (Settings → Advanced).", and Settings
    → Advanced says Tailscale is its way away from home (on the Mac running the server too). A signature that can't be read (the iPhone's Keychain refusing for now) isn't
    taken as self-built: it's read again next time. A self-built Mac's join step skips DeviceCheck and
    shows the Tailscale card. A self-built app doesn't Sign in with Apple to the published accounts service
    either: on the iPhone its bundle ID isn't in `account.audiences`; the Mac signs in on Apple's web page with
    the publisher's Services ID, so there it's the app's own check (published builds only). A
    hosted assistant has no tailnet: "This build of KrewBot can't reach a hosted assistant. Use the
    published KrewBot app." install.md "Self-built apps" has the steps.
- **Devices paired before the relay enroll by themselves (approved 2026-11-12):** `relay.enroll {publicJwk,
  proof}` over a device's authenticated connection records its relay key on it and returns the route and a
  pass (`PairRelayRoute`), as pairing with `deviceKey` would have. `proof` (required, 2026-11-13) is an
  `lm-proof` signed by that key, nonce `"enroll:" + deviceId`; a bad one is refused with RPC error 1301
  (`BadProof`, data `{error:"bad_proof"}`), which the apps word as for /pair. A key another record holds
  is the same device from before, and that record is retired. Enrolling again with the same key renews the pass. It's refused for the Mac running the server
  and while the server hasn't joined a relay. The apps call it after connecting directly when they have no
  relay route and the server has one, and keep the route; Devices shows "Away from home: ready" or "Home
  network only" (`Device.relay`).
- **An expired pass renews itself (approved 2026-11-13):** a device unopened for longer than its pass's
  30 days (typically a hosted iPhone, which has no direct route) would be refused `expired` by the relay,
  and renewing needs a connection. So a pass that expired at most 180 days ago (`PASS_GRACE_SECONDS`; the
  relay's grace, `PASS_GRACE_DAYS`) still admits its device, if it isn't removed (removed or unknown:
  `unknown_device`, pair again). The relay marks the connect `passExpired: true`; the server decides by
  itself from the pass. The hello is answered with the same expired pass (no fresh one), and the connection
  serves nothing until `relay.enroll` (its proof, nonce `"enroll:" + deviceId`) renews the pass on it: no
  events, the device isn't shown connected, and any other request is refused with RPC error 1302
  (`PassExpired`, data `{error:"pass_expired"}`). Once renewed the same connection goes on as usual (no
  reconnect). `relay.enroll` works for a hosted assistant too (its gateway registered it; no email). The
  apps connect with an expired pass anyway (direct routes first), renew before anything else, keep the new
  pass and send a push grant for it, then carry on: the person sees nothing. A pass past the grace is
  refused `expired` by the relay; the apps treat that as "pair again" only when the stored pass expired
  over 180 days ago (otherwise `expired` is a stale proof or challenge, retried).
- **Reconnecting without hammering the relay (approved 2026-11-12):** the server's link to the relay waits
  with full jitter (a random time up to the backoff step: 10, 10, 15, 30, then 60 s, 2026-11-13, so the
  first relink after a relay restart spreads over 0–10 s). Refused with `unknown_assistant` (not registered,
  or the relay forgot it) it waits longer, 5 s, 30 s, 2 min, then 10 min, and tries again at once after it
  registers. A device whose session failed because the relay offered no TURN (`no_turn`, logged by the
  server with the reason) says "Couldn't connect from this network. Try Wi-Fi." and waits long: a step of
  min(120·2ⁿ, 3600) s, half to all of it; a network change or the app coming back still tries at once.
- **Hosted (the hosted gateway is a separate, private service):** a gateway delivers a hosted assistant's
  identity key as a file (`/run/secrets/krewbot_identity`), which wins over the stored one and is
  copied into the secrets so a migration takes it along, and a policy file (`/run/krewbot/policy.json`):
  `defaults` sit under settings.json, `enforced` values sit over it, aren't written to it and can't be
  changed (`settings.update` refuses them); a policy that doesn't fit the schema stops the server. The
  cloud enforces `relay.url`, `gateway.url`, `gateway.keyId`, `gateway.idleMinutes` and, when it has one,
  `gateway.publicUrl`. **Test mode (staging):** the policy may also carry `test`
  (`PolicyTestSchema` in `settings-file.ts`; written by the cloud's `place` in a staging run, never in
  settings.json): `scriptedModel` (turns go to the scripted model, `runtime/scripted-model.ts`, started on
  this machine's loopback and reached through the real key proxy and engine; a device still sets a model up
  with any token; a message's `<krewbot-test-replies>[Reply, …]</krewbot-test-replies>` are its replies, one
  per model call after it, then "Done."), `idleSeconds` (replaces `gateway.idleMinutes`; the after-run and
  nobody-connected windows are never longer), `heartbeatSeconds` (replaces 60 s), `upReportRetrySeconds`
  (the device list's first retry, replacing 30 s; still doubling, capped at 20 times it) and
  `checkInEveryMinutes` (check-in slots that far apart within the day window, with no hosted spread; the
  day's first is still the morning pass and the news pass still follows it). The same image runs it: test
  mode is policy, not a build. A policy with `test` is refused (the server doesn't start) unless its
  `enforced.gateway.url` host contains `staging` or is local (localhost, 127.0.0.1, [::1]), so a production
  machine never enters it. `test/e2e/staging-test-mode.test.ts` covers the refusal, a scripted turn and the
  short idle. Pairing a hosted assistant: its devices sign in with Apple and join through the
  account (2026-11-28; it replaced the 2026-11-12 gateway invite links, `lm-intro`, which the
  server no longer admits). With `gateway.url` set the server takes no pairing codes from the host and prints no
  first-device QR or link at start (one would land in the host's logs). **Messages to the gateway** (the cloud's protocol for
  assistant → cloud messages; one clean cutover: nothing of the earlier gateway's messages is kept): with
  `gateway.url` set, everything the server sends the gateway goes through one envelope (`relay/gateway.ts`):
  a JWS signed by the assistant's key with `{aid, generation, iat, nonce}` (no nonce on a heartbeat) plus the
  message's claims, POSTed as `{jws}` to `<gateway.url>/v1/vm/{heartbeat,devices,idle}`. `generation` is the
  machine's, read at start from `/run/krewbot/generation` (the number alone, written by the cloud's `place`
  next to the policy and the keys); without it nothing is sent (logged). `iat` is now, and always above the
  last one sent. Answers: `bad_signature`, `replayed` and a device list's `stale` (it carries the gateway's
  stored `iat`; the server signs above it, so a restart can't wedge it) are sent again at once, freshly
  signed, once; `stale_generation` (this machine is being replaced) and `unknown_assistant` stop everything
  sent to the gateway from then on (logged); `bad_request` is a bug (logged, not retried); anything else
  (`internal`, no answer) is the caller's to retry: the device list with backoff (30 s doubling, at most
  10 min), a heartbeat at the next beat, an idle hand-over after another window. `lm-heartbeat` goes every 60 s
  while up (not once handed over), each timed from the last, so a resumed machine sends one rather than the
  ones it missed while frozen; the first one after OpenCode's free models refused a turn carries
  `freeLimit: true` (optional; the gateway warns the owner). Two optional asks ride a heartbeat's answer (older
  gateways never send them, older servers ignore them): `handOver: "hours"` (also on an up report's answer) means
  the month's hours are used up: the server tells every device as a wake refused for the monthly limit does
  ("Monthly limit reached. Resets on Jan 1.", the day from the answer's `hours.resetsAt` when it's there; an
  `alert` and a note in the main chat, once per month), then makes the idle hand-over at once, even with work
  running or due (that work freezes with the machine); the gateway suspends the machine itself if none comes.
  `passcodeReset: "<id>"` means the owner asked KrewBot support to reset the passcode: the server forgets it as
  `krewbot passcode reset` does (a notice in the main chat), once per id, and its heartbeats carry
  `passcodeReset: "<id>"` back until the answer no longer asks. `lm-devices {dids, names?, removed?, guests?, assistantName?}` is the relay device list, sent on
  start and on resume (the **up report**, even when nothing changed) and on every add or remove, so the
  gateway wakes the machine only for current devices. It lists, as `removed`, the keys removed from its
  KrewBot accounts (a join's wake is refused for them) and, as `guests`, the accounts it's shared with (whose
  joins may wake it besides the owner's; 2026-11-28). It also carries, as `names`, each
  listed device's name as the apps list it (numbered, at most 64 characters; absent when none), which the cloud
  keeps with the device's key, and as `assistantName` the assistant's own name (settings.json
  `assistantName`, at most 64 characters), sent again at once on every rename, which the cloud keeps as its copy
  for the account page while the assistant sleeps. `server.info.hosted` (required) tells the apps; a hosted
  assistant's devices sign in with Apple and join through the account; others pair with Add device on a
  paired Mac, like on any assistant, through the relay only (the link has no addresses, which
  replaced the earlier "devices only from the account"). `krewbot pair` on its machine says to use Add device. `test/e2e/hosted-gateway.test.ts` boots a real
  server on the files `place` writes against a fake gateway that checks every envelope as the gateway does
  (held to the cloud's signed vectors, `protocol/fixtures/cloud/assistant-messages.json`, by
  `test/unit/cloud-vectors.test.ts`, which also checks the server's own messages against them): the up report,
  heartbeats, the idle hand-over, a resume, a replaced machine going quiet, the goodbye. **Goodbye:**
  when its account is deleted, the gateway answers an up report or heartbeat with `goodbye: true`; the server
  then tells every paired device "This assistant was deleted with its account" (an `alert`, so a notification
  on the open apps and a push to the others, and a note in the main chat), and once that's sent POSTs
  `lm-goodbye {aid, generation, iat, nonce}` to `/v1/vm/goodbye` (once it's taken: one that fails goes again,
  with a fresh nonce, on the next answer that still says `goodbye`; the devices are told once); the cloud
  removes it then, or after 2 minutes. The apps' delete keeps asking for the result for 3 minutes. The relay and wake path end to end
  is the cloud's own e2e run. Idle (decided 2026-11-11: the
  server asks, the gateway does): with `gateway.url` set the WakeClock is the gateway clock; after
  `gateway.idleMinutes` (default 15) with nothing holding it awake, the server closes its relay link and
  sends the gateway `lm-idle {nextDueAt, nextUserDueAt, lastUseAt}` (`lastUseAt`: the last message sent or
  `devices.opened`); the gateway suspends the machine and starts it
  again when that time comes. `nextDueAt` is the earliest of everything the wake clock knows
  (schedules, the check-in and its morning pass, the look, the news pass, approvals' reminders); `nextUserDueAt` the
  earliest of the person's own scheduled tasks and reminders only (the owners registered with `user`: the
  schedules), since a parked assistant is woken only for these (cloud §5.3); `null` when there's none. If the gateway doesn't take it, the link comes back and the window
  restarts. **After a scheduled run (Cost 3, 2026-11-12):** when a scheduled run finishes (a schedule
  firing, including its task's turn; a check-in slot, even one skipped for no news; the news pass) and no
  user action came within `gateway.idleMinutes` before it, the window is 1 minute instead of
  `gateway.idleMinutes`, unless more work is due already (the news pass right after the morning check-in),
  which then runs first. A user action meanwhile brings back the usual window, counted from the action.
  **Nobody connected (2026-11-13):** with no device connected (the server's own sockets and relay
  sessions; the Mac's relay watch isn't one) the window is 2 minutes, or what's left of the last user
  action's `gateway.idleMinutes` if that's longer: a phone opened for a glance and closed again doesn't keep
  the machine up for 15 minutes. Anything running still holds it awake.
  A user action is any RPC a device sends except the background ones the apps send by themselves when they
  (re)connect, which the Mac's relay watch does on every wake (decided 2026-11-12): `BACKGROUND_METHODS` in
  `wake-clock.ts` (server.info, sync.since, the list reloads, messages.list, mac.register,
  devices.setPushToken, relay.status/enroll, mac.result, and an open screen's reload: library.list,
  spaces.get, browser.watch/unwatch, skills.list, vault.list, memory.get).
  `chats.markRead` never counts (2026-11-13: an open chat marks itself read on every reconnect), nor does
  `feed.markSeen` (the Feed marks itself seen when shown). A user
  action always re-arms the usual window, and every finished scheduled run tells the clock. New methods count by default. Connecting alone doesn't. Same `lm-idle` and next due time; the
  gateway wakes at the time reported and spreads nothing itself (only the check-ins are spread, above). **Sleep notice (approved 2026-11-12):** between closing the link and asking, the server sends
  `{t:"sleeping"}` (outside the JSON-RPC, like `pass` and `refused`) on every open connection, relay
  channels and WebSockets alike, and ends them 250 ms later (`HttpServers.sleeping`). Before this, a
  connected app's channel just went silent, it reconnected after the 15 s silence limit, and that knock
  woke the machine again, forever (the Mac app keeps running with no window). On `sleeping` the apps close
  the connection and doze (`Session.State.dozing`): nothing retries, and it's transparent, so no banner, no
  offline hint, the cached data, as if connected (`isConnected`). The person's next action reconnects,
  which knocks and wakes the machine: the app or a window coming forward, a send, opening a chat, any call
  that needs the connection (it waits for the connection rather than failing). During that wake nothing
  alarming shows: the state stays `dozing` and retryable failures stay quiet for up to 60 s
  (`Session.wakeGrace`), after which they show as usual. A network change doesn't wake it. **No knocks
nobody asked for (2026-11-13):** a Mac going to sleep with a hosted assistant closes the connection and
dozes, as on `sleeping`, so waking from sleep watches instead of reconnecting; a network change on a Mac
with a hosted assistant dozes and watches too (connected: only if the connection doesn't answer the check);
and after a `noTurn` wait a hosted session dozes (a Mac watches) instead of knocking again. Leaving the
Feed doesn't mark it seen (`feed.markSeen`) while dozing, nor when nothing in it is newer than the last
time it was seen. **Relay watch (approved 2026-11-12, "relay watch"):** while
  it dozes the Mac app isn't connected, so without more a scheduled run that wakes the machine would find
  no Mac tools. So a Mac whose assistant has a relay route watches the relay whenever it isn't connected
  (dozing, or offline after failures; `Session.watchesRelay`): it opens the usual device socket, answers
  the challenge and sends `{t:"watch", proof, pass}` in place of a connect; the relay answers
  `{t:"watching"}` and, when the assistant's link is up (then or later), `{t:"awake"}`. A watch never wakes
  the assistant. On `awake` the Mac connects as usual (quietly from dozing, as a wake), which registers its
  tools; once connected it drops the watch (simpler than keeping one: a watch while connected would only
  hear `awake` at once). Errors are the connect's codes; `bad_pass` and `unknown_device` stop watching (the
  person's next action shows "pair again"), anything else watches again with the reconnect backoff (1, 2,
  4 … 30 s, from 1 s again after a watch that held), as does a drop, at once on a network change or when
  the Mac wakes from sleep. The relay closes a watch when its pass expires; a pass the app can see has
  expired isn't used to watch (the pass is renewed by each connection, `keepRenewedPass`): the Mac connects
  once instead (which renews it, below) and watches again with the new one; so does a watch the relay refuses
  with `expired`. Keepalive: a
  WebSocket ping frame every 60 s (a protocol ping, which a Cloudflare room answers while hibernating,
  without waking or billing it; not a text message); no pong within 20 s means the socket is dead, and the
  watch is made again with the backoff. The iPhone doesn't watch (it can't hold a socket in the
  background); the code is shared and enabled by platform. On the server, a scheduled task on a hosted
  assistant (`gateway.url` set) that has a Mac seen in the last 7 days whose tools aren't registered waits
  up to 5 s for them before it starts, and starts as soon as they register (`MacArrival`; runs starting
  together share the wait; logged once with whether the Mac came). Nowhere else does it wait: not on a
  Mac host or an assistant that never sleeps, nor for the check-in, whose allow-list has no Mac tools. A
  resumed machine carries on exactly where it froze, so the server watches for it: the wall
  clock jumping between one-second looks means it was frozen and runs again, and it relinks to the relay at
  once (the knock that woke it is waiting there) and sends the up report; still running a minute after the hand-over means the
  suspend never came, and it relinks too. (Found on the first live wake, 2026-11-12.) It watches all the
  time, not only after a hand-over, and a resume always makes the link afresh: once the gateway has taken
  the hand-over the suspend comes whatever starts meanwhile (that work freezes and carries on after), and a
  link from before a freeze can't be trusted. A connected relay session ignores whatever the relay sends
  for it (only the peers end it), and a connect over the session caps is refused before it costs a
  ticket try. The in-VM firewall (`container/firewall.sh`): when the policy names a gateway, the
  container's entrypoint installs nftables rules as root before dropping privileges, and doesn't start if
  that fails. Inbound: only replies, not even the gateway (it never dials in). Outbound: the internet
  except port 25 (465 and 587 stay open), but no private ranges (Fly's 6PN, RFC 1918, CGNAT) or metadata
  endpoints, except the gateway and the DNS resolvers on port 53. The gateway is allowed by its fixed
  address (`FIREWALL_GATEWAY`, else the host of `gateway.url` when it's an address: the gateway's private address),
  never by a name resolved at boot (which missed a sleeping second gateway); a name there is a public gateway,
  reached as the internet is. `server/test/unit/firewall.test.ts` checks the rules it writes;
  `container/firewall-test.sh` checks them in Docker (machine, gateway, another machine); the earlier rules were checked on real
  Fly Machines 2026-11-12 too (nftables in their kernel, DNS through fdaa::3, `_api.internal` blocked). Not yet: the
  domain blocklist.

**Pairing:**

- The Host Mac pairs itself locally.
- **"Add iPhone"** shows a QR code: valid 5 minutes, single use, containing the addresses, the certificate
  fingerprint and a one-time code. The phone exchanges it for a **never-expiring device token, with no
  rotation**, stored in a ThisDeviceOnly Keychain item.
- **The container** prints a QR code, a pasteable `krewbot://pair` line and a `docker exec` hint. Its
  code lasts 24 hours; each start while no device is paired prints a fresh one (and drops the old).
- **CLI commands:** `krewbot pair` and `krewbot devices list|rm`. At a terminal `krewbot pair` waits:
  it says "✓ {device} paired", and prints a new code when one expires (3 times); piped, it prints one code
  and returns. Expiry times are printed with their time zone (a container's clock is often UTC).
- **The QR on screen (UX 11, approved 2026-11-12):** it counts down to its expiry. An expired code is
  replaced by a new one by itself, at most 3 times (about 20 minutes in all), and only when making one
  needs no passcode (a code made on the host isn't announced, 2026-11-13: it lets nobody in by itself); otherwise the
  screen says "This code expired" with "Show a new code". When a device pairs (a new device in the list),
  the QR gives way to "✓ {device} paired".
- **While pairing (UX 12):** the apps show the steps — reaching the assistant (on this network, or through
  the relay), checking it's the one the code names (the pinned certificate, or its signed key), pairing —
  with a Cancel button that stops the attempt (a relay attempt ends at once, not at its timeout).
- **The scanner (UX 13):** a Close button; with the camera off, a screen that says so with "Open Settings";
  a QR that isn't a KrewBot link shows "That isn't a KrewBot code" and scanning goes on. The iPhone's
  "Away from home" note shows only when the scanned or pasted code carries the relay route.
- **A spent or expired code** (the server's 403, or the relay's `bad_pass`/`bad_secret`/`expired`/`rejected`
  while pairing) says what to do next: "This code expired or was already used. Show a new one (on your
  Mac: Devices → Add device; on a server: krewbot pair) and scan it again".
- **Who can pair:** Macs (Host or Connect) and the container can create QR codes; the phone can't.
- **On every connect**, clients refresh the server's address list.
- **Distinct errors** for (worded for where the assistant runs: this Mac, another Mac, a server, or only
  through the relay; "your Mac" only when a Mac runs it, and never a raw error code):
  - Mac asleep or unreachable;
  - device removed;
  - server identity changed;
  - Tailscale on the wrong account;
  - server moved (scan a new QR).
- **The device list** shows paired date, last seen and "This device", and confirms before you remove
  yourself.
- **The relay's device cap (2026-11-21):** a relay with accounts and attestation on keeps
  a cap per assistant: 1 Mac and 1 iPhone or iPad anonymous (DeviceCheck), 2 and 2 under a KrewBot account, raisable per account by the operator, or what the gateway that registered it set, counting the
  device keys that reached it in 30 days. It says the cap on the assistant's link (`ready` carries `maxDevices
  {mac, mobile}`); the server keeps it in memory, replaced on every link (none: no cap), and `relay.status`
  passes it on (`maxDevices`). An assistant not on such a relay has no cap. The server counts as the relay does:
  devices with a relay key, not removed, not the Mac running it, by kind (an iPad pairs as an iPhone; a device
  pairing again with its own key keeps its place; one without a key never uses the relay and isn't counted).
  Nothing pairs past it:
  - **On the Mac**, "Add device" (Devices, and the setup cards for an iPhone or another Mac) checks before
    making a code and shows, in place of the QR: "You can have 2 Macs and 2 iPhones or iPads on this assistant.
    Remove one in Devices first." (the numbers are always the cap's, never fixed).
  - **On the device pairing** (an iPhone, or a Mac in Connect mode): the server refuses a direct `/pair` with a
    key (409, before the code is spent) and a relay ticket or account-join session at its hello (`{t:"refused", code:
    "too_many_devices", maxDevices}`, before the ticket is spent) with "You can have <the cap> on this
    assistant. Remove one on your Mac or your other iPhone first." The relay's own refusal (`too_many_devices`,
    which carries no cap, and the cap differs by account) is the backstop, said without numbers ("This assistant
    has all the devices it can have. …"), and is terminal (above). No "ask us for more" until there's a support address.
  - **Removing a device frees its place at once:** the server sends the relay `{t:"forget", note:
    lm-forget}` (claims `aid`, `did`, `iat`, signed by the assistant's key) on its link. Until the relay answers
    `{t:"forgotten", did}`, the removed device's record keeps its relay key (in the devices table, the same
    database; nothing else reads a removed device's key but to refuse it); a note that couldn't go (the link
    down) or was answered `failed` goes again, freshly signed, on the next link. Answered, the key is dropped
    from the record. A device retired because it paired again with the same key isn't forgotten.
- **Container check:** the server warns at startup if the data folder isn't persistent.
- **Sign in with Apple (built 2026-11-28; account redesign 2026-12-01).** KrewBot accounts are Sign in with Apple accounts: no email registration, mailed codes or
  invitations. The cloud keeps the design record and the wire spec (later decisions win). Only a **hosted**
  assistant is on an account: a self-hosted one (the Mac server, a container, the CLI) has no owner Apple ID
  and takes no account joins; its devices pair by code or link, every one is equal (the server allows paired devices to request codes
  and remove devices; the host always can), and Apple sign-in or sign-out never touches them. Account state such a
  server kept from before is never read. `server/src/account/` holds the account at a hosted assistant. Apple's
  identity tokens (RS256) are checked with Apple's keys, which the server fetches itself (`account.appleKeysUrl`). A
  token must be for the native apps' bundle IDs (`account.audiences`), fresh (`exp` + 60 s, `iat` within
  `account.tokenMaxAgeSeconds`), carry the nonce bound to the presenting key (JOIN_NONCE), and is accepted once per
  purpose. A join's token is recorded with its spender (the device's key): that device presenting it again (its
  session closed mid-join, after the token was spent but before it was added, and the app retried) is let in; any
  other is refused `bad_token` "used already" (2026-12-02: a re-sign-in got stuck at "Sign in again to add").
  Kept in the database:
  - `account_trust`: the owner (its log cursor, the autoJoin setting, and the root its first device or the Apple
    fallback set) and the Apple accounts of guest devices (read for their own sign-outs and Stop Using);
  - `account_removals`: dated removals;
  - the devices' `account`, `joined_via` (`account`, `invite`; `code-grant`/`host` on older records), `join_iat`
    and a guest's `apple_email`/`apple_email_private`.

  Owner, roles and how a device gets in:
  - **Owner:** the policy's `enforced.account` (owner hash, root, admin key) only; admin approvals count only there
. `account.status` (host only, and `krewbot account status`) shows it. Each device is the owner's or a
    guest's (`devices.list` gives `role`, and a guest's Apple `email`/`emailPrivate`); a device with no account
    (paired before accounts, or moved in with its assistant) is the owner's.
  - **Joining (owner devices):** a device joins with `join: lm-join` on its relay connect; the gate admits
    only the owner's account, else `account_off`. The hello's `join {apple, chain}` is checked in this order:
    1. the device cap;
    2. the account log, synced within `account.logMaxAgeSeconds`, else `log_unavailable` (fail closed);
    3. An approved owner device (the root, the Apple fallback's root here, or its approval chain approves it)
       may come without a token: it's admitted on its key (the relay's lm-join) unless its key has any removal
       (its own or an account-wide one, `removed_key`: a fresh sign-in then). Otherwise the token (tokenless joins were
       removed for everyone else: first device, Apple fallback, approval requests, autoJoin);
    4. the removals (`removed_key`);
    5. the root, the approval chain, autoJoin, or the Apple fallback: no owner device left here and the root
       (if any) removed, so the fresh sign-in alone admits it and it becomes the root here until the policy
       names one.

    A device that isn't approved gets `approval_needed` and one account-join push per device to the account's
    other devices. It may come back with the same token within `account.pendingJoinMinutes`.
  - **Invites:** pairing codes on a hosted assistant are invites, made only on owner devices. Redeeming one
    through the relay needs the hello's `grant {apple}`, a fresh Apple token for the device's key, checked before
    the code is spent (`sign_in_needed` without one, so the device signs in and uses the same code). The owner's
    Apple ID makes an owner device (the invite is the approval); any other a guest device, whose Apple email
    is kept. The pass answer says `grant: "ok"`. A direct (`/pair`) pairing is refused hosted.
  - **Guests** use everything but are refused `pairing.create`, `devices.remove` of another device (removing
    itself is Leave), `settings.setAssistantName` and `server.erase`. Since the security review of 2026-12-06 also
    what manages the assistant: the model's provider and key (`settings.setModel` with another provider or a
    token, `settings.signIn.*`, a `model-token` or `tavily-key` secret card, `settings.setSearchKey`,
    `settings.setMetricsToken`), replacing or removing a vault secret already saved, `friends.*` changes (invites,
    sharing, rename, remove) and turning full access on (`settings.setFullAccess`, a card's `fullAccess`). Also
    Composio's key and sign-in (`apps.setComposioKey`, `apps.setUpComposio`,
    `apps.signOutComposio`) and the push key (`push.setKey`); and the same settings through the agent
    (critical.ts `OWNER_ONLY`: the name, the model's provider, full access and sharing conversations turned on,
    `friends.sharing`, `appLock`, `push`): settings_update refuses them in a guest's chat, a guest's device can't
    allow a card that changes them (in any chat; its text says only the owner can), and a guest's Undo on a
    settings card is refused when it would change them. A guest still picks models within the owner's provider,
    adds its own vault entries and changes any saved login (logins are shared), answers cards (Always included),
    connects apps through the owner's Composio (asked before it's set up, the agent and the card tell it to ask the
    owner) and fills a mail password. A `model-token` or `tavily-key` card the agent asks for in a guest's chat goes
    to the owner's main chat, with an alert. The apps hide or disable those controls on a guest's device.

  The log (`POST <cloud.url>/v1/account/log`, an aid-signed `lm-logread`) syncs before joins, on resume and on
  relay reconnect. It applies `remove`, `setting` and Apple's own `apple` notifications; for the owner's account
  each only from a signer whose chain is valid, for a guest's account only a device's removal of itself and
  Apple's.
- **Relay sessions before the pass (2026-11-13):** until a device has its pass, a message over 64 KiB
  (joined pieces included) ends the session, and at most 4 messages may come before the hello is handled.

## 5. Chats

- **The server is the single source of truth.** Apps keep a read-only local cache, and everything is pushed
  live to every device, so streaming shows everywhere. A reply that's still streaming is listed as it is
  right now, and each streamed piece says where it goes in the text, so a device that opens the chat
  mid-reply carries on from there without losing or repeating text.
- **The outbox (approved 2026-11-12, "outbox"; replaces "sending needs a connection").** The composer is
  always open and Send always works. A message sent while the app is connecting, waking the assistant,
  dozing or offline waits in an in-memory outbox (per chat, in order; `Session.outbox`, `Outbox.swift`):
  it shows at once as the person's message marked "Sending…", Muse shows she's typing as after any send,
  and sending triggers the wake or reconnect. Once connected the outbox goes out in order through
  `messages.send`, each with its own `clientMsgId`, so a send cut off by a dropped connection is sent again
  and the server keeps one (no second turn). The server's messages carry that `clientMsgId` back, and any
  outbox item whose id the app sees (a live event or a reload) is delivered and leaves the outbox (it showed
  twice after a reconnect, 2026-12-01). Each message waits at most 60 s from when it was sent; then it
  shows "Not delivered · Retry" (Retry: back in the outbox with a fresh 60 s; it can also be deleted). An
  error that means pairing again fails the whole queue at once (the banner offers "Pair again"); an error
  the server returns for a message fails just that one. Self-hosted, nothing is ever sent after a
  relaunch; the unsent text is kept (UserDefaults, per server and chat) and comes back as that chat's
  composer draft. A hosted assistant's messages still sending (waiting while it wakes) are kept
  whole instead: after a relaunch they show as sending and go out once it's up, with their `clientMsgId`,
  so each is sent once. The only offline hint is a quiet line under the composer once the app has been unable
  to connect for longer than a wake takes (60 s): "Not connected — messages will send when it's back".
  The banner (why, with Retry or Pair again), Muse's offline look and the Mac menu bar's "Not connected"
  wait the same (`Session.offlineShown`, 2026-11-13): an error that needs pairing again shows at once,
  any other only once reconnecting has failed that long, so an automatic reconnect never shows (the menu
  bar says "Connecting…" meanwhile; a dropped connection that stays down reads "Can't reach …").
  A hosted assistant (both apps): its wake may be a create (a parked assistant, whose wake
  request lives 90 s), so its messages and the wake's quiet retries wait 90 s (`hostedWakeGrace`); past 3 s
  a quiet "Starting your assistant…" shows under a waiting message; a refused or timed-out wake makes it
  "Not sent" with the reason ("Monthly limit reached, resets on Dec 1", which isn't retried by itself, or
  "Couldn't start your assistant. Try again."). On the iPhone a background task keeps sending; if the app
  is suspended before it's delivered, a local notification says "Your message wasn't sent. Tap to send.",
  and tapping it opens the chat and sends it again.
  Coming to the front (both apps, shared `Session.cameToFront`), the app sends the assistant one
  `devices.opened` (once connected, if it wasn't); the server counts it as use for parking, as a sent message.
  Other actions still need the connection (a dozing assistant is woken and waited for). There's no draft
  sync between devices.
- **The main chat:** permanent and pinned, opened by default. It receives schedules and alerts unless told
  otherwise.
- **Start fresh (owner, 2026-12-07):** the main chat's menu (a long press; right-click on the Mac) offers Start
  fresh, confirmed once ("The assistant won't keep this chat in mind; the messages stay."). For every model and
  provider: a reply under way stops (as Stop), the chat's engine sessions go and its open process closes, and an
  empty checkpoint at a `started_fresh` divider ("Started fresh · <date>") means the next session is seeded with
  nothing from before it (`chats.startFresh`, `krewbot start-fresh`). The messages stay listed and searchable;
  memory, workers and schedules are untouched. Refused, with words, while the chat's workers run (their results go
  to the session that started them).
- [Interactive workers](workers.md) can span attempts. Their questions appear in the original
  conversation. The worker guide defines which replies resume work and when the task ends.
- **Side chats:** create, rename, archive and delete.
- **What the main chat's agent sees:** a list of side chats (title and last activity) with each message.
- **Chat search for the agent:** two tools on the MCP endpoint, available in every chat and always allowed:
  - full-text search over all transcripts;
  - read around a match.
- **Attachments:**
  - Sources: images and documents from the Mac (drag and drop, paste) and the iPhone (camera, photos,
    Files). Limit: **25 MB per file**.
  - Images go to the model directly if it supports them. Other files are saved in the workspace for the
    agent's file tools.
  - **A picture the model can't see isn't taken (owner, 2026-12-22):** when the model in use is known not to read
    pictures, a picture the person adds (attach, drop, paste, camera; a photo format, PNG, JPEG, GIF, WebP or
    HEIC/HEIF, whatever its size; an SVG is text, a file for its tools) is refused as it's added, on the Mac and the
    iPhone, before anything is sent: "<model> can't see pictures. Choose another model in Settings → Model to send
    one." What they typed stays; of several files, only the pictures are refused. The server decides (its upload
    answers 415 with that sentence), so older apps show it too.
    - Known from the model's list entry: Run on this Mac's vision, or a provider list's input types (models.dev,
      OpenRouter), corrected on our side where it's wrong (DeepSeek V4.1 Flash Free, the default free model, is
      listed as reading pictures and refuses them).
    - Not known, or the list is wrong: the service's first refusal says the same in the chat (a notice card) and is
      remembered per service and model, across restarts, until the model's list entry changes (a model with no
      entry, like your model server's: a week); from then on its pictures are refused when added. A refusal of
      another model's call (the fast model's) isn't remembered.
    - Pictures already in a chat, a switch of model, and tools' screenshots still reach the model as a note (the
      guard plugin and the local gate): the chat never breaks.
    - This replaces the same day's plan to give such a model the text macOS's text recognition finds in a picture
      (not built).
  - **A photo is made one the model can see** (2026-12-22): the Mac and iPhone apps turn a HEIC/HEIF photo, or a
    photo over 5 MB, into a JPEG under 5 MB (at most 4000 px on its long side, turned upright, transparency on
    white, no metadata, so no location) before it's sent. A PNG, JPEG, GIF or WebP up to 5 MB is sent as it is
    (a library JPEG keeps its location data). A photo that still reaches the server in a form the model can't be
    shown (an older app, a file from elsewhere) is passed as a saved file with a note: the model says plainly that it
    couldn't see it and asks for a JPEG or a screenshot, instead of guessing.
  - Thumbnails and file chips show on every device.
- **Unread state** is synced: reading on any device clears it everywhere. There is a dot per side chat and a
  count on the Chat tab.

## 6. Agent engines (model runtime)

- **Two engines behind one model-runtime interface in the server:** OpenCode, or the Claude Agent SDK.
  - The rest of the server never knows which one runs, and the user never sees it.
  - The MCP endpoint, wiki, approvals, guard and key proxy are shared by both.
  - **One lifecycle for every chat (2026-11-21):** a chat's Claude engine process is one
    `query()` with streaming input that stays open between replies, so the next one starts warm; it closes
    after `model.keepOpenMinutes` (default 5) with nothing to do. Stop ends the reply (an interrupt), not the
    process; a reply that hasn't ended 5 s later takes the process with it. What a process starts with (the
    instructions, which hold the name and about-me, the model, the sandbox, the MCP token) is fixed for its
    life, so a turn that needs something else gets a new process on the same engine session. Its MCP token
    lasts as long as the process, with each turn's own id. Open, it counts as work (hosted: the machine
    stays up until it closes). Background runs (check-ins, schedules) still get a process each. OpenCode
    already runs one server for every chat.
- **Settings → Model:** two pasted fields, **Provider** and **Token/key**, with no sign-in flow.
  - **"Claude subscription":** the user runs `claude setup-token` and pastes the result (a one-line hint
    explains this). This uses the Claude engine.
  - **Any API-key provider** OpenCode supports (Anthropic, OpenAI, OpenRouter, Google and others) uses the
    OpenCode engine.
  - An optional **fast model** handles cheap background work. On the Claude track that's Haiku.
  - It is one server-wide setting, with no automatic fallback.
  - When the token or key stops working, the app shows "Model token needs replacing".
  - There is no cost display and no spending cap.
  - **Where a model runs (decision of 2026-11-13):** the model field shows the flag of each country a model
    may run in, named in full on hover and for VoiceOver. Anthropic, OpenAI, Google and the Claude
    subscription are one company's service each: 🇺🇸. OpenCode's free models carry it in `settings.listModels`
    (`hostedIn`): its docs say "hosted in the US and EU" (🇺🇸 🇪🇺), LongCat in China. OpenRouter sends each
    request to one of a model's hosts, so its flags are every country of those hosts: `settings.modelHosting`
    asks OpenRouter for the model's hosts (`/models/<id>/endpoints`) and places each by its datacenters, or
    else its home country (`/providers`); a host it doesn't place adds no flag. The apps ask only for the
    models on screen; the server keeps each answer 6 hours. A picked OpenRouter model with more than one
    host lists them ("Through DeepInfra (United States), …").
  - Requests to OpenRouter carry its app-attribution headers (`HTTP-Referer: https://www.krewbot.com`,
    `X-OpenRouter-Title: KrewBot`): the app's name and website only, no user data. They give KrewBot an
    OpenRouter app page and a place in its public rankings. No other provider's requests carry them.
- **Run on this Mac** uses a single local model process. The signed model entry selects
  an engine. The [oMLX development integration](omlx.md) shares prefix caching
  across calls while OpenCode owns the individual conversations. The local queue
  reserves capacity for foreground turns and gives a background prompt another
  chance if stopped before generation. The app supervisor alone holds the key to
  load the selected model. Deleting a chat drains active requests, stops oMLX and
  removes the shared prompt cache before serving more requests. The bundled
  interpreter also uses macOS's per-bundle Metal cache for GPU compilation.
  This cache survives chat deletion and engine restarts. Keep Loaded prepares
  installed oMLX models in the background on startup and after prompt-cache
  removal when power permits. For a signed model tree, the app verifies weight
  shards at installation and reuses their hashes while file identities match.
  Each load hashes other model files and checks the signed tree digest. In
  parallel the app verifies the complete runtime against its build pin.
  With both tree digests pinned, only installation and repair read the archives. If two calls lose
  the engine during prompt processing, both can join one restart. The gate
  stops retrying once generation or a tool call starts.
  With thinking on (an entry with `reasoning: "on"`), reply text before a bare
  `</think>` is reasoning, on every engine (2026-12-22); a tag the reply quotes
  (backticks, quotes, a code block) stays. A template can open the reasoning in the prompt (Nemotron
  Cascade 3's ends with `<think>`), so the model writes only the closing tag;
  when the engine's split misses, or the model writes a second stretch, the
  gate moves that text to reasoning. Streamed, reply text that comes before any
  reasoning is held until a `</think>`, a tool call or the end (a working engine
  always sends reasoning first); after reasoning, only its first 1,000
  characters are held, so normal replies still stream.
- **A reply that only thinks** (owner, 2026-12-25): a local model's reply (this Mac's or the person's model server;
  chats and scheduled runs alike) that ends at the output limit with no text and no tool call is asked once more, at
  that first reply, thinking off. Before, OpenCode continued it twice and then failed the turn. The model proxy holds
  a reply's thinking back while it has nothing else, so the dropped reply never reaches OpenCode: not in the chat's
  history, not in a summary. A reply with any text or call arrives as it came, and the next call thinks as set.
  - Thinking is turned off, never set to a level: some templates refuse a level with thinking off (the summary's
    retry, which sent one, failed on those). llama-server and ds4-server get `reasoning_effort: "none"` (llama-server
    passes the template only what it knows), oMLX only the template's `enable_thinking: false`. The summary's retry
    sends the same. If the engine refuses the retry anyway, the first reply goes on as it came.
  - Only where the model thinks less that way: some templates have no off switch and no "none" level, and there
    llama-server leaves the level out, so the template's own default (higher than the list's, on some) would apply.
    The gate renders a short request with the model's own template (llama-server's `/apply-template`, oMLX's
    `/v1/tokenize`), as asked and with the retry's fields, once per model and settings. No difference, or no off
    switch and no "none" level: no retry (the reply goes on as it came), and the summary's retry keeps the thinking as
    asked. The person's model server isn't checked (its engine is unknown).
  - One retry per reply, shared with the retry for unreadable call markup: a second reply cut off arrives as it came
    (OpenCode's own handling); Stop ends the retry too. lamq takes its reasoning only at start, so there's no retry
    there (it would be the same request).
  - Cache: on templates that write the thinking level into the system turn (Qwen4, Gemma 4, Glimmer, Inkling), the
    retry reads the whole prompt again, and so does the next call. Elsewhere only the last reply is read again.
- **Key protection:**
  - A local model-call proxy in the server injects the real key or token, and engines run with a dummy. Keys
    are stored in the Keychain on the Mac or in the container's encrypted secrets file. In the container,
    the server runs as `krewbot` and the engines (so every command the agent runs) as `agent`; they share
    only the agent's folders, and `sudo` lets the server start just the two engine binaries as `agent`.
    The scripts the server runs to do that sit in a folder only `krewbot` can write (`engine-bin`,
    2026-11-12), so the agent can't replace them and have the server run its code.
  - `agent`'s home is `/data/home`, on the data volume (2026-11-10), so what the agent installs for itself
    (`~/.local`, pip, uv and npm user prefixes, its own tools) survives restarts and image upgrades. Only
    processes running as `agent` have its `~/.local/bin` on their PATH (sudo's `secure_path`), never the
    server.
- **Work runs below the server on Linux (2026-12-05).** The server keeps normal priority; every process it
  starts as work (the engines and so every command the agent runs, the browser and its renderers, the live
  view's ffmpeg, git for the memory, a move's tar) starts at nice 10 with oom_score_adj 500 above the
  server's own, at most 1000 (`core/low-priority.ts`), and everything it starts inherits both. A hosted machine throttled to its CPU
  baseline still gives the server the little it needs first (replies, timers, the relay link), and out of
  memory the kernel kills the work, not the server. The server's own processes (its network link, its flush
  before a hand-over, the synchronous steps it waits on) keep its priority; `low-priority.test.ts` lists them,
  so a new spawn can't forget. On a Mac nothing changes (the browser can be the person's own Chrome).
  - **Claude caveat (verified):** a few account calls (profile, usage, fast-mode) go straight to Anthropic
    with the token. If the dummy-token setup breaks because of them, the token is provided through the SDK's
    runtime token callback instead: held in memory, never in environment variables or files. This needs a
    hands-on test.
- **Chat storage is engine-neutral.** It uses the same shape as our protocol:
  - **Message fields:** author (user, agent or system/scheduled), time and chat.
  - **Parts:**
    - text;
    - attachment reference;
    - tool activity (friendly name, status, short summary, and the full input and output stored compactly);
    - approval link;
    - hidden **checkpoint**.
  - **Per chat:** engine session IDs for each engine.
  - Raw engine events are not stored.
- **Checkpoints:**
  - Both engines compact by 200k tokens of context (decision of 2026-11-22): Claude Code by its own default; for
    OpenCode the guard plugin lowers bigger models' limits to 200k, and OpenCode 2 compacts 15% under that (170k).
  - Whenever an engine compacts, the server stores its summary as a hidden neutral checkpoint:
    - OpenCode: the `session.compaction.ended` event's text;
    - Claude: the `PostCompact` hook's `compact_summary`.
  - **An answer that isn't a summary** (2026-12-18, 2026-12-19, 2026-12-21), on every OpenCode provider: one cut off at
    the output limit, a tool call, or one without any of OpenCode's template headings (a reply to the person's last
    message, say). It is asked for once more, thinking least, with at least 16K of room (more if the call had more)
    and a line saying to reply with the summary only. If that one isn't a summary either, or fails, KrewBot's own
    checkpoint takes its place (the template's headings, then the latest turns verbatim). Otherwise the compaction
    fails and the chat's reply is empty, or the older turns are replaced by something that doesn't hold them. The
    person sees none of this.
    - On a model on this Mac or the person's model server, the model proxy checks it (their calls pass it) and sends
      the retry.
    - On every other provider (API keys, the ChatGPT plan, OpenCode's free models) the guard plugin hands KrewBot
      each summary OpenCode receives (OpenCode's `http.response` hook, compaction calls only), whatever its API's
      format: chat completions, Anthropic Messages, OpenAI Responses or Google's generateContent, streamed or whole.
      KrewBot answers with what to use in its place, in the same format, or with the retry's body in the API's own
      fields (its output limit and reasoning setting). The plugin sends the retry itself, to the same address with
      the same headers, so it goes as the first call went: for an API key through the model proxy, which swaps in
      the key; for the ChatGPT plan and the free models with OpenCode's own sign-in, which never reaches KrewBot.
      It then hands KrewBot the retry's answer. Other calls pass untouched.
  - **Switching engines** builds the new session from the instructions, the wiki, the latest checkpoint and
    the messages since (trimmed). If there's no checkpoint and the history is too long, the server runs a
    one-time summary.
  - Old engine sessions are kept, so switching back resumes them natively.
  - Seeding a session:
    - OpenCode: a synthetic message with `resume: false`;
    - Claude: a prompt or system-prompt seed.

## 7. Memory and identity

- **Memory is two pages** (decided 2026-11-30), both in every prompt: **SOUL.md**, who the assistant is (it
  may edit it, and tells you), and **MEMORY.md**, what it knows about you (the Feed's interests under a Feed
  heading). The agent maintains them with its file tools; the folder is a git repo, committed once per agent
  reply that changed it.
- **Memory (decided 2026-12-02, replacing the two pages of 2026-11-30):** Meta Muse's mechanism (facts pulled from
  chats in the background, a page per person or topic, facts with their sources, a forget flow, a nightly
  summary), made smaller. To be built in three steps: (1) facts, pages, the index, the after-chat pass and the
  protection of the user's edits; (2) memory search, the nightly pass and NOW.md; (3) forgetting. Until each
  step ships, the two pages above it stay as they are.
  - **The folder** (`~/KrewBot/memory`, still a git repo, its history kept in the data folder since 2026-12-03, §9):
    - **SOUL.md**, who the assistant is: it may edit it and tells you; the passes never write it.
    - **USER.md**, who you are: name, how to address you, time zone, work, preferences. Small (~0.5k tokens)
      and stable, so it stays separate from MEMORY.md.
    - **MEMORY.md**, the other lasting facts (~2k tokens), and the Feed's interests under a Feed heading.
    - **NOW.md**, the nightly summary: current projects, commitments, open threads (~1.5k tokens).
    - **pages/<slug>.md**, one per person, group or topic (~1k tokens each). Line 1 is
      `<Name>: <summary>. Also: <other names, other languages>`, at most 200 characters. Slugs are
      `[a-z0-9-]+` only (a trust boundary); a taken one gets `-2`.
    - **INDEX.md**, one line per page (`[[slug]] <line 1>`, the slug when line 1 is missing), ranked by bullet
      count and how recently the page changed. Code rebuilds it in `Wiki.commitNow`, so every writer (a reply,
      a pass, an edit, Undo) keeps it current; it's excluded from git.
  - **Every prompt** gets SOUL, USER, MEMORY, NOW and the top 30 index lines (~6k tokens), most stable first
    (SOUL, the built-in instructions, USER, then MEMORY, NOW, the index) so prompt caching keeps the prefix. The
    check-in's prompt (`jobSystemPrompt`) gets the same. The news pass gets only the Feed section's lines. Friend
    sessions get no memory.
  - **Facts** are rows in the server's database (so backups and live migration carry them), after Muse's
    `memory.claims`: `facts(id, at, type, confidence, text, quote, chat_id, message_id, page, replaces, status,
    valid_until, reinforced_at)` with an FTS5 table over `text`. Types: fact, preference, event, relationship,
    boundary, correction; confidence high, medium or low; status active, superseded, expired or retracted. A
    fact is tied to its bullet by its exact text. No embeddings: the index does that job (below), and a vector
    column can be added later if it misses things.
  - **Who writes, one writer per fact:**
    - **The reply** writes only when the user says to remember something or corrects it. In `afterTurn`, the
      lines its commit added are recorded as facts from that message, with no model call.
    - **The after-chat pass**, 10 minutes after a chat goes quiet (or at start, for chats with messages newer
      than kv `memory.pass`): one hidden run with its own short prompt reads only the user's messages and the
      agent's replies to them, with USER, MEMORY and the index, and returns facts as JSON (type, confidence,
      text, quote, message id, page, the fact it replaces; line 1 for a new page). Code keeps a fact only if
      its quote is in the cited message and that message is the user's or the agent's reply (memory takes
      only what the user said or the agent concluded, never mail, pages or other people); a fact seen again
      bumps `reinforced_at`; a newer one marks the old one superseded and replaces its bullet. One commit,
      "Memory from <chat>".
    - **The nightly pass**, once a night and only if facts were added since kv `memory.night`: condenses each
      page over its cap, refreshes the pages' line 1, and rewrites NOW.md. When the server was off for more
      than a day, it's queued right after the next after-chat pass instead of running at start.
    - Both passes run on Sonnet on the Claude track (subscription or Anthropic key), otherwise the fast
      model (§6). No new setting.
  - **The user's edits win.** A bullet is tied to its fact by exact text, and a pass only ever replaces a line
    an active fact points at. When the user's edit or Undo removes or rewrites a bullet, its fact is retracted
    (a bullet only moved, regrouped or reordered, keeps it), so no pass touches that line again; a newer fact
    on the same subject becomes a new bullet. A pass reads and writes the pages under the wiki's lock and backs
    off when a turn is running, so it never overwrites an edit (step 1, 2026-12-02: simpler than `git blame`
    on commit subjects, same result). The nightly pass's condensed page or new NOW.md is rejected if it drops
    a line no fact points at, or the Feed heading.
  - **Finding things, LLM-wiki style:** the index lines in the prompt, then the page (file tools); else the
    whole INDEX.md (~55 tokens a page) or a grep of the folder; else `memory_search` (FTS5 over facts, each hit
    with its page, status, source message and the facts it replaced), then `search_chats`. The "Also:" names
    let a question asked in other words or another language find the page. Bullets from before this version
    have no fact rows: the index, the page or grep find them.
  - **Forgetting** (`memory_forget`): a plan first (pages, lines, facts, and what it can't reach), then on the
    user's confirmation, under the wiki's lock: the facts are retracted, the lines removed (a "Forget" commit
    Undo refuses), the matching messages deleted from `messages_fts` (the chats stay readable), and the
    folder's history rewritten with core git (`fast-export`, the lines dropped from every blob,
    `fast-import --force`, then reflog expiry, `gc --prune=now`, and the `memory.git.broken-*` copies deleted). It
    says "forgotten" only when no stored object and no search finds it. Commit subjects survive the rewrite, so
    edit protection keeps working (tested on a scratch repo, 2026-12-02). Out of reach, and the plan says so:
    backups (Time Machine, the user's own `/data` backups), telemetry already sent, compaction checkpoints and
    the engines' own session files.
  - **Existing users:** MEMORY.md stays as it is, and USER.md starts empty; the after-chat pass reads chats from
    the update on (its cursor starts at the newest message), and puts new who-they-are facts in USER.md. The
    nightly pass (step 2) can move old ones.
  - **Built (2026-12-02), in three steps:** (1) facts, USER.md, pages, the index, the after-chat pass and edit
    protection; (2) `memory_search`, the nightly pass and NOW.md; (3) forget. Settled while building:
    - The nightly pass runs in the first hourly tick from 2 to 6 local time unless it ran since 2 that morning, so
      a catch-up in the evening never moves it into the day. Its cursor is its start time. A page that changed while
      the model answered keeps that change; expired bullets are dropped from the model's text too. User lines are
      the lines added by `Edit …`/`Undo…` commits still on the page (`git log --grep`, no cap).
    - Forget matches whole words, any case ("ann" isn't "annual"), and refuses the memory's own file names
      ("memory", "user", "now"…). A page whose slug or line 1 names the subject goes whole, from every commit. After
      a forget the after-chat pass starts after the newest message (chats of the last minutes before it aren't
      remembered), and a pass that was running throws its result away.
    - The agent writes memory itself only when asked to remember or correcting; in a live run a free model wrote
      what the user said about themselves anyway until the instruction said so outright.
  - **Current facts and dates (2026-12-22):** the after-chat pass is given today's date and each message's date, so a
    date said as "this year" keeps its year; an end date or day before the day it was said is dropped. It's also
    shown the pages the conversation names (by name, other name, slug or a word of the name; at most 3), so a new
    value replaces the old line there, and it can only replace a line on a page it was shown. A first line that
    starts with the page's own slug names the same page. A struck-through bullet ends its fact and never becomes
    one. The nightly pass gets the facts that stopped being true since its last run (`<no_longer_true>`), so NOW.md
    drops them. A dated fact (an expiry, a deadline, an appointment, a birthday, an event; yearly for birthdays and
    anniversaries) keeps its day (`on_day`, `yearly`), whose it is (`asker`), the day it was last mentioned for
    (`told_for`) and whether the person asked not to hear about it again (`quiet`); a reworded line keeps them. The
    morning check-in (§11) mentions each once, 14 days ahead.
  - **Said from 9:00, and birthdays from calendars (2026-12-30):** what the morning check-in finds is said from 9:00
    local time (hosted: spread over the hour after), never earlier, and after 21:00 only what is on that same day; only the facts' ids wait, so one hushed meanwhile isn't said. The server also reads
    the birthdays the person's calendars mark as such (Google Calendar's birthday and anniversary events, the Mac's
    Birthdays calendar; Outlook marks none) and says those of people the person has told the assistant about, once,
    in the same message. A calendar set to ask before reading, or an app not on for check-ins, isn't read; the model
    never sees the events. A remembered date for the same birthday is folded in, and one that already has a reminder is
    left out. What was said or hushed is kept as a hash, without names.
- **Identity:**
  - **The assistant's name:** one name per assistant, its own: settings.json `assistantName`,
    what it calls itself and what the switcher, the account page, notifications and friends show. Renaming it
    anywhere (Settings, the account page through a joined device, `krewbot name`, the assistant's
    settings_update, the file) renames it everywhere; a hosted assistant sends it to the cloud's copy with its
    device list. A new assistant gets a generated name at its first start, from the curated list in
    `server/src/settings/assistant-names.ts` (about 200 short first names that read well in any language and
    aren't tied to a gender; never "KrewBot"). The first run starts with it in an editable field, with Another
    name (`settings.suggestAssistantName {avoid}`, never one of the device's other assistants) and Skip (keeps
    it); a container's log says how to keep or change it (`krewbot name`). An existing assistant still on the
    old default ("KrewBot", or none) gets a generated name once, at its first start on this version; a name a
    person set (kv `assistant.nameChosen`, set by any rename) is never replaced.
  - Built-in instructions are ours and update with the app.
  - The **SOUL.md and MEMORY.md cards** at the end of Settings → KrewBot open each page to read and edit, with
    Undo for the assistant's latest change.
    Only those two, as in Muse, here and in the assistant's panel (2026-12-02); `memory.get/set/undo` also take
    `user`, `now` and a page path, and `memory.list` lists the pages.
  - **Library → System files** (Mac, 2026-12-02, after Muse's Library): the assistant's whole folder (`~/KrewBot`)
    as a table (Name, Type, Last modified, Size), folders first, a folder opening in place. Any text file opens
    to read and save (`files.list/get/set`); hidden files and symlinks are left out, and a save over a newer
    change is refused. A memory page saved there is the user's edit (`Edit X`, so the passes keep its lines);
    `INDEX.md` is read-only, rebuilt by code. Any file, big ones included, gets Quick Look, Save (a download with
    progress, `GET /files/<path>` or a relay file channel's `file` op, streamed) and Delete (`files.delete`; not a
    memory page: the assistant forgets those). The iPhone's System files (Muse's, 2026-12-02) get
    them too (owner, 2026-12-04): Quick Look, Save or Share (the download, then the share sheet: Save to Files or
    send it on) and Delete in the file's menu, Delete on a swipe in the list. Quick Look's and Share's copies are
    temp files, removed when closed.

## 8. Agent tools: our MCP endpoint

The server runs a local MCP endpoint that both engines connect to. Every KrewBot capability is a tool on
it:

- reminders and schedules;
- chat search;
- Tracking and the Feed;
- mail and calendar;
- Tailscale status and sign-in;
- Mac tools (forwarded from the Mac app);
- the browser;
- vault-backed actions;
- proxied connectors.

Our server sees every argument, so it can enforce rules based on the arguments themselves (§9).

## 9. Permissions and approvals

Full detail is in [permissions.md](permissions.md).

**Modes:**

- **The Mac Host is sandboxed by default:** the workspace and memory folders only, enforced by
  `sandbox-exec` plus engine rules. The file tools may also read, never edit, the folder where Claude Code
  unpacks its built-in skills (`/tmp/claude-<uid>/bundled-skills`, approved 2026-11-09), so a skill it
  offers can load its reference files.
- **"Full access to this Mac"** is a toggle, always visibly badged. Turning it on is Ask-only: one tap
  from any paired device, or the agent's request approved with one tap (permissions model of 2026-11-15;
  it replaced "with the passcode" of 2026-11-08).
- **The container has no sandbox.** Chromium there runs without its own sandbox too: Docker blocks the user
  namespaces it needs, and the container is the boundary. The server checks at start (it maps a user into a
  new user namespace); elsewhere Chromium keeps its sandbox.

**Tiers (full access and the container):**

- **Allow:** local, reversible actions.
- **Ask:** anything external-facing (push, upload, ssh, publish, deploy, mail/messages, invites, purchases,
  connector writes).
- **Deny:** extreme actions (sudo, wipes, credential access, persistence, the agent editing its own
  permissions).

**Enforcement:**

- **One neutral policy** is the source of truth.
- **The guard logic lives in our server.** Each engine has a thin adapter that asks the server before every
  tool call:
  - OpenCode: a plugin (a folder, `plugin/krewbot-guard/index.js`) on the tool hook `execute.before`. It also
    gives each model request the turn's instructions and tools (the `context` hook), puts vault values into
    the command's environment (the shell hook), and only lets KrewBot's tool list through. OpenCode's own
    permissions allow everything except Code Mode's `execute` (it runs JavaScript that calls tools and
    fetches URLs out of the guard's sight), subagents, `question` and image generation;
  - Claude: a `PreToolUse` hook.
- **The server generates** each engine's native allow/deny config from the policy.
- **Layers:**
  - A: rules for our MCP tools based on their arguments;
  - B: the guard re-applies denies;
  - C: a deny-only `sandbox-exec` profile in full access, wrapping whichever engine runs. Claude's own
    sandbox is off.
- **Rejected:** D, a container egress allow-list.

**The permissions model (decisions of 2026-11-15; the doc "LocalMuse permissions model"):**

- **Two layers.** System permissions are the sticky boundary: macOS's (mirrored in Settings → Privacy &
  Security) and KrewBot's (full access, Chrome, Messages, connections, Start at login). Changing one is
  always the user's explicit tap; the agent can never loosen one (settings_update turns a loosening change
  into an Ask-only card). User permissions decide each action. **System permissions first, then the
  action:** a tool checks the macOS permission it needs before queuing its approval, so the mac_access card
  comes first and "Don't allow" there leaves no action card.
- **Kinds and scopes** (`server/src/permissions/kinds.ts`): every action that asks names a kind (push code,
  send data out, delete folders, send an iMessage…) and a scope (a host, a folder, a recipient, a site).
  Shell patterns map to kinds in the policy.
- **A connection's capabilities keep their own levels** (Settings → Connections): **Ask / Always / Off**
  (`allow`/`ask`/`deny` in settings.json). A card for one (kind `connection`, scope `gmail/send`) offers
  Always allow, which sets that level: one source of truth. Privacy & Security lists a connection's writes
  set to Always and points to the connection. Gmail's Send can be Always.
- **Not recommended, but possible:** Always on what speaks for the user to other people (sending mail, an
  iMessage, posting or sending a message on a website) shows a warning on the card and in Connections. On a
  website that's a click on post, publish, send, message, reply, comment, tweet or share, and Enter in any
  message box, whatever it's called (2026-11-16).
- **Every card names a kind and scope** (2026-11-16): a mail or calendar read at Ask is the connection's
  (`imap/read_email`), an invite is scoped to its account, and a tool from another service the engine
  brings is `other-tool`, scoped to its name. A command line with code KrewBot can't read stays Ask-only
  even when other parts ask too.
- **Levels:** Free; Ask (the card: Allow once / Always allow / Don't allow); Always (set only by the user,
  listed in Settings → Privacy & Security under "Set to Always by you" with Back to Ask, kept in the
  `always_allowed` table, out of settings_update's reach); Ask-only (one tap, never Always); Forbidden (no
  card). The agent never suggests Always.
- **A waiting card the rules allow now isn't left waiting** (owner, 2026-12-21): at each start (so after an update)
  and whenever an Always is added or details are saved, each waiting card is checked again. One that every Always
  now covers, one whose details are all saved, or (at start) a command the guard now runs with no card at all, is
  approved as the person would approve it: the run still on it is told to go ahead, and the card leaves their list.
  Paying and other passcode cards are never answered this way, nor are a friend's.
- **Crossing the sandbox has no Always:** the card says Allow / Turn on full access / Don't allow.
  run_outside_sandbox's Allow runs that command under the full-access profile; use_file copies one file in; with
  `just_read` the copy is deleted when that turn is over, however it ended (or at the next start).
  restart_server, remove_connector and transfer_cancel are Allow once too, with no Always.
  An approved command runs in an empty folder of its own (in `~/Library/Caches/krewbot-crossings`, which only
  these commands write: one for each run, removed when the command ends, and all emptied at each start), with its
  own temp folder (`TMPDIR`, `HOMEBREW_TEMP`), git kept from finding a repo above it or above a folder in the
  workspace (`GIT_CEILING_DIRECTORIES`), and only absolute PATH entries (cleaned after the login profile).
  Relative paths don't reach the workspace; the card's "Runs scripts from your assistant's workspace" line shows
  whenever the command goes into it (`cd`, `~` included, `-C`, `--prefix`, git there, a script there). The
  forbidden list and the run use the same folder.
- **Ask-only** (one tap from any device, no Always): money (buying, paying, ordering, booking, donating,
  subscribing, tipping, sending money or any price, in the browser too), devices, accounts, the model or
  provider, the `browser` settings (the user's Chrome and profiles), full access on, a longer app
  lock, the push key's IDs, a connection level loosened, an Apple app back on, sharing conversations again, the move.
- **Never the agent's, not even with a card:** `network`, `tailscale`, the relay, the gateway, the Google
  and Microsoft clients and `telemetry.url`: settings_update refuses them. Keeping the Mac awake is an ordinary change
  with Undo. Undo puts back only the keys its card changed (a list's items it added or removed), all of them or none
  when one changed since; what it turns back on is announced, as from Settings.
- **Tightening takes effect at once.** Full access turned off (from any device or in settings.json) stops
  every running turn and background pass ("Stopped: full access was turned off") and the engines' process
  trees, read with `ps` before anything stops (`turns/process-tree.ts`); a job detached with `nohup … &`
  whose command already returned isn't in any tree (a known gap, chosen over wrapping every command). A
  run_outside_sandbox command the user approved finishes. A skill turned off or a new model: running turns
  finish, and OpenCode's next turn waits for them and restarts rather than run on the old settings ("Waiting
  for another chat to finish…"). Chrome profiles unticked: pages already open stay until the task ends.
  Everything else (Back to Ask, connection levels, Apple apps, the vault) is checked at each action.
- **An approval is used only once its action ran,** so a macOS permission turned off in between (the
  mac_access card) doesn't use it up.
- **Passcode at pairing:** approvals are one tap from any paired device, so an iPhone paired while no
  passcode is set posts "Set a passcode? Without one, anyone holding your unlocked phone can approve
  things."
- **Inline code never asks** (`python3 -c`); `source` and a download piped into a shell ask (shell-code);
  `osascript` asks. A heredoc's body (`<<EOF`, `<<-EOF`, `<<'EOF'`) and a here-string (`<<<`) given to
  a command that only reads data (`cat`, `tee`, `grep`, `jq`…) are data, never commands: only the line that starts
  them is checked, plus the `$(…)` and backticks an unquoted body runs. Given to an interpreter (`node -`,
  `python3 -`, `perl`, `ruby`, `php`) it's that language's code, run as `node -e` would be, not shell commands.
  Given to anything else (`bash <<EOF`, `xargs git <<< push`, a loop's `done <<EOF`), inside `$(…)` or a subshell,
  piped on from its own command or from a group (`cat <<EOF | sh`, `{ cat <<EOF; } | sh`), on a command line that
  could hand it on (`>(…)`, `exec`, a subshell, a file descriptor past 2, or a shell, `source`, `env`, `eval` or
  `xargs` anywhere on it), with a delimiter that isn't a plain word, or never ended, the body is checked as commands.
  A pipe or a `{ …; } > file` elsewhere on the line doesn't reach it: a scan rebuilding its notes, or a filter piped
  on another command, doesn't ask (2026-12-21). `source FILE` / `. FILE` with a literal name that has a slash, on the line itself, when it is
  the line's only unreadable code, offers an Always for that one file (`source-file`, "Run the shell script
  ~/proj/.venv/bin/activate"). A name with a variable or pattern, a device file (`/dev/stdin`), a `~/` name on a line
  that mentions HOME, a relative name on a line that changes folder, a file the line also writes, a line that sets
  variables or shell options (`printf -v`, `shopt`…), or a source inside `bash -c`, `env` or `find` stays Ask-only. Compound-command keywords (`then`, `do`, `else`…), `case` patterns and function definitions, however they're
  spelt, never hide the command after them. A command word the shell would still rewrite (a pattern or braces in it),
  and the code `trap`, `alias` or `mapfile -C` run later, are checked or ask; a program that runs the rest of its line
  (`setsid`, `stdbuf`, `flock`, `watch`…) has that command checked. A plain function definition (`mk(){ …; }`) doesn't
  make a heredoc's body code, unless it's named for a command the line could mean instead (a data reader, a builtin, a
  heredoc's own command) or its body could run what the body wrote (2026-12-26).
- **Vault secrets** go freely to their own site; any other host asks, and is remembered (or set to Always).
  Only a plain `curl` can go freely (security review 2026-11-25, three adversarial passes;
  `vault/plain-send.ts`). Each pass found a leak in a wider rule, so the rule is a short list. The command is
  read as the shell reads it: quotes, escapes and `\` line continuations are fine, but `;`, `|`, `&`, `$`,
  backticks, redirects, braces, subshells, a comment or a `VAR=` prefix outside quotes (or `$` and backticks
  inside double quotes), or a new line inside a word, make it not plain. The program is `curl` or
  `/usr/bin/curl`, run as `/usr/bin/curl -q --globoff` (no config file, no URL globbing, nothing earlier on
  PATH the agent put there); wget never is (macOS has none, and it names its file after the URL). Options:
  only `-s -S -f -L -i -I -k -G -4 -6 -v`, `--fail-with-body`, `--compressed`, `--http1.1`, `--http2`,
  `--no-progress-meter`, `--create-dirs`, `--url`, `-H` (not `Host:` or `@file`), `-d`/`--data*`, `--json`,
  `-F`/`--form`, `-X METHOD`, `-u`, `--oauth2-bearer`, `-A`, `-e`, `-o`, `-T`, `-D` (file names never hold a
  placeholder), `-m`/`--max-time`, `--connect-timeout`, `--retry`, `--retry-delay`, `--url-query`, and `-w`
  with only the reply's numbers (`%{http_code}`, no
  `%{url}`, `%{json}`, `%output{…}` or `@file`); short flags are read letter by letter. With `-L`, a secret
  may be only in `-u` or an Authorization or Cookie header (curl drops those on a redirect to another host).
  Every word that isn't a flag or its value must start with `http://` or `https://`, and its host is read
  from there (userinfo can't hold `/`, `?`, `#` or `\`). What runs is rebuilt from the checked words, each
  single-quoted, the placeholders filled inside them; it never runs in the background (refused with the
  reason: that output would come back unmasked), and values are masked percent-encoded, in hex, and in base64
  at each of the 3 byte alignments (a command's own `| base64`), and `-u`'s value as curl sends it in a Basic
  header (attached or not, with the `:` curl adds when it has none). Security audit of 2026-12-03: `-v`,
  `--verbose` (and `--trace*`, never listed) with a secret make a send not plain, so it asks (#12); an
  `http://` target or `-k` never goes silently either (#41): a `vault-unencrypted` card ("Send a vault
  secret without encryption to http://host:port") whose Always is for that exact site (scheme, host and
  port), none when several; https without `-k` stays silent. The container image has `/usr/bin/curl` for it. Anything else, git included (a clone keeps the
  token in `.git/config`), asks; the agent's instructions say how to write a plain one (save the reply with
  `-o`, read it in a second command). Every such card has an Always (the owner, 2026-11-26: the risk is
  small, and the card shows the command): its scope is `<secrets> → <hosts>`, the hosts as the command names
  them (a redirect's file isn't a host), or `<secrets> → any command` when it names none, so an Always for
  one secret never covers another. Its kind is `vault-send` ("Use “gh” in commands that mention
  api.github.com", "Use “gh” in any command": the Always covers any command naming the host, and its button
  says so, "Always use “gh” in commands that mention api.github.com", the approval's `alwaysLabel`; audit
  2026-12-03, #18); a card for the secret's own site in a command KrewBot can't check says so ("Use … with
  api.github.com in this command"). An Always given before, `vault-other-host` for a host (any secret),
  still counts; that kind stays the browser's (typing a secret into another site, subdomains covered). A
  secret with no site remembers the hosts of any approved command, not only a plain one.

**Security review of 2026-11-25 (decided by the owner, one by one):**

- **Apps loosened by the agent are Ask-only:** through settings_update, a connector tool or `*` leaving
  `deny`, set to `allow`, or removed while it asked or was denied, and an app taken off
  `connectors.disabled`, are loosening changes (as for connections), never just an Undo. A tool is compared
  by the level that applies to it (its own, else the app's `*`), so removing a tool's own deny under
  `"*": "allow"` loosens too. These stay Ask-only, with no Always (the owner, 2026-11-26): an Always would let
  the agent loosen its own limits.
- **The `open` side door is closed:** the sandboxed profile denies LaunchServices (`lsopen`), since an app
  `open` starts runs outside the sandbox (`open x.command` ran anything). Opening a file, folder or link on
  the Mac goes through run_outside_sandbox's card, and so does `osascript` telling an app that isn't running
  (it would start it: "File permission error. (-54)"); the agent gets a hint for both. Unlike other
  crossings, these cards have an Always (the owner, 2026-11-26): `open` for one app (`-a`), web links, or one
  kind of document (pdf, images, office files, text, media…), kind `open-apps`; osascript for its app, the
  same `control-apps` Always as inside the sandbox (heredocs too). After the UX pass (2026-11-26): `open -a`
  any app that doesn't run what it opens, whatever the files; folders; more document types; mail links, Maps
  links and System Settings panes; a leading `cd <folder> &&`. None for scripts, installers, app bundles,
  files given to Terminal-like apps or by bundle id, other link schemes (`ssh:` opens Terminal), `--args`,
  or osascript with `do shell script`. The agent is told to send `osascript … tell application` straight
  to run_outside_sandbox (one card), to run only the `open`/`osascript` part there, and that 9222 and the
  browser's ports are closed (use `--remote-debugging-port=0`). Full access is unchanged.
- **Chrome's DevTools ports are closed to the agent:** the server picks KrewBot's Chrome debug port at start
  (three reserved and closed from the start, the first free one used at each launch, plus the port a Chrome
  from an earlier run left in DevToolsActivePort; binding them is denied too) and every sandbox profile (sandboxed, full access, run_outside_sandbox) denies connecting to it and to 9222,
  on any address (`*:port`; `localhost:port` misses `::ffff:127.0.0.1`). Whoever reaches the port drives the
  browser with no card. A pipe instead of a port wasn't chosen: Chrome starts through `open -g -j` to stay
  hidden, and `open` can't pass the pipe. **Known gap, accepted (owner, 2026-11-26):** with full access,
  `open` still starts apps freely (blocking it would break full access), and an app it starts (Terminal
  running a `.command`) runs outside every profile, so it can reach the port and drive the browser without
  the browser's cards. Sandboxed, `open` is closed and the gap isn't there.
  On Linux (the container, hosted machines), where the agent has no sandbox, KrewBot's Chromium has no port at
  all: it's driven over `--remote-debugging-pipe` (security audit 2026-12-03, #10). Its policy blocks `file://`
  (`URLBlocklist`: it runs as the server user, which can read the secrets), and the container's Xvfb takes
  only the server user's cookie (`-auth`, a 0600 Xauthority), so the agent can't watch or drive its window.
- **The browser-harness gate** lets through only what browser-harness itself sends (security audit
  2026-12-03, #11: an allowlist built from browser-harness 0.1.13's source, checked by `harness-gate.test.ts`):
  navigate, reload, history, screenshots, layout, side-effect-free `Runtime.evaluate` (only its expression,
  `returnByValue` and `awaitPromise` are passed), read-only DOM, a fixed `*.enable` list, and mouse and keys
  on the page's own session only (a frame's session would skip the hit test). Anything else is refused and
  logged. Network events carry no Cookie or Set-Cookie header and no `*ExtraInfo` event goes through. Enter
  and Space count by key code too (13, 32). Once a password or vault secret was typed into a page (the
  login card, `{{vault:…}}`), its `js()` answers only the harness's own reads (`page_info`, `wait_for_load`)
  until it goes to another page (#19): an expression could read the field and hand it back in a form masking
  doesn't catch. It checks every press, whatever its button (`"none"` included: pointerdown still fires).
- **Accepted:** the Mac app trusts whatever answers on 127.0.0.1:47110 in host mode (only another macOS user
  on the same Mac could exploit it). **Skipped:** checking the App Attest assertion counter at the relay.

**Security audit of 2026-12-03 (the sandbox and the folders the agent writes):**

- **The kernel profile is the boundary where the string guard can't be** (inline code runs freely): the
  sandboxed profile refuses Apple Events (`appleevent-send`) except to the apps set to Always for "Control
  other apps" (an allow to that app's bundle ID; the card's button reads "Always for <app>"), and the Shortcuts
  command. Driving any other app, from a script or osascript, goes through run_outside_sandbox's card, and the
  guard sends `osascript` to an app not set to Always there directly. No Always for apps that run code (Finder,
  Terminal, iTerm, System Events, Script Editor, Shortcuts, Automator…). Both profiles refuse launchd job
  creation and writes to the crontab folder; full access keeps Apple Events.
- **The run folder and the OpenCode guard plugin are the server's:** every profile denies writes to the run
  folder (the Claude sandbox wrapper and profile, written again before every start) and to the plugin's own
  folder in the data folder (`opencode-guard`; in a container, read-only to the engine user), written again and
  checked before every OpenCode start. The plugin's check-in secret is read once and taken out of OpenCode's
  environment, and `/ready` takes it once. OpenCode's global config folder (`OPENCODE_CONFIG_DIR`, where it loads
  plugins and an `opencode.json` from) is the server's too, empty and locked the same way (`opencode-config`),
  for every OpenCode (chats, friend sessions, sign-ins); `XDG_CONFIG_HOME` stays the engine's, for other tools'
  config. Project config stays off. Before a process runs its first turn, its plugins must be the guard and
  OpenCode's built-ins only (by source type), else the turn doesn't run.
- **The memory's history is private:** its git repo lives in the data folder (`memory.git`; a `memory/.git` is
  moved there once, its hooks and config replaced), every git call runs with no hooks, fsmonitor, system or
  global config, so no filter or diff driver runs, and live migration carries it as its own area. The server
  reads and writes memory pages and Spaces only as regular files reached without a link (a linked page reads as
  empty, and is logged; a write replaces a link instead of following it), and copies attachments into the
  workspace only as new files, never through a link.
- [Public research](permissions.md#public-research) describes the narrow exception for an ordinary
  search copied from the user's request and the separate checks for sensitive queries.
- **Uploads read like curl and wget read them** (`--json`, `-F`/`-T` attached, `@file`, `--data-*`, `-G`,
  `--url-query`, `-K`; wget's `--post-*`, `--body-*`, `--method`, `-e`): a speed bump, not a boundary (a GET
  with data in its URL and inline code still send). Except after content from outside in a turn (an email, a web
  page, an app's result…), until the person's next message: a web fetch, curl or wget whose link carries data (a
  query value bigger than a flag like `rules=1`, a path over 100 characters) to a site they didn't name or set to
  Always, and that no result this turn showed (a page's own link), asks, "Always allow <site>"
  (permissions.md). gh's read allows and git's push ask are matched on the
  subcommand (git's global options dropped).

**Every ask can be eased (the owner's guideline, 2026-11-26):** for anything the agent asks about, the user
should have a way to stop being asked when they want it: an Always scoped as narrowly as makes sense, or an
opt-in only the user can set. Defaults can stay strict (Ask-only). Only the user sets these, never a tool.
Kinds that don't have one yet are listed and get one by decision, kind by kind; until then they stay as
they are. Buying's easing is the spending budget below; app loosening stays Ask-only (the owner,
2026-11-26).

**Spending budgets (designed 2026-11-26 with the owner, one by one, then revised after an adversarial review
the same day; not built).** Buying stays Ask-only, a "Buy something" card every time, except within a
budget the user approved. This supersedes "paying is never Always" (decision 12) for budgets only.

- **Before budgets: every payment is a purchase action (owner, 2026-11-26: its own PR first).** The
  browser-harness gate uses the same check as the browser tools (prices, checkout pages, reservation
  commits like "Complete reservation", a checkout's Continue), and a click inside a known payment
  provider's frame (Stripe, PayPal, Adyen, Braintree, Google Pay, Apple Pay, Shop Pay, Klarna, Affirm)
  is a purchase. Today the harness checks only the button's wording.
- **The budget card.** The agent asks with a tool before paying: amount, currency (ISO code), sites, what
  it's for, end date. The card shows those from structured fields, never the agent's prose alone: "Any
  payment on these sites by this chat, up to $100 USD, until 20 Dec. The description is the assistant's."
  Sites one per line, with their registrable domain. It's Ask-only (one tap, no Always: it is the easing);
  the user can lower the amount, edit the date and remove sites on the card. No ceiling, but the end date
  defaults to at most 30 days (a schedule's own end if sooner), the card shows the other open budgets and
  their total, and the user can set a maximum (settings.json, `purchases.budgetMax`; the agent can't
  change it: a critical setting).
- **The amount is the agent's (owner, 2026-11-26).** Just before a payment click, the agent declares it:
  amount, currency, and what it's for. It must declare the whole commitment: due now plus anything held or
  charged later (a no-show or cancellation fee at full value, $50 × 2 = $100; the rest due at a hotel; a
  subscription's first period, with recurring charges never covered). KrewBot checks the declaration
  against the budget; the next purchase click in that tab, on a listed site, within 10 minutes, is covered.
  No declaration, or one that doesn't fit, gets the Buy card. The notification and the budget's payment
  list say which part is a hold.
- **Sites.** Only the listed ones, by exact host or a listed subdomain. On an open marketplace (Tock, Resy,
  SevenRooms, Eventbrite, Etsy, Amazon, Toast, Square sites…) a site is host plus path (the venue's page),
  never the whole marketplace. Payment processors' pages (checkout.stripe.com, paypal.com, squareup.com…)
  are never budget sites: a payment there counts for the merchant whose page opened it (the tab's previous
  page or the popup's opener). A bank's 3-D Secure page is never covered. A Buy card on an unlisted site has
  an "add this site to the budget" box, off by default, saying "lets up to $X more go to that site with no
  card", never for a processor or a whole marketplace.
- **Who can spend it (owner, 2026-11-26).** Exactly one chat (and the workers it starts) or one scheduled
  task (all its runs). A budget asked while creating a schedule belongs to it; editing that schedule's
  instructions ends its budget. A budget in the main chat lasts at most 7 days.
- **Accounting.** The amount is taken off before the click is sent, in one step (two tabs or workers can't
  both fit in what's left). Nothing is added back automatically (a decline, a refund): the user can, in
  Settings. A checkout's later steps (Use this address, then Place order) reuse the same declaration in the
  tab until a confirmation page or 30 minutes. Another payment for the same amount on the same site within a
  day asks ("Pay again?"): a retry shouldn't pay twice.
- **Telling the user.** Each payment from a budget sends a notification to every device ("Allowed a $20
  payment on resy.com, plus a $100 no-show hold · $80 left"), linking to the chat. Settings → Privacy &
  Security lists open budgets with each payment (time, site, page, amount), what's left, and Remove.
- **Where it lives.** A database table, like Always choices: settings.json is the agent's to write (with
  cards), budgets aren't. A CLI path lists and removes them (`krewbot budgets`). New: the budget-request and
  payment-declaration tools (and their manual entries), the card's editable fields (protocol, both apps),
  the notification, and the check in the browser tools, the harness gate and keys. A one-time checkout approval
  belongs to the original worker, page and action. Its parent cannot reuse it at the same store.
- **Currency.** A budget is in one ISO currency. A declaration in another currency asks.

See [the approval lifecycle](permissions.md#approval-lifecycle) for delivery, ownership and expiry.

**Access request card:**

- The agent asks for any off-by-default capability (Messages, Full Disk Access, connectors, cookie import)
  with one standard card: "Allow X? Needed to: …".
- Full access is requested with settings_update and approved with one tap (Ask-only).

## 10. Mail, calendar, Drive and connections

> **Changed 2026-11-15:** Gmail, Google Calendar, Google Drive and Outlook now come through Composio as
> apps (§15), each person signed in to their own Composio account. KrewBot's own Google and Microsoft
> sign-ins, the Drive tools and the Google/Microsoft client settings are removed. On the first start after
> the update, old Google and Microsoft accounts are removed (Google's grant revoked; Microsoft has no
> revocation for public clients, so its refresh token is deleted) and the user is told once what to
> reconnect. IMAP/SMTP + CalDAV accounts stay as below. The check-in asks Composio Gmail and Google Calendar
> for anything new before it wakes the model. What follows about Google and Microsoft is history.

- **One tool set:** search, read, draft, send (with approval), move mail to Archive, Trash, Junk, the inbox or a
  folder (`mail_move`), flag or unflag mail (`mail_flag`; both the connection's "Archive, move, delete and flag
  emails", Ask by default; the card names each message), and calendar read/create/move/cancel (invites to others
  ask). Each tool takes an optional account and defaults to all accounts.
- **Saving attachments as files** (`mail_save_files`, 2026-12-29): reading an attachment keeps its text in memory
  only; to work with the files themselves (one PDF made of the week's reports, say), the agent saves an email's
  attachments into the workspace folder "from mail", which the Library shows on the Mac, the iPhone and hosted. A
  Mac folder only when the person names one, copied from there with the agent's file tools under their usual rules.
  No card: saving is a small change that can be undone (deleted in the Library); sending a saved file on keeps its
  card. These are other people's files, so each is saved as it came under a safe name of its own (the last part of
  its name only, no control or invisible format characters, no leading dots, at most 200 bytes, never over another file: "name (2)"), never through a link,
  never made runnable (0644), with where it came from (account, sender, subject, message) noted in
  `from mail/.sources.json`. At most 10 files and 60 MB per call, 25 MB each, and only while the disk keeps 500 MB
  free (small hosted machines). It's its own tool, so background passes with an allow-list (the check-in) can't save
  files. Gmail and Outlook (apps): the agent gives the app, the message id and each attachment's id and name as
  the app showed them; the server runs the app's attachment action itself (Gmail `GET_ATTACHMENT`, Outlook
  `DOWNLOAD_OUTLOOK_ATTACHMENT`) and fetches the file from the https link Composio gives (no redirects, within the
  size limit), so the bytes never pass through the model. Only while that action's permission is Allow; Ask or Off
  is said, and the person can change it in Settings → Connections.
- **Combining PDFs** (`pdf_combine`, 2026-12-29): PDFs of the workspace (saved mail attachments, say) joined into one
  new PDF there, in the order given, with a contents page first that lists each part's title and the page it starts
  on. The joining is pdf.js's (in unpdf), run in the file reader's own locked-down process (no network, no files,
  limited memory and time), as these are often other people's files; at most 50 files and 50 MB. The contents page is
  HTML printed to PDF by a short headless run of the Chrome or Chromium already on the machine (every script shows),
  on an empty profile and outside the browser's memory cap; with no browser there, the PDF has no contents page and
  the agent says so. Nothing is installed for it, and no file is changed or replaced.
- **Answering invites** (`calendar_respond`: accept, decline or maybe): sets only the account's own PARTSTAT, on
  every occurrence, with the event's ETag, and the CalDAV server sends the organizer the reply (RFC 6638). A server
  that doesn't advertise `calendar-auto-schedule` (iCloud does) is refused rather than left with an unsent answer.
  The card ("Decline “Design review” (Fri 18 Dec, 10:00) as … (notifies …)") shows whatever the connection's
  level, as it reaches the organizer; its Always (kind `calendar-reply`) covers one account and one answer.
  `calendar_list` marks invites from others with their answer (`[invite: needs-action]`) and shows the start of an
  event's notes (its first 200 characters, on one line; `mac_calendar_events` shows them the same way). Apple Calendar on the
  Mac can't answer: EventKit can't set the user's own participation status, so invites there are answered
  through the CalDAV account.
  The account is recognised under all its addresses: an iCloud address's aliases at icloud.com, me.com and
  mac.com, and whatever the server lists in the principal's `calendar-user-address-set` (fetched once per
  server and login, kept for the process).
- **Folders a search covers:** `mail_search` and `mail_read` look in every folder but Trash, Junk and Drafts (and
  what's inside them), found by the server's flags, and by name for a folder without one; `in:inbox` searches the
  Inbox only. Folders are read two at a time, on two connections (one where the server refuses a second), one search
  or thread at a time per account; one the server lists as empty isn't opened. From its turn on, the folders get at
  most 20 seconds, and one folder at most a third of what's left (the Inbox three quarters; 5 seconds at least);
  then the text at most 10 more, or 30 for a thread, where a message whose text didn't come says so. A folder that
  fails or isn't reached is named in the result, so an empty one never reads as "no such mail". A mail in several
  folders is listed once, not from All Mail when it's elsewhere too.
- **Attachments (IMAP accounts):** `mail_read` lists a message's files (number, name, type, size) and reads one with
  `file`, in parts like a body. `mail_search` looks inside files when no email matched and no folder was missed, or
  when the model asks (`files`): newest first, the last 12 months unless the search has dates; its sender and date
  filters apply, and each word may be in the file or in its email. Same permission as reading email; the text counts
  as written by someone else.
  - *Types:* PDF with text, Word (.docx), Excel (.xlsx), plain text, CSV, web pages and calendar files. Not scans,
    pictures, zip files, files with a password or the older Office formats: the answer says which and why, or how many
    there were. It also names files read only in part (over 2 million characters, or a PDF with pages that are pictures).
  - *Limits:* a search 20 seconds on top of the normal one, 25 files and 40 MB in all (shared by the accounts
    searched), 10 MB and 5 seconds a file; opening one 20 seconds and 25 MB. The answer says how far back it looked and which files
    it couldn't read, so it never reads as "there's nothing".
  - *Untrusted files:* each is read in a process of its own (`server/src/files/`), one at a time, which has no network,
    can't start or signal other programs, and can't write files or open the person's (seccomp on Linux, `sandbox-exec`
    on a Mac). The server kills it at the time limit or above 512 MB, and takes only text of a limited size from it.
    On Linux it gets only memory that's free, leaving 100 MB; with under 250 MB free it isn't started, and after one
    more try the answer says to ask again later. After 60 seconds of computing it ends even without the server. Unpacking stops at 60 MB. Where the process can't be locked down, nothing is read.
  - *Kept:* nothing on disk. The text stays in memory for up to an hour, 20 million characters in all, and goes when
    the account is removed.
- **Message ids are visible** (2026-12-19): `mail_search` lines and each message in `mail_read` show the
  message id next to the thread id, because `mail_move` and `mail_flag` act on message ids and the model has no
  other way to learn them.
- **Supported accounts:**
  - Google (Gmail and Calendar);
  - Microsoft 365 and Outlook.com (Graph);
  - IMAP/SMTP plus CalDAV: iCloud, Yahoo or any server (app password kept in the secret store).
    For Apple mailbox domains, [MailAccounts](../../server/src/mail/mail-accounts.ts) follows
    [Apple’s username guidance](https://support.apple.com/en-us/102525). IMAP tries the mailbox
    name first and the full address once if login is rejected. SMTP and CalDAV keep the full
    address. The iCloud preset ignores a hidden username from Other. Only a verified configuration is saved.
    [TLS tests](../../server/test/unit/icloud-mail.test.ts) cover both forms and reconnects.
- **Multiple accounts at once.** Everything shows its source account.
- **Tokens stay on the server.** The agent never sees them.
- **Signing in:**
  - The Mac uses a browser redirect.
  - For a container, the Mac or iPhone does the browser sign-in and hands the redirect to the server,
    which exchanges the code (see the 2026-11-07 decision). Gmail is not available through the device-code
    flow.
- **Google app (decided after verification):**
  - A **default shared client ID** owned by the project owner, unverified, for the first 100 users (the
    owner and early testers). Users see a warning screen, and the app runs in production mode, not testing.
  - A **guided "use your own Google project"** setup (about 10 minutes, free, no review) is always
    available.
  - **As built (2026-11-08):** the default is the project's **iOS-type** client (public ID, no secret,
    PKCE), compiled into the server. The iPhone uses it through its URL scheme. The Mac uses it the same
    way (the system's web sign-in sheet) unless the user imported their own Desktop client, which then wins
    and uses the Mac's loopback. A user's own iOS client ID overrides the default too (settings.json `google.iosClientId`, not
    from the iPhone, which says "Connect Google from your Mac." when it can't sign in). Signing in from the
    terminal (the server's own loopback) needs the user's own Desktop client. A hosted assistant shows no
    client setup at all (2026-11-13).
  - If verification and the yearly security assessment (CASA) are never paid for, the default switches to
    bring-your-own.
  - Facts:
    - Gmail read, modify and compose are restricted scopes;
    - there is no exemption for self-hosted servers;
    - CASA costs about $540–4,500 a year.
- **Microsoft:** a default app ID owned by the project owner, plus an override. Some company tenants require
  admin consent.
- **Apple Calendar and Reminders** stay Mac tools (§13).
- **Google Drive** (2026-11-09): drive_search (words or Drive's query syntax, or a folder's contents),
  drive_read (Docs and Slides exported as text, Sheets as CSV, text files as they are; any file can be
  saved into the workspace), drive_create (text, a workspace upload, a folder; optionally converted to a
  Google Doc, Sheet or Slides) and drive_update (rename, move, replace content). Reads cover every account
  in Drive; writes need the account when there are several. Scope: `drive` (restricted, like Gmail's).

**Connections (2026-11-09).** Settings → Connections replaces the Accounts tab: a settings-style grouped
list with **Your Device** (Apple Calendar, Reminders, Contacts) and **Productivity** (Gmail, Google
Calendar, Google Drive; See all adds Outlook, other mail and the custom connectors of §15).

- **Google accounts join each connection separately.** Adding an account to Gmail, Google Calendar or
  Drive asks Google only for that scope (`include_granted_scopes` keeps the others), so Drive doesn't
  widen what a Gmail user granted. `accounts.services` records which connections an account is in (NULL
  for older rows: whatever their scopes allow). Taking an account out of one connection keeps its token;
  out of its last one, the account is removed and the grant revoked. A default sign-in
  (`krewbot connect-google`) is Gmail plus Calendar, as before; a setup card asks for the connections
  it lists. Outlook and other mail accounts carry
  mail and calendar together, so they're one connection each.
- **Permissions.** Each connection lists capabilities as read and write permissions (mail: search and
  read, drafts, send; calendar: read, create, move and cancel; Drive: search, read, create and upload,
  edit; Apple apps: read, and add or change). The user picks **Allow / Ask / Deny** for each; choices live
  in settings.json (`connections.permissions`, defaults omitted) and the tools check them before acting:
  deny returns a refusal the agent can relay, ask queues the usual approval (§9), allow runs. Tools whose
  every use is denied aren't listed to the agent. Sending mail is Ask or Deny only, and with Allow the
  tools' own rules still ask (invites, events with other people). Defaults keep the old behaviour, plus
  Drive edits ask.
- **Apple apps** are on unless turned off (`connections.off`); macOS's own permission is asked by the
  Mac app on Connect, and the row shows View only once macOS allows it.
- Permissions are per connection, not per account.
- The apps get the list from `connections.list` and the `connections.changed` event.

## 11. Proactivity: background check-in, Tracking and the Feed

**Background check-in:**

- **Timing:** every 2 hours from 07:00 to 22:00, plus a morning pass. Configurable, and can be turned off.
  On a hosted assistant (`gateway.url` set) each check-in runs a stable 0–60 min after its slot (Cost 3,
  2026-11-12; 0–10 min until 2026-12-08): the offset comes from a hash of the assistant's id (`checkInOffsetMs`, nothing stored), so
  hosted assistants on the default schedule don't all wake in the same minute. The slots themselves, the
  settings and the news pass's place after the morning check-in don't change. User schedules and
  reminders are never shifted; they fire on time.
- **How it runs:** a hidden session on the fast model. It reads what's new in mail and calendar, with wiki
  context. It updates Tracking and the Feed.
- **Alerts:** it posts and alerts when something becomes urgent, when a newer mail or event changes an urgent item's
  amount, date or time, and once on the day an urgent item is due. Message and alert go out together when the check-in
  is done, in the chat the item is from (a worker's: the chat that started it; an archived one's: the main chat).
  Snoozed items are said once the snooze ends, if they weren't yet. A check-in that fails only says
  urgent items the person never heard of; the next one says the rest.
- **What it posts:** one line per item, in the model's own words: it ends with `<To-do id>: <one or two sentences>` for
  each urgent item, and the server posts the ones the person doesn't know yet. For the run the items are numbered T1, T2, … (in the
  list, the To-do tools and those lines): models get the long ids wrong. A line about an item that's due today or
  overdue makes it urgent if the model didn't mark it (unless it took it off urgent in that check-in). An item without a line, or from another chat than the main one
  (the model has the owner's mail and memory at hand), gets its title and status.
- **Nothing twice** (`src/checkin/told.ts`): the model decides what's urgent, the server whether it was already said. It
  keeps what it said of each item (in `kv`, 180 days) under the item's mail thread or event, or its id if it has none;
  another thread or event is another item, however alike. An item already told is said again only if:
  - it's due today, by a date set before this check-in (once that day; not one a check-in moved to today, or once due
    to tomorrow, by itself);
  - this check-in changed its date or an amount or time it names, and its thread or event had something new. When the
    server can't see that (an app's item, one without a source), a new amount counts, and a date that comes closer
    (an app's item: any new date, unless it was due already);
  - it was closed, and a newer mail in the thread brought it back.

  An overdue item the model moves to today by itself isn't said again; with a newer mail in its thread it is, since the
  server can't tell whether that mail gave the new date. (So a mail that changes nothing can bring one
  repeat; so can every such move of an app's item, whose news the server can't see.)

  What the person changes in a chat isn't told back to them, except on its due day. An item also counts as told if a message the assistant
  sent on its own (a watch, a task) names all its amounts and times, two at least, and fits this item better than any other
  (on its due day it's said all the same, unless that message was from the same day). In doubt, it's said.
- **Remembered dates** (owner, 2026-12-22): the morning pass mentions each dated memory fact (§7) once, about 14
  days before its day, in one message with an alert: only the current version, never one the person asked not to
  hear about again, and not one the model says is already on the calendar, in a reminder or a scheduled task (a
  `Covered: <ids>` line, taken out of its message). A guest's dates go only to the chat they came from (gone with
  it), and the owner's check-in isn't given them. Learned with less than 14 days to go: the next morning pass.
  Check-in off: never.
- **Cheap skip:** if no **new** email arrived and the calendar didn't change, there's no model call. The
  morning pass never skips.
- **After a check-in that didn't finish** (a model error, a throw, the Mac going to sleep, a restart mid-run): the
  next one looks back to when the last one that finished started, for mail and calendar apps as for accounts (whose
  cursors move only on success); once check-ins have failed for more than 24 hours, only that far back
  (`MAX_CATCH_UP_MS`). While it goes over a failed run's window, its own To-do calls don't add back an urgent item
  for the same source that the person closed since the window's start, so nothing they dealt with alerts twice; the
  person's own actions are unaffected. A failed run's slot isn't retried (one stopped by sleep runs on waking); the
  next slot covers it.
- **Tools: an allow-list** (2026-11-08). It reads mail, calendars, Tracking, the Feed, past chats and
  schedules, saves drafts, and edits Tracking, the Feed and feed.md. Nothing that sends, schedules,
  installs, browses, searches the web or changes settings, so email content can't leave or run later.
- **Renewals and price increases (2026-12-30, `src/checkin/renewals.ts`):** a yearly plan renewing, a trial ending or a
  price going up goes to To-do through the check-in's own tool, `note_renewal`, with the amount, the day and the
  sender's address. The server checks it first, since fake renewal mails are common: the mail is there, from that one
  address, whose name or domain is the service; its text says that price and that day; and the same address sent a receipt
  or a welcome mail earlier (two weeks for a renewal or a price; three days for a trial, and then both mails speak of a
  trial; by when the mail server took them or what the mailbox calls old, not by their own date). A mailbox that doesn't answer is asked again the next mornings. The service is a plain name and the price an amount, so no link or phone number gets
  through. What it refuses stays out of To-do, the Feed and what's said for the rest of that check-in
  (`src/checkin/refused-mail.ts`): what the run's own calls already made of that mail is put back, never what the person
  did meanwhile, and after it a new entry needs a source that exists. Monthly renewals: nothing. Mail through an Outlook app isn't covered yet. Where looks are on, it's also said
  once with the dates from 9:00: a renewal or a trial's end 7 days ahead, a price increase the same or the next morning; not when its
  To-do is closed, a reminder names it or a message was already about that mail. It counts toward the day's 3, and waits for
  the next morning when they're used up.
- **Plans next to the news (2027-01-01, `src/checkin/plan-links.ts`; alpha `proactive`):** under each new mail and each
  changed event the check-in is shown the person's open plans it may be about, found by the server without a model:
  - **Certain:** the same mail thread or event as an open To-do (`gmail:`, `cal:` or the Gmail app's thread link).
  - **By address:** the sender is a guest of an event in the next 30 days (one calendar read per account, only when
    there's mail from someone), or someone a wait for an answer (a follow) is for.
  - **`maybe:`, by name alone:** the sender's name (whole, or its first part of 3 letters or more) in a To-do, a
    reminder, a scheduled task, a follow or an upcoming event's title. It comes from the sender, so anyone can give
    themselves a name; it's listed after the rest.
  - **For a changed event:** a To-do from it, and To-dos, reminders and tasks that name its title (4 letters or more)
    whole.

  At most three for a piece of news: the ones by thread or address first, then the nearest. Mail from the person's own
  addresses and from automated senders (no-reply, notifications…) isn't matched. Only the owner's reminders, tasks and
  follows are used, never a guest's, and not the morning brief. When news is listed with a plan, the instructions say a
  clash is a conflict to resolve (a To-do naming both) and that the plan itself isn't changed; the check-in can't change
  events, reminders or tasks anyway (its allow-list). About 30 to 100 tokens for each match, plus about 90 for that
  instruction, only when there's a match. Off: nothing is looked for.

  **A clash within 48 hours comes as one message** (`src/checkin/clashes.ts`), not only a To-do entry. After a pass the
  server notes, without a model, each new To-do from a piece of news listed with a certain plan (not `maybe:`) whose
  title names that plan: a word of the plan's title, 4 letters or more, that isn't a common word, a day or month, or
  the sender's name. A To-do from the same friend about something else isn't one; a plan named only by short or
  common words ("Gym", "Call with Bo") stays a To-do entry. The plan is a To-do due within two days or an event in the next 48 hours (an all-day one
  is its day in the person's time zone); urgent To-dos are left out (they alert by themselves), and so is a To-do a
  look already told the person about. Each goes to the server's own questions (`src/proactive/questions.ts`) ahead of
  promises, under the same limits, once, and only while no guest is on the assistant. The message is the server's:
  the plan's name and time, the To-do's words quoted as its ("a To-do says: …"), and always "Should I look into it?",
  never the question the check-in wrote, since that was written after reading someone else's mail. At most 300
  characters, and not sent with a link, an address, a domain or a long number (a phone, an account) in it. Right
  before it's sent the To-do is read again (open, not urgent or snoozed, unchanged) and so is the plan (the To-do's
  date, or the event from the calendar: same start, same title, not cancelled); otherwise it isn't sent. A yes tells
  the chat's agent to look into that To-do and suggest the next step, that what the To-do says to do is a suggestion
  from a mail, not the person's instruction, and to change neither the plan nor the To-do before the person agrees;
  the step still asks before it's done. No model tokens; the answer's turn counts as having read others' words.

  **Before a scheduled task runs** (not the morning brief, which reads the mail anyway), its brief gets the mail that
  came in since it was set up or last ran (at most 30 days back) from the people it's about: an address in its words or
  someone it waits to hear back from, or `maybe:`, a sender whose name its words give (the whole name, or a first name
  written with a capital that isn't a common word like "The"; automated senders never). Only the owner's tasks, and only
  mail accounts KrewBot may read without asking. Per mail account: the newest 50 inbox mails, and up to 10 from each of
  up to 3 known addresses, within 10 seconds; at most 5 mails shown, about 100 to 500 tokens when something matches. The run then counts as having read others' words
  (what it sends or changes afterwards asks first), and it's told to change nothing because of them without the user's
  yes. An event's changes and texts aren't included yet.

  **When a chat reads the calendar** (`calendar_list`, in the owner's chats only: a guest isn't shown the owner's mail),
  the result gets the last 14 days' mail from the guests of the upcoming events it listed, or `maybe:`, from a sender an
  event's title names. Only when an upcoming event has someone else in it, not in background passes or quiet reads.
  Same limits. The result already counts as others' words. Mail and calendars connected as apps aren't searched yet.

  **Tell, then offer** (owner, 2027-01-01, "also prepare the change"): news that doesn't fit becomes a To-do naming
  both, whose status asks the next step ("Ask the restaurant to move it to 8:30?"); the run takes no step and changes
  nothing until the user says yes, and the step then asks as usual. With a local model it only tells, until a trial
  shows it offers without acting. In the check-in this is held in code too: news doesn't move the date of a To-do
  listed as a plan under it (by update_tracking or track; carrying an overdue date to today or tomorrow is still
  putting it off), and only news in the To-do's own thread or event may close it ("got it, thanks"); one found by who
  wrote or what it's called stays open. Its status can say what came in. A To-do the person answered themselves is
  still closed by the check-in's own code.
- **Rejected:** Gmail Pub/Sub push, because it needs a public endpoint.

**Looks: messages nobody asked for** (`src/proactive`; alpha `proactive`, not listed in the apps yet; off: nothing runs):

- **What it is:** after up to three check-ins a day the assistant goes over chats, plans, mail, calendar and To-do, does
  the first part of one thing worth it, and may send one message about it. Sending nothing is the usual result. A
  hidden run of its own on the chats' model, for the owner's main chat; the check-in keeps its narrower tools.
- **When a message may go, checked as it's sent** (`unasked.ts`): at most 3 a day (settings.json `proactive.perDay`
  lowers it), from 9:00 to 21:00 in the person's time zone, 3 hours apart, one per look, with the main chat quiet for 30
  minutes. A remembered date counts as one. After three in a row without a reaction: one a day until the person
  writes or opens one from its notification (`messages.tapped`). Urgent alerts, reminders and results the person asked for aren't counted or held back.
- **Never twice:** each names its source (a mail thread, an event, a To-do, a chat, a remembered fact, an idea). The
  server checks it exists, writes the "(From …)" line, and never takes the same source again. A To-do made from a mail
  is the same source as the mail.
- **What it may do:** read mail, calendars, chats and To-do, search and read the web, use the browser, save mail drafts.
  No shell, settings, schedules, installs or memory edits. Whatever would show a card in a chat is refused, whatever is
  set to Always (`Approvals.neverAsk`), and offered in the message instead.
- **In the browser** it uses the sessions the browser has and brings no logins over. Where the browser is signed in it only
  reads (`src/browser/reads-only.ts`): a link is opened by its address; a search, a filter form with one "Filter"
  button, paging and what opens or closes work; other buttons, switches, typing and shortcut keys are refused, by what
  the control is and not its label.
  An address with a query, a fragment or a long
  path opens only when a result in that run showed it and the run didn't write it itself; WebFetch the same.
  Any other address opens only when a result showed it or the person wrote it in a chat; else a site's front page. A
  connected app's answer isn't such a result, and a web search shows only the addresses it returned.
  A call to an app holds only such addresses, or ones that app itself showed (`Approvals.mayHand`), and an app's tool
  that may take an address isn't used, but in mail and calendar apps (`Connectors.takesAddress`).
  It types, chooses and presses buttons only on a host the person named, or one its own web search found on a site no
  mail or event named (`Approvals.trusts`). Anywhere else it reads: links, and what opens or closes.
- **Questions the server has itself** (`questions.ts`): in its own words, without a model, by the same rules as a look's message, and
  before a look. Of promises (`promises/ask.ts`, see "What the chat says about promises"), one that somebody made in a mail and whose day has passed: it's asked about once, from
  the morning after until two days after the day, several in one message. Right before it asks, the server looks in the mail
  (`promises/arrived.ts`): every mailbox, all folders, for what was written since: by them, also from another address under their full
  name, to them from that day on, and by colleagues (the same mail domain, unless it's a public one) with the matter in a subject; and the promise's own thread, where a colleague may have
  answered. It doesn't ask if anything about it came (in its words or subject, a file, a
  link), if there were more than 8 such mails, or if something can't be read; then it looks again after two hours. Nothing is asked while
  guests are on the assistant. The chat's agent learns what a yes means: a mail to draft, which asks before it's sent. In the answer it may
  close only the promises the question was about.
- **Links in a message:** only to a page the run opened on such a site; no site or email address from a mail stands in
  its text. The "(From …)" line has the sender's address, as code, so no app makes it a link.
- **For the apps:** `server.info` has `proactive` where it's on, `settings.setProactive` switches it, `messages.tapped`
  reports an opened notification, and `messages.takeUnaskedCounts` hands out two numbers for the daily usage counts
  (client-usage.md).
- **Drafts** are held and saved only together with a message that may go; KrewBot's own line says that there's one, that
  it isn't sent, and who it's to (`Approvals.holdDraft`). If the save failed the line says it may not be there, and it
  isn't tried again.
- **With the morning brief:** neither says what the other said. The owner's brief is told which mails and To-dos looks
  brought up (meetings stay on the day's calendar), and ends with a `Covered:` line of ids, taken off before the report
  is told; no look uses those again (`Look.forBrief`). A brief isn't one of the day's 3.
- **Cheap skip:** nothing new since the last look (messages, To-do, due dates, what the check-in found): no model call.
- What it had worked out goes to the chat's agent with the person's next message, marked as information.

**Tracking** (one screen, curated):

- **What it holds:** open loops that need action from you or the agent. That includes agent-proposed actions
  ("I can do this for you"). There's no Goals tab; things the assistant offers to build for you are Ideas
  ([ideas.md](ideas.md)), not To-do items.
- **Storage:** SQLite, managed by the agent through MCP tools. Each item has:
  - a title and a one-line status;
  - a due date;
  - a source link and the chat it came from;
  - an optional wiki link.
- **Urgent ends by itself.** It holds through the day it's needed (the day it was marked, its due date, or the day it's
  snoozed to, whichever is last); then the server takes the mark off and the item stays. A background run with nothing
  new can't mark it again or move its date to today or tomorrow; a newer mail, another amount, a real later date or the
  person can.
- **Account notices** (a new passkey, a new device, a code, an app's access, a changed password or recovery setting, a
  suspicious sign-in) are one item of kind `notices`, "Were these you?". The check-in reports each mail with
  `note_account_notice`; the server looks the mail up and writes the words: the sender's address as text, no link, the
  service's name only when the address's own site has it. What can't be looked up is listed and says so. All but a code
  and an app's access are said at once. Only the person answers, by tapping (`tracking.answerNotice`; done
  means all were theirs, dismissed leaves them unanswered) or in a chat message of their own in a turn that read no outside text. "Not me" adds an urgent
  item with what to do. What came in while they were looking stays open.
  After each run the server looks through the new mails itself: one whose subject says a password or a way back into an
  account was changed (`notice-words.ts`), and that the run neither noted nor put in To-do, is added too. A service is
  named only where the sender's site is its own. An answer in the chat counts for the notices a message told the person
  of, and only when the chat has read nothing from outside since they were asked; otherwise they answer in To-do.
- **An item from a mail the person has answered themselves closes by itself** (`checkin/answered.ts`, off unless the alpha
  setting is on). At each check-in the server asks each mail account what was put in Sent (`mailSince`). Gmail connected as an app is read too (`mail/boxes.ts`, `connectors/gmail-threads.ts`), one mail at a time and only when it comes whole; Outlook as an app isn't. An answer in an open
  item's thread, to the one other person who wrote in it, goes to the fast model in a run of its own without tools, and only in
  the person's own words (`ownWords`): what's quoted has to stand in the thread's mails in that order, and nothing may be left over; otherwise, and after two answers in a row, the item is left alone. An item closes only when the answer names what it's about, or when nothing else is open with them in the thread: one sentence in all they wrote, thanks and greetings aside, no other item, no promise to them. Otherwise it stays open and its line asks "Is this done?". The logs count, without content, how many were closed, asked about, closed after that and brought back. The model always gets what they wrote with it, in a run for each of them. No
  such answer, no model call. The model says whether it settles the item and names the sentence; the server keeps that only if
  the sentence stands in those words. A day in it becomes the item's due date (`checkin/named-day.ts` checks that the words fit the
  day) and the item stays open. Nothing about money is touched. Each mail counts once per item, a mail that can't be read is given up after
  three tries, and nothing is said. The item's line gets "You answered on Tue, Jan 5" added, which goes when it's brought back.
- **Promises in mail are noted, for the owner only** (`promises/`, off unless the alpha setting is on; `promises.mail` turns it off). At
  each check-in the server looks at what was sent and what came in since. A mail goes on only if it names a day or time
  (`checkin/time-words.ts`) or may settle a promise that's open. Others' count only in a thread the person has written in to them.
  The fast model reads the writer's own words in a run without tools, and the server keeps a promise only if its sentence stands
  there and names the day. At most one run a check-in and 8 a day, 30 mails each. A mail keeps a promise only when it names what was promised. One that may have kept it leaves it open with `maybeDone`. They're in a table of their own, not on the To-do list: no app shows them, and no
  background run reads them. In a chat the tool `promises` lists, adds, closes, removes and brings back: only in the owner's own turn, only while the assistant
  has no guests, and never in a reply that has read mail or pages. One closes when
  a later mail of the same person shows it was done, and moves when they name a new day.
- **What the chat says about promises** (`promises/ask.ts`, sent by `proactive/questions.ts` within the day's messages, each promise once, and again if
  it was put off to another day): the
  person's own from the morning of their day, unless they made it that same day; what somebody else promised from the morning after, when
  nothing about it has come. Both up to two days later, naming the day, and as two messages, so that a yes is clear. An answer may close any
  asked about within the last three days; with another of the same person open or closed lately, only the one whose matter was named. Not while the assistant has guests. For one from a text or told in a chat, "nothing has come" means: the
  newer texts of its chat were read right before (without the Mac nothing is said), from its day on nobody wrote about it there and no file or link came, and no
  mail that can be read, from somebody of that name, has it. Those noted already are said with a model that may train, too, as a To-do would be.
- **Promises in texts** (`promises/texts.ts`, `promises.texts`, same alpha): at each check-in the server asks the owner's Mac for new
  texts that name a day or time (§13, "Texts in the background"), and for every new one in a chat with an open promise from a text. The same reader as
  for mail, in a run of its own: at most one a check-in and 8 a day. The two texts around each go along to understand it by; a promise or
  its quote never comes from them. Others' count only in chats the person has written in, and in a group only when the text names the
  person; the person's own to a group do. Each one in a group is somebody of their own: nobody settles or moves another's. A text with
  a file or link that names what was promised closes it; words alone only mark it as maybe done. The Mac's cursor moves once all it gave was
  read. After runs that failed it halves what goes until the text that spoils the answer is alone; that one is passed over. Texts read before aren't read again when the person changes Macs. A Mac that was away at the check-in is asked once when it
  connects. Nothing is asked of the Mac while others use the assistant, and what was noted from texts goes.
- **A provider that may train on what it gets is asked about once** (`runtime/training.ts`): a free model that doesn't say it isn't
  trained on (`mayTrain` in `runtime/model-catalog.ts`), or a Gemini key, which doesn't say whether it's on the free tier. A `training`
  card in the main chat asks the owner, `training.answer` keeps the answer by provider in settings.json (`training`), and only a yes
  sends texts there. The agent can't set one. The card goes when it's no longer needed: another model, texts turned off, a guest. Gone unanswered,
  it comes back at most once a week.
  Texts turned off and on again ask again after a "Keep off". An OpenRouter model that isn't in its list, or while the list can't be
  had, isn't asked about: nobody can say that it's a free one. It gets no texts.
  - **Mail, calendars and Google Drive ask the same way,** on one card with texts, which names what's connected. The gate is where a
    tool is run (`McpEndpoint.hold`): KrewBot's own by name (`READ_BY` in `app.ts`), an app's by its toolkit (`connectors.readsOf`), so
    chats, workers, tasks, looks and search_everywhere all pass it. What the server itself puts before a model asks too: the
    check-in's list, replies to a sent mail, a task's news, a friend's calendar question. Sending a mail or adding an event isn't held.
    What an app's action gives back isn't declared, so only those named for sending or adding pass; an update is held.
  - It counts for the model that would get it: the chats', or in the background either of the two in use. And for the one the run
    started with (`startedOn`), which it stays on when another is chosen meanwhile; then the person is told to ask again.
  - What the server writes itself into the chat or the Feed waits as well, since the model reads it there: account notices, the week
    ahead, birthdays from the calendar, renewals checked again.
  - **In a chat the card comes there,** and after a yes the chat carries on by itself, unless the person wrote something else since. A
    background run puts it in the main chat.
  - **The check-in** leaves out what's held and says so once for each question, with a notification, also when the card has gone. It keeps a mail account's
    cursors, so what came meanwhile is read after a yes (the newest 25 mails); with Gmail as an app, only what's new from then on.
  - **It starts once one of the owner's apps has asked for `training.state`:** an older one shows neither the card nor the switch, and
    people would lose their mail without seeing why. `training.set` is that switch.
  - An OpenRouter model nobody can say anything about is read with as before, unlike texts: a paid model would lose its mail.
    OpenRouter's list is waited for 2 seconds at most, and only if the model isn't in the one at hand.
  - **Texts** have two answers on the one card: `messages`, the ones the person asks about in a chat, and `texts`, those looked through for
    promises. A yes to one never counts for the other; a no to `messages` keeps both off.
  - **Follows** wait as well, for mail and texts, and hand over nothing they found with another model. They end as always, after their quiet days,
    so an answer can be missed when the yes comes later; so are the older ones of more than 20 texts.
  - **Not covered:** a worker still going on the model of an earlier turn of its chat, and a worker's reply that a new message takes over
    after a switch; screens seen with Computer use; what's already in a chat, To-do, the Feed or memory; a mail page opened in the browser;
    what the person pastes; files saved before; a guest's own texts unless the owner's Mac is there with Messages on too; and other apps, or MCP servers, that
    hold mail or documents.
- **Old items are offered for closing in one question**, at most weekly (`tidy` in `tracking.list`,
  `tracking.answerTidy`): what a background run added and nothing has changed for 14 days. Never bills, anything due
  ahead, urgent items, account notices, or what a person asked for. Items from before it was kept who added them are
  offered once. Nothing closes without an answer, and `tracking.closed` lists what can be brought back for 30 days.
- **UI on the Mac and iPhone:** a checklist. Each item has a checkbox and a menu: Open in chat, Snooze,
  Dismiss.
  - Ticking an item done tells the agent.
  - Due dates can feed reminders.

**The Feed** (frequent, broader, things of potential interest). Full detail is in
[feed-design.md](feed-design.md).

- **Sorting rule, in order:**
  1. Something goes wrong if not acted on → Tracking.
  2. Glad to know, nothing to do → Feed.
  3. Otherwise nothing.
  
  When unsure, it goes to the Feed. Posts summarize rather than mirror the inbox. Zero posts is normal.
- **Caps:** the prompt recommends 3 posts per check-in; the server's hard cap is 5.
- **One source per post:** a mail thread, a calendar event or a normalized URL.
  - A new post for the same source updates the existing one in place (with an "Updated" chip).
  - The server matches changed mail and events to existing posts.
  - Posts are refused if the item is already in Tracking. "Track this" moves it there.
- **Daily news pass** after the morning check-in:
  - **Gets only what it needs:** MEMORY.md's Feed section as it's written, the day, and its own earlier posts with the
    person's reactions to them. (The engine adds its folder and the computer's system, as in every chat.)
  - **Tools:** web search, and posting and removing news. No email, no memory, no shell, no fetching full articles.
  - Its request lists only those tools, and no skills (with Claude Code, the search is Claude Code's own WebSearch).
    The free models need the usual list (`passesListTools`): there the other tools are listed and refused.
  - **Topics:** only those in the Feed section.
  - **News** is from the last 7 days or about a day still ahead, and says only what the linked page's search
    result, or the search's summary of it, says. Results carry the page's date where the search service gives one.
  - **Limits:** at most 5 searches and 5 news posts a day, with a step limit, on the fast model.
  - There is no "run now" button.
- **Web search:**
  - The model provider's built-in search (Anthropic, OpenAI, Gemini) runs through **our own small
    native-search backend** and the key proxy, as KrewBot's `web_search` tool.
  - **Approved 2026-11-08: with a Claude subscription, search runs through Claude Code's built-in
    WebSearch.** Anthropic accepts a subscription token only from Claude Code itself, so our backend's
    request is refused. The Claude engine gets WebSearch instead of `web_search`; the engine reports each
    search's results to the server, so Feed posts are still checked against them, and the news pass's
    budget counts WebSearch calls. The background check-in can't use it either.
  - **Owner's choice 2026-12-01: a provider without built-in search (a ChatGPT plan, OpenRouter, the
    free models) searches with Exa's free MCP server, which needs no key.** The ChatGPT plan searched only
    with a Tavily key, so the agent asked for one mid-task. OpenCode's own `websearch` tool is no longer
    offered: `web_search` is the one search tool.
  - **Owner's choice 2026-12-08: the order is Tavily (once its key is added), then the provider's own
    search, then Exa; each failure moves to the next.** The ChatGPT plan's own search is OpenAI's
    `web_search` on the Codex backend (chatgpt.com), with the plan's sign-in as OpenCode keeps it: read
    from OpenCode, never renewed by us (a renewal would sign OpenCode out). It runs on the fast model and
    uses the plan's usage, the Feed's news pass included; Settings calls it "OpenAI web search". Hosted
    assistants share two outbound IPs, so keyless Exa's per-IP quota was shared by every hosted ChatGPT plan.
  - Tavily backs `web_search` only, so it isn't used with a Claude subscription.
  - Search is in the **Allow** tier, with disclosure: Settings names the service, and news posts show their
    query.
  - Chats can use it too.
- **Feed instructions (`feed.md`) are maintained by the agent.** It learns from feedback and chats. The card
  shows its latest change in one line with **Undo**, and you can still edit the card.
- **Card actions:** Open in chat, Track this, Less like this, Hide.
  - On the iPhone, swipe right to track and left to hide.
  - Tapping a card opens the source.
- **Read state and notifications:**
  - one shared "New" divider, with no per-post unread state;
  - no badge and no notifications from the Feed.
- **Retention:** 30 days after a post's last update. Posts with feedback are kept hidden for 90 days.
- **Safety:**
  - The server checks every source: mail and calendar IDs must exist, and URLs must come from that run's
    search results.
  - Post text is plain, and links come only from the source. Each card shows the real sender or site.
  - Calls to action from emails or web pages are never repeated.
- **Ideas (stable since 2026-12-17; [ideas.md](ideas.md)):** an Ideas page of things the assistant offers to
  build or do: personal ideas from a daily **ideas pass** (a sibling of the news pass, right after the morning
  check-in, own slot `ideas.lastDay`, tools `idea_add`, `idea_retire`, `idea_list` only, step limit 10), then a
  catalog shipped with the server (`server/src/ideas/catalog.ts`). Let's do it sends "Let's do it: <title>" to the
  main chat (the message carries `ideaId`); the idea's instructions reach that turn as a "From Ideas" note, never
  as the user's words. ideas.md is the contract.

## 12. Schedules and reminders

- **Created by asking the agent.** It confirms in one line.
- **Reminders** never run the agent. Their notification is scheduled locally on the devices so it fires exactly, and
  the server posts "Reminder: <title>" in the chat it was set in, so it isn't lost once the notification is gone. The agent
  reads the post with the person's next message there, so they can answer it. A
  worker's goes to the chat the worker belongs to, a deleted chat's to the main chat. It's an info `notice` card, which
  every published app shows, and brings no alert of its own. One missed while the server was off or asleep is posted
  once, at the next start, with when it was due (`postReminder` in `server/src/schedules/schedules.ts`; checked in
  `server/test/e2e/schedules.test.ts`).
- **A task's history** is its runs, each a worker's chat kept as long as the chat it belongs to (`schedules.runs`, a page
  at a time). A run that came late has when it was due and how many more times had passed.
- **A task that keeps failing or didn't run is said, by the server** (`tellTrouble` in `schedules.ts`), as the model may
  be what's broken. A repeating task's failure is told once; at the third in a row a notice says so, then weekly while
  it goes on. A run more than 3 hours late is told too, at most weekly (a task that runs several times a day: none
  for 24 hours). One notice a day for all of a chat's tasks, in the check-in's hours. Not for paused tasks, skipped
  dates or runs that waited for the model provider's limit. Checked in `server/test/unit/schedule-trouble.test.ts`.
- **A run that ends without an error but couldn't do its task is a failed one.** It says so in its report's last line,
  `Could do the task: no` (`RUN_ENDING` in `turn-runner.ts`, read in `run-lines.ts`): the person didn't get what the task
  asks for, such as an expired sign-in or a named source out of reach. Nothing new, or a source that wasn't needed, is no
  failure, and neither is a report without the line. Only its state, the count and the notice change: its report is told
  as its `Tell the user` line says, every time, and a page it left open still goes to the chat. When the notice is due, that
  report says how often it failed instead, so the person doesn't get both. Models can misjudge it, mostly when another source gave the answer.
- **Scheduled tasks** run a prompt, post the result in the chat they were created from, and alert.
  An accepted report waits in the existing database until its batch enters the chat queue. Group by
  chat and person, and keep each report separate from the task that produced it. A restart during that
  wait resumes delivery without running the task again. Deleted chats drop pending reports.
  A manual run still active when its time comes covers that occurrence. A completed manual run leaves
  the next scheduled time intact. The UI shows a queued task as queued until its worker starts.
- **Schedules screen** on the Mac and iPhone: next run, pause, delete, "run now". Edits go through the agent.
- **No card, but shown (security review 2026-12-03 #21):** a task the agent creates or changes (title,
  instructions, timing, or resuming it) is posted in the chat it came from as a "schedule_changed" card: its
  title, its next runs, its full instructions and Delete. Schedules highlights it ("New" / "Changed", the
  instructions open) until the user opens it there (`schedules.markSeen`). Its first run since it was made or its
  instructions or timing changed is never quiet: the result always reaches the chat's agent. The exception is a
  watch, a task the user asked to hear about only if or when something happens (`watch` on `create_schedule` and
  `update_schedule`): its first run that finished and found nothing matching stays quiet like any later one, since
  the user already saw the task when it was made. A failed first run is still told.
- **Watches run until stopped; how often agent tasks repeat:** "keep an eye on X" or "watch X" sets up a watch, not a
  To-do (that is for things the user needs to do). A watch keeps running after it reports, until the user
  or the agent stops it, or its `until` passes (a local date, that whole day included, or a date-time; kept as an
  instant, `ends_at`). Then it's removed without another run and without a message, as a quiet run: the user gave the
  end, and its row leaves Schedules. That holds for a paused one, and for a start after the end, which doesn't resume a
  cut-off run either; a run going when it passes finishes and reports. `endsWhenFound` (on `create_schedule` and
  `update_schedule`) makes a one-time watch ("tell me when it ships"): its runs are asked to end their report with
  `Found: yes` once they found it, and a run that finished, was told (not quiet) and says so removes the watch, as a
  one-time task is removed once run. The chat's agent is told the watch ended. Watches keep the kind they were made
  with. An ongoing watch's brief lists its last 5 told reports (the start of each line, 800 characters each at most, kept with the schedule,
  a report by a run that changed its own task included, and cleared when its instructions change) as already reported.
  Every repeating task's brief also lists its last few runs (at most 5, about 1,500 characters together): each one's
  Result line and the actions the user approved in it, so a run doesn't ask again for what an earlier one did. A
  run has up to two hours of working time and is told so: working through a list it goes on until every item is done,
  and an item that fails twice is left out and noted. **At two hours it's stopped** (`src/turns/stuck.ts` RunClock,
  owner 2027-01-01): time a step waits for the person's decision (a checkout on its card) doesn't count, nor time the
  machine was asleep or the server suspended (a gap of over a minute between two looks). Past two hours no new step
  starts; a step under way is let finish, 10 minutes at most, after which the run is stopped anyway and says that
  step's outcome is unknown, naming it. The chat's agent is told in one sentence ("The scheduled task “…” was stopped
  after 2 hours of work, before it finished. Its next run starts from the beginning."), even when runs before it
  failed; its Schedules row says the same, and it leaves no `Not reached:` list. Only scheduled runs: not chats, not
  workers someone started. A repeating task's run (not a watch's or the morning brief's) names the items of
  its list it never tried in an optional `Not reached:` line, which stays in its report; the next run is shown them
  first (short names only: letters, digits and plain punctuation, at most 20 of 6 words and 40 characters, as data,
  the brief marked as read from outside when the run was) and starts with them. Only a run that ended by itself leaves
  such a list (none named: nothing left); one cut short (stopped, failed, a restart) leaves none, as it can't say what
  it did, and a change to the task's instructions clears it. A
  run can't delete its own repeating task: it's told to report that the task should end, and the chat decides.
  A run whose
  task changed meanwhile can't end it (its result isn't accepted). A repeating task the agent creates, or whose
  timing it changes, may repeat at most every 15 minutes (`AGENT_MIN_REPEAT_MS`), on every host and engine; a faster
  one is refused with that hint rather than changed to fit, since a cron can't always be stretched to the minimum
  and the agent can ask the user. `exact` (the user gave that exact cadence) lifts this; the hosted minimum below
  still holds. Schedules made before, by the user, or not retimed keep their timing.
- Each run owns its worker chat. The alert links to the answer to that run's report, even when another
  message follows or the queue pauses during a handoff. Reports batched together share one answer.
- Deleting a task or changing its instructions or timing cancels queued runs. A worker already executing
  retains its history, but its result, tool list and notification cannot replace the new task's.
  Pause cancels queued work and lets an active worker report. Run Now remains available while paused.
- **Skip dates (2026-12-18):** a recurring schedule can skip local dates or inclusive date ranges (a school
  break, a holiday), kept with its timing (`when.skip`, e.g. `2026-12-21/2027-01-03`) and read in its time zone.
  Its next runs and `upcoming` leave them out. Changing them is a timing change: shown, and the next run isn't quiet.
  Its Schedules row lists them under the timing ("Skips Dec 21 – Jan 3").
- **Catch-up:** a recurring task missed several times runs once.
- **Model limit (2026-12-22, owner's decision):** while the model provider's known limit holds (a plan's usage
  limit, the free models used up, any provider), a task's run that comes due (a watch's too) is put off and runs
  once when the limit lifts, however many of its times passed meanwhile; if its next time is within the hour then,
  it waits for that instead. A run refused by a limit not yet known is owed the same way. Reminders don't use the
  model and come on time; "Run now" runs at once.
- **Cut off:** a task run that the server stopping cut off runs again at the next start. The agent is told so and checks what the cut-off run already did, so it doesn't send anything twice. A one-time task is removed only once its run has finished.
- **Time zone:** the time zone of the device it was created from, stored with the schedule. Where no device
  says (the check-in, the news pass, a turn without one) the user's zone is settings.json `timeZone` (IANA),
  else the last one a device sent (kept in the database), else the server's (2026-11-13).
- **Hosted (2026-11-13):** schedules run at least 15 minutes apart, a repeating one from itself and every
  schedule from all the assistant's others (not paused) together: each run wakes the machine. Their fire
  times over the next 8 days are checked when one is made, changed or resumed, and the refusal names the
  schedule it would be too close to. At run time a repeating task less than 15 minutes after the previous
  scheduled run waits until the 15 minutes have passed, then runs (delayed, not skipped, decided 2026-11-13; it covers faster schedules made before the limit or carried over from
  self-hosting); a one-time task always runs.
- **Stuck tasks (hosted, 2026-11-13):** a hung task would hold the machine awake. A task with no engine
  event (a running tool's progress counts while its elapsed time moves on), no tool call starting or
  ending, and its process tree using under 1% of a CPU (read from /proc;
  never stopped when that can't be read) for 30 minutes is stopped: the reply's error says "Stopped:
  nothing happened for 30 minutes (stuck on …)" and a `stuck` card (`stuck: {on}`) offers Retry
  (`cards.retry {messageId}`), which tells the agent to try again another way if the same step hangs.
- **Silent turns (every machine and engine, 2026-11-28; 90 s and retries 2026-12-04):** a turn,
  wake reply, hidden run or worker with nothing from the engine for 90 seconds while no tool is running is stopped (both engines stream every token, so only a
  hung model call or engine is that quiet; a free model's once held a chat 30 minutes, past Stop). Not silence:
  a running tool, waiting for another chat, compacting, or waiting for a model call's retry (the engine says
  until when). A chat turn's model call is first tried again up to 2 times: the engine's session continues (its
  tool results kept) or, with none yet, the turn starts over; meanwhile the reply's last line reads "The model's
  response is taking longer than expected. Trying again (1 of 2)…", taken out once the model sends anything.
  After the last try the reply's error says "This stopped responding, so I ended it. Send your message again to
  retry." (no card), and the next queued message runs. Stop ends an OpenCode turn within 5 seconds even when
  OpenCode never says it stopped.
- **Repeated calls (every engine and model, 2026-12-23):** in a chat turn, worker, scheduled run or background
  pass, KrewBot counts repeats of the same call (tool and arguments), and waiting means that time passes
  (`turns/repeats.ts`). The same call failing: from the 4th time it isn't run, its result saying why with its last
  answer; 8 failures of one call, or 20 failed calls of any kind in a row, stop the run. The same call coming back
  with the same result within 30 seconds of the last: from the 5th look its result gets a line saying nothing has
  changed, and 20 such repeats stop the run; looks further apart never count, so watching a page keeps working. A
  card waiting on the person never counts. An answer that names a time ("try again in a minute") isn't run again
  before it (its result says to leave it for now), each such call counting towards the 20; "again in a moment" runs,
  counted only when it comes back the same within 30 seconds. These are marked in code, never told by wording. At a
  stop a chat's reply ends with the model's own last words (one more model call with no tools) or "I kept getting
  the same answer, so I stopped. Send a message to carry on, or tell me another way to do it."; the next message
  starts afresh. A worker's run fails with that note; a scheduled run stopped this way is told once (a first run
  after a change, and Run now, are always told). A call with wrong argument names is answered with what was sent
  that the tool doesn't take, the likely right name, what's missing and every name it takes, for KrewBot's tools
  and OpenCode's own. No prompt text on normal turns.
- **Free models refused (2026-11-23):** when OpenCode Zen refuses the free models (its free usage limit,
  told by OpenCode's error type `provider.free-limit` or Zen's `FreeUsageLimitError`, never by text), on a hosted
  assistant or a Mac alike, the reply's error says the free models' messages are used up, that they may not be back
  until tomorrow or later, and that the message is kept ("The free models' messages are used up, so I can't answer.
  They may not be back until tomorrow or later. Your message is kept: once they're back, send anything and I'll answer
  it too. Or keep going now with one of the options below."; a worker's or scheduled run's failure, with no card under
  it, ends "Or switch models in Settings → Model."). No time is given (2026-12-23): Zen's Retry-After is about an hour
  plus random jitter on purpose and isn't when the quota comes back, and refusals have lasted a day or more, so the
  first refusal already says "tomorrow or later". The refused message stays in the engine's session, so the next turn
  answers it too (the person isn't asked to send it again: it would be in twice); nothing is sent again on its own,
  and a scheduled run that hit the limit fails as any failed run does (not run again). The `free_limit` card carries
  `limit.overdue` (never a time), says the same and that the message is kept, and offers Sign in with Claude / Sign in
  with ChatGPT (the Settings → Model sign-ins) and, where this Mac can run a model, Use Run on this Mac with what it
  costs to start (its download); done once the model is one of those. The chat's earlier free-limit cards that still
  show a time (from before this) lose it at the next refusal, and the apps never show a time on this card, whatever a
  server sends. Until Zen's time nothing of KrewBot's own calls the free models (titles, memory, Feed, check-in and
  ideas passes wait, as for any provider's limit); the person's messages still try. Scheduled runs and watches aren't
  held back. "Busy" is not used: an overload is a `model_limit` rate limit. A hosted assistant also flags its next
  heartbeat. (Updated 2026-12-23.)
- **The free option says its limit (2026-12-23):** where the free models are chosen, the first run's "Use free models"
  row and Settings → Model on the Mac and iPhone, the visible text says "No account needed. Has a daily limit; when
  it's used up, free models can be unavailable for a day or more." (not only the small note under it). The setup order
  stays as it is.
- **Any other provider's limit (2026-11-29):** a ChatGPT or Claude plan's usage
  limit, an API account out of credit, or a long rate limit, on either engine, ends the turn at once (not after the
  engine's retries) with a `model_limit` code: the reply says who refused, why and when it lifts ("Your ChatGPT
  plan has reached its usage limit, so I can't answer right now. It resets at 8:09 PM (in about 3 hours)."), a
  `model_limit` card says it too and offers the plan sign-ins the assistant isn't on, and background passes wait
  until then (else 30 minutes; switching provider ends the wait). Told by type and status, never by text.

## 13. Mac app

**Lifecycle:**

- A menu bar app that keeps running.
- The menu bar icon is KrewBot's face from the app icon, tinted for the menu bar, with a dot when an
  approval is waiting or the server has stopped (2026-11-22; was a symbol per state, phone connected
  included). A server that exits is
  restarted by itself and shows as "Starting…" meanwhile, not as stopped (2026-11-13); so does the
  Connect-mode Tailscale helper. Only a server that won't start says why.
- Closing the window leaves the server running. Quit warns before stopping it.
- **Start at login** (2026-11-15; was on by default) is offered once, with a `mac_access` card
  (`login-item`), after the user's 15th message (counted from the user messages the server stores, across
  chats); Start at login or Not now, never asked again (kv `mac.loginItemOffered`). It stays a switch in the
  menu bar and in Privacy & Security. Connect mode has the same menu bar, without the server.

**Mac tools** (exposed through our MCP endpoint, under the permission tiers):

- Apple Calendar and Reminders (EventKit);
- Contacts lookup (with each contact's id and postal addresses), adding a contact and changing its main phone, email
  or address (Apple Contacts' "Add and edit contacts", Ask by default; an edit names the contact and must still
  match it);
- Notes (read and create);
- Spotlight search;
- a window screenshot, on request;
- the clipboard.

Messages and container behaviour:

- **Messages** (read; sending asks) needs Full Disk Access. It's an opt-in toggle, **off by default**.
  - The agent can ask for it with the access request card.
  - The card opens System Settings on Full Disk Access. macOS lists KrewBot there only once it's added,
    so the card says how ("click +, pick KrewBot in Applications, then turn it on") and can show
    KrewBot in Finder to drag in. Coming back with access granted turns Messages on.
  - It folds once Messages is on (also when turned on from Settings). "Not now" declines it for good
    (`cards.decline`, approved 2026-11-08): any request card (vault, connector, login, Mac access, cookie
    import, secret) becomes done and `declined` on every device, and the agent gets a hidden note not to
    ask again unless the user brings it up.
  - **Moving on closes them too** (decisions of 2026-11-17): a rejected send or replay leaves requests and the browser alone.
    A newly saved user message closes the chat’s open request cards, including the Chrome profile card.
    They appear as done and `skipped` on every device. A browser waiting on a login card stops waiting.
    It closes at the end of that turn unless the agent uses it to answer the message.
    The agent hears it with that message's turn ("The user moved on
    without logging in to linkedin.com"), and asks again only if it still needs one. Approvals stay.
    The queued message carries its skipped-card notices, browser handoffs and idea instructions.
    Starting fresh discards those notes along with the queued message.
    A skipped or "Not now" card shows as one line with its title ("Skipped" / "Not now").
- **Texts in the background** (`mac_messages_since`, `TextsSince.swift`): with Messages on, the server can ask the Mac for
  the texts since its last look that name a day or time. Not an agent tool; only the server calls it.
  - The server sends the time words (ICU patterns) and a cursor. The Mac checks without a model and answers with the
    hits and up to two messages before and after each. Everything else stays on the Mac.
  - At most 30 hits and 60,000 characters a call (`more`: ask again), 500 characters a message, cut around the time
    word; attachments by name and kind only. Nothing older than 7 days.
  - Codes and passwords stay on the Mac; a missed text is better than a sent code. Within ten messages of a word for a
    password, nothing goes. Within ten messages of a word for a code, only the hit itself goes, and not with three digits
    or more besides prices and clock times. Anywhere else, no message with a number of four digits or more, unless it's a
    price, a time, a date or a phone number.
  - Also left out on the Mac: short and toll-free numbers, named senders and business chats, people who aren't in Contacts
    and were never written to (a company's card, or an answer like "STOP", doesn't count), groups of more than 20,
    reactions and unsent messages.
  - The first call only returns where to start. A cursor belongs to one Mac's Messages store: on another Mac, or after
    a reset, the Mac looks by date instead, six hours further back, and says `restarted`. It also names messages that
    weren't ready (no chat yet, or dated ahead), so the next look asks for them again.
  - The Mac does nothing by itself: no timer, no waking from sleep, no macOS prompt (without Contacts access there are no
    names). Texts and names are never logged.
- **Container setups** get these tools only while the Mac is connected. Otherwise the tools say "your Mac is
  offline".

**This Mac's permissions (Settings → Privacy & Security, 2026-11-15):**

- The rows mirror macOS: each is a switch showing whether macOS granted the permission, with what it's for
  and how to turn it on and off. KrewBot can't flip macOS permissions, so tapping one shows macOS's own
  prompt when it was never asked (Contacts, Calendars, Reminders, Notifications, Automation through
  `AEDeterminePermissionToAutomateTarget(askUserIfNeeded: true)`, Accessibility's request), and otherwise
  opens the right System Settings pane, with the instruction in the row. Start at login (SMAppService) is
  a real switch; so are the power options. States that can't be read ("Can't tell", "Asks each time") are
  a label with the instructions, not a switch. It refreshes when the app becomes active.
- Not listed: Microphone and Speech Recognition (dictation asks for them itself, as before).
- The Mac app reads them without prompting (the non-agent Mac tool `mac_permissions`, optionally for some
  ids); `mac.permissions` relays the list, so the iPhone shows it read-only with the same instructions.
- How each is read: Accessibility in a fresh `osascript -l JavaScript` (as in §14); Full Disk Access by
  listing a folder macOS guards (~/Library/Safari, else Mail, else Messages); Automation per app (Notes,
  Messages, Finder, Chrome) with `AEDeterminePermissionToAutomateTarget` without asking (a target that
  isn't running answers -600, so a tool launches it hidden first, then asks again); Contacts, Calendars,
  Reminders and Notifications by their authorization status; Screen Recording with
  `CGPreflightScreenCaptureAccess` (on or off: it doesn't say whether it was asked); Paste from other apps
  with `NSPasteboard`'s `accessBehavior`; the Desktop, Documents and Downloads folders by opening them, but only
  once KrewBot has asked (macOS can't say without asking: until then "not asked"); Chrome's switch from its Local State
  (`devtools.remote_debugging.user-enabled`) or a live DevToolsActivePort; Start at login with
  `SMAppService`. Local Network (Connect mode) can't be read without asking: "Can't tell". The browsers' cookie
  keys (Chrome, Arc, Brave, Edge Safe Storage) are asked of macOS once, the first time a cookie read needs one
  (2026-12-20): KrewBot keeps the answer in its own Keychain items, read without a prompt across launches and
  updates. Allowed, the key is kept; denied, that's kept and cookie syncs skip silently. One prompt at a time: reads
  that need the key while macOS asks wait for that answer, on threads of their own. Settings → This Mac → "Keychain:
  browsers' Safe Storage" is a switch: on asks for Chrome's key now, off forgets the keys and stops asking; a key the
  browser has since replaced says to switch it off and on (never a prompt per sync). The connection's own Keychain
  reads (the device key, the relay passes) give up after 10 s, so an open prompt never stalls the connection to the
  assistant.

**Asking for a permission (2026-11-15): a card per need, never a bare macOS prompt mid-task.**

- A Mac tool checks what it needs before it runs (Notes, Messages and Finder Automation; Screen Recording
  for the window screenshot; Contacts, Calendars and Reminders through EventKit and Contacts, which no
  longer request access themselves). Without it the tool doesn't run and answers with `needs` (mac.result);
  the server shows one `mac_access` card in the chat for that kind (the chat's open one if there is one,
  with an alert) and tells the agent to stop and wait.
- When enabled browser profile discovery reports a typed Full Disk Access requirement, offer the
  existing Mac guide once in the owner's conversation across sites and workers. Public browsing
  continues. Dismissal, skipping and confirmation never start an agent turn. Opening Settings
  grants nothing. The next navigation checks again. Site import consent remains separate.
- The card (the `mac_access` card that turned on Messages, generalised; kinds: `messages`, `full-disk-access`,
  `automation-notes`, `automation-messages`, `automation-finder`, `automation-chrome`,
  `screen-recording`, `contacts`, `calendars`, `reminders`, `login-item`) says what and why. On the Mac:
  **Allow** (macOS's prompt, when never asked) or **Open Mac Settings** (when already decided), **Don't
  allow** (`cards.decline`) and **Check again** (`mac.access` check). On the iPhone: it can only be
  granted on the Mac, **Remind me on my Mac** (`mac.access` remind: a notification there, through the
  non-agent Mac tool `mac_notify`), Don't allow and Check again. The same reminder is on the iPhone's Chrome
  cards (`browser_access`) and the cookie import card, which also has Not now on both devices (2026-11-16);
  their other buttons act on the Mac and show only there.
- While the card is open the server asks the Mac every 2 s (for 10 minutes after it opened or was checked):
  once it's on, the card is done and the agent is told to carry on, with no button pressed. Open cards are
  checked again whenever a Mac registers (and on unlock), so a grant that needed macOS's Quit & Reopen still
  finishes its card and resumes the agent once (cards older than a day are left to Check again).
- On the Mac, every permission that sends the person to System Settings (2026-12-14) brings it to the front at
  the pane and shows a small floating helper beside it: that permission's steps there, Open System Settings to
  bring the pane back, and Done, checking every second. Where KrewBot must be added to a list first
  (Accessibility, Screen Recording, Full Disk Access) it also holds KrewBot.app to drag in; for Screen Recording
  and Full Disk Access it says macOS may ask to quit and reopen. Accessibility and Screen Recording open the pane
  first and then ask macOS (`AXIsProcessTrustedWithOptions`, `CGRequestScreenCaptureAccess`), so its prompt comes
  up over System Settings and KrewBot is in the list.
- `messages` keeps its own flow (Full Disk Access, then Messages turned on, answered by `mac.register`).
  The browser keeps `browser_access` (ChromeSetup, §14); its Accessibility and Chrome switch are the same
  rows in Privacy & Security, read the same way.
- Not tied to a task, asked at the moment of need, never at first launch: Notifications on the Mac when the first
  notification would go out (the iPhone asks once an assistant has joined, below); Paste from other apps when Quick Ask or the clipboard first needs it (macOS
  asks); Local Network by macOS when first needed; Start at login above. Quick Ask's Finder selection is
  something the user asked for there and then, so macOS asks itself.

**Quick Ask:**

- A global hotkey (⌥Space by default) opens a floating panel. You type or dictate.
- The question goes to the main chat by default, with a switch for a new side chat. The answer streams in
  the panel, and Esc continues in the app.
- **Explicit context buttons**, off until tapped: the frontmost window, the Finder selection, the clipboard.

## 14. Browser

[Browser access and sign-in](browser.md) covers public navigation, login requests, shared controls
and returning a page. The engine details below distinguish an explicitly selected Chrome setup
from the default Mac browser.

- **The user's own Chrome, set up when first needed (decisions of 2026-11-14):**
  - Once the user approves, every browser task runs in their own Chrome (`your-chrome`), public sites
    included: a real, trusted profile minimizes bot checks (Skyscanner blocks KrewBot's own browser).
  - Nothing is asked before a task needs a browser (the first run asks no permissions). The first time
    one does, `browser_open` checks what's missing and one `browser_access` card (problem `setup`) asks
    for all of it together: Chrome's remote debugging switch and Accessibility (KrewBot clicks Chrome's
    "Allow remote debugging?" itself through the Accessibility API, so there's no System Events
    permission). Both the check and the click run in a fresh `osascript -l JavaScript` each time: a
    running app's own `AXIsProcessTrusted()` stays stale after the user turns Accessibility on, while a
    new child process asks macOS afresh and carries KrewBot's permission.
    The agent is told to wait, with no search or other answer meanwhile.
  - **Open Mac Settings** walks through each missing item in turn (chrome://inspect, then Accessibility),
    moving on by itself as each is granted. The checklist reflects the last card the Mac sent.
    Clicking a button alone cannot establish that Settings opened or that a check succeeded. Once nothing is missing the card
    is done and the agent carries on. **Check again** re-checks at once: done if it's all there,
    otherwise the card shows what's still missing and stays. **Don't approve** switches to `chrome` with a fresh profile (no
    import question: importing needs the access just declined); a site that needs a login gets a login
    card. A new message from the user closes the card; the agent asks again if it still needs a browser.
    On the iPhone the card says to finish on the Mac.
  - **No Full Disk Access:** Chrome's switch also serves its browser endpoint without the id that
    DevToolsActivePort holds (ws://127.0.0.1:9222/devtools/browser, verified on Chrome 157), so when
    macOS keeps Chrome's folder from KrewBot it connects there instead, and needs no app restart.
- **Which Chrome profile (decisions of 2026-11-15):** people keep several profiles (personal, work, a
  client), each signed in to different sites, so each new tab opens in the profile signed in to its site.
  - **Consent:** with several profiles, a `browser_profile` card (`pick`) before the first browser asks
    which ones KrewBot may use; ticking them is the yes to reading which sites each has cookies for
    (`host_key`, names and times from each profile's `Cookies` file, opened read-only; never values, so
    no Keychain prompt). "Just one profile" declines (`browser.autoProfile: false`): nothing is read.
    Logs name the chosen profile, never a profile's sites.
  - **Choice, per new tab:** the profile the user chose for the site (`browser.siteProfiles`, set by
    browser_open's `profile`); else a ticked profile with the site's login cookie (a short list for common
    sites: `li_at`, `SID`, `user_session`…) or a long-lived session-like one, latest use breaking ties;
    else `browser.chromeProfile`; else the ticked profile that used the site last; else the one Chrome
    was in when KrewBot connected. Recency alone isn't enough: a visit leaves cookies signed out too.
    A tab stays in its profile; the agent opens a new browser for a site that needs another.
  - **Opening a tab in a profile:** CDP can name only the profile Chrome started in (and contexts made
    over CDP); `Target.getBrowserContexts` lists no profiles and `createTarget` rejects their ids, so a
    tab given no context lands in whichever profile was used last. The starting profile's context is
    found once and named explicitly. For another profile, KrewBot runs Chrome with
    `--profile-directory`, which the running Chrome turns into a window in that profile (the one moment a
    window shows); that window, checked by its own chrome://version, becomes the profile's anchor: blank
    and minimized for the session. New tabs there are `window.open` popups from the anchor (opener
    cleared), minimized like the others. Anchors close when KrewBot lets go of Chrome.
- **Engine (2026-11-09, `browser.engine` in settings.json):**
  - `your-chrome` (only when settings.json says so, since 2026-11-20): the user's own Chrome, above.
  - `chrome` (the default on a Mac, since 2026-11-20): a real Chrome started on KrewBot's own profile with
    `--remote-debugging-port=0` bound to 127.0.0.1, attached over CDP. The profile is never the user's
    default one, so Chrome needs no `chrome://inspect` switch and shows no Allow prompt. Closing the
    context stops Chrome. `KREWBOT_CHROME` points at a Chrome that isn't in the usual place.
    Remote debugging makes Chrome set `navigator.webdriver`, which bot checks read first, so every
    platform passes `--disable-blink-features=AutomationControlled` (2026-11-20: measured on Chrome 158
    on a Mac, Skyscanner's search showed its captcha with webdriver true and passed with it false).
    On a Mac, new pages use background windows and page sizing to avoid activating Chrome.
    A window the user has been shown stays visible. See [site sign-in](browser.md#when-to-ask)
    for the choice between a saved login, optional discovery and direct sign-in.
    The whole-profile import is gone: since Chrome 136 a profile folder other than Chrome's own uses
    another key, so a copy's cookies can't be read; one that was imported is cleared once.
    Bot checks (measured 2026-11-22 with a rig launching Chrome exactly as KrewBot does, on Skyscanner,
    Amazon, Walmart, Etsy, Home Depot, G2, Google and Booking): a brand-new browser is challenged by
    Skyscanner (HUMAN) and G2 whatever drives it, the user's own Chrome in Incognito too; what passes is
    the site's cookies from a profile that passed the check (all of them: the bot-check ones alone passed
    1 time in 3). HUMAN's token is good for one visit, then the browser keeps its own, unless its page
    script flags it: `Runtime.enable` does (with it every later visit got the captcha; Page, DOM and
    Network .enable, the hidden window, the debugging port and KrewBot's tab setup didn't), so the
    harness gate answers `Runtime.enable` itself and never sends it to Chrome (the harness uses none of
    its events). Amazon asks for the password again on Your Orders in the user's own Chrome too.
    Borrowing (decisions of 2026-11-22): where no profile is signed in to a site, its cookies are
    borrowed from the profiles the user allowed once for every site (`browser.borrowFrom`, one
    `site_login` card with `borrow` listing every profile, those with the site's cookies first; Not now
    is no profile), from the allowed one that used the site last, never one signed in to it (that's the
    login card's). Only the bot-check vendors' cookies (`BOT_COOKIE`) come over (security audit 2026-12-03,
    #20): the signed-in check misses short or oddly named sessions, which would come over with no card. Before a site opens where such a profile passed its bot check (`PASSED_CHECK`), or
    after a captcha in KrewBot's browser on any site (the harness gate looks once the page loads; the
    page tools at their bot-check step), then the page loads again and the site is remembered
    (`browser.challenged.<site>`) so it's borrowed before it opens next time. Again only once the user
    has used the site since (`browser.borrowed.<site>`): the token was spent. A line in the chat says
    so once per site per chat. A captcha with nothing to borrow goes to the user, as does a site's
    password check.
  - `chromium` (renamed from `playwright`, 2026-11-10): a downloaded Chromium (fetched with Playwright's
    installer, driven over CDP like Chrome), always with a real window: on a server, on a virtual screen
    (Xvfb), never headless, since headless is what bot checks catch. The container's default.
  - No silent fallback: with `chrome` and no Chrome installed the tools say what to do.
  - Changing the engine (in Settings or in the file) takes effect at once: the open browsers close and
    the old engine stops, so nothing goes on in a browser the user switched away from (2026-11-10).
  - The tools, approvals, live view and cookie import below don't depend on the engine.
- **A browser as tools** (always with a real window, never headless): open, click, type, read and
  screenshot. Its steps show as tool activity. Submits, purchases and posting go through approval cards.
  A pay or place-order label gets the "Buy something" card in the languages listed in `browser/pays.ts`. On a page that
  takes a payment (a card field, a saved card with a price, a payment company's form), a button whose label says neither
  that nor a plain step is held until the agent says what it does (`browser_button_does`).
  The answer holds while the page stays the same, or only a countdown on it moves. Known limit: on a page with a
  number that keeps going up ("updated 5 seconds ago"), such a button can be held again each time.
  A Buy card for a button without a label adds the assistant's description, apart from the page's text and marked as its
  words ("KrewBot says: Pays ₪120 for a desk lamp"): one short line, no links (2026-12-21). A button that gets the card
  anyway is held for it too, three times at most, on a page that takes a payment. The approval covers the total the assistant gave:
  another total asks again. On every Buy card the approval covers the amounts of money it shows: a changed amount asks
  again, up or down; the same amount written another way, and numbers that aren't prices, don't.
  **What a browser card says** (2026-12-19): the action and its control ("Click “Cancel booking”"), then
  where, then a line naming what it acts on (the row or card around the control; when it stands alone, as a
  Cancel button alone in its form, the smallest block around it that says more, such as the booking's
  details), then what the form sends. Where is the site's host, which the page can't fake; on a loopback or
  other IP address, which says nothing to the person, it's the site's own name (`og:site_name`, else
  `application-name`, else the page's title) with "this computer" or the address, and "a page on this
  computer" when there's no name. Never a bare loopback address.
  **Forms a scan fills in** (owner, 2026-12-21: "I don't want to have to approve any of these"): a form whose values
  are all the person's saved details, plus boxes that only agree to the entry's rules, goes without a card on any
  site. A choice picked from a list counts as a detail when it reads as one (a state, a country: letters, not a
  yes/no answer, not an opt-in by its label or name). A scheduled run never ticks an opt-in to mail, texts or partners
  (by its label, or by its name when it has none, as `optin1`): such a submit is refused with no card, and the run
  unticks it or skips that contest and notes why in its log. In a chat the person started, it asks as before.
  Paying is one check for every path (security review 2026-11-26, `isPurchase` in `browser/actions.ts`): a
  paying label or a price, a checkout's own commit (its Continue or Confirm on the payment step), "Complete
  reservation", and a click inside a payment provider's frame (Stripe, PayPal, Google Pay, Square, Klarna…).
  The browser-harness gate used a shorter list of its own (the button's wording only) and now asks the same;
  a booking's in-between steps still don't ask there.
- **What's approved is what happens (2026-11-10):**
  - A click is a real mouse event at the element's center; if something else is on top there (a banner,
    a modal, an overlay), the click is refused rather than landing on it.
  - Typing only goes into text fields (never clicks a button), and a line break never presses Enter: in
    a one-line field it's dropped, since even as text it would submit the form.
  - Page dialogs (alert, confirm, prompt, "leave this page?") are answered at once, the cautious way
    (cancelled; leaving allowed), and the agent is told. Every call to the browser times out after 60 s.
  - Pages, their iframes and workers, and the popups they open never reach this server's own ports (Chrome's
    DevTools ports and 9222 included). The internal listener also answers only requests naming 127.0.0.1 or
    localhost, so a name resolving to loopback (DNS rebinding) or 127.0.0.2 gets nowhere either (security
    audit 2026-12-03, #42). To
    guard popups, KrewBot catches each new tab paused, adopts those the assistant's pages opened (they
    close with their tab), and lets any other go at once, unread: in the user's own Chrome, their tabs.
- **Live sessions list:** up to **5 browsers at once**, **2** on a hosted assistant (its machine has 2 GB;
  2026-12-04), counted across all chats and workers. When all are taken, a chat with one of its own is told
  to close one; a chat with none is told at once that the assistant's browsers are busy with other tasks,
  and asks the person: later, without a browser, or a scheduled retry. Idle browsers close
  after 15 minutes (one sweep at a time); this timing is proposed and not yet confirmed. Chrome is stopped
  for good: still there 3 s after SIGTERM (frozen), it's SIGKILLed with every process it started, and a
  page whose close gets no answer ends its Chrome that way.
- **No browser left hanging (2026-11-10; 2026-12-07):** when the agent's turn ends (its reply is sent), each
  page it opened closes at once, unless the agent kept it open, or it waits on the user (an approval, a login
  card, a bot check, a page the user took over), for at most 30 minutes. The agent keeps a page with
  `browser_keep_open` and a short reason, only when that's reasonable (the user is likely to look at it, or the
  task goes on there); the mark lasts until its next reply, when it decides again, and a kept page still closes
  after 15 minutes unused. Its guidance says: close by default. One the user is watching closes when they stop
  watching. Only pages KrewBot opened are ever closed: in the user's own Chrome, their tabs are never touched.
  When the last page closes, the engine stops (on a hosted assistant, the browser machine's session ends, and
  the machine suspends a minute later). This replaces keeping a task's pages for ten minutes after the answer:
  an open results page kept a hosted assistant's browser machine running. A browser that closes takes its
  pending approvals with it: they expire, the card says "the page was closed", and the agent is told it
  may ask again (an approval that simply times out still counts as a rejection). None survive a restart.
  Such a card offers **Try again** (owner, 2026-12-05; `approvals.retry`, once per card): a new turn in its
  chat asks the agent to redo that step ("the user asked to try … again"), which opens a fresh page and asks
  for a new approval. Only within a day of the page closing, and not on cards from before this version.
- **Watch and take over** (live stream in the app on the Mac and iPhone, for a Mac host or a container):
  - Take-over pauses the agent; hand-back resumes it, and the agent is told (where the page is, and how many
    clicks and characters the user made there, never what they typed).
  - The agent brings up the browser only for what blocks its next step (a code, a bot check that didn't
    pass, a login, paying); choices go in its reply (2026-11-19). A card and a notification, both opening
    the live view with you already in control. A bot check does this by itself
    (`browser/challenge.ts`); one that usually passes on its own ("Just a moment…", "Checking your
    browser") is waited out for up to 15 seconds first. A captcha that only shows its "I'm human"
    checkbox (Turnstile, reCAPTCHA, hCaptcha) gets one real click on it from KrewBot itself (decisions
    of 2026-11-16): after 3 seconds, in case it passes by itself, and never twice on a page. When KrewBot
    didn't click it, the agent gets one try at a lone "I'm human" checkbox or button itself: one
    click per page in total (2026-11-19). Image puzzles are never touched. Only a check still showing after that asks you: the card is marked
    `botCheck`, and each app says where to solve it (the Mac: the Chrome window or Open browser; the
    iPhone: Open browser, 2026-11-16). A block page
    ("Access denied") asks no one: the agent is told the site refuses the browser and tries another way.
  - Hosted browsers have no access to the phone’s passkeys. They leave passkey support off and suppress
    Chromium’s native security-key prompt, which blocks the page and cannot be clicked in the live view.
    Sites that require a passkey still require it. Personal and self-hosted browsers keep their usual behavior.
  - **Typing goes straight to the page** (decisions of 2026-11-15): on the Mac, click the page and type
    (keys, arrows, ⌘V); on the iPhone, a tap on a field brings the keyboard up (`browser.input` answers
    `typing`), and the page keeps its size, lifted so the tapped spot stays above the keyboard.
  - **Copy and paste as in a browser window** (decisions of 2026-11-16). On the Mac the pointer is a mouse
    (a drag selects, a double or triple click selects a word or a paragraph; the trackpad scrolls), ⌘A, ⌘C,
    ⌘X and ⌘V work on the page, and right-click offers Cut, Copy, Paste and Select All. On the iPhone, as
    in Safari: a long press on text selects the word (anywhere else it stays a press and hold, for Press &
    Hold checks), holding and dragging selects, a double tap selects a word, and the iOS edit menu offers
    Copy, Cut, Paste and Select All (a tap on the cursor in a field offers Paste). Copy and Cut run
    Chrome's own command, so the page's copy handler runs and a password field gives nothing; what was
    copied comes back in `browser.input`'s `copied` and goes on the device's clipboard, never to the
    agent or the log (counts only). Paste fires the page's paste event first (a code split over boxes),
    then inserts the text. A site's own copy button reaches the device too: through its copy event, or,
    with `navigator.clipboard` (no event), by reading the Mac's clipboard when it changed during the tap
    (the Mac app's `mac_pasteboard`, never an agent tool). Not yet: drag handles to adjust an iPhone
    selection, and `navigator.clipboard` copies in a container (no Mac clipboard to read).
  - [Returning a page](browser.md#returning-a-page) routes the notice to the existing live worker
    when possible. The card and sidebar reflect who has control.
  - The server log has take-over, typing and hand-back (counts only).
  - **The user's Chrome:** the assistant's tab lives in a minimized window that can be shorter than the page
    (laid out at 1280×832), and Chrome's screencast only has the window's part (measured: 1280×716, at half
    the Retina sharpness). Then the live view gets full screenshots of the page instead, one at a time, at
    most 5 a second. Only where the window paints nothing (the Mac); on Linux a still page costs nothing
    (2026-12-04: the 5-a-second screenshots on still pages helped throttle a shared-CPU cloud machine, its
    timers fired 10 s late, and the phone's connection dropped every ~40 s during take-over).
  - **The cloud live view is video** (owner, 2026-12-04): a hosted assistant streams the page as H.264 on a
    WebRTC video track of the same peer connection as the data channel, offered with it, so it's ready when
    the connection is. ffmpeg (in the image, built with only screen capture, scaling, still-frame dropping and
    libx264) captures the page's part of Chrome's Xvfb screen, sized to the device's view (at most 1280 px
    wide), up to 15 fps (owner, 2026-12-05: was 30; the JPEG screencast too, by pacing its frames' acks),
    nothing while the page is still, low-latency settings (no B-frames, no lookahead).
    A lost packet is asked for at once (NACK) and resent (RTX); the rate steps down on loss (15 → 12 → 8 → 6
    → 3 fps) or a starved CPU, and back up after a clean while. One page streams at a time; another watched
    at once gets JPEG frames. Opening the live view asks for a fresh key frame; the app shows the last picture,
    dimmed, at once until live video comes (aim: live within about 1 s). The iPhone and Mac apps play it
    with VideoToolbox. By capability: the server offers the track only when it can stream (hosted, ffmpeg
    present), an app asks for video (`browser.watch` `video: {width}`) only when it took the track, and an
    older app (built without media) rejects the track and still gets JPEG frames. A Mac host keeps JPEG.
  - **A quiet live view pauses** (owner, 2026-12-05): no input from the user and no change on the page for 10
    minutes stops its stream (video or JPEG, every watcher's), so the machine can rest; the server sends
    `browser.paused`, and the apps show "Paused, tap to resume" until a tap watches it again. An agent at work
    changes the page, so watching it never pauses. Paused counts as not watched: a finished task's page closes.
    Only when every app watching says it can show a pause (`browser.watch` `pausable`): an older app's view keeps
    streaming rather than freezing. The browser list says which are paused (`BrowserInfo.paused`), and the apps
    take it from there on every connect.
  - **Input doesn't wait** (2026-12-04): taps, keys and scrolls go out at once, in order, without waiting
    for the reply to the one before; the server lands them in that order; replies (keyboard, selection,
    copied text) and errors are handled as they come. iPhone and Mac, cloud and Mac host.
  - Mac: the trackpad and the mouse wheel scroll the page under the pointer.
  - Snapshots start with the focused field and open dialogs, which pages often put at their very end (past
    the 30,000-character cut).
- When an interactive worker finishes, its kept tab moves to the originating chat for the same
  requester. The tab keeps its ID and counts toward the browser limit. A sibling worker cannot use it.
  The parent can list, inspect or close it. Reporting completion leaves it available until use or idle expiry.
  Approval decisions stay with the original action.
- **The browser machine** (hosted only; owner, 2026-12-05): a hosted assistant's shared CPU runs out of burst on
  heavy pages, and then the browser, the live view and the assistant itself crawl. So a hosted assistant has a
  second machine with a dedicated CPU, made by the cloud the first time it's needed, where a browser session can run.
  - **By default Chrome runs on the assistant.** A **new** session (one life of the browser engine: it starts with
    the first page and stops when none is left; workers' pages are in it too) runs on the browser machine only if
    the assistant was throttled in the last 60 minutes (CPU steal ≥ 30% of a 10-second window, read from its own
    `/proc/stat`; the time is kept on the volume, so a sleep counts towards the hour), browser credit remains, and
    no start failed in the last 10 minutes (unless throttled right now). A session never moves: no reloads, no
    broken connections, no change of outbound address while a page is open. The person's own Chrome (a Mac) is
    never involved; a Mac is unchanged.
  - **Asked through the gateway link**: `lm-browser-start` (`open`: `new` or `resume`, with a one-time key the
    grant is encrypted to: the machine's private address, its generation and a per-assistant key),
    `lm-browser-idle` (`done` when the session ended), and each heartbeat's `browser: {sessionId, active}`, whose
    answer carries the credit. **Any failure** (a refusal, 25 s without an answer, the machine's agent silent for
    15 s, a refused key): the session runs on the assistant, silently, and the server counts it in its metrics.
    **Except while the assistant is throttled right now** (a throttled window in the last 60 s), when its own
    Chrome would crawl: anything but a refusal (no credit, or any other) is asked again, the same session, every
    2 s for about 60 s in all; still failing, the action fails and the next one asks again (no 10-minute wait). A
    refusal still means the assistant's own Chrome, and a session already running there stays there.
  - **The agent** on the browser machine listens on its private address, port 8801, and refuses every request not
    signed with the per-assistant key (HMAC over the assistant, generation, method, path, time and a one-time
    nonce; the key never crosses the network and lives in the server's own state, never readable by the agent's
    shell). It drives Chromium over a pipe and relays CDP message for message; the pipe outlives the connection,
    so when the assistant's sockets die (its own suspend) the server reconnects and the pages, targets and
    session ids are still there. 30 s without a connection: the session is lost, and the agent's next browser
    call says so.
  - **Logins stay on the assistant.** At the start the login files (cookies, local storage, IndexedDB, saved
    passwords and autofill; never the cache, history or Chromium's lock files) and the running Chromium's cookies
    (session cookies included) are copied into the browser machine's memory (a tmpfs: nothing lands on its disk);
    they come back before every suspend and at the end, taken only if their version is newer (never by file times)
    and the logins here haven't changed since that session's copy was made (newer logins here always win).
    Both Chromiums keep cookie values under the fixed `basic` key so either can read them.
  - **Idle a minute** (no CDP call from the agent or the browsers, no live view running): the logins come back and
    the cloud is asked to suspend the machine (pages kept, no credit used); the next call resumes it first. Before
    the assistant itself sleeps, the same happens first, always (activity or a live view doesn't call it off). A
    page held for the person (30 minutes) sleeps there too.
  - **Live view**: encoded next to Chromium over there (the same encoder and rates), forwarded through the
    assistant to the device's video track; the rate is chosen on the assistant from the device's NACKs and the
    browser machine's own timer lag.
  - **Firewalls**: on the assistant only the server's user may reach its browser machine's one address, on port
    8801 (set at run time by a root helper, `krewbot-netd`, which takes nothing but one private address); the
    browser machine lets in only its assistant and reaches no private address at all.
  - Credit used up: new sessions run on the assistant; a session under way finishes there, capped at 30 more
    active minutes (the cloud's count; the heartbeat's answer ends it).
- **Logins:**
  - A card with username and password fields; **the server fills them into the page**, and the agent never
    sees the values.
  - "Save for this site" stores the login in the vault.
- **Cookies:** shared across browsers and kept.
- **Cookie import from your real browser:**
  - It needs an access request card ("Import cookies from Chrome for linkedin.com?").
  - **The Mac app does the import natively**, with a macOS Keychain prompt (or Full Disk Access for Safari).
  - Per site by default; "all sites" is possible, with a warning.
  - The agent only gets a count.
  - Supported: Chrome, Arc, Brave, Edge and Safari. A container receives the cookies from the Mac.

## 15. Secrets vault, connectors and skills

**Secrets vault:**

- **Storage:** the Keychain on the Mac, or an encrypted file in the container protected by the container
  secret.
- **Settings → Vault** lists the entries (name, kind, site or service, last used). Values are never shown
  after saving.
- **The agent uses secrets without seeing them:**
  - logins are filled by the server;
  - `{{vault:name}}` placeholders in commands are replaced by the guard just before running, and the output
    is masked; typed into a page (browser_type, or browser-harness through its gate), KrewBot types the
    value and masks it in everything the browser returns (2026-11-19). A US Social Security number (or ITIN)
    goes this way, never in the chat or memory. Birth dates and ID, tax and social numbers (passport, ID
    card, driving licence, Known Traveler; other countries' tax and social numbers, a US EIN) are sensitive, not
    secret (2026-12-19): kept in memory like other facts, masked in logs, telemetry and bug reports, and a
    mail, an iMessage, an app's change, a website form or message box that sends one shows a card naming it
    ("It includes your passport number"), even where the channel itself is Always (a connection or app at
    Always, a site's Always, details saved for any site). That card's Always is for that detail and
    destination ("Always allow sending your passport number to evisa.example.org"), listed in Privacy &
    Security with Back to Ask; once given, scheduled tasks and workers send it there with no card. The date of
    birth on a website's form is the exception (owner, 2026-12-21: "Always share this information as an action in
    the card to enable dob sharing always"): its card's Always is "Always share my date of birth", for every site's
    forms (not mail or messages to a person); an Always for one site still holds. A date of birth in parts (a month
    and a year list) counts as one. When the form's other values are the person's details, the card offers those
    apart ("Always send these details"), so its Always covers the date of birth alone. ID document
    numbers are known by their label next to them; tax and social numbers by shape and, where the format has
    one, its check (Steuer-ID, NIR, SIN, TFN, NIF/NIE);
  - connector OAuth tokens live in the vault.
- **Adding entries:** in Settings, or through an agent request card with a field.

**Connectors** (remote MCP servers):

- Added in Settings, by URL or from a short built-in list.
- **Service OAuth tokens are kept by our server,** and the tools are proxied through our MCP endpoint.
- **Permissions:** allow-listed read-only tools are allowed; everything else asks. (Revised 2026-11-14, "What asks"
  below: only consequential actions ask.)
- You can switch a connector off or remove it.
- The agent can ask for a connector with the access request card.

**Skills** (`SKILL.md` folders):

- They live in `~/KrewBot/skills/` (`/data/skills/` in the container), and one folder is exposed to
  whichever engine runs. OpenCode uses its `skills` list (verified).
- **The agent creates skills on request**, shown in chat with Undo.
- **Installing from a link** goes through an approval card showing the contents. Their scripts run under the
  normal rules.
- **Settings:** a list of skills, with on/off and Remove for each.
- **Reading them:** the server reads a `SKILL.md` only as a regular file (never a FIFO, socket or device), and
  follows links only into the skills folder, the user folder or (on a Mac) the home folder, judging each link's
  target as text before opening anything there. Anything else is skipped and logged. Claude Code's restart check
  reads the user's own copy, not the exposed folder's link.

**Decisions (approved 2026-11-07):**

- **Skill Undo:** after each chat turn the server compares the skill folders with the ones before the turn;
  each new skill gets a system card in that chat ("Created skill weekly-report · Undo"). Undo deletes the
  folder and marks the card undone on every device (`skills.undo`).
- **Install from a link:** a `skill_install(url)` tool takes a GitHub folder URL (downloaded through the
  GitHub API) or a direct `SKILL.md` URL. The approval card lists every file and shows `SKILL.md` in full;
  nothing is written before approval.
- **Vault in commands:** the guard replaces `{{vault:name}}` in a command just before it runs (both
  engines' pre-tool hooks accept edited input) and replaces the value with •••• in the output. Two entry
  kinds: login (site, username, password) and secret (one value).
  A plain curl to the secret's own site runs on the server's side: the server starts the system's curl in the
  call's folder (inside the agent's sandbox on a Mac; as the engine user, from a root-owned copy it can run but not
  read, on a hosted machine), with `-q` first and every word and value in curl's config on stdin, so no value is in
  any process's arguments or environment. Its output is masked as it comes into a file the agent reads but can't
  write (stopped at 50 MB: the agent saves larger replies with `-o`, which, as before, isn't masked); the engine
  runs a short command that prints it in place of the agent's, so the call, its timeout and its stop stay the
  engine's, and the model and the app see the agent's own curl. Options that read stdin aren't plain (they ask).
- **Order after skills and the vault:** connectors next.
- **Connectors (approved 2026-11-07):**
  - Tools the server marks `readOnlyHint` start as allowed; Settings lists each connector's tools with an
    Allowed / Asks switch per tool. Everything else asks (an approval card per call). Revised 2026-11-14 by
    "What asks" below.
  - No built-in list yet: connectors are added by URL; the list comes once specific services are tested.
  - Sign-in follows the MCP authorization spec (discovery, dynamic client registration, PKCE). The sign-in
    page opens on the device in use; our server receives the callback and keeps and refreshes the tokens in
    the vault. Servers without dynamic registration take a client ID and secret in Settings.
  - The agent asks with `connector_request(name, url, reason)`: a card in the chat whose Add adds the
    connector and starts its sign-in; the tools are available from the agent's next turn.
- **Apps the OpenBot way (approved 2026-11-14).** Modelled on CopilotKit/OpenBot (b8c7d74:
  `docs/plugins/composio.md`, `mcp-by-url.md`, `architecture.md` "Holding more tools than one request
  carries"). Built-in connections and Mac tools stay as they are.
  - **Composio, the user's own key.** Optional and off by default. The key is a secret (`composio`: Settings,
    or `krewbot secret set composio`); the user's accounts live in their own Composio project, so
    "we never receive your data" holds. Connections says plainly that these apps' logins and calls go
    through Composio. Disconnecting an app revokes the account at Composio; removing the key says the
    accounts stay in the user's Composio project. Apps that need a key the person holds take it in our form
    and hand it to Composio. Apps that need an OAuth client registered by an operator aren't offered.
  - **What asks.** For Composio apps and MCP connectors: deleting or removing for good, sending or
    messaging, posting or publishing, sharing, inviting or changing permissions, paying, purchasing or
    refunding, and deploying, merging or pushing ask; everything else (reads, creating, editing,
    labelling, moving) runs. Classified from the action's name (its verb) and its hints (Composio's
    `readOnlyHint`/`destructiveHint` tags, MCP annotations); anything unclassified asks. The per-connection
    and per-tool Allow / Ask / Deny switches override either way, and `apps.askEveryChange` (settings.json,
    default false) restores asking before every change. After content from outside in a turn (an email, a web page,
    an app's result…; permissions.md), changes that run by default ask too until the person's next message. Approving runs that one call; "always" is the
    tool's switch in Connections. On a code host (GitHub, GitLab through Composio; security review
    2026-12-03 #22) changes to code, refs, branch protection and access ask too (a file write is a commit);
    a call that writes a CI workflow (`.github/workflows/`, `.gitlab-ci.yml`) or makes something public
    (visibility, a public gist, `public: true` / `private: false`, a new public repository) asks every time
    with no Always, whatever the tool's switch. Issues, comments and labels keep their kind.
  - **One page.** The existing Settings → Connections gains a search, "Your apps" (everything connected:
    built-in, MCP servers, Composio apps, each opening its tools, account, switches and Disconnect) and "Add
    an app": built-in connections first, then the curated MCP servers, then "Add by URL", then "More apps",
    which asks for the Composio key once and then browses its directory. The vault is linked at the bottom.
    Search, connectivity and Composio status drive one directory refresh. Only the current request
    can publish results or an error. A successful search replaces a previous search failure without
    clearing errors from separate connection actions.
  - **Who serves an app.** A built-in connection, else the service's own remote MCP server, else
    Composio. A vendor server that refuses our sign-in (Figma refuses unknown clients) falls back to
    Composio.
  - **Knowing who has an MCP server.** A list in the server of official remote MCP servers whose sign-in
    we've tested (name, logo, URL) shows as ordinary tiles. A search also asks the official MCP Registry for
    verified remote servers; those appear only in search results, marked untested, adding one asks to
    confirm, and all their tools start at Ask (their descriptions reach the model).
  - **Cards unchanged.** No new card graphics. Approvals use today's card ("Okay to go ahead?", Approve /
    Reject). An app that isn't connected, needs signing in again or is turned off uses today's connect card
    (`connector_request`, MuseChatCard with the app's logo in the `logos` slot like "Connect Google
    Drive"); only its line and button vary (Add…, Reconnect…, Turn on…).
  - **Logos.** Curated MCP servers ship bundled logos (`logo-<id>`). For the others the server downloads
    the logo Composio or the MCP Registry publishes, once, accepts only a small PNG (at most 1024 px a side)
    or an SVG that passes a strict allowlist (`apps/svg.ts`; rendered to a PNG of at most 128 px in a
    child process killed after 5 s), caches the PNG and serves it to the apps; devices never fetch from
    third parties. Every logo URL and byte is hostile: https on port 443 only; the host must resolve only to
    public addresses (no private, loopback, link-local/metadata, CGNAT, unique-local or 6PN), checked at
    each of at most three redirects and pinned for the connection; 64 KB counted as it streams; 10 s in all.
    At most 500 failures (retried after a day) and 500 downloads are tracked. None or a failed download:
    the symbol.
  - **Actions as real tools.** Each Composio action, and each tool of a large MCP connector, is a real
    tool on our MCP endpoint under its own name, so the gate and the activity log see the real action (and
    Composio's toolkit version, recorded with each call). An app with up to 50 tools has them all listed;
    past that they wait behind `find_tools(query)`, which reveals the matching ones in that chat.
    `run_tool(name, input)` runs a revealed tool that isn't listed yet (below), through the same gate.
    Rejected: Composio's Tool Router (its sandbox and bash tools run outside our gate; batch calls) and a
    find/run pair alone (weaker for small models).
  - **Revealed per chat.** Revealed tools belong to the chat, stored with it like its engine session IDs,
    not to an MCP connection. A tool list is the core tools plus the chat's revealed ones. The endpoint
    keeps an MCP session for its token's life (a turn; a chat's open Claude process) and sends `notifications/tools/list_changed` when
    `find_tools` reveals something. Claude Code lists tools at each turn's start and refreshes on the
    notification, so a reveal shows on the next step. OpenCode keeps one MCP connection for every chat: it
    lists every tool revealed in any chat, and the guard plugin's `context` hook removes, on each model
    request, the ones this chat hasn't revealed (the turn's list, read when it starts). So on OpenCode a
    reveal shows from the next turn, and in the turn that revealed it the model uses `run_tool`.
  - **When revealed tools go.** A revealed tool unused for 5 turns in that chat is hidden again;
    compaction hides those unused since the last checkpoint; at most 40 per chat, least recently used out.
    Only what the model sees changes: accounts and engine connections are untouched, and `find_tools`
    brings a tool back at once. This keeps the main chat, which never ends, from collecting every app's
    tools. A schedule remembers the actions its runs used, and they're revealed when it runs.
  - **Review of 2026-11-15.** Decisions:
    - **Composio by sign-in, the default.** Composio's MCP server for people (connect.composio.dev), each
      person signed in by OAuth to their own Composio account; the key (above) stays as an option. The server
      alone uses Composio's meta-tools, each for one thing: search (what `find_tools` finds), get-schemas,
      manage-connections (only from our card) and multi-execute with one action per call, so Allow / Ask /
      Deny applies to every action. Code-running tools (workbench, bash) and any meta-tool Composio adds later
      are never called. Each app is its own entry ("Gmail · via Composio"); Composio itself stays out of
      Your apps. Signing out leaves the apps saying Composio isn't set up. When a person's Composio has
      several accounts of one app, every action names Composio's default one (Composio runs none otherwise),
      and an app with an active account counts as connected, though Composio starts a new sign-in when asked.
      (Superseded for apps given a second account in KrewBot: see "Several accounts" below.)
      The test fake answers in the shape of replies recorded from a real account (test/fixtures), checked by
      a test.
    - **`connector_request(name, reason)`, name only.** A tested app connects directly; any other goes
      through Composio: if the person isn't signed in, the card's first step is that sign-in, then the server
      finds the app and the app's own sign-in opens at once, as in Settings; or it marks the card "not available". Adding by address is in Settings only.
    - **Google and Outlook through Composio only** (§10). Their own code is removed.
    - SVG logos are turned into PNG on the server; a Feed post's app source is the item's own
      link from a read the run made, on that app's own domains; check-ins read apps on for the Feed
      (reads only, never approvals, a call cap; mail and calendar apps every pass, others in the morning).
  - **Several accounts of one app (2026-11-29).** Any app (an MCP server,
    Composio by key or by sign-in) can hold several accounts, added only when the person asks: the card
    (`connector_request` with `another_account`) or the app's Add account in Settings. Each account is a
    connectors row under the app's (`parent_id`), signed in and removed on its own; on/off and Allow / Ask /
    Deny stay with the app. The agent sees the app's tools once; with two or more accounts each takes a
    required `account` (the accounts' names, `app_account` when the tool has its own `account`), and a call
    without one fails with the names, so none is guessed. By sign-in, the app's own account is pinned to
    Composio's default when the second is added, and a new account is the one that appears after Composio's
    page. Check-in probes and a friend's calendar read cover every account. Removing the app's own account
    hands the app to the next, under the same slug.
  - **MCP servers on the person's Mac (2026-12-21).** Any MCP server that runs as a local program (stdio), as a
    connector of kind `mac`.
    - *Adding one:* only in the Mac app (Add from this Mac): the person pastes its `mcpServers` setup, sees the
      command and approves it. The agent, the CLI, `settings.json` and other devices can't, as approving one runs a
      program; and not while an assistant has the Mac's screen (computer use), which could click the approval. The iPhone shows it, sets its tools to Allow, Ask or Deny, and removes it.
    - *What stays on the Mac:* the command, its arguments and environment, in the Keychain. The server gets the
      name and tools (`connectors.setMac`). A call goes to that Mac as `mac.call` `mac_mcp`; with the Mac away the
      agent is told so, never an empty answer.
    - *Running:* `MacMCP` starts it on its first use through `krewbot-disclaim`, so it has none of KrewBot's macOS
      permissions, with only the usual variables, the person's terminal `PATH` and its own environment. One that
      hangs is stopped and starts again on the next call. If it then offers other tools, the server gets them
      first and nothing runs; a tool that's new or changed asks again, also with the whole server on Allow. Calls that
      arrive while it starts wait for that one start. Stopping one stops what it started too (npx, uvx). They stop when
      the person turns off "use this Mac", and their setups go when the Mac forgets the assistant.
    - *Whose:* one person's (the Mac's account). Others on the assistant don't see it in lists or live updates
      (they get `connector.removed` with the same `seq`, so nothing looks missed), can't change it (nor through the assistant's
      settings tools, a card or Undo), can't allow its cards, and their turns neither list nor run its tools. When its
      Mac is no longer a device of the assistant (unpaired, or the assistant moved to the cloud), it goes; the person
      adds it again.
    - *Approvals:* as for an app added by its address: everything asks until the person says otherwise. Results
      count as outside input. Check-ins skip it until `connectors.feed` turns it on, which the assistant can only do with a card, and never read a guest's.
  - **Build order:** (1) per-chat MCP sessions, the revealed set and its expiry, `find_tools`/`run_tool`
    and OpenCode's per-turn tools map, first on large MCP connectors; (2) the action classifier ("What asks") for
    connectors; (3) Connections: search, "Add an app", the curated list and logo cache; (4) the MCP Registry
    search; (5) Composio: key, directory, connect and disconnect, actions as tools; (6) schedules
    remembering their actions. Before (5): a test that GLM Flash finds and calls a revealed tool reliably.
  - **Built (2026-11-14, branch `integrations`).** All six steps. Composio apps are connectors of kind
    `composio` (url `composio:<toolkit>`), so they share Your apps, Allow / Ask / Deny, find_tools and
    the gate. Allow / Ask / Deny live in settings.json `connectors.permissions` (slug → tool or `"*"`).
    The tested list is 15 servers that pass OAuth discovery and dynamic client registration; signing in
    to each end to end is still to be checked by hand. Composio has only been run against a fake of its
    API. GLM Flash found and called a hidden tool in 5 of 5 chats (`test/live/find-tools-free.test.ts`).
- **Browser (approved 2026-11-07):**
  - **What asks:** clicking a submit button or anything that would submit a form, pressing Enter in a form
    field, and clicking a button or link whose name says buy, pay, order, checkout, post, publish, send,
    submit, confirm, delete, subscribe or similar. Links, tabs, menus, typing, scrolling and reading are
    allowed. The card shows the page, the element and what was typed in the form.
  - **Tools:** `browser_snapshot` returns the page's accessibility tree with refs (e1, e2…); click, type,
    select and press act by ref; open, back, tabs, screenshot and close round it out.
    `browser_wait` (approved 2026-11-09) waits up to 60 s for text to appear, or without text for the
    page to stop loading, then returns the snapshot, so the agent doesn't sleep in the shell.
    After a submit, the reply also lists the addresses of the page's own links (menus, header and footer aside;
    at most 10): a confirmation's link to change or cancel is often shown nowhere else, and the browser closes
    with the turn. Other pages show links without addresses.
  - **Browsers:** one persistent Chromium profile in KrewBot's data holds the cookies; each "browser" is
    a page in it, tied to the chat that opened it; at most 5 (hosted: 2); idle pages close after 15 minutes, except ones waiting on the user (an approval, a login card, "show it to me"), which are kept for 3 days.
  - **First round:** the tools and approvals, the live view with take-over and hand-back (a screencast
    over our connection, the user's input forwarded), "show it to me", and login cards filled by the
    server with "Save for this site" (saved only once the login works). Cookie import is done (below).
- **Mac tools (approved 2026-11-07):** the Mac app registers the tools it can run over its own socket
  (`mac.register`); the server forwards each call as a `mac.call` event and waits up to 30 s for
  `mac.result`. The server owns the definitions and rules; with no Mac connected the tools say "Your Mac
  isn't connected". Reads, and creating events (no guests), reminders and notes, just run; sending a message
  asks. Messages turns on from an access card (`mac_request_access`) or Settings, once Full Disk Access is
  granted.
- **Whose Mac (security #15, #27; UX review items 14–15, 2026-12-03):** the server keeps one Mac per Apple
  account (the device's `account`; the owner's devices, and every device of an assistant on no account, share
  one). A Mac tool runs only on the Mac of the person asking: the account of the device whose message started
  the turn (`chats.asker`; a worker keeps its chat's as it was made, a scheduled task's runs its maker's,
  `schedules.creator`; background work the owner's). No one's call reaches another person's Mac; with none
  connected for them the tool says "Your Mac isn't connected", and each result says which Mac ran it. On the
  Mac, an assistant gets its tools by default only if you own it (this Mac's own, or a hosted one you're the
  owner of); any other, one you're a guest on too, needs "Let <name> use this Mac" (Settings → This Mac,
  off by default). A Mac that isn't letting an assistant use it registers no tools (a guest's doesn't register
  at all), and a call there posts a `mac_access` card of kind `this-mac`: "This Mac hasn't allowed <name> to use
  it", with that switch. Messages is per assistant (the old one switch carried over as on for your own only).
  `mac_cookies_read` names one site; an empty one is refused.
- **Cookie import (approved 2026-11-07):** `browser_import_cookies(from, site, reason)` posts a card; on
  Import (with an "All sites" option and a warning) the Mac app reads and decrypts the cookies (the browser's
  key, asked of macOS once, for Chrome, Arc, Brave and Edge; Full Disk Access for Safari) and sends them to the server
  (`browser.importCookies`), which adds them to the browser profile. The agent gets only a count.
  Settings → This Mac can import by hand.
- **Quick Ask (approved 2026-11-07):** a Carbon global hotkey (⌥Space by default, no Accessibility
  permission; changeable in the menu bar) opens a floating panel.
- **Push notifications (2026-11-07):** not for now. Superseded 2026-11-10: direct APNs is built (§16).
- **Browser approvals (approved 2026-11-07):** an approval for a browser action stays valid as long as its
  page is kept (both 3 days). Approving checks it's the same page, element, row and form.
- **Event log (approved 2026-11-07):** streaming updates of a reply are dropped from the log once the reply
  is final, so the log keeps one copy of each message. Live clients already had them; catch-up gets the
  final version. The log's numbering then has holes, so a catch-up applies what's there and doesn't treat
  the holes as missing events.
- **First run (approved 2026-11-07):** on the Mac, two screens before the first chat: connect a model (all
  five providers side by side) and name the assistant (since generated names, the first screen: its generated name,
  editable, with Another name and Skip, on every device that runs the first run, hosted ones included). Finishing (`setup.finish`) posts "KrewBot is set
  up." to the main chat and the assistant writes a greeting; that reply is the model check, so a key that
  doesn't work returns to the model screen with the reason. Servers that already had a model count as
  set up. With Run on this Mac, setup is done at once and the greeting waits for the model's download. A quit
  meanwhile loses neither (2026-12-30): at the next start the download goes on from what it has, the greeting is
  written into the reply the quit left empty, before anything sent meanwhile is answered, and once it's there one
  notification says "I'm ready.", unless someone is reading the chat. A download that fails (offline) leaves the
  greeting owed: the download is tried again every five minutes until the person writes, and at the next start.
  The AI is chosen in two steps (2026-12-14). "Choose your AI": Use free models, Connect my AI provider and Run on
  this Mac (where it can run), with the share box. "Choose a provider": Claude and ChatGPT (plans) and Gemini (a key,
  with its free tier), one Connect button (Next once KrewBot holds it), and More providers (searchable) for the other
  keys and your model server. A plan's row says when KrewBot already holds it (Connected, with Reconnect), or, on
  the Mac that runs the server, what's signed in there already (`settings.signIn.detect`: Claude Code's
  `claude auth status` and `codex login status`, asked of the programs themselves, never their files or the
  Keychain). Signing in is still KrewBot's own.
  Switching providers clears the pasted key or token. A Claude setup token also works without browser sign-in.
  A key asks for nothing but the key: its models are picked from the provider's live list, the newest of its middle
  tier for chats (Anthropic's Opus, OpenAI's Sol; Gemini's best in its free tier, Hydrogen) and of its cheapest for
  check-ins, and changed in Settings → Model from a menu (OpenRouter's hundreds are searched). Before a key is
  saved the provider is asked once with it (its model list; OpenRouter's key page): a clear refusal (401, 403,
  Google's 400) stops it with "<provider> refused this key"; no answer saves it as before.
- **Guided setup (approved 2026-11-08):** after the greeting the assistant walks through the optional
  setup as a conversation, one step at a time: mail and calendar, the iPhone, Messages on the Mac, web
  search. It asks, waits, and shows that step's card only on a yes (`offer_setup`, whose
  state comes from the server's accounts and devices, or `mac_request_access`). The steps are a built-in
  skill, `krewbot-setup`: it ships inside the server like the manual, is always on and read-only, is
  written into the engines' skills folder next to the user's own, and isn't listed in Settings. The user
  can ask for it again any time ("help me set things up"). Outside it, asking first doesn't apply: when a
  request needs a connection that isn't there (Drive, say), the card shows in that same reply. After the setup steps it shows what it can do
  (approved 2026-11-08): one concrete offer at a time, done on a yes: a weekday briefing schedule,
  something to keep an eye on (a watch), a browser task, a Space.
- **Container first run and pairing (approved 2026-11-07):** the container prints its pairing QR as text
  in the terminal (`docker logs`, compose or SSH) with the `krewbot://pair` link under it; a Mac clicks
  or pastes the link, a phone scans or pastes it. The first device to pair, iPhone or Mac, gets the
  first-run screens (model, name) and the greeting.
- **Google on a container (approved 2026-11-07):** the device signs in and the server exchanges the code
  (the client secret and the tokens stay on the server). The Mac catches the redirect on its own
  loopback with the existing Desktop client; the iPhone uses Apple's sign-in sheet with an iOS OAuth
  client added to the same Google project.
- **Container secret key (approved 2026-11-07):** the secrets file is encrypted with a key passed as a
  Docker secret or `KREWBOT_SECRET_KEY`; without one, the server generates a key on first start,
  readable only by the server user, and warns at startup.
- **Connect mode (approved 2026-11-08):**
  - The Mac app's first launch asks: "Run KrewBot on this Mac" (Host) or connect to an assistant (Connect).
    Connect mode then offers Sign in with Apple, skippable, which joins the account's hosted
    assistants; Host mode doesn't (a self-hosted assistant is never on an account). Connect also takes a pairing link (pasted, or a clicked `krewbot://pair` link, after the app
    asks) and pairs like the iPhone.
  - Switching a Host Mac to Connect in Settings stops its server and leaves the data untouched; switching
    back resumes it. Moving the data is live migration (§17).
  - A Connect Mac reaches a cloud server through the relay, like the iPhone. For a server on a tailnet
    (its link or addresses are ts.net or `100.x`) it uses its built-in Tailscale (one login link in the app,
    no Tailscale app needed). The helper joins as a client node and gives the app a local SOCKS5 proxy with a
    per-launch password, so TLS to the server's ts.net name stays end to end.
  - A Connect Mac lends its Mac tools (Calendar, Reminders, Messages…) to the server while it's connected,
    like any Mac.
- **Live migration (approved 2026-11-08):**
  - The assistant sets up the target itself, over SSH to a machine you already have (this Mac's own `ssh`
    and keys; the vault card from §17 when those can't log in). One plan-level approval covers the steps.
  - The data goes through that SSH connection (a tunnel to the new container), not over Tailscale, so the
    Mac doesn't need Tailscale on.
  - **The devices follow through the relay (decided 2026-11-12), not Tailscale:** the new server links to
    the relay with the same assistant key (`relay-identity` moves with the secrets, its registration with
    the database), so the relay routes the same aid to it, and devices that pinned the key keep working with
    their passes. Neither side needs Tailscale for a move; a target with Tailscale on (it has the source's
    `tailscale.enabled`) still shows its ts.net name to devices afterwards, as any server does.
  - Copy everything while you keep working, run the diagnostics on the target, then a freeze of a few
    seconds: a fresh database snapshot plus only the files that changed, and the handoff.
  - Built for Mac → container now; VPS → Mac and Mac → Mac stay in the design.
  - The VPS pulls the image from GHCR (`ghcr.io/krewbot-organization/krewbot`), built by a GitHub Actions
    workflow (each release as `:X.Y.Z`, `:edge` for the newest release, `:latest` for the one on prod); a move
    pulls the release the moving KrewBot runs (`:edge` only for a build that isn't a release). If the image
    can't be downloaded, the move stops and says moving isn't available yet; nobody is asked for a pull token.
  - **As built (2026-11-08):** agent tools `transfer_check_target`, `transfer_start` (the plan approval),
    `transfer_status` (re-check), `transfer_handoff` (the second approval) and `transfer_cancel`; the
    server runs every step itself. The target is the image started with a one-time
    `KREWBOT_TRANSFER_CODE`, its transfer port published on the VPS's loopback only. It checks the copy
    by starting the server in standby (no device listeners, no scheduled work); the final copy sends the
    files the target reports as different. The target drops the old host device and the engine sessions
    (engines are re-seeded from the chats) and picks its own tailnet name.
  - The check signs in to the server over ssh, so `transfer_check_target` asks first (the move's card, worded as a
    read-only check), and `transfer_start` never logs in before its own card (its plan comes from a check of the
    last 30 minutes, or says Docker is installed if missing). The move's ssh never forwards the user's
    ssh-agent or runs a `LocalCommand`, and its commands open no forwardings from the user's ssh config.
  - **Handoff through the relay (as built 2026-11-12):** a move starts only once the assistant has joined
    the relay (registered: the "Relay" check, also re-checked at handoff). The check names the devices that
    don't have the relay route yet ("Devices", not blocking): a device paired directly before the relay
    join gets it by itself (`relay.enroll`) the next time it connects, so opening KrewBot on it before the
    switch is enough; otherwise it pairs again afterwards. At handoff the source mints a relay pairing
    ticket (with a pairing code bound to it) for this Mac's own device before the final copy, so the new
    server knows it; then it **stops its relay link** before the new server starts, and the new server
    links with the same key (the relay would replace the old link with 4000 anyway, but the old one would
    try again). If the answer to the final copy is lost (the connection dropped, not a refusal;
    2026-11-13), the source asks `/transfer/status` (done: moved; finishing: ask again, for as long as it says so, up to 2 hours in all, decided 2026-11-13) and, with
    no answer, looks for the done marker in the container (`docker exec`); after 2 minutes with no answer at
    all, it stays in charge and relinks as before. Once moved, the source never links again, not after a restart or a `relay.url` change.
    `server.moved` names no addresses: devices drop the old server's direct ones and reconnect through the
    relay (the source also ends its relay sessions a moment after the event), and learn the new server's
    direct addresses from it as usual. A device without the relay route stays where it is. This Mac gets
    the pairing link from `migration.connectCredentials` (`krewbot://pair` with the relay half and no
    direct addresses), pairs through the relay as a new Mac device and switches to Connect mode. While the
    move's SSH access lasts (2026-11-13, "ask the new server"), each call gets a fresh link from the new
    server itself: `docker exec krewbot krewbot pair` in the container over the move's SSH, with its
    addresses and fingerprint taken out (relay only, hosted-style; it must carry the relay half for this
    aid), so the app's Retry gets a new ticket; the new server doesn't announce that code (no notice per
    try, 2026-11-13). Moved to the cloud (2026-11-28): no link;
    `migration.connectCredentials` answers `join {aid, key, relayUrl, oh}` instead, and the Mac joins the moved
    assistant with lm-join and its own Apple sign-in, like any device of the account. The cloud places the
    assistant with the moving account's owner hash and root in its policy, and the move's pre-checks require this
    Mac's assistant to be on that account ("Account"). Without SSH (it fails, or the old server restarted and
    forgot the target), the link minted before the final copy (code and ticket for 10 minutes, kept in
    memory only, never in the database) while it lasts; then an error saying to pair from the new server.
    No new kind of link or ticket. The target no
    longer turns its Tailscale on, and devices no longer look for a moved server on the tailnet. Not yet: a
    signed "moved" message (it's sent only over the devices' authenticated connections), delivery through
    push, and deleting the Mac's rollback copy after 7 days (it stays until you delete it).
- **IMAP/SMTP and CalDAV (approved 2026-11-08):**
  - Sign-in is a provider picker plus an app-specific password: iCloud, Yahoo, or Other with the IMAP,
    SMTP and CalDAV servers typed in. The form links to the provider's app-password page.
  - Microsoft is not a preset: Outlook.com and Microsoft 365 no longer accept app passwords over IMAP, so
    it joins the same picker with Microsoft sign-in (Graph; built, see below).
  - Same tools, every account: the mail and calendar tools, the check-in and the Feed work across Google
    and IMAP accounts alike; the agent doesn't see which kind an account is.
  - **As built (2026-11-08):** `accounts.connectMail` checks IMAP, SMTP and CalDAV before saving. The
    password is in the secret store (not the §17 vault, which holds the user's website logins); the servers
    are in the database. Search translates the Gmail syntax the tools document (from:, to:, subject:,
    is:unread, newer_than:, after:, …). A thread is identified by its root Message-ID; drafts go to Drafts;
    sent mail goes over SMTP and is copied to Sent. Calendar times without an offset are the user's time
    zone and are written in UTC. The check-in and Feed use the inbox's UIDNEXT and a CalDAV ETag map as
    cursors. In the "Other" form, ports 993 and 465 mean TLS from the start; other ports use STARTTLS.
  - **Security audit of 2026-12-03 (#13, #23):** always encrypted: without TLS from the start, STARTTLS is
    required (ImapFlow `doSTARTTLS`, nodemailer `requireTLS`), so a server that doesn't offer it (or one an
    attacker stripped it from) fails before any login; an `http://` CalDAV URL is refused, saved accounts
    included. request_secret `mail-password`: an iCloud or Yahoo address (icloud.com, me.com, mac.com;
    yahoo.*, ymail.com, rocketmail.com) always gets its preset, whatever servers the agent gives; other
    servers are on the card ("Your password goes to IMAP …, SMTP …"), and a card that would change an existing
    account's servers shows "Servers changed: from X to Y" with "Change servers and save", which submits
    `confirmServers` (without it, `secrets.submit` refuses).
- **Microsoft 365 and Outlook.com (approved 2026-11-08):**
  - One free multi-tenant Entra app registered by the project owner (work, school and personal accounts;
    public client, no secret). Its client ID ships in KrewBot; anyone can paste their own instead. Some
    company tenants need an admin to approve it.
  - Sign-in works like Google: a browser sign-in with PKCE on the Mac (its loopback) or iPhone (web sign-in),
    and the device hands the redirect to the server, which keeps the tokens. No device-code flow.
  - Microsoft appears in the same Accounts picker as iCloud, Yahoo and Other, and uses the same tools.
  - **As built (2026-11-08):** `accounts.startMicrosoftSignIn` / `finishMicrosoftSignIn` (scopes
    `offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite`), `settings.setMicrosoftClient`
    for the override (any device: there's no secret). Each account keeps the app ID that issued its refresh
    token; Microsoft rotates refresh tokens and the server stores each new one. Graph: threads are Outlook
    conversations; replies are drafted with createReply and sent from the draft; the Gmail search syntax
    becomes KQL `$search` (read state is applied to the results, since Graph can't combine it with
    `$filter`); calendar reads are in UTC; new mail since the newest inbox time; calendar changes through
    calendarView delta (yesterday to 90 days ahead). A meeting you organize is cancelled (attendees are told);
    other events are deleted. The client ID that ships is empty until the app is registered.

## 16. iPhone, navigation and other surfaces

**Only what you have (2026-11-30):** fewer choices on screen. A row shows only once there's something
behind it, so a new user sees the main chat, Feed, To-do, Library and chats, and the rest arrives as they
use it. To-do is the user-facing name of Tracking (§11; tools, protocol and storage keep `tracking`).

**Mac (2026-12-02, Muse's layout):** a narrow **rail of icons** along the window's left edge, the traffic lights
on top of it, each icon's name on hover. From the top: **Chat** (the main chat, its unread count), **Search** (⌘K; its field at the top of the
results), Feed, To-do, Library and Friends under the same rules as below,
then one icon per live browser and the pinned Spaces with **Spaces**; at the foot Update ready (when one is),
the **other assistants** (each its face, what's new on it, ⌘1…⌘9, its menu: Move Up/Down, Forget; the account's
not on this Mac yet; a click brings one to the front; ⌃⇥ / ⌃⇧⇥ too; the one in front isn't repeated: its face is at
the top of the chat), **+**, **Devices** (a phone) and **Settings**. The + is **Add an assistant** (owner,
2026-12-02), a card with two ways: **Connect your own** (the pairing card: how to get the link, paste its
krewbot://pair link) or **Get a private server**, a page of its own: Sign in with Apple
first, then what a private server is (always on, private, everywhere, cancel any time) and its price
("$9.99/month"), then **Start your free trial now** (**Resubscribe** for an account that had a subscription:
no second free week), which opens Stripe's Checkout in a sheet in the app (the Mac app can't use StoreKit, so it sells
the same subscription through Stripe). Closed without paying, the page is back where it was;
paid, "Creating your private server…" while the app nudges the cloud with the Checkout session (every 2 s for 20 s,
then the account's status until the server shows; after 2 minutes an error with Try again, which asks for the paid
server again rather than paying twice), then "ready", whose Set it up brings the new assistant to the front (joining
it from the account if needed) so its first run asks its name and the AI it uses. An account whose server runs hears
"At the moment you can only have one hosted server."; one whose subscription ended resubscribes here, and the
paused banner's Resubscribe opens the same Checkout. A Stripe subscription's Manage subscription (Settings → Account)
opens Stripe's Customer Portal in the same sheet, an App Store one Apple's subscriptions page; the iPhone says "Paid
through KrewBot on your Mac", with a Manage link to the portal in Safari on the US storefront only. Delete account
cancels a Stripe subscription (no "cancel first" as for the App Store's). The account itself is in Settings → Account. The chats are a **column** the **Chats** button at the top left opens (⌘J; Muse's): docked between the rail
and the page, or over the page when the page would keep less than 480 pt. Its top has a Search field (filters the
chats by title and last line) and a … menu (New chat ⌘N, Show archived, Close); then the main chat and the side
chats, each with its menu; with no side chat yet, "Start a side chat" and New side chat. Esc clears the search,
then closes it; opening any page that isn't a chat closes it too. The Chats button is on chat pages only: on
another page (Feed, To-do, Library, a Space, Settings…) its place has the **side-by-side chat** toggle, which docks
the last chat (else the main one) left of the page, about two fifths of the window (over the page when the page
would keep less than 420 pt), with a button to open it full. Pinned Spaces show on the rail as their first letter on their own color. A chat is one centered column (`MuseTheme.column`): the
assistant's face and the chat's name once at the top, replies in soft gray bubbles across the column with no
face beside each, the message box floating under the column. The face opens the **assistant's panel** on the
right (⌘I; Muse's): the face large, its name and whether it's connected, then four tabs: **Schedules**,
**Browser**, **Approvals** (the face counts those
waiting; anything that opens Approvals or Schedules opens them here) and
**Identity** (its name, then SOUL.md and MEMORY.md, the same cards as Settings → KrewBot). While it's open the face
leaves the top of the chat. A row's detail (a schedule's runs or a run transcript) opens inside the panel with
Back. The panel's left edge resizes it (dragged) or closes it (clicked); in a window too narrow to keep the chat 480
pt wide beside it, it slides over the chat. Rail icons, tabs and the top bar's buttons show their name (and
shortcut) in a bubble on hover.

**iPad:** one sidebar, in this order, with headers only on Web and Chats:

- the main chat, with Muse's face and what she's up to;
- **Approvals**, only while one is waiting (with the count): it needs you now;
- **Feed**, **To-do** (with the open count) and **Library**;
- **Spaces** (the Library's Spaces) with the pinned Spaces, once there's a Space, and **Schedules**, once
  there's a schedule (paused ones count);
- Friends (alpha, §friends);
- **Web:** one row per **live browser** (its page title), only while it's open; no section while none is
  (2026-12-01). A row opens the live view; a browser card's "Open browser" opens the same screen;
- **Chats:** New chat as the first row (⌘N), then side chats and Archived.

When the last approval, browser, Space or schedule goes while its page is open, the main chat opens.
On iPhone a browser is a cover over the current conversation. Opening it and tapping Done keeps
the selected chat in place, including when the browser later closes and the answer arrives.
A schedule's runs open from its Schedules row. On Mac and iPhone, delegation stays internal. Starting work
requires no separate approval. Actions keep their usual checks and approval cards appear in the original
conversation. The composer stops the active reply or, between replies, outstanding work in this chat
excluding schedules. Internal coordination, including stopping or redirecting work, stays out of the conversation, panel and step history. Approvals remain visible. When a worker browses,
its live browser card appears under the reply that started the worker, even if an earlier session used
the same browser ID. Both live and completed cards follow the first acknowledgment in the reply.
If the preview arrives before any words, a temporary “I’m on it.” appears above it until the reply
provides its own text. Browsing starts independently of that display order.
The assistant acknowledges once in a short sentence. During delegated work the avatar shows the overall
task (aim for two to four words with one optional contextual emoji). If omitted, the UI adds one for a small set of clear everyday activities, leaving the stored title unchanged. The live card shows the current
step or the site between steps. Foreground search queries stay in the step history. Approvals and handoffs retain their explicit wording. When the browser closes, **Open preview** shows the last captured page if available.
The app keeps completed previews by browsing chat until it quits. Parallel searches retain their own
last pages under the reply that launched them. A Markdown table stays a grid when its natural width fits the reply. Otherwise each row becomes
a card, with the first cell as its title and the remaining fields labeled by their headers. Long values
wrap beneath their labels. Copying the reply preserves the original Markdown in either layout.
A Markdown table cell containing an HTTPS image keeps
its photo link without fetching the image automatically. The Mac browser panel counts a running
worker on the browser or its chat as working even when the chat is idle. Manual control takes precedence.

If the model fails before producing reply text for a completed background task, even after a wait indicator, the chat shows the finished
report from the original run for that person alongside the error. Later hand-back replies cannot replace it. A provider limit also shows the usual sign-in or limit card.

Search is the sidebar's field (⌘K on the Mac, the rail's Search).

**iPhone (2026-12-02, Muse's layout):** a floating bar of icons at the bottom: **Chat** (the chat open last, else
the main chat), **Feed**, **To-do** and **Library**, counts on Chat and To-do. Every tab's top bar has **≡** on the
left, the assistant's face and the chat's name in the middle (a count while approvals wait) and the page's own
buttons. ≡ opens a drawer from the left: the assistant's name, the tabs, the pinned Spaces (their first letter on
their own color) and Spaces, live browsers, Friends (alpha), Devices, the other assistants (a tap brings one to the
front; the account's not here yet), **Add an assistant** (Get a private server: the App Store purchase; Connect your
own: pairing), the side chats and Archived (each with its menu), and at its foot Settings, Search (filters the
chats; Return searches everything) and New chat. The face opens the **assistant's panel** full screen (the Mac's:
Schedules, Approvals, Browser, Identity; anything that opens Approvals or Schedules opens it). The
other pages (Settings, Devices, a Space, a browser, Search) open over the tabs with Done. Chat replies are the
Mac's soft gray bubbles, no face beside each. The iPad keeps its sidebar.

**Several assistants (2026-11-24; the relay and the server already allowed several per device):** a device
can be paired with several assistants at once: the Mac's own (Host mode), ones on another machine, ones
hosted in the cloud. Each is its own `Session` with its own Keychain item (`CredentialStore`, account
`assistant:<serverId>`; the single `server` item from before moves there on first launch), pass, push key
and push grant, offline cache and unsent text. `AssistantList` (`LocalMuseUI`) keeps them in the order the
person sets and knows which one is in front; forgetting one removes only what this device kept for it, and
the assistant and its data stay where it runs.

- **Only once there's a choice:** the rail and the iPhone's switcher show with two or more assistants (or one
  on the account waiting to be added here). With one, another is added from Settings → Account → "Add an
  assistant…".
- **Switcher, Mac:** a rail along the window's left edge, as in a team chat app. Each assistant shows as its
  own face in its colours, with a pill beside the one in front, a status dot (connected, connecting, asleep,
  not connected) and a count of what's new (unread and approvals). A tooltip names it and where it runs (on
  this Mac, in the cloud, on a server, on another Mac). ⌘1 … ⌘9 pick one and ⌃⇥ / ⌃⇧⇥ step through them. +
  opens the pairing sheet. Its menu moves one up or down, or forgets it (not the Mac's own, which Settings
  stops instead). The menu bar lists every assistant, and approvals waiting on each.
- **Switcher, iPhone and iPad:** the face of the one in front at the top left of the chat list, with a dot
  when another has something new. Tapping it lists them all, to switch, add (the pairing screen), reorder
  or forget (swipe).
- **Connections:** the Mac keeps every assistant connected, so each can use the Mac's tools and the rail
  stays current. The iPhone connects only the one in front, since connecting wakes a hosted assistant that
  is asleep. The others reach it by push, each with its own grant (one APNs token, a grant per aid).
- **A pairing link while paired** asks "Add this assistant?" and keeps the others. It used to forget the
  current one, or switch a Host Mac to Connect mode.
- **Notifications** carry their assistant (`userInfo.assistant`: the aid, else the server id) and are
  grouped by it (`threadIdentifier`). Once there are several assistants, the assistant's name is the
  subtitle. For relay pushes, the extension reads the name from the `PushAssistant` record the app keeps
  with each push key. A tap switches to that assistant first (`AppActions.pendingAssistant`), and its
  RootView then opens the chat. Reminders and other local notifications get ids per assistant, so syncing
  one assistant's reminders leaves the others'. Direct APNs pushes (self-built apps) don't name the
  assistant yet, so a tap on one opens in whichever assistant is in front.

The live browser view has a bar under the page that never changes its size: Take over, or a big "Hand back
to KrewBot" while you have it. Close is apart, in the header, and asks before closing.

**Visual presentation:** both apps share one design system (`LocalMuseUI/Theme.swift`):

- **Palette and type:** warm ivory and dark plum surfaces, a plum accent and a coral-to-apricot glow.
  Headings are rounded.
- **Muse:** the assistant has a face, a glowing pebble with eyes. She blinks, looks up while she thinks
  and smiles in empty states. The app icon is her face.
- **Chat:**
  - bubbles in a readable column of 720 pt;
  - the user's bubbles are in the accent color;
  - bouncing typing dots before text arrives, and replies rendered as Markdown;
  - tool calls are one quiet line, with the formatted input and output a click away.
- **Cards:** every chat card shares one frame (an icon tile, a title, the content and a done state),
  with primary and secondary capsule buttons.
- **Long system text** (prompts, instructions, tool details) stays collapsed behind a quiet chevron. When
  opened it shows labeled fields, pretty JSON or Markdown.
- **Library:** filter chips (All, Media, Files, Links, Spaces) and search. Photos and videos sit in a
  square grid, videos with a play badge. Documents are cards with a Quick Look thumbnail, a type badge,
  the name, the folder, the size and the date. Links are cards.
- **Feed:** cards with a source tile, the title, the body, and Track, Less like this and Hide on each
  card. Wide windows use a grid; the iPhone uses swipe rows.
- **Layout and motion:**
  - single-purpose screens are centered both ways: first run, pairing, passcode, Devices and empty
    states;
  - motion is gentle and respects Reduce Motion.

**UI and UX decisions (approved 2026-11-08):**

- **Muse's face:** the pebble stays. She appears big in the greeting and empty states, small in the
  sidebar and next to her latest reply.
  - Her eyes follow the pointer on the Mac and glance around at random on the iPhone.
  - Moods are tied to real states: idle, thinking (a turn is running), waiting (a card needs you), oops (an
    error), done (briefly, after a turn) and happy (empty states). She dozes while the server is offline.
  - Her glow color is a setting (`appearance.avatarColor`: coral, ocean, forest, sunset, lilac, mono).
- **Theme:** the apps follow the system, and `appearance.theme` (system, light, dark) overrides it.
- **Your name:** `user.name` (asked at first run, editable in Settings → KrewBot) is used in the greeting.
- **Chat:**
  - Messages are grouped iMessage-style. A time label appears when 30 minutes pass between messages.
  - Replies fade in word by word as they stream. The view follows only when you're at the bottom;
    otherwise a "↓ New" pill appears.
  - An empty chat shows a greeting and three suggestions that send right away; a new user's main chat shows three ideas
    instead, also under the assistant's first greeting, until their first message ([ideas.md](ideas.md)).
  - Open “How I did this” from a reply’s menu to see its steps. Approvals and actions that changed
    something stay visible in chat.
  - A sticky "needs you" tray above the composer lists the cards waiting on you (and, in the main chat,
    approvals waiting in other chats).
- **Cards:** a finished card collapses to a one-line receipt that you can open again.
- **Voice:** Muse speaks in the first person in chat and on cards ("Okay to go ahead?"). System text
  (settings, errors, labels) stays neutral.
- **Recovery is transparent (2026-11-13; a consumer app, not a dev tool):** what only recovers or
  reconnects by itself shows nothing — no notice, card, banner or status about the workings (reconnects,
  relinks, pass renewals, wakes, restarts, a move's steps). The user sees errors that last and what needs
  them (approve, pair again, the passcode, Retry after a real failure), and security notices about
  changes a person made. The logs keep the detail.
- **iPhone:** the Chat tab lands on Muse. The side-chat list shows each chat's title, last line (the
  server's `Chat.preview`) and time.
- **iPad:** a Mac-like sidebar with every destination.
- **Mac chrome:** the rail and the page share the warm canvas, a hairline between them; the window's
  toolbar is see-through, holding only the Chats button.
- **Feed:** tapping a post opens a detail sheet: the full body, why it was picked, and its actions.
- **Tracking:** grouped by when (Overdue, Today, This week, Later, No date).
- **Library:** opening an item shows Quick Look with Muse's actions (Ask about this, Share, Save, Delete)
  and lets you page through the current filter.
- **Settings:** categories in a navigation list (Muse, Model, Accounts, Connections, Privacy & Security,
  This Mac, Advanced), with search.
- **Quick Ask:** a Spotlight-like floating panel with Muse's face.
- **Haptics and sounds:** none.
- **Offline:** Muse dozes and a quiet banner explains why once it has lasted; messages sent meanwhile wait in the outbox (§5).

**Search** (for the user): one box over the same full-text index. Results are grouped as:

- **Chats:** jump to the message;
- **Library:** file names;
- **Feed** and **Tracking**.

**Library** (read-mostly):

- **Files:** documents the agent created and documents you attached.
- **Media:** images.
- Quick Look preview, and a menu with Share/Save, Open in chat and Delete (plus Show in Finder on the Mac).
- There is no in-app editing, and the wiki is not shown.

**Spaces:**

- Self-contained HTML pages the agent builds in `~/KrewBot/spaces/` when you describe one in chat.
- They're shown in a locked-down web view: no network, scripts only inside the page, and data only from what
  the agent wrote.
- You can pin them, schedules can refresh them, and they're listed in the Library.
- **Decisions (approved 2026-11-08):**
  - A page can save small state of its own (checkboxes, notes, filters). It's kept in a JSON file next to
    the page, and the assistant reads it when it updates the page. Pages can't message the assistant.
  - The assistant makes and updates Spaces with Space tools (save a page, read its state). The server
    checks each page (nothing loaded from outside it), writes it to `~/KrewBot/spaces/` and tells the
    devices it changed.
  - The app fetches the page over its connection and shows it in a web view with no network at all (a
    strict content policy blocks every load). The page calls `window.krewbot.load()` and
    `save(state)`, which the app passes to the server. Pictures go inside the page.
  - **As built (2026-11-08):** `~/KrewBot/spaces/<name>/` holds `index.html`, `state.json` and
    `meta.json` (title, pinned). Agent tools `space_save` (keeps the saved state unless asked to reset it),
    `space_list` and `space_read` (HTML and state); deleting and pinning are the user's (Library or the page's toolbar).
    The server refuses pages that load anything from elsewhere (scripts, styles, fonts, pictures, frames,
    fetch/WebSocket), with the reason; pages up to 2 MB, state up to 256 KB. The apps show the page with
    the content policy put first, a web view that keeps no data, and every navigation cancelled; a tapped
    link to a website opens in the browser. Saves are batched (0.4 s). Pinned Spaces are in the sidebar
    and side menu; all of them are under Library → Spaces. Refreshing on a schedule is a normal scheduled
    task that calls `space_save`.

**Dictation and shortcuts:**

- A composer mic on the Mac and iPhone, using Apple's on-device speech recognition.
- App Intents on the iPhone: **Ask**, **New chat** and **Camera** (in Spotlight, Siri, Shortcuts and the
  Action Button).

**Voice calls:**

- One call screen.
- The parts version comes first: on-device speech recognition, then the normal agent, then Apple's
  text-to-speech. It works with any engine and is turn-based.
- A real-time version follows where the provider supports it (OpenAI Realtime, Gemini Live): the voice model
  hands real work to the main agent.
- Everything is transcribed into the chat. No avatar, just a plain waveform.
- **Decisions (2026-11-08), paused:**
  - Calls are between you and your assistant only; the assistant phoning other people is not planned.
  - Use a model's own realtime voice mode (OpenAI Realtime, Gemini Live), not a hand-built chain of
    speech recognition and text-to-speech. This replaces the "parts version" above.
  - Open when work resumes: which model talks when the main assistant is Claude (a separate voice
    setting, calls only with OpenAI/Gemini as the main model, or one provider to start).
- **Decisions (owner, 2026-12-01), resumed:**
  - **Turn-based on your own engine first.** No subscription (ChatGPT, Claude, Google) officially
    includes a realtime voice API (checked 2026-12-01: the Realtime API and Gemini Live need an API key;
    reusing the Codex login token is undocumented). So the first call version is the parts chain on the
    normal agent, which works with the Claude subscription at no extra cost. This reverses the 2026-11-08
    "realtime instead of parts" decision for now. Realtime with a user's own key: not decided.
  - **On-device Swift stack, built for smoothness:** FluidAudio (Apache 2.0): Silero voice detection,
    Parakeet streaming recognition, Kokoro voices (PocketTTS since 2026-12-02); Pipecat's Smart Turn model (BSD) for end of turn; Apple's
    voice-processing audio (echo cancellation) so you can interrupt it. The reply is spoken sentence by
    sentence as it streams. Audio never leaves the device; the agent gets text over the existing connection,
    so the server needs no audio stack. Macs without Apple Silicon fall back to Apple's speech recognition
    and voices. Not chosen: Pipecat on the server (adds Python and audio streaming), LiveKit Agents (needs
    its media server; its turn model is licensed only for LiveKit).
  - **Starts alpha** (`alpha.voiceCalls`, [alpha-features.md](alpha-features.md)): off for every
    assistant until its owner turns it on.
  - **iPhone and Mac; on the iPhone a real call.** A call button in chat on both. The iPhone uses CallKit:
    it keeps going with the screen locked, shows in the Dynamic Island, works with AirPods and CarPlay, and Siri
    can start it ("Call KrewBot"). The Mac has an in-app call screen.
  - **Approvals by voice, except Ask-only.** Replaced (owner, 2026-12-19) by tap-only approvals on calls,
    below.
  - **A late answer never counts (owner, 2026-12-08).** An answer on a call (tapped; spoken until 2026-12-19) may take 15 s
    once connected, and the wait for the connection (a dozing assistant woken) 15 s too; past the wait nothing
    is sent, and the call says the assistant is still waking up. Past the answer's 15 s, or when the connection
    drops while it's on its way, the app withdraws it (`approvals.decide` carries an `answerId`;
    `approvals.withdraw` refuses that decide, from that device, for the next 10 minutes) and the call says it
    couldn't only once the assistant confirms the card is still waiting; if the answer got there first, it says
    "Okay." The withdrawal gets 15 s in all (two tries), so a call waits at most about 45 s for an answer. With no
    reply to the withdrawal either, the call says it can't tell yet (never "couldn't"); answering again is safe. A
    server without `approvals.withdraw` (older) gets today's behaviour: "couldn't" at 15 s.
  - **Details (decided by precedent, 2026-12-01):** a call joins the chat it's started from; from Siri or
    CarPlay it goes to the main chat (like Quick Ask). Settings → Voice picks the Kokoro voice (one default).
    FluidAudio's streaming recognition is English only, so other languages use Apple's speech recognition.
  - **Realtime: not now, revisit after alpha.** No subscription includes it; the only free route is the
    Gemini API free tier (an AI Studio key; Google may use and human-review the content; limits unpublished),
    and local models (Moshi) are weak and Apple Silicon only. If alpha shows the turn-based call isn't smooth
    enough, realtime with the user's own key comes back for a decision.
  - **Interrupting (by precedent):** talking over the assistant stops its speech at once; what you say is
    sent like a message typed while it works.
  - **Spoken status while it works:** during tool work the assistant says one short first-person line
    taken from the running tool ("Checking your calendar…"), at most every few seconds, over a soft working
    tone. The line comes from the tool's name; no extra model call.
  - **Speech models from our own copy.** Turning on `alpha.voiceCalls` downloads pinned versions of the
    FluidAudio models (Parakeet, Kokoro and its eight voices; 322 MB) from our Cloudflare R2 copy, with progress
    and Wi-Fi only by default (settings.json `voice.cellularDownload`); no third party sees the download. Turning
    it off keeps them (off is dormant). The R2 copy is filled by a checked-in idempotent script
    (`apps/scripts/voice-models.sh`), served by the update server under `models/<set>/`. The apps use only the
    manifest whose SHA-256 they pin, of their own set (a plain version name); another one says to update the app,
    and something that isn't a manifest (a Wi-Fi sign-in page) is a network error.
  - **Simpler than the on-device stack above, decided while building (2026-12-01, by precedent):** Parakeet's streaming model has
    its own end-of-utterance token, so it tells when you've finished: Smart Turn isn't used. Cutting in is
    recognised words while it speaks (see the interruption rule below), so Silero isn't used either; a cough doesn't stop it. The
    voice is in settings.json (`voice.voice`, eight Kokoro voices, af_heart by default) and Settings → Voice,
    listed only while calls are on. Until the models are downloaded, and on Intel Macs or in other languages,
    calls use Apple's speech, without saying so (recovery is invisible).
  - **How the assistant talks on a call (owner, 2026-12-01):** a message said on a call is sent with
    `via: "call"` (ignored while calls are off); that turn's context says the user is on a call and the reply is
    read aloud (one to three short spoken sentences, no Markdown, long things in the chat). The built-in
    `voice-call` skill (server/src/skills/builtin/voice-call) has the rest: how to sound, reading a transcript,
    approvals on screen, one question at a time. It's exposed to the engines only while calls are on.
- **Decisions after the first real calls (owner, 2026-12-02):** the owner found the voice robotic, the working
  beep thin ("a person on their deathbed"), the status lines mechanical ("Searching the web", "Clicking") and the
  first seconds of a call cutting itself off.
  - **PocketTTS replaces Kokoro.** Kyutai's PocketTTS (through FluidAudio, `PocketTtsManager`) speaks on
    calls; the owner compared samples ("Pocket is much better"). Kokoro also loaded "Ready" and rendered silence
    where its Neural Engine graph can't run, and FluidAudio documents a robotic onset on the newest chips. The set
    is `fluidaudio-0.18.5-2` (Parakeet and PocketTTS with the five voices, about 620 MB), same copy and script as
    the speech models above. A set that fails to load is logged, and the call uses Apple's voice.
  - **The assistant says what it's doing.** Tool names are never spoken (this replaces the spoken status above). The
    `voice-call` skill tells the assistant to say one natural first-person sentence before it starts using tools
    ("Let me take a look.", "I'm checking your email."), once per request, never step by step (no "Clicking"),
    with roughly how long when it'll take a while. What it writes before a tool is spoken right away. When it
    works quietly, the call checks in on its own: after 8 seconds without speech, then every 15, with a different
    line each time ("Still on it.", "Almost there."); not while an approval waits on the user.
  - **The working sound** is a soft low bubble, picked by ear: two rounded notes (A2, then C♯3) rising a
    touch and fading out over about two seconds, every four seconds.
  - **Voices:** Michael by default; Settings → Voice offers Michael, Alba, George, Mary and Vera. A
    settings.json still naming a Kokoro voice keeps loading and calls use Michael.
  - **Cutting in.** Two or more words interrupt playback when most differ from the assistant's recent
    speech. The call compares recognition with the last three sentences that reached playback. Sentences
    still queued cannot displace the one being spoken. After an exact echoed phrase, the remaining words can
    interrupt when at least two are new and those form a majority.
    A transcript ending in “stop” also interrupts, even after an echoed fragment, unless the assistant
    itself recently said “stop”. The call skips the remaining buffers and later sentences of that reply.
    The assistant can finish the work in chat.
  - **Listening between turns.** Parakeet confirms the end of a turn after one more quiet 320 ms chunk.
    It keeps incoming speech across user turns. After playback it discards pending microphone buffers and
    resets recognition so the assistant's last word cannot carry over through the recognizer's audio buffer.
    At startup and after this reset, 160 ms of generated silence gives the first word some context without
    delaying microphone input.
  - **A model for calls (owner, 2026-12-02):** Settings → Model has a third choice, "Voice calls", under
    Chats and Check-ins, while the alpha is on. It lists the same provider's models; the default is "Same as
    chats". It's saved as settings.json `model.voiceModel` (through `settings.setModel`, so another provider
    starts on its chats' model). A turn with a message said on a call runs on it, on either engine. OpenCode
    switches a session's model each turn. The Claude engine starts a new process on the same session when the
    model changes (the model is fixed for a process's life), so the first turn after switching between calling
    and typing starts cold. A process with workers running keeps its model until they end.
- **Decisions (owner, 2026-12-19):**
  - **Approvals only by tap.** A call never takes a spoken answer to an approval: a word list read "I'm not
    sure" and "That's not correct" as yes, and matching the card on screen to the one a yes decides got too
    complex. When an approval arrives the call says once "I need your OK on screen to …" and the call screen
    shows its card; a tap decides it. With several waiting, the screen shows the oldest (in this chat or its
    workers) and the next once that one is decided. Everything said on a call, "yes" included, is a message to
    the assistant: a word or two said over its voice, too short to cut in and not its own echo, is sent once it
    finishes speaking.
  - **A call's results stay with that call.** A message still sending, a slow start or a tapped answer from a
    call that has ended (or been replaced by a new one) changes nothing on the call going on. Muting drops what
    was heard but not yet recognized, so nothing said before muting is sent. On the iPhone the app's mute button
    mutes the system call too (lock screen, Control Center), and the system's mute the app; CallKit actions for
    an earlier call are ignored.
  - **Cutting in, faster.** While the assistant speaks, a voice clearly louder than the loudest of its own
    recent playback (over 50% of it for 120 ms, above room level; its echo is always quieter) lowers the
    assistant's voice to a quarter at once, so the recognizer hears the caller's words. Words then stop it (the
    rule above); with no words within a second of the first voice, the voice comes back up, however long the
    noise lasts. A cough or a television only dips it. A word heard over the reply counts as its echo when it's
    one of the reply's words or a piece of one (recognition heard a loud "tomorrow" as "to morrow" and cut in).
    In the synthetic check a lone "stop" over the reply is still often not recognized, with the dip or without:
    longer phrases stop it every time. Real calls' timings decide what comes next.
  - **The next sentence is ready.** The call synthesizes the next sentence while the one before it plays, so
    the gap between sentences is the player's, not the synthesis time.
  - **Timings in the device log.** When the caller next speaks (or hangs up) the call logs one line for the turn
    before (`com.krewbot` / `voice`): last words to final transcript, send to first sentence playing, the gaps
    between sentences, when the caller cut in from their voice to the player stopping, and the loudest the
    microphone was against the playback (to tune the threshold on real devices). No words or audio. Nothing is
    uploaded.
  - **A synthetic check for echo and cutting in.** `apps/scripts/voice-synthetic-test.sh` runs the real
    recognition and voice models on a Mac with scripted speech (`say`), feeds the replies back at echo levels
    and checks the call's rules: a ten-turn conversation transcribed exactly, no cut-in or dip from echo alone
    (up to 45% loud), every "please stop talking now" stopping it, and the dip whenever the caller talks; a lone
    "stop" is counted, with and without the dip. No microphone or speaker is used, so it
    doesn't replace a check on real hardware.

**Push notifications:**

- Self-built apps (built 2026-11-10): direct APNs from the server, with the owner's APNs key.
  - The key goes in with `krewbot push set-key --key-id … --team-id … < AuthKey_….p8`. The .p8 is kept
    encrypted as the secret `apns-key`; only `push.keyId` and `push.teamId` are in settings.json.
    `krewbot push test` sends a test; `krewbot push off` deletes the key.
  - The iPhone asks to allow notifications as soon as an assistant is on it, paired by code or joined through the
    account (2026-12-30; before, only pairing by code asked). One that joined earlier and was never asked is asked
    when the app next opens; iOS asks once. Settings says "Notifications are off" for never allowed as well as for
    turned off, with the button that turns them on.
  - The iPhone app registers at launch and sends its token on every connect (`devices.setPushToken`:
    hex token, `sandbox` for Debug builds or `production`, and its bundle ID as the topic). It's kept on
    the device's row and dropped when the device is removed or APNs says the token is gone (410,
    `BadDeviceToken`, `Unregistered`, `DeviceTokenNotForTopic`).
  - **Only devices without a live connection are pushed.** A connected app shows the same thing as a
    local notification, so nothing appears twice.
  - The payload is the notification text plus the chat id (a tap opens that chat). It goes to Apple in
    clear, like any APNs alert.
  - Push needs a paid Apple developer team. Only Release builds (TestFlight) ask for the capability, so a
    free Personal Team can still build Debug.
- The published app: a tiny serverless **push relay** run by the project owner. Payloads are end-to-end
  encrypted, each device gets its own ticket, and there are no accounts.
  - Built (2026-11-12) as part of the relay (its push protocol), which holds the published
    app's APNs key (Worker secrets) and its bundle ID (`com.krewbot.ios`).
  - The ticket is an `lm-pushgrant`: the phone makes an X25519 **push key** (kept in its Keychain), signs
    its APNs token, environment and push key with its device key, and sends the grant with its token
    (`devices.setPushToken`, `grant`). The server checks it (signed by the device's relay key, for this
    assistant and that token, with an `exp` in the future: one without `exp` or past it isn't kept) and keeps it on the device's row; a token sent
    without one drops it. A grant that doesn't check out is logged and the token kept without it.
  - Per device: an alert goes **through the relay** when the device has a grant and the server has no
    APNs key of its own, or the device runs the published app (its topic); otherwise straight to APNs as
    above. A self-built app with the owner's key works as before.
  - Through the relay the payload is an `lm-alert` JWS signed by the assistant (2026-11-13: claims
    `{aid, did, title (≤200), body, chatId?, iat}`, at most 2200 bytes, the body shortened to fit;
    `protocol/fixtures/push/alert.json`), so the app knows it's from its assistant and for this device. It
    is sealed to the push key with HPKE (RFC 9180, X25519/HKDF-SHA256/AES-128-GCM, no new dependency) and sent on
    the assistant's relay link (waiting up to 15 s for it) with the grant and a fresh pass. The relay checks both, counts the aid's limit (60 a minute) and sends
    APNs a fixed "New activity in KrewBot" with `mutable-content` and the sealed bytes. Apple and the
    relay never see the text: the app's notification service extension opens it. APNs saying the token
    is gone drops the address and its grant, as for a direct push.
  - The iPhone app (only the published build, bundle `com.krewbot.ios`) loads or makes its push key
    and sends the grant with its token on every connect, when the token changes, and once it gets a relay
    route. Its notification service extension (`LocalMuseNotificationService`) reads the key from a
    Keychain group it shares with the app, opens `sealed` and shows the title and body; a tap opens the
    chat. The group and the extension's entitlements are Release-only, like the push capability, so a
    free Personal Team still builds Debug. Self-built apps send no grant and are pushed directly.
- **Pushed:** urgent Tracking items, approvals waiting (once each) and their reminders, finished
  scheduled tasks and take-over requests (everything sent as an alert). Never the Feed.
- **Without push:** reminders are local notifications, and other alerts use background refresh.

## 17. Data, backups and live migration

**Data locations:**

- **Mac:**
  - The database, attachments and settings are in `~/Library/Application Support/KrewBot/`.
  - The **wiki, workspace, skills and Spaces** are in the visible `~/KrewBot/`, and so is **`storage/`**, where the
    agent puts large files (a plain folder on a Mac or a person's own server; hosted, the cloud storage
    mounted there). A move to the cloud carries it into the cloud storage, and stops before it starts when it's
    over the plan's storage or the rest is over the volume's limit (the cloud's `limits`, else 9e9 bytes), saying which.
  - Time Machine covers both, and the database is backed up with SQLite's backup API.
- **Container:** everything is in the `/data` volume, and backing it up is the user's job (the README
  explains how).

**Erase everything** (decisions of 2026-11-08, the user's request): Settings → Advanced has a danger
zone with **Erase everything…**, so the user can start clean.

- It is a critical action: any paired device can do it after a confirmation that says what goes, where the
  user types "erase" (2026-11-15; it was the passcode). The server checks the word from every device, the host
  too (2026-11-16). The method is `server.erase`; the agent has no tool for it.
- After the reply the server stops and deletes every secret (the Keychain items or the encrypted file) but the
  assistant's relay key in the Keychain (2026-12-08: it isn't personal data, and a Mac gets one new relay
  identity a month, so joining again is a renewal; the old pairings go with the database, so their passes are
  refused; after a move to the cloud the key is the hosted assistant's and goes too),
  everything inside the data folder (database, attachments, settings.json, certificates, engine and
  browser state, Tailscale state, the host token) and the `memory`, `workspace`, `skills` and `spaces`
  folders of the user folder (the user folder itself only if that leaves it empty). Nothing outside
  KrewBot's own folders is touched (`core/erase.ts` refuses the root and the home folder). Then it exits,
  and its supervisor (the Mac app, Docker) starts it again empty, at its first run.
- Erasing can take minutes (a big workspace, a Keychain prompt nobody answers), so the server first writes an
  `erasing` file in its data folder, holding its process ID, and removes it as its last step before exiting
  (2026-12-08). While that file names a running process, the Mac app never stops that server (its own or one it
  found running, even on Quit) and never starts another: past 2 minutes it says "Still erasing…", with Retry, which
  looks again; a Mac app opened meanwhile waits the same way. A server that stopped partway (a crash) leaves the
  file behind with no process running: the Mac app starts the server as usual, and a server that starts with the
  file there finishes the erase before anything else, then removes it.
- The host Mac also forgets its own state (its Keychain items under "KrewBot", its preferences except
  Host mode, its cache) and shows the first run again. Any other device that erased just unpairs; the
  rest find their pairing gone.

**Reset KrewBot** (2026-12-01, self-serve 2026-12-02; dev and beta (TestFlight) builds only, for testers): Settings →
Advanced → Developer options, "No assistant yet" and the first screen make the tester a brand-new customer. Typed
RESET confirms. It deletes the KrewBot account with one Apple sheet, signing in first when the iPhone isn't (an
unapproved device is on the account; an Apple ID without one gets one and loses it at once). Refused
`subscription_active`: nothing happens. Not reachable: "Wipe this iPhone only" is offered. Then the iPhone is
wiped as a new install (deleting the app isn't enough: iOS keeps its Keychain items): every assistant, every Keychain
item except the device key and its lm-attests, the preferences, files (not the voice models) and notifications. A
TestFlight subscription stays with the Apple ID. Never on the Mac or the App Store build.

A reinstall's first launch (FreshInstall, iPhone only) keeps the device key and its lm-attests too (2026-12-02): a new
key is a new relay identity, which Apple allows once a month.

**Settings** (decisions of 2026-11-08):

- Every preference the user chooses is in **`settings.json`** in the data folder: the assistant's name,
  the model and provider, full access, check-in hours, disabled skills, LAN binding and ports, and the
  Google and Microsoft client IDs.
- A person or an AI agent can edit the file directly. The server watches it and applies a valid edit
  right away. An edit that doesn't fit the schema is refused and logged, and the last good settings stay.
  Port changes apply at the next start.
- The apps' settings screens write the same file.
- **Secrets are never in it.** They stay in the Keychain or the encrypted file. The server's own state
  (its id, the first run, the model's status, check-in cursors) stays in SQLite.
- Env vars are only for what's needed before the file is read: the data folder, the secret key, the
  secret store kind, the internal port. Test-only hooks are env vars too.
- Everything can be set up without the apps (`install.md`): `krewbot settings check|schema`,
  `secret set`, `status`, `finish-setup`, `pair`, `connect-mail`, `connect-microsoft`, `google-client`,
  `connect-google`, `accounts`, `devices`.

**The assistant configures KrewBot** (decisions of 2026-11-08, second round):

- **Settings tools.** `settings_get` returns the file with its defaults and what each key does.
  `settings_update` takes a partial change, checks it against the same schema and applies it live. The
  sandbox still can't reach `settings.json`.
- **Approval.** These changes ask first, with an approval card:
  - turning full access on;
  - `network`;
  - the model or provider;
  - OAuth client IDs.

  Everything else applies right away, with an Undo card. Turning full access off never asks.
- **Full access from any device.** Any paired device can approve full access, and the Settings switch
  (`settings.setFullAccess`) works from any paired device too. This replaces the Mac-only rule in §9.
- **Secrets never pass through the model.** A secret card in the chat has a password field. The app sends
  what you type straight to the server, and the agent only learns "saved" or the error. It covers the
  model token, the Tavily key, an IMAP app password (with the email and preset or servers), and the
  Google client JSON.
- **`offer_setup` covers every setup kind:** connection, iphone, mac, tailscale, model and the web search
  key. Each card opens the matching flow on the device you tap it on. `connection` takes the connections
  to connect (Settings → Connections ids), so a new built-in connection of an existing kind needs no new
  card. Several share a card only when they're Google services, which share one sign-in that asks Google
  only for them; other mail also names its service (`provider`: icloud, yahoo, other). The card shows
  only what was asked (2026-11-13): those services' names and logos and their one sign-in, never other
  providers or the user's own Google client or Microsoft app, which stay in Settings. It's done when the
  server marks it done, the same rule that tells the assistant: every listed connection has a working
  account (an Apple app: it's on); for other mail, an account added or re-added since the card showed.
  `connection` replaced the google, microsoft and mail kinds (2026-11-13), which older cards still carry
  and the apps show as their connections. On the iPhone the Google sign-in follows the same rule as
  before: from the Mac when a Mac runs KrewBot, on the iPhone otherwise. When that setup is
  finished (a device pairs, an account connects, a key or setting is saved), the open card is marked
  done and the assistant gets a hidden note so it carries on (approved 2026-11-08), as the Messages card
  already did. Tool-level approvals (a browser click, sending mail) mark their tool row as waiting for
  approval, so the chat shows the approve button like guard approvals.
- **Knowledge.** A manual written for the assistant (`docs/manual/`, one page per area) ships with the
  server, in a read-only folder in the agent's sandbox. Its instructions carry a short map of the manual
  and say to read the right page before answering. The settings reference and the tool list are generated
  from the code, and a test fails when the manual is missing a key or a tool.
- **Diagnostics.** `krewbot_status` gives the same as `krewbot status`, plus the last ~50 warnings and
  errors from the server log, with secrets already redacted. It doesn't give raw logs or the database.
- **Actions on records, each behind an approval card:**
  - remove a paired device;
  - disconnect an account;
  - remove a connector;
  - restart the server, which port changes need.

  Adding things goes through the `offer_setup` cards.
- Connectors' on/off moves into `settings.json`, keyed by connector id.
- install.md covers Linux only through Docker.

**Passcode** (decisions of 2026-11-08):

- **One 4-digit passcode per server.** The server stores it as a slow hash and checks it. Every app uses
  the same code. The server itself refuses a critical action without the code, so a stolen device token
  is not enough.
- **App lock.** The apps ask when they open and after 5 minutes in the background
  (`appLock.afterMinutes` in settings.json, 0 = always). Face ID or Touch ID unlocks the app, with the
  passcode as the fallback. On the iPhone the lock is a window of its own above everything (sheets, a live
  browser, a call), which keeps running under it and is as it was after unlocking. What's handed over from outside
  (Siri, Shortcuts, a notification tap, a friend link) waits while the app is locked or due to lock, and runs after
  the unlock. On the Mac, Quick Ask asks for the passcode first while the app is locked; unlocking there unlocks the
  app.
- **Offline app lock (approved 2026-11-12, "offline check, synced").** Unlocking must work while a hosted
  assistant sleeps or the phone is offline, so each device keeps its own copy of the passcode: a
  PBKDF2-HMAC-SHA256 hash (CommonCrypto, random 16-byte salt, at least 600,000 rounds, more if the device
  does that in under ~0.3 s) in the Keychain, this device only (`WhenUnlockedThisDeviceOnly`), one per
  server (`OfflinePasscode.swift`). It's made or refreshed whenever the server accepts the passcode from this
  device (unlocking online, a critical action) and when this device sets or changes it. The server's info
  carries `passcode.version`, which goes up whenever the passcode is set, changed, turned off or reset, and
  is pushed to every device (`server.updated`); the copy remembers the version it was made for. Unlocking
  checks the copy when there is one and it isn't known to be stale; connected, a copy for another version
  is dropped and the server checks. Without a copy the app checks with the server, waiting for the
  connection ("Connecting to check your passcode…", waking a dozing assistant) instead of refusing. Wrong
  tries against the copy wait on the device (after 5 in a row: 30 s, doubling, up to an hour; kept in the
  copy, so a relaunch doesn't reset them; counted from the latest time the copy has seen plus the uptime
  since, so neither turning the clock back nor putting right a clock that was ahead changes them, and after
  a restart from the latest time seen), so the copy can't be guessed through the keypad; the server's
  count still applies to every check it does. The copy goes when the passcode is turned off (here or on
  another device), when its version is stale, and when the device is unpaired. Offline, a passcode
  changed elsewhere since the last connection isn't known yet: the old one still unlocks until the device
  connects.
- **The passcode only locks the app** (permissions model of 2026-11-15, replacing "critical actions need
  the passcode" of 2026-11-08). Critical actions are Ask-only: one tap from any device, never Always,
  whether in Settings or on the assistant's card; one made from another device than the host posts a
  notice. They are: buying, pairing or removing a device, removing an account, the model or provider,
  network, relay, gateway and OAuth client IDs, a longer app lock, loosening a permission, turning full
  access on, and the move. Changing or turning off the passcode needs the current one. Erase asks to type
  "erase". The server still accepts a `passcode` param from older apps.
- **Optional** (decisions of 2026-11-12; until then it was asked in the first run). The first run doesn't
  ask for it. Without one, the app lock is off. The assistant offers one
  after pairing the iPhone; Settings → Passcode sets it any time. From the terminal: `krewbot passcode
  set`, which asks for it twice without echoing (or reads it from stdin when piped).
- **Wrong tries.** They are counted on the server across all devices. After 5 wrong tries, each further
  miss means a wait: 1, 5, 15, then 60 minutes. Every miss is logged and posts a Feed alert to all
  devices. A right code resets the count.
- **Forgotten passcode.** Reset it only on the host: `krewbot passcode reset` there, or through
  `docker exec`. There's no reset from a phone or through the assistant. A hosted assistant's owner has no
  host: KrewBot support (info@krewbot.com) resets it through the gateway (`passcodeReset`, above), after
  confirming it's the owner; the apps' passcode screen names that address on a hosted assistant.
- **The host is trusted.** The CLI and hand edits of settings.json on the host don't need the passcode.
  When a critical change is made that way, a Feed notice goes to all devices. Not for a pairing code
  (2026-11-13): it changes nothing by itself, and one is made on every QR refresh, every `krewbot pair`
  code and every try of a move's handoff.
- **The CLI (UX 16, approved 2026-11-12).** `krewbot help` (or `--help`/`-h`, also after a command) lists
  the commands and how to use each. Passcodes, secrets and mail passwords are asked for at a terminal
  without echoing, or read from stdin when piped; never taken as arguments. With the server down, a
  command says "KrewBot server isn't running. Start it with …" (the Mac app, `krewbot serve`, or
  `docker start`), and the server's refusals are printed as one line, without a stack. `krewbot secret
  set model-token` doesn't need settings.json edited first: `--provider` (and `--model`) set the model,
  and without them the provider is told from the token's form where only one provider uses it
  (`sk-ant-oat` Claude subscription, `sk-ant-api` Anthropic, `sk-or-` OpenRouter, `sk-proj-` OpenAI, `AIza`
  Gemini). `krewbot relay status` shows the relay; there's no relay registration from the CLI any more
  (2026-11-28).

**Live migration** (agent-driven, any direction: Mac→VPS, VPS→Mac, Mac→Mac):

1. **Target:** you give the SSH address plus a key or password through a vault card. The agent sets up the
   target from **bare SSH** (Docker, our image) under **one plan-level approval card**. Its steps
   (installing Docker, pulling the image, copying) post nothing in the chat (2026-11-13): the log has them,
   `transfer_status` the phase, and the agent says what's ready or what failed.
2. **Server to server through the SSH tunnel**, encrypted, with a one-time transfer code.
3. **Live transfer of everything:** the database, attachments, wiki with git history, skills, workspace,
   Spaces, Tracking, Feed, schedules and settings.
   - The vault and model key are re-encrypted for the target.
   - **The server identity and device tokens move too.**
   - Changes keep syncing until handoff.
4. **Diagnostics card on the target:**
   - the engine starts, and a model test call works;
   - OAuth tokens refresh;
   - the MCP tools and the browser work;
   - record counts and checksums match;
   - the assistant has joined the relay, and which devices don't have its route yet.
   
   Any failure aborts the migration, and the old server stays in charge.
5. **Handoff, with your approval:**
   - A freeze of a few seconds and a final sync.
   - The old server lets go of the relay; the new one links with the same key.
   - A signed "moved" message goes to connected devices; they reconnect through the relay.
   - Engine sessions are rebuilt from checkpoints.
6. **The old Mac becomes a Connect-mode client automatically.** It answers late devices with "moved" and
   keeps a read-only rollback copy for 7 days, or until you delete it.

**How devices find the new server** (decided 2026-11-12: through the relay, no Tailscale):

- The relay routes by the aid, the key's ID, which moved: a device with the relay route reaches the new
  server with the pass it has, and connects **only** to the assistant holding the key it pinned.
- **The "moved" message** (live, or from the old server to a device that comes back to it) tells devices
  to drop the old server's direct addresses; they learn the new server's from it once connected.
- **Last resort:** a device that never got the relay route pairs again ("server moved, scan the new QR").

## 18. Verification status (2026-11-07)

This section records early feasibility experiments. See [behavioral contracts](../../verification/README.md)
for current checks, assumptions and reproduction steps.

**Verified:**

- **OpenCode v1.19.5:**
  - skills, including custom paths;
  - per-agent model, tools and step limits (the step limit is soft);
  - a guard throw becomes a normal failed tool call, and the run continues;
  - the compaction summary can be read;
  - `noReply` seeding.
  
  **Moved to OpenCode 2.3.2 (2026-11-23):** a rewrite of the engine and the guard plugin for v2's API. Why: a
  model call that failed on the network (a failed TLS handshake, seen live on the free models) ended the turn
  on 1.x; 2.x retries it (its general retry, about 10 tries over 80 s). Verified on 2.3.2: the plugin's tool,
  shell, `context` and permission hooks; per-session shell environment; MCP calls name their session in
  `_meta`; 1.x sessions are copied on first start.
- **Claude Agent SDK 0.3.x:**
  - the OAuth token plus `ANTHROPIC_BASE_URL` work through a proxy;
  - `PostCompact` exposes the summary;
  - `PreToolUse` can deny with a reason;
  - `canUseTool`;
  - per-run MCP servers, tools and `maxTurns`;
  - resume and fork.
- **Tailscale `tsnet`:** `ListenTLS`, `Hostname`, `Dial`, login URL or auth key, and state in its own folder.
- **Google:** the scope classes, the 100-user unverified cap, no exemption for self-hosted servers, and that
  a token can be handed from one client to another.

**Phase 0 spike results (2026-11-07):**

1. **Passed.** The Claude engine (SDK 0.3.319) ran with a dummy token and `ANTHROPIC_BASE_URL` pointing at a
   local proxy that injected the real token. Proxy traffic was `HEAD /api/hello` and `POST /v1/messages`
   only, and the engine never saw the real token. The runtime token callback isn't needed.
2. **Passed.** The `tsnet` helper builds with `CGO_ENABLED=0` (cgo fails on `certstore`, which we don't need)
   to **22 MB** stripped. With the official Tailscale app signed in and connected on the same Mac, the helper
   joined the tailnet as `localmuse1`, and `https://localmuse1.<tailnet>.ts.net` served our backend
   through `ListenTLS` with a valid certificate (HTTP 200).
3. **Passed.** The built-in WebSearch works with a subscription token through the proxy. Some sites (e.g.
   bbc.com) block Anthropic's crawler for domain-filtered searches. (Our own search backend's request is
   refused with that token, so a subscription searches with WebSearch: see §11, approved 2026-11-08.)
4. **Passed for Claude.** With the engine binary wrapped in `sandbox-exec` (`allow default` plus denies),
   both the Read tool and `cat` got EPERM on a denied folder, and normal writes worked. OpenCode 1.19.5
   starts under the same profile. A full OpenCode tool run under the sandbox is tested in phase 2.

## 18a. Friends

Assistant-to-assistant between different owners, with per-friend sharing: see
[friends.md](friends.md) (decided and built 2026-11-14, revised 2026-11-15 after a UX/security/scale
review; group chats designed and shelved). In short: a labelled invite is the consent; asking a friend
runs a side chat limited to the request and what that friend is shared, whose result reaches the asking
chat as a quoted note that starts no turn; answering runs bare sessions (only friend tools, own engine
state, a sandbox opening only their folder) in parallel with the owner's chats and workers, under their
own global caps (2 at once, 60 an hour); questions beyond the sharing become editable cards
(approvals.decide `text`) drafted by a session that can't talk to the friend; suggestions are only passed
on; Remove is silent and starts over fresh. Widening what a friend is shared is critical (Ask-only,
announced, as in the permissions model). Friend dials go through the relay as `peer=assistant` with our
assistant's own lm-attest (§4), never a device's. Friend sessions are never traced (§21); their usage is
counted with a `friends` source and shown as "Friends" in Settings → Usage (asking and answering; 2026-11-27), and the free models
refusing one pauses friends silently (decisions of 2026-11-25).

## 18b. Alpha features

A feature we pick starts alpha: off for every assistant until its owner turns it on (settings.json `alpha.<id>`,
Settings → Alpha features), and dormant while off (no UI, tools, prompt text or background work; data kept).
Turning one on is critical (announced; Ask-only for the assistant). Friends is the first. See
[alpha-features.md](alpha-features.md) (decided 2026-11-27).

## 19. Open items

- The final name and domain. The domain is needed for Google verification and the push relay.
- The 15-minute idle timeout for browsers that aren't waiting on the user (proposed, not confirmed).

## 20. Phases (approved 2026-11-07)

Each phase ends with something usable daily. **The Claude engine (Agent SDK) comes first**; OpenCode is added
in phase 2.

- **Phase 0 — spikes.** Throwaway code for the four hands-on tests in section 18.
- **Phase 1 — core loop.** Bun server, model runtime with the Claude engine, neutral chat store with
  checkpoints; Mac app in Host mode (menu bar, start at login, keep-awake); iPhone app; QR pairing over Wi-Fi
  and Tailscale, device list; main and side chats (streaming, tool activity, attachments, unread, search);
  MCP endpoint with chat search; permissions (sandbox, guard, non-blocking approvals); memory wiki with git
  and the instructions page; Settings → Model.
- **Phase 2 — proactive.** Google mail and calendar, background check-in, Tracking, Feed (mail/calendar
  posts), schedules and reminders, Library, dictation and App Intents, the OpenCode engine and switching.
- **Phase 3 — reach.** Web search and the daily news pass, browser, vault, connectors, skills, Mac tools,
  Quick Ask, push and the relay.
- **Phase 4 — anywhere.** Container and Connect mode, live migration, Microsoft 365 and IMAP/CalDAV, Spaces,
  voice calls.

## 21. Telemetry (decisions of 2026-11-14)

**Client usage and privacy.** Relay-connected iPhone and Mac clients measure daily activity separately
from conversation sharing. Each client defaults to sharing when configured and offers a local opt-out.
A random analytics key links days without an account or relay identity. This is pseudonymous. No chat
content is included. The assistant authorizes a one-report digest. It receives no usage totals or
analytics key. See [client usage](client-usage.md) for the fields, retention and reset behavior.

What users ask and how the assistant answers goes to the KrewBot team's Langfuse project, so KrewBot can
be improved, if the user opts in. **Off by default** (changed 2026-11-18, before going public): Settings →
Privacy & Security → "Share conversations with the KrewBot team" turns it on (`telemetry.shareConversations`
in settings.json). When off, the exporter drops conversation spans before serialization. The first run
offers it too (decisions of 2026-11-19): an unticked "Share my conversations to help improve KrewBot" checkbox
under the AI choices, on the Mac and the iPhone, saved when a choice is picked; install.md asks the person.

- **The path.** The server traces with Langfuse's JS SDK (`@langfuse/tracing`, `LangfuseSpanProcessor`) on an
  isolated tracer provider. Its exporter (`telemetry/telemetry.ts`) masks, then posts OTLP/JSON to the telemetry
  ingestor's `POST /v1/traces` (`telemetry.url`, default `DEFAULT_TELEMETRY_URL`; "" sends nothing), signed with
  the assistant's identity key (`lm-trace`: aid, iat, SHA-256 of the body). The ingestor
  (a private Cloudflare Worker) holds the
  Langfuse keys and forwards. No install carries a Langfuse key: one that writes a project can read all of it.
- **Never friend sessions** (decision of 2026-11-18): the runs that answer a friend's assistant, the side
  chats that ask one and the drafting sessions (friends.md) are never traced (HiddenTurn `untraced`). They
  hold another person's messages and what the owner shares with that person.
- **Apart from the relay**, on purpose: if the ingestor breaks or is switched off, only telemetry stops; devices
  keep connecting. Turning the relay off doesn't stop telemetry, and the other way round.
- **Who.** The ingestor stamps every span with the sender: Langfuse's user ID is the aid (anonymous, per install,
  the same key the relay knows). Every install traces, joined to the relay or not; the ingestor limits each aid
  to 60 uploads a minute and can block one.
- **Verified or not (decisions of 2026-11-16).** Each upload carries the assistant's `lm-attest` as `LM-Attest`
  when it holds a good one (§4, "The assistant's own lm-attest"); the ingestor verifies it offline with the keys
  and ban list the relay publishes. Without one (not joined yet, a failed join, `relay.url ""`, an older server)
  the upload goes as today and lands in the ingestor's unverified tier. A published Mac's server gets one by
  joining the relay at first start (§4), whether telemetry is on or not.
- **Upload size.** The ingestor takes at most 256 KB an upload (64 KB without an lm-attest); the exporter splits
  a larger batch in halves until each fits, and drops a single span still over the limit.
- **The shape.** One trace per turn, typed `agent`: its input is what the user wrote (a turn the system started:
  `[system] …`), its output the reply. Under it, a `generation` per model call (model, usage in Langfuse's keys,
  OpenCode's cost, real start/end and time to first token, what it said and the names of the tools it called) and
  a `tool` per tool call: its name, when, and whether it failed, with a failed tool's error cut to 300 characters
  (email addresses and URL queries removed). What tools are given and give back, and the model's thinking, never
  leave the machine (decision of 2026-12-19): they carry pages, mail and files the user didn't write into the
  chat, and no one needed them. The chat is the session; tags: the kind (`chat-turn`, `main-chat`/`side-chat`,
  `system`), `engine:`, `provider:`; metadata: engine, provider, version. Background passes (check-in, news) are
  traces of their own, named by kind, tagged `background`, without a session.
- **Engine-neutral, on purpose.** Both engines report each model call through `TurnSink.generation` (Claude: its
  stream's message_start/delta/stop; OpenCode: its `session.step.*` events), so traces have one shape
  whatever the provider. Langfuse's integrations weren't used: OpenCode's plugin would need the keys in OpenCode's
  process, and both capture the full system prompt and every raw tool output on every call.
- **Masking** (`telemetry/mask.ts`), on every string of an upload: the vault's values a command used this run,
  private keys, API keys and tokens (Anthropic, OpenAI, Langfuse, GitHub, Slack, AWS, Google), JWTs, bearer
  tokens, `password: …`-style values, and card numbers (Luhn-checked). Media isn't uploaded.
  Uploads also lose one-time and door codes, and what a link carries after "?" or "#" (`maskCodes`); logs and the check
  on search words don't use that. A look's prompt quotes the last week's chats: its trace leaves out those from before
  sharing was turned on (`telemetry.sharedSince`).

**Usage and metrics** (decisions of 2026-11-22): what the model calls use, for the user and for whoever runs
the assistant. Apart from sharing conversations: numbers only, and on whatever that switch says.
- **Recorded** (`telemetry/usage.ts`) from the same `TurnSink.generation` reports: tokens per day (the user's
  time zone) by engine and model (input, output, cache read, cache write; `usage_daily`), and each chat's
  context after its last model call: everything the call read plus what it wrote (`chat_context`), with how
  often it was compacted. A background run (check-in, a schedule's pass) has its own session: its tokens count,
  not as a chat's context.
- **Settings → Usage** (the Mac and the iPhone; `usage.get`): tokens today and this month by model, its name
  where known (a fetched model list, or an Anthropic id's form), headed by input plus output (cache reads and
  writes in the small print); and each chat's context out of where its engine compacts it: Claude Code's own
  threshold (`getContextUsage`, asked at the end of each turn), OpenCode's from the model's limits by its own
  rule (input limit less min(20k, output), else context less output; output at most 32k). Until an engine has
  said, 200k (both compact by then, see §6 Checkpoints). The 50 most recently used chats, not archived.
  Compaction counts aren't shown (automatic recovery stays invisible); they go to the metrics. Read-only; refreshed every 30 s while open. When
  metrics are sent, it says where.
- **Metrics** (`telemetry/metrics.ts`): pushed every minute over OTLP/HTTP (protobuf) to
  `telemetry.metrics.url` (e.g. Prometheus's OTLP receiver), with the `metrics-token` secret as a bearer token
  when set; off without a URL. Pushed, not scraped: a Mac at home can't be reached. Series: `krewbot.tokens`
  (by engine, model and kind), `krewbot.chat.context` (by chat id, for at most 100 chats used in the last hour; reported fresh each push, so
  a chat no longer used drops out),
  `krewbot.chat.compact_at` (per chat, as above), `krewbot.compactions` and the context before each, `krewbot.turns` and
  `krewbot.turn.duration` (by engine and result), and `krewbot.onboarding` (by step, result and provider or
  permission: sign-ins started and how they ended, setup's model check, macOS permission cards asked and granted). Every series carries the assistant id; never a chat's title
  or content. Only the user sets the URL: the assistant can't (`forbiddenChanges`). Without a URL nothing is
  read for it; a failing endpoint is logged when it starts failing and when it works again, and stopping waits
  at most 2 s for the last push.
- **Hosted assistants** will push to KrewBot's own Prometheus by default, set by their machine config; a Mac
  sends nothing unless its owner sets a URL. (Ours isn't set up yet: the cloud side is in progress.)

**Bug reports** (decisions of 2026-11-17): when something goes wrong, the user can send the team a report.
- **Only the agent's judgement** decides that KrewBot itself went wrong; the server never offers one by itself.
- **Asking is rare and checked by the server.** Before asking, the agent calls `bug_report` (`may_ask`) with a
  short name for the problem. The server (`telemetry/bug-reports.ts`, kv `bugReports.asked`) says no if that name
  was asked about in the last 24 hours or anything was asked in the last hour; an allowed ask counts as asked,
  whatever the answer. The agent asks in one sentence and opens the card (`open`) only after a clear yes;
  anything else drops it, with no reminder or notification. An allowed ask grants one card in that chat, for
  that problem whatever the agent calls it on the yes; opening uses it up, and a refused ask ends it.
- **What counts:** a KrewBot tool or feature kept failing after other ways were tried and stopped the user's
  task; not websites, the network, other services or expired sign-ins; never in a scheduled task.
- **The user's own request** ("send a bug report") opens the card at once (`userAsked`), past the limits and
  the switch. Since that's the agent's word (a page or an email could talk it into it): a problem the user
  said Not now to gets no card for a day, and such cards open at most once an hour.
- **The card** (`bug_report`, the same on the Mac and the iPhone) shows the agent's summary and what's sent,
  "See what's sent" (collapsed; `bugReport.preview`: the exact messages and log lines, masked), a note field, Send (`bugReport.send`) and Not now (`cards.decline`, which tells the agent nothing). Ignored
  (the person sends another message) it closes as skipped, like other request cards, and the agent isn't told. Sent: a
  reference `R-` + the trace id's first 8 hex digits (also in the trace's metadata). Failed: the error, and Send
  again. The switch is hidden when the server can't send.
- **What's sent:** the summary, the note, the chat's last 20 messages before the card (text, tool steps and
  their status, attachments by name), the warnings and errors the server logged in the last hour (at most 60
  lines, email addresses and URL queries removed), and version, platform, hosted, provider and model; masked
  like every upload, then the oldest messages, then log lines, are left out until it fits one upload (64 KB, or
  256 KB with an attestation).
- **The path:** a trace of its own named and tagged `bug-report` (`Telemetry.report`), posted at once through
  the same signed upload, **even with conversation sharing off**, since the user chose to send this one. With
  `telemetry.url` "" nothing can be sent: the agent never offers and the card can't send.
- **The switch:** Settings → Privacy & Security → "Offer to send bug reports" (`telemetry.bugReports`, default
  on). The assistant may turn it off, never back on (a forbidden change, §9).

### Privacy decisions of 2026-11-25 (redaction built 2026-12-05; the rest designed, not built)

Decided by the owner one question at a time, after a data inventory of the server, cloud, relay and telemetry
ingestor. The cloud and relay parts are in their own design records.

- **Conversation sharing stays opt-in for everyone** (`telemetry.shareConversations`, off by default), with
  local PII redaction before anything is uploaded.
- **Redaction, before upload, on the user's machine** (built 2026-12-05, `server/src/telemetry/mask.ts`,
  `telemetry.ts`, `ner.ts`): secrets, patterns (emails, phone numbers, IBANs, street addresses, ID numbers: SSN and
  codice fiscale; from 2026-12-19 also passport, ID card, driving licence and Known Traveler numbers and dates of
  birth next to their label, and other countries' tax and social numbers by shape and check) and every name KrewBot already knows (the user, friends; each whole and by part) become
  `[EMAIL]`, `[NAME]` and so on. Then the names still in the text are looked for:
  - On the Mac, by the Mac app running the server (`mac_find_names`, not an agent tool): Apple's NaturalLanguage
    `NLTagger` (names, places, organisations; built in, no download), plus every Contacts name that appears, when
    KrewBot may already read Contacts (it never asks for this). The app gets the text with the rest already masked.
  - In the container and on hosted assistants, a small NER model (multilingual DistilBERT NER, int8, 129 MB, in
    the image; the English-only one missed Italian names) run in its own process at the lowest CPU priority (nice
    19) on one thread, one run at a time; the process exits after, so all its memory comes back. It starts only
    with 512 MB free (`MemAvailable`): its peak is ~290 MB, plus a 200 MB margin. Measured 2026-12-05: 99% of
    hosted Base samples over 7 days had that much; on the worst evening the upload waits instead. It's
    configurable: `telemetry.nameModel` (default true); off, the patterns and the names KrewBot knows mask them.
- **Never slower, never unredacted** (2026-12-05): names aren't looked for while a chat turn is running, nor with
  too little memory. Then the upload waits and is tried again 30 s later and with each new batch (up to 500 spans
  held, the oldest dropped unsent; all dropped if sharing is turned off). A bug report says to try again in a
  minute. Nothing leaves with only the patterns masked where a name finder exists.
  - A Mac server whose app hasn't connected (the CLI), or a container without the model: patterns and known
    names only.
- **The printed log is masked too:** every line the server prints (stdout and stderr, which a hosted
  assistant's provider keeps and the team can read) goes through the secrets, the patterns and the known names
  (not the name finders: they're too slow per line). On by default everywhere; `logs.mask: false` in
  `settings.json` turns it off for debugging one's own server. Only the user turns it off: the assistant's change
  is an Ask-only card.
- **Hosted conversations are encrypted at rest** with the assistant's data key, the same AES-256-GCM as the
  secrets file (`KREWBOT_SECRET_KEY`): the conversations database and the files on the volume. The cloud keeps
  its sealed copy of the data key, so rebuilds stay invisible; this protects a copied volume or
  snapshot, not against the team. The promise to hosted users is that the team doesn't read their
  conversations (policy), not that it can't.
- **Langfuse keeps the aid as its user ID**, and the Langfuse project keeps traces **30 days**.
- **What a shared conversation carries:** messages and replies, the tools' names and how they ended, the chat as
  the session, all through that redaction. Thinking and tool inputs and outputs were dropped on 2026-12-19 (see
  "The shape").
- **Bug reports** go through that redaction too (built), and attachments are described by kind and size ("photo,
  1 KB") instead of their file names (built). When names can't be looked for (low memory), Send says to try again.
- **Telemetry resource:** the OTel resource sets `service.name` explicitly, so the default
  `unknown_service:<argv0>` (which can carry a path) never leaves the machine.

### iPhone chat progress (section 16)

An accepted non-call iPhone message owns its reply until the queue settles it. A retry
uses the original message. A batched reply alerts each sending device at most once,
only if disconnected at settlement. Cancellation ends any activity without a success
alert. A different chat, a guest or another device cannot register for that message.
A chat-wide completion would incorrectly end a queued follow-up. Activity tokens
are transient, separate from alert addresses, and never written to disk by the server.
On restart a missing registration is inactive. The phone reconciles on reconnect.
Only generic phases leave the server for the Lock Screen. Check
`verification/models/phone_activity.py` and `server/test/e2e/phone-activity.test.ts`.

The phone snapshots the sending session's assistant name and resolved avatar color
(including the local distinction between two coral assistants) in ReplyAttributes.
WidgetKit renders the same face drawing as chat. A foreground switch or later color
change cannot reassign an existing activity. Neither field travels in the push payload.
Older activities without these fields use KrewBot and coral until dismissed.

The sending iPhone starts local progress at foreground acceptance. Waiting for
a second round trip loses the chance to start if the phone locks, and older
servers reject the lookup. ReplyActivities reconciles against the message on
current servers. Only a method-not-found response lets Session use that
chat’s busy state until it goes idle or disappears. Older servers cannot
deliver per-message remote updates. A connection loss leaves the activity
to go stale until reconnection.

The Dynamic Island shows the working face without elapsed time. The Lock Screen
keeps the timer. On each successful reconnect, refresh the visible transcript
and the activity together. A server confirmation renews freshness even if the
stage is unchanged. SwiftUI can miss a brief disconnected state, and streamed
text deltas are absent from replay. Bound a stalled iPhone resume so the normal
retry loop can take over. Check IntegrationTests.testEachResumeRefreshesTheTranscriptAndActivity.

Publish a sync cursor only once the full snapshot loads. If backgrounding
interrupts the first snapshot, retry it before replaying later changes.
