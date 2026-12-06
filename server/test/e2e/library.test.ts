import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const get = (id: string, token = readFileSync(t.app.hostTokenPath, "utf8")) =>
  fetch(`${t.baseUrl}/library/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } });

describe("library", () => {
  test("lists documents the agent made and files the user attached; previews, searches and deletes them", async () => {
    // The agent writes a document and an image into the workspace with its own tools.
    t.fake.enqueue(
      {
        tools: [
          {
            name: "Bash",
            input: { command: "mkdir -p reports && printf 'Q3 numbers' > reports/q3-summary.md && printf 'PNGDATA' > chart.png" },
          },
        ],
      },
      { text: "Saved." },
    );
    const changed = t.host.waitFor((e) => e.type === "library.changed", 60_000);
    await t.ask(t.mainChatId, "write the report");
    await changed;

    // The user attaches a file.
    const upload = await fetch(`${t.baseUrl}/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${readFileSync(t.app.hostTokenPath, "utf8")}`,
        "x-filename": "lease.pdf",
        "content-type": "application/pdf",
      },
      body: "%PDF-lease",
    });
    const { attachment } = (await upload.json()) as { attachment: { id: string } };

    const { items } = await t.host.call("library.list", {});
    const byName = Object.fromEntries(items.map((i) => [i.name, i]));
    expect(byName["q3-summary.md"]).toMatchObject({
      id: "ws:reports/q3-summary.md",
      source: "workspace",
      path: "reports/q3-summary.md",
      kind: "file",
      mime: "text/markdown",
      size: 10,
    });
    expect(byName["chart.png"]).toMatchObject({ kind: "image", mime: "image/png" });
    expect(byName["lease.pdf"]).toMatchObject({ id: `att:${attachment.id}`, source: "attachment", kind: "file" });
    // Attachment copies in workspace/attachments aren't listed twice.
    expect(items.filter((i) => i.name === "lease.pdf").length).toBe(1);

    const res = await get("ws:reports/q3-summary.md");
    expect(res.headers.get("content-type")).toBe("text/markdown");
    expect(res.headers.get("content-disposition")).toStartWith("inline;");
    expect(await res.text()).toBe("Q3 numbers");
    expect(await (await get(`att:${attachment.id}`)).text()).toBe("%PDF-lease");
    const download = await fetch(`${t.baseUrl}/library/${encodeURIComponent("ws:reports/q3-summary.md")}?download`, {
      headers: { authorization: `Bearer ${readFileSync(t.app.hostTokenPath, "utf8")}` },
    });
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''q3-summary.md");

    const { hits } = await t.host.call("search.query", { q: "q3 summary" });
    expect(hits.some((h) => h.kind === "library" && h.item.name === "q3-summary.md")).toBe(true);

    await t.host.call("library.delete", { id: "ws:reports/q3-summary.md" });
    expect(existsSync(join(t.dirs.userDir, "workspace/reports/q3-summary.md"))).toBe(false);
    await t.host.call("library.delete", { id: `att:${attachment.id}` });
    const after = (await t.host.call("library.list", {})).items.map((i) => i.name);
    expect(after).not.toContain("q3-summary.md");
    expect(after).not.toContain("lease.pdf");
  }, 60_000);

  test("only workspace files can be reached: no escaping, no hidden files, no symlinks out", async () => {
    const ws = join(t.dirs.userDir, "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, ".secret"), "hidden");
    symlinkSync(join(t.dirs.dataDir, "host-token"), join(ws, "token-link"));
    for (const id of ["ws:../memory/SOUL.md", "ws:.secret", "ws:token-link", "ws:/etc/hosts", "nope"]) {
      expect((await get(id)).status).toBe(404);
    }
    expect((await get("ws:chart.png", "not-a-token")).status).toBe(401);
    await expect(t.host.call("library.delete", { id: "ws:../memory/MEMORY.md" })).rejects.toThrow();
    expect(existsSync(join(t.dirs.userDir, "memory/MEMORY.md"))).toBe(true);
    expect((await t.host.call("library.list", {})).items.map((i) => i.name)).not.toContain(".secret");
  });

  test("memory pages that lead out of the wiki are neither read nor written (a symlink the agent made)", async () => {
    const memory = join(t.dirs.userDir, "memory");
    const tokenPath = join(t.dirs.dataDir, "host-token");
    const token = readFileSync(tokenPath, "utf8");
    rmSync(join(memory, "MEMORY.md"), { force: true });
    symlinkSync(tokenPath, join(memory, "MEMORY.md"));
    rmSync(join(memory, "SOUL.md"), { force: true });
    symlinkSync(tokenPath, join(memory, "SOUL.md"));
    expect(t.app.services.wiki.read("MEMORY.md")).toBe("");
    expect(t.app.services.wiki.read("../../Library/x")).toBe("");
    // A write replaces the link with a page of its own (no-links.ts writeInside), never writes through it.
    await t.host.call("memory.set", { page: "soul", text: "overwritten" }).catch(() => {});
    expect(readFileSync(tokenPath, "utf8")).toBe(token);
  });

  test("files are served as files: the token only in the header, never run as a page", async () => {
    const token = readFileSync(t.app.hostTokenPath, "utf8");
    const ws = join(t.dirs.userDir, "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "page.html"), "<script>alert(1)</script>");
    expect((await fetch(`${t.baseUrl}/library/${encodeURIComponent("ws:page.html")}?token=${token}`)).status).toBe(401);
    const r = await get("ws:page.html");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe("sandbox");
  });

  test("Tracking items show up in search too", async () => {
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__track", input: { title: "Renew car insurance", status: "Quote expires Friday" } }] },
      { text: "ok" },
    );
    await t.ask(t.mainChatId, "track the insurance");
    const { hits } = await t.host.call("search.query", { q: "insurance" });
    expect(hits.some((h) => h.kind === "tracking" && h.item.title === "Renew car insurance")).toBe(true);
  }, 60_000);
});
