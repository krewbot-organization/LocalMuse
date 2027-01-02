# krewbot

> KrewBot is a personal AI assistant you run yourself: a server on your Mac or a Linux machine, reached from
> the KrewBot iPhone and Mac apps.

I want you to install and set up KrewBot for me. Execute the steps below yourself, from the terminal, and
ask me only at the choices marked _Ask_.

**OBJECTIVE:** Run a KrewBot server on this Mac or on a Linux server, connect a model, and pair my phone.

**DONE WHEN:** `krewbot finish-setup` has written the assistant's greeting, my phone is paired, and
`krewbot status` shows `ok` on every line except the relay line on a server that isn't the KrewBot Mac app
(those are reached at home or over Tailscale).

## TODO

- [ ] Choose where it runs (step 1)
- [ ] Install the server (step 2a or 2b)
- [ ] Connect a model and finish the first run (step 3)
- [ ] Install the iPhone app and pair it (step 4)
- [ ] Offer the optional extras (step 5)
- [ ] Verify with `krewbot status` (step 6)

This file is for an AI coding agent (Claude Code, Codex, Cursor, …); people can follow it too. Everything
runs from a terminal except installing the iPhone app and pairing it, which the person does on the phone.
The [reference](#reference) after the steps lists the settings and commands.

## Rules for the agent

- **Ask the person only at the choices marked _Ask_.** Everything else has a default; use it and say so.
- **Never print, log or commit a secret** (model tokens, API keys, passwords), and never ask for one in
  the chat. The person types each secret themselves: _ask_ them to run the command shown, in their own
  terminal, written out in full (your alias isn't there; in Docker: `docker exec -it krewbot krewbot …`). Each `krewbot` command that takes a secret asks
  for it without echoing it. Never put secrets in `settings.json`, a shell history line or a file in the repo.
- **Settings live in one file, `settings.json`** (see [Settings](#settings)). Edit it, then run
  `krewbot settings check`. The running server applies a valid edit within a second, and it ignores an
  invalid one (keeping the last good settings), so always check.
- **The passcode only locks the apps.** Commands on the server's machine never need it. Never ask for
  it; only the person types it, into their apps or the `passcode set` prompt.
- **Check your work with `krewbot status`.** It lists what's done (`ok`) and what's left (`todo`); the
  passcode is optional and never a `todo`. A bare `krewbot` prints the help; `krewbot serve` runs the
  server (the container and the Mac app pass it).
- Run `krewbot` commands on the machine where the server runs. In Docker, run them with
  `docker exec krewbot krewbot …`, and add `-i` when piping a secret in.

## 1. Choose where it runs

_Ask:_ "Should KrewBot run on this Mac, or on an always-on Linux server (a VPS or a home server)?"

| Where                     | Pick it when                                                                                | Section |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------- |
| This Mac                  | You have a Mac that's on most of the time; you want the Mac tools (apps, files, Shortcuts). | 2a      |
| A Linux server, in Docker | You want the assistant to keep running when the Mac sleeps.                                 | 2b      |

A Mac setup can move to a server later; the assistant does that move itself, over SSH. Only the KrewBot Mac
app's assistant (and hosted ones) are on the KrewBot relay: a server that isn't the Mac app is reached at home
or over Tailscale.

## 2a. Install on a Mac

Prerequisites: macOS 14 or later. Install the published KrewBot Mac app; it runs the server. If
`/Applications/KrewBot.app` is already there, just open it.

```sh
d=$(mktemp -d)
curl -fL -o "$d/KrewBot.dmg" https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg
hdiutil attach -nobrowse -quiet -mountpoint "$d/mnt" "$d/KrewBot.dmg"
cp -R "$d/mnt/KrewBot.app" /Applications/
hdiutil detach -quiet "$d/mnt" && rm -rf "$d"
open /Applications/KrewBot.app       # its first start runs the assistant on this Mac; nothing to click
alias krewbot=/Applications/KrewBot.app/Contents/Resources/server/krewbot-server
krewbot status                       # "isn't running" for the first seconds: run it again
```

`krewbot` here is the app's own server command; the app must keep running (it lives in the menu bar). An
agent's shell may not keep an alias from one command to the next: then write the full path wherever this
file says `krewbot`.

Data lives in `~/Library/Application Support/KrewBot` (settings, database, encrypted secrets in the
Keychain). The assistant's files live in `~/KrewBot`.

KrewBot used to be called LocalMuse. It doesn't read LocalMuse's data: an install that ran LocalMuse
starts fresh (pair the devices again). Quit LocalMuse and delete `LocalMuse.app` from Applications, since
both apps share the same bundle ID; `~/Library/Application Support/LocalMuse`, `~/LocalMuse`,
`~/Library/Logs/LocalMuse` and the `LocalMuse*` items in the login Keychain (its model token and passwords)
stay until the person deletes them, as do the old `localmuse1` / `localmuse-mac` machines in their Tailscale
admin console. On an iPhone that updates, pair it again.

An existing Docker install (container and volume named `localmuse`) starts fresh too: remove both
(`docker rm -f localmuse && docker volume rm localmuse`) and start the new one below; rename every
`LOCALMUSE_*` variable to `KREWBOT_*` (the server refuses `LOCALMUSE_SECRET_KEY`).

The published Mac app's server joins the KrewBot relay by itself at first start: the app vouches for it with
Apple's DeviceCheck, so nothing is asked (`"relay": {"url": ""}` in `settings.json` opts out: no join, and
then devices pair only over Tailscale). When Apple or the relay asks to wait, it finishes by itself.
`krewbot relay status` shows where it stands (the attestation, any wait and its reason). A server run without
the Mac app (`krewbot serve` in a terminal, Docker, a VPS) isn't on the relay: devices pair with it at home or
over Tailscale. Phones and Macs are checked by Apple (App Attest, DeviceCheck) the first time they use the
relay; a device that can't be checked works on the home network only. A Mac the relay banned works on the home
network only: `krewbot relay status` shows the assistant's ID to send to the support address it names.

Signing in with Apple in the Mac app puts its assistant on the person's KrewBot account: their other devices
then join it by signing in with the same Apple ID (approved on a device they already have), with no code.
`krewbot account status` shows the account, accounts it's shared with, and the devices that came through them.

The server also keeps a note from the relay that it's a real KrewBot install (its `lm-attest`), sent with the
relay link and with shared conversations. There's nothing to set up: joining brings it (by the Mac app's
DeviceCheck), and a hosted assistant gets its first from its gateway
(`/run/secrets/krewbot_attest`, next to its identity key). It's renewed by itself and never shown; without
one, shared conversations still go, just unverified. `krewbot relay status` says `home network only` if the
relay ever bans this assistant. A server moved off the Mac that joined it (to Docker or a VPS) can't renew that
way, and is reached at home or over Tailscale from then on.

**From source instead** (no Mac app; needs [Bun](https://bun.sh) 1.3 or later and git):

```sh
git clone https://github.com/krewbot-organization/localmuse.git ~/localmuse-src
cd ~/localmuse-src/server
bun install --frozen-lockfile
alias krewbot="bun $HOME/localmuse-src/server/src/main.ts"   # for this terminal
krewbot serve                                                # keep it running (a background job or a second terminal)
```

Without the alias, write `bun ~/localmuse-src/server/src/main.ts` wherever this file says `krewbot`.

A server run this way isn't on the KrewBot relay (only the Mac app's is), and `krewbot pair` makes no code
until the server is on a tailnet: turn on Tailscale as in [Self-built apps](#self-built-apps) before step 4.

## 2b. Install on a Linux server (Docker)

Prerequisites: Docker, and git.

```sh
git clone https://github.com/krewbot-organization/localmuse.git ~/localmuse-src
cd ~/localmuse-src
docker build -f container/Dockerfile -t krewbot .
docker run -d --name krewbot --restart unless-stopped \
  -v krewbot:/data \
  -e KREWBOT_SECRET_KEY="$(openssl rand -hex 32)" \
  krewbot
docker logs -f krewbot          # stop following once you've seen the relay line (how to join it)
```

_Ask_ the person to save the `KREWBOT_SECRET_KEY` value in their password manager, without showing it
again in this chat. The encrypted secrets can't be read without it. Better still, generate the key into a
file only they can read, and pass it with `--env-file` rather than in the command line.

Data lives in the `krewbot` volume at `/data`, so `settings.json` is at `/data/settings.json`. The image has
no text editor: copy it out, edit it, and write it back as the server's user, so the file stays its own:

```sh
docker cp krewbot:/data/settings.json ./settings.json     # then edit ./settings.json
docker exec -i -u krewbot krewbot sh -c 'umask 077; cat > /data/.settings.json.new && mv /data/.settings.json.new /data/settings.json' < settings.json
```

Don't copy it back with `docker cp`: the copy belongs to another user, and the server can't read it and
won't start.

To keep `/data` in a folder on the host instead of a volume (`-v /opt/krewbot/data:/data`), make the folder
above it root's alone (`sudo chmod 700 /opt/krewbot`): the files belong to the container's user number,
which may be some other account's on the host. Back up with `umask 077` (`sudo sh -c 'umask 077; tar czf …'`)
so the archive is readable by root only.

**Away from home.** A server in Docker isn't on the KrewBot relay (only the Mac app's assistant and hosted
ones are). A phone reaches it over Tailscale (below), at home too: the container's own addresses reach only
its host. Without a tailnet, no pairing code is made: a code that works on the home network only isn't offered (except with
`pairing.localOnly` for development). Once it's on a tailnet, `docker exec -it krewbot krewbot pair` shows the
QR (step 4).

**Updating.** The relay refuses servers and apps from before device attestation (`unsupported_version`): a
container built before it must be rebuilt from the current source (`git pull`, `docker rm -f krewbot`, then the `docker build` and
`docker run` above, with the same volume and `KREWBOT_SECRET_KEY`) to keep reaching the relay.

**Tailscale.** To pair a phone, put the server on the person's own tailnet: pass `-e TS_AUTHKEY=…`, an auth
key from the Tailscale admin console, on the first `docker run` (or set `"tailscale": {"enabled": true}` in
`settings.json`; the log, and `krewbot status`, then show a login link: _ask_ the person to open it and sign
in). MagicDNS and HTTPS certificates must be on in the admin console (DNS page). Their phone needs the Tailscale app on the same account. Once signed in, `docker exec
-it krewbot krewbot pair` shows the QR.

## 3. Connect a model

_Ask:_ "Which model provider should the assistant use?"

| `provider`            | What the person needs                       | How they get the token                                                                                                                                                                                         |
| --------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-subscription` | A Claude Pro or Max plan                    | Run `claude setup-token` (Claude Code) and copy the token it prints                                                                                                                                            |
| `chatgpt-subscription` | A ChatGPT Plus or Pro plan                | No token: run `krewbot sign-in chatgpt` instead of step 2. It prints a link and a code: _ask_ the person to open the link on any device, sign in and enter the code; it waits until they're done (up to 15 minutes) and sets the provider and model |
| `anthropic`           | An Anthropic API key                        | console.anthropic.com → API keys                                                                                                                                                                               |
| `openai`              | An OpenAI API key; also set `model`         | platform.openai.com → API keys                                                                                                                                                                                 |
| `openrouter`          | An OpenRouter key; also set `model`         | openrouter.ai → Keys                                                                                                                                                                                           |
| `google`              | A Gemini API key; also set `model`          | aistudio.google.com → API keys                                                                                                                                                                                 |
| `opencode-free`       | Nothing: OpenCode's free models, no account | No token: skip step 2. Default model `deepseek-v4.1-flash-free`, whose provider keeps no data; OpenCode's other free models may keep or train on prompts (opencode.ai/docs/zen), and each is free for a limited time |
| `mac-local`           | A Mac with Apple Silicon and 8 GB or more (the model list's smallest tier; under 24 GB, a small model, and replies are slower) | No token: skip step 2. KrewBot reads its list of tested models from its update server (so the Mac needs the internet the first time), downloads the model this Mac can run and starts its local engine on the Mac; conversations never leave it. `model` empty is **Recommended** (the default): KrewBot picks the model, its context length and thinking for this Mac and keeps them up to date, downloading a newer pick in the background and deleting the one it replaced. A model id (Settings → Model's list) is **Advanced**: that model and `localModel.context` as set, nothing downloaded on its own. Mac app only, not in a container |
| `model-server`        | Their own OpenAI-compatible model server    | Set `"localModel": {"url": "http://host:port"}` and `model` (its model id). A key, if it needs one: `krewbot secret set model-server-key`. Not on hosted machines |

For source builds testing oMLX on Apple Silicon with macOS 15 or later, set
`KREWBOT_OMLX_BIN` to the absolute path of a trusted self-contained oMLX 0.8.5
installation's `bin/omlx` when starting the server. Its `bin/python3` and packages
must be inside the same installation. The [standalone build instructions](docs/releasing.md#omlx)
target macOS 15 and 26.2 or later and include the Metal engine bundle.
For an existing unbundled runtime, prepare
the standalone runtime with [the engine bundle steps](docs/localmuse/omlx.md#metal-shader-cache)
before launching. Unbundled installations still work and may take longer on restart.
Choose an oMLX model from the signed channel
list under **Settings → Model → Run on this Mac**. A build without an applicable
runtime omits these entries. Release builds have no oMLX download enabled yet.
For oMLX models with a signed tree digest, the installer verifies and extracts
one archive at a time, then discards it. Keep room for the installed weights
and temporary extraction space. Interrupted downloads resume when retried.
A damaged installation may require downloading the model again.
[Development checks](docs/localmuse/omlx.md) use a separate test home and signed fixture.

1. Write the provider (and, if needed, the model) into `settings.json`. You can skip this:
   `krewbot secret set model-token --provider <provider> [--model <model>]` sets both, and without
   `--provider` a Claude subscription token, an Anthropic, OpenRouter or Gemini key is told from its form.

   ```json
   {
     "model": {
       "provider": "claude-subscription",
       "model": "",
       "fastModel": ""
     }
   }
   ```

   An empty `model` uses the provider's default. Then run `krewbot settings check`.

2. _Ask_ the person to run this in their own terminal and paste the token at its prompt, which doesn't
   echo it:

   ```sh
   krewbot secret set model-token
   ```

   Piped, it reads the token from stdin instead (`… | krewbot secret set model-token`); the same goes for
   `passcode set`, `connect-mail` and the other secrets below.

3. _Ask_ whether they want a 4-digit passcode (optional). It locks the apps on their devices (approvals
   never ask for it). If yes, _ask_ them to run this in their own terminal and type it there:

   ```sh
   krewbot passcode set
   ```

   A forgotten passcode can be reset only on this machine: `krewbot passcode reset`. (A hosted assistant's
   user has no such machine: KrewBot support, info@krewbot.com, resets it.)

4. _Ask_ whether they want to share their conversations with the KrewBot team to help improve it
   (their chats and KrewBot's background work, including parts of their memory, mail and calendar; passwords and card
   numbers are filtered out first, and contact details where KrewBot recognizes them; more at
   https://krewbot.com/privacy#sharing). The default is no: change nothing. Only if they say yes, set
   `"telemetry": {"shareConversations": true}` in settings.json and run `krewbot settings check`. They can turn it off any time in Settings → Privacy & Security.

   **Client privacy.** Separately, relay-connected Mac and iPhone apps default to sharing pseudonymous
   daily app usage when a reporting endpoint is configured. Each device has its own switch in Settings →
   Privacy & Security → Share app usage on this device. Turning it off clears queued reports and resets
   the random analytics ID. Counts, time and hardware details can be linked for up to 90 days. Reports
   exclude chat content, account and relay IDs. The assistant authorizes each upload using a
   fresh digest. It receives neither the report nor its random ID. This choice is local to the app.

5. Finish the first run. The assistant writes its greeting in the main chat; this also proves the model
   works:

   ```sh
   krewbot finish-setup
   ```

   If this fails with "The model didn't answer", the token or the model name is wrong. Fix it and run it
   again.

## 4. Pair the phone (and other devices)

**First, install the iPhone app:** _ask_ the person to install **KrewBot Assistant** from the App Store
(https://apps.apple.com/app/id6840450461). To build it from source instead, see
[Self-built apps](#self-built-apps): a self-built app can't use the KrewBot relay.

Then pair it:

```sh
krewbot pair
```

This prints a QR code and a `krewbot://pair?…` link, valid for 5 minutes (the time is printed with its
time zone). At a terminal it waits: it says "✓ {device} paired" when one pairs, and prints a new code when
one expires (three times, then run it again); piped or run by an agent, it prints one code and returns. Once a
device pairs, every other open code stops working. For a QR left with someone who pairs later (an App
Review), `krewbot pair --valid 48h` makes one code that lasts that long (`30m`, `48h`, `30d`; at most 30 days),
prints it once and returns; it still works once, a device pairing by any code ends it, and so does a restart
while no device is paired (the first-start rule). Only the server itself makes these (on a Mac running the app:
`/Applications/KrewBot.app/Contents/Resources/server/krewbot-server pair --valid 48h`). A code is only made once the server is on the
relay (the Mac app's) or on a tailnet: before that, `krewbot pair` says what's missing. The container's first-start QR (printed in its log while no device is paired, once joined) lasts 24
hours, and a restart prints a fresh one. _Ask_ the person to scan the QR with the KrewBot iPhone app, or
to open the link on a Mac that has the app. A phone on the same Wi-Fi pairs over the local network;
anywhere else it pairs through the relay. The QR carries both routes, so a phone paired at home also
reaches the server from anywhere. A phone paired before the server joined gets the relay route the next
time it connects at home. Over Tailscale (optional) it pairs over the tailnet.

## 5. Optional extras

Offer these, one at a time. Skip any the person doesn't want.

- **Mac computer use (alpha).** Explain that this grants broad desktop access, including unattended tasks.
  Screenshots reach the model and can pass through the hosted assistant. The model may miss a required
  confirmation inside a batch. With the owner's agreement, turn on **Settings → Alpha features → Computer use**
  or merge `{"alpha":{"cua":true}}` into `settings.json` and run `krewbot settings check`. On each paired Mac,
  open that assistant's Alpha features and enable **Allow this assistant to control this Mac**. The Mac running
  its own assistant already has that grant. KrewBot downloads and verifies its private driver automatically.
  Use the Accessibility and Screen Recording buttons to grant KrewBot both permissions. Reopen KrewBot if
  macOS asks. macOS then asks to let KrewBot bypass its private window picker (again about once a month) and to
  let KrewBot control the Finder (Cua renames files through it; **Finder control** shows where to change it later),
  and to let it use your Desktop, Documents and Downloads folders (Cua checks a renamed file's folder): click
  **Allow** so none comes up during a task. Try reading a TextEdit window's title. With multiple Macs choose one in the chat card.
  **Stop** interrupts the active desktop task and pauses the Mac's queue. **Resume queue** continues waiting
  tasks. Turn off Computer use to revoke access for that assistant.
- **Name the assistant.** It already has a generated name (`krewbot name` prints it; the container's log says
  it too). To keep it, do nothing. To rename it: `krewbot name <name>`; for another suggestion:
  `krewbot name --another`. It's `"assistantName"` in `settings.json`; a rename shows everywhere (the apps,
  the KrewBot account page, friends).
- **Gmail, Google Calendar, Google Drive, Outlook and other apps** come through Composio. In the Mac or
  iPhone app: Settings → Connections → See all → More apps. The first time, the person signs in to their
  own Composio account (connect.composio.dev); then to each app on Composio's page. No key is needed.
  On a hosted assistant only its owner signs in to Composio (or sets its key, below); guests then connect
  their own apps through it, and a guest who asks before then is told to ask the owner.
  What the assistant may do in each app (Allow / Ask / Deny) is on its page, or in
  `"connectors.permissions"` in `settings.json`.
- **An MCP server that runs on the person's Mac** (a program with a `{"mcpServers": {…}}` setup). Only the person
  adds one, in the Mac app: Settings → Connections → Add an app → Add from this Mac. They paste the setup, see the
  exact command and approve it; the command and its environment stay in that Mac's Keychain. It isn't in
  `settings.json` and neither `krewbot` nor the assistant can add one, since approving it runs a program. "Let
  <name> use this Mac" (Settings → This Mac) has to be on. Its tools ask before each use until the person sets them
  to Allow (or `"connectors.permissions"`), work only in that person's chats, and only while that Mac is awake with
  KrewBot open. Check-ins don't read it unless `"connectors.feed"` turns it on.
- **Web search key (Tavily).** Not needed with a Claude subscription (it searches with Claude Code's
  built-in WebSearch), a ChatGPT plan or an Anthropic, OpenAI or Gemini key (their own search). Other providers
  (OpenRouter, the free models, Run on this Mac, your model server) search with Exa's free service, which needs no
  key but runs out; KrewBot then searches on DuckDuckGo in its own browser, which is slower, and tells the person
  once a day that a key fixes it. A free key from https://app.tavily.com avoids both: set it up for these providers.
  `read -rs KEY && printf %s "$KEY" | krewbot secret set tavily-key; unset KEY`
- **Composio with a project key instead** (optional). Instead of signing in to Composio, the person can
  use their own [Composio](https://composio.dev) project: its logins and calls then go through that
  project. They create a project and copy its API key, then:
  `read -rs KEY && printf %s "$KEY" | krewbot secret set composio; unset KEY`
  and add apps in Settings → Connections → All connections. Removing the key leaves the accounts in their
  Composio project.
- **Check-ins** (the assistant looks at mail and calendar during the day): edit `"checkIn"` (see below).
- **Usage metrics to Prometheus** (optional). To watch tokens, each chat's context and compactions in the
  person's own Prometheus (or any OTLP backend), set `"telemetry": {"metrics": {"url": "https://…/api/v1/otlp/v1/metrics"}}`
  in settings.json (Prometheus needs `--web.enable-otlp-receiver`). If the endpoint needs a token:
  `read -rs TOKEN && printf %s "$TOKEN" | krewbot secret set metrics-token; unset TOKEN`. Numbers only, every
  minute; Settings → Usage shows the same numbers and where they go.
- **Friends** (the person's assistant talks with a friend's KrewBot). Needs the relay. One side runs
  `krewbot friends invite <their name>` and sends the printed link to the friend (it works once, for 24
  hours, and opening it is enough: there's no accept step); the friend opens it in their app (Friends →
  Add) or runs `krewbot friends add '<link>'`. Nothing is shared until the person chooses: in the apps
  (Friends → the friend), or `"friends"` → `"sharing"` → `"<id>"` in `settings.json` (`krewbot friends
list` shows the id). _Ask_ the person what to share; don't guess.
- **iCloud or Yahoo mail and calendars.** The person creates an app-specific password (iCloud:
  account.apple.com → Sign-In and Security → App-Specific Passwords; Yahoo: Account security → Generate
  app password). Then:
  `read -rs PW && printf %s "$PW" | krewbot connect-mail me@icloud.com --preset icloud; unset PW`
- **Other mail providers.** The same command, with the servers instead of `--preset`:
  `… | krewbot connect-mail me@example.com --imap imap.example.com:993 --smtp smtp.example.com:465 --caldav https://dav.example.com/`.
  Leave out `--caldav` for mail only. Ports 993 and 465 use TLS from the start; others use STARTTLS.
- **Push notifications.** The App Store iPhone app receives background alerts through the KrewBot relay
  with the published Mac app's server or a hosted assistant. No APNs key is needed on those servers.
  If you run your own server without the Mac app (Docker, a VPS or `krewbot serve`), it stays off the relay.
  The App Store app cannot receive background notifications from that server. For background notifications,
  you need a paid Apple Developer account, your team's APNs key and an iPhone build signed by that same team.
  For a self-built app, add `CODE_SIGN_ENTITLEMENTS=iOS/LocalMuse.entitlements` to the build command in
  [Self-built apps](#self-built-apps). Without push, notifications appear only while the app is connected.
  1. _Ask_ the person to create a key at developer.apple.com → Certificates, Identifiers & Profiles →
     Keys → + → **Apple Push Notifications service (APNs)**, download `AuthKey_<KEYID>.p8` (it downloads
     only once), and note the **Key ID** and their **Team ID** (top right of the page).
  2. Store it (the file stays on their machine; never paste it into a chat):
     `krewbot push set-key --key-id <KEYID> --team-id <TEAMID> < ~/Downloads/AuthKey_<KEYID>.p8`
  3. _Ask_ them to open the iPhone app once and allow notifications, then run `krewbot push test`. It
     should say `Sent to 1 device.` and the phone shows "Push notifications work."
  4. Tell them to keep the .p8 somewhere safe (or delete it; a new key can be made any time).
     `krewbot push off` turns push off and deletes the stored key.
     For Live Activities, sign the embedded ReplyWidget extension with the same team and the
     app's bundle ID followed by `.ReplyWidget`. Allow Live Activities on the iPhone. Progress
     uses a separate activity token with the same APNs key. The server sends only a generic stage.
     Published builds need a relay that supports activity grants for remote progress updates.

## 6. Verify

```sh
krewbot status
```

Every line should say `ok`, except the relay line on a server that isn't the KrewBot Mac app (its
devices pair and connect over Tailscale). Show the person the output.

EXECUTE NOW: complete the TODO list above until `krewbot status` shows `ok` on every line except the extras
I skipped, and the assistant has written its greeting.

# Reference

## Self-built apps

The KrewBot relay serves only the published apps (the App Store / TestFlight iPhone app and the Developer
ID-signed Mac app): it checks every device with Apple, and Apple's answers are bound to the team that signed
the app. An app the person builds from source themselves is signed by their own team, so the relay can't take
it; the apps know this from their own signature, never ask the relay, and show "Reach your assistant over your
own tailnet instead (Settings → Advanced)". At home they work directly, as always. To reach the assistant away
from home, use Tailscale:

1. In `settings.json`: `"tailscale": {"enabled": true}` (the relay can stay as it is; to turn it off too:
   `"relay": {"url": ""}`). Run `krewbot settings check`.
2. Restart the server (`krewbot serve`, or the Mac app). The log shows a Tailscale login link: _ask_ the person to
   open it and sign in. Without a browser: put an auth key from the Tailscale admin console in `TS_AUTHKEY`
   for the first start instead. On a Mac with the Tailscale app already running, KrewBot uses it instead
   and needs no sign-in.
3. In the Tailscale admin console (DNS page), turn on MagicDNS and HTTPS certificates.
4. `krewbot status` shows Tailscale `running`. Pair the device at home (`krewbot pair`); it learns the
   tailnet address then. The iPhone needs the Tailscale app, signed in to the same tailnet.

**Building the iPhone app.** This needs the Mac with Xcode, the phone plugged in (or on the same Wi-Fi) with
**Developer Mode** on (iPhone Settings → Privacy & Security → Developer Mode), and a free Apple account.

1. _Ask_ the person to open Xcode once, add their Apple ID (Xcode → Settings → Accounts), and note their
   **Personal Team** ID. `defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier` lists it
   (`teamID`).
2. Build and install:

   ```sh
   cd apps && xcodegen
   xcrun devicectl list devices          # the phone's Identifier column; use it as <DEVICE_ID> below
   xcodebuild -project LocalMuse.xcodeproj -scheme LocalMuseiOS -configuration Debug \
     -destination "generic/platform=iOS" -derivedDataPath .build-phone \
     -allowProvisioningUpdates DEVELOPMENT_TEAM=<TEAM_ID> CODE_SIGN_STYLE=Automatic build
   xcrun devicectl device install app --device <DEVICE_ID> .build-phone/Build/Products/Debug-iphoneos/KrewBot.app
   ```

3. _Ask_ the person to trust the developer once on the phone: Settings → General → VPN & Device
   Management → their Personal Team → Trust.
4. Tell them: apps signed by a free team stop opening after **7 days**; run step 2 again to renew (their
   data stays on the server).

## Settings

`settings.json` is in the data folder (`krewbot settings path` prints it). Every key is optional. A
missing key means the default. The table lists every key except `$schema` and three kept only so older files
still load (`browser.profile`, `browser.importedFrom`, `account.purchase`); `krewbot settings schema` prints the
full JSON Schema with each key's description.

| Key | Default | What |
| --- | --- | --- |
| `assistantName` | a generated name | What the assistant is called, everywhere; set at its first start |
| `user.name` | none | What the assistant calls the person; the apps greet them with it |
| `timeZone` | the one the owner's apps last sent, else the server's | The person's time zone (IANA, e.g. `Europe/Rome`), for check-ins and schedules |
| `appearance.theme` / `appearance.avatarColor` | `system` / `coral` | The apps' look (`system`, `light`, `dark`) and the glow of the assistant's face (`coral`, `ocean`, `forest`, `sunset`, `lilac`, `mono`) |
| `model.provider` | none | `claude-subscription`, `anthropic`, `openai`, `openrouter`, `google`, `opencode-free`, `mac-local`, `model-server` |
| `model.model` / `model.fastModel` | provider default | Model ids; the token is a secret (`krewbot secret set model-token`). Provider `mac-local`: empty is Recommended (KrewBot's pick, kept up to date), an id is Advanced |
| `model.voiceModel` | the chats' model | Voice calls (alpha `voiceCalls`): the model that answers on a call, same provider |
| `model.keepOpenMinutes` | `5` | Minutes a chat's engine stays open after its last reply (0: closes at once) |
| `model.stableContext` | `true` | Every provider: new chats share a stable start for prompt reuse. With Keep Loaded, oMLX reads the instructions, tools and current memory ahead. Explicit `false` disables the new layout. Each chat keeps its own memory snapshot (changes come as notes), lists a fixed set of tools (find_tools and run_tool reach the rest) and is summarized only at its compaction point or when the person starts fresh. Chats started before keep the old layout |
| `model.contextTools.local` / `model.contextTools.cloud` | `core` / `all` | With `model.stableContext`: which of KrewBot's own tools a chat lists, for models the person runs and for cloud models: `core` (the most used; find_tools for the rest) or `all`. Apps' tools are always found with find_tools |
| `localModel.url` | none | Provider `model-server`: the person's own OpenAI-compatible model server (`http://…` only on this machine or a private network; else `https://`). Its key, if any: `krewbot secret set model-server-key`. The agent can't change it |
| `localModel.keepLoaded` | `true` | Provider `mac-local` keeps the model loaded and preloads installed oMLX models when power permits. `false` unloads after 10 idle minutes |
| `localModel.context` | `65536` | Providers `mac-local` and `model-server`: tokens of a chat the model keeps in mind before summarizing it: `32768`, `49152`, `65536` or `131072`. At `32768` (a Mac with little memory) the start of a chat takes about a third of it. Chats started before `model.stableContext` was on, or with it `false`, list only KrewBot's core tools there and find the rest with `find_tools`, with no coding or shell tools and no workers. On this Mac only a value its memory leaves room for (Settings → Model greys the others); changing it restarts the model (about 30 s). In Recommended (`mac-local` with `model.model` empty) KrewBot sets it: name a model to choose it |
| `workers.max` | `4` | Workers (background agents) running at once, across chats, 1–10; one slot is kept for scheduled tasks; one more waits its turn |
| `power.keepAwake` / `power.keepDiskAwake` | `false` / `false` | The Mac running KrewBot (plugged in) doesn't sleep when idle / its disks don't spin down, so the phone reaches it and schedules run on time |
| `fullAccess` | `false` | The agent works outside its sandbox (Mac). In a container it's always on |
| `checkIn.enabled` | `true` | Background check-ins |
| `checkIn.startHour` / `endHour` | `7` / `22` | The window, in the person's local hours; the first run of the day is the morning pass |
| `checkIn.everyHours` | `2` | How often, 1–12. Hosted, each check-in runs a fixed 0–10 min after its hour (per assistant); user schedules run on time |
| `feed.weekAhead` | `true` | A Feed post on Sunday afternoon with what's special in the week ahead. "Less like this" on it turns it off. Alpha: only with `alpha.proactive` |
| `proactive.enabled` | `true` | Messages the assistant sends first when it found or prepared something useful, after a check-in. Alpha: only with `alpha.proactive` |
| `promises.mail` | `true` | Finds promises in mail, sent mail too: who promised what by when, noted in To-do for the owner only. Mails that name a day or time go to the model. Off: the noted ones go. Alpha: only with `alpha.proactive` |
| `promises.texts` | `true` | The same in the owner's texts, where Messages is on for their Mac. The Mac looks through new texts itself; only those that name a day or time, or are in a chat with an open promise, go to the model, with up to two around each. Not while others use the assistant, and with a model whose provider may train on them only after a yes (`training`). Turned off: the promises found in texts are removed. Alpha: only with `alpha.proactive` |
| `training` | none | What may go to a provider that may train on what it gets (a free model, or a Gemini key, which may be on the free tier), by provider: `{"openrouter": {"mail": true, "calendar": true, "messages": true, "drive": true, "texts": true}}`. `mail`, `calendar` and `drive` (Google Drive, Docs, Sheets and Slides) are what KrewBot reads for the person, by itself too; `messages` the texts they ask about in a chat, `texts` those looked through for promises (`messages` off keeps them off too). KrewBot asks the owner once in the chat for each provider; until there's a yes, nothing of it goes there. `false` keeps it off. Before one of the owner's apps that knows the question has connected, mail, calendars, messages and Drive aren't held back. What's in a chat, To-do, the Feed or memory already isn't covered. Only ever set a yes here if the person says so: it includes what other people wrote to them |
| `proactive.perDay` | `3` | At most this many a day, 1–3 |
| `skills.disabled` | `[]` | Skill folder names turned off |
| `connectors.disabled` | `[]` | Connector names (slugs) turned off |
| `connectors.permissions` | `{}` | Allow / Ask / Deny per connector slug and tool (`"*"`: all its tools), e.g. `{"linear": {"delete_issue": "deny"}}`. Missing: reads and ordinary changes run; deleting, sending, posting, sharing, paying and deploying ask |
| `connectors.feed` | on for mail and calendar apps and the tested apps | Per connector slug: whether check-ins may read it for the To-do list and the Feed (read tools only) |
| `connections.off` | `[]` | Apple apps turned off (`apple_calendar`, `apple_reminders`, `apple_contacts`): their tools disappear |
| `connections.permissions` | reading, drafts, new events, moving and flagging mail (`organize`) and adding contacts (`change_contacts`) allowed; sending asks, and so do moving mail to the trash or junk and editing a contact unless `organize` / `change_contacts` is set to `"allow"` explicitly | Per connection (`imap`, `apple_calendar`…) and permission (`send`, `create_events`…), e.g. `{"imap": {"drafts": "ask"}}` |
| `apps.askEveryChange` | `false` | Ask before every change, not only the consequential ones above: apps, and also mail moved or flagged, contacts added and KrewBot's own notes edited (unless `organize` / `change_contacts` is set explicitly) |
| `telemetry.shareConversations` | `false` | Share chats and KrewBot's background work with the KrewBot team to improve it, including parts of memory, mail and calendar (passwords and card numbers are filtered out first, and contact details where KrewBot recognizes them; the assistant's ID, no name). `false`: none of this is sent |
| `telemetry.nameModel` | `true` | Without a Mac app (a container), also find people's names in what's shared with a small on-device model before it's sent. `false`: only the patterns and the names KrewBot knows mask them |
| `telemetry.bugReports` | `true` | The assistant may offer to send a bug report when something goes wrong; each is sent only once the person says yes |
| `logs.mask` | `true` | Mask secrets and personal data (emails, phone numbers, IBANs, addresses, ID numbers, dates of birth, the names KrewBot knows) in the server's printed log. `false`: full lines, for debugging your own server |
| `telemetry.url` | KrewBot's telemetry ingestor | Where conversations go when shared (`https://…`); `""`: nowhere |
| `telemetry.metrics.url` | off | Push usage metrics over OTLP/HTTP every minute (e.g. Prometheus's OTLP receiver); its token: `krewbot secret set metrics-token` |
| `appLock.afterMinutes` | `5` | Lock the apps after this long in the background; `0`: every time |
| `browser.engine` | On a Mac: `"your-chrome"` when Chrome is installed, else `"chrome"`. Without a Mac (container, VPS, cloud): `"chromium"` | `your-chrome`: the user's own Chrome, in windows of its own; `chrome`: a real Chrome on KrewBot's own profile (set `KREWBOT_CHROME` if it isn't in the usual place); `chromium`: a downloaded Chromium with a real window (on a server, on a virtual screen; never headless). No automatic fallback |
| `browser.autoProfile`, `browser.profiles` | Asked on a card before the first browser (with several Chrome profiles) | `your-chrome`: open each site in the ticked profile signed in to it (reads which sites each ticked profile has cookies for, never their contents); `false`: one profile, nothing read. Edit settings.json (`krewbot settings path` finds it; `krewbot settings check` checks it) |
| `browser.chromeProfile` | the profile Chrome opened with | `your-chrome`: the Chrome profile folder the assistant works in (e.g. `Profile 10`) |
| `browser.siteProfiles` | `{}` | `your-chrome`: the profile folder each site opens in (e.g. `{"linkedin.com": "Profile 3"}`); wins over the choice from cookies |
| `browser.syncFromMac` | `true` | A server's browser (not on the Mac): take a site's cookies from the person's Chrome on their connected Mac first, so it's signed in like them |
| `browser.discovery` | not asked yet | `chrome` on a Mac: check which of the person's browser profiles are signed in to a site (cookie names only) and offer to sign in from there; set by the one-time card when a login is needed. Public navigation does not wait for this choice |
| `browser.siteLogins` | `{}` | KrewBot's own browser: sites always signed in from one of the person's profiles, without a card (e.g. `{"amazon.com": {"browser": "chrome", "profile": "Profile 4"}}`) |
| `browser.borrowFrom` | `[]` | KrewBot's own browser: profiles it may borrow a bot-protected site's cookies from when none is signed in to it |
| `network.lanBind` | `"private"` | `private`: loopback and private-range addresses only; `all`: every interface; `off`: relay and Tailscale only |
| `network.lanPort` / `tailnetPort` | `47111` / `47112` | Applied at the next start |
| `pairing.localOnly` | `false` | For development and tests: allow pairing codes that work on the home network only, before the server is on the relay or a tailnet |
| `push.keyId` / `push.teamId` | none | The APNs key's IDs; set by `krewbot push set-key`, which keeps the key encrypted |
| `relay.url` | the KrewBot relay | The relay devices reach the assistant through away from home (`wss://…`; `ws://` only to localhost); `""` turns it off. Only the Mac app's assistant (it joins by itself) and hosted ones use it. Changing it is critical (passcode) |
| `cloud.url` | KrewBot's accounts service | The KrewBot cloud (`https://…`; `http://` only to localhost): the apps sign in with Apple there, and the assistant reads its account log from it before a device joins through the account. Staging sets its own |
| `account.appleKeysUrl` / `audiences` / `tokenMaxAgeSeconds` / `pendingJoinMinutes` / `logMaxAgeSeconds` | Apple's keys / the published apps / 600 / 60 / 60 | How a device joining through the KrewBot account (Sign in with Apple) is checked; for staging and tests. Only a hosted assistant is on an account; its policy sets `account.ownerHash`, `root` and `adminKey` (`krewbot account status`) |
| `tailscale.enabled` | `false` | The built-in Tailscale node, for the person's own tailnet (optional). Signing in turns it on; an install already signed in keeps it on. `TS_AUTHKEY` turns it on too |
| `alpha.cua` | `false` | Computer use on an authorized Mac for local and hosted assistants, including unattended tasks |
| `alpha` | `{}` | Enabled alpha features by ID (e.g. `{"friends": true}`). Disabled features keep their data. Ideas is stable and ignores `alpha.ideas`. |
| `voice.voice` / `voice.cellularDownload` | `michael` / `false` | Voice calls (alpha `voiceCalls`): the voice (`michael`, `alba`, `george`, `mary`, `vera`), and whether the speech models (about 620 MB) may download over mobile data |
| `friends.sharing` | nothing shared | Per friend (the id in `krewbot friends list`): what their assistant may learn |
| `friends.maxTurns` / `maxInboundPerHour` / `maxConcurrentAnswers` / `maxAnswersPerHour` / `maxOutboundPerHour` | `20` / `30` / `2` / `60` / `20` | Friends' limits: exchanges per request, questions one friend may ask per hour, answered at once, answered per hour, conversations started per hour |
| `cloud.moveKeyIds` | none (moves to the cloud off) | The key IDs a move to the cloud must be signed by |
| `gateway.url` | none | Hosted only: the gateway's private address, set by its policy file (`/run/krewbot/policy.json`); enforced settings can't be changed here |
| `gateway.keyId` / `gateway.publicUrl` | none | Hosted only: the gateway's key ID and public address, set by its policy file |
| `gateway.idleMinutes` | 15 | Hosted only: minutes with nothing running before the machine asks the gateway to suspend it; 1 minute after a scheduled run (task, check-in, news pass) when nobody used a device within the window (an app reconnecting by itself doesn't count) |

Example:

```json
{
  "assistantName": "Ada",
  "model": { "provider": "anthropic", "model": "claude-opus-5-5" },
  "checkIn": { "startHour": 8, "endHour": 21, "everyHours": 3 },
  "network": { "lanBind": "private" }
}
```

What is **not** in `settings.json`:

- Secrets. Use `krewbot secret set`, `krewbot push set-key`, or the vault
  (from a chat).
- Accounts and paired devices. They are records: connect them with the commands above, and list or remove
  them with `krewbot accounts` and `krewbot devices`.
- The server's own state (its id, when check-ins last ran). That stays in the database.
- The Mac app's own preferences, which belong to the Mac rather than to an assistant. They're in its
  preferences domain `com.krewbot.mac`, set with `defaults write com.krewbot.mac <key> <value>` while
  KrewBot is quit (read again at the next launch):

  | Key | Default | What |
  | --- | --- | --- |
  | `KrewBot.updateChannel` | decided before the first update check, by version | `dev`, `beta` or `prod`: the feed this Mac updates from ([releasing.md](docs/releasing.md)) |

## Command reference

For Computer use, use `krewbot settings path` and `krewbot settings check` for the assistant switch.
The paired Mac's local consent and macOS permissions are granted on that Mac. No Cua CLI setup is needed.

| Command                                                                                | What                                                                                                                        |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `krewbot serve`                                                                      | Run the server                                                                                                              |
| `krewbot status`                                                                     | What's set up and what's left                                                                                               |
| `krewbot settings path\|check\|schema`                                               | Where `settings.json` is, whether it's valid, its JSON Schema                                                               |
| `krewbot help [<command>]`, `krewbot <command> --help`                             | The commands, or how to use one                                                                                             |
| `krewbot secret set model-token [--provider <p>] [--model <m>]\|tavily-key\|composio\|metrics-token\|model-server-key` | Store a secret, encrypted: asked for (hidden) at a terminal, or read from stdin                                             |
| `krewbot passcode set\|reset`                                                        | Set the 4-digit passcode (hidden prompt, or stdin) / forget a forgotten one                                                 |
| `krewbot sign-in chatgpt` | Connect a ChatGPT Plus or Pro plan: a link and a code to finish on any device; waits, then the plan is the model |
| `krewbot finish-setup`                                                               | First-run greeting; checks the model works                                                                                  |
| `krewbot pair [--valid 48h]`                                                         | A QR code and link for a new device (5 minutes, or `--valid`'s time, up to 30d); at a terminal it waits and refreshes it   |
| `krewbot name [<name>\|--another]` | Show the assistant's name, rename it, or draw another generated one |
| `krewbot start-fresh` | Start the main chat fresh: the assistant forgets the conversation (not its memory); the messages stay |
| `krewbot devices [rm <id>]`                                                          | List or remove paired devices                                                                                               |
| `krewbot accounts [rm <id>]`                                                         | List or remove mail and calendar accounts                                                                                   |
| `krewbot friends list\|invite <name>\|invites\|cancel <id>\|add <link>\|rename <id> <name>\|log <id>\|rm <id>` | Friends: other people's assistants yours talks to; what each is shared is `friends.sharing` in `settings.json` |
| `krewbot connect-mail <email> …`                                                     | Connect IMAP/SMTP (+ CalDAV) mail; the app password is asked for (hidden), or read from stdin                               |
| `krewbot push set-key --key-id <id> --team-id <id>` / `push test` / `push off`       | Store the APNs key (.p8 on stdin), send a test notification, turn push off                                                  |
| `krewbot relay status` | This assistant's ID on the relay, and whether it's linked |
| `krewbot account status` | The KrewBot account it's on, accounts it's shared with, and the devices that joined through them |

## Troubleshooting

- **"KrewBot server isn't running":** start it as the message says, or, if it is running, it uses another
  data folder: set the same `KREWBOT_DATA_DIR` (and `KREWBOT_PORT`) for the command as for `serve`.
- **An edit to settings.json did nothing:** run `krewbot settings check`. The server keeps the last good
  settings until the file is valid again.
- **The phone can't reach the server:** on the same Wi-Fi, check `network.lanBind` isn't `off`. Elsewhere,
  the Mac app's assistant must show the relay linked (`krewbot relay status`); a server that isn't the Mac app
  is reached over Tailscale. Over Tailscale (optional), check `krewbot status` shows Tailscale `running` and that the phone's Tailscale is on. The tailnet
  needs MagicDNS and HTTPS certificates on (admin console, DNS page). A phone paired before Tailscale was
  running learns the ts.net address the next time it connects at home. An iPhone refuses the server's Tailscale
  IP address (App Transport Security): away from home it needs the Mac's ts.net name, which
  a Mac using the Tailscale app serves only once the tailnet has HTTPS certificates on.
