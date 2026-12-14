<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.png">
    <img src="docs/brand/banner-light.png" width="100%" alt="KrewBot: personal intelligence you own.">
  </picture>
</p>

<h3 align="center">The open-source Meta Muse alternative that lives on your Mac.</h3>

<p align="center">
  From your own Mac, KrewBot handles your email, calendar, flights and errands. Everything it learns stays with you.<br>
  Free and MIT-licensed. Run it <b>fully local</b>, with an open model on your own Mac, or on the Claude or ChatGPT plan you already have.
</p>

<p align="center">
  <a href="https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg"><b>Download for Mac</b></a> ·
  <a href="https://apps.apple.com/app/id6840450461"><b>iPhone app</b></a> ·
  <a href="https://discord.gg/zyvj3G8THZ">Discord</a> ·
  <a href="https://www.krewbot.com">krewbot.com</a> ·
  <a href="install.md">Self-host</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/macOS-14%2B-black?logo=apple" alt="macOS 14+">
  <img src="https://img.shields.io/badge/iOS-17%2B-black?logo=apple" alt="iOS 17+">
</p>

<p align="center">
  <a href="https://discord.gg/zyvj3G8THZ"><img src="https://img.shields.io/badge/Join%20our%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="56" alt="Join our Discord"></a>
  <br>
  <sub>Get help, share what your KrewBot does, and tell us which models to bring next.</sub>
</p>

