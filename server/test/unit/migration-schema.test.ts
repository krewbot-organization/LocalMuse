// A move to a target on an older KrewBot stops before anything is copied: the target couldn't open this server's
// database. One from before targets told their schema refuses it at its check instead; both say so plainly.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA } from "../../src/db/database.ts";
import { CLOUD_FAILED, Migration, cloudFailText } from "../../src/migration/migration.ts";
import { receiveTransfer } from "../../src/migration/receiver.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 60_000);
afterAll(async () => {
  await t?.stop();
});

/** A move whose target answers its status with `status`; the paths it was asked for. */
function moveTo(status: Record<string, unknown>) {
  const m = new Migration({ services: t.app.services, secrets: t.app.services.secrets, checked: () => {} });
  const asked: string[] = [];
  (m as unknown as { call: (method: string, path: string, body?: unknown) => Promise<unknown> }).call = async (_m, path, body) => {
    asked.push(path);
    if (body instanceof ReadableStream || body instanceof Blob) await new Response(body).arrayBuffer();
    return path === "/transfer/status" ? status : {};
  };
  return { copy: () => (m as unknown as { copy(): Promise<void> }).copy(), asked };
}

test("a target on an older schema: nothing is copied, and the cloud move says the cloud isn't up to date", async () => {
  const { copy, asked } = moveTo({ state: "waiting", schema: SCHEMA - 1 });
  const err = await copy().catch((e: unknown) => e);
  expect(String(err)).toContain(`schema ${SCHEMA - 1}, this one ${SCHEMA}`);
  expect(cloudFailText(err)).toBe(CLOUD_FAILED.outdated);
  expect(asked).toEqual(["/transfer/status"]);
});

test("a target on the same schema, or one that doesn't tell it, gets the copy", async () => {
  for (const status of [{ state: "waiting", schema: SCHEMA }, { state: "waiting" }]) {
    const { copy, asked } = moveTo(status);
    await copy();
    expect(asked).toContain("/transfer/db");
  }
});

test("an older target's own refusal at the check says the same, not the generic Try again", () => {
  const refused = new Error(
    `/transfer/check: This database is from a newer KrewBot (schema ${SCHEMA}, this server knows 38). Update KrewBot.`,
  );
  expect(cloudFailText(refused)).toBe(CLOUD_FAILED.outdated);
});

test("the target tells its schema with its status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-receiver-"));
  let port = 0;
  void receiveTransfer({
    dataDir: dir,
    userDir: join(dir, "user"),
    code: "the-code",
    secrets: () => t.app.services.secrets,
    startApp: () => Promise.reject(new Error("not started here")),
    hostname: "127.0.0.1",
    port: 0,
    onListening: (p) => (port = p),
  });
  try {
    const r = await fetch(`http://127.0.0.1:${port}/transfer/status`, { headers: { authorization: "Bearer the-code" } });
    expect(await r.json()).toMatchObject({ state: "waiting", schema: SCHEMA });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
