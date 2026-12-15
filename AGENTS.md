# Notes for coding agents

This file is for AI agents working **on KrewBot's code**. To install and set up KrewBot for someone,
read [install.md](install.md) instead.

## Layout

| Path | What |
| --- | --- |
| `server/` | The server: Bun + TypeScript. Entry `src/main.ts` (also the `krewbot` CLI); wiring in `src/app.ts`. |
| `server/src/protocol/` | RPC methods, events and models (TypeBox schemas): the contract with the apps. |
| `server/src/manual/` | The assistant's own manual, served by its `manual_read` tool. |
| `protocol/fixtures/` | JSON examples the server and the Swift tests both validate. |
| `apps/` | Mac and iPhone apps (XcodeGen `project.yml`), shared code in the `LocalMuseCore` package. |
| `tailscale-helper/` | Go: the embedded Tailscale node (tsnet) the server and the Mac app use. |
| `container/` | The Docker image (the headless server). |
| `server/test/contract/` | The contract each interface's implementations pass (`<name>.contract.ts`), run against every implementation in the repo. |
| `docs/localmuse/design.md` | The design. Sections are numbered (§1–§17); code comments cite them. |

## Before changing behavior

1. Write down the user-visible invariant and an event order that breaks it. Check the smallest
   distinguishing case on the baseline. Extend the relevant [verification model](verification/README.md)
   when the rule is stateful. Preserve a failing control for a broken rule.
2. Run the models, replay observable behavior against the implementation, then run ordinary tests and
   inspect affected screens. Cover both engines when changing shared behavior.
3. Freeze the candidate. Give a fresh independent QA agent the source and user goals, without the
   implementer's findings. Its sole task is to break the app through functional use in isolated fixtures.
   Keep external services and real user data out. Reproduce failures with controls, count distinct broken
   rules, and report gaps. Fix separately and replay on the next candidate.

## Commands

```sh
cd server
bun run test                 # all tests in parallel (end to end, real server, scripted model), slowest first
bun run test:timings         # the same, then refreshes test/timings.json (commit it after adding slow tests)
bun test test/e2e/foo.test.ts
bun run lint && bun run format:check && bun run typecheck
../apps/scripts/swift-test.sh   # swift test, stopped (and the hung test named) after 5 min of silence
```

## Rules

- **Don't add a mechanism without the maintainers' agreement** (a new setting kind, approval rule,
  background job, storage place). Prefer the simplest design that fits what's there.
- **Test end to end**, through `test/support/harness.ts`: start the server, enqueue the model's replies
  on the fake, call RPCs as a device. Mock only external services.
- **Protocol changes touch four places:** the schemas in `server/src/protocol`, the fixtures in
  `protocol/fixtures` (one line per method in `params.json`), the Swift types in
  `apps/LocalMuseCore/Sources/LocalMuseCore`, and the Swift fixture tests.
- **Settings go in settings.json** (`server/src/settings/settings-file.ts`), never the database's kv or
  UI-only state; every setup step gets a CLI path and an install.md entry.
- **Keep install.md current.** A feature or fix that changes how KrewBot is installed or set up (a new
  setting, CLI command, provider, prerequisite, or a step that now works differently) updates
  [install.md](install.md) in the same PR: the step it changes, the settings table and the command reference.
  An agent following it must reach a working install with nothing missing.
- **One home per fact:** a tool's facts go in its description, a setting's in its schema `description`
  (`configure-manual.test.ts` fails without one), the rest in the manual (`server/src/manual/*.md`).
- **Every approval names its kind and scope** (`server/src/permissions/kinds.ts`, passed to
  `withApproval`); critical actions use an Ask-only kind (one tap, never Always). The passcode only locks
  the apps (`server/src/security/critical.ts`). Only the user sets Always or Back to Ask: no tool may.
- **Secrets never go to the model,** into logs (see `redact` in `core/log.ts`) or into settings.json.
- **Unfinished features ship as alpha** when the maintainers pick it: registered in
  `server/src/settings/features.ts`, off until `alpha.<id>` is on, and dormant while off (no UI, tools, prompt
  text or background work; data kept). Follow the checklist in `docs/localmuse/alpha-features.md`.
- Update `docs/localmuse/design.md` when behaviour changes, in the section that covers it.

## Platforms and extension points

KrewBot runs on more than one platform (the places where assistants are created, woken and stored),
and other code may later build on it without changing it. These rules keep that possible. They name no
platform or vendor on purpose.

- **The core is platform-neutral.** The server, the protocol and any shared control code never import
  platform code and never name a platform, provider or vendor. They depend only on interfaces.
- **Each platform has its own folder** (for example `<component>/src/platforms/<name>/`) that implements
  the core's interfaces. It may import the core, never another platform.
- **Implementations are chosen in one place:** a composition root per deployment (its entry file), which
  constructs the implementations and passes them in. No `if (platform === …)` branches in the core, no
  loading code by name at runtime.
- **Extension points are interfaces named for what they do** (create a machine, deliver a notification,
  grant model access), never for who uses them or how they're sold. Each one has a default
  implementation in this repo and a shared contract test that every implementation must pass.
- **Start with the fewest extension points.** Add one only when an implementation actually needs it,
  and add it to the core. Never patch or copy core code to change its behaviour from outside.
- **A capability only some platforms have** is an interface with a fallback (often a no-op) on the
  others, not a branch in the core.
- **Shared behaviour has one implementation.** When every platform needs the same thing (a network
  policy, how a key reaches a machine), write it once in the core. Platform folders hold only what
  really differs.
- **Code that extends the core owns its data separately:** its own database schema and migrations, run
  after the core's. It may reference core tables, never alter them.
- **Deployment files** (manifests, charts, platform config) live under `deploy/<name>/`, never in the
  core.
