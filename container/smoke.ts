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

phone.close();
// Re-create the container from the same volume, as an upgrade does: the agent's tool is still there.
sh(["docker", "rm", "-f", name]);
const kept = sh(["docker", "run", "--rm", "--entrypoint", "sh", "-v", `${volume}:/data`, image, "-c", "test -x /data/home/.local/bin/lm-probe && echo kept"]);
sh(["docker", "volume", "rm", "-f", volume]);
if (!kept.out.includes("kept")) fail(`the agent's tool didn't survive re-creating the container:\n${kept.out}`);
console.log("PASS: paired, set up, the agent runs as its own user without access to the secrets, and its installs survive an upgrade");
process.exit(0);
