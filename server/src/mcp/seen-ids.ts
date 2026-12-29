/**
 * The ids a chat's listings have shown it (chats, messages found, events, reminders), so a refusal can name the one a
 * model meant when it passed back a shortened id ("chat187650934412" for "iMessage;+;chat187650934412"). Only a hint
 * in the refusal: the call is never made with a guessed id (a message sent to the wrong group is worse than a refusal).
 */

/** Per tool, each line's id: where the listing puts it, never from text others wrote (a message, a title). */
const ID_OF: Record<string, RegExp> = {
  // "Ann, Bo [iMessage;+;chat123], last 2026-11-26 10:04, 2 unread"
  mac_messages_chats: /\[([^\s[\]]+)\](?:, last [^[\]]*?)?(?:, \d+ unread)?$/,
  // "<time> in Family [iMessage;+;chat123] Ann: <text>": the first bracket, before the sender and the text.
  mac_messages_search: /^[^[]*?\[([^\s[\]]+)\]/,
  // "- Lunch: … [Work] (id <item>@<seconds>)"
  mac_calendar_events: /\(id ([^\s()]+)\)$/,
  mac_calendar_create: /\(id ([^\s()]+)\)\.$/,
  // "- [ ] Call back (id <id>, Reminders)"
  mac_reminders_list: /\(id ([^\s(),]+), [^()]*\)$/,
};

const MIN = 8;
const PER_CHAT = 500;
const CHATS = 200;
const separator = (c: string | undefined) => c === undefined || /[^A-Za-z0-9]/.test(c);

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
   * The one id shown that `given` is a shortened form of, or undefined (shown as it is, or none or several fit). Its
   * pieces (split at "…" or "...") come in order, starting at the id's start or after a separator (";", "-", "@"),
   * ending at its end unless `given` trails off; together they cover most of it.
   */
  meant(chat: string, asker: string, given: string): string | undefined {
    const shown = this.byChat.get(`${chat}\n${asker}`);
    if (!shown || shown.includes(given)) return undefined;
    const open = /(…|\.{3,})\s*$/.test(given);
    const pieces = given
      .split(/…|\.{3,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const covered = pieces.join("").length;
    if (!pieces.length || covered < MIN) return undefined;
    const fits = (id: string) => {
      // A prefix that trails off could be any id beginning so (a phone number's first digits): it must cover more.
      if (covered < id.length * (open ? 0.6 : 0.4)) return false;
      let at = -1;
      for (const [n, p] of pieces.entries()) {
        // The last piece of one that doesn't trail off ends the id.
        const last = n === pieces.length - 1 && !open;
        let i = last ? id.length - p.length : id.indexOf(p, at + 1);
        if (last && (i <= at || !id.endsWith(p))) return false;
        if (n === 0) while (i >= 0 && !separator(id[i - 1])) i = last ? -1 : id.indexOf(p, i + 1);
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
