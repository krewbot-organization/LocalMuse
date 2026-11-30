// The server the bug-reports-*.test.ts files share the setup of (design §21, decisions of 2026-11-17): a real
// server on a clock the test moves, telemetry uploads caught here, and a paired iPhone with conversation sharing
// off. The tests were one file; they're split so the parallel run (`bun test --parallel`) spreads them over
// workers, and each file starts its own server. `t` and `phone` are live bindings, set once beforeAll has run.
import { afterAll, beforeAll, beforeEach } from "bun:test";
import type { LocalMuseClient } from "../../src/client/client.ts";
import type { Message } from "../../src/protocol/models.ts";
import { startTestServer, type TestServer } from "./harness.ts";

type Attr = { key: string; value: { stringValue?: string; arrayValue?: { values: Array<{ stringValue?: string }> } } };
export type Span = { name: string; attributes: Attr[] };

export let t: TestServer;
export let phone: LocalMuseClient;
/** The server's clock (`s.now`, moved by the tests) and the ingestor's answer to an upload (`s.answer`). */
export const s = { now: 0, answer: 202 };
/** What was uploaded since the test began. */
export const uploads: Span[][] = [];

/** Starts the file's server before its tests and stops it after them; each test starts with no uploads. */
export function useBugReportServer(): void {
  beforeAll(async () => {
    s.now = Date.UTC(2026, 10, 17, 9);
    s.answer = 202;
    uploads.length = 0;
    t = await startTestServer({
      clock: () => s.now,
      telemetryUrl: "http://127.0.0.1:9",
      telemetry: {
        immediate: true,
        fetch: (async (_url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as {
            resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }>;
          };
          if (s.answer >= 400) return new Response("down", { status: s.answer });
          uploads.push(body.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((x) => x.spans)));
          return new Response(null, { status: 202 });
        }) as typeof fetch,
      },
    });
    const devices = t.app.services.devices as unknown as {
      addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
    };
    phone = await t.connect(t.baseUrl, (await devices.addDevice("Lee's iPhone", "iphone", false)).token);
    // Sharing off: a report the user sends still goes.
    await phone.call("settings.setShareConversations", { enabled: false });
  }, 30_000);
  afterAll(async () => {
    phone?.close();
    await t?.stop();
  }, 30_000);
  beforeEach(() => {
    uploads.length = 0;
    s.answer = 202;
  });
}

const tool = (input: Record<string, unknown>) => ({ name: "mcp__krewbot__bug_report", input });
export const attr = (span: Span, key: string) => {
  const v = span.attributes.find((a) => a.key === key)?.value;
  return v?.arrayValue ? v.arrayValue.values.map((x) => x.stringValue) : v?.stringValue;
};
export const card = (m: Message) => m.parts.find((p) => p.type === "card") as Extract<Message["parts"][number], { type: "card" }>;
export const reportCards = async () =>
  (await phone.call("messages.list", { chatId: t.mainChatId })).messages.filter((m) =>
    m.parts.some((p) => p.type === "card" && p.card === "bug_report"),
  );
/** One tool call by the scripted model; resolves to what the tool answered. */
export const call = async (input: Record<string, unknown>, ask = "it broke"): Promise<{ text: string; isError: boolean }> => {
  let result = { text: "", isError: false };
  t.fake.enqueue({ tools: [tool(input)] }, (req) => {
    result = req.toolResults.at(-1)!;
    return { text: "ok" };
  });
  await t.ask(t.mainChatId, ask);
  return result;
};
export const reports = () => uploads.flat().filter((x) => attr(x, "langfuse.trace.name") === "bug-report");
