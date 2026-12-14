<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.png">
    <img src="docs/brand/banner-light.png" width="100%" alt="KrewBot: personal intelligence you own.">
  </picture>
</p>

<h1 align="center">Ask from anywhere. Your Mac gets to work.</h1>

<p align="center">
  KrewBot is a free, open-source personal AI assistant for Mac and iPhone.<br>
  It checks your calendar, uses your signed-in browser and asks before it books.<br>
  Run a model on your Mac or use your Claude or ChatGPT plan.
</p>

<p align="center">
  <a href="https://www.krewbot.com/download/mac"><strong>Download for Mac</strong></a>
  &nbsp; · &nbsp;
  <a href="https://www.krewbot.com/#phone"><strong>Try the demo</strong></a>
  &nbsp; · &nbsp;
  <a href="https://apps.apple.com/app/id6840450461">iPhone app</a>
  &nbsp; · &nbsp;
  <a href="install.md">Self-host</a>
</p>

<p align="center">
  <a href="https://github.com/krewbot-organization/LocalMuse/releases/latest"><img src="https://img.shields.io/github/v/release/krewbot-organization/LocalMuse?label=release" alt="Latest release"></a>
  <a href="https://github.com/krewbot-organization/LocalMuse/stargazers"><img src="https://img.shields.io/github/stars/krewbot-organization/LocalMuse?style=flat" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/macOS-14%2B-black?logo=apple" alt="macOS 14+">
  <img src="https://img.shields.io/badge/iOS-17%2B-black?logo=apple" alt="iOS 17+">
</p>

<p align="center">
  <a href="https://www.krewbot.com/#phone">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-chat-dark.png">
      <img src="docs/screenshots/mac-chat-light.png" width="100%" alt="KrewBot on the Mac booking dinner in the browser and waiting for your approval">
    </picture>
  </a>
</p>

<p align="center"><em>“Book dinner for two on Friday at 7:30, somewhere Italian near the office.” KrewBot finds a table,
then pauses at <b>Reserve</b> until you tap <b>Allow once</b> on your phone.</em></p>

## What it does

- **Mail and calendar.** Gmail and Outlook / Microsoft 365 (through your Composio account), iCloud, Yahoo or any
  IMAP/CalDAV server. Ask “What did I promise to send this week?” and the deadlines land in **To-do**.
  Outgoing mail and invites wait for your OK.
- **The Feed and To-do.** A background check-in reads new mail and calendar changes, keeps a list of what’s
  waiting on you and posts what’s worth knowing, like an offsite that moved.
- **A browser it drives.** It does errands on the web while you watch, and you can take over at any time.
  On a Mac it can use your own signed-in Chrome.
- **Your Mac, too.** Calendar, Reminders, Contacts, Notes, Messages (sending asks first), files and Shortcuts.
  **Quick Ask** with ⌥ Space from anywhere.
- **Schedules and background work.** “Tell me if the nonstop to Lisbon drops below $600” becomes a scheduled
  check, and you decide whether to book. Longer jobs run as workers you can watch and stop.
- **Memory you can read.** Plain Markdown files about you, your people and your projects, committed to git
  after each reply. Switch models and keep the same memory.
- **Spaces and the Library.** Small pages and apps the assistant builds for you, which keep their state.
  The Library keeps the files and images from your chats.
- **Skills, connectors and a vault.** Add skills and remote MCP servers. Logins go in a vault the assistant
  can use without seeing them.
- **It configures itself.** Ask it to change a setting, connect an account or fix a problem. It asks before
  changing security settings.

