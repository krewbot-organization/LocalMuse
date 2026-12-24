import type { Approvals } from "../../approvals/approvals.ts";
import type { EventHub } from "../../core/events.ts";
import type { Library } from "../../library/library.ts";
import type { LibraryItem } from "../../protocol/models.ts";
import { withApproval } from "../approval.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/**
 * The files the user attached, for the agent (decided 2026-11-25): listed freely; deleted only on the user's
 * approval, each one (no Always), as the user deletes them in the Library. Files in the workspace the agent
 * removes itself, under the shell's rules.
 */
export function attachmentTools(library: Library, approvals: Approvals, events: EventHub) {
  return [
    defineTool({
      name: "attachments_list",
      title: "List attachments",
      description:
        "The files and photos the user attached in chats, newest first: id, name, kind, size and when it was sent. Use the id with attachment_delete.",
      input: {},
      readOnly: true,
      handler: (ctx) => {
        const all = library.list().filter((i) => i.source === "attachment");
        return {
          text: all.length
            ? all.map((i) => `- [${i.id.slice(4)}] ${i.name}, ${describe(i, `sent ${withOffset(i.modifiedAt, ctx.timeZone)}`)}`).join("\n")
            : "No attachments.",
        };
      },
    }),
    defineTool({
      name: "attachment_delete",
      title: "Delete an attachment",
      description:
        "Delete a file or photo the user attached (its id from attachments_list). Always needs the user's approval: the first call queues it; after approval call again with the same id. Where it was sent, the chat then shows it as missing.",
      input: { id: listedId().min(1).max(64) },
      handler: async (ctx, { id }) => {
        let item: LibraryItem;
        try {
          item = library.resolve(`att:${id}`).item;
        } catch {
          return { text: `No attachment ${id}: attachments_list has the ids.`, isError: true };
        }
        return withApproval(
          approvals,
          ctx,
          "attachment_delete",
          { id },
          `Delete the attachment “${item.name}” (${describe(item, `sent ${new Date(item.modifiedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`)}). Where it was sent, it shows as missing. This can't be undone.`,
          async () => {
            library.delete(item.id);
            events.publish({ type: "library.changed" });
            return { text: `Deleted “${item.name}”.` };
          },
          { kind: "delete-attachments" },
        );
      },
    }),
  ];
}

function describe(i: LibraryItem, sent: string): string {
  const size = i.size < 1024 * 1024 ? `${Math.max(1, Math.round(i.size / 1024))} KB` : `${(i.size / 1024 / 1024).toFixed(1)} MB`;
  return [i.kind === "image" ? "photo" : "file", size, sent].join(", ");
}
