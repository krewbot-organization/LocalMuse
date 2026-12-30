// use_file copies one approved file into the workspace's files/. The file checked against the forbidden list,
// shown on the card and copied is the file itself, links resolved; one put at the same path after the approval
// isn't copied; and the copy never goes through a link out of the workspace. The real server and engine; a
// scripted model.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropReadCopies } from "../../src/mcp/tools/outside-sandbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

let t: TestServer;
let outside: string;
let workspace: string;
beforeAll(async () => {
  t = await startTestServer({});
  outside = mkdtempSync(join(tmpdir(), "krewbot-use-file-"));
  workspace = join(t.dirs.userDir, "workspace");
  mkdirSync(workspace, { recursive: true });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  rmSync(outside, { recursive: true, force: true });
}, 30_000);

async function useFile(input: Record<string, unknown>): Promise<string> {
  t.fake.enqueue({ tools: [tool("use_file", input)] }, (req) => ({ text: lastResult(req) }));
  const reply = textOf(await t.ask(t.mainChatId, "use that file"));
  await t.app.services.turns.idle(t.mainChatId);
  return reply;
}

const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.tool === "use_file");

/** Approves the last use_file card as the user would; the agent is told and calls use_file again. Its result. */
async function approveAndRetry(input: Record<string, unknown>): Promise<{ action: string; result: string }> {
  const card = (await pending()).at(-1)!;
  let result = "";
  t.fake.enqueue({ tools: [tool("use_file", input)] }, (req) => {
    result = lastResult(req);
    return { text: "ok" };
  });
  const done = t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "ok",
    60_000,
  );
  await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
  await done;
  await t.app.services.turns.idle(t.mainChatId);
  return { action: card.action, result };
}

