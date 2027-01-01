// The models a provider offers, for the model picker in Settings (decision of 2026-11-13): OpenRouter's public
// list, and OpenCode's free models from models.dev (what OpenCode itself offers without a key: the free ones
// that aren't deprecated), Anthropic's, OpenAI's and Google's from models.dev (what OpenCode offers for an API
// key), and a ChatGPT plan's from OpenCode once signed in: every provider has a list (owner, 2026-12-02). Only models
// that take tools are listed: the assistant works through tools.
// Where a model runs (decision of 2026-11-13: a flag per country it may run in): OpenCode's free models carry
// it in the list; an OpenRouter model's comes from `hosting`, asked only for the models on screen, since
// OpenRouter names a model's hosts one model at a time.
import { logger } from "../core/log.ts";
import type { ModelEndpoint } from "./model-access.ts";
import type { ProviderId } from "../protocol/models.ts";

const log = logger("models");

export interface CatalogModel {
  id: string;
  name: string;
  free: boolean;
  /** What the model's provider does with what it's sent, when known (OpenCode's free models). */
  privacy?: { keepsData: boolean; note?: string };
  /** Where it runs, when the list says (OpenCode's free models): ISO 3166 country codes, or "EU". */
  hostedIn?: string[];
  /** Whether it reads pictures, when the list says (corrected by OPENCODE_FREE_IMAGES where it's wrong). */
  images?: boolean;
}

/**
 * OpenCode's free models whose models.dev entry is wrong about pictures: DeepSeek V4.1 Flash Free (the default free
 * model) is listed as reading them, and its service refuses every call with one (checked 2026-12-22).
 */
export const OPENCODE_FREE_IMAGES: Record<string, { images: boolean; name: string }> = {
  "deepseek-v4.1-flash-free": { images: false, name: "DeepSeek V4.1 Flash Free" },
};

/** Whether a models.dev entry reads pictures: its input types, when listed. */
function modelsDevImages(m: Record<string, unknown>): boolean | undefined {
  const input = (m.modalities as { input?: unknown } | undefined)?.input;
  return Array.isArray(input) ? input.includes("image") : undefined;
}

/** Where a model may run: each host that serves it, and the countries of them all (unknown ones left out). */
export interface ModelHosting {
  countries: string[];
  hosts: { name: string; countries: string[] }[];
}

/**
 * What each of OpenCode's free models' providers do with your data, from opencode.ai/docs/zen ("Free models",
 * "Privacy"), checked 2026-11-13 (GLM-5.3 Flash Free retired 2026-11-18) (decision of 2026-11-13: list them all, labelled). A model not here is shown
 * as keeping data until the docs say otherwise.
 */
const OPENCODE_FREE_PRIVACY: Record<string, { keepsData: boolean; note?: string }> = {
  "deepseek-v4.1-flash-free": { keepsData: false },
  "minimax-m3.1-flash-free": { keepsData: false },
  "longcat-2.5-free": { keepsData: false, note: "Hosted in China; 100 requests a day" },
  "beam-free": { keepsData: true, note: "Kept 30 days for safety; not used for training" },
  "muse-ember-1.1-free": { keepsData: true, note: "Kept 30 days; not used for training" },
  "flint-40b-free": { keepsData: true, note: "Kept 30 days and used to improve the model" },
  "big-pickle": { keepsData: true, note: "May be used to improve the model" },
  "mimo-v2.6-flash-free": { keepsData: true, note: "May be used to improve the model" },
  "iceman-free": { keepsData: true, note: "Kept and used to improve the model" },
  "nemotron-3.5-lightning-free": { keepsData: true, note: "Logged by NVIDIA; not for personal data" },
  "nemotron-3.5-super-vl-free": { keepsData: true, note: "Logged by NVIDIA; not for personal data" },
  "inkling-2-small-free": { keepsData: true, note: "Kept and may be used for training" },
};
const UNKNOWN_PRIVACY = { keepsData: true, note: "OpenCode hasn't said what it keeps" };
/** Free ones whose provider keeps what it gets, but says it doesn't train on it. */
const KEPT_NOT_TRAINED = new Set(["beam-free", "muse-ember-1.1-free"]);

