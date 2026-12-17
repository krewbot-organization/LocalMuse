// Run only against a fresh Android emulator with the debug and test APKs installed.
import { startTestServer } from "../../server/test/support/harness.ts";
import {
  decodePairingLink,
  encodePairingLink,
} from "../../server/src/protocol/http.ts";

const serial = process.env.ANDROID_SERIAL;
if (!serial?.match(/^emulator-\d+$/))
  throw Error("Set ANDROID_SERIAL to the dedicated test emulator");
const t = await startTestServer();
const port = "tcp:" + t.app.ports.lan;
function adb(...args: string[]) {
  return Bun.spawn(["adb", "-s", serial!, ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
}
try {
  const { chats, approvals, spaces, tracking, feed } = t.app.services;
  const { chat } = await t.host.call("chats.create", {
    title: "Test conversation",
  });
  chats.addMessage(chat.id, "agent", [{ type: "text", text: "Test history" }]);
  approvals.queue(t.mainChatId, "Bash", "{}", "Review synthetic change", {
    kind: "push-code",
  });
  spaces.save("example", "Test space", "<html><body>Example</body></html>");
  tracking.track(t.mainChatId, { title: "Check tickets", status: "Open" });
  feed.post(
    { title: "Train timetable", body: "Leaves at noon." },
    { sourceType: "gmail", sourceRef: "gmail:test" },
    "test",
  );
  t.fake.enqueue({ text: "Received" });
  await t.host.call("passcode.set", { code: "2468" });
  const payload = decodePairingLink(
    (await t.host.call("pairing.create", {})).link,
  );
  payload.addresses = ["wss://127.0.0.1:" + t.app.ports.lan];
  if (await adb("reverse", port, port).exited)
    throw Error("ADB reverse failed");
  const test = adb(
    "shell",
    "am",
    "instrument",
    "-w",
    "-e",
    "badPin",
    encodePairingLink({ ...payload, fingerprint: "0".repeat(64) }),
    "-e",
    "syntheticLink",
    encodePairingLink(payload),
    "com.krewbot.android.test/androidx.test.runner.AndroidJUnitRunner",
  );
  const output = await new Response(test.stdout).text();
  console.log(output.replace(/krewbot:\/\/pair\?\S+/g, "[redacted]"));
  if ((await test.exited) || !output.includes("OK (2 tests)"))
    throw Error("Phone tests failed");
  await t.app.services.turns.idle(chat.id);
  const history = await t.host.call("messages.list", { chatId: chat.id });
  const sent = history.messages.filter((m) => m.author === "user");
  if (sent.length !== 1 || !sent[0]?.clientMsgId)
    throw Error("Missing send identity");
  if (!t.host.events.some((e) => e.type === "feed.seen"))
    throw Error("Feed still unseen");
  console.log("Server confirmed the send identity and Feed read state.");
} finally {
  await adb("reverse", "--remove", port).exited;
  await t.stop();
}
