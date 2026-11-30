// The access text (decisions of 2026-11-15) against the rules in code: the prompt's Access section and the
// `access` manual page are generated from the policy, the forbidden list and the sandbox profiles; this checks
// that they still are, that the claims made by hand hold (the guard's verdicts, the sandbox's behaviour), and
// that the wrong claims the sandbox-design record listed don't come back anywhere the agent reads.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANUAL_PAGES } from "../../src/mcp/tools/manual.ts";
import { buildSystemInstructions } from "../../src/memory/instructions.ts";
import { Wiki } from "../../src/memory/wiki.ts";
import { blockedMessage, OUTSIDE_SANDBOX_TOOL, sandboxHint, USE_FILE_TOOL } from "../../src/permissions/access.ts";
import { accessPage, accessSummary, EXAMPLE_CONTEXTS, RUNS_FREELY } from "../../src/permissions/access-text.ts";
import { evaluate } from "../../src/permissions/guard.ts";
import { ASKS, BASE_POLICY, FORBIDDEN } from "../../src/permissions/policy.ts";
import { freeLoopbackPort } from "../../src/browser/chrome.ts";
import { FULL_ACCESS_CLOSED, fullAccessProfile, sandboxedProfile } from "../../src/permissions/sandbox.ts";

const dir = mkdtempSync(join(tmpdir(), "lm-access-"));
const prompt = (sandboxed: boolean, runsOn: "mac" | "server" = "mac") =>
  buildSystemInstructions({
    assistantName: "Muse",
    wiki: new Wiki(dir),
    memoryDir: dir,
    workspaceDir: dir,
    skillsDir: dir,
    sandboxed,
    runsOn,
  });
const accessSection = (p: string) => p.slice(p.indexOf("## Access"), p.indexOf("\n## ", p.indexOf("## Access") + 1));
const modes = [
  { sandboxed: true, onMac: true },
  { sandboxed: false, onMac: true },
  { sandboxed: false, onMac: false },
];

describe("the prompt's Access section", () => {
  test("is the generated summary, short, and points to the page", () => {
    for (const m of modes) {
      const section = accessSection(prompt(m.sandboxed, m.onMac ? "mac" : "server"));
      expect(section.trim()).toBe(accessSummary(m));
      expect(section.trim().split("\n").length).toBeLessThanOrEqual(24);
      expect(section.trim().endsWith("manual_read access.")).toBe(true);
    }
  });

  test("names every ask group and every forbidden group from the policy", () => {
    const s = accessSummary({ sandboxed: true, onMac: true }).replace(/\n {2}/g, " ");
    for (const g of [...ASKS, ...FORBIDDEN]) expect(s).toContain(g.short);
  });

  test("offers the card only where there's a sandbox", () => {
    expect(accessSummary({ sandboxed: true, onMac: true })).toContain(OUTSIDE_SANDBOX_TOOL);
    expect(accessSummary({ sandboxed: true, onMac: true })).toContain(USE_FILE_TOOL);
    expect(accessSummary({ sandboxed: false, onMac: true })).not.toContain(OUTSIDE_SANDBOX_TOOL);
    expect(accessSummary({ sandboxed: false, onMac: false })).not.toContain(USE_FILE_TOOL);
  });

  test("installs ask in a line only when sandboxed; with full access they happen and the reply says so (2026-11-19)", () => {
    const flat = (m: { sandboxed: boolean; onMac: boolean }) => accessSummary(m).replace(/\n {2}/g, " ");
    expect(flat({ sandboxed: true, onMac: true })).toContain("and ask in a line");
    for (const m of modes.filter((m) => !m.sandboxed)) {
      expect(flat(m)).not.toContain("ask in a line");
      expect(flat(m)).toContain("install what the task needs without asking, and say so in your reply");
    }
  });

  test("the browser's asks match the browser rules: paying on a card, sending, deleting (2026-11-19)", () => {
    const s = accessSummary({ sandboxed: true, onMac: true }).replace(/\n {2}/g, " ");
    expect(s).toContain(
      "in the browser: paying (a card every time), sending, deleting, and submitting with the browser tools (not browser-harness)",
    );
    expect(s).not.toContain("buying or posting in the browser");
  });
});

