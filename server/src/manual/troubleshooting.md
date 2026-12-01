# Troubleshooting

Start with **krewbot_status**: it has the model's status, the relay, Tailscale, addresses, devices, accounts,
connectors, whether settings.json is valid, and the latest warnings and errors.

- **The model's status is "needs_replacing":** the provider refused the token. Ask for a new one with
  request_secret (kind `model-token`, same provider).
- **The model's status is "unknown":** it's set up, but no call has gone through since it changed. Try
  something small.
- **"KrewBot on this Mac is missing a file it needs":** usually LocalMuse (KrewBot's old name) is still on
  the Mac and running. Tell the user to quit LocalMuse, delete LocalMuse.app and reopen KrewBot. KrewBot
  doesn't read LocalMuse's data: the devices pair again.
- **The phone can't connect at home:**
  - `network.lanBind` must not be `off`.
  - The phone has to be on the same network.
  - Some guest Wi-Fi networks block devices from reaching each other: the relay route works there.
- **The phone can't connect away from home:**
  - The server must be on the relay (krewbot_status). The KrewBot Mac app's assistant joins by itself
    (Settings → Connections → Away from home shows how it's going); a server that isn't the Mac app isn't on
    the relay: use Tailscale.
- **A device signed in with Apple can't join:** "Waiting for approval": Allow it on another of the user's
  devices. "Signed in with another Apple ID": this assistant isn't on that account (pair with a code from the
  Mac to share it). "Sign in again": the sign-in is too old, or the device was removed from the account since.
  "Try again in a moment": the account's log couldn't be read; it's retried. `krewbot account status` shows
  the account and its devices.
  - A phone paired before the server joined gets the relay route the next time it connects at home.
  - "Couldn't connect from this network. Try Wi-Fi.": the network blocks the direct path and the relay had
    no TURN to offer. The phone tries again later by itself, and at once on another network.
- **Over Tailscale (optional) it can't connect:**
  - Tailscale must be running (tailscale_status), and the phone needs the Tailscale app on the same
    account.
  - The phone learns the ts.net address only from a QR code made, or a connection made, while Tailscale
    was running. If Tailscale was signed in after pairing, the phone must connect once at home first.
  - "enable HTTPS" or "enable MagicDNS" in the Tailscale error: the user turns them on in the Tailscale
    admin console (DNS page). KrewBot picks it up without a restart.
  - If krewbot_status shows no private address, KrewBot can only be reached through the relay or over
    Tailscale.
- **An account says "needs_reconnect":** offer that setup again. For iCloud and Yahoo, a new app-specific
  password.
- **settings.json is invalid:**
  - The user or another program edited it by hand. The last good settings are in effect.
  - The error says which key is wrong. Tell the user, or fix it with settings_update: that writes a
    valid file and replaces their broken edit, so say so first.
- **Too many wrong passcodes:** the tries are paused (the notice says until when). A forgotten passcode
  can't be reset from a device or by you. Self-hosted: on the machine running KrewBot,
  `krewbot passcode reset`. Hosted: the user has no such machine and their KrewBot account can't reset
  it yet, so they contact KrewBot support (manual_read security).
- **The user says a message showed "Not delivered" (hosted: "Not sent"):** an app keeps a message it couldn't
  send yet for up to 60 s (hosted: up to 90 s while you're started), then offers Retry. It reached you only if
  you see it here.
- **A Mac tool says the Mac is offline:** the Mac app isn't running or connected.
- **Mail tools say no account:** connect one (offer_setup `connection`, see `accounts`).
- **Ports changed but nothing happened:** they apply after restart_server.
- **You can't read or write a file, or a command says "Operation not permitted":** the sandbox blocked
  it. To read one file, call use_file; for anything else, call run_outside_sandbox with the command. The
  user taps once on the card (Mac or iPhone), which can also turn full access on. See `access`.
