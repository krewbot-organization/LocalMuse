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
  ) {}

  endpoint(): ModelEndpoint {
    return { baseUrl: `${this.internalBase()}${MODEL_PROXY_PREFIX}`, token: this.dummyToken };
  }

  async handle(req: Request, url: URL): Promise<Response> {
    const presented = CREDENTIAL_HEADERS.map((h) => (req.headers.get(h) ?? "").replace(/^Bearer\s+/i, "")).filter(Boolean);
    if (!presented.includes(this.dummyToken)) return new Response("forbidden", { status: 403 });

    const provider = this.settings.model.provider;
    const token = await this.settings.modelToken();
    if (!provider || !token) return jsonError(401, "authentication_error", "KrewBot has no model token. Add one in Settings → Model.");
    const spec = PROVIDERS[provider];

    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("content-length");
    for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    headers.set(...spec.authHeader(token));
    const upstream = this.upstreamOverride ?? spec.upstream;

    const path = url.pathname.slice(MODEL_PROXY_PREFIX.length) || "/";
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
