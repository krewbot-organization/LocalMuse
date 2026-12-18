<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.png">
    <img src="docs/brand/banner-light.png" width="100%" alt="KrewBot: personal intelligence you own.">
  </picture>
</p>

<h3 align="center">The open-source Meta Muse alternative that runs entirely on your Mac.</h3>

<p align="center">
  KrewBot connects your inbox, calendar and browser in one personal agent. It remembers your preferences,
  works in the background and asks for approval on your Mac or iPhone.<br>
  Run the model on Apple silicon, use your Claude or ChatGPT plan, or bring your own model server.
</p>

<p align="center">
  <a href="https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg"><b>Download for Mac</b></a> ·
  <a href="https://apps.apple.com/app/id6840450461"><b>iPhone app</b></a> ·
  <a href="https://discord.gg/zyvj3G8THZ">Discord</a> ·
  <a href="https://www.krewbot.com">krewbot.com</a> ·
  <a href="install.md">Self-host</a>
</p>

<p align="center">
  <a href="https://github.com/krewbot-organization/LocalMuse/releases/latest"><img src="https://img.shields.io/github/v/release/krewbot-organization/LocalMuse?label=release" alt="Latest GitHub release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="#quick-start-on-mac"><img src="https://img.shields.io/badge/macOS-14%2B-black?logo=apple" alt="macOS 14+"></a>
  <a href="https://apps.apple.com/app/id6840450461"><img src="https://img.shields.io/badge/iOS-17%2B-black?logo=apple" alt="iOS 17+"></a>
  <a href="#run-entirely-locally"><img src="https://img.shields.io/badge/local%20AI-Apple%20silicon-black?logo=apple" alt="Local inference on Apple silicon"></a>
  <a href="container/README.md"><img src="https://img.shields.io/badge/self--host-Docker-2496ED?logo=docker&amp;logoColor=white" alt="Self-host with Docker"></a>
</p>

<p align="center">
  <a href="https://x.com/profondob1ue/status/2132924238726418856"><img src="docs/screenshots/amazon-demo.gif" width="320" alt="From the iPhone, KrewBot fills a Whole Foods cart on Amazon, switches to penne when asked, and waits for Allow once before placing the order"></a>
  <br>
  <sub>From the iPhone, KrewBot shops Whole Foods on Amazon in the Mac's own browser, then asks before it places the order.
  Running on a Claude plan. Waits cut for length.</sub>
</p>

<p align="center">
  <a href="https://www.krewbot.com/localmuse/local-demo.mp4"><img src="docs/screenshots/reddit-demo.gif" width="100%" alt="KrewBot searches Reddit for mentions of KrewBot and summarizes the posts in a table"></a>
  <br>
  <sub>Fully local: KrewBot searches Reddit and summarizes the results. Qwen4 35B (Ora 3.5-bit) runs on a 24 GB Mac.
  Waits are sped up 8× and marked on screen.</sub>
</p>

<p align="center">
  <a href="https://github.com/krewbot-organization/LocalMuse"><img src="https://img.shields.io/github/stars/krewbot-organization/LocalMuse?style=for-the-badge&amp;logo=github&amp;logoColor=white&amp;label=Star%20on%20GitHub&amp;labelColor=24292f&amp;color=ffcf40" height="39" alt="Star KrewBot on GitHub"></a>
  <a href="https://discord.gg/zyvj3G8THZ"><img src="https://img.shields.io/badge/Join%20our%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="39" alt="Join our Discord"></a>
  <br>
  <sub>Star the repo to help others discover KrewBot. Join Discord for setup help and model recommendations.</sub>
</p>

## KrewBot vs Meta Muse

| | Meta Muse | KrewBot |
|---|---|---|
| Where the agent runs | A cloud computer managed by Meta | Your Mac or a server you control |
| Chats and memory | Meta’s cloud | On your host, with editable Markdown memory |
| Model | Muse Spark | A local model, Claude or ChatGPT plan, API key or compatible model server |
| Works without a cloud model | No | Yes, with **Run on this Mac** |
| Training on chats | Enabled by default for secure VM users, with an opt-out | KrewBot trains no models. External providers have their own policies. |
| Price | Free tier, with $20 and $100 monthly plans at launch | Free under MIT. Local inference needs no subscription. Provider or hosting fees may apply. |
| Clients | iPhone, Android, web and WhatsApp | Mac and iPhone |
| Source | Closed | [MIT](LICENSE) |

