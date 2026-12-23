// Plain vault sends run on the server's side (vault/plain-run.ts): parity with how the engines ran them before, on both
// engines, with the real curl against a local site. Each case runs twice: as before (the engine's shell running the
// rebuilt curl with the values written in, its output masked) and as now (the agent's command with its placeholders);
// the site must get the same requests, the model the same output, and the folder the same files. Then what changed
// on purpose: no value in any process's arguments or environment or in the engine's answer, the call shown as the
// model's own command.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolPart } from "../../src/protocol/models.ts";
import { CURL_ARGS, readPlainSend } from "../../src/vault/plain-send.ts";
import { encodings, maskText, PLACEHOLDER } from "../../src/vault/vault.ts";
import { settle, startTestServer, type TestServer } from "../support/harness.ts";

// Quotes, a backslash, spaces, a tab and #: what argv and curl's config read differently (unicode is in the
// values the cases write themselves: a site writes a header's non-ASCII bytes back as something else).
const SECRET = `ghp_it's-"se\\cr\tet" #x`; // a header's value: a site trims its ends
const USER = "alex@example.com";
const PASS = `hunter2-"p\\ss"`;
const PEM = "-----BEGIN KEY-----\nAAAA1234\nBBBB5678\n-----END KEY-----";
const VALUES: Record<string, string> = { k: SECRET, "l.username": USER, "l.password": PASS, pem: PEM };
const MASKS = [...Object.values(VALUES).flatMap(encodings), ...[`${USER}:${PASS}`].map((c) => Buffer.from(c).toString("base64"))];

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/** The test site: records every request; each case's paths start with its own /cN. */
function site() {
  const seen: Seen[] = [];
  const open = new Set<string>(); // slow requests still going
  const big = Buffer.alloc(5 * 1024 * 1024, "abcdefghij\n");
  const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919) % 256));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body = Buffer.from(await req.arrayBuffer());
      const headers: Record<string, string> = {};
      for (const [k, v] of req.headers) if (k !== "host") headers[k] = v;
      seen.push({ method: req.method, path: url.pathname + url.search, headers, body: body.toString("base64") });
      const tail = url.pathname.replace(/^\/c\d+/, "");
      const echo = { method: req.method, path: url.pathname + url.search, headers, body: body.toString("latin1") };
      switch (tail) {
        case "/echo":
          return Response.json(echo, { headers: { "x-reply": "yes", date: "Thu, 10 Dec 2026 00:00:00 GMT" } });
        case "/status500":
          return new Response("it broke\n", { status: 500 });
        case "/redirect":
          return Response.redirect(`${url.origin}${url.pathname.replace("/redirect", "/echo")}?from=redirect`, 302);
        case "/big":
          return new Response(big);
        case "/binary":
          return new Response(binary, { headers: { "content-type": "application/octet-stream" } });
        case "/reflect": {
          // A site writing the value back in every form a reply can carry it.
          const v = headers["x-token"] ?? "";
          const forms = [
            JSON.stringify({ v }),
            JSON.stringify({ v }).replace(/\//g, "\\/"),
            JSON.stringify(v).replace(/[^\x20-\x7e]/gu, (c) =>
              [...c].map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
            ),
            Buffer.from(v).toString("base64url"),
            v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;"),
            Buffer.from(v).toString("hex"),
            encodeURIComponent(v),
          ];
          // The value right across the first chunk boundaries of a long reply too.
          return new Response(`${"x".repeat(65_530)}${v}\n${forms.join("\n")}\n`);
        }
        case "/slowecho":
          await Bun.sleep(3000);
          return new Response(`late: ${headers["x-token"]}\n`);
        case "/slow": {
          const id = url.pathname;
          open.add(id);
          let sent = 0;
          const stream = new ReadableStream({
            async pull(ctrl) {
              await Bun.sleep(200);
              try {
                // 8 s in all: what a test leaves running ends by itself.
                if (++sent > 40) {
                  open.delete(id);
                  return ctrl.close();
                }
                ctrl.enqueue(new TextEncoder().encode("."));
              } catch {
                open.delete(id);
              }
            },
            cancel() {
              open.delete(id);
            },
          });
          req.signal.addEventListener("abort", () => open.delete(id));
          return new Response(stream);
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, seen, open, url: `http://127.0.0.1:${server.port}` };
}

/** The command as the engines ran it before: the system's curl, every word single-quoted with the values written in. */
function before(command: string, home: string, values = VALUES): string {
  const send = readPlainSend(command, () => true, home)!;
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const fill = (w: string) => w.replace(new RegExp(PLACEHOLDER.source, "gi"), (_m, n: string, f?: string) => values[f ? `${n}.${f}` : n]!);
  return ["/usr/bin/curl", "-q", "--globoff", ...send.args.map((w) => q(fill(w)))].join(" ");
}

/** What the Claude engine wrapped a vault command in (its output is masked only when the call succeeds). */
const alwaysSucceeds = (c: string) =>
  `(\n${c}\n); __lm_status=$?; if [ $__lm_status -ne 0 ]; then echo "Exit code $__lm_status" >&2; fi; true`;

/**
 * The same output either way: values masked, each run's folder named alike; the progress meter's speeds and the
 * engine's own file names for a long output are different every run.
 */
function normal(text: string, dirs: string[]): string {
  let out = maskText(text, MASKS);
  for (const d of dirs) out = out.split(d).join("<DIR>");
  return (
    out
      .replace(/-{20,}[0-9A-Za-z]+/g, "--BOUNDARY")
      .replace(/Output too large \([\d.]+[KM]?B\)/g, "Output too large (…)")
      .replace(/after \d+ milliseconds/g, "after … milliseconds")
      .replace(/after \d+ ms\b/g, "after … ms")
      .replace(/sh_\w+\.out/g, "<shell>.out")
      // The meter goes to stderr as the reply goes to stdout: where it falls between them is timing, before as now.
      .replace(/ *% Total +% Received[^\n]*\n *Dload +Upload[^\n]*\n?/g, "")
      .replace(/\r?[ \d.kMG:%-]{40,}\r?\n?/g, "")
      .replace(/tool-results\/\w+\.txt/g, "tool-results/<file>")
      .replace(/\(\d+ bytes truncated\)/g, "(… bytes truncated)")
  );
}

const normalRequest = (r: Seen) => ({
  ...r,
  headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, v.replace(/-{20,}[0-9A-Za-z]+/g, "BOUNDARY")])),
  body: Buffer.from(r.body, "base64")
    .toString("latin1")
    .replace(/-{20,}[0-9A-Za-z]+/g, "BOUNDARY"),
});

