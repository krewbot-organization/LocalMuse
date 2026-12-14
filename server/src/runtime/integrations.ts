// "More options" in the model picker: every provider the bundled OpenCode can connect (its integrations), as the
// opencode-integration provider. OpenCode keeps the key or sign-in and talks to the provider itself; KrewBot lists
// them, checks a key before OpenCode keeps it, and picks a model to start with. Also finds model servers already
// running on this machine, for "Your model server" in one tap.
import { PROVIDERS, type ProviderId } from "./providers.ts";
import type { IntegrationModel, OpenCodeIntegration } from "./opencode/opencode-engine.ts";

export type IntegrationKind = "plan" | "key";

export interface IntegrationEntry {
  id: string;
  name: string;
  kind: IntegrationKind;
  subscription: boolean;
  methods: Array<{ kind: IntegrationKind; id?: string; label: string }>;
  keyUrl?: string;
  /** Its documentation (models.dev's `doc`). */
  docUrl?: string;
  /** KrewBot's own provider for it (a key goes through KrewBot's proxy; OpenAI's plan is chatgpt-subscription). */
  builtIn?: ProviderId;
  connected: boolean;
}

export type SetKeyResult = { ok: boolean; error?: string; models: Array<{ id: string; name: string }>; model?: string; fastModel?: string };

export interface IntegrationsDeps {
  integrations(): Promise<{ list: OpenCodeIntegration[]; connected: string[] }>;
  connectKey(
    integration: string,
    key: string,
    probe: (models: IntegrationModel[]) => string,
  ): Promise<{ ok: true; models: IntegrationModel[] } | { ok: false; error: string }>;
  signedInModels(integration: string): Promise<Array<{ id: string; name: string }>>;
  /** Providers' documentation pages, by id (models.dev's, through the model catalog's cached copy). */
  docs?(): Promise<Record<string, string>>;
}

/** Where to get a key, for the best known providers: listed first, in this order. */
export const KEY_URLS: Record<string, string> = {
  anthropic: "https://console.anthropic.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  xai: "https://console.x.ai",
  groq: "https://console.groq.com/keys",
  mistral: "https://console.mistral.ai/api-keys",
  togetherai: "https://api.together.ai/settings/api-keys",
  "fireworks-ai": "https://app.fireworks.ai/settings/users/api-keys",
  perplexity: "https://www.perplexity.ai/account/api/keys",
  cerebras: "https://cloud.cerebras.ai/platform",
  moonshotai: "https://platform.moonshot.ai/console/api-keys",
  "kimi-code-plan-global": "https://www.kimi.com/code",
  "minimax-coding-plan": "https://platform.minimax.io/user-center/basic-information/interface-key",
  "zai-coding-plan": "https://z.ai/manage-apikey/apikey-list",
  "alibaba-coding-plan": "https://modelstudio.console.alibabacloud.com/?tab=coding-plan",
};

/** OpenCode's own service: its free models are a built-in provider already, and its account isn't a model provider. */
const LEFT_OUT = new Set(["opencode"]);
/** A coding or token plan's key (zai-coding-plan, kimi-code-plan-global, xiaomi-token-plan-sgp…). */
const PLAN_ID = /(^|-)plan(-|$)/;
/** A model named as a smaller, quicker one: the fast model, never the default. */
const SMALL = /\b(flash|mini|lite|nano|small|haiku|air|turbo|fast|free)\b/i;

/** The model to start with (the newest that isn't a small one) and the fast model (the newest small one, else that). */
export function pickModels(models: IntegrationModel[]): { model?: string; fastModel?: string } {
  const newest = [...models].sort((a, b) => b.released - a.released);
  const small = (m: IntegrationModel) => SMALL.test(`${m.id} ${m.name}`);
  const model = newest.find((m) => !small(m)) ?? newest[0];
  const fast = newest.find(small) ?? model;
  return { ...(model ? { model: model.id } : {}), ...(fast ? { fastModel: fast.id } : {}) };
}

/** The built-in provider an integration is (a key for it goes through KrewBot's proxy instead), if any. */
export function builtInFor(integration: string): ProviderId | undefined {
  return (Object.keys(PROVIDERS) as ProviderId[]).find((p) => PROVIDERS[p].opencodeProvider === integration && !PROVIDERS[p].keyless);
}

/** Refusing a built-in provider as another one. */
export const builtInError = (name: string, builtIn: ProviderId) => `${name} is built in: choose ${PROVIDERS[builtIn].label} instead.`;

