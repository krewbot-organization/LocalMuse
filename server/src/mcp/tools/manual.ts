import { z } from "zod";
import { COMMANDS } from "../../cli/help.ts";
import devices from "../../manual/devices.md" with { type: "text" };
import features from "../../manual/features.md" with { type: "text" };
import moving from "../../manual/moving.md" with { type: "text" };
import security from "../../manual/security.md" with { type: "text" };
import troubleshooting from "../../manual/troubleshooting.md" with { type: "text" };
import { accessPage } from "../../permissions/access-text.ts";
import { KINDS, type Kind } from "../../permissions/kinds.ts";
import { defineTool } from "../endpoint.ts";

const kinds = (pick: (k: Kind) => boolean | undefined) =>
  Object.values(KINDS as Record<string, Kind>)
    .filter(pick)
    .map((k) => k.name)
    .join("; ");

/** The security page's Ask-only lists, generated from the kinds of action and the settings rules. */
function askOnlySection(): string {
  return `## Ask-only actions

Generated from KrewBot's rules.

- **One tap from any device, never Always:** ${kinds((k) => k.askOnly)}.
- **Allow once, never Always, but not Ask-only:** ${kinds((k) => k.noAlways)}.
- settings_update's description lists the settings changes that ask first or are refused.
`;
}

/** The `cli` page: the krewbot command, from its own help. */
function cliPage(): string {
  return `# The krewbot command

On the machine that runs KrewBot (in Docker: \`docker exec krewbot krewbot …\`); a hosted assistant has no
terminal for the user. Generated from \`krewbot help\`.

${Object.entries(COMMANDS)
  .map(([name, h]) => `## krewbot ${name}: ${h.summary}\n\n${h.usage.map((l) => `    ${l}`).join("\n")}`)
  .join("\n\n")}
`;
}

/** Every page, with one line on what's in it (manual_read's description lists them). */
const PAGES: Record<string, { about: string; text: () => string }> = {
  features: {
    about:
      "what KrewBot does: chats, schedules, workers, the apps' sidebar, the To-do list, the Feed and check-ins, Friends, the Library, the browser and the user's own Chrome, the Mac and keeping it awake, skills, connectors and mail accounts, web search",
    text: () => features,
  },
  security: {
    about:
      "approvals (system and user permissions, Always), the Ask-only list, macOS permissions, the passcode, erasing everything, secrets",
    text: () => `${security.trimEnd()}\n\n${askOnlySection()}`,
  },
  access: {
    about:
      "what you may do on the Mac: what runs freely, asks or is forbidden, the sandbox and the card through it, installs, full access, vault secrets (generated from the rules)",
    text: accessPage,
  },
  devices: {
    about: "pairing iPhones and Macs, Sign in with Apple, the relay, the local network, Tailscale, push notifications",
    text: () => devices,
  },
  moving: {
    about: "where KrewBot runs and keeps its data, moving it to another machine or the KrewBot cloud, restarting",
    text: () => moving,
  },
  troubleshooting: { about: "what to check when something doesn't work", text: () => troubleshooting },
  cli: { about: "the krewbot command on the machine that runs KrewBot (generated from its help)", text: cliPage },
};

export const MANUAL_NAMES = Object.keys(PAGES) as [string, ...string[]];

/** One page of the manual, or undefined. */
export function manualPage(name: string): string | undefined {
  return PAGES[name]?.text();
}

/**
 * The manual (design §17, decisions of 2026-11-08): how KrewBot works, for the assistant. Served by a
 * tool rather than a folder, so it ships inside the compiled server and needs no sandbox opening.
 */
export function manualTools() {
  return [
    defineTool({
      name: "manual_read",
      title: "Read the KrewBot manual",
      description: `Read a page of KrewBot's manual, before answering a question about KrewBot or changing its configuration. Each setting is described by settings_get. Pages:\n${Object.entries(
        PAGES,
      )
        .map(([name, p]) => `- ${name}: ${p.about}`)
        .join("\n")}`,
      input: { page: z.enum(MANUAL_NAMES) },
      readOnly: true,
      handler: (_ctx, { page }) => ({ text: manualPage(page) ?? "No such page." }),
    }),
  ];
}
