import { BrowserInUse, type Browsers } from "../../browser/browsers.ts";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Quotas } from "../../core/quotas.ts";
import { defineTool } from "../endpoint.ts";

/** The agent reads every quota at any time: used, limit, share. */
export function quotaTools(quotas: Quotas, browsers: Browsers, chats: ChatStore, hosted: () => boolean) {
  return [
    defineTool({
      name: "resource_status",
      title: "Resource status",
      description:
        "How much of each limit is used right now: the storage folder (the plan's limit), the assistant's disk, the scratch disk, memory, the period's running hours, and paired devices. Check it before a heavy job (with the files' sizes) and when the user asks about space or their plan.",
      input: {},
      readOnly: true,
      handler: () => ({
        text:
          quotas.status() +
          (hosted()
            ? "\nFor disk cleanup, resource_clear_browser_cache can remove disposable browser caches when all browsers are closed."
            : ""),
      }),
    }),
    defineTool({
      name: "resource_clear_browser_cache",
      title: "Clear browser cache",
      description:
        "When the owner asks to free disk space, clear the hosted browser's HTTP, compiled code and GPU caches. Keeps sign-ins, history and offline site data. All browsers must already be closed. Never close another task to run this.",
      input: {},
      available: hosted,
      handler: async (ctx) => {
        if (!ctx.ownerTurn || chats.askerOf(ctx.chatId) !== "")
          return { text: "Only the owner can request cache cleanup in chat.", isError: true };
        try {
          await browsers.clearCache();
          return { text: "Cleared disposable browser caches.\n" + quotas.status() };
        } catch (err) {
          return {
            text:
              err instanceof BrowserInUse
                ? "The browser is in use. Try again after all browsers close."
                : "Could not finish clearing the browser cache.",
            isError: true,
          };
        }
      },
    }),
  ];
}
