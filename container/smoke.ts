// End-to-end check of the image (design §1, §9): run it against the fake model on this machine, pair
// over the LAN port like a phone, finish the first run, and have the agent run a command as the engine
// user, which must not be able to read the server's secrets. Tailscale is off, so nothing joins a tailnet.
//   docker build -f container/Dockerfile -t krewbot:dev . && bun container/smoke.ts
import { decodePairingLink } from "../server/src/protocol/http.ts";
import { LocalMuseClient, pairDevice } from "../server/src/client/client.ts";
import { ScriptedModel } from "../server/src/runtime/scripted-model.ts";

const image = process.argv[2] ?? "krewbot:dev";
const name = `krewbot-smoke-${process.pid}`;
const fake = new ScriptedModel();
const sh = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};
const fail = (why: string): never => {
  console.error(`FAIL: ${why}\n--- container log ---\n${sh(["docker", "logs", name]).out}`);
  sh(["docker", "rm", "-f", "-v", name]);
  sh(["docker", "volume", "rm", "-f", volume]);
  process.exit(1);
};

const volume = `${name}-data`;
const port = 47000 + (process.pid % 900);
const run = sh([
  "docker", "run", "-d", "--name", name, "-v", `${volume}:/data`, "-p", `127.0.0.1:${port}:47111`, "--add-host", "host.docker.internal:host-gateway",
  "-e", `KREWBOT_MODEL_UPSTREAM=${fake.url.replace("127.0.0.1", "host.docker.internal")}`,
  "-e", "KREWBOT_TAILSCALE_HELPER=/nonexistent", "-e", "KREWBOT_SECRET_KEY=smoke-test-key", "-e", "KREWBOT_DEFAULT_RELAY=", "-e", "KREWBOT_DEFAULT_TELEMETRY=", image,
]);
if (run.code !== 0) fail(run.out);

let link: string | undefined;
for (let i = 0; i < 60 && !link; i++) {
  await Bun.sleep(1000);
  link = sh(["docker", "logs", name]).out.match(/krewbot:\/\/pair\S+/)?.[0];
}
if (!link) fail("no pairing link printed");
const base = `https://127.0.0.1:${port}`;
const { token } = await pairDevice(base, decodePairingLink(link!).code, "Smoke iPhone", "iphone", { insecureTls: true });
const phone = await LocalMuseClient.connect(base, token, { insecureTls: true, checkContract: true });

await phone.call("settings.setModel", { provider: "claude-subscription", token: "sk-ant-oat01-smoke-test-token-0000" });
await phone.call("settings.setAssistantName", { name: "Muse" });
await phone.call("passcode.set", { code: "4321" });
fake.enqueue({ text: "Hi, I'm Muse." });
if (!(await phone.call("setup.finish", {})).info.setupDone) fail("setup didn't finish");

// The agent's command runs as the engine user: it can write its workspace but not read the secrets. (The
// guard already blocks commands that name them; a script hides the paths from it to test the OS layer.)
const main = (await phone.call("chats.list", {})).chats.find((c) => c.kind === "main")!.id;
// It also installs a tool for itself in its home, which must be on its PATH and live on the data volume.
const probe =
  "id -un\nwc -c /data/secrets.json /data/secret.key /data/host-token /data/krewbot.sqlite 2>&1\necho ok > hello.txt && cat hello.txt\n" +
  "echo home=$HOME\nmkdir -p ~/.local/bin && printf '#!/bin/sh\\necho tool-installed\\n' > ~/.local/bin/lm-probe && chmod +x ~/.local/bin/lm-probe && lm-probe\n";
