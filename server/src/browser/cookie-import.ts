import type { ChatStore } from "../chats/chat-store.ts";
import { actOnCard, completeCard, findCard } from "../chats/cards.ts";
import type { Cookie, CookieBrowser, Message } from "../protocol/models.ts";
import type { Browsers } from "./browsers.ts";

/**
 * Cookies the Mac app read from the user's own browser (design §14), for a cookie import card or from
 * Settings. The agent is told only how many.
 */
export async function importCookies(
  d: { chats: ChatStore; browsers: Browsers; tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void },
  p: { messageId?: string; browser: CookieBrowser; site?: string; cookies: Cookie[] },
): Promise<{ imported: number; message?: Message }> {
  if (!p.messageId) return { imported: await d.browsers.addCookies(p.cookies) };
  const found = findCard(d.chats, p.messageId, "cookie_import", { open: true });
  return actOnCard(found, async () => {
    const imported = await d.browsers.addCookies(p.cookies);
    const message = completeCard(d.chats, found, (card) => {
      card.cookies!.imported = imported;
    });
    d.tellAgent(
      message.chatId,
      `The user imported ${imported} cookies from ${p.browser} ${p.site ? `for ${p.site}` : "for all sites"}. Open or reload the site in the browser and carry on.`,
      d.chats.personOf(message.id),
      message.id,
    );
    return { imported, message };
  });
}
