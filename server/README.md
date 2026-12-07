# KrewBot server

Bun + TypeScript. All business logic lives here; the Mac and iPhone apps are thin clients (design §2).

```sh
bun install
bun run src/main.ts serve        # start (Mac data dirs, Keychain secrets)
bun run src/main.ts pair         # print a pairing link for a new device
bun run src/main.ts devices      # list devices (rm <id> to remove)
bun run src/main.ts status       # what's set up and what's left (all commands: install.md)
bun run test                     # unit + end-to-end tests, in parallel, slowest files first (test/timings.json)
bun run test:timings             # the same, and refresh test/timings.json
KREWBOT_LIVE_TOKEN_FILE=… bun test test/live   # opt-in, real Anthropic API
```

## Layout

| Folder                                                        | What                                                                                                                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol/`                                                   | Wire types (TypeBox): models, RPC methods, events. Fixtures in `/protocol/fixtures`.                                                                                                   |
| `app.ts`                                                      | Composition root: builds and wires every service, starts the listeners.                                                                                                                |
| `http/`, `rpc/`                                               | Listeners (internal / LAN TLS / tailnet), WebSocket JSON-RPC, pairing and attachment routes.                                                                                           |
| `chats/`, `devices/`, `attachments/`, `settings/`, `secrets/` | Storage services (SQLite, Keychain/file).                                                                                                                                              |
| `runtime/`                                                    | The engine-neutral model runtime interface, the Claude engine, the model key proxy.                                                                                                    |
| `turns/`                                                      | The turn runner: queues turns per chat, streams into message parts, routes tool calls through the guard.                                                                               |
| `permissions/`, `approvals/`                                  | The neutral policy, shell parser, guard, sandbox profiles; non-blocking approvals.                                                                                                     |
| `mcp/`                                                        | Our MCP endpoint and its tools: chat search, schedules, tracking, Feed, mail and calendar, web search, browser, Mac, vault, connectors, skills, Spaces, Tailscale, setup and transfer. |
| `browser/`                                                    | The Playwright browsers: actions and approval rules, the live view, login and cookie-import cards.                                                                                     |
| `mac/`                                                        | The bridge that runs Mac tools in the Mac app over its socket.                                                                                                                         |
| `connectors/`                                                 | Remote MCP connectors (OAuth).                                                                                                                                                         |
| `google/`, `microsoft/`, `mail/`                              | Mail and calendar accounts: Google APIs, Microsoft Graph, IMAP/SMTP + CalDAV, behind one router.                                                                                       |
| `spaces/`                                                     | Spaces: self-contained pages the agent builds, with their saved state.                                                                                                                 |
| `migration/`                                                  | Live migration from a Mac to a server over SSH (source and target sides).                                                                                                              |
| `vault/`, `skills/`, `library/`                               | Saved secrets and logins, skills, the files library.                                                                                                                                   |
| `schedules/`, `tracking/`, `checkin/`, `feed/`, `search/`     | Reminders and recurring runs, the Tracking list, check-ins, the Feed, web search.                                                                                                      |
| `core/`, `db/`, `net/`                                        | Shared helpers (ids, errors, logging, a per-key mutex), SQLite, TLS.                                                                                                                   |
| `memory/`                                                     | The git-backed memory (SOUL.md, MEMORY.md) and the system instructions.                                                                                                                |
| `tailscale/`                                                  | Supervisor for the bundled `tailscale-helper`.                                                                                                                                         |

## Tests

End-to-end tests start a real server in a throwaway home folder and drive it with the real protocol client.
The real Claude Code binary runs under the real sandbox, with real SQLite and git. The only stand-in is
`src/runtime/scripted-model.ts`, a scripted Messages API the engine reaches through our key proxy.
