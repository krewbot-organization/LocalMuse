import type { Quotas } from "../../core/quotas.ts";
import { defineTool } from "../endpoint.ts";

/** The agent reads every quota at any time (cloud D229): used, limit, share. */
export function quotaTools(quotas: Quotas) {
  return [
    defineTool({
      name: "resource_status",
      title: "Resource status",
      description:
        "How much of each limit is used right now: the storage folder (the plan's limit), the assistant's disk, the scratch disk, memory, the month's running hours, and paired devices. Check it before a heavy job (with the files' sizes) and when the user asks about space or their plan.",
      input: {},
      readOnly: true,
      handler: () => ({ text: quotas.status() }),
    }),
  ];
}
