import { z } from "zod";
import accounts from "../../manual/accounts.md" with { type: "text" };
import devices from "../../manual/devices.md" with { type: "text" };
import features from "../../manual/features.md" with { type: "text" };
import index from "../../manual/index.md" with { type: "text" };
import moving from "../../manual/moving.md" with { type: "text" };
import security from "../../manual/security.md" with { type: "text" };
import settings from "../../manual/settings.md" with { type: "text" };
import setup from "../../manual/setup.md" with { type: "text" };
import troubleshooting from "../../manual/troubleshooting.md" with { type: "text" };
import { accessPage } from "../../permissions/access-text.ts";
import { withDefaults } from "../../settings/agent-settings.ts";
import { defineTool, type McpEndpoint } from "../endpoint.ts";
import { describeSettings } from "./configure.ts";

/** The hand-written pages (src/manual), compiled into the server so they ship with every build. */
export const MANUAL_PAGES = { index, setup, settings, security, accounts, devices, features, moving, troubleshooting } as const;
export const MANUAL_NAMES = [...Object.keys(MANUAL_PAGES), "access", "tools", "settings-reference"] as const;

/** One page of the manual; `access`, `tools` and `settings-reference` are generated from the code. */
export function manualPage(name: string, mcp: McpEndpoint): string | undefined {
  if (name in MANUAL_PAGES) return MANUAL_PAGES[name as keyof typeof MANUAL_PAGES];
  if (name === "access") return accessPage();
  if (name === "tools") {
    return `# Your tools\n\nGenerated from the running server. Connectors add theirs as <connector>__<tool>.\n\n${mcp
      .describeTools()
      .map((t) => `## ${t.name}\n${t.title}. ${t.description}`)
      .join("\n\n")}\n`;
  }
  if (name === "settings-reference") {
    return `# Settings reference\n\nGenerated from the schema.\n\n${describeSettings()}\n\nDefaults:\n\n\`\`\`json\n${JSON.stringify(withDefaults({}), null, 2)}\n\`\`\`\n`;
  }
  return undefined;
}

/**
 * The manual (design §17, decisions of 2026-11-08): how KrewBot works, for the assistant. Served by a
 * tool rather than a folder, so it ships inside the compiled server and needs no sandbox opening.
 */
export function manualTools(mcp: McpEndpoint) {
  return [
    defineTool({
      name: "manual_read",
      title: "Read the KrewBot manual",
      description: `Read a page of KrewBot's manual: how KrewBot works, what you may do on the Mac (access), its settings, security, accounts, devices, features, moving and troubleshooting. Read the right page before answering a question about KrewBot or changing its configuration. Pages: ${MANUAL_NAMES.join(", ")}.`,
      input: { page: z.enum(MANUAL_NAMES).default("index") },
      readOnly: true,
      handler: (_ctx, { page }) => ({ text: manualPage(page, mcp) ?? "No such page." }),
    }),
  ];
}
