# Contributing

Thanks for helping. KrewBot is a server (Bun + TypeScript), a Mac app and an iPhone app (SwiftUI), a
small Go helper for Tailscale, and a container image. The design lives in
[docs/localmuse/design.md](docs/localmuse/design.md): read the section you're touching first.

## Before you start

For anything bigger than a fix, open an issue first and describe what you want to change. KrewBot keeps
a small number of mechanisms on purpose, and a new one (a new kind of setting, a new approval rule, a new
background job) needs agreement before code.

For behavior changes, follow the [verification process](verification/README.md#changing-behavior).
Start with the smallest failing example and the rule it breaks. Update the relevant
design guide, then link the evidence in your PR. The [glossary](GLOSSARY.md) defines
the terms shared by the client, server and models.

## Set up

```sh
cd server && bun install && bun run test     # needs bun 1.4.4+ (parallel runs), git and ripgrep
cd apps/LocalMuseCore && swift test      # needs Xcode 16.4+ (macOS 15), bun, go
cd tailscale-helper && go test ./...
```

[apps/README.md](apps/README.md) covers the app builds and UI tests; [server/README.md](server/README.md)
the server's layout.

## Rules the code follows

- **Tested end to end.** Tests start the real server with a scripted model (`server/test/support`) and
  talk to it like a client; mock only what's outside (model providers, Google, Microsoft, mail servers).
- **The protocol has one source of truth.** A change to RPC methods, events or models updates the
  schemas in `server/src/protocol`, the fixtures in `protocol/fixtures` (the server and the Swift tests
  both check them) and the Swift types.
- **Every setting is in settings.json** and every setup step works from the terminal (CLI and
  [install.md](install.md)). Nothing is UI-only.
- **The assistant knows itself, one home per fact.** A tool is described in its description, a setting in
  the schema's `description` (settings_get prints it; a test checks every key has one), and what neither says
  in the manual (`server/src/manual`).
- **Unfinished features ship as alpha.** A feature the maintainers mark alpha is off until its owner turns it
  on (Settings → Alpha features) and does nothing while off. How to gate one, and how one becomes stable:
  [docs/localmuse/alpha-features.md](docs/localmuse/alpha-features.md).
- **Secrets never reach the model** or settings.json: they go to the secret store, typed by the user.

## Before you open a pull request

```sh
cd server && bun run lint && bun run format:check && bun run typecheck && bun run test
```

CI runs the same, plus the Go checks, and must pass to merge. Keep commits focused, and say in the
description what you changed and how you tested it.

Pull requests are squash-merged, so the **title** becomes the commit on `main` and must be a
[Conventional Commit](https://www.conventionalcommits.org): `feat: …`, `fix: …`, `docs: …`, `chore: …`
(`feat!: …` for a breaking change). Releases are made from these ([docs/releasing.md](docs/releasing.md)).

By contributing you agree that your work is released under the [MIT License](LICENSE).
