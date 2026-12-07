// `krewbot secret set model-token` without editing settings.json first (decisions of 2026-11-12, UX 16): the
// provider comes from --provider, else settings.json, else the token's own form where that's unambiguous.
import { PROVIDER_IDS, PROVIDERS, type ProviderId } from "../runtime/providers.ts";
import type { SettingsData } from "../settings/settings-file.ts";

/** Prefixes that name one provider for sure; anything else needs --provider. */
const PREFIXES: Array<[string, ProviderId]> = [
  ["sk-ant-oat", "claude-subscription"],
  ["sk-ant-api", "anthropic"],
  ["sk-or-", "openrouter"],
  ["sk-proj-", "openai"],
  ["AIza", "google"],
];

export function guessProvider(token: string): ProviderId | undefined {
  return PREFIXES.find(([p]) => token.startsWith(p))?.[1];
}

/** Which provider and models `settings.setModel` gets, or what's missing, in words. */
export function modelTokenTarget(o: {
  saved: SettingsData["model"];
  provider?: string;
  model?: string;
  token: string;
}): { provider: ProviderId; model?: string; fastModel?: string; voiceModel?: string } | { error: string } {
  const keyed = PROVIDER_IDS.filter((p) => !PROVIDERS[p].keyless && !PROVIDERS[p].local);
  if (o.provider !== undefined && !keyed.includes(o.provider as ProviderId)) return { error: `--provider is one of: ${keyed.join(", ")}` };
  const provider =
    (o.provider as ProviderId | undefined) ??
    (o.saved?.provider && !PROVIDERS[o.saved.provider].keyless ? o.saved.provider : undefined) ??
    guessProvider(o.token);
  if (!provider) return { error: `Which provider is this token for? Add --provider ${keyed.join("|")}` };
  // The saved models only go with the saved provider.
  const same = provider === o.saved?.provider;
  const model = o.model ?? (same ? o.saved?.model || undefined : undefined);
  const fastModel = same ? o.saved?.fastModel || undefined : undefined;
  const voiceModel = same ? o.saved?.voiceModel || undefined : undefined;
  if (!model && PROVIDERS[provider].engine === "opencode" && !PROVIDERS[provider].defaultModel)
    return { error: `${PROVIDERS[provider].label} needs a model too: add --model <model>` };
  return { provider, ...(model ? { model } : {}), ...(fastModel ? { fastModel } : {}), ...(voiceModel ? { voiceModel } : {}) };
}