describe("the access page", () => {
  const page = accessPage();
  test("lists every rule of the policy, and every forbidden group with its reason", () => {
    for (const kind of ["bash", "read", "edit"] as const) {
      for (const [pattern] of BASE_POLICY[kind].slice(1)) expect(page).toContain(`\`${pattern.replaceAll("|", "\\|")}\``);
    }
    for (const g of FORBIDDEN) expect(page).toContain(g.why);
    for (const p of FULL_ACCESS_CLOSED) expect(page).toContain(p);
  });

  test("what it says runs freely is allowed by the guard, sandboxed and with full access", () => {
    for (const command of RUNS_FREELY) {
      expect(evaluate({ kind: "bash", command }, EXAMPLE_CONTEXTS.sandboxed).tier).toBe("allow");
      expect(evaluate({ kind: "bash", command }, EXAMPLE_CONTEXTS.full).tier).toBe("allow");
      expect(page).toContain(command.replaceAll("|", "\\|"));
    }
  });

  test("the block messages match the kind of block", () => {
    const forbidden = blockedMessage(evaluate({ kind: "bash", command: "sudo ls" }, EXAMPLE_CONTEXTS.full));
    expect(forbidden).toContain("forbidden list");
    expect(forbidden).not.toContain(OUTSIDE_SANDBOX_TOOL);
    const sandbox = blockedMessage(evaluate({ kind: "read", path: "~/Documents/a.pdf" }, EXAMPLE_CONTEXTS.sandboxed));
    expect(sandbox).toContain(USE_FILE_TOOL);
    expect(sandbox).toContain(OUTSIDE_SANDBOX_TOOL);
    expect(sandbox).not.toContain("work around");
  });
});

describe("the wrong claims stay gone (sandbox-design, contradictions 1, 2, 7, 9)", () => {
  const toolSources = readdirSync(join(import.meta.dir, "../../src/mcp/tools")).map((f) =>
    readFileSync(join(import.meta.dir, "../../src/mcp/tools", f), "utf8"),
  );
  const texts = [prompt(true), prompt(false), prompt(false, "server"), accessPage(), ...Object.values(MANUAL_PAGES), ...toolSources];
  test.each([
    [/anything external/i],
    [/only (read and write )?(the|your) workspace(,)? and the memory/i],
    [/python3? -c[^.\n]*ask/i],
    [/outside the folders KrewBot can use/],
  ])("%p", (re) => {
    for (const t of texts) expect(t).not.toMatch(re);
  });
});