/** Files under `root` (or `root` itself) holding `needle`. */
function grep(root: string, needle: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    else if (st.isFile() && st.size < 50_000_000 && readFileSync(p).includes(needle)) out.push(p);
  };
  walk(root);
  return out;
}

/** A folder's files (not its folders), but for those named in `except`. */
const files = (dir: string, except = new Set<string>()) =>
  existsSync(dir)
    ? Object.fromEntries(
        readdirSync(dir)
          .filter((f) => !except.has(f) && statSync(join(dir, f)).isFile())
          .map((f) => [f, readFileSync(join(dir, f)).toString("base64")]),
      )
    : {};

/** The cases: what an agent's plain sends do (the decision's parity list). `{S}` is the case's own URL prefix. */
const CASES: Array<{ name: string; command: string; setup?: Record<string, string>; outputDiffers?: string }> = [
  { name: "a header, -s", command: `curl -s -H 'Authorization: Bearer {{vault:k}}' {S}/echo` },
  {
    name: "-d @file (cwd-relative)",
    command: `curl -s -H 'X-Token: {{vault:k}}' -d @body.txt {S}/echo`,
    setup: { "body.txt": "from a file\n" },
  },
  { name: "-d x3, in order", command: `curl -s -d a=1 -d 'token={{vault:k}}' -d z=1 {S}/echo` },
  { name: "a multi-line secret in -d", command: `curl -s --data-binary '{{vault:pem}}' -H 'X-Token: {{vault:k}}' {S}/echo` },
  {
    name: "-F x3 with a file",
    command: `curl -s -F 'a=1' -F 'file=@up.bin' -F 'token={{vault:k}}' {S}/echo`,
    setup: { "up.bin": "\u0000\u0001binary\u00ff" },
  },
  { name: "-T upload", command: `curl -s -T up.txt -H 'X-Token: {{vault:k}}' {S}/echo`, setup: { "up.txt": "uploaded\n" } },
  { name: "-o and -w", command: `curl -s -o reply.json -w '%{http_code}\\n' -H 'X-Token: {{vault:k}}' {S}/echo` },
  { name: "two URLs, each its -o", command: `curl -s -H 'X-Token: {{vault:k}}' {S}/echo -o one.json {S}/echo?n=2 -o two.json` },
  { name: "-D - and -i headers", command: `curl -s -i -D head.txt -H 'X-Token: {{vault:k}}' {S}/echo` },
  { name: "-I", command: `curl -sI -H 'X-Token: {{vault:k}}' {S}/echo` },
  { name: "-L with Authorization", command: `curl -sL -H 'Authorization: Bearer {{vault:k}}' {S}/redirect` },
  { name: "-f: HTTP 500, exit 22", command: `curl -sSf -H 'X-Token: {{vault:k}}' {S}/status500` },
  { name: "--fail-with-body", command: `curl -s --fail-with-body -H 'X-Token: {{vault:k}}' {S}/status500` },
  { name: "connection refused, exit 7, stderr", command: `curl -sS -H 'X-Token: {{vault:k}}' http://127.0.0.1:9/c0/none` },
  // Time out before the first byte. A streaming reply gives each run a different partial body under load.
  { name: "-m: timed out, exit 28", command: `curl -sS -m 1 -H 'X-Token: {{vault:k}}' {S}/slowecho` },
  { name: "progress meter on stderr with -o", command: `curl -o big.out -H 'X-Token: {{vault:k}}' {S}/big` },
  { name: "large output to stdout", command: `curl -s -H 'X-Token: {{vault:k}}' {S}/big` },
  { name: "binary output to stdout", command: `curl -s -H 'X-Token: {{vault:k}}' {S}/binary` },
  {
    name: "escapes in values",
    command: `curl -s -H 'X-A: a\\b\tc #d "q"' -H '  X-B:  spaced  ' -d 'C:\\path' -d '' -A '' -H 'X-Token: {{vault:k}}' {S}/echo`,
  },
  { name: "--json", command: `curl -s --json '{"q":"{{vault:k}}","u":"é"}' {S}/echo` },
  { name: "-G --data-urlencode, --url-query", command: `curl -sG --data-urlencode 'key={{vault:k}}' --url-query 'x=1 2' {S}/echo` },
  { name: "-u user:password", command: `curl -s -u '{{vault:l.username}}:{{vault:l.password}}' {S}/echo` },
  {
    name: "--url, --request, -- ",
    command: `curl --request POST --url {S}/echo --header 'X-Token: {{vault:k}}' -- {S}/echo?after=dashdash`,
  },
  {
    name: "-w with escapes",
    command: `curl -s -o /dev/null -w 'code=%{http_code}\\ttype=%{content_type}\\n' -H 'X-Token: {{vault:k}}' {S}/echo`,
  },
  // In the agent's home, in a folder its sandbox writes on a Mac (the rest of the home folder is closed to both runs).
  { name: "~/ is the agent's home", command: `curl -s -o ~/KrewBot/workspace/home/{N}-home.json -H 'X-Token: {{vault:k}}' {S}/echo` },
  {
    name: "masking: every form a site writes the value back in",
    command: `curl -s -H 'X-Token: {{vault:k}}' {S}/reflect`,
    outputDiffers: "on purpose: more of the forms are masked now (checked below)",
  },
];

