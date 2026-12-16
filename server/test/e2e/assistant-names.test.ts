// Default name, explicit suggestions and renaming across devices.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, kvSet } from "../../src/db/database.ts";
import { FileSecretStore } from "../../src/secrets/secret-store.ts";
import { ASSISTANT_NAMES, drawAssistantName } from "../../src/settings/assistant-names.ts";
import { Settings } from "../../src/settings/settings.ts";
import { SettingsFile, type SettingsData } from "../../src/settings/settings-file.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { cli } from "../support/cli.ts";
import { startFakeGateway, type FakeGateway } from "../support/fake-gateway.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "krewbot-names-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("the list", () => {
  test("about 200 short first names, each once (ignoring case), never KrewBot", () => {
    expect(ASSISTANT_NAMES.length).toBeGreaterThanOrEqual(190);
    const keys = ASSISTANT_NAMES.map((n) => n.toLowerCase());
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain("krewbot");
    for (const n of ASSISTANT_NAMES) expect(n).toMatch(/^[A-Z][a-z]{1,7}$/);
  });

  test("a draw never gives a name to avoid (the account's, the switcher's), ignoring case; all taken: any", () => {
    const last = ASSISTANT_NAMES.at(-1)!;
    const avoid = ASSISTANT_NAMES.slice(0, -1).map((n, i) => (i % 2 ? n.toUpperCase() : ` ${n} `));
    for (let i = 0; i < 20; i++) expect(drawAssistantName(avoid)).toBe(last);
    for (let i = 0; i < 200; i++) {
      const n = drawAssistantName(["Juno", "Ada"]);
      expect(["Juno", "Ada", "KrewBot"]).not.toContain(n);
      expect(ASSISTANT_NAMES).toContain(n);
    }
    expect(ASSISTANT_NAMES).toContain(drawAssistantName(ASSISTANT_NAMES));
  });
});

describe("An existing assistant's name, at its first start on this version", () => {
  /** A server's settings as they were left by an older version, then started (and restarted) on this one. */
  function server(file: SettingsData | undefined, kv: Record<string, string> = {}) {
    const dir = tmp();
    const path = join(dir, "settings.json");
    if (file) writeFileSync(path, JSON.stringify(file));
    const db = openDatabase(join(dir, "db.sqlite"));
    for (const [k, v] of Object.entries(kv)) kvSet(db, k, v);
    const secrets = new FileSecretStore(join(dir, "secrets.json"), Buffer.alloc(32, 1));
    const start = () => new Settings(db, secrets, new SettingsFile(path, join(dir, "no-policy.json")));
    return { start, path };
  }

  test("new and legacy unnamed assistants keep KrewBot across restarts", () => {
    for (const file of [undefined, { fullAccess: true }, { assistantName: "KrewBot" }]) {
      const s = server(file);
      expect(s.start().assistantName).toBe("KrewBot");
      expect(s.start().assistantName).toBe("KrewBot");
      if (file?.fullAccess) expect(s.start().fullAccess).toBe(true);
    }
  });

  test("a restart after choosing a model does not skip an unfinished first run", async () => {
    const s = server(undefined);
    const settings = s.start();
    await settings.setModel("opencode-free", undefined);
    expect(s.start().setupDone).toBe(false);
    settings.finishSetup();
    expect(s.start().setupDone).toBe(true);
    expect(server({ model: { provider: "opencode-free" } }).start().setupDone).toBe(true);
  });

  test("a name a person gave is never touched, even KrewBot chosen on purpose", () => {
    const bob = server({ assistantName: "Bob" });
    expect(bob.start().assistantName).toBe("Bob");
    const chosen = server({ assistantName: "KrewBot" }, { "assistant.nameChosen": "1" });
    expect(chosen.start().assistantName).toBe("KrewBot");
  });

  test("an invalid settings.json isn't overwritten: the default is still usable", () => {
    const s = server({ assistantName: "KrewBot", fullAccess: "yes" } as unknown as SettingsData);
    s.start();
    expect(JSON.parse(readFileSync(s.path, "utf8"))).toEqual({ assistantName: "KrewBot", fullAccess: "yes" });
    writeFileSync(s.path, JSON.stringify({ assistantName: "KrewBot" }));
    expect(s.start().assistantName).toBe("KrewBot");
  });
});

describe("on a server", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer({});
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);

  test("explicit rename suggests one the device doesn't have, without saving it", async () => {
    const { assistantName } = await t.host.call("server.info", {});
    expect(assistantName).toBe("KrewBot");
    // The one name left: never the drawn one (a draw of the first name used to leave none).
    const left = ASSISTANT_NAMES.find((n) => n !== assistantName)!;
    const avoid = [assistantName, ...ASSISTANT_NAMES.filter((n) => n !== left && n !== assistantName)];
    expect(await t.host.call("settings.suggestAssistantName", { avoid })).toEqual({ name: left });
    expect((await t.host.call("server.info", {})).assistantName).toBe(assistantName);
  });

  test("the CLI shows, renames and redraws it (the container's setup)", async () => {
    const shown = await cli(t, ["name"]);
    expect(shown.out.trim()).toBe((await t.host.call("server.info", {})).assistantName);
    expect((await cli(t, ["name", "Grace", "Hopper"])).out).toContain("now called Grace Hopper");
    expect((await t.host.call("server.info", {})).assistantName).toBe("Grace Hopper");
    expect((await cli(t, ["name", "--another"])).code).toBe(0);
    const drawn = (await t.host.call("server.info", {})).assistantName;
    expect(ASSISTANT_NAMES).toContain(drawn);
  }, 30_000);
});

describe("a hosted assistant's name at its gateway", () => {
  let gw: FakeGateway;
  let t: TestServer;

  beforeAll(async () => {
    const key = await generateIdentity();
    gw = startFakeGateway({ aid: key.id, publicJwk: key.publicJwk, generation: 2, pendingGeneration: null });
    const dir = tmp();
    const files = { identityFile: join(dir, "identity"), policyFile: join(dir, "policy.json"), generationFile: join(dir, "generation") };
    writeFileSync(files.identityFile, JSON.stringify(await crypto.subtle.exportKey("jwk", key.privateKey)));
    writeFileSync(files.policyFile, JSON.stringify({ enforced: { gateway: { url: gw.url, idleMinutes: 15 } } }));
    writeFileSync(files.generationFile, "2\n");
    t = await startTestServer({ onMac: false, ...files });
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
    gw?.stop();
  }, 30_000);

  test("the up report carries its default name; a rename reaches the cloud's copy at once", async () => {
    const { assistantName } = await t.host.call("server.info", {});
    await until("the up report with the name", () => gw.assistantName === assistantName);
    expect(gw.of("lm-devices")[0]!.assistantName).toBe(assistantName);
    await t.host.call("settings.setAssistantName", { name: "Grace" });
    await until("the renamed copy", () => gw.assistantName === "Grace", 10_000);
    // Renamed in settings.json by hand (or by the assistant): the same.
    t.app.services.settings.file.update((d) => void (d.assistantName = "Ada Lovelace"));
    await until("the edited copy", () => gw.assistantName === "Ada Lovelace", 10_000);
  }, 30_000);
});
