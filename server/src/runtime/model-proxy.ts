import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import type { Settings } from "../settings/settings.ts";
import type { ModelAccess, ModelEndpoint } from "./model-access.ts";
import { CREDENTIAL_HEADERS, PROVIDERS } from "./providers.ts";

const log = logger("model-proxy");
export const MODEL_PROXY_PREFIX = "/model";

/**
 * The model-call key proxy (design §6). Engines run with a dummy credential and point their base URL
 * here; the proxy checks the dummy, swaps in the real token from the secret store and forwards to the
 * provider. It also notices a rejected token so the apps can show "Model token needs replacing".
 */
export class ModelProxy implements ModelAccess {
  /** The only credential engines ever hold. Random per server start. */
  readonly dummyToken = `sk-ant-oat01-krewbot-${randomToken(24)}`;

  constructor(
    private readonly settings: Settings,
    /** This server's internal address (known once its listener is up). */
    private readonly internalBase: () => string,
    /** Overrides every provider's API origin (tests point this at a scripted fake). */
    private readonly upstreamOverride?: string,
    /** Run on this Mac's model calls (runtime/local), when this server can run one. */
    private readonly local?: (req: Request, path: string) => Promise<Response>,
  ) {}

  endpoint(): ModelEndpoint {
    return { baseUrl: `${this.internalBase()}${MODEL_PROXY_PREFIX}`, token: this.dummyToken };
  }

  async handle(req: Request, url: URL): Promise<Response> {
    const presented = CREDENTIAL_HEADERS.map((h) => (req.headers.get(h) ?? "").replace(/^Bearer\s+/i, "")).filter(Boolean);
    if (!presented.includes(this.dummyToken)) return new Response("forbidden", { status: 403 });

    const provider = this.settings.model.provider;
    const path = url.pathname.slice(MODEL_PROXY_PREFIX.length) || "/";
    // Run on this Mac: the local model's queue in front of its llama-server (runtime/local/gate.ts).
    if (provider === "mac-local") {
      if (!this.local) return jsonError(503, "api_error", "This server can't run a model itself.");
      const res = await this.local(req, path);
      if (req.method === "POST" && res.ok) this.settings.setModelStatus("ok");
      return res;
    }
    // Your model server: its address from settings.json, its key (if any) from the secret store.
    const server = provider ? PROVIDERS[provider].local === "server" : false;
    const token = server ? await this.settings.modelServerKey() : await this.settings.modelToken();
    if (!provider || (!token && !server))
      return jsonError(401, "authentication_error", "KrewBot has no model token. Add one in Settings → Model.");
    const spec = PROVIDERS[provider];

    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("content-length");
    for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    if (token) headers.set(...spec.authHeader(token));
    const upstream = server
      ? (this.settings.file.value.localModel?.url ?? "").replace(/\/+$/, "")
      : (this.upstreamOverride ?? spec.upstream);
    if (server && !upstream) return jsonError(503, "api_error", "Your model server isn't set: add its address in Settings → Model.");

    let res: Response;
    try {
      res = await fetch(`${upstream}${path}${url.search}`, {
        method: req.method,
        headers,
        body: req.body ? await req.arrayBuffer() : undefined,
        redirect: "manual",
      });
    } catch (err) {
      log.warn("upstream unreachable", { error: String(err) });
      if (server) return jsonError(502, "api_error", `Your model server at ${new URL(upstream).host} isn't answering.`);
      return jsonError(502, "api_error", "The model provider couldn't be reached");
    }

    // Model calls are POSTs on every provider; their auth result is the token's status.
    if (req.method === "POST" && !path.includes("count_tokens")) {
      if (res.status === 401 || res.status === 403) this.settings.setModelStatus("needs_replacing");
      else if (res.ok) this.settings.setModelStatus("ok");
    }
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    return new Response(res.body, { status: res.status, headers: out });
  }
}

function jsonError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status });
}
