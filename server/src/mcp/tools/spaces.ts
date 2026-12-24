import { realpathSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import type { Space } from "../../protocol/models.ts";
import { MAX_PAGE_BYTES, type Spaces } from "../../spaces/spaces.ts";
import { defineTool } from "../endpoint.ts";

/** Spaces for the agent (design §16, decisions of 2026-11-08): build and update the user's pages. */
export function spaceTools(spaces: Spaces, workspaceDir: string) {
  return [
    defineTool({
      name: "space_save",
      title: "Save a Space",
      brief:
        "Create or replace a Space, a self-contained HTML page the user opens in KrewBot. No network: inline CSS, JavaScript, data and pictures (data: URLs). window.krewbot.load()/save(value) keep its state; read it with space_read before a rewrite. Over a few KB, write a workspace file and give `file`.",
      description: [
        "Create or replace a Space: a self-contained HTML page the user opens in KrewBot, from Library → Spaces.",
        "A new Space isn't pinned: only the user pins a Space to the sidebar (from its … menu), so never say it's pinned unless space_list says so.",
        "The page is shown with NO network: inline all CSS and JavaScript, put the data in the page, and use data: URLs for any picture. Links to websites are fine (they open in the browser).",
        "A page can keep small state of its own (ticked items, notes, filters): `await window.krewbot.load()` returns what it saved last (or null) and `window.krewbot.save(value)` saves any JSON value. Read it with space_read before rewriting a page, so changes you make agree with what the user did.",
        "Make it work on a phone and a Mac, in light and dark mode.",
        "Give the page as `html`, or, for anything longer than a few KB, write it to a file in your workspace first and give its path as `file`: a long `html` can get cut off on the way and the save then fails.",
      ].join(" "),
      input: {
        name: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,47}$/)
          .describe("Short id of lowercase letters, digits and dashes, e.g. reading-list; the same name replaces the page"),
        title: z.string().min(1).max(80),
        html: z.string().min(20).optional().describe("The whole page; or give `file` instead"),
        file: z
          .string()
          .min(1)
          .optional()
          .describe("An HTML file in your workspace (its path, absolute or relative to the workspace) to save as the page"),
        resetState: z.boolean().optional().describe("Also forget what the page saved (default: keep it)"),
      },
      handler: (_ctx, { name, title, html, file, resetState }) => {
        if ((html === undefined) === (file === undefined)) throw new Error("Give the page as html or as file, one of the two.");
        const page = html ?? readWorkspaceFile(workspaceDir, file!);
        const { space, created } = spaces.save(name, title, page, resetState);
        const where = !created || space.pinned ? "" : " It's in Library → Spaces, not pinned (only the user pins a Space to the sidebar).";
        return { text: `${created ? "Created" : "Updated"} the Space ${describe(space)}.${where}` };
      },
    }),
    defineTool({
      name: "space_list",
      title: "List Spaces",
      description: "List the user's Spaces.",
      input: {},
      readOnly: true,
      handler: () => {
        const all = spaces.list();
        return { text: all.length ? all.map((s) => `- ${describe(s)}`).join("\n") : "There are no Spaces yet." };
      },
    }),
    defineTool({
      name: "space_read",
      title: "Read a Space",
      description: "A Space's HTML and the state the page saved (what the user ticked, typed or chose).",
      input: { name: z.string().min(1).max(48), html: z.boolean().optional().describe("Include the HTML (default true)") },
      readOnly: true,
      handler: (_ctx, { name, html }) => {
        const s = spaces.get(name);
        return {
          text: [`Space ${describe(s.space)}`, `Saved state: ${s.state ?? "none"}`, ...(html === false ? [] : ["HTML:", s.html])].join(
            "\n",
          ),
        };
      },
    }),
  ];
}

/** A file the agent wrote in its workspace, read as a page. Only the workspace: a link out of it doesn't count. */
function readWorkspaceFile(workspaceDir: string, file: string): string {
  let path: string;
  let root: string;
  try {
    root = realpathSync(workspaceDir);
    path = realpathSync(isAbsolute(file) ? file : join(workspaceDir, file));
  } catch {
    throw new Error(`There's no file at ${file} in your workspace (${workspaceDir}).`);
  }
  const rel = relative(root, path);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${file} isn't in your workspace (${workspaceDir}); write the page there.`);
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${file} isn't a file.`);
  if (st.size > MAX_PAGE_BYTES) throw new Error("The page is too large (2 MB at most); keep pictures small");
  return readFileSync(path, "utf8");
}

function describe(s: Space): string {
  return `${s.name} (“${s.title}”${s.pinned ? ", pinned" : ""})`;
}
