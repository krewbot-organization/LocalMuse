import type { ChatStore } from "../chats/chat-store.ts";
import { actOnCard, completeCard, findCard, type FoundCard } from "../chats/cards.ts";
import { RpcError } from "../core/errors.ts";
import type { Message } from "../protocol/models.ts";
import type { Vault } from "../vault/vault.ts";
import { fillLogin, fillNewPassword } from "./actions.ts";
import type { Browsers } from "./browsers.ts";

/** A login card for a window on the person's Mac (Computer use): its browserId starts with this. */
export const DESKTOP_LOGIN = "desktop:";

/** Fills a login into the Mac window a desktop login card is for: undefined when it worked, else why not. */
export type DesktopFill = (browserId: string, site: string, username: string | undefined, password: string) => Promise<string | undefined>;

export interface LoginFromCard {
  messageId: string;
  useSaved?: boolean;
  username?: string;
  password?: string;
  saveAs?: string;
  newPassword?: string;
}

/**
 * The user logs in from a login card (design §14): the server fills the page, and only if the page is
 * still on the card's site. The card is done, the login saved and the agent told only once it worked.
 */
export async function loginFromCard(
  d: {
    chats: ChatStore;
    browsers: Browsers;
    vault: Vault;
    tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void;
    desktopFill?: DesktopFill;
  },
  p: LoginFromCard,
): Promise<Message> {
  const found = findCard(d.chats, p.messageId, "browser_login", { open: true });
  const login = found.card.login!;
  if (login.browserId.startsWith(DESKTOP_LOGIN)) return desktopLogin(d, found, p);
  if (login.newPassword) return setNewPassword(d, found, p);
  return actOnCard(found, async () => {
    const creds = p.useSaved ? await savedLogin(d.vault, login.saved) : typed(p);
    const page = d.browsers.forUser(login.browserId);
    if (hostOf(page.url()) !== login.site) {
      throw RpcError.conflict(
        `The browser isn't on ${login.site} anymore, so nothing was filled in. Ask the assistant to open the login page again.`,
      );
    }
    if (!(await fillLogin(page, creds.username, creds.password))) {
      throw RpcError.conflict("That didn't log in. Check the username and password and try again.");
    }
    if (p.saveAs && !p.useSaved) {
      // Saved as the card's person's: a guest's own login (security review 2026-12-06), whoever wrote since.
      await d.vault.set(
        { name: p.saveAs, kind: "login", site: login.site, username: creds.username ?? "", password: creds.password },
        d.chats.personOf(found.message.id),
      );
    }
    const message = completeCard(d.chats, found);
    d.tellAgent(
      message.chatId,
      `The user logged in on ${login.site} (browser ${login.browserId}, now at ${page.url()}). Take a fresh snapshot and carry on.`,
      d.chats.personOf(found.message.id),
      found.message.id,
    );
    return message;
  });
}

/**
 * A login card for a browser window on the person's Mac: code on the Mac fills it, only if that window's tab is
 * still on the card's site (read from the browser, never from the page or the model). Saved and told as above.
 */
function desktopLogin(
  d: {
    chats: ChatStore;
    vault: Vault;
    tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void;
    desktopFill?: DesktopFill;
  },
  found: FoundCard,
  p: LoginFromCard,
): Promise<Message> {
  const login = found.card.login!;
  return actOnCard(found, async () => {
    if (!d.desktopFill) throw RpcError.conflict("Computer use is off, so nothing was filled in.");
    const creds = p.useSaved ? await savedLogin(d.vault, login.saved) : typed(p);
    const why = await d.desktopFill(login.browserId, login.site, creds.username, creds.password);
    if (why) throw RpcError.conflict(why);
    if (p.saveAs && !p.useSaved) {
      await d.vault.set(
        { name: p.saveAs, kind: "login", site: login.site, username: creds.username ?? "", password: creds.password },
        d.chats.personOf(found.message.id),
      );
    }
    const message = completeCard(d.chats, found);
    d.tellAgent(
      message.chatId,
      `The user logged in on ${login.site} on their Mac. Look at the window again and carry on.`,
      d.chats.personOf(found.message.id),
      found.message.id,
    );
    return message;
  });
}

/**
 * A new-password card (a reset or change form): the current password from the vault or typed, the new one typed
 * once. The site takes it: saved in the vault (replacing the saved login's password), the agent told. It doesn't:
 * the card stays open with the site's message, and the agent hears nothing until the user gives up.
 */
function setNewPassword(
  d: {
    chats: ChatStore;
    browsers: Browsers;
    vault: Vault;
    tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void;
  },
  found: FoundCard,
  p: LoginFromCard,
): Promise<Message> {
  const login = found.card.login!;
  return actOnCard(found, async () => {
    if (!p.newPassword) throw new RpcError(-32602, "The new password is empty");
    const saved = login.saved ? await d.vault.login(login.saved) : undefined;
    const current = login.current ? (p.useSaved ? saved?.password : p.password) : undefined;
    if (login.current && !current) throw RpcError.conflict("Type your current password, or pick it with AutoFill.");
    // Checked before the site's password changes: a new password the vault then
    // refuses would be known to no one.
    const name = login.saved ?? vaultName(login.site);
    if (!d.vault.canChange(name, d.chats.personOf(found.message.id), "login"))
      throw RpcError.forbidden(`“${name}” in the vault isn't a login of yours, so nothing was changed on ${login.site}.`);
    const page = d.browsers.forUser(login.browserId);
    if (hostOf(page.url()) !== login.site) {
      throw RpcError.conflict(
        `The browser isn't on ${login.site} anymore, so nothing was filled in. Ask the assistant to open the page again.`,
      );
    }
    const result = await fillNewPassword(page, current, p.newPassword).catch((e: Error) => {
      throw RpcError.conflict(e.message);
    });
    if (!result.ok) {
      login.rejected = result.message ?? "The site didn't take it.";
      d.chats.updateMessage(found.message);
      throw RpcError.conflict(
        result.message ? `${login.site} said: ${result.message}` : "That didn't work. Check what the page asks for and try again.",
      );
    }
    await d.vault.set(
      { name, kind: "login", site: login.site, username: saved?.username ?? "", password: p.newPassword },
      d.chats.personOf(found.message.id),
    );
    delete login.rejected;
    const message = completeCard(d.chats, found);
    d.tellAgent(
      message.chatId,
      `The new password is set on ${login.site} and saved in the vault as ${name} (browser ${login.browserId}, now at ${page.url()}). Take a fresh snapshot and carry on.`,
      d.chats.personOf(found.message.id),
      found.message.id,
    );
    return message;
  });
}

/** A vault name for a site: shop.example.com → shop-example-com. */
export function vaultName(site: string): string {
  return site
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

async function savedLogin(vault: Vault, name: string | undefined) {
  if (!name) throw RpcError.conflict("No saved login for this site");
  return vault.login(name);
}

function typed(p: LoginFromCard) {
  if (!p.password) throw new RpcError(-32602, "The password is empty");
  return { username: p.username, password: p.password };
}
