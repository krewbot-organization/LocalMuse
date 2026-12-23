// Run only against a fresh Android emulator with the debug and test APKs installed.
import {
  wordsOf,
  standInBrowser,
  startTestServer,
} from "../../server/test/support/harness.ts";
import {
  decodePairingLink,
  encodePairingLink,
} from "../../server/src/protocol/http.ts";

import { seedShowcase } from "../../server/test/support/seed-showcase.ts";
import { seedForUi } from "../../server/test/support/seed-ui.ts";
import { ModelCatalog } from "../../server/src/runtime/model-catalog.ts";

import { fakeClaude } from "../../server/test/support/scripted-sign-in.ts";
import { rmSync } from "node:fs";
import { dirname } from "node:path";

import { renderFixture } from "./browser-fixture.ts";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

// Use the iPhone UI test server with its signed manifests and stand-in model process.
async function withModelServer(
  upgrade: boolean,
  run: (port: string, link: string) => Promise<void>,
) {
  const child = Bun.spawn(
    [
      "bun",
      "test/support/serve-for-clients.ts",
      "--mac-model",
      "--android-pair",
      upgrade ? "--new-pick" : "--mac-memory=24",
    ],
    {
      cwd: "../../server",
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const timer = setTimeout(() => child.kill(), 60000);
  try {
    const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
    for await (const line of lines) {
      if (!line.startsWith("{") || !line.includes('"androidPair"')) continue;
      const { androidPair, lanUrl } = JSON.parse(line);
      const payload = decodePairingLink(androidPair);
      payload.addresses = [lanUrl];
      await run("tcp:" + new URL(lanUrl).port, encodePairingLink(payload));
      return;
    }
    throw Error("No local model pairing information");
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
}

const serial = process.env.ANDROID_SERIAL;
if (!serial?.match(/^emulator-\d+$/))
  throw Error("Set ANDROID_SERIAL to the dedicated test emulator");
const isolatedMac = process.argv.includes("--isolated-mac");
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
  // This synthetic request belongs to pairedJourney. The isolated Mac flow has
  // its own approval and must never tap a different request in the main chat.
  if (!isolatedMac) {
    approvals.queue(t.mainChatId, "Bash", "{}", "Review synthetic change", {
      kind: "push-code",
    });
  }
  t.app.services.schedules.create({
    kind: "task",
    title: "Weekly report",
    prompt: "Create report",
    chatId: chat.id,
    timeZone: "UTC",
    when: { at: "2035-01-01T10:00" },
  });
  await Bun.write(
    t.dirs.userDir + "/workspace/q3-summary.md",
    "# Q3\nRevenue up 12%.",
  );
  await Bun.write(
    t.dirs.userDir + "/workspace/chart.png",
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  await t.app.services.connectors
    .add({ url: "http://127.0.0.1:9/mcp", name: "Example Notes" })
    .catch(() => undefined);
  t.app.services.db
    .query(
      "INSERT INTO accounts (id, provider, email, scopes, status, connected_at) VALUES (?, 'imap', ?, '', 'ok', ?)",
    )
    .run("test-mail", "team@example.com", Date.now());
  spaces.save(
    "example",
    "Test space",
    `<html><meta name="viewport" content="width=device-width, initial-scale=1"><body style="font:18px sans-serif;padding:24px;color:#52221b;background:#fff9f5"><h2>Day trip to Sintra</h2><p>Train from Rossio at noon</p><button style="font-size:18px;padding:12px" id="mark">Mark read</button>
    <script>
    krewbot.load().then(state => { if (state?.done) mark.textContent = "Finished" });
    mark.onclick = async () => { await krewbot.save({done:true}); mark.textContent="Finished" }
    </script></body></html>`,
  );
  tracking.track(t.mainChatId, { title: "Check tickets", status: "Open" });
  feed.post(
    { title: "Train timetable", body: "Leaves at noon." },
    {
      sourceType: "web",
      sourceRef: "web:https://example.test/times",
      searchQuery: "train times",
    },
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
    "assistantContinuity",
    "localModels",
    "ideaStartActions",
    "modelProvider",
    "modelUpgrade",
    "invalidLink",
    "offlineForget",
    "cloudAndPlan",
    "googleAccount",
    "accountServers",
    "stripeCheckout",
    "stripePlan",
    "googleApproval",
    "privateServer",
    "subscriptionReturn",
    "manageChat",
    "appearances",
    "pairedJourney",
    "settingsAndSharing",
    "approvalAndFeed",
    "alertsAndFeed",
    "workerApproval",
    "taskConsent",
    "passwordCard",
    "navigationAndQuotes",
    "liveBrowser",
    "sleepAndStream",
    "voiceCall",
    "lockAndShare",
    "asleepWhileLocked",
    "showcase",
    "macAndBuy",
  ]) {
    // The tool dispatcher belongs to the most recently opened server. The
    // showcase server has already shut down, so give the Mac tool fixture its
    // own process and database. Keep the same engine and device.
    if (isolatedMac && method !== "macAndBuy") continue;
    if (!isolatedMac && method === "macAndBuy") {
      const child = Bun.spawn([process.execPath, import.meta.path, "--isolated-mac"], {
        stdout: "inherit", stderr: "inherit",
      });
      if (await child.exited) throw Error("Mac connector fixture failed");
      continue;
    }
    if (method === "pairedJourney") {
      // Give Undo a real assistant revision, just as the memory contract tests do.
      const previous = await t.host.call("memory.get", { page: "memory" });
      await Bun.write(t.dirs.userDir + "/memory/MEMORY.md", previous.text.trimEnd() + "\n- Prefers tea\n");
      await t.app.services.wiki.commitIfChanged('Reply in "Main"');
    }
    if (method === "assistantContinuity") {
      const fresh = async (name: string) => {
        const server = await startTestServer({
          ...(process.env.KREWBOT_SCRIPTED_TEST === "1"
            ? { sandbox: false }
            : {}),
          provider:
            process.env.ANDROID_ENGINE === "opencode"
              ? "anthropic"
              : "claude-subscription",
        });
        try {
          server.app.services.settings.finishSetup();
          await server.host.call("settings.setAssistantName", { name });
          const route = "tcp:" + server.app.ports.lan;
          const data = decodePairingLink(
            (await server.host.call("pairing.create", {})).link,
          );
          data.addresses = ["wss://127.0.0.1:" + server.app.ports.lan];
          if (await adb("reverse", route, route).exited)
            throw Error("Assistant port");
          return { server, route, link: encodePairingLink(data) };
        } catch (e) {
          await server.stop();
          throw e;
        }
      };
      const servers: Awaited<ReturnType<typeof fresh>>[] = [];
      try {
        servers.push(await fresh("Cedar"));
        servers.push(await fresh("River"));
        const [first, second] = servers;
        const answer =
          "The report is ready. I checked every entry and found three matching items.";
        first.server.fake.fallback = () => ({
          text: answer,
          chunkDelayMs: 950,
        });
        const test = adb(
          "shell",
          "am",
          "instrument",
          "-w",
          "-e",
          "class",
          "com.krewbot.android.PhoneTest#" + method,
          "-e",
          "firstLink",
          first.link,
          "-e",
          "secondLink",
          second.link,
          "com.krewbot.android.test/androidx.test.runner.AndroidJUnitRunner",
        );
        const output = await new Response(test.stdout).text();
        console.log(
          method,
          output.replace(/krewbot:\/\/pair\?\S+/g, "[redacted]"),
        );
        if ((await test.exited) || !output.includes("OK (1 test)"))
          throw Error("Phone test failed: " + method);
        const messages = await first.server.host.call("messages.list", {
          chatId: first.server.mainChatId,
        });
        if (!JSON.stringify(messages).includes(answer))
          throw Error("Background reply missing");
        console.log("Background reply confirmed in server history");
      } finally {
        for (const { server, route } of servers) {
          await adb("reverse", "--remove", route).exited;
          await server.stop();
        }
      }
      continue;
    }
    if (method === "modelProvider" || method === "modelUpgrade") {
      await withModelServer(
        method === "modelUpgrade",
        async (endpoint, link) => {
          if (await adb("reverse", endpoint, endpoint).exited)
            throw Error("Local model port");
          try {
            const test = adb(
              "shell",
              "am",
              "instrument",
              "-w",
              "-e",
              "class",
              "com.krewbot.android.PhoneTest#" + method,
              "-e",
              "modelLink",
              link,
              "com.krewbot.android.test/androidx.test.runner.AndroidJUnitRunner",
            );
            const result = await new Response(test.stdout).text();
            console.log(
              method,
              result.replace(/krewbot:\/\/pair\?\S+/g, "[redacted]"),
            );
            if ((await test.exited) || !result.includes("OK (1 test)"))
              throw Error("Local model test failed: " + method);
          } finally {
            await adb("reverse", "--remove", endpoint).exited;
          }
        },
      );
      continue;
    }
    if (method === "subscriptionReturn" || method === "showcase") {
      const fixture = fakeClaude();
      const signIn = await startTestServer({
        claudeExecutable: fixture,
        configureModel: method === "showcase",
      });
      const signInPort = "tcp:" + signIn.app.ports.lan;
      try {
        if (method === "showcase") {
          await seedForUi(signIn);
          await seedShowcase(signIn);
          await signIn.host.call("settings.setAssistantName", { name: "Zane" });
        }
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
          (method === "subscriptionReturn" &&
            configured.assistantName !== "Android setup") ||
          configured.shareConversations ||
          (await run.exited) ||
          !result.includes("OK (1 test)") ||
          (method === "subscriptionReturn" &&
            configured.model.provider !== "claude-subscription")
        )
          throw Error("Fixture test failed: " + method);
        if (method === "showcase") {
          const { schedules } = await signIn.host.call("schedules.list", {});
          if (
            schedules.some((s) => s.title === "Call the bank") ||
            !schedules.some((s) => s.title === "Weekly summary" && !s.lastRunAt)
          )
            throw Error("Deleting the reminder or cancelling Run now failed");
          console.log(
            "Server verified schedule removal and cancelled task run",
          );
        }
      } finally {
        await adb("reverse", "--remove", signInPort).exited;
        await signIn.stop();
        rmSync(dirname(fixture), { recursive: true, force: true });
      }
      continue;
    }
    if (method === "asleepWhileLocked") {
      await t.host.call("chats.create", { title: "Sleep privacy" });
      t.fake.reset();
      t.fake.enqueue(() => {
        setTimeout(() => void t.app.services.macSleep.willSleep(), 1800);
        setTimeout(() => t.app.services.macSleep.didWake(), 5200);
        return { text: "Sleep soon" };
      });
    }
    if (method === "lockAndShare" || method === "asleepWhileLocked")
      t.app.services.settings.file.update(
        (d) => void (d.appLock = { afterMinutes: 0 }),
      );
    if (method === "lockAndShare") {
      t.fake.reset();
      t.fake.fallback = () => ({ text: "You said: Locked question" });
    }
    let voiceId = "";
    if (method === "voiceCall") {
      voiceId = (await t.host.call("chats.create", { title: "Voice test" }))
        .chat.id;
      if (
        await adb(
          "shell",
          "pm",
          "grant",
          "com.krewbot.android",
          "android.permission.RECORD_AUDIO",
        ).exited
      )
        throw Error("Test microphone permission");
      t.fake.reset();
      t.fake.fallback = () => ({
        text: "You said: Testing voice",
        chunkDelayMs: 300,
      });
    }
    let sleepId = "";
    if (method === "sleepAndStream") {
      sleepId = (await t.host.call("chats.create", { title: "Sleep test" }))
        .chat.id;
      t.fake.reset();
      t.fake.enqueue(
        {
          text: "Streaming " + "one two three ".repeat(12) + "last word",
          chunkDelayMs: 75,
        },
        () => {
          setTimeout(() => void t.app.services.macSleep.willSleep(), 550);
          setTimeout(() => t.app.services.macSleep.didWake(), 5200);
          return { text: "pausing ".repeat(100), chunkDelayMs: 100 };
        },
      );
      t.fake.fallback = (req) => ({
        text: JSON.stringify(req.body.messages).includes("Are you back?")
          ? "You said: Are you back?"
          : "Continuing after wake.",
      });
    }
    if (method === "navigationAndQuotes") {
      t.fake.reset();
      t.fake.fallback = (req) => {
        const previous = JSON.stringify(req.body.messages ?? []);
        return {
          text: !previous.includes("recall:juniper824")
            ? "Saved."
            : previous.includes("Remember juniper824")
              ? "I remember."
              : "Forgotten.",
        };
      };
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
    let purchase = 0;
    if (method === "macAndBuy") {
      await t.host.call("settings.setAlpha", { id: "voiceCalls", enabled: true });
      if (await adb("shell", "pm", "grant", "com.krewbot.android", "android.permission.RECORD_AUDIO").exited)
        throw Error("Test microphone permission");
      const devices = t.app.services.devices as unknown as {
        addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string; device: { id: string } }>;
      };
      const { device } = await devices.addDevice("Lee's MacBook", "mac", false);
      t.app.services.connectors.setMac(
        { account: "", deviceId: device.id, deviceName: "Lee's MacBook" },
        {
          name: "Recipes",
          tools: [
            {
              name: "search_recipes",
              title: "Search recipes",
              description: "Search your recipes",
              inputSchema: { type: "object" },
              readOnly: true,
            },
            { name: "add_recipe", title: "Add a recipe", description: "Save a new recipe", inputSchema: { type: "object" } },
          ],
        },
      );
      // Keep a completed request on the previous page, outside the 50 newest messages.
      const archive = (await t.host.call("chats.create", { title: "Receipt history" })).chat;
      const old = approvals.queue(archive.id, "Bash", "history-only", "Old test request");
      approvals.decide(old.id, "reject");
      chats.addMessage(archive.id, "agent", [{
        type: "tool", toolCallId: "old-test-tool", name: "Archive", rawName: "Bash",
        status: "awaiting_approval", summary: "Historical action", approvalId: old.id,
      }]);
      for (let n = 1; n <= 50; n++) {
        chats.addMessage(archive.id, "agent", [{ type: "text", text: "Newer reply " + n }]);
      }
      const parent = await t.host.call("chats.create", { title: "Kitchen test" });
      const w = chats.createWorker(parent.chat.id, "Buy a desk lamp", { waiting: true });
      purchase = approvals.queue(w.id, "browser_click", "buycard", "Click “button” on shop.example.org\nDesk lamp × 1", {
        kind: "purchase",
        scope: "",
        says: "Pays 120.00 for a [desk lamp](https://x.example)",
      }).id;
      t.fake.reset();
      const runTool = process.env.ANDROID_ENGINE === "opencode" ? "krewbot_run_tool" : "mcp__krewbot__run_tool";
      t.fake.fallback = (req) => {
        const text = wordsOf(req);
        if (text.includes("usetool:recipes__search_recipes") || text.includes("approved, do it now"))
          return {
            text: "Looking.",
            tools: [{ name: runTool, input: { name: "recipes__search_recipes", input: { query: "tomato" } } }],
          };
        // Match the iPhone test server's summary of the first tool result.
        if (req.toolResults.length)
          return { text: `Tool said: ${req.toolResults[0]!.text.trim().slice(0, 200)}` };
        return { text: "You said: " + text };
      };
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
        { title: "Parcel arrives Saturday", body: "Arriving soon." },
        {
          sourceType: "app",
          sourceRef: "app:https://mail.google.com/mail/#all/seed-parcel",
          sourceUrl: "https://mail.google.com/mail/#all/seed-parcel",
          sourceLabel: "Gmail · mail.google.com",
        },
        "extra",
      );
      feed.post(
        { title: "Weather report", body: "Sunny" },
        {
          sourceType: "gmail",
          sourceRef: "gmail:weather",
          sourceLabel: "Lee Dental",
        },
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
    let renderer,
      liveId = "",
      liveChat = "";
    if (method === "liveBrowser") {
      const browsers = t.app.services.browsers;
      for (const old of browsers.list()) await browsers.close(old.id);
      liveChat = (
        await t.host.call("chats.create", { title: "Browser conversation" })
      ).chat.id;
      const live = await browsers.openPage(liveChat, "about:blank");
      liveId = live.id;
      const request = chats.addMessage(liveChat, "system", [
        {
          type: "card",
          card: "browser",
          browser: { id: live.id, reason: "Check the sample page." },
        },
      ]);
      browsers.hold(live.id, request.id);
      renderer = await renderFixture(live.page);
      const endpoint = "tcp:" + renderer.port;
      if (await adb("reverse", endpoint, endpoint).exited)
        throw Error("Renderer unavailable");
      await adb(
        "shell",
        "pm",
        "grant",
        "com.krewbot.android",
        "android.permission.POST_NOTIFICATIONS",
      ).exited;
      t.fake.reset();
      t.fake.fallback = () => ({ text: "Back in control." });
    }
    if (method === "manageChat") {
      const watcher = t.app.services.skills.watchCreated(chat.id);
      try {
        const file = t.dirs.userDir + "/skills/trip-packing/SKILL.md";
        const content = "---\nname: trip-packing\ndescription: Make a packing list\n---\nCheck the weather.\n";
        await Bun.write(file, content);
        watcher.wrote(file, content);
        const cards = watcher.cards();
        if (cards.length !== 1) throw Error("Missing test skill");
        chats.addMessage(chat.id, "system", cards);
      } finally {
        watcher.close();
      }
    }
    const alerts =
      method === "alertsAndFeed" || method === "liveBrowser"
        ? setInterval(() => {
            t.app.services.events.publish({
              type: "alert",
              chatId: chat.id,
              ...(liveId ? { browserId: liveId, chatId: liveChat } : {}),
              title: "Sensitive title",
              body: "Private test",
            });
          }, 750)
        : undefined;
    if (
      method === "invalidLink" &&
      (await adb(
        "shell",
        "pm",
        "grant",
        "com.krewbot.android",
        "android.permission.CAMERA",
      ).exited)
    )
      throw Error("Camera permission unavailable");
    const micPort =
      method === "voiceCall"
        ? process.env.KREWBOT_EMULATOR_AUDIO_PORT
        : undefined;
    const checkpoint = (command: string, ...args: string[]) =>
      adb(
        "shell",
        "run-as",
        "com.krewbot.android",
        command,
        ...args,
        "cache/ask-locked",
      ).exited;
    if (method === "lockAndShare" && (await checkpoint("rm", "-f")))
      throw Error("Could not prepare locked Ask check");
    if (
      micPort &&
      (await adb(
        "shell",
        "run-as",
        "com.krewbot.android",
        "rm",
        "-f",
        "cache/sample.pcm",
      ).exited)
    )
      throw Error("Unable to prepare emulator microphone");
    const test = adb(
      "shell",
      "am",
      "instrument",
      "-w",
      "-e",
      "class",
      "com.krewbot.android.PhoneTest#" + method,
      "-e",
      "virtualMic",
      micPort ? "yes" : "no",
      "-e",
      "renderer",
      String(renderer?.port ?? 0),
      "-e",
      "badPin",
      encodePairingLink({ ...payload, fingerprint: "0".repeat(64) }),
      "-e",
      method === "settingsAndSharing" ? "settingsLink" : "syntheticLink",
      encodePairingLink(payload),
      "com.krewbot.android.test/androidx.test.runner.AndroidJUnitRunner",
    );
    const result = new Response(test.stdout).text();
    if (micPort) {
      const deadline = Date.now() + 45000;
      while (
        await adb(
          "shell",
          "run-as",
          "com.krewbot.android",
          "test",
          "-f",
          "cache/sample.pcm",
        ).exited
      ) {
        if (test.exitCode !== null || Date.now() > deadline)
          throw Error("No microphone sample");
        await Bun.sleep(150);
      }
      const sample = adb(
        "exec-out",
        "run-as",
        "com.krewbot.android",
        "cat",
        "cache/sample.pcm",
      );
      const play = Bun.spawn(["node", "emulator-mic.mjs", micPort], {
        stdin: sample.stdout,
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await play.exited) || (await sample.exited))
        throw Error("Emulator microphone failed");
      console.log("Injected synthesized phrase into emulator microphone");
    }
    if (method === "lockAndShare") {
      const deadline = Date.now() + 60000;
      while (await checkpoint("test", "-f")) {
        if (test.exitCode !== null || Date.now() > deadline)
          throw Error("Did not reach locked Ask checkpoint");
        await Bun.sleep(350);
      }
      await Bun.sleep(8000);
      const before = (
        await t.host.call("messages.list", { chatId: t.mainChatId })
      ).messages;
      if (
        before.some(
          (m) =>
            m.author === "user" &&
            m.parts.some(
              (p) =>
                p.type === "text" &&
                ["Untrusted text", "Locked question"].includes(p.text),
            ),
        )
      )
        throw Error("Question was delivered before unlock");
      if (await checkpoint("rm"))
        throw Error("Could not release Ask checkpoint");
      console.log("Server verified no Ask delivery while locked");
    }
    const output = await result;
    clearInterval(alerts);
    if (renderer) {
      renderer.close();
      await adb("reverse", "--remove", "tcp:" + renderer.port).exited;
    }
    console.log(method, output.replace(/krewbot:\/\/pair\?\S+/g, "[redacted]"));
    if ((await test.exited) || !output.includes("OK (1 test)"))
      throw Error("Phone test failed: " + method);
    if (method === "manageChat") {
      if (t.app.services.skills.list().some((s) => s.name === "trip-packing"))
        throw Error("Undo kept the test skill");
      console.log("Server verified skill removal");
    }
    if (method === "settingsAndSharing") {
      const { connectors } = await t.host.call("connectors.list", {});
      const added = connectors.filter((c) => c.url === "http://127.0.0.1:9/test-android");
      if (added.length !== 1 || added[0]?.choice !== "ask" || added[0].name !== "Preview fixture")
        throw Error("Expected one custom server with Ask permission");
      await t.host.call("connectors.remove", { id: added[0].id });
      console.log("Server verified one reviewed connector with Ask permission");
    }
    if (method === "appearances") {
      const idea = t.app.services.ideas.get("catalog:about-me");
      if (idea.state !== "dismissed" || idea.feedback !== "repetitive")
        throw Error("Idea dismissal or reason did not reach the server");
      console.log("Server verified idea dismissal and feedback");
    }
    if (method === "lockAndShare") {
      const history = (
        await t.host.call("messages.list", { chatId: t.mainChatId })
      ).messages;
      const texts = history
        .filter((m) => m.author === "user")
        .flatMap((m) => m.parts)
        .map((p) => (p.type === "text" ? p.text : ""));
      if (
        texts.includes("Untrusted text") ||
        texts.filter((q) => q === "Locked question").length !== 1
      )
        throw Error("Locked shortcut sent an unexpected message");
    }
    if (purchase) {
      if (approvals.get(purchase).status !== "rejected") throw Error("Buy card rejection lost");
      console.log("Server verified Buy card rejection");
    }
    if (voiceId) {
      if (
        !t.fake.mainRequests.some((r) =>
          JSON.stringify(r.body).includes(
            "The user is on a voice call with you",
          ),
        )
      )
        throw Error("Missing voice context");
      const messages = (await t.host.call("messages.list", { chatId: voiceId }))
        .messages;
      if (
        messages.filter((m) => m.author === "user").length !== 1 ||
        messages.filter(
          (m) =>
            m.author === "user" &&
            m.parts.some(
              (p) => p.type === "text" && p.text === "Testing voice",
            ),
        ).length !== 1
      )
        throw Error("Missing voice input");
    }
    if (sleepId) {
      const messages = (await t.host.call("messages.list", { chatId: sleepId }))
        .messages;
      if (
        messages.filter(
          (m) =>
            m.author === "user" &&
            m.parts.some(
              (p) => p.type === "text" && p.text === "Are you back?",
            ),
        ).length !== 1
      )
        throw Error("Deferred send count");
    }
    if (liveId) {
      const live = t.app.services.browsers.list().find((b) => b.id === liveId);
      if (live?.takenOver)
        throw Error("Message did not return browser control");
      const messages = (
        await t.host.call("messages.list", { chatId: liveChat })
      ).messages;
      if (
        !messages.some(
          (m) =>
            m.author === "user" &&
            m.parts.some(
              (p) => p.type === "text" && p.text === "Continue please",
            ),
        )
      )
        throw Error("No handback message");
      if (
        !messages.some((m) =>
          m.parts.some(
            (p) =>
              p.type === "card" &&
              p.card === "browser" &&
              p.browser?.id === liveId &&
              p.done,
          ),
        )
      )
        throw Error("Browser request was not resolved");
    }
  }
  if (!isolatedMac) {
    const restored = await t.host.call("memory.get", { page: "memory" });
    if (restored.text.includes("Prefers tea") || restored.lastAgentChange)
      throw Error("Assistant memory edit was not undone");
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
    if (
      !(await t.host.call("memory.get", { page: "soul" })).text
        .trim()
        .endsWith("- Use metric units.") ||
      !(await t.host.call("memory.get", { page: "memory" })).text.includes(
        "What I know about you",
      )
    )
      throw Error("Soul edit lost");
    const space = await t.host.call("spaces.get", { name: "example" });
    if (space.state !== '{"done":true}') throw Error("Space did not persist");
    console.log("Server confirmed the send identity and Feed read state.");
  }
} finally {
  await adb("reverse", "--remove", port).exited;
  await t.stop();
}

// This isolated fixture has returned its result, removed the ADB reverse and
// stopped its server. OpenCode can leave background handles on Bun's event loop.
if (isolatedMac) process.exit(0);
