<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.png">
    <img src="docs/brand/banner-light.png" width="100%" alt="Krewbot: personal intelligence you own.">
  </picture>
</p>

A personal assistant you run yourself: on your Mac, or on an always-on server in Docker. You talk to it
from the Mac and iPhone apps. It works with your mail and calendar, remembers what matters to you, keeps
track of what's open, and does work in a browser and on your Mac. It runs on the model you choose: a Claude
subscription, or an Anthropic, OpenAI, OpenRouter or Google key.

This repository, `localmuse`, is KrewBot's open-source code.

> **Status:** early and moving fast.

## Screenshots

<table>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-chat-dark.png"><img src="docs/screenshots/iphone-chat-light.png" width="200" alt="Chat: booking dinner in the browser, waiting for approval"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-feed-dark.png"><img src="docs/screenshots/iphone-feed-light.png" width="200" alt="Feed"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-tracking-dark.png"><img src="docs/screenshots/iphone-tracking-light.png" width="200" alt="Tracking"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-space-dark.png"><img src="docs/screenshots/iphone-space-light.png" width="200" alt="A Space"></picture></td>
  </tr>
  <tr>
    <td align="center">Chat</td><td align="center">Feed</td><td align="center">Tracking</td><td align="center">A Space</td>
  </tr>
</table>

<!-- mac screenshot: docs/screenshots/mac-chat-light.png -->

The data in these is made up (`apps/scripts/screenshots.sh` takes them from a demo server).

## What it does

- **Chats** with a main chat that is always there, plus a chat per topic. Search across all of them.
- **Memory:** a wiki of plain Markdown files about you, your people and your projects, kept up to date by
  the assistant and yours to edit. It's committed to git after each reply.
- **Mail and calendar:** Google, Outlook / Microsoft 365, iCloud, Yahoo or any IMAP/CalDAV server. It reads,
  searches and drafts freely. Sending an email or inviting someone always waits for your OK.
- **Tracking and the Feed:** a background check-in reads new mail and calendar changes, keeps a list of
  what's waiting on you, and posts what's worth knowing. It messages you only when something is urgent.
- **Schedules and reminders** in your time zone.
- **A browser** it drives for you, which you can watch live and take over.
- **On the Mac:** Calendar, Reminders, Contacts, Notes, Messages (sending asks first), files, Shortcuts.
- **Spaces:** small pages and apps the assistant builds for you, which keep their state.
- **Skills, connectors (remote MCP servers) and a vault** for logins it can use without seeing them.
- **It configures itself:** ask it to change a setting, connect an account or fix a problem. It knows
  its own manual, and security-relevant changes need your passcode.

## How it works

```mermaid
flowchart LR
    iphone["iPhone app"] --> server
    mac["Mac app"] --> server
    others["Other Macs"] --> server
    server["KrewBot server<br/>(Bun + SQLite)"] --> model["Model provider<br/>(your account)"]
    server --> mail["Mail / calendar"]
    server --> web["Web, browser, connectors"]
    linkStyle 0,1,2 stroke-dasharray: 4
```

On your Wi-Fi the apps reach the server directly, over TLS with a pinned certificate. Away from home they
connect through the KrewBot relay: an end-to-end encrypted WebRTC channel whose keys both sides pin,
so the relay passes along bytes it can't read. Your
own tailnet (Tailscale) is optional.

- **One server per person** holds everything: chats, memory, accounts, settings. It runs inside the Mac app
  (Host mode) or headless in a container. Apps pair with it by scanning a QR code; away from home they
  reach it through the relay, with nothing else to install.
- **The agent runs in an engine** (Claude Agent SDK or OpenCode) with KrewBot's tools over MCP. On a Mac
  it's sandboxed by the kernel to its workspace and memory unless you turn full access on.
- **Approvals:** reading is free. Anything that leaves your machine or can't be undone (sending, paying,
  pushing, deleting) asks with one card: Allow once, Always allow (listed in Settings, with Back to Ask) or
  Don't allow. Critical changes (full access, network, the model, devices, removals, buying) are Ask-only:
  one tap, never Always.
