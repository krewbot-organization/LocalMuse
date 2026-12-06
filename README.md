<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.png">
    <img src="docs/brand/banner-light.png" width="100%" alt="KrewBot: personal intelligence you own.">
  </picture>
</p>

<h3 align="center">The open-source personal assistant that runs on your own Mac.</h3>

<p align="center">
  It handles your mail, calendar and errands, remembers what matters to you, and does work in a browser.<br>
  Your data stays on a machine you own. Use the Claude or ChatGPT plan you already pay for, or start free.
</p>

<p align="center">
  <a href="https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg"><b>Download for Mac</b></a> ·
  <a href="https://apps.apple.com/app/id6840450461"><b>iPhone app</b></a> ·
  <a href="https://discord.gg/TnPRqu6EmV">Discord</a> ·
  <a href="https://www.krewbot.com">krewbot.com</a> ·
  <a href="SETUP.md">Self-host</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/macOS-14%2B-black?logo=apple" alt="macOS 14+">
  <img src="https://img.shields.io/badge/iOS-17%2B-black?logo=apple" alt="iOS 17+">
  <a href="https://discord.gg/TnPRqu6EmV"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Join the Discord"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-chat-dark.png">
    <img src="docs/screenshots/mac-chat-light.png" width="100%" alt="KrewBot on the Mac booking dinner in the browser and waiting for your approval">
  </picture>
</p>

## Why KrewBot

**Yours, not a vendor's.** Your chats, memory, accounts and settings live on your Mac, or on an always-on
server of yours. Only what a reply needs goes to the model you choose.

**Runs on the plan you have.** Sign in with your Claude subscription or ChatGPT plan, or paste an Anthropic,
OpenAI, OpenRouter or Google Gemini key. No key at all? Start on free models through OpenCode. Switch any time
and keep your memory.

**Proactive, never reckless.** It watches your mail and calendar, keeps a list of what's waiting on you, and
messages you only when something is urgent. Reading is free; anything that leaves your machine or can't be
undone (sending, paying, deleting) waits for your OK.

**Free and open source.** Every feature, MIT-licensed. You pay only your model provider.

| | Meta Muse | Grok Bot | ChatGPT dots | Claude Duet | **KrewBot** |
|---|---|---|---|---|---|
| Where it runs | Meta's servers | A cloud computer at xAI | A cloud computer at OpenAI | A virtual machine at Anthropic | **Your Mac** |
| Where your data lives | Meta | xAI | OpenAI | Anthropic | **Your Mac and iPhone** |
| The model it runs on | Meta's | xAI's Grok | OpenAI's GPT-6 Astra | Anthropic's Opus 5.5 | **Your choice: Claude, OpenAI, Gemini and more** |
| Who can read the code | Meta | xAI | OpenAI | Anthropic | **Anyone. The source is public.** |

<sub>Based on public launch coverage as of November 2026. KrewBot is independent and not affiliated with Meta,
xAI, OpenAI or Anthropic. Product names belong to their owners.</sub>

## What it does

| | |
|---|---|
| **Mail and calendar** | Google, Outlook / Microsoft 365, iCloud, Yahoo or any IMAP/CalDAV server. It reads, searches and drafts freely; sending an email or inviting someone always waits for your OK. |
| **Memory you can read** | A wiki of plain Markdown files about you, your people and your projects, kept up to date by the assistant, yours to edit, and committed to git after each reply. |
| **Tracking and the Feed** | A background check-in reads new mail and calendar changes, keeps a list of what's waiting on you, and posts what's worth knowing. |
| **A browser it drives** | It does errands on the web while you watch live, and you can take over at any time. On a Mac it can use your own signed-in Chrome. |
| **Your Mac, too** | Calendar, Reminders, Contacts, Notes, Messages (sending asks first), files and Shortcuts. **Quick Ask** with ⌥Space from anywhere. |
| **Chats and schedules** | A main chat that is always there, plus a chat per topic, with search across all of them. Schedules and reminders in your time zone. |
| **Spaces** | Small pages and apps the assistant builds for you, which keep their state. |
| **Skills, connectors and a vault** | Add skills and remote MCP servers. Logins go in a vault the assistant can use without seeing them. |
| **It configures itself** | Ask it to change a setting, connect an account or fix a problem. It knows its own manual; security-relevant changes need your passcode. |

<table>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-chat-dark.png"><img src="docs/screenshots/iphone-chat-light.png" width="200" alt="Chat: booking dinner in the browser, waiting for approval"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-feed-dark.png"><img src="docs/screenshots/iphone-feed-light.png" width="200" alt="The Feed"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-tracking-dark.png"><img src="docs/screenshots/iphone-tracking-light.png" width="200" alt="Tracking: what's waiting on you"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-space-dark.png"><img src="docs/screenshots/iphone-space-light.png" width="200" alt="A Space the assistant built"></picture></td>
  </tr>
  <tr>
    <td align="center">Chat</td><td align="center">Feed</td><td align="center">Tracking</td><td align="center">A Space</td>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-chats-dark.png"><img src="docs/screenshots/iphone-chats-light.png" width="200" alt="All chats"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-library-dark.png"><img src="docs/screenshots/iphone-library-light.png" width="200" alt="The library"></picture></td>
    <td></td><td></td>
  </tr>
  <tr>
    <td align="center">Chats</td><td align="center">Library</td><td></td><td></td>
  </tr>
</table>

<sub>The data in these screenshots is made up (`apps/scripts/screenshots.sh` takes them from a demo server).</sub>

