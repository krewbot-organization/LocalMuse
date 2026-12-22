// Pictures and a model that can't see them (owner, 2026-12-22): a picture the person adds (attach, drop, paste,
// camera) isn't taken while the model in use is known not to read pictures; the upload is refused with a sentence the
// apps show where it was added, and what they typed stays. Known from the model's list entry (Run on this Mac's
// vision, a provider list's input types, corrected on our side where it's wrong), or from a refusal by the service:
// the first one tells the person in the chat (a notice card) and is remembered, per service and model, across
// restarts, until the model's list entry changes. Pictures already in a chat, a switch of model and tools'
// screenshots still reach the model as a note (opencode/guard-plugin.ts, local/gate.ts): the chat never breaks.
import { type Db, kvGet, kvSet } from "../db/database.ts";

const KV = "pictures.refused";

/** The model in use, as far as pictures go. */
export interface PictureModel {
  /** The service (settings.json model.provider). */
  provider: string;
  /** The model's id. */
  model: string;
  /** Its name, as the person sees it. */
  name: string;
  /** Whether its list entry says it reads pictures; undefined when there's none or it doesn't say. */
  reads?: boolean;
  /** Its list entry as it is now, when known: a learned refusal is forgotten once this changes. */
  entry?: string;
}

/** What the person reads when a picture isn't taken. */
export function cantSeePictures(name: string): string {
  // A capital first: the apps show an upload's own words only when they're a sentence.
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} can't see pictures. Choose another model in Settings → Model to send one.`;
}

/** Whether a file is a picture. */
export const isPicture = (mime: string) => /^image\//i.test(mime.trim());

export class Pictures {
  constructor(private readonly d: { db: Db; current(): PictureModel | undefined }) {}

  /** Why a picture isn't taken now (the model in use doesn't read pictures), else undefined. */
  refusal(): string | undefined {
    const m = this.d.current();
    if (!m) return undefined;
    if (m.reads === false || this.learned(m)) return cantSeePictures(m.name);
    return undefined;
  }

  /**
   * The service refused a call for its picture (the guard plugin): remembered for the model in use (`model`: the
   * model the call named, when the plugin says). The person's message when it wasn't known before, else undefined.
   */
  refused(model?: string): string | undefined {
    const m = this.d.current();
    if (!m) return undefined;
    const at = model && model !== m.model ? { ...m, model, name: model, entry: undefined } : m;
    if (at.reads === false || this.learned(at)) return undefined;
    const all = this.all();
    all[key(at)] = at.entry ?? "";
    kvSet(this.d.db, KV, JSON.stringify(all));
    return cantSeePictures(at.name);
  }

  /** A refusal remembered for this model, unless its list entry has changed since (then it's forgotten). */
  private learned(m: PictureModel): boolean {
    const all = this.all();
    const was = all[key(m)];
    if (was === undefined) return false;
    if (m.entry !== undefined && was !== "" && was !== m.entry) {
      delete all[key(m)];
      kvSet(this.d.db, KV, JSON.stringify(all));
      return false;
    }
    // Learned before its entry was known: kept with it from now on.
    if (m.entry !== undefined && was === "") {
      all[key(m)] = m.entry;
      kvSet(this.d.db, KV, JSON.stringify(all));
    }
    return true;
  }

  private all(): Record<string, string> {
    try {
      const v = JSON.parse(kvGet(this.d.db, KV) ?? "{}") as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  }
}

const key = (m: PictureModel) => `${m.provider} ${m.model}`;