/**
 * Whether a model's provider may train on what it's sent: a free one, unless it says it doesn't. `listed`: the model in
 * OpenRouter's list, where not every free one says so in its id; one that isn't known counts as free.
 */
export function mayTrain(provider: string | undefined, model: string | undefined, listed?: Pick<CatalogModel, "free">): boolean {
  if (provider === "openrouter") return !!model?.endsWith(":free") || (listed?.free ?? true);
  if (provider !== "opencode-free") return false;
  return !model || ((OPENCODE_FREE_PRIVACY[model] ?? UNKNOWN_PRIVACY).keepsData && !KEPT_NOT_TRAINED.has(model));
}

/** opencode.ai/docs/zen, "Privacy", checked 2026-11-13: "All our models are hosted in the US and EU", except these. */
const OPENCODE_FREE_HOSTED_IN: Record<string, string[]> = { "longcat-2.5-free": ["CN"] };
const OPENCODE_HOSTED_IN = ["US", "EU"];

/** OpenRouter's hosts: where each one's datacenters are, or else its home country (all its API says). */
const OPENROUTER_PROVIDERS = "https://openrouter.ai/api/v1/providers";
const openRouterEndpoints = (model: string) =>
  `https://openrouter.ai/api/v1/models/${model.split("/").map(encodeURIComponent).join("/")}/endpoints`;

const TTL_MS = 6 * 60 * 60_000;
const SOURCES: Partial<Record<ProviderId, { url: string; parse: (body: unknown) => CatalogModel[] }>> = {
  openrouter: { url: "https://openrouter.ai/api/v1/models", parse: (b) => parseOpenRouter(b) },
  "opencode-free": { url: "https://models.dev/api.json", parse: (b) => parseOpenCodeFree(b) },
  // An API key's own provider: models.dev's list, the one OpenCode itself offers for it (no key needed to read it).
  openai: { url: "https://models.dev/api.json", parse: (b) => parseModelsDevProvider(b, "openai") },
  google: { url: "https://models.dev/api.json", parse: (b) => parseModelsDevProvider(b, "google") },
};

/**
 * Anthropic's models, for the Claude subscription and the Anthropic API (beta feedback 2026-11-25: Opus on a
 * Claude subscription could only be had by editing settings.json). The list keeps itself current: Anthropic's own
 * with an API key, models.dev's otherwise (a subscription's sign-in can't list models), the newest model of each
 * family that takes tools. This built-in one is what's left when neither answers.
 */
export const ANTHROPIC_MODELS: CatalogModel[] = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", free: false },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", free: false },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", free: false },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", free: false },
];
const ANTHROPIC_PROVIDERS = new Set<ProviderId>(["claude-subscription", "anthropic"]);
const MODELS_DEV = "https://models.dev/api.json";
/** The families in the order the menu shows them; one that's new comes after, as models.dev names it. */
const FAMILY_ORDER = ["opus", "sonnet", "haiku", "fable"];

/**
 * The newest model of each family (Opus, Sonnet, Haiku, Fable…), by release: what a person picks from. An undated
 * ID ("claude-opus-5-5") wins over its dated twin; " (latest)" leaves the name.
 */
export function newestPerFamily(models: Array<{ id: string; name: string; released: string }>): CatalogModel[] {
  const newest = new Map<string, { id: string; name: string; released: string }>();
  for (const m of models) {
    const family = /^claude-([a-z]+)-\d/.exec(m.id)?.[1];
    if (!family) continue;
    const had = newest.get(family);
    const dated = (id: string) => /-\d{8}$/.test(id);
    if (!had || m.released > had.released || (m.released === had.released && dated(had.id) && !dated(m.id))) newest.set(family, m);
  }
  const rank = (f: string) => (FAMILY_ORDER.includes(f) ? FAMILY_ORDER.indexOf(f) : FAMILY_ORDER.length);
  return [...newest]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([, m]) => ({ id: m.id, name: m.name.replace(/\s*\(latest\)\s*$/i, ""), free: false }));
}

/** models.dev's Anthropic models that take tools and aren't deprecated, newest of each family. */
export function parseModelsDevAnthropic(body: unknown): CatalogModel[] {
  const models = (body as { anthropic?: { models?: Record<string, Record<string, unknown>> } })?.anthropic?.models;
  if (!models || typeof models !== "object") return [];
  return newestPerFamily(
    Object.entries(models)
      .filter(([, m]) => m.tool_call === true && m.status !== "deprecated")
      .map(([id, m]) => ({ id, name: typeof m.name === "string" && m.name ? m.name : id, released: String(m.release_date ?? "") })),
  );
}

