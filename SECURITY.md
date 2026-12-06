# Security

KrewBot holds your mail, calendar, memory and the keys to your model, and its assistant can act on
your computer. We take reports seriously.

## Reporting a vulnerability

Please report it privately through GitHub: **Security → Report a vulnerability** on this repository.
Don't open a public issue. Include what you found, how to reproduce it, and what an attacker could do with
it. We'll acknowledge it within a week and keep you posted until it's fixed.

## Supported versions

Only the latest release and `main` get security fixes.

## What's in scope

- The server: its RPC and pairing (certificate pinning, device tokens), the passcode (app lock), Ask-only actions,
  the approval rules and the user's Always choices, the sandbox on macOS, the secret store, live migration.
- The Mac and iPhone apps.
- The container image and the tailscale helper.

How the pieces are meant to protect you is in [docs/localmuse/design.md](docs/localmuse/design.md)
(§9 Permissions, §17 Passcode) and [docs/localmuse/permissions.md](docs/localmuse/permissions.md).

Out of scope: what the model you connect does with what you send it, and weaknesses in the services
KrewBot talks to (your mail provider, Tailscale, model providers); report those to them.
