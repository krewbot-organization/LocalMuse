import { z } from "zod";
import type { Approvals } from "../../approvals/approvals.ts";
import type { FetchedSkill, SkillSource } from "../../skills/skill-source.ts";
import type { Skills } from "../../skills/skills.ts";
import { withApproval } from "../approval.ts";
import { defineTool } from "../endpoint.ts";

const SHOW_MAX = 20_000;

/**
 * Installing a skill from a link (design §15, approved 2026-11-07). The approval card lists every file and
 * shows SKILL.md in full; the approval is tied to a hash of the contents, so if the link serves something
 * else by the time the agent installs, it asks again. Skills the agent writes itself need no tool.
 */
export function skillTools(skills: Skills, source: SkillSource, approvals: Approvals) {
  return [
    defineTool({
      name: "skill_install",
      title: "Install a skill from a link",
      description:
        "Install a skill from a link: a GitHub folder (https://github.com/<owner>/<repo>/tree/<branch>/<path>) or a direct link to a SKILL.md. Always needs the user's approval, which shows them every file: the first call queues it; after approval call again with the same arguments. To make a new skill yourself, just write it in the skills folder instead.",
      input: { url: z.string().min(8).max(2000) },
      handler: async (ctx, { url }) => {
        let skill: FetchedSkill;
        let name: string;
        try {
          skill = await source.get(url.trim());
          name = skills.nameFor(skill);
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
        if (skills.list().some((s) => s.name === name))
          return { text: `A skill called ${name} already exists; ask the user whether to remove it first.`, isError: true };
        return withApproval(
          approvals,
          ctx,
          "skill_install",
          { url: skill.url, hash: skill.hash },
          describe(name, skill),
          async () => {
            try {
              skills.install(skill, ctx.chatId);
              return { text: `Installed the ${name} skill. It's available from the next message on.` };
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
          { kind: "install-skill" },
        );
      },
    }),
  ];
}

/** The approval card: what will be written, with SKILL.md in full. */
function describe(name: string, skill: FetchedSkill): string {
  const md = new TextDecoder().decode(skill.files.find((f) => f.path === "SKILL.md")!.data);
  const list = skill.files.map((f) => `- ${f.path} (${size(f.data.length)})`).join("\n");
  const shown = md.length > SHOW_MAX ? `${md.slice(0, SHOW_MAX)}\n… (${size(md.length - SHOW_MAX)} more)` : md;
  return `Install the skill “${name}” from ${skill.url}\nIts scripts run under the normal rules.\n\nFiles:\n${list}\n\nSKILL.md:\n${shown}`;
}

function size(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
}