## Get started in three steps

You need a Mac with macOS 14 or later; the iPhone app needs iOS 17 or later.

1. **[Download KrewBot for Mac](https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg)**, open the
   DMG and drag KrewBot to Applications. It's signed and notarized, keeps itself up to date and carries its own
   server, so there's nothing else to run.
2. **Connect a model:** your Claude or ChatGPT plan, an API key, or free models with no key.
3. **Choose a passcode and name your assistant.**

Then get **[KrewBot for iPhone](https://apps.apple.com/app/id6840450461)** and scan the code from
**Devices → Add iPhone** on your Mac. Away from home, the iPhone reaches your Mac through an end-to-end
encrypted relay, with nothing else to install.

Stuck, or want to show what yours does? Come say hi on **[Discord](https://discord.gg/TnPRqu6EmV)**.

## Private by design

- **What stays on your machine:** chats, memory, accounts and settings. Secrets (model tokens, passwords) go to
  the Keychain or an encrypted store, never to the model.
- **What leaves it:** what a reply needs goes to the model provider you chose. Away from home the apps connect
  through the KrewBot relay, an end-to-end encrypted WebRTC channel whose keys both sides pin, so the relay
  passes along bytes it can't read. Your own tailnet (Tailscale) is optional. On your Wi-Fi the apps reach the
  server directly, over TLS with a pinned certificate.
- **Sharing conversations is off by default.** You can opt in under Settings → Privacy & Security → "Share
  conversations with the KrewBot team" to help improve KrewBot; off, nothing is sent. Keys, tokens and card
  numbers are masked before anything leaves even when it's on.
- **Approvals:** anything that leaves your machine or can't be undone (sending, paying, pushing, deleting)
  asks with one card: Allow once, Always allow (listed in Settings, with Back to Ask) or Don't allow. Critical
  changes (full access, network, the model, devices, removals, buying) are Ask-only: one tap, never Always.
- **Sandbox and passcode:** on a Mac the agent is sandboxed by the kernel to its workspace and memory unless
  you turn full access on. An optional 4-digit passcode locks the apps; approvals never ask for it.

<details>
<summary><b>How it works</b></summary>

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

- **One server per person** holds everything: chats, memory, accounts, settings. It runs inside the Mac app
  (Host mode) or headless in a container. Apps pair with it by scanning a QR code.
- **The agent runs in an engine** (Claude Agent SDK or OpenCode) with KrewBot's tools over MCP.
- **Settings** live in one `settings.json` that you, your AI agent or the assistant can edit.
- **Moving** from your Mac to a server is a live migration the assistant runs for you.

The full design is in [docs/localmuse/design.md](docs/localmuse/design.md).
</details>

## Self-host or build from source

**The easiest way: ask your AI coding agent** (Claude Code, Codex, Cursor, …):

> Set up KrewBot for me by following https://github.com/krewbot-organization/localmuse/blob/main/SETUP.md

[SETUP.md](SETUP.md) is written for agents and people alike, and everything is doable from a terminal.

**On a Linux server (Docker):**

```sh
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse
docker build -f container/Dockerfile -t krewbot .
docker run -d --name krewbot --restart unless-stopped -v krewbot:/data \
  -e KREWBOT_SECRET_KEY="$(openssl rand -hex 32)" krewbot
```

Keep that secret key somewhere safe; [container/README.md](container/README.md) has the details.

<details>
<summary><b>Build the Mac app</b> (macOS 14+, Xcode 16, <a href="https://bun.sh">Bun</a> 1.3+, Go 1.24+, <a href="https://github.com/yonaskolb/XcodeGen">XcodeGen</a>)</summary>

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
</details>

<details>
<summary><b>Just the server, without the app</b></summary>

```sh
cd localmuse/server
bun install --frozen-lockfile
bun src/main.ts serve
```

Then connect a model (`krewbot secret set model-token`, see SETUP.md), set a passcode, and pair a
device with `krewbot pair`.
</details>

## Repository

| Path | What |
| --- | --- |
| [`server/`](server/) | The server and `krewbot` CLI: Bun + TypeScript |
| [`apps/`](apps/) | The Mac and iPhone apps: SwiftUI |
| [`tailscale-helper/`](tailscale-helper/) | The embedded Tailscale node: Go, tsnet |
| [`container/`](container/) | The Docker image |
| [`protocol/`](protocol/) | Shared fixtures for the app ↔ server protocol |
| [`docs/localmuse/`](docs/localmuse/) | The design |

The relay (for reaching your assistant away from home) and the telemetry ingestor (for conversations you
choose to share) are run privately and aren't in this repository.

## Community and contributing

KrewBot is early and moving fast: we ship often ([CHANGELOG](CHANGELOG.md)).

- **Chat with us:** [Discord](https://discord.gg/TnPRqu6EmV)
- **Bugs and feature requests:** [Issues](https://github.com/krewbot-organization/LocalMuse/issues)
- **Code:** read [CONTRIBUTING.md](CONTRIBUTING.md) first, and [AGENTS.md](AGENTS.md) if an AI agent is writing it.
- **Security problems:** see [SECURITY.md](SECURITY.md).

If KrewBot is useful to you, **star the repo**: it helps other people find it. Watch → Custom → Releases tells
you when a new version ships.

## License

[MIT](LICENSE). Third-party notices are in [NOTICE.md](NOTICE.md). For use of our name and logo, see
[TRADEMARKS.md](TRADEMARKS.md).
