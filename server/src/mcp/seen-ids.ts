/**
 * The ids a chat's listings have shown it (Messages chats, calendar events), so a refusal can name the one a
 * model meant when it passed back a shortened id ("chat187650934412" for "iMessage;+;chat187650934412"). Only a hint
 * in the refusal: the call is never made with a guessed id (a message sent to the wrong group is worse than a refusal).
 */

/**
 * Per tool, each line's id: where the listing puts it, never from text others wrote (a message, a group's name, a
 * title). Messages ids from the chats listing only, where the id ends the line; none from reminders, whose line ends
 * with a list's name, which others choose on a shared list.
 */
const ID_OF: Record<string, RegExp> = {
  // "Ann, Bo [iMessage;+;chat123], last 2026-11-26 10:04, 2 unread"
  mac_messages_chats: /\[([^\s[\]]+)\](?:, last [^[\]]*?)?(?:, \d+ unread)?$/,
  // "- Lunch: … [Work] (id <item>@<seconds>)"
  mac_calendar_events: /\(id ([^\s()]+)\)$/,
  mac_calendar_create: /\(id ([^\s()]+)\)\.$/,
};

const MIN = 8;
const PER_CHAT = 500;
const CHATS = 200;
/** A Messages chat's service part: "iMessage;-;" (one person: a phone number or email follows), "iMessage;+;" (a group). */
const SERVICE = /^[A-Za-z]+;[-+];/;
/** A chats-listing line's chat id (it ends the line), or undefined. */
export const chatIdOf = (line: string): string | undefined => ID_OF.mac_messages_chats!.exec(line.trimEnd())?.[1];
/** A Messages chat id without its service part: what the Mac looks a chat up by. */
export const chatPart = (id: string): string => id.trim().replace(SERVICE, "");
const separator = (c: string | undefined) => c === undefined || /[;:-]/.test(c);

export class SeenIds {
  private readonly byChat = new Map<string, string[]>();

  /** `tool`'s answer in `chat` to `asker` (whose Mac): the ids its lines list are kept, the newest last. */
  note(chat: string, asker: string, tool: string, text: string): void {
    const re = ID_OF[tool];
    if (!chat || !re) return;
    const found = [
      ...new Set(
        text
          .split("\n")
          .map((l) => re.exec(l.trimEnd())?.[1])
          .filter((id): id is string => !!id && id.length >= MIN),
      ),
    ];
    if (!found.length) return;
    const key = `${chat}\n${asker}`;
    const kept = (this.byChat.get(key) ?? []).filter((id) => !found.includes(id));
    this.byChat.delete(key);
    this.byChat.set(key, [...kept, ...found].slice(-PER_CHAT));
    if (this.byChat.size > CHATS) this.byChat.delete(this.byChat.keys().next().value!);
  }

  /**
   * The one id shown that `given` is a shortened form of, or undefined (shown as it is, or none or several fit). A
   * person's chat fits only with their whole number or email (one that trails off, or a part, could be anyone's). Any
   * other id: `given`'s pieces (split at "…" or "...") in order, the first at its start or after a separator, the last
   * ending it, together covering a good part of it. One that trails off fits nothing.
   */
  meant(chat: string, asker: string, given: string): string | undefined {
    const shown = this.byChat.get(`${chat}\n${asker}`);
    if (!shown || shown.includes(given) || /(…|\.{3,})\s*$/.test(given)) return undefined;
    const pieces = given
      .replace(SERVICE, "")
      .split(/…|\.{3,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const covered = pieces.join("").length;
    if (!pieces.length || covered < MIN) return undefined;
    const fits = (id: string) => {
      const core = id.replace(SERVICE, "");
      if (/^[A-Za-z]+;-;/.test(id)) return pieces.length === 1 && pieces[0] === core;
      if (covered < core.length * 0.4) return false;
      let at = -1;
      for (const [n, p] of pieces.entries()) {
        const last = n === pieces.length - 1;
        let i = last ? core.length - p.length : core.indexOf(p, at + 1);
        if (last && (i <= at || !core.endsWith(p))) return false;
        if (n === 0) while (i >= 0 && !separator(core[i - 1])) i = last ? -1 : core.indexOf(p, i + 1);
        if (i < 0) return false;
        at = i + p.length - 1;
      }
      return true;
    };
    const matches = shown.filter(fits);
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** A refusal for a call that gave `given`, with the id it most likely meant, when there's exactly one. */
  hint(chat: string, asker: string, given: unknown, text: string): string {
    const id = typeof given === "string" ? this.meant(chat, asker, given) : undefined;
    return id ? `${text}\n${given} isn't an id you were shown: did you mean ${id}? Give ids whole, exactly as listed.` : text;
  }
}