> [!NOTE]
> **🆕 New: Qwen4-35B-A3B-Ora-3.5bpw now runs on 24 GB Macs, fully local.** A 35B model, compressed to 3.5 bits per
> weight, that fits a 24 GB Mac: about 60 tokens a second on an M5 Pro, with a 64K context, and smart enough to drive
> the browser on its own. Pick it in **Settings → Model → Run on this Mac → Advanced** (KrewBot 1.2.13 or later).
> Below, it searches Reddit for posts about KrewBot and sums them up in a table, with nothing leaving the Mac.
>
> ⭐ **Like it? [Star the repo](https://github.com/krewbot-organization/LocalMuse/stargazers)**: every star helps
> other people find a private assistant that runs on their own Mac, and tells us which models to bring next.

<p align="center">
  <img src="docs/screenshots/qwen4-ora-reddit-demo.gif" width="100%" alt="KrewBot running Qwen4-35B-A3B-Ora-3.5bpw on a 24 GB Mac: it says hello, then searches Reddit in its browser for posts about KrewBot and sums them up in a table">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-chat-dark.png">
    <img src="docs/screenshots/mac-chat-light.png" width="100%" alt="KrewBot on the Mac booking dinner in the browser and waiting for your approval">
  </picture>
</p>

## KrewBot vs Meta Muse

**Keep the assistant, take back your data.** Muse runs in Meta's cloud, and so does everything it learns about
you. KrewBot does the same kind of work from your own Mac.

| | Meta Muse | **KrewBot** |
|---|---|---|
| Where it runs | A cloud computer Meta runs for you | **Your Mac, or your own server** |
| Where your memory and chats live | Meta's cloud | **Your Mac, as files you can read and edit** |
| The model it runs on | Muse Spark, Meta's model | **Your choice: your Claude or ChatGPT plan, an Anthropic, OpenAI, Google or OpenRouter key, or an open model running on your Mac** |
| Can it run with no cloud model? | No | **Yes: an open model running on your Mac, chats never leave it** |
| Training on your chats | On by default | **KrewBot trains no models** |
| Price | Free tier, then $20 or $100 a month | **Free. You pay only your AI provider, or nothing with a model on your Mac** |
| Where you use it | iPhone, Android, the web and WhatsApp | **Mac and iPhone** |
| Source code | Closed | **Open source (MIT)** |

<sub>Muse facts from [Meta](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/), the
[Meta Help Center](https://www.meta.com/help/artificial-intelligence/2225571704857152/) and
[TechCrunch](https://techcrunch.com/2026/09/08/meta-debuts-its-muse-ai-agent-will-consumers-trust-it/), checked
November 2026. The full comparison: [KrewBot vs Meta Muse](https://www.krewbot.com/compare/krewbot-vs-meta-muse).
KrewBot is independent and not affiliated with Meta.</sub>

## Why KrewBot

**Fully local, if you want it.** The model can run on your Mac too, so your chats never reach an AI company.
[More below](#fully-local-the-model-runs-on-your-mac).

**A proactive companion that knows its boundaries.** It reads new mail and calendar changes in the background
and flags the deadline before it slips. Sending, paying, booking and deleting wait for your OK, on your Mac or
your iPhone.

**Runs on the plan you have.** Sign in with your Claude or ChatGPT plan, or paste a key for Anthropic, OpenAI,
Gemini or OpenRouter. Hit a limit? Switch providers and keep your memory. You can also start on OpenCode's free
models (some may keep or train on your prompts, so check before using them for anything private).

**Works in your own Chrome.** Already signed in where you are. Watch it book, compare and fill forms, and take
over any time.

**Source code you can read.** Every line that touches your data is public, under the MIT license. Read it, run
it and change it.

**$0, with every feature.** You pay only your model provider, on the plan you already have, or nothing at all
when the model runs on your Mac.

## Fully local: the model runs on your Mac

Pick **Run on this Mac** and KrewBot runs an open-weights model on your Mac with llama.cpp, or with
[DwarfStar](https://github.com/antirez/ds4) on Macs with 96 GB or more. The model, your
conversations and your memory all stay on your machine. There is no AI account, no API key, no monthly bill, and no
model provider reading your chats.

- **Tested, not just listed.** We run each model on KrewBot's own work (tool calls, multi-step errands, two chats
  at once) and pick, for each Mac's memory and chip, the strongest one that stays responsive and still leaves room
  for macOS and Chrome.
- **Recommended keeps it current.** KrewBot downloads the pick for your Mac, checks it against a signed list, and
  swaps in a better one in the background when we publish it.
- **Advanced** lets you choose any listed model and its context length yourself. New there: **Qwen4-35B-A3B-Ora-3.5bpw**
  (27.0 GB download, 64K context), Qwen4 35B compressed to fit a **24 GB Mac**, one conversation at a time.

| Your Mac (Apple silicon) | What Recommended runs | Download | Context |
|---|---|---|---|
| 16 to 31 GB | Qwen4-35B-A3B-Ora-2.6bpw (one conversation at a time) | 23.4 GB | 64K |
| 32 to 35 GB | Qwen4-35B-A3B-Ora-2.6bpw (one conversation at a time) | 23.4 GB | 128K |
| 32 to 35 GB, Max chip | Inkling 2 Mini (3-bit) | 13.6 GB | 64K |
| 36 to 95 GB | Qwen4 35B (3-bit, with MTP for faster replies) | 28.7 GB | 128K |
| 36 to 47 GB, Max chip | Inkling 2 Mini (4-bit) | 16.6 GB | 64K |
| 48 to 95 GB, Max or Ultra chip | Inkling 2 Mini (4-bit) | 16.6 GB | 128K |
| 96 GB and up | Qwen3.8 Flash-Next (2-bit) on DwarfStar, which also reads images | 147.8 GB | 128K |

<sub>The list as of v1.2.21. KrewBot reads the current one from its update server, so picks improve without an app
update. Inkling only answers fast enough on Max and Ultra chips, so other chips get Qwen4. Part of each Qwen4
download stays in regular memory instead of the GPU's share; on 16 GB Macs, so does part of the model itself.
Intel Macs and Macs with less than 16 GB can't run a model yet.</sub>

**What still leaves your Mac**, and only when you use it: syncing mail and calendar with your own accounts, apps
you connect through Composio, web searches (Exa or Tavily), the sites its browser visits, and the model list and
download themselves.

**Already run your own model server?** Point KrewBot at any OpenAI-compatible server (Ollama, LM Studio,
llama-server, vLLM) with the `model-server` provider, from a Mac or a Linux server. See [install.md](install.md).

## What it does

| | |
|---|---|
| **Mail and calendar** | Gmail and Outlook / Microsoft 365 (through your Composio account), iCloud, Yahoo or any IMAP/CalDAV server. It reads, searches and drafts freely; sending an email or inviting someone always waits for your OK. |
| **Memory you can read** | A wiki of plain Markdown files about you, your people and your projects, kept up to date by the assistant, yours to edit, and committed to git after each reply. |
| **Tracking and the Feed** | A background check-in reads new mail and calendar changes, keeps a list of what's waiting on you, and posts what's worth knowing. |
| **A browser it drives** | It does errands on the web while you watch live, and you can take over at any time. On a Mac it can use your own signed-in Chrome, and the browser opens beside the chat. |
| **Your Mac, too** | Calendar, Reminders, Contacts, Notes, Messages (sending asks first), files and Shortcuts. **Quick Ask** with ⌥Space from anywhere. |
| **Chats and schedules** | A main chat that is always there, plus a chat per topic, with search across all of them. Longer jobs run as background workers you can watch and stop. Schedules and reminders in your time zone. |
| **Spaces and the Library** | Small pages and apps the assistant builds for you, which keep their state. The Library keeps the files and images from your chats. |
| **Skills, connectors and a vault** | Add skills and remote MCP servers. Logins go in a vault the assistant can use without seeing them. |
| **A model on your Mac** | **Run on this Mac**: a tested open model, picked for your chip and memory and kept up to date, so your conversations stay on the Mac. Apple silicon, 16 GB or more ([details](#fully-local-the-model-runs-on-your-mac)). |
| **It configures itself** | Ask it to change a setting, connect an account or fix a problem. It knows its own manual; security-relevant changes always ask you first. |
| **Alpha features, if you want them** | Turn them on in Settings → Alpha features: **Friends** (your assistant plans with friends' assistants, sharing only what you choose), **Voice calls** and **Ideas** (things it offers to build or do for you). |

<table>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-chat-dark.png"><img src="docs/screenshots/iphone-chat-light.png" width="200" alt="Chat: booking dinner in the browser, waiting for approval"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-feed-dark.png"><img src="docs/screenshots/iphone-feed-light.png" width="200" alt="The Feed"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-tracking-dark.png"><img src="docs/screenshots/iphone-tracking-light.png" width="200" alt="To-do: what's waiting on you"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-space-dark.png"><img src="docs/screenshots/iphone-space-light.png" width="200" alt="A Space the assistant built"></picture></td>
  </tr>
  <tr>
    <td align="center">Chat</td><td align="center">Feed</td><td align="center">To-do</td><td align="center">A Space</td>
  </tr>
</table>

<sub>The data in these screenshots is made up (`apps/scripts/screenshots.sh` takes them from a demo server).</sub>

## Get started in three steps

You need a Mac with macOS 14 or later; the iPhone app needs iOS 17 or later.

1. **[Download KrewBot for Mac](https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg)**, open the
   DMG and drag KrewBot to Applications. It's signed and notarized, keeps itself up to date and carries its own
   server, so there's nothing else to run.
2. **Name your assistant:** keep the name it suggests or pick your own.
3. **Connect a model:** your Claude or ChatGPT plan, an API key, free models with no key, or **Run on this Mac**.

Then get **[KrewBot for iPhone](https://apps.apple.com/app/id6840450461)** and scan the code from
**Devices → Add device** on your Mac, or sign in with the same Apple ID on both and approve the iPhone from the
Mac. Away from home, the iPhone reaches your Mac through an end-to-end encrypted relay, with nothing else to
install. A passcode that locks the apps is optional (Settings → Privacy & Security).

Stuck, or want to show what yours does? Come say hi on **[Discord](https://discord.gg/zyvj3G8THZ)**.

## Private by design

- **What stays on your machine:** chats, memory, accounts and settings. Secrets (model tokens, passwords) go to
  the Keychain or an encrypted store, never to the model.
- **What leaves it:** what a reply needs goes to the model provider you chose. With **Run on this Mac** there is no
  provider: your conversations never leave the Mac. Apps you connect, like Gmail or Outlook, are reached through
  your own Composio account, and web searches go through your model provider's own search, or Exa or Tavily.
  Away from home the apps connect through the KrewBot relay, an end-to-end encrypted WebRTC channel whose keys
  both sides pin, so the relay passes along bytes it can't read. Your own tailnet (Tailscale) is optional. On your Wi-Fi the apps reach the
  server directly, over TLS with a pinned certificate.
- **Sharing conversations is off by default.** You can opt in under Settings → Privacy & Security → "Share
  conversations with the KrewBot team" to help improve KrewBot; off, nothing is sent. Keys, tokens and card
  numbers, and personal details like names, emails and phone numbers, are masked before anything leaves even
  when it's on.
- **Approvals:** anything that leaves your machine or can't be undone (sending, paying, pushing, deleting)
  asks with one card: Allow once, Always allow (listed in Settings, with Back to Ask) or Don't allow. Critical
  changes (full access, network, the model, devices, removals, buying) are Ask-only: one tap, never Always.
  Once it has read something from outside (a web page, an email), a link that would carry data to a site you
  didn't name asks first.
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
    server --> localmodel["Or a model on your Mac<br/>(llama.cpp or DwarfStar)"]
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

## FAQ

<details>
<summary><b>Is KrewBot made by Meta?</b></summary>

No. KrewBot is independent, and its source code is public. It isn't affiliated with Meta or Muse.
</details>

<details>
<summary><b>Will you see my files or history?</b></summary>

No. Your memory, chats, files and passwords stay on your Mac. We only receive conversations if you turn on
sharing in Settings, or a bug report you choose to send.
</details>

<details>
<summary><b>Can I run it without any KrewBot servers?</b></summary>

Yes. Build KrewBot from source and it never touches the KrewBot relay: reach it away from home over your own
Tailscale network instead. A KrewBot account is optional, and you can run it on your own server in Docker.
Only **Run on this Mac** still reads its list of tested models, and the models, from KrewBot's update server.
</details>

<details>
<summary><b>Do I need a Mac? Does it have to stay on?</b></summary>

Yes, your Mac runs KrewBot and the iPhone app connects to it from anywhere. It needs to be on while you want to
reach it, or connect KrewBot to your own server and it keeps running when your Mac sleeps.
</details>

<details>
<summary><b>Can I use it without any AI subscription or cloud model?</b></summary>

Yes. Choose **Run on this Mac** under Settings → Model and KrewBot runs an open model on your Mac, so your
conversations never leave it. You need Apple silicon with 16 GB of memory or more; see
[Fully local](#fully-local-the-model-runs-on-your-mac) for which model your Mac gets.
</details>

<details>
<summary><b>Is it safe to give it my email and accounts?</b></summary>

You approve each connection and choose what KrewBot may do in each app: allow, ask first, or deny. Passwords
and keys stay in your Mac's Keychain, and anything that sends, pays or deletes waits for your OK.
</details>

More on [krewbot.com](https://www.krewbot.com/#faq).

## Self-host or build from source

**The easiest way: let your coding agent do it.** Paste this prompt into Claude Code, Codex, Cursor, or
any coding agent on the Mac or server that should run KrewBot:

```text
Read https://raw.githubusercontent.com/krewbot-organization/LocalMuse/main/install.md and follow it to
install and set up KrewBot for me. Ask me at the choices it marks Ask.
```

[install.md](install.md) is written for agents and people alike, and everything is doable from a terminal.

**On a Linux server (Docker):**

```sh
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse
docker build -f container/Dockerfile -t krewbot .
docker run -d --name krewbot --restart unless-stopped -v krewbot:/data \
  -e KREWBOT_SECRET_KEY="$(openssl rand -hex 32)" krewbot
```

Keep that secret key somewhere safe; [container/README.md](container/README.md) has the details.

<details>
<summary><b>Build the Mac app</b> (macOS 15+, Xcode 16.4+, <a href="https://bun.sh">Bun</a> 1.4.4+, Go 1.27+, <a href="https://github.com/yonaskolb/XcodeGen">XcodeGen</a>, cmake and ninja)</summary>

```sh
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse/apps
scripts/build-libdatachannel.sh   # once: the WebRTC library the app links
xcodegen
xcodebuild -project LocalMuse.xcodeproj -scheme LocalMuseMac -configuration Release -derivedDataPath build build
cp -R build/Build/Products/Release/KrewBot.app /Applications/
open /Applications/KrewBot.app
```

An app you build yourself can't use the KrewBot relay (it serves only the published apps); reach your
assistant away from home over your own tailnet instead ([install.md, "Self-built apps"](install.md#self-built-apps)).
To build the iPhone app too, see [apps/README.md](apps/README.md).
</details>

<details>
<summary><b>Just the server, without the app</b></summary>

```sh
cd localmuse/server
bun install --frozen-lockfile
bun src/main.ts serve
```

Then, with `bun src/main.ts` in place of `krewbot`, connect a model (`krewbot secret set model-token`, see
install.md) and pair a device with `krewbot pair`. A server run this way isn't on the KrewBot relay, so it pairs
only once it's on your tailnet ([install.md, "Self-built apps"](install.md#self-built-apps)).
</details>

## Repository

| Path | What |
| --- | --- |
| [`server/`](server/) | The server and `krewbot` CLI: Bun + TypeScript |
| [`apps/`](apps/) | The Mac and iPhone apps: SwiftUI |
| [`tailscale-helper/`](tailscale-helper/) | The embedded Tailscale node: Go, tsnet |
| [`container/`](container/) | The Docker image |
| [`protocol/`](protocol/) | The app ↔ server protocol and its shared fixtures |
| [`updates/`](updates/) | The update server: Mac app updates and the downloads for **Run on this Mac** |
| [`docs/localmuse/`](docs/localmuse/) | The design |

The relay (for reaching your assistant away from home) and the telemetry ingestor (for conversations you
choose to share) are run privately and aren't in this repository.

## Community and contributing

KrewBot is early and moving fast: we ship often ([CHANGELOG](CHANGELOG.md)).

- **Chat with us:** [Discord](https://discord.gg/zyvj3G8THZ)
- **Bugs and feature requests:** [Issues](https://github.com/krewbot-organization/LocalMuse/issues)
- **Want to help?** Start with an issue labelled
  [good first issue](https://github.com/krewbot-organization/LocalMuse/labels/good%20first%20issue) or
  [help wanted](https://github.com/krewbot-organization/LocalMuse/labels/help%20wanted), and comment on it to
  claim it. Not all of them need code: translations, self-host guides and benchmarks are welcome too.
- **Code:** read [CONTRIBUTING.md](CONTRIBUTING.md) first, and [AGENTS.md](AGENTS.md) if an AI agent is writing it.
- **Security problems:** see [SECURITY.md](SECURITY.md).

### Contributors

Thanks to everyone who has helped build KrewBot:

<a href="https://github.com/krewbot-organization/LocalMuse/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=krewbot-organization/LocalMuse" alt="KrewBot contributors">
</a>

If KrewBot is useful to you, **[⭐ star the repo](https://github.com/krewbot-organization/LocalMuse/stargazers)**:
it's free, takes one click, and it's the main way other people find KrewBot. Stars also tell us what to build next. Watch → Custom → Releases tells
you when a new version ships.

## License

[MIT](LICENSE). Third-party notices are in [NOTICE.md](NOTICE.md). For use of our name and logo, see
[TRADEMARKS.md](TRADEMARKS.md).
