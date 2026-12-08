// Loaded before every test file (bunfig.toml).
import { setDefaultTimeout } from "bun:test";
import { guardOpen } from "./no-open.ts";

// Nothing opens on the developer's Mac: no browser, no app, no page (no-open.ts).
guardOpen();

// Nothing reads the developer's Keychain either: a `krewbot` a test starts (the CLI, `serve`) inherits this, so
// its secrets go to a file in its own data folder, never the login Keychain's "KrewBot" items (macOS asks for
// the password then). The Keychain's own tests name a test service explicitly.
process.env.KREWBOT_SECRETS ??= "file";

// The end-to-end tests run real processes for each step: Claude Code or OpenCode for every turn, the
// `krewbot` CLI, Chromium. On a busy 2-core CI runner one of those can take several seconds to start,
// so bun's 5 s default (meant for unit tests) is too short for a test that does a few of them. Tests
// that do many set their own, longer limit.
setDefaultTimeout(30_000);