describe("use_file", () => {
  test("a link to KrewBot's own data is refused with no card", async () => {
    writeFileSync(join(t.dirs.dataDir, "host-token"), "not-a-real-token");
    symlinkSync(join(t.dirs.dataDir, "host-token"), join(workspace, "notes.txt"));
    const before = (await pending()).length;
    const reply = await useFile({ path: join(workspace, "notes.txt"), reason: "read my notes" });
    expect(reply).toContain("Refused");
    expect((await pending()).length).toBe(before);
  }, 60_000);

  test("the card shows the file itself, and another file put at that path after the approval isn't copied", async () => {
    const report = join(outside, "report.txt");
    writeFileSync(report, "the approved report");
    symlinkSync(report, join(workspace, "report-link.txt"));
    const input = { path: join(workspace, "report-link.txt"), reason: "summarise it" };
    expect(await useFile(input)).toContain("queued");
    const card = (await pending()).at(-1)!;
    expect(card.action).toContain(report);

    writeFileSync(join(outside, "other.txt"), "something else");
    renameSync(join(outside, "other.txt"), report);
    expect((await approveAndRetry(input)).result).not.toContain("Copied");
    const files = join(workspace, "files");
    expect(existsSync(files) ? readdirSync(files).map((f) => readFileSync(join(files, f), "utf8")) : []).not.toContain("something else");
  }, 60_000);

  test("an approved file is copied into files/, never through a link out of the workspace", async () => {
    const target = mkdtempSync(join(tmpdir(), "krewbot-use-file-target-"));
    try {
      rmSync(join(workspace, "files"), { recursive: true, force: true });
      symlinkSync(target, join(workspace, "files"));
      const doc = join(outside, "plan.txt");
      writeFileSync(doc, "the plan");
      const input = { path: doc, reason: "read the plan" };
      expect(await useFile(input)).toContain("queued");
      expect((await approveAndRetry(input)).result).not.toContain("Copied");
      expect(readdirSync(target)).toEqual([]);

      rmSync(join(workspace, "files"));
      expect(await useFile(input)).toContain("queued");
      expect((await approveAndRetry(input)).result).toContain("Copied");
      expect(readFileSync(join(workspace, "files", "plan.txt"), "utf8")).toBe("the plan");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  }, 60_000);
});

// The owner's own files in ~/Documents, ~/Desktop and ~/Downloads are read without a card (owner, 2026-12-22); the
// setting goes back to Ask per folder. Elsewhere, a secrets file, a link out, or a guest's chat: the card as before.
describe("use_file in the person's own folders", () => {
  const home = () => t.home;
  const place = (folder: string, name: string, text: string) => {
    mkdirSync(join(home(), folder), { recursive: true });
    writeFileSync(join(home(), folder, name), text);
    return join(home(), folder, name);
  };

  test("a file in ~/Documents, ~/Desktop or ~/Downloads comes at once; elsewhere, a secrets file or a link out still asks", async () => {
    for (const folder of ["Documents", "Desktop", "Downloads"]) {
      const before = (await pending()).length;
      const file = place(folder, `plan-${folder}.txt`, `the ${folder} plan`);
      expect(await useFile({ path: file, reason: "read the plan" })).toContain("Copied");
      expect((await pending()).length).toBe(before);
      expect(readFileSync(join(workspace, "files", `plan-${folder}.txt`), "utf8")).toBe(`the ${folder} plan`);
    }
    const asks = async (path: string) => {
      const before = (await pending()).length;
      const reply = await useFile({ path, reason: "read it" });
      return (await pending()).length > before || reply.includes("Refused");
    };
    expect(await asks(place("Projects", "plan.txt", "elsewhere"))).toBe(true);
    // Keys, credentials and a browser's saved data keep their card wherever they sit, by name or by what's inside.
    for (const [folder, name, text] of <Array<[string, string, string]>>[
      ["Documents", ".env", "TOKEN=x"],
      ["Documents", "prod.ENV", "TOKEN=x"],
      ["Documents/.ssh", "id_ed25519", "key"],
      ["Documents/.aws", "credentials", "[default]"],
      ["Downloads", "AuthKey_ABC.p8", "key"],
      ["Downloads", "server.pem", "cert"],
      ["Documents/Chrome/Default", "Web Data", "autofill"],
      ["Downloads", "gcp-sa.json", '{"type": "service_account", "private_key": "x"}'],
      ["Downloads", "notes.txt", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc"],
      ["Desktop", "setup.txt", "aws key AKIAABCDEFGHIJKLMNOP"],
    ])
      expect(await asks(place(folder, name, text)), `${folder}/${name}`).toBe(true);
    // A link in ~/Documents to a file outside the three folders.
    const away = place("Projects", "away.txt", "away");
    symlinkSync(away, join(home(), "Documents", "away-link.txt"));
    expect(await asks(join(home(), "Documents", "away-link.txt"))).toBe(true);
  }, 120_000);

  test("just_read: the copy goes when the answer is finished or stopped, and other files stay", async () => {
    const file = place("Documents", "scan_0042.txt", "car insurance until 18 April");
    const copies = () => (existsSync(join(workspace, "files/.just-read")) ? readdirSync(join(workspace, "files/.just-read")) : []);
    await useFile({ path: file, reason: "keep it" });
    let copy = "";
    const listed: unknown[] = [];
    const read = (then: { text: string; chunkDelayMs?: number }) =>
      t.fake.enqueue({ tools: [tool("use_file", { path: file, reason: "see what it is", just_read: true })] }, (req) => {
        copy = /workspace: (\S+\.txt)\./.exec(lastResult(req))![1]!;
        expect(readFileSync(copy, "utf8")).toBe("car insurance until 18 April");
        listed.push(...t.app.services.library.list().filter((i) => i.id.includes("just-read")));
        return then;
      });
    read({ text: "ok" });
    await t.ask(t.mainChatId, "what is that scan?");
    await t.app.services.turns.idle(t.mainChatId);
    expect(copy).toContain("/files/.just-read/");
    expect(copies()).toEqual([]);
    expect(listed).toEqual([]);

    copy = "";
    read({ text: "x".repeat(4000), chunkDelayMs: 100 });
    await t.host.call("messages.send", { chatId: t.mainChatId, text: "and again?" });
    while (!copy) await Bun.sleep(20);
    expect(copies()).toHaveLength(1);
    await t.host.call("turn.cancel", { chatId: t.mainChatId });
    await t.app.services.turns.idle(t.mainChatId);
    expect(copies()).toEqual([]);
    expect(existsSync(join(workspace, "files", "scan_0042.txt"))).toBe(true);
  }, 60_000);

  test("just_read in a worker: gone when the worker is done", async () => {
    const file = place("Documents", "scan_0043.txt", "lease until 30 September");
    let copy = "";
    let there = false;
    t.fake.enqueue(
      {
        tools: [{ name: "Agent", input: { description: "Read it", prompt: "Read it", subagent_type: "worker", run_in_background: true } }],
      },
      { text: "Started." },
    );
    t.fake.enqueueWorker({ tools: [tool("use_file", { path: file, reason: "see what it is", just_read: true })] }, (req) => {
      copy = /workspace: (\S+\.txt)\./.exec(lastResult(req))![1]!;
      there = existsSync(copy);
      return { text: "A lease." };
    });
    await t.ask(t.mainChatId, "have a worker read it");
    await until("the copy to go", () => copy !== "" && !existsSync(copy), 60_000);
    expect(there).toBe(true);
    await t.app.services.turns.idle(t.mainChatId);
  }, 90_000);

  test("approved to be read only: keeping the file needs its own card", async () => {
    const file = place("Projects", "deed.txt", "the deed");
    const cards = async () => (await pending()).filter((a) => a.action.includes("deed.txt"));
    await useFile({ path: file, reason: "read it", just_read: true });
    const [card] = await cards();
    expect(card!.action).toContain("the copy is deleted afterwards");
    // Told of the approval, the agent calls again without the flag.
    let result = "";
    t.fake.enqueue({ tools: [tool("use_file", { path: file, reason: "read it" })] }, (req) => {
      result = lastResult(req);
      return { text: "ok" };
    });
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await until("the second call", () => result !== "", 30_000);
    await t.app.services.turns.idle(t.mainChatId);
    expect(result).not.toContain("Copied");
    expect((await cards()).map((c) => c.id)).not.toContain(card!.id);
    expect(await cards()).toHaveLength(1);
    expect(existsSync(join(workspace, "files", "deed.txt"))).toBe(false);
  }, 60_000);

  test("a server that starts deletes what the last one left", async () => {
    const home = mkdtempSync(join(tmpdir(), "krewbot-left-"));
    const first = await startTestServer({ home });
    const left = join(first.dirs.userDir, "workspace/files/.just-read/abc");
    await first.stop();
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "passport.pdf"), "x");
    const second = await startTestServer({ home });
    expect(existsSync(left)).toBe(false);
    await second.stop();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test("copies left by a server that was killed go at the next start; a link in their place is left alone", () => {
    const own = mkdtempSync(join(tmpdir(), "krewbot-copies-"));
    mkdirSync(join(own, "files/.just-read/abc"), { recursive: true });
    writeFileSync(join(own, "files/.just-read/abc/passport.pdf"), "x");
    writeFileSync(join(own, "files/kept.pdf"), "x");
    dropReadCopies(own);
    expect(readdirSync(join(own, "files"))).toEqual(["kept.pdf"]);
    mkdirSync(join(own, "elsewhere/.just-read"), { recursive: true });
    rmSync(join(own, "files"), { recursive: true });
    symlinkSync(join(own, "elsewhere"), join(own, "files"));
    dropReadCopies(own);
    expect(existsSync(join(own, "elsewhere/.just-read"))).toBe(true);
    rmSync(own, { recursive: true, force: true });
  });

  test("Back to Ask turns a folder back to a card; a guest's chat always asks", async () => {
    const file = place("Downloads", "invoice.txt", "an invoice");
    const always = (await t.host.call("always.list", {})).always;
    const downloads = always.find((a) => a.kind === "read-files" && a.scope === "~/Downloads")!;
    expect(downloads.label).toBe(
      "Read your files in ~/Downloads without asking (what KrewBot reads there can end up in what it sends or posts)",
    );
    await t.host.call("always.backToAsk", { kind: "read-files", scope: "~/Downloads" });
    const before = (await pending()).length;
    expect(await useFile({ path: file, reason: "read it" })).toContain("queued");
    expect((await pending()).length).toBe(before + 1);
    // ~/Documents is still on: the owner's chat reads there freely, a guest's chat doesn't.
    const doc = place("Documents", "notes.txt", "notes");
    // A guest: on a hosted assistant, a device on another account with the guest's role on this one.
    const account = (t.app.services.account as unknown as { d: { hosted: () => unknown } }).d;
    const wasHosted = account.hosted;
    account.hosted = () => ({ ownerHash: "o".repeat(43) });
    const oh = "g".repeat(43);
    t.app.services.db
      .query("INSERT OR REPLACE INTO account_trust (oh, role, set_at) VALUES (?, 'guest', ?)")
      .run(oh, Math.floor(Date.now() / 1000));
    const devices = t.app.services.devices as unknown as {
      addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string; device: { id: string } }>;
      setAccount(id: string, a: { oh: string; joinedVia: "invite" }): unknown;
    };
    const { token, device } = await devices.addDevice("Guest's iPhone", "iphone", false);
    devices.setAccount(device.id, { oh, joinedVia: "invite" });
    const guest = await t.connect(t.baseUrl, token);
    const before2 = (await pending()).length;
    t.fake.enqueue({ tools: [tool("use_file", { path: doc, reason: "read it" })] }, (req) => ({ text: lastResult(req) }));
    await guest.call("messages.send", { chatId: t.mainChatId, text: "use that file" });
    await t.app.services.turns.idle(t.mainChatId);
    expect((await pending()).length).toBe(before2 + 1);
    expect(t.app.services.chats.askerOf(t.mainChatId)).toBe(oh);
    account.hosted = wasHosted;
  }, 120_000);
});