for (const engine of ["claude", "opencode"] as const) {
  const shell = engine === "claude" ? "Bash" : "shell";
  describe(`plain vault sends, ${engine}`, () => {
    let t: TestServer;
    let s: ReturnType<typeof site>;
    beforeAll(async () => {
      s = site();
      t = await startTestServer(engine === "opencode" ? { provider: "anthropic" } : {});
      await t.host.call("vault.set", { name: "k", kind: "secret", site: "127.0.0.1", value: SECRET });
      await t.host.call("vault.set", { name: "pem", kind: "secret", site: "127.0.0.1", value: PEM });
      await t.host.call("vault.set", { name: "l", kind: "login", site: "127.0.0.1", username: USER, password: PASS });
      // The user said Always to these before (http:// asks; uploads ask): the same for old and new.
      const db = (t.app.services.approvals as unknown as { db: { query: (q: string) => { run: (...a: unknown[]) => void } } }).db;
      for (const [kind, scope] of [
        ["vault-unencrypted", s.url],
        ["vault-unencrypted", "http://127.0.0.1:9"],
        ["upload", "127.0.0.1"],
      ])
        db.query("INSERT INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)").run(kind, scope, Date.now());
    }, 60_000);
    afterAll(async () => {
      // Workers and turns still going end before the server does (they'd write to its closed database).
      if (t) await settle(t).catch(() => undefined);
      await t?.stop();
      s?.server.stop(true);
    }, 60_000);
    beforeEach(() => t.fake.reset());

    const ws = () => join(t.dirs.userDir, "workspace");
    /** A shell call: Claude Code's Bash, or OpenCode's shell with its workdir. */
    const call = (command: string, extra: Record<string, unknown> = {}) => ({
      name: shell,
      input: engine === "claude" ? { command, ...extra } : { command, description: "Run", ...extra },
    });

    test("every case: the same requests, the same output, the same files as before", async () => {
      // Claude Code's shell stays in the workspace on a Mac (a cd to a folder in it is reset), so its calls run there.
      const old = join(ws(), "old");
      const now = engine === "claude" ? ws() : join(ws(), "new");
      const home = join(ws(), "home");
      mkdirSync(home, { recursive: true });
      const before0 = new Set(existsSync(now) ? readdirSync(now) : []);
      for (const dir of [old, now]) {
        mkdirSync(dir, { recursive: true });
        for (const c of CASES) for (const [f, body] of Object.entries(c.setup ?? {})) writeFileSync(join(dir, f), body);
      }
      const cmd = (i: number) => CASES[i]!.command.replace(/\{S\}/g, `${s.url}/c${i + 1}`).replace(/\{N\}/g, `c${i + 1}`);
      const run = async (label: string, calls: ReturnType<typeof call>[]) => {
        s.seen.length = 0;
        let results: Array<{ text: string; isError: boolean }> = [];
        t.fake.enqueue({ tools: calls }, (req) => {
          results = req.toolResults;
          return { text: "ok" };
        });
        const reply = await t.ask(t.mainChatId, label);
        expect(reply.status).toBe("complete");
        return { results, seen: [...s.seen] };
      };
      // Before: the rebuilt curl with the values in it, in the old folder (the `~/` case's file goes to the agent's home
      // under another name, so both can be compared).
      const homeFile = (i: number, tag: string) => cmd(i).replace(`/c${i + 1}-home.json`, `/c${i + 1}-${tag}.json`);
      const oldCalls = CASES.map((_, i) => {
        const c = before(homeFile(i, "old"), t.home);
        return engine === "claude" ? call(alwaysSucceeds(`cd ${old} && ${c}`)) : call(c, { workdir: old });
      });
      const a = await run("before", oldCalls);
      // Now: the agent's own command, in Claude Code's shell's folder or OpenCode's call's workdir.
      const newCalls = CASES.map((_, i) => (engine === "claude" ? call(homeFile(i, "new")) : call(homeFile(i, "new"), { workdir: now })));
      const b = await run("now", newCalls);
      const bResults = b.results;
      const dirs = [old, now, t.home];
      const failures: string[] = [];
      CASES.forEach((c, i) => {
        const prefix = `/c${i + 1}/`;
        const reqA = a.seen.filter((r) => r.path.startsWith(prefix)).map(normalRequest);
        const reqB = b.seen.filter((r) => r.path.startsWith(prefix)).map(normalRequest);
        const outA = normal(a.results[i]?.text ?? "<none>", dirs).replace(/-old\.json/g, "-X.json");
        const outB = normal(bResults[i]?.text ?? "<none>", dirs).replace(/-new\.json/g, "-X.json");
        if (JSON.stringify(reqA) !== JSON.stringify(reqB))
          failures.push(`${c.name}: requests differ\n${JSON.stringify(reqA)}\n${JSON.stringify(reqB)}`);
        if (outA !== outB && !c.outputDiffers)
          failures.push(`${c.name}: output differs\n--- before\n${outA.slice(0, 1500)}\n--- now\n${outB.slice(0, 1500)}`);
        if (a.results[i]?.isError !== bResults[i]?.isError) failures.push(`${c.name}: error flag differs`);
      });
      expect(failures).toEqual([]);
      expect(bResults[CASES.findIndex((c) => c.name.startsWith("-m:"))]!.text).toContain("curl: (28)");
      // The same files, and the ~/ one in the agent's home both times.
      expect(files(now, before0)).toEqual(files(old));
      const n = CASES.findIndex((c) => c.name.startsWith("~/")) + 1;
      expect(readFileSync(join(home, `c${n}-new.json`), "utf8")).toBe(readFileSync(join(home, `c${n}-old.json`), "utf8"));
      // The model gets no value now; the masking case's reply has no form of it either.
      const replies = JSON.stringify(bResults);
      for (const v of [SECRET, PASS, ...encodings(SECRET)]) expect(replies).not.toContain(JSON.stringify(v).slice(1, -1));
      // A long output: Claude Code shows the start and saves the whole of it, masked, to a file the agent can read;
      // OpenCode shows it whole.
      const shownReflect = bResults[CASES.findIndex((c) => c.name.startsWith("masking"))]!.text;
      const saved = /Full output saved to: (.+\.txt)/.exec(shownReflect)?.[1];
      const reflect = saved ? readFileSync(saved, "utf8") : shownReflect;
      expect(reflect).toContain("••••");
      for (const form of encodings(SECRET)) expect(reflect).not.toContain(form);
    }, 240_000);

    test("-O and -v with a secret aren't plain: they still ask, as before", async () => {
      t.fake.enqueue(
        {
          tools: [
            call(`curl -sO -H 'X-Token: {{vault:k}}' ${s.url}/c90/echo`),
            call(`curl -sv -H 'X-Token: {{vault:k}}' ${s.url}/c91/echo`),
          ],
        },
        { text: "ok" },
      );
      await t.ask(t.mainChatId, "these ask");
      const cards = (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.kind === "vault-send");
      expect(cards.length).toBe(2);
      for (const c of cards) await t.host.call("approvals.decide", { id: c.id, decision: "reject" });
      expect(s.seen.filter((r) => /^\/c9[01]\//.test(r.path))).toEqual([]);
    }, 60_000);

    test("the call is the model's own curl, in the app and in the model's history", async () => {
      const command = `curl -s -H 'X-Token: {{vault:k}}' ${s.url}/c80/echo`;
      t.fake.enqueue({ tools: [call(command)] }, { text: "done" });
      const reply = await t.ask(t.mainChatId, "send");
      const part = reply.parts.find((p): p is ToolPart => (p as ToolPart).type === "tool")!;
      expect(JSON.parse(part.input!).command).toBe(command);
      t.fake.enqueue({ text: "next" });
      await t.ask(t.mainChatId, "next");
      const history = JSON.stringify(t.fake.mainRequests.at(-1)!.body.messages);
      expect(history).toContain(JSON.stringify(command).slice(1, -1));
      expect(history).not.toContain("vault-runs");
    }, 60_000);

    test("parallel sends each get their own reply", async () => {
      const calls = [1, 2, 3].map((n) => call(`curl -s -H 'X-Token: {{vault:k}}' -H 'X-N: ${n}' ${s.url}/c7${n}/echo`));
      let results: Array<{ text: string }> = [];
      t.fake.enqueue({ tools: calls }, (req) => ((results = req.toolResults), { text: "ok" }));
      await t.ask(t.mainChatId, "three at once");
      expect(results.map((r) => JSON.parse(r.text.split("\n")[0]!).headers["x-n"])).toEqual(["1", "2", "3"]);
    }, 60_000);

    test("no value in any process's arguments or environment while curl runs; the result file is masked", async () => {
      const path = `/c50/slow`;
      t.fake.enqueue({ tools: [call(`curl -sS -m 4 -H 'X-Token: {{vault:k}}' ${s.url}${path}`)] }, { text: "ok" });
      const asked = t.ask(t.mainChatId, "slow");
      for (let i = 0; i < 100 && !s.open.has(path); i++) await Bun.sleep(100);
      expect(s.open.has(path)).toBe(true);
      // Every process on this machine (as root on Linux: all of them; on a Mac, ps -E: this user's, with their
      // environment), its arguments and its environment.
      const leaks: string[] = [];
      const needle = Buffer.from("ghp_it");
      if (process.platform === "darwin") {
        const ps = Bun.spawnSync(["/bin/ps", "-axEww", "-o", "pid=,args="]).stdout;
        expect(ps.toString()).toContain(`curl ${CURL_ARGS.join(" ")}`); // the send's curl is among them
        for (const line of ps.toString().split("\n")) if (Buffer.from(line).includes(needle)) leaks.push(line.slice(0, 200));
      } else
        for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
          for (const f of ["cmdline", "environ"]) {
            try {
              if (readFileSync(`/proc/${pid}/${f}`).includes(needle)) leaks.push(`${pid}/${f}`);
            } catch {
              // gone, or not ours
            }
          }
        }
      expect(leaks).toEqual([]);
      for (const f of readdirSync(join(t.dirs.dataDir, "vault-runs")))
        expect(readFileSync(join(t.dirs.dataDir, "vault-runs", f)).includes(needle)).toBe(false);
      await asked;
    }, 60_000);

    test("a long download: the call's timeout and the user's stop end curl", async () => {
      const ended = async (path: string, ms = 5000) => {
        for (let i = 0; i < ms / 100 && s.open.has(path); i++) await Bun.sleep(100);
        return !s.open.has(path);
      };
      const shown: Record<string, string> = {};
      const stopped: Record<string, boolean> = {};
      // The call's own timeout. Claude Code stops the command (before, curl in its subshell went on to the end);
      // OpenCode 2.3.2 moves it to the background, where it goes on (before and now) and its output comes later.
      for (const [tag, n] of [
        ["old", 60],
        ["new", 61],
      ] as const) {
        const send = `curl -sS -H 'X-Token: {{vault:k}}' ${s.url}/c${n}/slow`;
        const command = tag === "old" ? (engine === "claude" ? alwaysSucceeds(before(send, t.home)) : before(send, t.home)) : send;
        t.fake.enqueue(
          { tools: [call(command, { timeout: 2000 })] },
          (req) => ((shown[tag] = req.toolResults[0]?.text ?? ""), { text: "ok" }),
        );
        await t.ask(t.mainChatId, `slow ${tag}`);
        stopped[tag] = await ended(`/c${n}/slow`, 2000);
      }
      // Both engines move a timed-out command to the background (Claude Code: a task with an output file; OpenCode: a
      // shell), where curl goes on, before and now, and say the same.
      expect([stopped.old, stopped.new]).toEqual([false, false]);
      const id = (x: string) =>
        normal(x, [])
          .replace(/\b(b[a-z0-9]{8}|sh[_A-Za-z0-9]{6,})\b/g, "<id>")
          .replace(/PID: \d+/, "PID: <pid>")
          .replace(/tasks\/<id>\.output|\/tmp\/\S+/g, "<file>");
      expect(id(shown.new!)).toBe(id(shown.old!));
      // Their ends wake the agent (a reply of its own): all of that over before the next.
      await ended("/c60/slow", 10_000);
      await ended("/c61/slow", 10_000);
      await Bun.sleep(1000);
      await settle(t);
      t.fake.reset();
      // The user stops the turn while curl runs: it ends (before too: the engine stopped its shell).
      for (const [tag, n] of [
        ["old", 62],
        ["new", 63],
      ] as const) {
        const send = `curl -sS -H 'X-Token: {{vault:k}}' ${s.url}/c${n}/slow`;
        // Its turn is stopped before its next model call: nothing queued after the call (it would answer the next turn).
        t.fake.reset();
        t.fake.enqueue({ tools: [call(tag === "old" ? before(send, t.home) : send)] });
        const asked = t.ask(t.mainChatId, `stop ${tag}`);
        for (let i = 0; i < 100 && !s.open.has(`/c${n}/slow`); i++) await Bun.sleep(100);
        expect(s.open.has(`/c${n}/slow`)).toBe(true);
        await t.host.call("turn.cancel", { chatId: t.mainChatId });
        await asked.catch(() => undefined);
        stopped[`stop-${tag}`] = await ended(`/c${n}/slow`);
      }
      expect(stopped["stop-new"]).toBe(true);
      await t.app.services.turns.idle(t.mainChatId);
    }, 120_000);

    test("a send moved to the background writes only masked output where the agent can read it", async () => {
      // Its own secrets: nothing else in this test's folders has them.
      await t.host.call("vault.set", { name: "bg-new", kind: "secret", site: "127.0.0.1", value: "zz-bg-new-secret-1" });
      await t.host.call("vault.set", { name: "bg-old", kind: "secret", site: "127.0.0.1", value: "yy-bg-old-secret-2" });
      const found: Record<string, string[]> = {};
      for (const [tag, name] of [
        ["new", "bg-new"],
        ["old", "bg-old"],
      ] as const) {
        const send = `curl -sS -H 'X-Token: {{vault:${name}}}' ${s.url}/c55/slowecho`;
        const old = before(send, t.home, { "bg-old": "yy-bg-old-secret-2" });
        const command = tag === "new" ? send : engine === "claude" ? alwaysSucceeds(old) : old;
        let shown = "";
        t.fake.enqueue({ tools: [call(command, { timeout: 1000 })] }, (req) => ((shown = req.toolResults[0]?.text ?? ""), { text: "ok" }));
        await t.ask(t.mainChatId, `background ${tag}`);
        await Bun.sleep(4500);
        // Where the engine keeps a background command's output: Claude Code names it; OpenCode's is in its state folder.
        const roots = [t.home, ...(/(\/tmp\/\S+\.output)/.exec(shown)?.slice(1) ?? [])];
        const needle = tag === "new" ? "zz-bg-new" : "yy-bg-old";
        found[tag] = roots.flatMap((r) => grep(r, needle)).filter((f) => !/\.(db|db-wal|jsonl)$|secrets\.json/.test(f));
      }
      expect(found.new).toEqual([]);
    }, 60_000);

    // A send that isn't plain (-v) runs in the engine's shell, its output masked after. Claude Code saved a long
    // output whole, as printed, in its tool-results folder, where the agent can read it: the value was there.
    test("an approved send that isn't plain, with a long output: no value in the reply nor in any file the agent can read", async () => {
      await t.host.call("vault.set", { name: "long", kind: "secret", site: "127.0.0.1", value: "qq-long-out-secret-3" });
      const send = call(`curl -sv -H 'X-Token: {{vault:long}}' ${s.url}/c56/big`);
      t.fake.enqueue({ tools: [send] }, { text: "ok" });
      await t.ask(t.mainChatId, "long verbose");
      let card;
      for (let i = 0; i < 100 && !card; i++) {
        card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.kind === "vault-send");
        if (!card) await Bun.sleep(100);
      }
      expect(card).toBeDefined();
      await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
      // Approved: the agent calls it again, as it's told to.
      let shown = "";
      t.fake.enqueue({ tools: [send] }, (req) => ((shown = req.toolResults[0]?.text ?? ""), { text: "ok" }));
      await t.ask(t.mainChatId, "approved, do it");
      expect(shown).toMatch(/saved to:? \//);
      expect(shown).not.toContain("qq-long-out");
      const found = grep(t.home, "qq-long-out").filter((f) => !/\.(db|db-wal|jsonl)$|secrets\.json/.test(f));
      expect(found).toEqual([]);
    }, 90_000);

    if (engine === "claude")
      test("a subagent that isn't a worker: its long vault output saved by the engine is masked too", async () => {
        await t.host.call("vault.set", { name: "sublong", kind: "secret", site: "127.0.0.1", value: "qq-sub-out-secret-4" });
        const send = call(`curl -sv -H 'X-Token: {{vault:sublong}}' ${s.url}/c57/big`);
        t.fake.enqueue({ tools: [send] }, { text: "ok" });
        await t.ask(t.mainChatId, "long verbose, again");
        let card;
        for (let i = 0; i < 100 && !card; i++) {
          card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.kind === "vault-send");
          if (!card) await Bun.sleep(100);
        }
        await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
        // Approved: a general-purpose subagent runs it this time. Claude Code starts it in the background and it's tracked
        // as a worker's run; the engine also masks a subagent's saved output when it isn't (maskSaved), as a guard.
        const start = { name: "Agent", input: { description: "Send", prompt: "send it", subagent_type: "general-purpose" } };
        let shown = "";
        t.fake.enqueue({ tools: [start] }, { tools: [send] }, (req) => ((shown = req.toolResults[0]?.text ?? ""), { text: "sent" }), {
          text: "ok",
        });
        await t.ask(t.mainChatId, "approved, a helper does it");
        expect(shown).toMatch(/saved to:? \//);
        expect(shown).not.toContain("qq-sub-out");
        const found = grep(t.home, "qq-sub-out").filter((f) => !/\.(db|db-wal|jsonl)$|secrets\.json/.test(f));
        expect(found).toEqual([]);
      }, 90_000);

    test("a send with no call result gets no value, only a masked send; its entry goes when curl ends", async () => {
      const runtime = (t.app.services as unknown as { turns: { env: { runtime(): unknown } } }).turns.env.runtime();
      const command = `curl -s -H 'X-Token: {{vault:k}}' ${s.url}/c40/echo`;
      // A call the engine checks while a turn runs, whose result never comes (call id unknown to the engine).
      t.fake.enqueue({ tools: [call("sleep 2")] }, { text: "ok" });
      const asked = t.ask(t.mainChatId, "running");
      const started = () =>
        (engine === "opencode" ? (runtime as { turns: Map<string, unknown> }).turns : (runtime as { lives: Map<string, unknown> }).lives)
          .size > 0;
      for (let i = 0; i < 100 && !started(); i++) await Bun.sleep(100);
      let runs: Map<string, unknown>;
      let answer: string;
      if (engine === "opencode") {
        const oc = runtime as { bridgeSecret: string; bridgeUrl(): string; runs: Map<string, unknown>; turns: Map<string, unknown> };
        runs = oc.runs;
        const res = await fetch(`${oc.bridgeUrl()}/guard`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-krewbot-bridge": oc.bridgeSecret },
          body: JSON.stringify({ sessionID: [...oc.turns.keys()][0]!, callID: "unmade-1", tool: "shell", args: { command } }),
        });
        answer = await res.text();
      } else {
        type Hook = (input: Record<string, unknown>) => Promise<{ hookSpecificOutput: { updatedInput?: { command: string } } }>;
        const live = [...(runtime as { lives: Map<string, { runs: Map<string, unknown>; preToolUse: Hook }> }).lives.values()][0]!;
        runs = live.runs;
        const out = await live.preToolUse({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
          tool_use_id: "unmade-1",
          cwd: ws(),
        });
        answer = JSON.stringify({ allow: true, run: out.hookSpecificOutput.updatedInput?.command });
      }
      await asked;
      expect(answer).not.toContain("ghp_it");
      for (const v of encodings(SECRET)) expect(answer).not.toContain(v);
      const verdict = JSON.parse(answer) as { allow: boolean; run?: string; env?: unknown; command?: string };
      expect(verdict).toMatchObject({ allow: true });
      expect(verdict.env).toBeUndefined();
      expect(verdict.command).toBeUndefined();
      // What the run prints is masked.
      const run = Bun.spawnSync(["/bin/sh", "-c", verdict.run!]);
      expect(run.stdout.toString()).toContain("••••");
      expect(run.stdout.toString()).not.toContain("ghp_it");
      expect(runs.has("unmade-1")).toBe(false);
    }, 60_000);

    test("a worker's plain send runs as the chat's does", async () => {
      const command = `curl -s -H 'X-Token: {{vault:k}}' ${s.url}/c30/echo`;
      const { chat } = await t.host.call("chats.create", { title: "Worker send" });
      const start =
        engine === "claude"
          ? { name: "Agent", input: { description: "Send", prompt: "send it", subagent_type: "worker", run_in_background: true } }
          : { name: "subagent", input: { description: "Send", prompt: "send it", agent: "worker" } };
      let seen = "";
      t.fake.enqueue({ tools: [start] }, { text: "started" });
      t.fake.enqueueWorker({ tools: [call(command)] }, (req) => ((seen = req.toolResults[0]?.text ?? ""), { text: "sent" }));
      t.fake.fallback = () => ({ text: "Done." });
      await t.ask(chat.id, "start a worker");
      for (let i = 0; i < 300 && !seen; i++) await Bun.sleep(100);
      expect(seen).toContain('"x-token":"••••"');
      expect(seen).not.toContain("ghp_it");
    }, 90_000);
  });
}

test("the cases cover the decision's parity list", () => {
  const names = CASES.map((c) => c.name).join(" | ");
  for (const k of ["-d @file", "-T", "-o", "-w", "-i", "-L", "exit 22", "stderr", "large", "binary", "~/", "masking", "x3"])
    expect(names).toContain(k);
});
