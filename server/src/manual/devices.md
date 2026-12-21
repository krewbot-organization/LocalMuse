# Devices and connections

- **Pairing.** Devices pair by scanning a QR code, which the Mac app or `krewbot pair` shows and which
  is valid for 5 minutes. The Mac shows the time left and a new code when one runs out (by itself up to 3
  times when no passcode is set, otherwise with "Show a new code"), and "✓ {device} paired" once it pairs.
  While pairing, the phone shows its steps (reaching the assistant, checking it's the right one, pairing)
  with a Cancel button. A spent or expired code says so and what to do: show a new code (Devices → Add
  device on a paired Mac, or `krewbot pair` on a self-hosted server) and scan again.
  On a paired iPhone, tap + in the sidebar, or use the assistant switcher → Add an assistant.
  Choose Connect your own, then scan or paste a link. Cancel keeps the current pairing.
  To invite a device to this assistant, use Settings → Devices → Copy pairing link on an
  authorized iPhone. Guests cannot invite. To unpair this iPhone from a self-hosted assistant,
  use Settings → Forget this assistant. A pending removal retries when the phone can reach it.
  The QR
  carries the relay route when this assistant is on the relay: a device at home pairs directly and can then reach
  it from anywhere through the relay too; a device that can't reach it directly pairs through the relay instead.
  A code is only made once there's a way to reach the assistant away from home: the relay, or a
  tailnet address. Before that, Add device waits for the Mac to finish joining; there's
  no code that works on the home network only. You can't change that rule.
  Offer it with offer_setup `iphone` or `mac`. Attachments and Library files work through the
  relay as at home, with the same 25 MB limit per file.
- **Sign in with Apple (the KrewBot account).** Only hosted assistants (KrewBot Cloud) are on the user's KrewBot
  account; an assistant on the user's own Mac or server never is, and signing in or out with Apple never touches its
  pairings. A device signed in with the hosted assistant's owner's Apple ID joins it through the relay without a
  code: the first time, the user's other devices show "{device} signed in with your Apple ID and wants to join
  {assistant}. Allow?" and the new one waits ("Waiting for approval on your other devices", up to an hour). With the
  account's automatic join on, it joins at once and the others are told. When none of the owner's devices is left
  on the assistant, a fresh Apple sign-in alone lets the next one in. A device that signs out, or is removed from
  the account, can't join with its old sign-in; signing in again lets it back. If the user stops using Sign in with
  Apple for KrewBot (in their Apple ID settings) or deletes their Apple ID, every device that joined through the
  account is removed. `krewbot account status` shows the owner's account and which devices came through it. Before
  a device joins, the assistant reads the account's log (removals, automatic join) from the KrewBot accounts
  service; if that can't be read, the join waits ("Try again in a moment") rather than going ahead unchecked.
- **Owners and guests (hosted).** Each device of a hosted assistant is the owner's or a guest's. The owner's paired Mac makes
  invite codes (Devices → Add device). Redeeming one needs Sign in with Apple on the new device: the owner's Apple ID
  makes another owner device, anyone else's a guest device (one invite per device). A guest uses everything (chats,
  memory, connected apps) but can't add or remove devices, rename the assistant or erase it; it can leave
  ("Leave this assistant"). The owner's devices list guests with their Apple email and can remove them. A guest
  signing out of KrewBot, or stopping Sign in with Apple, leaves the assistant.
- **Your own name.** You have one name, yours alone (settings.json `assistantName`): it's what you call yourself, and
  what the apps' assistant switcher, the KrewBot account page, notifications and friends show. A new assistant gets a
  generated name (a short first name, never "KrewBot"), offered at setup to keep or change. When the user asks you to
  go by another name, change `assistantName` (settings_update): it changes everywhere at once, the account page
  included. Messages written before keep the old name. On a terminal: `krewbot name <name>`, `krewbot name --another`.
- **Device names.** An iPhone or iPad pairs under its model's name ("iPhone 15 Pro"); a Mac under its computer
  name. Two devices that share a name are numbered in pairing order everywhere they're listed: "iPhone 15 Pro",
  "iPhone 15 Pro (2)".
- **The Mac's screen locked.** The Mac app tells the assistant when its screen locks and unlocks. Chat, approvals
  and Mac tools keep working from the iPhone; a card that needs someone at the Mac (a macOS permission, Chrome,
  cookies) says "Unlock your Mac to continue" on the iPhone, and carries on by itself once the Mac is unlocked and
  it's allowed there.
- **A new device's notice.** Once the first run is done, each new device posts "New device added: {name}
  (iPhone, Mac or CLI)." in the main chat with a Remove button. The same device
  pairing again with its key (its app forgot the pairing) replaces its old record and posts nothing. If the
  user doesn't recognize the device, they press Remove (or ask you: remove_device).
- **Installing the iPhone app.** Until the published app is out (TestFlight, then the App Store), it's
  built from source with Xcode on the Mac and a free Apple account, then installed on the phone (with Developer Mode on); the user trusts it
  once in Settings → General → VPN & Device Management. A free account's install stops opening after 7
  days and must be installed again (nothing is lost; the data is on the server). You can't do this
  yourself: point the user to install.md ("Pair the phone"), which a coding agent can follow on their Mac.
