// Run only against a fresh Android emulator with the debug and test APKs installed.
import {
  standInBrowser,
  startTestServer,
} from "../../server/test/support/harness.ts";
import {
  decodePairingLink,
  encodePairingLink,
} from "../../server/src/protocol/http.ts";

import { ModelCatalog } from "../../server/src/runtime/model-catalog.ts";

import { fakeClaude } from "../../server/test/support/scripted-sign-in.ts";
import { rmSync } from "node:fs";
import { dirname } from "node:path";

const serial = process.env.ANDROID_SERIAL;
if (!serial?.match(/^emulator-\d+$/))
  throw Error("Set ANDROID_SERIAL to the dedicated test emulator");
const t = await startTestServer({
  // Use only the scripted model and a fresh test home. Nested sandbox-exec is unavailable on some runners.
  ...(process.env.KREWBOT_SCRIPTED_TEST === "1" ? { sandbox: false } : {}),
  provider:
    process.env.ANDROID_ENGINE === "opencode"
      ? "anthropic"
      : "claude-subscription",
  modelCatalog: new ModelCatalog((async () =>
    Response.json({
      anthropic: {
        models: {
          "claude-opus-5-5": {
            name: "Claude Opus 5.5",
            release_date: "2026-09-22",
            tool_call: true,
          },
        },
      },
    })) as unknown as typeof fetch),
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
  let approved = 0,
    workerRequest = 0;
  for (const method of [
    "invalidLink",
    "offlineForget",
    "subscriptionReturn",
    "manageChat",
    "pairedJourney",
    "settingsAndSharing",
    "approvalAndFeed",
    "alertsAndFeed",
    "workerApproval",
    "taskConsent",
    "passwordCard",
    "navigationAndQuotes",
  ]) {
    if (method === "subscriptionReturn") {
      const fixture = fakeClaude();
      const signIn = await startTestServer({
        claudeExecutable: fixture,
        configureModel: false,
      });
      const signInPort = "tcp:" + signIn.app.ports.lan;
      try {
        await signIn.host.call("passcode.set", { code: "2468" });
        const pairing = decodePairingLink(
          (await signIn.host.call("pairing.create", {})).link,
        );
        pairing.addresses = ["wss://127.0.0.1:" + signIn.app.ports.lan];
        if (await adb("reverse", signInPort, signInPort).exited)
          throw Error("Sign-in port");
        const run = adb(
          "shell",
          "am",
          "instrument",
          "-w",
          "-e",
          "class",
          "com.krewbot.android.PhoneTest#" + method,
          "-e",
          "signInLink",
          encodePairingLink(pairing),
          "com.krewbot.android.test/androidx.test.runner.AndroidJUnitRunner",
        );
        const result = await new Response(run.stdout).text();
        console.log(
          method,
          result.replace(/krewbot:\/\/pair\?\S+/g, "[redacted]"),
        );
        const configured = await signIn.host.call("server.info", {});
        if (
          configured.assistantName !== "Android setup" ||
          configured.shareConversations ||
          (await run.exited) ||
          !result.includes("OK (1 test)") ||
          configured.model.provider !== "claude-subscription"
        )
          throw Error("Sign-in test failed");
      } finally {
        await adb("reverse", "--remove", signInPort).exited;
        await signIn.stop();
        rmSync(dirname(fixture), { recursive: true, force: true });
      }
      continue;
    }
    if (method === "navigationAndQuotes") {
      const room = (
        await t.host.call("chats.create", { title: "Mac requests" })
      ).chat;
      chats.addMessage(room.id, "system", [
        {
          type: "card",
          card: "mac_access",
          access: { kind: "messages", reason: "To find an address" },
        },
      ]);
      chats.addMessage(room.id, "system", [
        {
          type: "card",
          card: "cookie_import",
          cookies: {
            browser: "chrome",
            site: "example.com",
            reason: "To read your inbox",
          },
        },
      ]);
      chats.addMessage(room.id, "agent", [
        {
          type: "text",
          text: "Draft follows.\n> Hello there.\n> Thanks.\nNothing sent.",
        },
      ]);
    }
    if (method === "passwordCard") {
      const room = (
        await t.host.call("chats.create", { title: "Password cards" })
      ).chat;
      chats.addMessage(room.id, "system", [
        {
          type: "card",
          card: "browser_login",
          login: {
            browserId: "b9",
            site: "shop.example.com",
            newPassword: true,
            current: true,
            rejected: "Use at least 12 characters",
          },
        },
      ]);
    }
    if (method === "taskConsent") {
      const parent = (
        await t.host.call("chats.create", { title: "Price comparison" })
      ).chat;
      const w = chats.createWorker(parent.id, "Compare ingredients", {
        waiting: true,
      });
      chats.addMessage(w.id, "system", [
        { type: "text", text: "Check ingredient prices." },
      ]);
      t.fake.fallback = () => ({ text: "Continuing with public prices." });
      t.fake.enqueueWorker(
        () => {
          chats.addMessage(w.id, "system", [
            {
              type: "card",
              card: "site_login",
              siteLogin: { site: "example.test" },
            },
          ]);
          return { text: "Waiting for a decision." };
        },
        { text: "Continuing with public prices." },
      );
      t.app.services.turns.fillSlots();
    }
    if (method === "workerApproval") {
      const w = chats.createWorker(chat.id, "Synthetic worker");
      chats.addMessage(w.id, "agent", [
        { type: "text", text: "Work log example" },
      ]);
      workerRequest = approvals.queue(
        w.id,
        "Bash",
        "synthetic-worker",
        "Worker needs permission",
      ).id;
    }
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
    if (method === "alertsAndFeed") {
      feed.post(
        { title: "Weather report", body: "Sunny" },
        { sourceType: "gmail", sourceRef: "gmail:weather" },
        "extra",
      );
      if (
        await adb(
          "shell",
          "pm",
          "grant",
          "com.krewbot.android",
          "android.permission.POST_NOTIFICATIONS",
        ).exited
      )
        throw Error("Notification permission");
    }
    const alerts =
      method === "alertsAndFeed"
        ? setInterval(() => {
            t.app.services.events.publish({
              type: "alert",
              chatId: chat.id,
              title: "Sensitive title",
              body: "Private test",
            });
          }, 750)
        : undefined;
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
    clearInterval(alerts);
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
  if (
    !tasks.items.some(
      (i) =>
        i.title === "Check tickets" && i.state === "open" && i.snoozedUntil,
    )
  )
    throw Error("Snooze failed");
  if (feed.list().length) throw Error("Post still visible");
  if (approvals.get(workerRequest).status !== "rejected")
    throw Error("Worker decision lost");
  if (typed !== "Hello browser") throw Error("Browser did not receive text");
  const space = await t.host.call("spaces.get", { name: "example" });
  if (space.state !== '{"done":true}') throw Error("Space did not persist");
  console.log("Server confirmed the send identity and Feed read state.");
} finally {
  await adb("reverse", "--remove", port).exited;
  await t.stop();
}
