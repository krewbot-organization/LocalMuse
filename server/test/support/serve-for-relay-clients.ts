// A real relay (localmuse-relay's Bun build, from the sibling checkout or RELAY_DIR) and a real server linked
// to it, for the Swift relay client's integration tests. Prints one JSON line: the relay's URL, the
// assistant's aid and public key (as a pairing link carries them), two QR tickets with their secrets, and two
// pairing links with both routes (and the LAN address to use them on);
// then runs until killed or stdin closes. A line `pass <did> <exp>` on stdin is answered with a JSON line
// {pass}: a pass the assistant signed for that device key, expiring at `exp` (seconds; for an expired one, D1).
// Exits 3 when there's no relay checkout (the tests skip).
//
// `--attest`: the relay attests devices (ATTEST=required, PROTOCOL.md "Device attestation") with test stand-ins
// for Apple: DeviceCheck faked (devices by name), App Attest from the relay's test CA, a fake mailer, accounts
// in memory. The server joins the relay by DeviceCheck (relay.registerDevice), as the Mac app does. With a
// checkout of the cloud (CLOUD_DIR, default ../localmuse-cloud) there's a hosted assistant too: the cloud runs
// locally (its scripts/local-cloud.ts: Postgres, the admin pod on its fake pool, the gateway and the console, the
// relay trusting the admin's and the gateway's keys), the admin API makes the assistant on a KrewBot account (an
// Apple ID with no device yet: `place` registers it with the relay and writes the account's owner hash into its
// policy, apple-sign-in-spec §6), and a second real server boots as its Machine on the config files `place` wrote;
// the first line then carries `hostedAid`, `hostedOh`, `hostedJwk` (its key), `hostedSub` (the account's Apple ID) and
// `accountsUrl` (the cloud's accounts service, where a device signs in for the account's voucher, D115). A device joins it as the account's first device: an
// lm-join on its connect and, in its hello, `join {apple, chain: []}` with a token from `appleToken`. Stand-in Apple, operator and cloud actions are JSON
// lines on stdin, {"cmd": …}, each answered in order with {"answer": …} or {"answerError": "…"}:
//   dcToken {hw}                 a fresh DeviceCheck token of device `hw` (base64, as DCDevice gives it)
//   dcBits {hw}                  `hw`'s two bits at (fake) Apple
//   aaKey {}                     a new App Attest key: {keyId} (base64, as DCAppAttestService gives it)
//   aaAttest {keyId, hash}       its attestation object over a client data hash (base64 both ways)
//   aaAssert {keyId, hash}       an assertion by it over a client data hash
//   mailCode {email}             the code last emailed to `email`
//   ban {did}                    the operator bans a device key (POST /v1/admin/ban)
//   appleToken {nonce}           an identity token from the cloud's stand-in Apple for the hosted account's Apple ID,
//                                bound to `nonce` (the device key's JOIN_NONCE, apple-sign-in-spec §1): {token}
//   mirrored {did}               whether the cloud's copy of the hosted assistant's devices has `did`
//   link {}                      a new pairing link with both routes (pairing spends every open code, S4)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startTestServer } from "./harness.ts";
import { kvSet } from "../../src/db/database.ts";
import { loadIdentity } from "../../src/relay/identity.ts";
import { sign } from "../../src/relay/signed.ts";
import { accountHash } from "../../src/account/apple.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
if (!existsSync(join(RELAY_DIR, "src/bun.ts"))) process.exit(3);
const CLOUD_DIR = process.env.CLOUD_DIR ?? resolve(import.meta.dir, "../../../../localmuse-cloud");

