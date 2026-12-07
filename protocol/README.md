# KrewBot protocol

The contract between the server and the apps (design §3). It is the only thing they share: the apps
know nothing about engines, the database or any other server internals, and the server knows nothing
about the apps beyond this.

## Where it is defined

| What | Source of truth | Swift mirror (hand-written) |
| --- | --- | --- |
| Models (Chat, Message, Schedule, …) | `server/src/protocol/models.ts` | `apps/LocalMuseCore/…/Models.swift` |
| Events (server → app) | `server/src/protocol/events.ts` | `Events.swift` |
| Methods: params and results | `server/src/protocol/methods.ts` | `API.swift` |
| HTTP: pairing, upload, files, close codes | `server/src/protocol/http.ts` | `Pairing.swift`, `Attachments.swift`, `Connection.swift` |

The TypeBox schemas are the source of truth. `server/src/protocol` imports nothing but TypeBox, and the TS
client (`server/src/client`, used by the CLI and the tests) imports nothing but the protocol; a unit test
(`test/unit/boundaries.test.ts`) enforces both.

## How it is kept honest

- **Fixtures** (`fixtures/`): an example of every model, every event type, every method's result and every
  HTTP body. The server tests check each one against its schema and fail if an event type or a method has
  no fixture. The Swift tests decode the same files.
- **Live traffic:** in the server's end-to-end tests every client checks each result and event it receives
  against the schemas, so a server change that breaks the wire fails the suite.
- **Change a shape:** change the schema, the fixture and the Swift type in the same commit.
- **Forward compatibility:** apps ignore event types, part types and fields they don't know.
- **Published apps:** CI compiles the protocol types of every app build people run (`published-apps/builds.txt`)
  and decodes the current fixtures with them, and checks the requests each one makes against the current schemas
  (`server/scripts/published-apps.ts`). A build whose commit isn't in this repo's history keeps a snapshot of those
  files there, without comments, until it's retired.
  Only the newest TestFlight build in each external group counts (a newer one replaces it there); the App Store's
  live and in-review builds always count.

## Transport

One WebSocket per device carries JSON-RPC 2.0. Requests are `{"jsonrpc":"2.0","id":N,"method":…,"params":…}`.
Server events arrive as the notification `{"jsonrpc":"2.0","method":"event","params":<EventEnvelope>}`.
Durable events carry a `seq`. After reconnecting, an app calls `sync.since {seq}` to get what it missed;
`resync: true` means reload everything.

Errors use the JSON-RPC error object. The codes are `ErrorCodes` in `methods.ts`: −32xxx are JSON-RPC's own;
1001 not found, 1003 forbidden, 1009 conflict, 1100 no model configured.

## Listeners

| Listener | Address | Who uses it |
| --- | --- | --- |
| internal | `http://127.0.0.1:47110` | the Host Mac app, the CLI; also local-only routes (MCP, model proxy, OAuth callback) that are not part of this protocol |
| LAN | `https://<lan-ip>:47111`, self-signed; apps pin the fingerprint from the pairing QR | phones on the same Wi-Fi |
| tailnet | `https://krewbot<N>.<tailnet>.ts.net` through the Tailscale helper | phones away from home |

## HTTP routes

All routes except `/health` and `/pair` need `Authorization: Bearer <device token>`. `?token=` also works for
links opened in a web view. Error bodies are `{"error": "<message>"}` (`HttpError`).

| Route | Body | Response |
| --- | --- | --- |
| `GET /health` | – | `Health` `{ok, serverId}` |
| `POST /pair` | `PairRequest` `{code, name, platform, deviceKey?}` | `PairResponse` `{device, token, serverId, assistantName, relay?}`; the token is shown only this once; `relay` `{url, aid, key, pass}` when `deviceKey` (the device's relay key) was sent and the server uses a relay |
| `GET /ws` | WebSocket upgrade | JSON-RPC as above |
| `POST /attachments` | the file; `content-type` and `x-filename` (URI-encoded); max 25 MB | `UploadResponse` `{attachment}`; send its id in `messages.send.attachmentIds` |
| `GET /attachments/<id>` | – | the file, inline |
| `GET /library/<id>` | – | a Library file (`ws:<path>` or `att:<id>`, URI-encoded); add `?download` to get it as a download |
| `GET /files/<path>` | – | a file in the assistant's folder (Library → System files on the Mac; its path, URI-encoded), any size, streamed; add `?download` to get it as a download. Through the relay: a file channel's `{op: "file", id: <path>}` |

**WebSocket close codes** (`CloseCodes`): 4001 device removed (forget the pairing), 4003 unauthorized,
4010 server stopping (reconnect with backoff).

**Going to sleep:** before a hosted machine is suspended (design §4, idle), the server sends the text
`{"t":"sleeping"}` on every connection (outside the JSON-RPC; WebSocket or relay data channel) and closes
it a moment later. The apps then don't reconnect until the person does something (that reconnect wakes
the machine). Apps that don't know it ignore it and see a close they retry.

**Pairing link:** `krewbot://pair?d=<base64url JSON PairingPayload>` `{v, serverId, name, addresses,
fingerprint, code}`. The QR code holds the same link. A server with a relay adds the relay route's query
(`&a=&k=&t=&s=&r=`, as in a relay pairing link; design §4, both routes).
