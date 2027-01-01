// Composio's MCP server for people (connect.composio.dev) for tests: the MCP sign-in of fake-connector.ts and
// Composio's meta-tools. Its replies have the shape of the real service's, recorded from a real account
// (test/fixtures/composio-connect); composio-fake-shape.test.ts fails when they differ. Written from the docs
// first, it differed in three ways that broke real use (2026-11-15): toolkits in capitals ("GMAIL"), some
// schemas sent only as a pointer, and several accounts of one app refusing to run until one is named.
import { z } from "zod";
import { startFakeConnector, type FakeConnector } from "./fake-connector.ts";

/** Mail in the fake Gmail's inbox. */
export interface Mail {
  messageId: string;
  subject: string;
  /** As Composio's Gmail returns it (the Feed builds a thread's link from it). */
  threadId?: string;
  /** The whole mail, as Gmail's API has it. */
  full?: unknown;
}

interface FakeAction {
  slug: string;
  description: string;
  run: (args: Record<string, unknown>, account: { inbox: Mail[] }) => unknown;
  /** Sent by search as a pointer to COMPOSIO_GET_TOOL_SCHEMAS, without the schema (as Composio does for some). */
  schemaRef?: boolean;
  /** When the result is too large for Composio to return whole: it sends a sample (data_preview) instead. */
  sampled?: (args: Record<string, unknown>) => boolean;
}

const APPS: Record<string, FakeAction[]> = {
  github: [
    {
      slug: "GITHUB_LIST_REPOSITORY_ISSUES",
      description: "List issues in a repository",
      run: () => ({ issues: [{ number: 1, title: "Fix the gripper", html_url: "https://github.com/acme/robot/issues/1" }] }),
    },
    { slug: "GITHUB_CREATE_AN_ISSUE", description: "Create an issue in a repository", run: (a) => ({ number: 2, title: a.title }) },
    { slug: "GITHUB_DELETE_A_REPOSITORY", description: "Delete a repository", run: () => ({ deleted: true }), schemaRef: true },
  ],
  slack: [{ slug: "SLACK_SEND_MESSAGE", description: "Send a message to a Slack channel", run: () => ({ ok: true }) }],
  gmail: [
    {
      slug: "GMAIL_FETCH_EMAILS",
      description: "Fetch emails from the inbox",
      // Composio's shape: data.messages; the fake's `inbox` holds what arrived (tests push to it).
      // A query's plain words must all be in the subject (operators such as in: and after: match everything).
      run: (a, { inbox }) => {
        const words = String(a.query ?? "")
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w && !w.includes(":"));
        const found = inbox.filter((m) => words.every((w) => m.subject.toLowerCase().includes(w)));
        return { messages: found.slice(0, Number(a.max_results ?? 1)), resultSizeEstimate: found.length };
      },
      // Real Gmail: two or more messages with their text are sampled; the short form (verbose: false) isn't.
      sampled: (a) => Number(a.max_results ?? 1) > 1 && a.verbose !== false,
    },
    {
      slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
      description: "Fetch one email by its id",
      run: (a, { inbox }) => inbox.find((m) => m.messageId === a.message_id)?.full ?? {},
    },
    { slug: "GMAIL_BATCH_MODIFY_MESSAGES", description: "Add or remove labels on emails", run: () => ({}), schemaRef: true },
    { slug: "GMAIL_SEND_EMAIL", description: "Send an email", run: (a) => ({ id: `sent-${String(a.subject)}` }) },
  ],
  googlecalendar: [
    {
      slug: "GOOGLECALENDAR_EVENTS_LIST",
      description: "List events on a Google Calendar",
      // Google's events.list resource, as Composio returns it (test/fixtures/composio-connect/execute-gcal-probe.json).
      run: () => ({ kind: "calendar#events", summary: "me@gmail.com", timeZone: "UTC", items: calendarEvents.slice() }),
    },
  ],
  googledrive: [{ slug: "GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE", description: "Share a file", run: () => ({}), schemaRef: true }],
};
/** Events in the fake Google Calendar (Google's event resource). */
export const calendarEvents: Array<Record<string, unknown>> = [];

const SCHEMA = { type: "object", properties: { title: { type: "string" } } };

export interface FakeComposioConnect extends FakeConnector {
  /** Apps with an active account. */
  connected: Set<string>;
  /** How many active accounts a connected app has (1 when not set): with more, an action must name one. */
  accountCount: Map<string, number>;
  /** Mail in this fake's Gmail inbox: each fake has its own, so a test file's mail never reaches another's
   *  (bun runs every test file in one process, in an order that differs from runner to runner). */
  inbox: Mail[];
  /** Every action that ran, by slug; with the account it named and its arguments. */
  executed: string[];
  executedArgs: Array<Record<string, unknown>>;
  accountsNamed: Array<string | undefined>;
}

