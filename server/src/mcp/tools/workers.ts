import { z } from "zod";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Worker } from "../../protocol/models.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import type { TurnRunner } from "../../turns/turn-runner.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/** The chat's agent stopping or correcting one of its running workers. Not a worker's own tools. */
export function workerTools(chats: ChatStore, turns: () => TurnRunner) {
  /** The worker, when it's one of the calling chat's: else why not. */
  const mine = (chatId: string, id: string) => {
    if (chats.parentOf(chatId)) return { error: "Only the chat's agent manages workers, not a worker." };
    const w = chats.exists(id) && chats.parentOf(id) === chatId ? chats.worker(id) : undefined;
    if (!w) return { error: `No worker ${id} in this chat. Your running workers are in your notes.` };
    if (w.state !== "running") return { error: `"${w.title}" isn't running any more (${w.state}).` };
    return { w };
  };
  return [
    defineTool({
      name: "workers_list",
      title: "List workers",
      description:
        "This chat's workers and scheduled runs, running and ended in the last day, newest first: id, state, when, result. Read one's whole run with worker_read.",
      input: { all: z.boolean().optional().describe("Every chat's, not just this chat's") },
      readOnly: true,
      // Made again to follow a job or a page: its repeats are watching (Repeats).
      watch: true,
      handler: (ctx, { all }) => {
        const list = chats.workers().filter((w) => all || w.chatId === ctx.chatId);
        if (!list.length) return { text: all ? "No workers in the last day." : "No workers in this chat in the last day." };
        return { text: list.map((w) => describeWorker(w, ctx.timeZone)).join("\n") };
      },
    }),
    defineTool({
      name: "worker_read",
      title: "Read a worker's run",
      description:
        "Everything a worker or scheduled run did (by its id from workers_list or your notes): its brief, its text, every tool call with its input, output and status, and errors. Long runs come in pages: pass `from` to go on.",
      input: {
        worker: listedId().min(1),
        from: z.number().int().min(0).optional().describe("The entry to start at, from the previous page's end"),
      },
      readOnly: true,
      handler: (ctx, { worker, from }) => {
        if (!chats.exists(worker) || !chats.parentOf(worker))
          return { text: `No worker ${worker}: workers_list has the ids.`, isError: true };
        return { text: readRun(chats, worker, from ?? 0, ctx.timeZone) };
      },
    }),
    defineTool({
      name: "worker_stop",
      title: "Stop a worker",
      description:
        "Stop one of this chat's running workers (by its id from your notes), e.g. when the user no longer wants it. Its cards waiting for the user are withdrawn.",
      input: { worker: listedId().min(1) },
      handler: async (ctx, { worker }) => {
        const r = mine(ctx.chatId, worker);
        if (r.error) return { text: r.error, isError: true };
        await turns().stopWorker(worker);
        return { text: `Stopped "${r.w!.title}".` };
      },
    }),
    defineTool({
      name: "worker_correct",
      title: "Correct a worker",
      description:
        "Send one of this chat's running workers a correction (by its id from your notes), e.g. what the user now wants instead. It takes effect at the worker's next step.",
      input: { worker: listedId().min(1), note: z.string().min(1).max(2000) },
      handler: async (ctx, { worker, note }) => {
        const r = mine(ctx.chatId, worker);
        if (r.error) return { text: r.error, isError: true };
        if (!(await turns().correctWorker(worker, note)))
          return {
            text: `Could not deliver the correction to "${r.w!.title}". Check its current progress before trying again.`,
            isError: true,
          };
        return { text: `"${r.w!.title}" gets the correction at its next step.` };
      },
    }),
  ];
}

/** One line per worker for workers_list. */
export function describeWorker(w: Worker, tz: string): string {
  const took = w.endedAt ? `, took ${Math.max(1, Math.round((w.endedAt - w.startedAt) / 60_000))} min` : "";
  return `- [${w.id}] "${w.title}"${w.scheduleId ? " (scheduled)" : ""}: ${w.state}, started ${withOffset(w.startedAt, tz)}${took}${w.result ? `, result: ${w.result}` : ""}`;
}

/** A page of characters per worker_read call: a run's tool outputs (each up to 4000) add up fast. */
export const RUN_PAGE_CHARS = 30_000;

/** A worker's run as numbered entries (one per text, tool call or error), from `from`, up to a page. */
export function readRun(chats: ChatStore, id: string, from: number, tz: string): string {
  const w = chats.worker(id);
  const entries: string[] = [];
  for (const m of chats.listMessages(id, { limit: 10_000 }).messages) {
    const when = withOffset(m.createdAt, tz);
    for (const p of m.parts) {
      if (p.type === "text" && p.text.trim()) entries.push(`${m.author === "user" ? "brief" : m.author} ${when}: ${p.text}`);
      else if (p.type === "tool") entries.push(`tool ${p.rawName} (${p.status})\n  input: ${p.input ?? ""}\n  output: ${p.output ?? ""}`);
      else if (p.type === "attachment") entries.push(`attachment: ${p.name}`);
    }
    if (m.error) entries.push(`error: ${m.error}`);
  }
  const out: string[] = [];
  let size = 0;
  let i = from;
  for (; i < entries.length; i++) {
    const e = `#${i} ${entries[i]}`;
    if (out.length && size + e.length > RUN_PAGE_CHARS) break;
    out.push(e);
    size += e.length;
  }
  const head = `${describeWorker(w, tz).slice(2)}\nEntries ${from}–${i - 1} of ${entries.length}.`;
  const more = i < entries.length ? `\n\nMore: worker_read with from ${i}.` : "";
  return `${head}\n\n${out.join("\n\n")}${more}`;
}
