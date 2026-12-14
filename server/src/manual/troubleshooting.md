# Troubleshooting

Start with **krewbot_status**.

- **The model's status is "needs_replacing":** the provider refused the token. Ask for a new one with
  request_secret (kind `model-token`, same provider).
- **The provider refuses on `opencode-integration`** (another provider OpenCode connects: `model.integration`): its
  key or sign-in is OpenCode's, not a model token. The user adds a new key or signs in again in Settings → Model →
  More options (or `krewbot secret set provider-key --provider <id>`, `krewbot sign-in <id>`).
- **The model's status is "unknown":** it's set up, but no call has gone through since it changed. Try
  something small.
- **"KrewBot on this Mac is missing a file it needs":** usually LocalMuse (KrewBot's old name) is still on
  the Mac and running. Tell the user to quit LocalMuse, delete LocalMuse.app and reopen KrewBot. KrewBot
  doesn't read LocalMuse's data: the devices pair again.
- **The phone can't connect at home:**
  - `network.lanBind` must not be `off`.
  - The phone has to be on the same network.
  - Some guest Wi-Fi networks block devices from reaching each other: the relay route works there.
- **The phone can't connect away from home:** the server must be on the relay: krewbot_status; see devices.
  - "Couldn't connect from this network. Try Wi-Fi.": the network blocks the direct path and the relay had
    no TURN to offer. The phone tries again later by itself, and at once on another network.
- **A device signed in with Apple can't join:** "Waiting for approval": Allow it on another of the user's
  devices. "Signed in with another Apple ID": this assistant isn't on that account (pair with a code from the
  Mac to share it). "Sign in again": the sign-in is too old, or the device was removed from the account since.
  "Try again in a moment": the account's log couldn't be read; it's retried. `krewbot account status` shows
  the account and its devices.
- **Over Tailscale (optional) it can't connect:**
  - Tailscale must be running (tailscale_status).
  - The phone learns the ts.net address only from a QR code made, or a connection made, while Tailscale
    was running. If Tailscale was signed in after pairing, the phone must connect once at home first.
  - "enable HTTPS" or "enable MagicDNS" in the Tailscale error: the user turns them on in the Tailscale
    admin console (DNS page). KrewBot picks it up without a restart.
  - If krewbot_status shows no private address, KrewBot can only be reached through the relay or over
    Tailscale.
- **settings.json is invalid:** the error says which key is wrong. Tell the user, or fix it with
  settings_update: that writes a valid file and replaces their broken edit, so say so first.
- **The user says a message showed "Not delivered" (hosted: "Not sent"):** it reached you only if you see it
  here (see `devices`).
- **A Mac tool says "Your Mac isn't connected":** the Mac app of the person asking isn't running or connected (a Mac tool runs only on the asker's own Mac, never on another person's). "This Mac hasn't allowed <name> to use it": turn on "Let <name> use this Mac" in that Mac's KrewBot, Settings → This Mac.
- **Mail tools say no account:** connect one (offer_setup `connection`).
