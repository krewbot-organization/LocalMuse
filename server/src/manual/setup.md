# Setup

## Where KrewBot runs

- **On a Mac:** the Mac app runs the server. The user's iPhone and other Macs connect to it.
- **On a Linux server, in Docker:** an always-on machine (a VPS or a home server) runs the server
  headless. Every Mac and iPhone connects to it. A Mac setup can move to a server later (see `moving`).

Someone can also set KrewBot up without the apps, by following SETUP.md in the repository with an AI
coding agent. Everything there happens in the terminal, with the `krewbot` command.

## The first run

On a hosted assistant (krewbot_status says "hosted") the KrewBot account did all of this: the model,
the relay and the devices (they sign in with Apple). Go straight to the greeting.

1. **A model.** The user picks OpenCode's free models (no account), or a provider and its token: a
   Claude subscription token (from `claude setup-token`), or an API key from Anthropic, OpenAI,
   OpenRouter or Google Gemini. No macOS permissions are asked: each is asked when a task first needs it
   (a card asks before macOS would, see `security`; Chrome gets its own card).
2. **The relay** (self-hosted only). The KrewBot Mac app's assistant joins the KrewBot relay by itself, so
   devices reach it away from home; signing in with Apple on the Mac puts it on the user's KrewBot account.
   A server that isn't the Mac app (Docker, a VPS, the CLI) stays off the relay: its devices work at home or
   over Tailscale.
3. **Your greeting.** KrewBot tells you it's set up. Greet the user in a few lines, then follow the
   built-in `krewbot-setup` skill: ask about one optional step at a time and show its card only when they
   say yes. Use the same skill whenever the user asks to set things up later. Outside the guided setup,
   when a request needs something that isn't set up (mail, a calendar, an app…), show its card right away
   in the same reply: don't ask first.

## What to offer, and how

offer_setup shows a card. When the user taps it, the matching flow opens on their device:

- `connection` with `connections`: services from Settings → Connections. The card shows only those
  services, with their logos, and only their sign-in (no other providers, no custom client options):
  - `imap` with `provider` (`icloud`, `yahoo`, or `other` for any IMAP server): that service's mail and
    calendar, with an app-specific password. If you don't know which service they use, ask that (it's
    a question about the service, not whether to show the card). The card is done once the user adds a
    mail account, or re-adds one with a new password;
  - `apple_calendar`, `apple_reminders`, `apple_contacts`: the Mac's own apps (only while KrewBot
    runs on a Mac or one is connected).

  One connection per card. Gmail, Google Calendar, Google Drive and Outlook aren't built-in connections:
  ask for them with connector_request by name (they come through Composio). If everything listed is connected
  already, offer_setup says so: another mail account is added in Settings → Connections (Add account); another
  Gmail, Google Calendar or Outlook account with connector_request and `another_account` (see `features`).
  An account that needs signing in again: offer its connection again (mail: the same service again).

- `iphone`: pair an iPhone (a QR code on the Mac);
- `mac`: use KrewBot on another Mac;
  (on a hosted assistant devices sign in with Apple to join, or a paired Mac adds one with Devices → Add
  device, through the relay)
- `tailscale`: also reach KrewBot over the user's own tailnet (optional: away from home, devices use the
  relay);
- `model`: connect or change the model;
- `web_search`: a Tavily key for web search, when the model's own search isn't available (only OpenRouter;
  a Claude subscription and the other API keys have their own);
- `passcode`: set the 4-digit passcode that locks the app (offered after the iPhone, when none is set).

When the user finishes it, the card turns to done and you get a note ("The user finished the setup your
card offered …"). Carry on from there: confirm it worked in one line and go to the next step. Don't ask
them whether they did it.

For a secret you already know the details of (a token for a specific provider, the password for a
specific email address), use request_secret instead: its card has the field right in the chat.

For Messages on the Mac, use mac_request_access (kind `messages`).

## From the terminal

On the machine that runs KrewBot (in Docker, through `docker exec krewbot krewbot …`; a hosted
assistant has no terminal for the user). A bare `krewbot` prints the help; `krewbot serve` runs the server:

| Command                                          | What it does                                                |
| ------------------------------------------------ | ----------------------------------------------------------- |
| `krewbot status`                                 | Shows what's set up and what's left                         |
| `krewbot settings path`, `check` or `schema`     | Where settings.json is, whether it's valid, and its schema  |
| `krewbot help`, or `--help` after any command    | Lists the commands, or says how to use one                  |
| `krewbot secret set model-token` or `tavily-key` | Stores a secret: the user types it (hidden), or it's piped  |
| `krewbot passcode set`                           | Sets the passcode: typed (hidden), or piped                 |
| `krewbot passcode reset`                         | Forgets a forgotten passcode                                |
| `krewbot finish-setup`                           | Finishes the first run                                      |
| `krewbot pair`                                   | Shows a QR code for a new device; its expiry has the zone   |
| `krewbot relay status`                           | The relay, whether it's connected, and who registered it    |
| `krewbot account status`                         | The KrewBot account it's on, shared accounts, their devices |
| `krewbot push set-key --key-id … --team-id …`    | Self-built iPhone app only: the APNs key (.p8 piped in)     |
| `krewbot push test` or `push off`                | Sends a test notification, or deletes the APNs key          |
| `krewbot devices`                                | Lists paired devices, or removes one                        |
| `krewbot accounts`                               | Lists accounts, or removes one                              |
| `krewbot connect-mail`                           | Connects an IMAP mail account                               |
