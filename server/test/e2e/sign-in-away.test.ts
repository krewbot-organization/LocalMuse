// "Sign in with Claude" from an iPhone, through a real server: the phone starts the sign-in, leaves for Safari to
// get the code (iOS lets the app's connection go, and its relay session ends), and comes back on a new
// connection. The sign-in must still be waiting there, and the pasted code must finish it (seen live 2026-11-23).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { fakeClaude } from "../support/scripted-sign-in.ts";
import { pairDevice } from "../../src/client/client.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ claudeExecutable: fakeClaude(), configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const notices = async () =>
  (await t.host.call("messages.list", { chatId: t.mainChatId, limit: 200 })).messages
    .flatMap((m) => m.parts)
    .filter((p) => p.type === "card" && p.card === "notice")
    .map((p) => (p as { notice?: { text: string } }).notice?.text);

test("a sign-in started on the phone survives the phone's connection closing; the code pasted after reconnecting finishes it", async () => {
  t.app.services.settings.finishSetup(); // changes from another device are announced once set up
  const { code } = await t.app.services.devices.createPairingCode();
  const paired = await pairDevice(t.baseUrl, code, "Alex's iPhone", "iphone");
  const phone = await t.connect(t.baseUrl, paired.token);
  const { id, state } = await phone.call("settings.signIn.start", { provider: "claude-subscription", here: false });
  expect(state).toMatchObject({ phase: "waiting", canPasteCode: true });
  // Starting isn't changing the model: a start tried again (or given up) said so each time (2026-11-24).
  const before = (await notices()).length;
  phone.close(); // to Safari: the app lets its connection go

  await Bun.sleep(1500);
  const back = await t.connect(t.baseUrl, paired.token);
  expect((await back.call("settings.signIn.status", { id })).state).toMatchObject({ phase: "waiting", canPasteCode: true });
  await back.call("settings.signIn.code", { id, code: "abc#123" });
  let now = (await back.call("settings.signIn.status", { id })).state;
  for (let i = 0; i < 100 && now.phase === "waiting"; i++) {
    await Bun.sleep(50);
    now = (await back.call("settings.signIn.status", { id })).state;
  }
  expect(now).toEqual({ phase: "done", provider: "claude-subscription" });
  // Signed in: the model changed, said once.
  let said = (await notices()).slice(before);
  for (let i = 0; i < 40 && said.length === 0; i++) {
    await Bun.sleep(50);
    said = (await notices()).slice(before);
  }
  expect(said).toEqual(["Changing the model, from Alex's iPhone."]);
  back.close();
}, 60_000);
