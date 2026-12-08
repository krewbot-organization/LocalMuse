// Cards and KrewBot's notes are the person's whose turn made them (security #15): acting on one uses that person's
// vault and Mac, whoever wrote in the chat since. Old cards, from before that was kept, are the chat's asker's.
import { expect, test } from "bun:test";
import { loginFromCard } from "../../src/browser/login-card.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { Browsers } from "../../src/browser/browsers.ts";
import type { Vault } from "../../src/vault/vault.ts";

/** A login page that logs in on Enter. */
function loginPage() {
  let url = "https://shop.example/login";
  return {
    url: () => url,
    evaluate: async () => true,
    paint: async () => {},
    type: async () => {},
    press: async (key: string) => void (key === "Enter" && (url = "https://shop.example/account")),
    waitForLoad: async () => {},
  };
}

test("a login saved from a guest's card goes to the guest's vault, and the agent carries on as the guest", async () => {
  const db = openDatabase(":memory:");
  const chats = new ChatStore(db, new EventHub(db));
  const chat = chats.create("Shared").id;
  chats.setAsker(chat, "guest-account");
  const card = chats.addMessage(chat, "system", [
    { type: "card", card: "browser_login", login: { browserId: "b1", site: "shop.example" } },
  ]);
  chats.setAsker(chat, ""); // the owner wrote since
  const saved: string[] = [];
  const told: Array<string | undefined> = [];
  await loginFromCard(
    {
      chats,
      browsers: { forUser: () => loginPage() } as unknown as Browsers,
      vault: { set: async (_e: unknown, by: string) => void saved.push(by) } as unknown as Vault,
      tellAgent: (_chatId, _text, asker) => void told.push(asker),
    },
    { messageId: card.id, username: "sam", password: "pw", saveAs: "shop" },
  );
  expect(saved).toEqual(["guest-account"]);
  expect(told).toEqual(["guest-account"]);
  // A card from before its person was kept: the chat's asker's, as before.
  db.run("UPDATE messages SET sender = NULL WHERE id = ?", [card.id]);
  expect(chats.personOf(card.id)).toBe("");
});
