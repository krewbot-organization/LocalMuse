import { WakeRecord } from "../../src/core/wake-clock.ts";
import { fakeWeb } from "./fake-web.ts";
import { FileSecretStore, secretKey } from "../../src/secrets/secret-store.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App, type AppOptions, type Interfaces } from "../../src/app.ts";
import { type ConnectOptions, LocalMuseClient } from "../../src/client/client.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import type { Message } from "../../src/protocol/models.ts";
import type { CertSource } from "../../src/tailscale/system-cert.ts";
import { ScriptedModel } from "../../src/runtime/scripted-model.ts";
import { receiveCloudMove, type MoveFile } from "../../src/move/target.ts";
import type { Engine } from "../../src/browser/chrome.ts";

export const REAL_TOKEN = "sk-ant-oat01-the-real-test-token";

export function chatHeldOpen(t: TestServer, chatId: string) {
  const { clock } = t.app.services;
  if (!(clock instanceof WakeRecord)) throw new Error("Expected a recording wake clock");
  return clock.busy().includes(`chat ${chatId} open`);
}

export interface TestServer {
  app: App;
  fake: ScriptedModel;
  /** The Host Mac's client. */
  host: LocalMuseClient;
  home: string;
  dirs: { dataDir: string; userDir: string };
  baseUrl: string;
  lanUrl: string;
  mainChatId: string;
  /** Send a message and wait until the agent's reply is complete. */
  ask(chatId: string, text: string, opts?: { attachmentIds?: string[]; timeZone?: string; via?: "call" }): Promise<Message>;
  /** Another client (a second device); it checks the protocol contract like `host`. */
  connect(url: string, token: string, opts?: ConnectOptions): Promise<LocalMuseClient>;
  /** Stops everything; fails if the server sent anything that breaks the protocol. */
  stop(): Promise<void>;
}

/**
 * Starts a real KrewBot server in a throwaway home folder, with the real Claude engine pointed at
 * the scripted fake API through the real key proxy.
 */
/** The person's own words in a request's last message, without KrewBot's notes and recap before or after them. */
export const wordsOf = (req: { lastUser: string }) => req.lastUser.replace(/<(context|earlier_conversation)>[\s\S]*?<\/\1>/g, "").trim();