/** OpenCode's integrations as the picker lists them: those with a sign-in or a plain key, the best known first. */
export function catalog(list: OpenCodeIntegration[], connected: string[], docs: Record<string, string> = {}): IntegrationEntry[] {
  const top = Object.keys(KEY_URLS);
  const rank = (id: string) => (top.includes(id) ? top.indexOf(id) : top.length);
  return list
    .flatMap((i): IntegrationEntry[] => {
      if (LEFT_OUT.has(i.id)) return [];
      const methods = i.methods.flatMap((m): IntegrationEntry["methods"] => {
        if (m.type === "oauth") return [{ kind: "plan", id: m.id, label: m.label }];
        // A key that needs more answers (an account id…) has no field for them here.
        if (m.type === "key" && !m.form?.length) return [{ kind: "key", label: m.label ?? "API key" }];
        return [];
      });
      if (!methods.length) return [];
      const plan = methods.some((m) => m.kind === "plan");
      return [
        {
          id: i.id,
          name: i.name,
          kind: plan ? "plan" : "key",
          subscription: plan || PLAN_ID.test(i.id),
          methods,
          ...(KEY_URLS[i.id] ? { keyUrl: KEY_URLS[i.id] } : {}),
          ...(docs[i.id] ? { docUrl: docs[i.id] } : {}),
          ...(builtInFor(i.id) ? { builtIn: builtInFor(i.id) } : {}),
          connected: connected.includes(i.id),
        },
      ];
    })
    .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
}

export class Integrations {
  private known: OpenCodeIntegration[] | undefined;

  constructor(private readonly d: IntegrationsDeps) {}

  async list(): Promise<IntegrationEntry[]> {
    const [{ list, connected }, docs] = await Promise.all([this.d.integrations(), this.d.docs?.() ?? {}]);
    this.known = list;
    return catalog(list, connected, docs);
  }

  /** Whether OpenCode holds a key or sign-in for `id`. */
  async connected(id: string): Promise<boolean> {
    return (await this.d.integrations()).connected.includes(id);
  }

  /** The models OpenCode offers a connected integration, for the model picker. */
  models(id: string): Promise<Array<{ id: string; name: string }>> {
    return this.d.signedInModels(id);
  }

  /** A key checked with a tiny request (on the fast model), kept by OpenCode only when it works. */
  async setKey(id: string, key: string): Promise<SetKeyResult> {
    const known = this.known ?? (await this.d.integrations()).list;
    this.known = known;
    const entry = catalog(known, []).find((i) => i.id === id);
    if (!entry) return { ok: false, error: `OpenCode has no provider "${id}".`, models: [] };
    if (entry.builtIn) return { ok: false, error: builtInError(entry.name, entry.builtIn), models: [] };
    if (!entry.methods.some((m) => m.kind === "key"))
      return { ok: false, error: `${entry.name} connects by signing in, not with a key.`, models: [] };
    const r = await this.d.connectKey(id, key.trim(), (models) => pickModels(models).fastModel!);
    if (!r.ok) return { ok: false, error: r.error, models: [] };
    return { ok: true, models: r.models.map(({ id, name }) => ({ id, name })), ...pickModels(r.models) };
  }
}

export interface LocalServer {
  kind: "ollama" | "lmstudio";
  name: string;
  url: string;
  models: string[];
}

/** Where Ollama and LM Studio listen by default. */
export const LOCAL_SERVERS: Array<Omit<LocalServer, "models">> = [
  { kind: "ollama", name: "Ollama", url: "http://127.0.0.1:11434" },
  { kind: "lmstudio", name: "LM Studio", url: "http://127.0.0.1:1234" },
];

/** The model servers that answer (their OpenAI-compatible model list, within 1.5 s), with their models. */
export async function detectLocalServers(servers = LOCAL_SERVERS, fetchFn: typeof fetch = fetch): Promise<LocalServer[]> {
  const found = await Promise.all(
    servers.map(async (s): Promise<LocalServer | undefined> => {
      try {
        const res = await fetchFn(`${s.url}/v1/models`, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return undefined;
        const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
        return { ...s, models: (body.data ?? []).flatMap((m) => (typeof m.id === "string" ? [m.id] : [])) };
      } catch {
        return undefined;
      }
    }),
  );
  return found.filter((s): s is LocalServer => !!s);
}
