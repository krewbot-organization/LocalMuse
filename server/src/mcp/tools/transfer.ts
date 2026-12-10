import { z } from "zod";
import type { Approvals } from "../../approvals/approvals.ts";
import type { Migration, TargetFacts } from "../../migration/migration.ts";
import { validSshTarget } from "../../migration/ssh.ts";
import { withApproval } from "../approval.ts";
import { defineTool } from "../endpoint.ts";

const CHECK_VALID_MS = 30 * 60_000;

const sshTarget = z
  .string()
  .min(1)
  .max(200)
  .refine(validSshTarget, "user@host, host, or a Host name from ~/.ssh/config (optionally :port)")
  .describe("The machine's SSH address, as the user would type it after `ssh`");

/**
 * Moving KrewBot from this Mac to a server (live migration, design §17, decisions of 2026-11-08). The
 * agent inspects the machine, then one approval covers set-up, copy and check; switching over is a second
 * approval. Uses this Mac's own ssh and keys; the server does the steps, not the agent's shell.
 */
export function transferTools(migration: Migration, approvals: Approvals) {
  /** transfer_check_target's findings by target, for transfer_start's card. */
  const checked = new Map<string, { facts: TargetFacts; at: number }>();
  const statusText = () => {
    const s = migration.status();
    const checks = s.checks.map((c) => `- ${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? `: ${c.detail}` : ""}`).join("\n");
    return [`Phase: ${s.phase}${s.target ? ` (${s.target})` : ""}`, s.detail, checks].filter(Boolean).join("\n");
  };
  return [
    defineTool({
      name: "transfer_check_target",
      title: "Check a server for the move",
      description:
        "Before moving KrewBot to a server the user has (a VPS): connect over SSH with this Mac's keys and report what it has (OS, architecture, Docker, free disk). Read-only; asks the user first. If it can't log in, ask the user to set up SSH key access first (or check the address). The devices follow through the relay, so this assistant must have joined it (registered); transfer_start refuses otherwise.",
      input: { ssh: sshTarget },
      readOnly: true,
      handler: async (ctx, { ssh }) =>
        // Asks first: it logs in with this Mac's keys, and the host could be anyone's.
        withApproval(
          approvals,
          ctx,
          "transfer_check_target",
          { ssh },
          `Check ${ssh} for a move: log in over SSH with this Mac's keys and read what it has (system, Docker, free disk). Read-only: nothing is moved or changed there`,
          async () => {
            const facts = await migration.inspect(ssh);
            if (!facts.reachable)
              return { text: `Couldn't log in to ${ssh} over SSH (keys only, no password prompts): ${facts.error}`, isError: true };
            checked.set(ssh, { facts, at: Date.now() });
            const plan = migration
              .plan(ssh, facts)
              .map((p, i) => `${i + 1}. ${p}`)
              .join("\n");
            return {
              text:
                `${ssh}: ${facts.os} ${facts.arch}, ${facts.root ? "root" : facts.sudo ? "not root, passwordless sudo works" : "not root and no passwordless sudo (the plan needs one of them)"}, Docker ${facts.docker ? "installed" : "not installed"}, ${facts.freeGb} GB free.` +
                (facts.existingContainer ? "\nIt already runs a container named krewbot: the move can't start until that's removed." : "") +
                `\n\nThe plan transfer_start runs (one approval):\n${plan}`,
            };
          },
          { kind: "move" },
        ),
    }),
    defineTool({
      name: "transfer_start",
      title: "Move KrewBot to a server",
      description:
        "Start moving KrewBot to the server checked with transfer_check_target: sets it up, copies everything while the user keeps working, and checks the copy. Needs the user's approval for the whole plan. Progress shows in this chat; when the check is done you'll be told, then ask the user to switch over (transfer_handoff).",
      input: { ssh: sshTarget },
      handler: async (ctx, { ssh }) => {
        // No login before the card: the plan comes from a recent check, if any (the move inspects again once approved).
        const recent = checked.get(ssh);
        const plan = migration.plan(ssh, recent && Date.now() - recent.at < CHECK_VALID_MS ? recent.facts : undefined);
        return withApproval(
          approvals,
          ctx,
          "transfer_start",
          { ssh },
          `Move KrewBot to ${ssh}:\n${plan.map((p) => `• ${p}`).join("\n")}`,
          async () => {
            migration.start(ssh);
            return {
              text: "Started. It runs in the background; progress notes appear in this chat, and you'll be told when the new server has been checked.",
            };
          },
          { kind: "move" },
        );
      },
    }),
    defineTool({
      name: "transfer_status",
      title: "Move status",
      description:
        "Where the move to the new server stands, with the checks. `recheck`: run the checks again (e.g. after the user fixed what failed, or opened KrewBot on a device that wasn't on the relay yet).",
      input: { recheck: z.boolean().optional() },
      readOnly: true,
      handler: async (_ctx, { recheck }) => {
        if (recheck) {
          try {
            await migration.check();
          } catch (err) {
            return { text: `Couldn't re-check: ${err instanceof Error ? err.message : String(err)}`, isError: true };
          }
        }
        return { text: statusText() };
      },
    }),
    defineTool({
      name: "transfer_handoff",
      title: "Switch to the new server",
      description:
        "Switch over to the checked new server: a pause of a few seconds, a final copy, then every device (this Mac included) moves there through the relay. Devices the Devices check names as not on the relay yet must be paired again afterwards. Needs the user's approval. This Mac then connects to the new server; its own copy stays on disk.",
      input: {},
      handler: async (ctx) => {
        const s = migration.status();
        if (s.phase !== "ready") return { text: `Not ready to switch over.\n${statusText()}`, isError: true };
        return withApproval(
          approvals,
          ctx,
          "transfer_handoff",
          { target: s.target },
          `Switch KrewBot over to ${s.target}: a few seconds' pause, then all your devices use the new server through the relay`,
          async () => {
            // After this turn ends: the handoff waits for running turns, this one included.
            setTimeout(() => void migration.handoff().catch(() => {}), 0);
            return {
              text: `Switching over now. This chat pauses for a few seconds; the app reconnects to the new server through the relay by itself. Finish your reply briefly.`,
            };
          },
          { kind: "move" },
        );
      },
    }),
    defineTool({
      name: "transfer_cancel",
      title: "Cancel the move",
      description:
        "Stop a move that hasn't switched over, and remove the new container and its data from the server. Needs the user's approval.",
      input: {},
      handler: async (ctx) => {
        const s = migration.status();
        if (s.phase === "idle") return { text: "No move is in progress." };
        return withApproval(
          approvals,
          ctx,
          "transfer_cancel",
          { target: s.target },
          `Cancel the move to ${s.target} and delete the new container and its copy of your data there`,
          async () => {
            await migration.cancel();
            return { text: "Cancelled; the new container and its data are gone. Nothing changed here." };
          },
          { kind: "manage-krewbot" },
        );
      },
    }),
  ];
}
