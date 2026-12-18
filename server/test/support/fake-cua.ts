import type { LocalMuseClient } from "../../src/client/client.ts";

/** Stand-in for the Mac app. Calls and responses still cross the actual device connection. */
export async function registerDesktop(client: LocalMuseClient, screenshot?: string) {
  const requests: string[] = [];
  client.onEvent((e) => {
    if (e.type !== "mac.call" || e.tool !== "mac_cua") return;
    const { op, tool, input } = e.args;
    requests.push(String(op));
    const text =
      op === "list"
        ? JSON.stringify([
            { name: "browser_click", description: "Browser click", inputSchema: { type: "object" } },
            { name: "click", description: "Window click", inputSchema: { type: "object", properties: { session: { type: "string" } } } },
            {
              name: "run_steps",
              inputSchema: { type: "object", properties: { steps: { type: "array", items: { type: "string" } } } },
              description: "Run native steps",
            },
          ])
        : op === "claim"
          ? "ready"
          : op === "status"
            ? JSON.stringify({ app: "TextEdit", task: "task1", step: "Click", queue: ["Task"] })
            : "Native result " + JSON.stringify({ name: tool, arguments: input });
    void client.call("mac.result", {
      callId: e.callId,
      text,
      ...(op === "run" && screenshot ? { images: [{ data: screenshot, mimeType: "image/png" }] } : {}),
      ...(op === "preview" ? { image: { data: "YQ==", mimeType: "image/jpeg" } } : {}),
    });
  });
  await client.call("mac.register", { tools: ["mac_cua"] });
  return requests;
}
