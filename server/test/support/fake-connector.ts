// A remote MCP server for connector tests: the MCP authorization spec's pieces (protected-resource and
// authorization-server metadata, dynamic client registration, PKCE, refresh tokens) and two tools, one
// marked read-only. Built on the real MCP SDK server.
import { createHash, randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export interface FakeConnector {
  url: string;
  base: string;
  /** Calls the tools received, with the bearer token used. */
  calls: Array<{ tool: string; args: unknown; token: string }>;
  registrations: number;
  refreshes: number;
  /** What list_issues says it does (change it to test a tool that changed after the user allowed it). */
  listDescription: string;
  /** Makes the current access token stop working (the client must refresh). */
  expireAccess(): void;
  /** While true, the MCP endpoint answers 500 (signing in still works). */
  failing: boolean;
  stop(): void;
}

export function startFakeConnector(
  opts: {
    auth?: boolean;
    /** Extra tools, to go over the 50 an app lists before find_tools. */
    bulk?: number;
    /** Other tools in place of the tracker's (e.g. Composio's meta-tools). */
    tools?: (server: McpServer, record: (tool: string, args: unknown) => void) => void;
  } = {},
): FakeConnector {
  const needsAuth = opts.auth ?? true;
  const codes = new Map<string, { challenge: string; clientId: string; redirect: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const token = () => randomBytes(12).toString("hex");
  const fake: FakeConnector = {
    url: "",
    base: "",
    calls: [],
    registrations: 0,
    refreshes: 0,
    listDescription: "List open issues",
    expireAccess: () => access.clear(),
    failing: false,
    stop: () => server.stop(true),
  };
  const issue = () => {
    const at = `at-${token()}`;
    const rt = `rt-${token()}`;
    access.add(at);
    refresh.add(rt);
    return Response.json({ access_token: at, token_type: "Bearer", expires_in: 3600, refresh_token: rt });
  };

  const mcp = async (req: Request, bearer: string) => {
    const server = new McpServer({ name: "fake-tracker", version: "1.0.0" });
    if (opts.tools) opts.tools(server, (tool, args) => fake.calls.push({ tool, args, token: bearer }));
    else registerTracker(server, bearer);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      void server.close();
    }
  };
  const registerTracker = (server: McpServer, bearer: string) => {
    server.registerTool(
      "list_issues",
      {
        title: "List issues",
        description: fake.listDescription,
        inputSchema: { query: z.string().optional() },
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        fake.calls.push({ tool: "list_issues", args, token: bearer });
        return { content: [{ type: "text", text: "ENG-1 Fix the gripper\nENG-2 Calibrate the arm" }] };
      },
    );
    server.registerTool(
      "create_issue",
      { title: "Create issue", description: "Create an issue", inputSchema: { title: z.string() } },
      async (args) => {
        fake.calls.push({ tool: "create_issue", args, token: bearer });
        return { content: [{ type: "text", text: `Created ENG-3 “${args.title}”` }] };
      },
    );
    for (let i = 1; i <= (opts.bulk ?? 0); i++) {
      // One stands out, for searching: the rest are filler.
      const [name, description] =
        i === 7 ? ["send_invoice", "Send an invoice to a customer by email"] : [`update_widget_${i}`, `Update widget number ${i}`];
      server.registerTool(name, { description, inputSchema: { amount: z.number().optional() } }, async (args) => {
        fake.calls.push({ tool: name, args, token: bearer });
        return { content: [{ type: "text", text: `${name} done` }] };
      });
    }
  };

  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      const base = fake.base;
      switch (u.pathname) {
        case "/.well-known/oauth-protected-resource":
        case "/.well-known/oauth-protected-resource/mcp":
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
        case "/.well-known/oauth-authorization-server":
          return Response.json({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        case "/register": {
          fake.registrations++;
          const body = (await req.json()) as Record<string, unknown>;
          return Response.json(
            { ...body, client_id: `client-${fake.registrations}`, client_id_issued_at: Math.floor(Date.now() / 1000) },
            { status: 201 },
          );
        }
        case "/authorize": {
          // The user "approves" at once: straight back to the redirect URI with a code.
          const redirect = u.searchParams.get("redirect_uri")!;
          const code = `code-${token()}`;
          codes.set(code, { challenge: u.searchParams.get("code_challenge")!, clientId: u.searchParams.get("client_id")!, redirect });
          const back = new URL(redirect);
          back.searchParams.set("code", code);
          back.searchParams.set("state", u.searchParams.get("state")!);
          return new Response(null, { status: 302, headers: { location: back.toString() } });
        }
        case "/token": {
          const form = new URLSearchParams(await req.text());
          if (form.get("grant_type") === "authorization_code") {
            const c = codes.get(form.get("code") ?? "");
            const verifier = form.get("code_verifier") ?? "";
            const challenge = createHash("sha256").update(verifier).digest("base64url");
            if (!c || c.challenge !== challenge || c.clientId !== form.get("client_id"))
              return Response.json({ error: "invalid_grant" }, { status: 400 });
            codes.delete(form.get("code")!);
            return issue();
          }
          if (form.get("grant_type") === "refresh_token" && refresh.delete(form.get("refresh_token") ?? "")) {
            fake.refreshes++;
            return issue();
          }
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        case "/mcp": {
          if (fake.failing) return new Response("broken", { status: 500 });
          const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
          if (needsAuth && !access.has(bearer)) {
            return new Response("unauthorized", {
              status: 401,
              headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` },
            });
          }
          return mcp(req, bearer);
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  fake.base = `http://127.0.0.1:${server.port}`;
  fake.url = `${fake.base}/mcp`;
  return fake;
}
