// Features' stability (decisions of 2026-11-27, docs/localmuse/alpha-features.md). A feature we pick starts
// **alpha**: it's off for every assistant until its owner turns it on (settings.json `alpha.<id>: true`, or
// Settings → Alpha features), and while off it's dormant: no UI, no tools, no prompt text, no background work,
// its data kept. Everything not listed here is stable. Promoting one to stable is the owner's call: it's taken
// off this list (its `alpha.<id>` key is then ignored) and the spec says so.
import type { SettingsData } from "./settings-file.ts";

export interface AlphaFeature {
  id: string;
  title: string;
  /** One line, shown under the switch. */
  description: string;
}

export const ALPHA_FEATURES = [
  {
    id: "friends",
    title: "Friends",
    description: "Your assistant talks with friends' assistants to plan things, sharing only what you choose.",
  },
  {
    // Voice calls (design §16): all on the devices; the server only keeps the switch.
    id: "voiceCalls",
    title: "Voice calls",
    description: "Talk with your assistant hands-free. Speech is recognised and spoken on your device.",
  },
  {
    // Run on this Mac below 32 GB: the 16 and 24 GB tiers' models, which leave little room for the rest.
    id: "smallMacLocalModels",
    title: "Local models on 16 and 24 GB Macs",
    description: "Lets an Apple Silicon Mac with 16 or 24 GB of memory run a model on the Mac. It may be slow.",
  },
  {
    // Ideas (docs/localmuse/ideas.md): a daily pass proposes things the assistant can build or do for you.
    id: "ideas",
    title: "Ideas",
    description: "Things your assistant offers to build or do for you, written for you each morning.",
  },
] as const satisfies readonly AlphaFeature[];

export type AlphaId = (typeof ALPHA_FEATURES)[number]["id"];

const IDS = new Set<string>(ALPHA_FEATURES.map((f) => f.id));

export function isAlphaId(id: string): id is AlphaId {
  return IDS.has(id);
}

/** An alpha feature is on only when settings.json says `true`; a feature not (or no longer) alpha is always on. */
export function alphaOn(data: Pick<SettingsData, "alpha">, id: AlphaId | string): boolean {
  if (!IDS.has(id)) return true;
  return data.alpha?.[id] === true;
}

/** Alpha features as the apps list them (server.info `alpha`). */
export function alphaFeatures(data: Pick<SettingsData, "alpha">): Array<AlphaFeature & { enabled: boolean }> {
  return ALPHA_FEATURES.map((f) => ({ id: f.id, title: f.title, description: f.description, enabled: alphaOn(data, f.id) }));
}

/** Alpha features `next` turns on that `prev` had off, described (a loosening: Ask-only when the assistant asks). */
export function alphaTurnedOn(prev: Pick<SettingsData, "alpha">, next: Pick<SettingsData, "alpha">): string[] {
  return ALPHA_FEATURES.filter((f) => alphaOn(next, f.id) && !alphaOn(prev, f.id)).map((f) => `${f.title} (alpha) turned on`);
}

/** What's said where voice calls' settings are changed while the feature is off. */
export const VOICE_CALLS_OFF = "Voice calls is an alpha feature: turn it on in Settings → Alpha features.";

/** What's said where Friends is asked for while it's off (the apps say the same, with a button to Settings). */
export const FRIENDS_OFF = "Friends is an alpha feature: turn it on in Settings → Alpha features.";

/** What's said where Ideas is asked for while it's off (ideas.md). */
export const IDEAS_OFF = "Ideas is an alpha feature: turn it on in Settings → Alpha features.";