/** Anthropic's GET /v1/models: every model the key can use, newest of each family. */
export function parseAnthropicModels(body: unknown): CatalogModel[] {
  const data = (body as { data?: Array<Record<string, unknown>> })?.data;
  if (!Array.isArray(data)) return [];
  return newestPerFamily(
    data
      .filter((m) => typeof m.id === "string")
      .map((m) => ({
        id: m.id as string,
        name: typeof m.display_name === "string" ? m.display_name : (m.id as string),
        released: String(m.created_at ?? ""),
      })),
  );
}

/**
 * A ChatGPT plan's models: what OpenCode offers once signed in (OpenCodeEngine.signedInModels), the same list the
 * sign-in picks its model from. Its plan decides which OpenAI models it takes, so there's no list to keep here.
 */
export type ChatGPTModels = () => Promise<Array<{ id: string; name: string }>>;

/** How the catalog reaches Anthropic with the user's key: only while the Anthropic API is the provider in use. */
export interface AnthropicAccess {
  keyed(): boolean;
  endpoint(): ModelEndpoint;
}

export class ModelCatalog {
  private cached = new Map<ProviderId, { at: number; models: CatalogModel[] }>();
  private anthropicCache = new Map<string, { at: number; models: CatalogModel[] }>();
  private hosts?: { at: number; countries: Map<string, string[]> };
  private hostings = new Map<string, { at: number; hosting: ModelHosting }>();
  private chatgptAsking?: Promise<CatalogModel[]>;

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly anthropic?: AnthropicAccess,
    private readonly chatgpt?: ChatGPTModels,
  ) {}

  /** The provider's models, or none when it doesn't list them or the list can't be fetched right now. */
  async list(provider: ProviderId): Promise<CatalogModel[]> {
    if (ANTHROPIC_PROVIDERS.has(provider)) return this.anthropicModels(provider);
    if (provider === "chatgpt-subscription") return this.chatgptModels();
    const source = SOURCES[provider];
    if (!source) return [];
    const hit = this.cached.get(provider);
    if (hit && this.now() - hit.at < TTL_MS) return hit.models;
    try {
      const models = source.parse(await this.getJson(source.url));
      this.cached.set(provider, { at: this.now(), models });
      return models;
    } catch (err) {
      log.warn("couldn't fetch the model list", { provider, error: String(err) });
      return hit?.models ?? [];
    }
  }

  /**
   * A provider's model as the list already fetched has it (no request); for OpenCode's free models not fetched yet,
   * what's corrected on our side. Undefined when neither says.
   */
  cachedEntry(provider: ProviderId, model: string): CatalogModel | undefined {
    const listed = this.fetchedEntry(provider, model);
    if (listed) return listed;
    if (provider === "opencode-free" && model in OPENCODE_FREE_IMAGES) return { id: model, free: true, ...OPENCODE_FREE_IMAGES[model]! };
    return undefined;
  }

  /** A provider's model in the list already fetched (no request), undefined when it isn't there. */
  fetchedEntry(provider: ProviderId, model: string): CatalogModel | undefined {
    return this.cached.get(provider)?.models.find((m) => m.id === model);
  }

  /** A model's name from the lists already fetched (no request); undefined when none lists it. */
  cachedName(model: string): string | undefined {
    for (const { models } of this.cached.values()) {
      const m = models.find((x) => x.id === model);
      if (m) return m.name;
    }
    return undefined;
  }

  /**
   * A ChatGPT plan's models, from OpenCode (kept for TTL_MS once it has some; asked once for menus shown together).
   * None while it can't tell (not signed in, or OpenCode didn't start): the menu then keeps the model in use.
   */
  private chatgptModels(): Promise<CatalogModel[]> {
    const hit = this.cached.get("chatgpt-subscription");
    if (hit && this.now() - hit.at < TTL_MS) return Promise.resolve(hit.models);
    if (!this.chatgpt) return Promise.resolve([]);
    this.chatgptAsking ??= this.chatgpt()
      .then((list) => {
        const models = list.map((m) => ({ id: m.id, name: m.name, free: false }));
        if (models.length) this.cached.set("chatgpt-subscription", { at: this.now(), models });
        return models.length ? models : (hit?.models ?? []);
      })
      .catch((err: unknown) => {
        log.warn("couldn't list the ChatGPT plan's models", { error: String(err) });
        return hit?.models ?? [];
      })
      .finally(() => (this.chatgptAsking = undefined));
    return this.chatgptAsking;
  }

  /**
   * Anthropic's current models: from Anthropic with the key when the Anthropic API is in use, else from
   * models.dev, else the built-in list. Kept for TTL_MS.
   */
  private async anthropicModels(provider: ProviderId): Promise<CatalogModel[]> {
    const keyed = provider === "anthropic" && !!this.anthropic?.keyed();
    const key = keyed ? "anthropic:keyed" : "anthropic:models.dev";
    const hit = this.anthropicCache.get(key);
    if (hit && this.now() - hit.at < TTL_MS) return hit.models;
    try {
      let models: CatalogModel[];
      if (keyed) {
        const { baseUrl, token } = this.anthropic!.endpoint();
        const res = await this.fetchFn(`${baseUrl}/v1/models?limit=1000`, {
          headers: { "anthropic-version": "2023-06-01", "x-api-key": token },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        models = parseAnthropicModels(await res.json());
      } else {
        models = parseModelsDevAnthropic(await this.getJson(MODELS_DEV));
      }
      if (!models.length) throw new Error("no models in the list");
      this.anthropicCache.set(key, { at: this.now(), models });
      return models;
    } catch (err) {
      log.warn("couldn't fetch Anthropic's models; using the built-in list", { provider, error: String(err) });
      return hit?.models ?? ANTHROPIC_MODELS;
    }
  }

  /**
   * Where an OpenRouter model may run: OpenRouter sends each request to one of the model's hosts, so it's every
   * country they're in. Undefined when it can't be told (another provider, or the lists can't be fetched).
   */
  async hosting(provider: ProviderId, model: string): Promise<ModelHosting | undefined> {
    if (provider !== "openrouter" || !/^[\w.:-]+\/[\w.:-]+$/.test(model)) return undefined;
    const hit = this.hostings.get(model);
    if (hit && this.now() - hit.at < TTL_MS) return hit.hosting;
    try {
      const countries = await this.hostCountries();
      const body = await this.getJson(openRouterEndpoints(model));
      const hosting = parseOpenRouterHosting(body, countries);
      if (this.hostings.size > 500) this.hostings.clear();
      this.hostings.set(model, { at: this.now(), hosting });
      return hosting;
    } catch (err) {
      log.warn("couldn't fetch where a model runs", { model, error: String(err) });
      return hit?.hosting;
    }
  }

  private async hostCountries(): Promise<Map<string, string[]>> {
    if (this.hosts && this.now() - this.hosts.at < TTL_MS) return this.hosts.countries;
    try {
      const countries = parseOpenRouterProviders(await this.getJson(OPENROUTER_PROVIDERS));
      this.hosts = { at: this.now(), countries };
      return countries;
    } catch (err) {
      if (this.hosts) return this.hosts.countries;
      throw err;
    }
  }

  /** One fetch of models.dev's list (several megabytes) serves every provider listed from it, for TTL_MS. */
  private modelsDev?: { at: number; body: Promise<unknown> };

  private async getJson(url: string): Promise<unknown> {
    if (url === MODELS_DEV) {
      if (!this.modelsDev || this.now() - this.modelsDev.at >= TTL_MS) {
        const body = this.fetchJson(url);
        const entry = { at: this.now(), body };
        this.modelsDev = entry;
        // A failed fetch isn't kept: the next list asks again.
        body.catch(() => {
          if (this.modelsDev === entry) this.modelsDev = undefined;
        });
      }
      return this.modelsDev.body;
    }
    return this.fetchJson(url);
  }

  private async fetchJson(url: string): Promise<unknown> {
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
}

const COUNTRY = /^[A-Z]{2}$/;

/** OpenRouter's /providers answer: each host's name to its datacenters' countries, or its home country. */
export function parseOpenRouterProviders(body: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return out;
  for (const p of data as Array<Record<string, unknown>>) {
    if (typeof p.name !== "string") continue;
    const dc = Array.isArray(p.datacenters) ? p.datacenters.filter((c): c is string => typeof c === "string" && COUNTRY.test(c)) : [];
    const home = typeof p.headquarters === "string" && COUNTRY.test(p.headquarters) ? [p.headquarters] : [];
    const countries = dc.length ? [...new Set(dc)] : home;
    if (countries.length) out.set(p.name, countries);
  }
  return out;
}

/** A model's /endpoints answer: its hosts, each with its countries (none when OpenRouter doesn't say). */
export function parseOpenRouterHosting(body: unknown, countries: Map<string, string[]>): ModelHosting {
  const endpoints = (body as { data?: { endpoints?: unknown } })?.data?.endpoints;
  const hosts: ModelHosting["hosts"] = [];
  for (const e of Array.isArray(endpoints) ? (endpoints as Array<Record<string, unknown>>) : []) {
    const name = e.provider_name;
    if (typeof name !== "string" || hosts.some((h) => h.name === name)) continue;
    hosts.push({ name, countries: countries.get(name) ?? [] });
  }
  return { countries: [...new Set(hosts.flatMap((h) => h.countries))].sort(), hosts };
}

/** OpenRouter's /models answer: the models that take tools, by name. */
export function parseOpenRouter(body: unknown): CatalogModel[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: CatalogModel[] = [];
  for (const m of data as Array<Record<string, unknown>>) {
    if (typeof m.id !== "string" || !m.id) continue;
    const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    if (!params.includes("tools")) continue;
    const pricing = (m.pricing ?? {}) as { prompt?: unknown; completion?: unknown };
    const input = (m.architecture as { input_modalities?: unknown } | undefined)?.input_modalities;
    out.push({
      id: m.id,
      name: typeof m.name === "string" && m.name ? m.name : m.id,
      free: Number(pricing.prompt) === 0 && Number(pricing.completion) === 0,
      ...(Array.isArray(input) ? { images: input.includes("image") } : {}),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** models.dev's models of one provider (OpenAI, Google) that take tools and aren't deprecated, newest first. */
export function parseModelsDevProvider(body: unknown, provider: string): CatalogModel[] {
  const models = (body as Record<string, { models?: Record<string, Record<string, unknown>> } | undefined>)?.[provider]?.models;
  if (!models || typeof models !== "object") return [];
  return Object.entries(models)
    .filter(([, m]) => m.tool_call === true && m.status !== "deprecated")
    .map(([id, m]) => ({
      id,
      name: typeof m.name === "string" && m.name ? m.name : id,
      released: String(m.release_date ?? ""),
      images: modelsDevImages(m),
    }))
    .sort((a, b) => b.released.localeCompare(a.released) || a.name.localeCompare(b.name))
    .map(({ id, name, images }) => ({ id, name, free: false, ...(images === undefined ? {} : { images }) }));
}

/** models.dev's OpenCode models that OpenCode offers without a key: free, not deprecated, taking tools. */
export function parseOpenCodeFree(body: unknown): CatalogModel[] {
  const models = (body as { opencode?: { models?: Record<string, Record<string, unknown>> } })?.opencode?.models;
  if (!models || typeof models !== "object") return [];
  const out: CatalogModel[] = [];
  for (const [id, m] of Object.entries(models)) {
    const cost = (m.cost ?? {}) as { input?: unknown; output?: unknown };
    if (cost.input !== 0 || cost.output !== 0 || m.status === "deprecated" || m.tool_call !== true) continue;
    const privacy = OPENCODE_FREE_PRIVACY[id] ?? UNKNOWN_PRIVACY;
    const hostedIn = OPENCODE_FREE_HOSTED_IN[id] ?? OPENCODE_HOSTED_IN;
    const images = OPENCODE_FREE_IMAGES[id]?.images ?? modelsDevImages(m);
    out.push({
      id,
      name: typeof m.name === "string" && m.name ? m.name : id,
      free: true,
      privacy,
      hostedIn,
      ...(images === undefined ? {} : { images }),
    });
  }
  // The ones that keep nothing first.
  return out.sort((a, b) => Number(a.privacy!.keepsData) - Number(b.privacy!.keepsData) || a.name.localeCompare(b.name));
}
