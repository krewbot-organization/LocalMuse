import { z } from "zod";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Connectors } from "../../connectors/connectors.ts";
import { CURATED } from "../../apps/curated.ts";
import { CODE_RUNNERS } from "../../apps/directory.ts";
import type { ComposioClient } from "../../apps/composio.ts";
import { defineTool } from "../endpoint.ts";
import { BUNDLED_LOGOS, composioLogo, type LogoCache } from "../../apps/logos.ts";

/** On a guest's card for an app through Composio, before anyone set Composio up. */
export const OWNER_SETS_UP_COMPOSIO = "Only the assistant's owner can set up Composio, which this app needs: ask them.";

/** Asking for an app (design §15): a card in the chat; the user adds it and signs in, signs in again or turns it on. */
export function connectorTools(connectors: Connectors, chats: ChatStore, logos: LogoCache, composio?: ComposioClient) {
  return [
    defineTool({
      name: "connector_request",
      core: true,
      title: "Ask the user to connect an app",
      description:
        "Ask the user to connect an app by name (e.g. Linear, GitHub, Gmail), or to sign in again to / turn on one that's added but not working. Shows a card in this chat; the user connects it there. Its tools appear (as <app>__<tool>) from your next turn, or through find_tools. With another_account, adds a second account of an app that's connected (only when the user asks for one). Tested apps (Notion, Linear, Jira and Confluence, Sentry, Stripe, PayPal, Canva, Intercom, monday.com, Zapier, Webflow, Wix, Supabase, Vercel, Cloudflare) connect directly; others through Composio. Only the name: there's no way to add an app by address from here.",
      input: {
        name: z.string().min(1).max(40).describe("The app, e.g. Linear"),
        reason: z.string().max(300).optional().describe("One line on what you'd use it for, shown on the card"),
        another_account: z
          .boolean()
          .optional()
          .describe("The user asked to add another account of an app that's connected already (a second Gmail): the card adds one"),
      },
      handler: async (ctx, { name, reason, another_account }) => {
        const plain = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
        const want = plain(name);
        const known = CURATED.find((c) => [c.name, c.id, ...(c.aliases ?? [])].some((n) => plain(n) === want));
        if (!known && CODE_RUNNERS.has(want))
          return {
            text: `${name} runs code in someone else's cloud, where approvals can't follow it, so it isn't offered.`,
            isError: true,
          };
        let target = known?.url;
        let display = known?.name ?? name;
        let composioFirst = false;
        if (!target) {
          // Not a tested MCP server: through Composio (the user's key's project, or their own sign-in).
          let hit: { slug: string; name: string } | undefined;
          try {
            if (composio && (await composio.hasKey())) {
              const t = (await composio.toolkits(name)).find((t) => plain(t.slug) === want || plain(t.name) === want);
              if (t) hit = { slug: t.slug, name: t.name };
            } else if (connectors.composioSignedIn()) {
              const t = await connectors.findConnectApp(name);
              if (t) hit = { slug: t.toolkit, name: t.name };
            } else composioFirst = true;
          } catch {
            return { text: `Composio couldn't be searched just now; try again in a minute.`, isError: true };
          }
          if (hit) {
            target = `composio:${hit.slug}`;
            display = hit.name;
          } else if (composioFirst) target = `composio:${want}`;
          else return { text: `${name} isn't available to connect.`, isError: true };
        }
        const existing = connectors.list(chats.askerOf(ctx.chatId)).find((c) => c.url === target || plain(c.name) === want);
        // Another account only when the user asked for one: the card adds it.
        if (another_account && existing?.enabled && existing.status === "ok") {
          chats.addMessage(ctx.chatId, "system", [
            {
              type: "card",
              card: "connector_request",
              connector: {
                name: existing.name,
                url: existing.url,
                ...(reason ? { reason } : {}),
                ...(existing.logo ? { logo: existing.logo } : {}),
                ...(existing.logoKey ? { logoKey: existing.logoKey } : {}),
                action: "addAccount",
                connectorId: existing.id,
              },
            },
          ]);
          return {
            text: `A card to add another ${existing.name} account is now showing in the chat. Carry on; once it works, ${existing.name}'s tools take \`account\` to say which.`,
          };
        }
        if (existing?.enabled && existing.status === "ok")
          return {
            text: `${existing.name} is already connected. If the user wants another account of it, call again with another_account.`,
            isError: true,
          };
        // Composio is set up by the assistant's owner alone: a guest asks them.
        const askOwner = !existing && composioFirst && chats.askerOf(ctx.chatId) !== "";
        if (askOwner) reason = `${reason ? `${reason} ` : ""}${OWNER_SETS_UP_COMPOSIO}`;
        const action: "enable" | "reconnect" = existing && !existing.enabled ? "enable" : "reconnect";
        // An app through Composio shows Composio's logo for it (tested ones ship theirs in the apps).
        const toolkit = (existing?.url ?? target).startsWith("composio:") ? (existing?.url ?? target).slice("composio:".length) : undefined;
        const logoKey = toolkit ? logos.keyFor(composioLogo(toolkit)) : undefined;
        const card = {
          name: existing?.name ?? display,
          url: existing?.url ?? target,
          ...(logoKey ? { logoKey } : {}),
          ...(reason ? { reason } : {}),
          ...((existing?.logo ?? known?.id ?? (toolkit && BUNDLED_LOGOS[toolkit]))
            ? { logo: existing?.logo ?? known?.id ?? BUNDLED_LOGOS[toolkit!] }
            : {}),
          ...(existing ? { action, connectorId: existing.id } : composioFirst ? { action: "composio" as const } : {}),
        };
        chats.addMessage(ctx.chatId, "system", [{ type: "card", card: "connector_request", connector: card }]);
        if (askOwner)
          return {
            text: `A card is now showing in the chat, but ${display} needs Composio, which only the assistant's owner can set up: tell the user to ask the owner to sign in to Composio (Settings → Connections). Once they have, the card connects it. Carry on with the rest.`,
          };
        return {
          text: "A card is now showing in the chat. Carry on; once the user connects it, its tools are available from your next turn.",
        };
      },
    }),
  ];
}