export async function startTestServer(
  opts: {
    sandbox?: boolean;
    /** Another Claude Code binary (e.g. one that fails). */
    claudeExecutable?: string;
    configureModel?: boolean;
    /** Implementations to use instead of the defaults (contract tests run each one in a real server). */
    interfaces?: Partial<Interfaces>;
    /** Run as on the user's Mac (default), or as a server with no Mac: the container's layout and behaviour. */
    onMac?: boolean;
    /** On a Mac, let the server open a real Chrome (off by default: it shows on the developer's screen). */
    allowBrowser?: boolean;
    /** The browser to start instead of Chrome, on any platform (a stand-in with no window). */
    browserLaunch?: AppOptions["browserLaunch"];
    /** Where browser sessions run instead of the browser machine (a stand-in a session can move to). */
    browserMachine?: AppOptions["browserMachine"];
    /** Use the real Anthropic API with this token. */
    liveToken?: string;
    /** The model provider's API origin (a fake); default: the scripted model. */
    modelUpstream?: string;
    /** The model provider set up in Settings → Model (default: the Claude subscription). */
    provider?: "claude-subscription" | "anthropic";
    /** Run on this Mac: the machine as seen, and llama-server (test/support/fake-llama-server.ts). */
    localModel?: AppOptions["localModel"];
    /** Tavily's API origin (a fake). */
    tavilyUrl?: string;
    /** Exa's MCP server; unreachable unless a test gives a fake (never the real one). */
    exaUrl?: string;
    searchPageUrl?: string;
    /** The MCP Registry (a fake); absent: a closed port, so searches find nothing. */
    mcpRegistryUrl?: string;
    /** Composio's API (a fake); absent: a closed port. */
    composioUrl?: string;
    /** Composio's MCP server for the sign-in path (a fake); absent: a closed port. */
    composioConnectUrl?: string;
    /** Where app logos come from (a fakeWeb); absent: the real network, which no test reaches. */
    logoFetch?: AppOptions["logoFetch"];
    /** APNs hosts (a FakeApns). */
    apnsHosts?: { sandbox: string; production: string };
    githubApi?: string;
    /** A clock the test moves; schedules then fire only when the test calls schedules.tick(). */
    clock?: () => number;
    /** A Tailscale helper to run (e.g. test/support/fake-tailscale); none by default. */
    tailscaleHelper?: string;
    /** The tailnet listener without the helper: a test's stand-in proxy reaches it (TailnetRouteTests). */
    tailnet?: boolean;
    /** settings.json tailscale.enabled at start (the built-in node is off by default). */
    tailscaleEnabled?: boolean;
    /** The machine's own Tailscale addresses as the server sees them (default: none, whatever this machine runs). */
    systemTailnet?: string[];
    /** The machine's own Tailscale name and certificate (default: none, whatever this machine runs). */
    systemCert?: CertSource;
    /** The Mac's Bonjour name for pairing links (default: none). */
    localHostName?: string;
    /** settings.json model.stableContext at start (default: the app's, on); false: the original layout. */
    stableContext?: boolean;
    /** Start on this home folder (a server restarted on its data), and leave it in place on stop. */
    home?: string;
    /** A gateway's policy file and identity key (hosted); default: none. */
    policyFile?: string;
    identityFile?: string;
    /** The first lm-attest a gateway delivered (design §4); default: none. */
    attestFile?: string;
    /** The machine's generation the cloud wrote (hosted); default: none. */
    generationFile?: string;
    /** The secrets file's key the cloud wrote (hosted); default: none (a key made in the data folder). */
    dataKeyFile?: string;
    /** settings.json pairing.localOnly at start (default true: tests pair without a relay). */
    pairingLocalOnly?: boolean;
    /** settings.json relay.url at start (default: none). */
    relayUrl?: string;
    /** A hosted machine's idle window before it asks to be suspended (default: the settings'). */
    idleMs?: number;
    /** A hosted machine's heartbeat interval (default 60 s). */
    heartbeatMs?: number;
    stuck?: AppOptions["stuck"];
    /** The volume's free space as the disk reserve sees it (default: the real disk's). */
    statfs?: AppOptions["statfs"];
    tickMs?: number;
    /** The container's engine user (design §6); the engines would start through sudo as it. */
    engineUser?: AppOptions["engineUser"];
    /** OpenCode's options (e.g. a short guard check-in window). */
    opencode?: AppOptions["opencode"];
    /** A chat's extra turn environment (stands in for the browser-harness gate's). */
    turnEnv?: AppOptions["turnEnv"];
    /** The model lists (a ModelCatalog on a fake fetch); default: the real one, which is never asked unless a test does. */
    modelCatalog?: AppOptions["modelCatalog"];
    /** Telemetry's uploads (design §21): how they're sent, and the ingestor's URL (default: none). */
    telemetry?: AppOptions["telemetry"];
    metrics?: AppOptions["metrics"];
    keepOpenMs?: number;
    /** Whether a chat's own reply may browse (default here true, as the browser tests were written; the app's false). */
    chatsBrowse?: boolean;
    /** How long a chat stays quiet before the memory pass reads it (default: an hour, so it stays out of tests). */
    memoryQuietMs?: number;
    /** Scheduled results' batching window (default here 100 ms; the app's is a minute). */
    resultWindowMs?: number;
    telemetryUrl?: string;
    /**
     * Start as a cloud move's target (src/move/target.ts): the receiver, the splice to `gateway`, the
     * handoff; resolves once it took the final copy and runs for real. Give it dataKeyFile and generationFile.
     */
    cloudMove?: { move: MoveFile; gateway: string; fetch?: typeof fetch };
  } = {},
): Promise<TestServer> {
  const home = opts.home ?? realpathSync(mkdtempSync(join(tmpdir(), "krewbot-test-")));
  // A live model's run keeps its folder (the engine's own record of every tool call, with inputs and outputs).
  const keep = !!opts.home || Object.keys(process.env).some((k) => k.startsWith("KREWBOT_LIVE"));
  if (keep && !opts.home) console.log(`krewbot test data kept: ${home}`);
  const removeHome = () => {
    if (!keep) rmSync(home, { recursive: true, force: true });
  };
  const reaper = reapWhenGone(home, !keep);
  // Servers without a Mac use the container's layout: /data, with the user folder inside it.
  const onMac = opts.onMac ?? true;
  const dataDir = !onMac ? join(home, "data") : join(home, "Library/Application Support/KrewBot");
  const userDir = !onMac ? join(dataDir, "files") : join(home, "KrewBot");
  mkdirSync(dataDir, { recursive: true });
  {
    // Tests pair on one machine with no relay: local-only codes are allowed unless a test turns them off.
    const file = join(dataDir, "settings.json");
    const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    writeFileSync(
      file,
      JSON.stringify(
        {
          pairing: { localOnly: opts.pairingLocalOnly ?? true },
          ...own,
          ...(opts.tailscaleEnabled !== undefined ? { tailscale: { enabled: opts.tailscaleEnabled } } : {}),
          ...(opts.stableContext !== undefined ? { model: { ...own.model, stableContext: opts.stableContext } } : {}),
          ...(opts.relayUrl !== undefined ? { relay: { url: opts.relayUrl } } : {}),
        },
        null,
        2,
      ),
    );
  }
  const fake = new ScriptedModel();
  const options: AppOptions = {
    dataDir,
    userDir,
    secrets: "file",
    home,
    ports: { internal: 0, lan: 0, tailnet: opts.tailscaleHelper || opts.tailnet ? 0 : null },
    modelUpstream: opts.liveToken ? undefined : (opts.modelUpstream ?? fake.url),
    tailscaleHelper: opts.tailscaleHelper ?? null,
    systemTailnet: () => opts.systemTailnet ?? [],
    systemCert: opts.systemCert ?? null,
    localHostName: opts.localHostName ?? null,
    // sandbox-exec is macOS only.
    sandbox: opts.sandbox ?? process.platform === "darwin",
    claude: {
      extraEnv: { HOME: home, ...(process.env.IS_SANDBOX ? { IS_SANDBOX: process.env.IS_SANDBOX } : {}) },
      ...(opts.claudeExecutable ? { executable: opts.claudeExecutable } : {}),
    },
    clock: opts.clock,
    autoSchedules: !opts.clock,
    autoCheckIn: false,
    tavilyUrl: opts.tavilyUrl,
    exaUrl: opts.exaUrl ?? "http://127.0.0.1:9/mcp",
    ...(opts.searchPageUrl ? { searchPageUrl: opts.searchPageUrl } : {}),
    mcpRegistryUrl: opts.mcpRegistryUrl ?? "http://127.0.0.1:9",
    composioUrl: opts.composioUrl ?? "http://127.0.0.1:9",
    composioConnectUrl: opts.composioConnectUrl ?? "http://127.0.0.1:9/mcp",
    // Never a Chrome window on the developer's Mac (it would show up on their screen): a test that really
    // needs a browser there says so with allowBrowser. Elsewhere (Linux CI, containers) Chrome runs as usual.
    ...(process.platform === "darwin" && !opts.allowBrowser
      ? {
          // A cloud move's target checks the browser starts (diagnostics.ts): a stand-in with blank tabs, as the SSH
          // move's fake container has (fake-host/no-browser.ts).
          browserLaunch: opts.cloudMove
            ? async () => standInBrowser()
            : () => Promise.reject(new Error("No browser in tests on a Mac (set allowBrowser in the test to use one)")),
        }
      : {}),
    ...(opts.browserLaunch ? { browserLaunch: opts.browserLaunch } : {}),
    ...(opts.browserMachine ? { browserMachine: opts.browserMachine } : {}),
    // App logos never come from the real web in tests: none, unless a test gives a fake web.
    logoFetch: opts.logoFetch ?? fakeWeb(() => new Response("not found", { status: 404 })),
    apnsHosts: opts.apnsHosts,
    githubApi: opts.githubApi,
    onMac,
    interfaces: opts.interfaces,
    ...(opts.statfs ? { statfs: opts.statfs } : {}),
    ...(opts.tickMs ? { tickMs: opts.tickMs } : {}),
    // Never the live relay from tests: a test that wants one sets relay.url.
    defaultRelayUrl: null,
    // Nor the live telemetry ingestor.
    defaultTelemetryUrl: opts.telemetryUrl ?? null,
    telemetry: opts.telemetry,
    metrics: opts.metrics,
    keepOpenMs: opts.keepOpenMs,
    chatsBrowse: opts.chatsBrowse ?? true,
    memoryQuietMs: opts.memoryQuietMs ?? 3_600_000,
    resultWindowMs: opts.resultWindowMs ?? 100,
    policyFile: opts.policyFile ?? join(home, "no-policy.json"),
    identityFile: opts.identityFile ?? join(home, "no-identity.json"),
    attestFile: opts.attestFile ?? join(home, "no-attest"),
    generationFile: opts.generationFile ?? join(home, "no-generation"),
    dataKeyFile: opts.dataKeyFile ?? join(home, "no-data-key"),
    idleMs: opts.idleMs,
    heartbeatMs: opts.heartbeatMs,
    stuck: opts.stuck,
    engineUser: opts.engineUser,
    opencode: opts.opencode,
    turnEnv: opts.turnEnv,
    modelCatalog: opts.modelCatalog,
    localModel: opts.localModel,
  };
  const move = opts.cloudMove;
  const app = move
    ? await receiveCloudMove({
        dataDir,
        userDir,
        move: move.move,
        gateway: move.gateway,
        fetch: move.fetch,
        dataKey: readFileSync(opts.dataKeyFile!, "utf8").trim(),
        generation: Number(readFileSync(opts.generationFile!, "utf8").trim()),
        secrets: () => new FileSecretStore(join(dataDir, "secrets.json"), secretKey(dataDir, {}, opts.dataKeyFile).key),
        // Checking the copy: only the internal listener, as main.ts starts it.
        startApp: (standby) =>
          startApp({ ...options, ...(standby ? { standby: true, ports: { internal: 0, lan: null, tailnet: null } } : {}) }),
      })
    : await startApp(options);
  const baseUrl = `http://127.0.0.1:${app.ports.internal}`;
  // Every test client checks each result and event against the protocol schemas.
  const clients: LocalMuseClient[] = [];
  const connect = async (url: string, token: string, o: ConnectOptions = {}) => {
    const c = await LocalMuseClient.connect(url, token, { ...o, checkContract: true });
    clients.push(c);
    return c;
  };
  let host: LocalMuseClient;
  let mainChatId: string;
  try {
    host = await connect(baseUrl, readFileSync(app.hostTokenPath, "utf8"));
    if (opts.configureModel !== false && !opts.home) {
      await host.call("settings.setModel", { provider: opts.provider ?? "claude-subscription", token: opts.liveToken ?? REAL_TOKEN });
    }
    mainChatId = (await host.call("chats.list", {})).chats.find((c) => c.kind === "main")!.id;
  } catch (err) {
    // Nothing to stop in afterAll when this throws: don't leave the server running.
    for (const c of clients) c.close();
    await app.stop();
    fake.stop();
    removeHome();
    reaper.stop();
    throw err;
  }

  const ask = async (chatId: string, text: string, o: { attachmentIds?: string[]; timeZone?: string; via?: "call" } = {}) => {
    const { message } = await host.call("messages.send", {
      chatId,
      text,
      attachmentIds: o.attachmentIds,
      timeZone: o.timeZone,
      via: o.via,
    });
    const done = await host.waitFor(
      (e) => isReplyAfter(e, chatId, message.id) && e.type === "message.upserted" && e.message.status !== "streaming",
      90_000,
    );
    await app.services.turns.idle(chatId); // includes after-reply work such as the memory commit
    return (done as Extract<EventEnvelope, { type: "message.upserted" }>).message;
  };

  return {
    app,
    fake,
    host,
    home,
    dirs: { dataDir, userDir },
    baseUrl,
    lanUrl: `https://127.0.0.1:${app.ports.lan}`,
    mainChatId,
    ask,
    connect,
    async stop() {
      for (const c of clients) c.close();
      try {
        await app.stop();
      } finally {
        fake.stop();
        removeHome();
        reaper.stop();
      }
      const violations = clients.flatMap((c) => c.contractViolations);
      if (violations.length) throw new Error(`The server broke the protocol:\n${violations.join("\n")}`);
    },
  };
}