// The sandbox's side of the text, run under the real profiles (macOS only): files in the home folder are
// closed except the sandbox's folders; outside the home folder is open; full access still closes credentials.
describe.skipIf(process.platform !== "darwin")("what the page says about the sandbox holds", () => {
  test("home folder closed, workspace open, outside the home folder open, credentials closed with full access", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-access-home-")));
    const ws = join(home, "KrewBot/workspace");
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "lm-access-out-")));
    try {
      mkdirSync(ws, { recursive: true });
      mkdirSync(join(home, "Documents"));
      mkdirSync(join(home, ".ssh"));
      writeFileSync(join(home, "Documents/a.txt"), "a");
      writeFileSync(join(home, ".ssh/id"), "k");
      const paths = { home, writable: [ws], engineState: join(home, "engine"), readable: [], protectedPaths: [] };
      const run = (profile: string, cmd: string) => {
        const file = join(outside, "p.sb");
        writeFileSync(file, profile);
        const p = Bun.spawnSync(["/usr/bin/sandbox-exec", "-f", file, "/bin/sh", "-c", cmd], { cwd: ws });
        return { code: p.exitCode, err: p.stderr.toString() };
      };
      const sandboxed = sandboxedProfile(paths);
      const blocked = run(sandboxed, `cat ${home}/Documents/a.txt`);
      expect(blocked.code).not.toBe(0);
      expect(blocked.err).toContain("Operation not permitted");
      expect(run(sandboxed, `echo x > ${ws}/b.txt && cat ${ws}/b.txt`).code).toBe(0);
      expect(run(sandboxed, `echo x > ${outside}/c.txt`).code).toBe(0);
      expect(sandboxed).not.toContain("network"); // the network is open: the profile has no rule for it
      const full = fullAccessProfile(paths);
      expect(run(full, `cat ${home}/Documents/a.txt`).code).toBe(0);
      expect(run(full, `cat ${home}/.ssh/id`).code).not.toBe(0);
      // Chrome's DevTools ports (security review 2026-11-25): closed on every address, other ports still open.
      // Listeners in their own processes: run() blocks this one.
      const listen = async () => {
        const port = freeLoopbackPort();
        const proc = Bun.spawn(["python3", "-m", "http.server", String(port), "--bind", "127.0.0.1"], {
          stdout: "ignore",
          stderr: "ignore",
        });
        for (let i = 0; i < 50; i++) {
          if (
            await fetch(`http://127.0.0.1:${port}/`).then(
              (r) => r.ok,
              () => false,
            )
          )
            break;
          await Bun.sleep(100);
        }
        return { port, stop: () => proc.kill() };
      };
      const chrome = await listen();
      const other = await listen();
      try {
        const spare = freeLoopbackPort();
        const closed = { ...paths, closedPorts: [chrome.port, spare] };
        const bind = (port: number) => `python3 -c "import socket; socket.socket().bind(('127.0.0.1', ${port}))"`;
        for (const profile of [sandboxedProfile(closed), fullAccessProfile(closed)]) {
          // Nor can a command take a closed port (second pass): that made the server pick an open one.
          expect(run(profile, bind(spare)).code).not.toBe(0);
          expect(run(profile, bind(freeLoopbackPort())).code).toBe(0);
          for (const host of ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"])
            expect(run(profile, `curl -s -m 3 http://${host}:${chrome.port}/json/version`).code).not.toBe(0);
          expect(run(profile, `curl -s -m 3 http://127.0.0.1:${other.port}/`).code).toBe(0);
        }
        // Without the rule the port answers: the check above is the rule's doing.
        expect(run(sandboxed, `curl -s -m 3 http://127.0.0.1:${chrome.port}/json/version`).code).toBe(0);
      } finally {
        chrome.stop();
        other.stop();
      }
      // `open` (security review 2026-11-25): an app it starts runs outside the sandbox, so the sandbox refuses
      // LaunchServices. The probe is a background-only app (no window) that leaves a marker when it runs.
      const app = join(outside, "Probe.app");
      mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
      writeFileSync(
        join(app, "Contents/Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>com.example.krewbot.lsprobe</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>`,
      );
      writeFileSync(join(app, "Contents/MacOS/run"), `#!/bin/sh\ntouch ${JSON.stringify(join(outside, "marker"))}\n`, { mode: 0o755 });
      const opened = run(sandboxed, `/usr/bin/open -g -j -n ${JSON.stringify(app)}`);
      expect(opened.code).not.toBe(0);
      expect(sandboxHint(opened.err, [home], [ws])).toContain("run_outside_sandbox");
      // Second pass: `open -a` and osascript starting an app print other lines; they get the hint too.
      const byApp = run(sandboxed, `/usr/bin/open -g -j -a ${JSON.stringify(app)}`);
      expect(byApp.code).not.toBe(0);
      expect(sandboxHint(byApp.err, [home], [ws])).toContain("run_outside_sandbox");
      const scripted = run(sandboxed, `/usr/bin/osascript -e ${JSON.stringify(`tell application "${app}" to launch`)}`);
      expect(scripted.code).not.toBe(0);
      expect(sandboxHint(scripted.err, [home], [ws])).toContain("run_outside_sandbox");
      await Bun.sleep(1500);
      expect(existsSync(join(outside, "marker"))).toBe(false);
      // The probe itself works: full access still opens apps.
      expect(run(full, `/usr/bin/open -g -j -n ${JSON.stringify(app)}`).code).toBe(0);
      for (let i = 0; i < 30 && !existsSync(join(outside, "marker")); i++) await Bun.sleep(100);
      expect(existsSync(join(outside, "marker"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
