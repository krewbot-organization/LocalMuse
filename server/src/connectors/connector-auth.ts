import { serial } from "../core/serial.ts";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomToken } from "../core/ids.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { logger } from "../core/log.ts";

const log = logger("connector-auth");

/** Where sign-in pages send the user back to: the app catches it and hands it to the server. */
export const CONNECTOR_REDIRECT = "krewbot://oauth/callback";

/** Everything a connector's sign-in keeps, as one secret (design §15: tokens live in the vault). */
interface AuthState {
  /** From dynamic client registration, or typed in Settings for servers without it. */
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  state?: string;
}

/**
 * The MCP SDK's OAuth client hooks for one connector (MCP authorization spec: discovery, dynamic client
 * registration, PKCE). `redirectToAuthorization` only records the URL; the app opens it.
 */
export class ConnectorAuth implements OAuthClientProvider {
  /** Set when a sign-in needs the user: the page to open. */
  authorizationUrl: URL | undefined;

  constructor(
    private readonly secrets: SecretStore,
    readonly connectorId: string,
  ) {}

  static key(connectorId: string): string {
    return `connector.${connectorId}`;
  }

  get redirectUrl(): string {
    return CONNECTOR_REDIRECT;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "KrewBot",
      redirect_uris: [CONNECTOR_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  async state(): Promise<string> {
    const state = `${this.connectorId}.${randomToken(16)}`;
    await this.update({ state });
    return state;
  }

  async clientInformation() {
    return (await this.read()).client;
  }
  async saveClientInformation(client: OAuthClientInformationMixed) {
    await this.update({ client });
  }
  async tokens() {
    return (await this.read()).tokens;
  }
  async saveTokens(tokens: OAuthTokens) {
    await this.update({ tokens });
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  async saveCodeVerifier(codeVerifier: string) {
    await this.update({ codeVerifier });
  }
  async codeVerifier() {
    const v = (await this.read()).codeVerifier;
    if (!v) throw new Error("No sign-in is in progress for this connector");
    return v;
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    const s = await this.read();
    if (scope === "all") await this.write({});
    else if (scope === "client") await this.write({ ...s, client: undefined });
    else if (scope === "tokens") await this.write({ ...s, tokens: undefined });
    else if (scope === "verifier") await this.write({ ...s, codeVerifier: undefined });
  }

  /** The `state` the last sign-in sent (checked against the callback). */
  async pendingState(): Promise<string | undefined> {
    return (await this.read()).state;
  }

  /** A client ID and secret typed in Settings, for servers without dynamic registration. */
  async setClient(clientId: string, clientSecret?: string): Promise<void> {
    await this.update({ client: { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) } });
  }

  private async read(): Promise<AuthState> {
    const raw = await this.secrets.get(ConnectorAuth.key(this.connectorId));
    if (!raw) return {};
    try {
      return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as AuthState;
    } catch {
      // Unreadable (e.g. cut short by the old Keychain writer): as if never signed in, so signing in again
      // replaces it instead of failing on it every time.
      log.warn("connector sign-in unreadable; starting over", { id: this.connectorId });
      return {};
    }
  }

  private async write(s: AuthState): Promise<void> {
    await this.secrets.set(ConnectorAuth.key(this.connectorId), Buffer.from(JSON.stringify(s)).toString("base64"));
  }

  /** Read-modify-write, one at a time per connector (parallel calls may refresh tokens together). */
  private update(change: Partial<AuthState>): Promise<void> {
    return serial(`connector-auth:${this.connectorId}`, async () => this.write({ ...(await this.read()), ...change }));
  }
}