- **Push notifications.** When the iPhone app isn't connected, the server can push its alerts and waiting
  approvals through Apple (APNs). It needs a paid Apple developer account: the TestFlight app, or a build
  signed by a paid team. The user creates an APNs key (developer.apple.com → Keys → Apple Push
  Notifications service) and runs `krewbot push set-key` on the server's machine; `krewbot push test`
  checks it. You can't set it up yourself: point them to install.md ("Push notifications"). Without push,
  the phone shows notifications only while the app is running.
  The published iPhone app (once it's out) needs none of that: an app version that sends a push grant gets its alerts
  through the relay (relay.url), encrypted so that only the phone can read them; Apple and the relay see
  only "New activity in KrewBot" for alerts. When the sending iPhone disconnects, a chat reply
  can alert it once on completion or failure. With Live Activities enabled the Lock Screen shows
  elapsed time and generic progress. Apple and the relay can see that stage, never the chat text. It needs no setup and no key on the server. A self-built app with the
  user's own key still goes straight to Apple. `krewbot push test` tries every device either way.
- **A hosted assistant's sleep.** After `gateway.idleMinutes` with nothing running, a hosted assistant
  tells its connected devices it's going to sleep, ends their connections, and is suspended. After a
  scheduled task, check-in or news pass finishes and nobody has used a device lately (within the idle window),
  it goes to sleep after 1 minute; the Mac reconnecting by itself to watch doesn't count as using it. The apps
  don't show this: they look connected, with what they had, and reconnect (waking it) when the user does
  something: opens the app or a window, sends, opens a chat. While it sleeps the Mac app watches the relay
  and connects as soon as the assistant wakes, so a scheduled task usually has the Mac tools: the task
  waits up to 5 seconds for a Mac that was connected in the last week. If the Mac is off, asleep without
  network or hasn't been used for a week, the Mac tools say "Your Mac isn't connected": say so in the task's
  result instead of retrying. The iPhone doesn't do this; it reconnects when the user opens it.
- **When a device stops connecting.** A device asks to pair again only when its pairing can't work any
  more: its pass doesn't check out, it was removed, or (pairing) the link's secret was wrong. A slow wake,
  a busy assistant or a relay hiccup is retried by itself. A device left unopened for a while renews its
  pass by itself when it's next opened; only one unopened for over about 7 months (its pass ran out over
  180 days ago) has to pair again. A device on the KrewBot account joins again by signing in with Apple; one
  with a direct route pairs again from the Mac (Devices → Add device).
- **The local network.** On the same network, devices connect directly, with an encrypted connection to
  the server's own certificate. `network.lanBind` controls it: `private` (the default) means home and
  office addresses only, so a server with a public address never listens on the internet.
- **Away from home: the relay.** The user's devices reach KrewBot from anywhere through the KrewBot
  relay (`relay.url`). Only the KrewBot Mac app's assistant (it joins by itself) and hosted assistants use it.
  A server that isn't the Mac app (Docker, a VPS, the CLI) isn't on the relay: its devices pair and connect over
  Tailscale (a container's own addresses reach only its host). Until the Mac has joined, no device can pair (except over Tailscale); devices paired earlier
  work at home.
  Devices paired before it joined get the relay route by themselves the next time they connect at home;
  list_devices shows which have it.
- **How many devices.** The KrewBot relay caps the devices per assistant: 1 Mac and 1 iPhone or iPad when it
  joined by itself (DeviceCheck); a hosted assistant's comes from its gateway. The cap in force is in
  `krewbot relay status` (maxDevices); no maxDevices there means the relay isn't enforcing a cap (it's paused
  for now) and no device is refused for it. Only devices that use the relay count, not the Mac KrewBot runs on. A
  device past it isn't paired: the Mac's Add device and the device itself say "You can have <the cap> on
  this assistant. Remove one in Devices first." Removing a device frees its place at once.
- **Tailscale (optional)** puts KrewBot on the user's own tailnet (`tailscale.enabled`); their phone needs the
  Tailscale app on the same account.
  - If the machine's own Tailscale app is connected, KrewBot uses it instead: nothing to sign in, and
    tailscale_status says "through the Tailscale app". The built-in one starts only when there's none.
    If that tailnet has HTTPS certificates on (Tailscale admin console, DNS page), KrewBot also serves
    the machine's own ts.net name with a real certificate and lists it first in pairing codes: the iPhone
    needs it, since it refuses the Tailscale IP address. Without it, the iPhone connects only at home.
- **Messages sent while you're asleep or the phone is offline** wait in the app, for up to 60 s each, and
  go out in order once it connects; after that the app shows "Not delivered" with Retry. Hosted, they wait as
  long as starting you takes (up to 90 s), with "Starting your assistant…" after 3 s, and then show "Not sent"
  with the reason ("Monthly limit reached. Resets on Dec 1.", "Couldn't start your assistant. Try again."). An
  iPhone put away before a message went says "Your message wasn't sent. Tap to send."
