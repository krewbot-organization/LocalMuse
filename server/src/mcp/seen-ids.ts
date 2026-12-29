/**
 * The ids a chat's tools have shown it ("Name [id]", "(id …)"), so a refusal can name the one a model meant when it
 * passed back a shortened id ("chat187…" for "iMessage;+;chat187…"). Only a hint in the refusal: the call is never
 * made with a guessed id (a message sent to the wrong group is worse than a refusal).
 */

/** Ids are long and have no spaces: a calendar's or a group's name in brackets isn't one. */
const SHOWN = [/\[([^\s[\]]{8,300})\]/g, /\(id ([^\s(),]{8,300})[),]/g];
const PER_CHAT = 500;
const CHATS = 200;

export class SeenIds {
  private readonly byChat = new Map<string, string[]>();

  /** A tool's answer in `chat`: the ids in it are kept (the newest last). */
  note(chat: string, text: string): void {
    const found = SHOWN.flatMap((re) => [...text.matchAll(re)].map((m) => m[1]!));
    if (!chat || !found.length) return;
    const kept = (this.byChat.get(chat) ?? []).filter((id) => !found.includes(id));
    this.byChat.delete(chat);
    this.byChat.set(chat, [...kept, ...new Set(found)].slice(-PER_CHAT));
    if (this.byChat.size > CHATS) this.byChat.delete(this.byChat.keys().next().value!);
  }

  /**
   * The one id shown in `chat` that `given` is a shortened form of: its pieces (split at "…" or "...") in order in
   * it. Undefined when `given` was shown as it is, or none or several match.
   */
  meant(chat: string, given: string): string | undefined {
    const shown = this.byChat.get(chat);
    if (!shown || shown.includes(given)) return undefined;
    const pieces = given
      .split(/…|\.{3,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (pieces.join("").length < 4) return undefined;
    const fits = (id: string) => {
      let at = 0;
      for (const p of pieces) {
        const i = id.indexOf(p, at);
        if (i < 0) return false;
        at = i + p.length;
      }
      return true;
    };
    const matches = shown.filter(fits);
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** A refusal for a call that gave `given`, with the id it most likely meant, when there's exactly one. */
  hint(chat: string, given: unknown, text: string): string {
    const id = typeof given === "string" ? this.meant(chat, given) : undefined;
    return id ? `${text}\n${given} isn't an id you were shown: did you mean ${id}? Give ids whole, exactly as listed.` : text;
  }
}
