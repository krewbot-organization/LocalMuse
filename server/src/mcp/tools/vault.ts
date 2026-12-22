import { z } from "zod";
import type { ChatStore } from "../../chats/chat-store.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { VAULT_NAME, type Vault } from "../../vault/vault.ts";
import { defineTool } from "../endpoint.ts";

/**
 * The vault for the agent (design §15): it sees what's there, never a value, and asks for new entries with
 * a card the user types into. Commands use entries as {{vault:name}} placeholders.
 */
export function vaultTools(vault: Vault, chats: ChatStore) {
  return [
    defineTool({
      name: "vault_list",
      title: "List vault entries",
      description:
        "List the user's saved secrets and logins (names, kinds and sites; never the values). Use them in shell commands as {{vault:name}} for a secret, or {{vault:name.username}} / {{vault:name.password}} for a login: KrewBot fills them in just before the command runs and hides them in the output. A secret goes freely to its site in a plain curl, not wget (full https:// URLs, common options; no pipe, redirect, &&, ; or $VAR: save the reply with -o and read it in a second command); anything else, or another host, asks the user first.",
      input: {},
      readOnly: true,
      handler: (ctx) => {
        const entries = vault.list();
        if (!entries.length) return { text: "The vault is empty." };
        return {
          text: entries
            .map(
              (e) =>
                `- ${e.name} (${e.kind}${e.site ? `, ${e.site}` : ""})${e.lastUsedAt ? `, last used ${withOffset(e.lastUsedAt, ctx.timeZone).slice(0, 10)}` : ""}`,
            )
            .join("\n"),
        };
      },
    }),
    defineTool({
      name: "vault_request",
      title: "Ask the user to add a secret",
      description:
        "Show the user a card in this chat where they type a secret (an API key, a token) or a login into the vault. You never see what they type; once it's saved (check with vault_list) use it as a {{vault:name}} placeholder. Never ask for secrets in the chat itself.",
      input: {
        name: z.string().regex(VAULT_NAME).describe("Short name, e.g. github-token or bank"),
        kind: z.enum(["secret", "login"]),
        site: z
          .string()
          .max(200)
          .optional()
          .describe("The site it's for, e.g. api.openai.com: the secret goes there without asking; other hosts ask first"),
        reason: z.string().max(300).optional().describe("One line on what it's for, shown on the card"),
      },
      handler: (ctx, { name, kind, site, reason }) => {
        if (vault.get(name)) return { text: `“${name}” is already in the vault; use it as a placeholder.`, isError: true };
        chats.addMessage(ctx.chatId, "system", [
          {
            type: "card",
            card: "vault_request",
            vault: { name: name.toLowerCase(), kind, ...(site ? { site } : {}), ...(reason ? { reason } : {}) },
          },
        ]);
        return { text: "A card is now showing in the chat for the user to fill in. Carry on; check vault_list later." };
      },
    }),
  ];
}