fake.enqueue(
  { tools: [{ name: "Write", input: { file_path: "/data/files/workspace/probe.sh", content: probe } }] },
  (req) => (req.toolResults[0]!.isError ? { text: `write failed: ${req.toolResults[0]!.text}` } : { tools: [{ name: "Bash", input: { command: "sh probe.sh" } }] }),
  (req) => ({ text: req.toolResults[0]!.text }),
);
const { message } = await phone.call("messages.send", { chatId: main, text: "who are you running as?" });
const reply = await phone.waitFor((e) => e.type === "message.upserted" && e.message.chatId === main && e.message.author === "agent" && e.message.id > message.id && e.message.status !== "streaming", 120_000);
const text = reply.type === "message.upserted" ? reply.message.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
console.log(text);
if (!text.startsWith("agent")) fail(`the command didn't run as the engine user:\n${text}`);
// (No secret.key: the key was passed in, so none is generated.)
if ((text.match(/Permission denied/g) ?? []).length < 3 || /^\s*\d+ \/data\//m.test(text)) fail(`the engine user could read the server's secrets:\n${text}`);
if (!text.includes("ok")) fail("the engine user couldn't write its workspace");
if (!text.includes("home=/data/home")) fail(`the engine user's home isn't on the data volume:\n${text}`);
if (!text.includes("tool-installed")) fail(`a tool the agent installed in ~/.local/bin isn't on its PATH:\n${text}`);

// What the agent moves into its workspace from a temporary folder, the server can read after the reply: with its group
// there, and made by mktemp (the agent's alone).
fake.enqueue(
  { tools: [{ name: "Bash", input: { command: "echo moved > /tmp/moved.md && mv /tmp/moved.md . && f=$(mktemp) && echo private > $f && mv $f private.md && d=$(mktemp -d) && echo inside > $d/in.md && mv $d folder" } }] },
  { text: "Moved." },
);
await phone.call("messages.send", { chatId: main, text: "move some files in" });
for (const [path, want] of [["moved.md", "moved"], ["private.md", "private"], ["folder/in.md", "inside"]] as const) {
  let got = "";
  for (let i = 0; i < 60 && got !== want; i++) {
    await Bun.sleep(500);
    got = await phone.call("files.get", { path: `workspace/${path}` }).then((f) => f.text?.trim() ?? "", (err) => String(err));
  }
  if (got !== want) fail(`the server can't read ${path}, which the agent moved into its workspace: ${got}`);
}

// A vault secret's plain send (server/src/vault/plain-run.ts) runs as the engine user too, through sudo, in the
// call's folder: its results folder is the server's, which that user reads but doesn't write (2750); while curl runs,
// that user reads none of its stdin, environment or memory; and a folder only that user can enter (made in /tmp,
// mktemp -d) still works as the call's folder.
const SECRET = "smoke-vault-value-0123456789";
const asked: string[] = [];
let release = () => {};
const held = new Promise<void>((r) => (release = r));
const site = Bun.serve({
  hostname: "0.0.0.0",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    asked.push(path);
    if (path === "/slow") await held;
    return new Response(`token=${req.headers.get("x-token")}\n`);
  },
});
const siteUrl = `http://host.docker.internal:${site.port}`;
await phone.call("vault.set", { name: "smoke", kind: "secret", site: "host.docker.internal", value: SECRET });
const send = (rest: string) => ({ tools: [{ name: "Bash", input: { command: `curl -s ${rest}-H 'X-Token: {{vault:smoke}}' ${siteUrl}/${rest ? "echo" : "slow"}` } }] });
const results: string[] = [];
const took = (req: { toolResults: Array<{ text: string }> }) => results.push(req.toolResults[0]?.text ?? "");
fake.enqueue(
  { tools: [{ name: "Bash", input: { command: "mkdir -m 700 /tmp/agent-made && cd /tmp/agent-made && pwd" } }] },
  (req) => (took(req), send("-o got.txt ")),
  (req) => (took(req), { tools: [{ name: "Bash", input: { command: 'cd "$(mktemp -d)" && pwd' } }] }),
  (req) => (took(req), send("-o got.txt ")),
  (req) => (took(req), send("")),
  (req) => (took(req), { text: "sent" }),
);
const asking = await phone.call("messages.send", { chatId: main, text: "send it" });
// http:// asks once (a card): Always for this site, as the user would.
for (let i = 0; i < 120 && !asked.includes("/slow"); i++) {
  for (const a of (await phone.call("approvals.list", { status: "pending" })).approvals)
    await phone.call("approvals.decide", { id: a.id, decision: "approve", always: a.offersAlways || undefined, passcode: "4321" });
  await Bun.sleep(500);
}
if (!asked.includes("/slow")) fail(`the plain sends didn't reach the site (${asked.join(", ")}):\n${results.join("\n---\n")}`);
// While curl waits on the site: every vault-curl process, as the engine user.
const reach = sh([
  "docker", "exec", "-u", "agent", name, "sh", "-c",
  'n=0; for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = vault-curl ] || continue; n=$((n+1)); ' +
    'cat $d/environ && echo READ-environ; cat $d/fd/0 && echo READ-fd0; ls $d/fd/ && echo READ-fds; head -c 64 $d/mem && echo READ-mem; done; echo "curls=$n"',
]).out;
release();
if (!/curls=[1-9]/.test(reach)) fail(`no vault-curl process was running during the send:\n${reach}`);
if (reach.includes("READ-") || reach.includes(SECRET)) fail(`the engine user could read the running curl:\n${reach}`);
const done = await phone.waitFor((e) => e.type === "message.upserted" && e.message.chatId === main && e.message.author === "agent" && e.message.id > asking.message.id && e.message.status !== "streaming", 120_000);
if (done.type !== "message.upserted" || !done.message.parts.some((p) => p.type === "text" && p.text === "sent")) fail(`the sends didn't finish:\n${results.join("\n---\n")}`);
site.stop(true);
const [made, , temp, , slow] = results;
if (results.some((r) => r.includes(SECRET))) fail(`a value reached the agent:\n${results.join("\n---\n")}`);
if (!slow?.includes("token=••••")) fail(`the send's masked result wasn't readable:\n${slow}`);
const folders = [made?.trim().split("\n")[0], temp?.trim().split("\n")[0]];
for (const dir of folders) {
  if (!dir?.startsWith("/tmp/")) fail(`a folder made in /tmp wasn't the call's folder:\n${results.join("\n---\n")}`);
  const got = sh(["docker", "exec", "-u", "agent", name, "cat", `${dir}/got.txt`]).out;
  if (got !== `token=${SECRET}\n`) fail(`the send in ${dir} didn't write there:\n${got}`);
}
const runs = sh(["docker", "exec", name, "stat", "-c", "%a", "/data/vault-runs"]).out.trim();
if (runs !== "2750") fail(`the plain sends' results folder is ${runs}, not 2750`);
if (sh(["docker", "exec", "-u", "agent", name, "ls", "/data/vault-runs"]).code !== 0) fail("the engine user can't read the plain sends' results");
if (sh(["docker", "exec", "-u", "agent", name, "touch", "/data/vault-runs/planted"]).code === 0) fail("the engine user can write the plain sends' results folder");

phone.close();
// Re-create the container from the same volume, as an upgrade does: the agent's tool is still there.
sh(["docker", "rm", "-f", name]);
const kept = sh(["docker", "run", "--rm", "--entrypoint", "sh", "-v", `${volume}:/data`, image, "-c", "test -x /data/home/.local/bin/lm-probe && echo kept"]);
sh(["docker", "volume", "rm", "-f", volume]);
if (!kept.out.includes("kept")) fail(`the agent's tool didn't survive re-creating the container:\n${kept.out}`);
console.log("PASS: paired, set up, the agent runs as its own user without access to the secrets, vault sends run as that user out of its reach, and its installs survive an upgrade");
process.exit(0);
