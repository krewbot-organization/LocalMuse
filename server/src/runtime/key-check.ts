// A pasted API key is tried before it's saved (owner, 2026-12-14): a mistyped key used to be saved and only failed
// at the first chat. Each provider's model list (OpenRouter's key page: its list is public) needs a working key.
// Only a clear refusal counts: when the provider can't be reached or answers otherwise, the key is saved as before.
import { logger } from "../core/log.ts";
import { PROVIDERS } from "./providers.ts";
import type { ProviderId } from "../protocol/models.ts";

const log = logger("key-check");

/** Whether the provider refused the key (401 or 403; Google says 400 for a key it doesn't know). */
export async function keyRefused(provider: ProviderId, key: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const spec = PROVIDERS[provider];
  if (spec.signIn || spec.keyless || spec.local) return false;
  const url = provider === "openrouter" ? `${spec.upstream}/v1/key` : `${spec.upstream}${spec.basePath}/models`;
  const [name, value] = spec.authHeader(key);
  const headers: Record<string, string> = { [name]: value, ...(provider === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}) };
  try {
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(8000) });
    void res.body?.cancel();
    return res.status === 401 || res.status === 403 || (provider === "google" && res.status === 400);
  } catch (err) {
    log.warn("couldn't try the key", { provider, error: String(err) });
    return false;
  }
}