KrewBot is [MIT-licensed](LICENSE). Running a local model requires no AI subscription.
If you choose a hosted model, your provider’s pricing and data policies apply. Some free models on
OpenCode may retain or use prompts for training. [See what stays on your Mac](#private-by-design).

## Get started in three steps

New versions ship almost every day: [see what changed](CHANGELOG.md).

1. **[Download KrewBot for Mac](https://www.krewbot.com/download/mac)** (macOS 14+). Open the DMG,
   drag KrewBot to Applications and launch it. The Mac app includes the server. It runs on Apple silicon
   and Intel, every release is signed and notarized, and it updates itself.
2. **Name your assistant** or keep the suggested name.
3. **Choose a model.** Pick **Run on this Mac** on a [compatible Mac](#fully-local-the-model-runs-on-your-mac),
   sign in with Claude or ChatGPT, or use an API key from Anthropic, OpenAI, Google or OpenRouter.

**Try it right away.** Press **⌥ Space** on your Mac and ask “Find three quiet Italian restaurants near
Union Square in San Francisco. Compare them by walking time and show me the menus.”

**Taking it with you?** Install [KrewBot for iPhone](https://apps.apple.com/app/id6840450461) (iOS 17+).
On your Mac, open **Devices → Add device** and scan the code with your phone. You can also use the same
Apple ID on both devices and approve the iPhone on your Mac. Keep the Mac awake while you’re away,
or [run KrewBot on your own server](#self-host-or-build-from-source).

<table>
  <tr>
    <td><a href="https://www.krewbot.com/#phone"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-chat-dark.png"><img src="docs/screenshots/iphone-chat-light.png" width="200" alt="Chat: booking dinner in the browser, waiting for approval"></picture></a></td>
    <td><a href="https://www.krewbot.com/#phone"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-feed-dark.png"><img src="docs/screenshots/iphone-feed-light.png" width="200" alt="Feed showing a rescheduled offsite, a fare drop and a package delivery"></picture></a></td>
    <td><a href="https://www.krewbot.com/#phone"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-tracking-dark.png"><img src="docs/screenshots/iphone-tracking-light.png" width="200" alt="To-do: what's waiting on you"></picture></a></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/iphone-space-dark.png"><img src="docs/screenshots/iphone-space-light.png" width="200" alt="A Space the assistant built"></picture></td>
  </tr>
  <tr>
    <td align="center">Chat</td><td align="center">Feed</td><td align="center">To-do</td><td align="center">A Space</td>
  </tr>
</table>

<sub>The data in these screenshots is made up (`apps/scripts/screenshots.sh` takes them from a demo server).</sub>

## Fully local: the model runs on your Mac

Open **Settings → Model → Run on this Mac** on Apple silicon. **Recommended** picks a model for your
chip and memory, checks the signed list and keeps the model up to date. You’ll need internet access
for the initial download. **Advanced** lets you choose a model and context length yourself.

**Will it fit?** You need an Apple silicon Mac with 16 GB of memory or more
([the model list](https://krewbot-updates.threenineosevenllc.workers.dev/models/llm/prod/manifest.json),
December 14, 2026). We recommend 24 GB or more for faster replies. Support for 8 GB Macs is in testing
in the [1.2.22 pre-release](https://github.com/krewbot-organization/LocalMuse/releases/tag/v1.2.22).
Intel Macs can use a hosted model or a model server.

**See it in action.** In this recording, Qwen4 35B runs on a 24 GB Mac. KrewBot opens Reddit in
the browser, finds posts about KrewBot and summarizes them in a table. The Mac runs the model.
The browser still contacts Reddit. [Watch it on krewbot.com](https://www.krewbot.com/#local-demo).

<p align="center">
  <img src="docs/screenshots/qwen4-ora-reddit-demo.gif" width="100%" alt="KrewBot running Qwen4-35B-A3B-Ora-3.5bpw on a 24 GB Mac: it says hello, then searches Reddit in its browser for posts about KrewBot and sums them up in a table">
</p>

<details>
<summary><b>Which model will my Mac download?</b> See download sizes and context windows</summary>

The table shows the recommended models on December 14, 2026. Use the row for your chip if one is listed.
Downloads are disk sizes. They can exceed the amount of memory the model needs to run.

| Your Mac (Apple silicon) | What Recommended runs | Download | Context |
|---|---|---|---|
| 16 to 31 GB | Qwen4-35B-A3B-Ora-2.6bpw (one conversation at a time) | 23.4 GB | 64K |
| 32 to 35 GB | Qwen4-35B-A3B-Ora-2.6bpw (one conversation at a time) | 23.4 GB | 128K |
| 32 to 35 GB, Max chip | Inkling 2 Mini (3-bit) | 13.6 GB | 64K |
| 36 to 95 GB | Qwen4 35B (3-bit, with MTP for faster replies) | 30.3 GB | 128K |
| 36 to 47 GB, Max chip | Inkling 2 Mini (4-bit) | 16.6 GB | 64K |
| 48 to 95 GB, Max or Ultra chip | Inkling 2 Mini (4-bit) | 16.6 GB | 128K |
| 96 GB and up | Qwen3.8 Flash-Next (2-bit) on DwarfStar, which also reads images | 147.8 GB | 128K |

The local runtime uses llama.cpp or [DwarfStar](https://github.com/antirez/ds4).
To try the model in the recording, choose **Qwen4-35B-A3B-Ora-3.5bpw** under **Advanced**
on a compatible Mac with at least 24 GB. It downloads 27 GB and supports one conversation at a time
with a 64K context window.

</details>

**Already run your own model server?** Point KrewBot at any OpenAI-compatible server (Ollama, LM Studio,
llama-server, vLLM) with the `model-server` provider, from a Mac or a Linux server. See [install.md](install.md).

## Private by design

- **Storage.** Your KrewBot server stores your chats, memory and settings on your Mac or the host you choose:
  on a Mac, settings and the database in `~/Library/Application Support/KrewBot` and the assistant’s files
  and memory in `~/KrewBot`. Passwords and tokens go into Keychain or an encrypted store.
- **Model requests.** With **Run on this Mac**, your Mac processes prompts locally. With a hosted model,
  KrewBot sends the context needed for a reply to the provider you choose.
- **Online services.** Even with a local model, the browser visits websites, connected accounts sync
  with their services and searches can go to Exa or Tavily. Gmail and Outlook use your Composio account.
- **Remote access.** The published apps can connect through KrewBot’s end-to-end encrypted relay.
  On your Wi-Fi they can connect directly. You can also use your own Tailscale network.
- **Sharing.** Conversation sharing is off by default. You can opt in under **Settings → Privacy & Security**
  and choose whether to send a bug report.
- **Approvals.** Choose **Allow once** or **Don’t allow**. For eligible actions you can also choose
  **Always allow** and change it later under Settings. Purchases and other critical actions require
  a fresh approval.
- **Mac access.** The sandbox limits the assistant to its workspace and memory unless you enable full
  access. An optional passcode locks the apps.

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

## KrewBot vs Meta Muse

KrewBot is an independent, open-source alternative to Meta Muse. You choose where the assistant runs,
which model answers and where your memory lives. You can inspect the code, edit the memory files
and move the server to another machine.

[Compare KrewBot and Meta Muse](https://www.krewbot.com/compare/krewbot-vs-meta-muse) for a side-by-side look at
hosting, model choices, pricing and supported devices.

## FAQ

<details>
<summary><b>Is KrewBot made by Meta?</b></summary>

No. KrewBot is independent, and its source code is public. It isn't affiliated with Meta or Muse.
</details>

<details>
<summary><b>Will you see my files or history?</b></summary>

The KrewBot team doesn’t receive your conversations by default. You can choose to share conversations
or send a bug report. [See what your model provider and connected services receive](#private-by-design).
</details>

<details>
<summary><b>Can I run it without any KrewBot servers?</b></summary>

You can build the apps from source and connect over your own Tailscale network without the KrewBot
relay. **Run on this Mac** still uses KrewBot’s update server for its model list and downloads.
For a separate model endpoint, see the [model server setup](install.md).
</details>

<details>
<summary><b>Do I need a Mac? Does it have to stay on?</b></summary>

The Mac app hosts the assistant by default, so the Mac needs to be awake to answer your iPhone.
You can also [self-host on Linux](#self-host-or-build-from-source) and connect to that server instead.
</details>

<details>
<summary><b>Can I use it without any AI subscription or cloud model?</b></summary>

Yes. Choose [Run on this Mac](#fully-local-the-model-runs-on-your-mac) on a compatible Apple silicon Mac
or connect a model server you run yourself.
</details>

<details>
<summary><b>Is it safe to give it my email and accounts?</b></summary>

You choose which accounts to connect. Review permissions for each app and leave actions you want
to review set to **Ask**. [Read about approvals and storage](#private-by-design).
</details>

More on [krewbot.com](https://www.krewbot.com/#faq).

## Self-host or build from source

To set up KrewBot with a coding agent, paste this prompt into Claude Code, Codex or Cursor on the Mac
or server that will host it.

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

Keep that secret key somewhere safe. See the [container guide](container/README.md) for details.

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

<p align="center">
  <a href="https://discord.gg/zyvj3G8THZ"><img src="https://img.shields.io/badge/Join%20our%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="56" alt="Join our Discord"></a>
  <br>
  <sub>Get help, share what your KrewBot does, and tell us which models to bring next.</sub>
</p>

[See what shipped recently](CHANGELOG.md).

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

If KrewBot helps you, [star the repo](https://github.com/krewbot-organization/LocalMuse) so others can find it.
Choose **Watch → Custom → Releases** for release notifications.

## License

[MIT](LICENSE). Third-party notices are in [NOTICE.md](NOTICE.md). For use of our name and logo, see
[TRADEMARKS.md](TRADEMARKS.md).