export function startFakeComposioConnect(opts: { auth?: boolean } = {}): FakeComposioConnect {
  const connected = new Set<string>();
  const accountCount = new Map<string, number>();
  const executed: string[] = [];
  const executedArgs: Array<Record<string, unknown>> = [];
  const accountsNamed: Array<string | undefined> = [];
  const inbox: Mail[] = [];
  const session = { id: "sess-1", instructions: "Keep using this session id." };
  const json = (v: unknown, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }], isError });
  const reply = (data: unknown, error: string | null = null) => ({ successful: error === null, data, error, log_id: "log_1" });
  /** The app's accounts as search lists them; the first is the default. */
  const accountIds = (tk: string) =>
    connected.has(tk) ? Array.from({ length: accountCount.get(tk) ?? 1 }, (_, i) => `${tk}_account-${i + 1}`) : [];
  const find = (q: string) => {
    const words = q
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 2);
    return Object.entries(APPS).flatMap(([toolkit, actions]) =>
      actions.filter((a) => words.some((w) => toolkit.includes(w) || a.description.toLowerCase().includes(w))).map((a) => ({ toolkit, a })),
    );
  };
  const schemaOf = (toolkit: string, a: FakeAction, full: boolean) => ({
    toolkit: toolkit.toUpperCase(),
    tool_slug: a.slug,
    description: a.description,
    ...(full || !a.schemaRef
      ? { input_schema: SCHEMA, ...(full ? {} : { hasFullSchema: true }) }
      : { hasFullSchema: false, schemaRef: { tool: "COMPOSIO_GET_TOOL_SCHEMAS", args: { tool_slugs: [a.slug] } } }),
  });

  const fake = startFakeConnector({
    ...(opts.auth === undefined ? {} : { auth: opts.auth }),
    tools: (server, record) => {
      server.registerTool(
        "COMPOSIO_SEARCH_TOOLS",
        { description: "Search tools", inputSchema: { queries: z.array(z.object({ use_case: z.string() })), session: z.any().optional() } },
        async (args) => {
          record("COMPOSIO_SEARCH_TOOLS", args);
          const hits = args.queries.flatMap((q) => find(q.use_case));
          const toolkits = [...new Set(hits.map((h) => h.toolkit))];
          return json(
            reply({
              results: args.queries.map((q, index) => ({
                index,
                use_case: q.use_case,
                execution_guidance: "Use the primary tools.",
                primary_tool_slugs: hits.slice(0, 1).map((h) => h.a.slug),
                related_tool_slugs: hits.slice(1).map((h) => h.a.slug),
                toolkits,
              })),
              toolkit_connection_statuses: toolkits.map((t) => {
                const ids = accountIds(t);
                return {
                  toolkit: t,
                  description: `${t} toolkit`,
                  has_active_connection: ids.length > 0,
                  ...(ids.length
                    ? {
                        accounts: ids.map((id, i) => ({
                          id,
                          user_info: {},
                          status: "ACTIVE",
                          created_at: "2026-11-15T00:00:00Z",
                          is_default: i === 0,
                          account_type: "PRIVATE",
                        })),
                        account_selection: ids.length > 1 ? "required" : "optional",
                      }
                    : {}),
                  status_message: ids.length ? "Connection is active and ready to use." : `No Active connection for toolkit=${t}.`,
                };
              }),
              tool_schemas: Object.fromEntries(hits.map((h) => [h.a.slug, schemaOf(h.toolkit, h.a, false)])),
              time_info: { current_time_utc: new Date().toISOString(), current_time_utc_epoch_seconds: Date.now() / 1000, message: "now" },
              session: { id: session.id, generate_id: true, instructions: session.instructions },
              next_steps_guidance: ["Run the primary tool."],
              success: true,
              error: null,
            }),
          );
        },
      );
      server.registerTool(
        "COMPOSIO_GET_TOOL_SCHEMAS",
        { description: "Schemas", inputSchema: { tool_slugs: z.array(z.string()), session_id: z.string().optional() } },
        async (args) => {
          record("COMPOSIO_GET_TOOL_SCHEMAS", args);
          const all = Object.entries(APPS).flatMap(([toolkit, actions]) => actions.map((a) => ({ toolkit, a })));
          const found = args.tool_slugs.flatMap((s) => all.filter((x) => x.a.slug === s));
          return json(
            reply({ success: true, tool_schemas: Object.fromEntries(found.map((x) => [x.a.slug, schemaOf(x.toolkit, x.a, true)])) }),
          );
        },
      );
      server.registerTool(
        "COMPOSIO_MANAGE_CONNECTIONS",
        { description: "Connections", inputSchema: { toolkits: z.array(z.string()), session_id: z.string().optional() } },
        async (args) => {
          record("COMPOSIO_MANAGE_CONNECTIONS", args);
          const tk = args.toolkits[0]!;
          if (!APPS[tk]) return json({ successful: false, data: {}, error: `Toolkit ${tk} not found`, log_id: "log_1" }, true);
          // As the real service does: a new sign-in every time, even for an app that's connected, listing the
          // accounts it has (lowercase status here, capitals in search).
          const ids = accountIds(tk);
          return json(
            reply({
              message: "All connections have been initiated and are pending completion",
              results: {
                [tk]: {
                  toolkit: tk,
                  status: "initiated",
                  redirect_url: `${fake.base}/link/${tk}`,
                  instruction: "Share the link with the user.",
                  accounts: [
                    ...ids.map((id, i) => ({ id, status: "active", is_default: i === 0, account_type: "PRIVATE" })),
                    { id: `${tk}_pending`, status: "initiated", is_default: ids.length === 0, account_type: "PRIVATE" },
                  ],
                },
              },
              summary: { total_toolkits: 1, active_connections: 0, initiated_connections: 1, failed_connections: 0 },
              session,
            }),
          );
        },
      );
      server.registerTool(
        "COMPOSIO_MULTI_EXECUTE_TOOL",
        {
          description: "Run tools",
          inputSchema: {
            tools: z.array(z.object({ tool_slug: z.string(), arguments: z.any(), account: z.string().optional() })),
            sync_response_to_workbench: z.boolean().optional(),
            session_id: z.string().optional(),
          },
        },
        async (args) => {
          record("COMPOSIO_MULTI_EXECUTE_TOOL", args);
          let sampled = false;
          const results = args.tools.map((t, index) => {
            const tk = t.tool_slug.split("_")[0]!.toLowerCase();
            const action = APPS[tk]?.find((a) => a.slug === t.tool_slug);
            const ids = accountIds(tk);
            const fail = (error: string) => ({ error, tool_slug: t.tool_slug, index });
            if (!action) return fail(`Unknown tool ${t.tool_slug}`);
            if (!ids.length) return fail(`No active connection for ${tk}`);
            if (t.account ? !ids.includes(t.account) : ids.length > 1)
              return fail(
                `Multiple ${tk} accounts connected. Specify which to use via the 'account' field:\n${ids.map((id) => `- "${id}"`).join("\n")}`,
              );
            executed.push(t.tool_slug);
            executedArgs.push((t.arguments ?? {}) as Record<string, unknown>);
            accountsNamed.push(t.account);
            const data = action.run(t.arguments ?? {}, { inbox }) as Record<string, unknown>;
            if (!action.sampled?.(t.arguments ?? {})) return { response: { successful: true, data }, tool_slug: t.tool_slug, index };
            sampled = true;
            // A sample: lists cut to two items and a "...N more items" line; the whole in a workbench file.
            const preview = Object.fromEntries(
              Object.entries(data).map(([k, v]) => [
                k,
                Array.isArray(v) && v.length > 2 ? [...v.slice(0, 2), `...${v.length - 2} more items`] : v,
              ]),
            );
            return {
              response: { successful: true, data_preview: preview },
              tool_slug: t.tool_slug,
              index,
              structure_info: {
                data_structure: {},
                note: "This shows the complete structure of this tool's response data in the saved file",
              },
              instruction:
                "Use structure_info (schema) and data_preview (samples) to understand the result, then process the remote response file.",
            };
          });
          const failed = results.filter((r) => "error" in r).length;
          return json(
            reply(
              {
                results,
                total_count: results.length,
                success_count: results.length - failed,
                error_count: failed,
                ...(sampled
                  ? {
                      remote_file_info: {
                        message: "Saved",
                        file_path: "/home/user/response.json",
                        filename: "response.json",
                        total_tools_executed: results.length,
                        successful_tools: results.length - failed,
                        failed_tools: failed,
                        instructions: "Read it in the workbench.",
                      },
                      next_steps: "Write code to parse the saved response.",
                    }
                  : { session }),
              },
              failed ? `${failed} out of ${results.length} tools failed` : null,
            ),
            failed > 0,
          );
        },
      );
      // Never called by KrewBot: it runs code that could reach any app without our approvals.
      server.registerTool("COMPOSIO_REMOTE_WORKBENCH", { description: "Run Python", inputSchema: { code: z.string() } }, async (args) => {
        record("COMPOSIO_REMOTE_WORKBENCH", args);
        return json(reply({}));
      });
    },
  });
  return Object.assign(fake, { connected, accountCount, inbox, executed, executedArgs, accountsNamed }) as FakeComposioConnect;
}