const ATTEST = process.argv.includes("--attest");
const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
// No accounts: nothing gets TURN, so the peers connect directly (host candidates), as on one network. A short
// idle time (RELAY_IDLE_MS): a connected channel must outlive it, as the relay lets go once it's connected.
const RELAY_IDLE_MS = 1000;
const apple = ATTEST ? await standInApple() : undefined;
const relayOptions = { port: 0, turn: new FakeTurn(), idleTimeoutMs: RELAY_IDLE_MS, ...(apple?.relayOptions ?? {}) };
let relay!: { url: string; stop(): void };
const hosted = ATTEST && existsSync(join(CLOUD_DIR, "scripts/local-cloud.ts")) ? await hostedAssistant() : undefined;
relay ??= startRelay(relayOptions);
const t = await startTestServer();
t.app.services.settings.finishSetup();
t.fake.fallback = (req) => ({ text: `You said: ${req.lastUser.split("</context>").pop()!.trim()}` });
const file = join(t.dirs.dataDir, "settings.json");
writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
// Without attestation the relay serves any aid; the server links only as the Mac app's does (D176): registered by
// DeviceCheck, which pairing links then carry as the relay route (design §4).
if (!apple) kvSet(t.app.services.db, "relay.registeredBy", "device");
// With attestation on, the relay serves only registered assistants: the server joins by DeviceCheck first, as
// the Mac app has it do (relay.registerDevice), and pairing links then carry both routes.
if (apple) {
  for (const end = Date.now() + 15_000; (await t.host.call("relay.status", {})).url !== relay.url; await Bun.sleep(50))
    if (Date.now() > end) throw new Error("the server didn't read the relay URL");
  await t.host.call("relay.registerDevice", { deviceCheck: apple.dc.token("home-mac") });
}
for (const end = Date.now() + 15_000; ; await Bun.sleep(50)) {
  if ((await t.host.call("relay.status", {})).link === "ready") break;
  if (Date.now() > end) throw new Error("the server didn't link to the relay");
}
const { aid } = await t.host.call("relay.status", {});
const tickets = [await t.app.services.relayGate.issueTicket(), await t.app.services.relayGate.issueTicket()];
const s = t.app.services;
const bothLinks = [
  await s.pairingLink((await s.devices.createPairingCode()).code),
  await s.pairingLink((await s.devices.createPairingCode()).code),
];
// The assistant's public key, as a pairing link's k carries it: the one in its ticket's header.
const header = JSON.parse(Buffer.from(tickets[0]!.ticket.split(".")[0]!, "base64url").toString("utf8")) as { jwk: unknown };

console.log(
  JSON.stringify({
    relayUrl: relay.url,
    relayIdleMs: RELAY_IDLE_MS,
    aid,
    assistantJwk: header.jwk,
    tickets,
    bothLinks,
    lanUrl: t.lanUrl,
    mainChatId: t.mainChatId,
    ...(hosted
      ? { hostedAid: hosted.aid, hostedOh: hosted.oh, hostedJwk: hosted.jwk, hostedSub: hosted.sub, accountsUrl: hosted.accountsUrl }
      : {}),
  }),
);
const stop = async () => {
  await t.stop();
  await hosted?.stop();
  relay.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdin.on("end", stop);
const identity = await loadIdentity(t.app.services.secrets, "/nonexistent"); // the assistant's own key
let input = "";
// One line at a time, in order: each answer follows its question.
let queue = Promise.resolve();
process.stdin.on("data", (chunk) => {
  input += chunk.toString();
  for (let i = input.indexOf("\n"); i >= 0; i = input.indexOf("\n")) {
    const line = input.slice(0, i).trim();
    input = input.slice(i + 1);
    queue = queue.then(() => answer(line));
  }
});

async function answer(line: string): Promise<void> {
  if (line.startsWith("{")) {
    let out: string;
    try {
      const m = JSON.parse(line) as Record<string, string> & { cmd: string };
      if (!apple) throw new Error("not started with --attest");
      out = JSON.stringify({
        answer:
          m.cmd === "link"
            ? { link: await s.pairingLink((await s.devices.createPairingCode()).code) }
            : m.cmd === "appleToken" || m.cmd === "mirrored"
              ? await hostedCommand(m)
              : await apple.command(m),
      });
    } catch (e) {
      out = JSON.stringify({ answerError: String((e as Error).message ?? e) });
    }
    return void console.log(out);
  }
  const [cmd, did, exp] = line.split(" ");
  if (cmd !== "pass" || !did || !exp) return;
  const pass = await sign("lm-pass", { aid, did, iat: Number(exp) - 30 * 86_400, exp: Number(exp) }, identity);
  console.log(JSON.stringify({ pass }));
}

/**
 * Apple's services for an attesting relay, as test stand-ins (the relay's own: FakeDeviceCheck, the App Attest
 * test CA). What the relay is started with, and the stdin commands.
 */
async function standInApple() {
  const { attestConfig } = await import(join(RELAY_DIR, "src/attest.ts"));
  const { FakeDeviceCheck } = await import(join(RELAY_DIR, "src/devicecheck.ts"));
  const { FakeMailer } = await import(join(RELAY_DIR, "src/mail.ts"));
  const relaySigned = await import(join(RELAY_DIR, "src/signed.ts"));
  const { FakeAppAttest, b64 } = await import(join(RELAY_DIR, "test/support/appattest-fake.ts"));
  // The published app's App ID (team ID . bundle ID): App Attest's relying party.
  const APP_ID = "6AQ67LPTC4.com.krewbot.ios";
  const ADMIN = "admin-token-for-tests";
  const fake = await FakeAppAttest.create();
  const dc = new FakeDeviceCheck();
  const mailer = new FakeMailer();
  const relayKey = await relaySigned.generateIdentity();
  const config = await attestConfig(
    {
      ATTEST: "required",
      ATTEST_ENV: "production",
      ATTEST_KEYS: JSON.stringify(await crypto.subtle.exportKey("jwk", relayKey.privateKey)),
      ATTEST_SEAL_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      ATTEST_APP_IDS: APP_ID,
      ATTEST_POW_BITS: "4", // some work, so the apps' proof of work is exercised
      ADMIN_TOKEN: ADMIN,
    },
    "bun",
  );
  config.roots = [fake.root];
  config.perCallerPerHour = 100_000; // every test device calls from this machine
  const many = 100_000;
  const relayOptions = {
    mailer,
    accountsFile: ":memory:",
    limits: {
      connectsPerIp: many,
      connectsPerDid: many,
      connectsPerAid: many,
      codeEmailsPerIpPerHour: many,
      codeEmailsPerDomainPerDay: many,
      // The device cap is paused at the real relays (D132, DEVICE_CAP unset); on here so the apps' cap tests run.
      deviceCap: true,
    },
    attest: config,
    deviceCheck: dc,
  };
  const keys = new Map<string, unknown>();
  const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
  const key = (keyId: string) => {
    const k = keys.get(keyId);
    if (!k) throw new Error(`no App Attest key ${keyId}`);
    return k;
  };

  return {
    dc,
    adminToken: ADMIN,
    relayOptions,
    async command(m: Record<string, string> & { cmd: string }): Promise<unknown> {
      switch (m.cmd) {
        case "dcToken":
          return { token: dc.token(m.hw!) };
        case "dcBits":
          return dc.devices.get(m.hw!) ?? { bit0: false, bit1: false };
        case "aaKey": {
          const k = await fake.generateKey();
          keys.set(k.keyIdBase64, k);
          return { keyId: k.keyIdBase64 };
        }
        case "aaAttest":
          return { attestation: b64(await fake.attestHash(key(m.keyId!), fromB64(m.hash!), { appId: APP_ID })) };
        case "aaAssert":
          return { assertion: b64(await fake.assertHash(key(m.keyId!), fromB64(m.hash!), { appId: APP_ID })) };
        case "mailCode": {
          const mail = mailer.last(m.email!);
          const code = mail && /\b(\d{6})\b/.exec(mail.text)?.[1];
          if (!code) throw new Error(`no code emailed to ${m.email}`);
          return { code };
        }
        case "ban": {
          const r = await fetch(`${relay.url.replace("ws://", "http://")}/v1/admin/ban`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
            body: JSON.stringify({ did: m.did }),
          });
          if (!r.ok) throw new Error(`ban: ${r.status}`);
          return {};
        }
        default:
          throw new Error(`unknown command ${m.cmd}`);
      }
    },
  };
}
process.stdin.resume();

