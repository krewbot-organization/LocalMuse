// The same server history, observed from a paired phone and the host, including real restarts.
// Each row in discovery.json is action, welcomes, discovery messages, open inbox cards, invitations.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { REAL_TOKEN, startTestServer, textOf } from "../support/harness.ts";
import { until } from "../support/wait.ts";

type Step = [string, number, number, number, number];
const paths: Step[][] = JSON.parse(readFileSync(new URL("../../../verification/discovery.json", import.meta.url), "utf8"));
for (const provider of ["anthropic", "claude-subscription"] as const)
  for (const path of paths)
    test(
      provider + " " + path.map(([action]) => action).join(" → "),
      async () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "discovery-replay-")));
        let t = await startTestServer({ home, configureModel: false });
        try {
          const chatId = t.mainChatId;
          const { link } = await t.host.call("pairing.create", {});
          const { token } = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Replay phone", "iphone");
          let phone = await t.connect(t.baseUrl, token);
          let side: Promise<unknown> | undefined;
          for (const [action, ...expected] of path) {
            const { chats, turns } = t.app.services;
            const tap = { chatId, text: "What can you do?", clientMsgId: "krewbot-discover" };
            switch (action) {
              case "setup":
                await t.host.call("settings.setModel", { provider, token: REAL_TOKEN });
                await t.host.call("setup.finish", {});
                break;
              case "mac":
              case "phone": {
                const send = (action === "mac" ? t.host : phone).call("messages.send", tap);
                if (!expected[1]) await expect(send).rejects.toThrow("no longer available");
                else await send;
                break;
              }
              case "restart":
                await t.stop();
                t = await startTestServer({ home, configureModel: false });
                phone = await t.connect(t.baseUrl, token);
                await t.host.call("setup.finish", {});
                break;
              case "dismiss":
                await phone.call("cards.decline", { messageId: chats.findByClientId(chatId, "krewbot-inbox")!.id });
                break;
              case "mailbox":
                connectFakeMailbox(t, new FakeMailbox("qa@example.com"));
                break;
              case "side": {
                const other = chats.create("Second chat").id;
                const prior = t.fake.mainRequests.length;
                t.fake.enqueue({ text: "Trip plan", hangMs: 4500 });
                side = t.ask(other, "Plan a trip.");
                await until("side request received", () => t.fake.mainRequests.length > prior, 10000);
                expect(turns.isBusy(other)).toBe(true);
                break;
              }
              case "idle":
                await side;
                break;
              case "question":
              case "task":
              case "refuse": {
                const reply = action === "question" ? "Which city?" : action === "refuse" ? "Understood." : "Four.";
                t.fake.enqueue({ text: reply });
                expect(
                  textOf(
                    await t.ask(
                      chatId,
                      action === "question"
                        ? "Plan a weekend."
                        : action === "refuse"
                          ? "Please never suggest a new name for yourself."
                          : "What is two plus two?",
                    ),
                  ),
                ).toBe(reply);
                break;
              }
              case "continue":
              case "invite":
                t.fake.enqueue(
                  {
                    tools: [
                      {
                        name: provider === "anthropic" ? "krewbot_offer_setup" : "mcp__krewbot__offer_setup",
                        input: { what: "name", reason: "Personalize your assistant" },
                      },
                    ],
                  },
                  { text: "Okay." },
                );
                await t.ask(
                  chatId,
                  action === "continue" ? "Please tell me more." : path.some(([e]) => e === "question") ? "Rome" : "Thanks.",
                );
                break;
              default:
                throw new Error(action);
            }
            for (const client of [t.host, phone]) {
              const { messages } = await client.call("messages.list", { chatId });
              const count = (id: string) => messages.filter((m) => m.clientMsgId === id).length;
              const open = messages.filter((m) =>
                m.parts.some((p) => p.type === "card" && p.card === "connector_request" && !p.done),
              ).length;
              expect([count("krewbot-welcome"), count("krewbot-discover"), open, count("krewbot-name-invite")], action).toEqual(expected);
              expect(messages.filter((m) => m.author === "agent" && textOf(m).startsWith("I can plan trips")).length).toBe(expected[1]!);
            }
          }
        } finally {
          await t.stop();
          rmSync(home, { recursive: true, force: true });
        }
      },
      60000,
    );