<sub>Muse facts from [Meta](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/), the
[Meta Help Center](https://www.meta.com/help/artificial-intelligence/2225571704857152/) and
[TechCrunch](https://techcrunch.com/2026/09/08/meta-debuts-its-muse-ai-agent-will-consumers-trust-it/). See the full comparison at [KrewBot vs Meta Muse](https://www.krewbot.com/compare/krewbot-vs-meta-muse).
KrewBot is independent and not affiliated with Meta.</sub>

## What's new

Highlights through **v1.2.22** · [Full changelog](CHANGELOG.md)

- **8 GB Macs** can run a small model with a 32K context when the signed list includes a compatible pick.
- **Model selection** now filters out models that exceed your Mac’s memory budget.
- **Faster handoff to chat.** When you send a message, KrewBot interrupts local background calls that are still processing their prompts.
- **More local runtimes.** KrewBot supports MLX through lamq, and DwarfStar can process images with a compatible vision encoder.
- **Docker setup** shows the Tailscale sign-in link and explains when the server’s addresses can’t be used for pairing.

## Quick start on Mac

The Mac app requires macOS 14 or later. The optional iPhone app requires iOS 17 or later.

1. **[Download KrewBot for Mac](https://krewbot-updates.threenineosevenllc.workers.dev/prod/KrewBot.dmg)**, open the
   DMG and drag KrewBot to Applications. It's signed and notarized, keeps itself up to date and carries its own
   server, so there's nothing else to run.
2. **Name your assistant.** Keep the name it suggests or pick your own.
3. **Choose how to run the model.** Use your Claude or ChatGPT plan, an API key, free models with no key, or **Run on this Mac**.

Then get **[KrewBot for iPhone](https://apps.apple.com/app/id6840450461)** and scan the code from
**Devices → Add device** on your Mac, or sign in with the same Apple ID on both and approve the iPhone from the
Mac. Away from home, the iPhone reaches your Mac through an end-to-end encrypted relay, with nothing else to
install. A passcode that locks the apps is optional (Settings → Privacy & Security).

## The agent

> Find the flight confirmation in my inbox, check whether it overlaps with a meeting and draft a note to the organizer.

KrewBot can follow that request across mail and calendar, then show you the draft before sending it.
Connect Gmail or Microsoft 365 through your Composio account, or use iCloud, Yahoo or an IMAP/CalDAV server.

- **Memory.** KrewBot keeps a Markdown wiki about your projects, preferences and contacts. Edit the files directly or review the Git history after a reply.
- **Feed and To-do.** Background checks pick up new mail and calendar changes, flag deadlines and track what needs a response.
- **Chats and schedules.** Search across your main chat and topic chats. Schedule reminders in your time zone and monitor or stop longer jobs in background workers.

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

## Computer use

On Mac, KrewBot can use your signed-in Chrome sessions. Watch the browser beside the chat, switch between
tabs or take over to complete a step yourself. Press **⌥Space** to open Quick Ask from another app.

KrewBot also works with Calendar, Reminders, Contacts, Notes, Messages, files and Shortcuts.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-chat-dark.png">
    <img src="docs/screenshots/mac-chat-light.png" width="100%" alt="KrewBot on the Mac booking dinner in the browser and waiting for your approval">
  </picture>
</p>

## Models

Switch models without moving your chats or rebuilding your memory.

| If you have… | Choose |
|---|---|
| An Apple silicon Mac | [Run on this Mac](#fully-local-the-model-runs-on-your-mac) for local inference without an AI account |
| A Claude or ChatGPT subscription | Sign in with your existing plan |
| An API key | Anthropic, OpenAI, Google Gemini or OpenRouter |
| An OpenAI-compatible endpoint | Use `model-server` with Ollama, LM Studio, llama-server or vLLM on Mac or Linux. See [install.md](install.md). |
| No key or subscription | OpenCode’s free hosted models. Check the provider’s retention and training policies before sending private data. |

<a id="fully-local-the-model-runs-on-your-mac"></a>

## Run entirely locally

Open **Settings → Model → Run on this Mac**. The first download needs internet access. Once installed,
the model processes prompts on your Mac. Browsing, syncing mail and calling external tools still use the network.

**Recommended** picks a model and context for your chip and memory. It downloads updates in the background
and switches after ten idle minutes. **Advanced** lets you choose a compatible model and context yourself.
KrewBot supports llama.cpp, [DwarfStar](https://github.com/antirez/ds4) and lamq (MLX).

### Which model fits my Mac?

Check **Apple menu → About This Mac**. Use the highest memory tier your Mac meets.
If your chip has a separate entry, use that model. For split models, the model name links to part 1.

| Memory tier | Recommended model on Hugging Face | Engine |
|---|---|---|
| **8 GB** | [Nanbeige4.3 3B Q4_K_M](https://huggingface.co/Nanbeige/Nanbeige4.3-3B-GGUF/blob/main/Nanbeige4.3-3B-Q4_K_M.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **16 GB** | [Qwen4 35B A3B Ora 2.6 bpw](https://huggingface.co/oracomputing/Qwen4-35B-A3B-Ora-GGUF/blob/main/Qwen4-35B-A3B-Ora-2.6bpw-00001-of-00002.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **18 GB** | [Qwen4 35B A3B Ora 2.6 bpw](https://huggingface.co/oracomputing/Qwen4-35B-A3B-Ora-GGUF/blob/main/Qwen4-35B-A3B-Ora-2.6bpw-00001-of-00002.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **24 GB** | [Qwen4 35B A3B Ora 2.6 bpw](https://huggingface.co/oracomputing/Qwen4-35B-A3B-Ora-GGUF/blob/main/Qwen4-35B-A3B-Ora-2.6bpw-00001-of-00002.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **32 GB** | [Qwen4 35B A3B Ora 2.6 bpw](https://huggingface.co/oracomputing/Qwen4-35B-A3B-Ora-GGUF/blob/main/Qwen4-35B-A3B-Ora-2.6bpw-00001-of-00002.gguf)<br>Max — [Inkling 2 Mini UD-Q3_K_XL](https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/blob/main/Inkling-2-Mini-UD-Q3_K_XL.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **36 GB** | [Qwen4 35B A3B UD-IQ3_XXS](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/blob/main/UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf)<br>Max — [Inkling 2 Mini UD-Q4_K_M](https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/blob/main/Inkling-2-Mini-UD-Q4_K_M.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **48 GB** | [Qwen4 35B A3B UD-IQ3_XXS](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/blob/main/UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf)<br>Max / Ultra — [Inkling 2 Mini UD-Q4_K_M](https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/blob/main/Inkling-2-Mini-UD-Q4_K_M.gguf) | [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| **96 GB** | [Qwen3.8 Flash-Next Q2](https://huggingface.co/antirez/qwen3.8-flash-next-gguf/blob/d600fe1a43d2e1cdcadb85144ce3142f66f9eefe/Qwen3.8-Flash-Next-Q2.gguf) | [DwarfStar](https://github.com/antirez/ds4) |

Local inference requires Apple silicon. Expect slower replies below 24 GB. The 8 GB configuration
doesn’t support shell access or background workers.

The [signed list](docs/releasing.md) updates between releases. Check **Settings → Model** for the current pick.

**How we pick models.** Our internal benchmarks exercise tool calls, multi-step errands and two simultaneous
chats. We weigh responsiveness against the memory macOS and Chrome need, then choose a model for each chip
and memory tier.

## Extensibility

- **Skills** teach the agent repeatable workflows. Remote **MCP servers** add tools and connectors.
- **Spaces** are small pages and apps KrewBot builds for you. They retain state between visits. The **Library** stores files and images from chats.
- **Vault** entries let KrewBot use saved logins without exposing passwords to the model.
- **Configuration** lives in `settings.json`. Edit it directly, use the CLI or ask KrewBot to change a setting using its [manual](server/src/manual/).

## Privacy and security

**Your host stores the data.** Chats, memory, accounts and settings live on the Mac or Linux server running
KrewBot. Credentials go into Keychain or an encrypted store. The optional four-digit passcode locks the apps.

**Your model choice determines where prompts go.** Local inference keeps model requests on your Mac.
A hosted model receives the context needed for a reply. Websites receive browser requests, connected apps
receive the data needed for their actions, and searches can go to your provider, Exa or Tavily.

**You control permissions.** Review an action on Mac or iPhone. Where available, choose **Allow once**,
**Always allow** or **Don’t allow**. Revoke a standing permission with **Back to Ask** in Settings.
Purchases, full access and other critical changes require a fresh approval. On Mac, the agent runs in a
sandbox unless you enable full access. The Docker deployment uses the container boundary and approval rules.

**Conversation sharing is off by default.** Enable it under **Settings → Privacy & Security** to share
conversations with the KrewBot team. KrewBot masks sensitive fields such as keys, card numbers and email
addresses before sharing. You can also submit a bug report separately.

## Infrastructure and self-hosting

The Mac app includes the server. Keep that Mac awake for remote access, or run the server in Docker on
an always-on Linux host. The assistant can also migrate an existing Mac installation to a server.

On Wi-Fi the apps connect directly over TLS with a pinned certificate. Away from home, published apps
can use the end-to-end encrypted WebRTC relay. Self-built apps and Docker hosts use your own Tailscale
network for remote access.

<details>
<summary><b>How it works</b></summary>

```mermaid
flowchart LR
    iphone["iPhone app"] --> server
    mac["Mac app"] --> server
    others["Other Macs"] --> server
    server["KrewBot server<br/>(Bun + SQLite)"] --> model["Model provider<br/>(your account)"]
    server --> localmodel["Or a model on your Mac<br/>(llama.cpp, lamq or DwarfStar)"]
    server --> mail["Mail / calendar"]
    server --> web["Web, browser, connectors"]
    linkStyle 0,1,2 stroke-dasharray: 4
```

- **One server per person** holds everything: chats, memory, accounts, settings. It runs inside the Mac app
  (Host mode) or headless in a container.
- **The agent runs in an engine** (Claude Agent SDK or OpenCode) with KrewBot's tools over MCP.
- **Settings** live in one `settings.json` that you, your AI agent or the assistant can edit.

The full design is in [docs/localmuse/design.md](docs/localmuse/design.md).
</details>

### Self-host or build from source

**Setup with a coding agent.** Paste this prompt into Claude Code, Codex, Cursor, or
any coding agent on the Mac or server that should run KrewBot:

```text
Read https://raw.githubusercontent.com/krewbot-organization/LocalMuse/main/install.md and follow it to
install and set up KrewBot for me. Ask me at the choices it marks Ask.
```

[install.md](install.md) is written for agents and people alike, and everything is doable from a terminal.

**Linux with Docker**

```sh
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse
docker build -f container/Dockerfile -t krewbot .
export KREWBOT_SECRET_KEY="$(openssl rand -hex 32)"
docker run -d --name krewbot --restart unless-stopped -v krewbot:/data \
  -e KREWBOT_SECRET_KEY krewbot
docker logs -f krewbot
```

Save `KREWBOT_SECRET_KEY` securely before closing the shell. Reuse it when recreating the container
with the same volume. Open the Tailscale login link in the logs, then scan the pairing code.
See [container/README.md](container/README.md) for deployment and recovery details.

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
git clone https://github.com/krewbot-organization/localmuse.git && cd localmuse/server
bun install --frozen-lockfile
bun src/main.ts serve
```

Then, with `bun src/main.ts` in place of `krewbot`, connect a model (`krewbot secret set model-token`, see
install.md) and pair a device with `krewbot pair`. A server run this way isn't on the KrewBot relay, so it pairs
only once it's on your tailnet ([install.md, "Self-built apps"](install.md#self-built-apps)).
</details>

## FAQ

<details>
<summary><b>Do I need a Mac or an AI subscription?</b></summary>

The native Mac app can host both the agent and a [local model](#fully-local-the-model-runs-on-your-mac)
without a subscription. You can also pair an iPhone with a self-hosted Linux server and point it at
an OpenAI-compatible model server.
</details>

<details>
<summary><b>Can I run without KrewBot services?</b></summary>

Self-built clients can reach your host over Tailscale without the KrewBot relay. **Run on this Mac**
still fetches the signed list and downloads from the update service. To supply the model yourself,
configure `model-server` instead.
</details>

<details>
<summary><b>Is KrewBot made by Meta?</b></summary>

KrewBot is independent and has no affiliation with Meta or Muse.
</details>

More on [krewbot.com](https://www.krewbot.com/#faq).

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

Follow new releases in the [changelog](CHANGELOG.md).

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

If KrewBot helps you, **[⭐ star the repo](https://github.com/krewbot-organization/LocalMuse/stargazers)** to help others find it.
Choose **Watch → Custom → Releases** for release notifications.

## License

[MIT](LICENSE). Third-party notices are in [NOTICE.md](NOTICE.md). For use of our name and logo, see
[TRADEMARKS.md](TRADEMARKS.md).
