import { z } from "zod";
import { NOTICE_KINDS, type SeenNotice } from "../../checkin/notices.ts";
import { defineTool } from "../endpoint.ts";

/** The check-in's own tool (checkin/notices.ts): no chat lists or calls it. */
export function noticeTools(note: (n: SeenNotice) => Promise<{ text: string } | { refused: string }>) {
  return [
    defineTool({
      name: "note_account_notice",
      title: "Note an account notice",
      description:
        'Put a mail that says something happened on one of the person\'s accounts into the one question "Were these you?" in To-do. KrewBot writes it, tells the person at once where that matters, and only they close it. One call per mail.',
      input: {
        source: z.string().min(1).describe("The mail: gmail:<threadId>, or app:<its own link> for a mail app"),
        sender: z.string().describe("Its From address, only the address"),
        what: z
          .string()
          .describe(
            `One of ${NOTICE_KINDS.join(", ")}. password: it was changed. recovery: a recovery address or number, or another way to sign in, was changed or switched off. suspicious: a sign-in was blocked or looks unusual. device: a sign-in on a new device or place. passkey: one was added. code: a sign-in code. app: an app or site got access. The most serious one that fits`,
          ),
        service: z.string().describe("The account's service, as the sender's name has it"),
      },
      passOnly: true,
      handler: async (_ctx, args) => {
        const r = await note(args);
        return "refused" in r ? { text: r.refused, isError: true } : r;
      },
    }),
  ];
}
