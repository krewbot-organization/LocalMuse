// Pictures and a model that can't see them (owner, 2026-12-22): a picture the person adds (attach, drop, paste,
// camera) isn't taken while the model in use is known not to read pictures; the upload is refused with a sentence the
// apps show where it was added, and what they typed stays. Known from the model's list entry (Run on this Mac's
// vision, a provider list's input types, corrected on our side where it's wrong), or from a refusal by the service:
// the first one tells the person in the chat (a notice card) and is remembered, per service and model, across
// restarts, until the model's list entry changes. Pictures already in a chat, a switch of model and tools'
// screenshots still reach the model as a note (opencode/guard-plugin.ts, local/gate.ts): the chat never breaks.
import { type Db, kvGet, kvSet } from "../db/database.ts";

const KV = "pictures.refused";
/**
 * A refusal learned for a model with no list entry (your model server, a list never fetched) can't be forgotten when
 * its entry changes: it's forgotten after a week instead (a server restarted with its vision part, under the same name).
 */
export const UNLISTED_FOR_MS = 7 * 24 * 60 * 60_000;

/** A refusal remembered: the model's list entry then ("" when none), and when. */
interface Learned {
  entry: string;
  at: number;
}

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
  // A capital first: the apps show an upload's own words only when they're a sentence (a name that starts otherwise,
  // with a digit, is said as the model's).
  const who = /^\p{L}/u.test(name) ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : `The model ${name}`;
  return `${who} can't see pictures. Choose another model in Settings → Model to send one.`;
}

/**
 * The photo formats a picture the person adds comes in (an iPhone's are often HEIC, and often over 5 MB): refused
 * whatever their size while the model can't see pictures. An SVG is text, a file for the agent's tools.
 */
const PHOTO_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/heic", "image/heif"]);

/** Whether an upload is a photo (by its type, whatever its size). */
export const isPhoto = (mime: string) => PHOTO_TYPES.has(mime.trim().toLowerCase());

export class Pictures {
  constructor(private readonly d: { db: Db; current(): PictureModel | undefined; now?: () => number }) {}

  /** Why a picture isn't taken now (the model in use doesn't read pictures), else undefined. */
  refusal(): string | undefined {
    const m = this.d.current();
    if (!m) return undefined;
    if (m.reads === false || this.learned(m)) return cantSeePictures(m.name);
    return undefined;
  }

  /**
   * The service refused a call for its picture (the guard plugin): remembered for the model in use. A call of another
   * model (`model`, when the plugin says: the fast model's, OpenCode's small one) isn't the one pictures are added for,
   * so it's left to the plugin's note. The person's message when it wasn't known before, else undefined.
   */
  refused(model?: string): string | undefined {
    const m = this.d.current();
    if (!m || (model && model !== m.model)) return undefined;
    if (m.reads === false || this.learned(m)) return undefined;
    const all = this.all();
    all[key(m)] = { entry: m.entry ?? "", at: this.now() };
    this.save(all);
    return cantSeePictures(m.name);
  }

  /** A refusal remembered for this model, unless its list entry has changed since (then it's forgotten). */
  private learned(m: PictureModel): boolean {
    const all = this.all();
    const was = all[key(m)];
    if (!was || typeof was.entry !== "string" || typeof was.at !== "number") return false;
    const changed = m.entry !== undefined && was.entry !== "" && was.entry !== m.entry;
    const stale = m.entry === undefined && was.entry === "" && this.now() - was.at > UNLISTED_FOR_MS;
    if (changed || stale) {
      delete all[key(m)];
      this.save(all);
      return false;
    }
    // Learned before its entry was known: kept with it from now on.
    if (m.entry !== undefined && was.entry === "") {
      all[key(m)] = { entry: m.entry, at: was.at };
      this.save(all);
    }
    return true;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private all(): Record<string, Learned> {
    try {
      const v = JSON.parse(kvGet(this.d.db, KV) ?? "{}") as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Learned>) : {};
    } catch {
      return {};
    }
  }

  private save(all: Record<string, Learned>) {
    kvSet(this.d.db, KV, JSON.stringify(all));
  }
}

const key = (m: PictureModel) => `${m.provider} ${m.model}`;