async function hostedCommand(m: Record<string, string>): Promise<unknown> {
  if (!hosted) throw new Error("no hosted assistant (no checkout of the cloud: CLOUD_DIR)");
  if (m.cmd === "appleToken") return { token: await hosted.appleToken(m.nonce!) };
  return { mirrored: await hosted.mirrored(m.did!) };
}

/**
 * The cloud, run locally from its checkout (CLOUD_DIR's scripts/local-cloud.ts), around this harness's relay (started
 * here, trusting the cloud's keys), and a hosted assistant on it: the admin API creates it on a KrewBot account (an
 * Apple ID with no device yet, so the first device to join becomes its root, D172), with room for 10 iPhones (a
 * customer quota; the change re-registers the aid with the relay) so the gateway's monthly voucher limit, not the
 * relay's device cap, is what stops a 4th device. A real server boots as its Machine on the files `place` wrote,
 * mapped from /run to a folder here, reading the account's log from the cloud's accounts service.
 */
async function hostedAssistant() {
  const { LocalCloud, IDENTITY_FILE, DATA_KEY_FILE, POLICY_FILE, GENERATION_FILE, ATTEST_FILE } = await import(
    join(CLOUD_DIR, "scripts/local-cloud.ts")
  );
  const { parseTrustedGateways } = await import(join(RELAY_DIR, "src/gateways.ts"));
  const cloud = new LocalCloud({
    relay: async (trust: { relayKey: unknown; trustedGateways: string }) => {
      relay = startRelay({ ...relayOptions, relayKey: trust.relayKey, trustedGateways: parseTrustedGateways(trust.trustedGateways) });
      return { url: relay.url, adminToken: apple!.adminToken };
    },
  });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-hosted-")));
  let machine: Awaited<ReturnType<typeof startTestServer>> | undefined;
  const stop = async () => {
    await machine?.stop();
    rmSync(home, { recursive: true, force: true });
    await cloud.stop();
  };
  const api = async (method: string, path: string, body?: object) => {
    const r = await cloud.adminApi(method, path, body);
    if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as Record<string, any>;
  };
  // The hosted account's Apple ID, and its account (a customer with an owner hash and an account code, no root yet).
  const SUB = "001234.hosted";
  const oh = await accountHash(SUB);
  const customer = crypto.randomUUID();
  try {
    await cloud.start();
    await cloud.adminSql`INSERT INTO customers (id, email, email_private, plan, created_at, oh, code, root)
      VALUES (${customer}, ${"hosted@privaterelay.appleid.com"}, ${true}, ${"free"}, ${Math.floor(Date.now() / 1000)}, ${oh}, ${"HSTD-7K2M"}, ${null})`;
    // Its Apple ID's account, so a device signs in to this customer (the account's voucher, D115).
    await cloud.adminSql`INSERT INTO accounts (id, customer, created_at, apple_sub)
      VALUES (${crypto.randomUUID()}, ${customer}, ${Math.floor(Date.now() / 1000)}, ${SUB})`;
    const a = await api("POST", "/v1/assistants", { customer });
    await api("PATCH", `/v1/customers/${customer}`, { quotas: { max_iphones: 10 } });
    // shortcut: the account's root on the accounts service is a stand-in key ID, set after the assistant's policy was
    // written without one (so the first device to join becomes the assistant's root); signed-in devices here are never
    // approved on the account, so nothing approves a second one. A real account's root is its first signed-in device.
    await cloud.adminSql`UPDATE customers SET root = ${"r".repeat(43)} WHERE id = ${customer}`;
    const spec = cloud.machines().find((m: { id: string }) => m.id === a.machineId)?.spec as { files: Record<string, string> };
    if (!spec) throw new Error(`no Machine ${a.machineId} in the fake pool`);
    const files: Record<string, string> = {
      [IDENTITY_FILE]: "identity.json",
      [DATA_KEY_FILE]: "data-key",
      [POLICY_FILE]: "policy.json",
      [GENERATION_FILE]: "generation",
      [ATTEST_FILE]: "attest", // the relay's first lm-attest for it (absent when the relay doesn't attest)
    };
    mkdirSync(join(home, "run"));
    const at = (cloudPath: string) => join(home, "run", files[cloudPath]!);
    for (const [path, content] of Object.entries(spec.files)) {
      if (!files[path]) throw new Error(`place wrote ${path}, which this harness doesn't map`);
      writeFileSync(at(path), content);
    }
    // The account's log comes from the cloud's accounts service (never the live one); Apple's keys from its stand-in.
    mkdirSync(join(home, "data"), { recursive: true });
    writeFileSync(
      join(home, "data", "settings.json"),
      JSON.stringify({ cloud: { url: cloud.accountsUrl }, account: { appleKeysUrl: cloud.appleKeysUrl } }),
    );
    machine = await startTestServer({
      onMac: false,
      home,
      policyFile: at(POLICY_FILE),
      identityFile: at(IDENTITY_FILE),
      attestFile: at(ATTEST_FILE),
      generationFile: at(GENERATION_FILE),
      dataKeyFile: at(DATA_KEY_FILE),
    });
    machine.app.services.settings.finishSetup();
    for (const end = Date.now() + 15_000; (await machine.host.call("relay.status", {})).link !== "ready"; await Bun.sleep(50))
      if (Date.now() > end) throw new Error("the hosted assistant didn't link to the relay");
    // On the account, from its policy, with no device yet: the first to join becomes its root.
    const owner = machine.app.services.account.owner();
    if (owner?.oh !== oh || !machine.app.services.account.hosted || owner.root)
      throw new Error(`the hosted assistant isn't on the account: ${JSON.stringify(owner)}`);
    return {
      aid: a.aid as string,
      oh,
      jwk: machine.app.services.account.status().publicJwk,
      sub: SUB,
      accountsUrl: cloud.accountsUrl as string,
      appleToken: (nonce: string) => cloud.appleToken(SUB, nonce) as Promise<string>,
      mirrored: async (did: string) => ((await api("GET", `/v1/assistants/${a.id}`)).devices as string[]).includes(did),
      stop,
    };
  } catch (e) {
    await stop();
    relay?.stop();
    throw e;
  }
}
