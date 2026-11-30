// How the agent reaches a model (design §6, structure review S11). Engines and web search send every model
// call to one endpoint with one credential, and never hold the account's own secret. The default is the
// local key proxy (the person's own subscription or API key); a managed install would hand out a key of
// its own gateway (with its allowlist and daily cap) the same way.
export interface ModelEndpoint {
  /** The provider-style API base the engines call (Anthropic-, OpenAI- or Gemini-shaped by provider). */
  baseUrl: string;
  /** The only credential the engines hold. */
  token: string;
}

export interface ModelAccess {
  /** Where model calls go now, and with what; read for each turn or call. */
  endpoint(): ModelEndpoint;
  /** Model calls this server forwards itself (requests under MODEL_PROXY_PREFIX on its internal listener). */
  handle?(req: Request, url: URL): Promise<Response>;
}
