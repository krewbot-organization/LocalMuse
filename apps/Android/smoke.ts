// Run only against a fresh Android emulator with the debug and test APKs installed.
import {
  standInBrowser,
  startTestServer,
} from "../../server/test/support/harness.ts";
import {
  decodePairingLink,
  encodePairingLink,
} from "../../server/src/protocol/http.ts";

const serial = process.env.ANDROID_SERIAL;
if (!serial?.match(/^emulator-\d+$/))
  throw Error("Set ANDROID_SERIAL to the dedicated test emulator");
const t = await startTestServer({
  browserLaunch: async () => standInBrowser(),
});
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
  t.app.services.schedules.create({
    kind: "task",
    title: "Weekly report",
    prompt: "Create report",
    chatId: chat.id,
    timeZone: "UTC",
    when: { at: "2035-01-01T10:00" },
  });
  let typed = "";
  const tab = await t.app.services.browsers.openPage(
    t.mainChatId,
    "about:blank",
  );
  tab.page.type = async (text) => {
    typed += text;
  };
  spaces.save(
    "example",
    "Test space",
    `<html><body><button id="mark">Mark read</button>
    <script>
    krewbot.load().then(state => { if (state?.done) mark.textContent = "Finished" });
    mark.onclick = async () => { await krewbot.save({done:true}); mark.textContent="Finished" }
    </script></body></html>`,
  );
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
  let approved = 0;
  for (const method of [
    "invalidLink",
    "manageChat",
    "pairedJourney",
    "settingsAndSharing",
    "approvalAndFeed",
  ]) {
    if (method === "approvalAndFeed") {
      approved = approvals.queue(
        t.mainChatId,
        "Bash",
        "synthetic-only",
        "Approve synthetic action",
      ).id;
    }
    if (method !== "invalidLink") {
      const fresh = await t.host.call("pairing.create", {});
      payload.code = decodePairingLink(fresh.link).code;
    }
    const test = adb(
      "shell",
      "am",
      "instrument",
      "-w",
      "-e",
      "class",
      "com.krewbot.android.PhoneTest#" + method,
      "-e",
      "badPin",
      encodePairingLink({ ...payload, fingerprint: "0".repeat(64) }),
      "-e",
      method === "settingsAndSharing" ? "settingsLink" : "syntheticLink",
      encodePairingLink(payload),
      "com.krewbot.android.test/androidx.test.runner.AndroidJUnitRunner",
    );
    const output = await new Response(test.stdout).text();
    console.log(method, output.replace(/krewbot:\/\/pair\?\S+/g, "[redacted]"));
    if ((await test.exited) || !output.includes("OK (1 test)"))
      throw Error("Phone test failed: " + method);
  }
  await t.app.services.turns.idle(chat.id);
  const history = await t.host.call("messages.list", { chatId: chat.id });
  const sent = history.messages.filter((m) => m.author === "user");
  if (sent.length !== 1 || !sent[0]?.clientMsgId)
    throw Error("Missing send identity");
  if (!t.host.events.some((e) => e.type === "feed.seen"))
    throw Error("Feed still unseen");
  if (approvals.get(approved).status !== "approved") throw Error("No approval");
  const tasks = await t.host.call("tracking.list", {});
  if (!tasks.items.some((item) => item.title === "Train timetable"))
    throw Error("Feed item missing from To-do");
  if (typed !== "Hello browser") throw Error("Browser did not receive text");
  const space = await t.host.call("spaces.get", { name: "example" });
  if (space.state !== '{"done":true}') throw Error("Space did not persist");
  console.log("Server confirmed the send identity and Feed read state.");
} finally {
  await adb("reverse", "--remove", port).exited;
  await t.stop();
}
