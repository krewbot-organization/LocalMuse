// Switching engines (design §6). Each engine keeps its own session per chat. When a turn runs on an
// engine whose session hasn't seen everything in the chat, it's seeded with what it missed:
// - no session yet: the latest checkpoint (from either engine) and the messages since, trimmed;
// - an older session (switching back, or a reminder posted since): just the messages since it last took part.
import type { ChatStore } from "../chats/chat-store.ts";
import type { AttachmentPart, Message } from "../protocol/models.ts";
import { withOffset } from "../schedules/recurrence.ts";
import { CUT_OFF, oneLine } from "./tool-display.ts";

/** Roughly how much earlier conversation a new session is seeded with. */
const SEED_BUDGET_CHARS = 60_000;

/** What a message's attachment says instead of its name (a message that never reached the engine: as when it's sent). */
type Attached = (m: Message, p: AttachmentPart) => string | undefined;

export function buildSeed(
  chats: ChatStore,
  chatId: string,
  engine: string,
  beforeMessageId: string,
  tz: string,
  attached?: Attached,
): string | undefined {
  const sessionId = chats.engineSession(chatId, engine);
  if (sessionId) {
    const seen = chats.engineSeen(chatId, engine);
    if (!seen) return undefined; // a session from before seen tracking: assume it's current
    // A notice may have come during a turn that wasn't told of it: those are tracked apart, and told up to now.
    const missed = latestNotices(
      chats
        .messagesBetween(chatId, seen.notices < seen.upTo ? seen.notices : seen.upTo)
        .filter((m) => sent(m) && (noticeOf(m) ? m.id > seen.notices : m.id > seen.upTo && m.id < beforeMessageId)),
    );
    if (!missed.length) return undefined;
    return `While you were away from this chat, it continued:\n\n${transcript(missed, tz, attached)}`;
  }

  const checkpoint = chats.latestCheckpoint(chatId);
  const from = checkpoint?.upToMessageId ?? "";
  const notices = checkpoint?.noticesUpTo ?? from;
  const since = latestNotices(
    chats
      .messagesBetween(chatId, notices < from ? notices : from)
      .filter((m) => sent(m) && (noticeOf(m) ? m.id > notices : m.id > from && m.id < beforeMessageId)),
  );
  // An empty summary is a fresh start (ChatStore.startFresh): nothing from before it.
  if (!checkpoint?.summary && !since.length) return undefined;
  const { kept, omitted } = trimToBudget(since, SEED_BUDGET_CHARS - (checkpoint?.summary.length ?? 0), tz);
  const parts: string[] = ["This chat started before this session. Here is what happened so far, so you can carry on."];
  if (checkpoint?.summary) parts.push(`Summary of the earlier conversation:\n${checkpoint.summary}`);
  if (omitted)
    parts.push(`(${omitted} earlier message${omitted === 1 ? "" : "s"} not shown; use search_chats or read_chat if you need them.)`);
  if (kept.length) parts.push(`Messages${checkpoint?.summary ? " since the summary" : ""}:\n\n${transcript(kept, tz, attached)}`);
  return parts.join("\n\n");
}

// Rejected inputs stay visible in history, but were never submitted to an engine.
// A message with nothing to show the agent (most cards) isn't one it missed.
function sent(message: Message) {
  if (!bodyOf(message)) return false;
  if (message.author !== "agent") return message.status !== "error";
  return !message.error || message.parts.length > 0;
}

const noticeOf = (m: Message): string | undefined =>
  m.parts.map((p) => (p.type === "card" && p.card === "notice" ? p.notice?.text : undefined)).find(Boolean);

/** The same notice several times (an hourly reminder in an idle chat): only the latest. */
function latestNotices(messages: Message[]): Message[] {
  const last = new Map(messages.map((m) => [noticeOf(m), m.id]));
  return messages.filter((m) => !noticeOf(m) || last.get(noticeOf(m)) === m.id);
}

function trimToBudget(messages: Message[], budget: number, tz: string): { kept: Message[]; omitted: number } {
  const kept: Message[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const size = render(messages[i]!, tz).length;
    if (used + size > budget && kept.length) return { kept: kept.reverse(), omitted: i + 1 };
    kept.push(messages[i]!);
    used += size;
  }
  return { kept: kept.reverse(), omitted: 0 };
}

function transcript(messages: Message[], tz: string, attached?: Attached): string {
  return messages.map((m) => render(m, tz, attached)).join("\n\n");
}

function render(m: Message, tz: string, attached?: Attached): string {
  const who = m.author === "user" ? "User" : m.author === "agent" ? "You" : "KrewBot";
  return `${who} (${withOffset(m.createdAt, tz)}):\n${bodyOf(m, attached)}`;
}

function bodyOf(m: Message, attached?: Attached): string {
  return m.parts
    .map((p) => {
      if (p.type === "text") return p.text;
      if (p.type === "attachment") return attached?.(m, p) ?? `[attachment: ${p.name}]`;
      if (p.type === "tool")
        return `[${p.name}: ${oneLine(p.summary, 120)} (${p.output === CUT_OFF ? "stopped, may not have run" : p.status})]`;
      // What KrewBot told the person there (a reminder that fired): they may answer it.
      if (p.type === "card" && p.card === "notice") return p.notice?.text ?? "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
