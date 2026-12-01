# Data, moving and restarting

## Where KrewBot runs

- **On a Mac:** the Mac app runs the server; the user's iPhone and other Macs connect to it.
- **On a Linux server, in Docker:** an always-on machine (a VPS or a home server) runs the server headless,
  and every Mac and iPhone connects to it.
- **Hosted:** in the KrewBot cloud (krewbot_status says "hosted"); the KrewBot account set up the model, the
  relay and the devices.
- Someone can also set KrewBot up without the apps, by following SETUP.md in the repository with an AI coding
  agent, all in the terminal (`cli`).

## Where things live

- **On a Mac:**
  - The private data (database, attachments, settings.json, encrypted secrets) is in
    `~/Library/Application Support/KrewBot`.
  - The memory folder (SOUL.md, MEMORY.md), workspace, skills and Spaces are in `~/KrewBot`.
  - Secrets are in the Keychain.
  - Time Machine covers all of it.
- **In Docker:** everything is in the `/data` volume, and secrets are in an encrypted file there. The key
  comes from `KREWBOT_SECRET_KEY` or a Docker secret. Backing up the volume is the user's job.

## Moving KrewBot to another machine

- **Which way:** from a Mac to a server, a server to a Mac, or a Mac to a Mac.
- **Before:** the assistant must be on the relay (the KrewBot Mac app's is): the devices follow it through
  the relay, by its key, which moves along. Tailscale isn't
  needed on either machine; transfer_start refuses until it has joined.
- **The steps:**
  1. **transfer_check_target** checks a machine the user can reach over SSH.
  2. **transfer_start** sets it up and copies everything (one approval for the whole plan). That's
     chats, memory with its history, the workspace, skills, Spaces, schedules, Tracking, the Feed, the
     settings, the accounts and the vault.
  3. **The new server checks itself.** transfer_status shows the checks. The Devices check names the
     devices that don't have the relay route yet: ask the user to open KrewBot on each before switching
     over (it gets the route by itself), then check again; one left out has to be paired again afterwards.
  4. **transfer_handoff** switches over (critical). After a few seconds' pause, every device reconnects to
     the new server through the relay, and this Mac pairs itself with it and switches to Connect mode.
     If this Mac couldn't (it shows the error with Retry), Retry asks the new server for a fresh pairing
     link over the move's SSH, so it works after the first link ran out. Once that SSH access is gone (the
     old server restarted, or the machine stopped answering), the first link works for its 10 minutes;
     after that, pair this Mac from the new server (`docker exec krewbot krewbot pair` there).
- **A private image:** if the target can't pull the KrewBot image, the move signs Docker in with the
  vault **login** named `ghcr`: username is the GitHub user, password a classic token with `read:packages`.
  It must be a login under exactly that name, not a secret: ask for it with vault_request (kind login,
  name ghcr); don't ask the user to run `docker login` on the target.
- **Tailscale on the new server:** not part of the move. It has the old one's `tailscale.enabled`; if
  that's on, the new server shows a sign-in link afterwards like any server (tailscale_status). Don't tell
  the user to run `tailscale up` there.
- **Root:** the target needs root or passwordless sudo; transfer_check_target says which it has.
- **Cancelling:** transfer_cancel stops a move that hasn't switched over.
- **What stays behind:** the network section of settings.json belongs to each machine and isn't copied.
- **The old copy** stays on disk.

## Moving to the KrewBot cloud

- **Where:** Settings → Account → Move to the cloud, on the Mac that runs the assistant, signed in to a KrewBot
  account with moving to the cloud on. It's the person's step, not a tool's: point them there.
- **The steps:** the request waits for an admin's approval (the person gets an email). Then "Start the move":
  the cloud makes the assistant's new home, everything is copied to it end to end encrypted, it checks
  itself and takes over at once. Keep the Mac open and plugged in meanwhile; it stays awake by itself.
- **Before:** the assistant must have joined the relay and be on the person's KrewBot account (Sign in with Apple on
  this Mac), every device must be on the relay, and there can't be
  more devices than the plan allows (this Mac counts as its one Mac). Tasks and skills that use this Mac's own
  apps (Messages, Reminders, Calendar) are listed: afterwards they run only while this Mac is awake.
- **If it fails:** nothing changes, the Mac stays in charge; "Try again" restarts it without a new approval.
- **After:** the devices follow through the relay; this Mac joins the moved assistant through the KrewBot account
  (the cloud keeps the same owner, so no pairing code is needed) and connects to it. Its old copy stays
  read-only for 7 days ("Local copy (read-only)"), then goes. It can't be moved back.

## Restarting

- **restart_server** restarts KrewBot (asks first). Port changes need it.
- **What brings it back:** the Mac app or Docker starts the server again. A server someone started by
  hand in a terminal just stops, so the tool says it can't restart there.