- **Passcode:** an optional 4-digit passcode locks the apps. Approvals never ask for it.
- **Secrets** (model tokens, passwords) go to the Keychain or an encrypted store, never to the model.
- **Settings** live in one `settings.json` that you, your AI agent or the assistant can edit.
- **Moving** from your Mac to a server is a live migration the assistant runs for you.

The full design is in [docs/localmuse/design.md](docs/localmuse/design.md).

## Get started

### Download

- **Mac:** download the latest KrewBot from [krewbot.com](https://krewbot.com), open the DMG and drag
  KrewBot to Applications. The app carries its own server, so there's nothing else to run.
- **iPhone:** get KrewBot on the App Store<!-- TODO: App Store link once the listing is live -->, then scan
  the code from Devices → Add iPhone on your Mac.

On first launch the Mac app asks you to:

1. connect a model;
2. choose a passcode;
3. name your assistant.

### Build from source

For local development, or to build your own assistant on KrewBot. The easiest way: **ask your AI coding
agent** (Claude Code, Codex, Cursor, …) to set it up:

> Set up KrewBot for me by following https://github.com/krewbot-organization/localmuse/blob/main/SETUP.md

[SETUP.md](SETUP.md) is written for agents and people alike. Everything is doable from a terminal. In short:

**On a Mac: build the app** (macOS 14+, Xcode 16, [Bun](https://bun.sh) 1.3+, Go 1.24+,
[XcodeGen](https://github.com/yonaskolb/XcodeGen)):

```sh
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse/apps
xcodegen
xcodebuild -project LocalMuse.xcodeproj -scheme LocalMuseMac -configuration Release -derivedDataPath build build
cp -R build/Build/Products/Release/KrewBot.app /Applications/
open /Applications/KrewBot.app
```

An app you build yourself can't use the KrewBot relay (it serves only the published apps); reach your
assistant away from home over your own tailnet instead ([SETUP.md, "Self-built apps"](SETUP.md#self-built-apps)).

To build the iPhone app too, see [apps/README.md](apps/README.md).

<details>
<summary>Just the server, without the app</summary>

```sh
cd localmuse/server
bun install --frozen-lockfile
bun src/main.ts serve
```

Then connect a model (`krewbot secret set model-token`, see SETUP.md), set a passcode, and pair a
device with `krewbot pair`.
</details>

**On a Linux server (Docker):**

```sh
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse
docker build -f container/Dockerfile -t krewbot .
docker run -d --name krewbot --restart unless-stopped -v krewbot:/data \
  -e KREWBOT_SECRET_KEY="$(openssl rand -hex 32)" krewbot
```

Keep that secret key somewhere safe; [container/README.md](container/README.md) has the details.

## Repository

| Path | What |
| --- | --- |
| [`server/`](server/) | The server and `krewbot` CLI: Bun + TypeScript |
| [`apps/`](apps/) | The Mac and iPhone apps: SwiftUI |
| [`tailscale-helper/`](tailscale-helper/) | The embedded Tailscale node: Go, tsnet |
| [`container/`](container/) | The Docker image |
| [`protocol/`](protocol/) | Shared fixtures for the app ↔ server protocol |
| [`docs/localmuse/`](docs/localmuse/) | The design |

Three services KrewBot talks to aren't in this repository: the relay (`localmuse-relay`, for reaching
your assistant away from home), the hosted gateway (for the hosted version of KrewBot) and the telemetry
ingestor (`localmuse-telemetry`). They're run privately. The tests that need the relay skip when it isn't
checked out next to this one (`RELAY_DIR`); the server's messages to the gateway are tested against the
gateway's own signed vectors (`protocol/fixtures/cloud`).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first (and
[AGENTS.md](AGENTS.md) if an AI agent is writing the code). To report a security problem, see
[SECURITY.md](SECURITY.md).

## License

[PolyForm Noncommercial 1.0.0](LICENSE): free for personal use; business use needs a license from
THREE NINE O SEVEN LLC. Third-party notices are in [NOTICE.md](NOTICE.md).