/** A browser that opens blank tabs and nothing else: no window on the Mac. */
export function standInBrowser(): Engine {
  const tab = () => {
    let closed = false;
    const on = new Set<() => void>();
    return {
      closed,
      on(ev: string, fn: () => void) {
        if (ev === "close") on.add(fn);
      },
      async goto() {},
      async title() {
        return "";
      },
      url: () => "about:blank",
      async close() {
        if (closed) return;
        closed = true;
        for (const fn of on) fn();
      },
    };
  };
  return {
    cdp: undefined,
    newTab: async () => tab(),
    setCookies: async () => {},
    close: async () => {},
    onClose() {},
  } as unknown as Engine;
}

/**
 * The server's Chrome isn't our child (on a Mac it's started through `open`), so a test process that's
 * killed, crashes or hangs on its way out would leave it running, windows and all. A watcher outside the
 * process waits for it to go, then kills every Chrome on this server's profile and removes its home.
 * It ignores the signals a terminal sends the whole group (Ctrl-C). A server that stops normally does
 * the same itself.
 */
function reapWhenGone(home: string, removeHome: boolean) {
  const script = `trap '' INT TERM HUP
while kill -0 "$1" 2>/dev/null; do sleep 1; done
pkill -KILL -f "user-data-dir=$2/" 2>/dev/null
if [ "$3" = 1 ]; then rm -rf "$2"; fi`;
  const p = Bun.spawn(["/bin/sh", "-c", script, "reaper", String(process.pid), home, removeHome ? "1" : "0"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  p.unref();
  return {
    /** The server stopped: anything still on its profile goes now (a Chrome that ignored Browser.close). */
    stop() {
      Bun.spawnSync(["pkill", "-KILL", "-f", `user-data-dir=${home}/`], { stdout: "ignore", stderr: "ignore" });
      p.kill("SIGKILL");
    },
  };
}

function isReplyAfter(e: EventEnvelope, chatId: string, userMessageId: string): boolean {
  return e.type === "message.upserted" && e.message.chatId === chatId && e.message.author === "agent" && e.message.id > userMessageId;
}

/** The server's secrets file, decrypted (it's encrypted at rest; tests check what's in it). */
export function readSecrets(dataDir: string): string {
  const { key } = secretKey(dataDir);
  const store = new FileSecretStore(join(dataDir, "secrets.json"), key);
  return JSON.stringify((store as unknown as { read(): Record<string, string> }).read());
}

/**
 * Leaves nothing running for the next test: workers stopped, pending approvals rejected, every chat's turns done.
 * A worker or a woken agent still going on a slow machine (CI) otherwise takes the next test's scripted replies
 * and approvals.
 */
export async function settle(t: TestServer, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  for (const w of (await t.host.call("workers.list", {})).workers)
    if (w.state === "running" || w.state === "waiting") await t.host.call("workers.stop", { id: w.id }).catch(() => undefined);
  for (const a of (await t.host.call("approvals.list", { status: "pending" })).approvals)
    await t.host.call("approvals.decide", { id: a.id, decision: "reject" }).catch(() => undefined);
  for (;;) {
    const running = (await t.host.call("workers.list", {})).workers.some((w) => w.state === "running" || w.state === "waiting");
    // A turn in a chat the test deleted (a worker's wake after the delete) isn't listed, and takes the next test's
    // scripted replies just the same: wait for those too.
    const turns = t.app.services.turns as unknown as { running: Map<string, unknown>; queues: Map<string, unknown> };
    const listed = (await t.host.call("chats.list", { includeArchived: true })).chats.map((c) => c.id);
    const chats = new Set([...listed, ...turns.running.keys(), ...turns.queues.keys()]);
    const busy = await Promise.all(
      [...chats].map((id) => Promise.race([t.app.services.turns.idle(id).then(() => false), Bun.sleep(50).then(() => true)])),
    );
    if (!running && !busy.some(Boolean)) return;
    if (Date.now() > end) throw new Error("settle: something still running after the test");
    await Bun.sleep(100);
  }
}

export function textOf(m: Message): string {
  return m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
}
