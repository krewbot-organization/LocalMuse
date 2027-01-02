import { z } from "zod";
import { namesDay } from "../../checkin/named-day.ts";
import { mentions, numbersIn, onlyThanks } from "../../core/said.ts";
import { ownWords, sharesWord } from "../../feed/topics.ts";
import { plainWhat } from "../../promises/read.ts";
import type { NotedPromise, Promises } from "../../promises/promises.ts";
import { defineTool, type McpCallContext } from "../endpoint.ts";

export interface PromiseTalk {
  promises: Pick<Promises, "list" | "add" | "setState" | "inQuestion">;
  on(): boolean;
  /** Someone else can read the chats. */
  shared(): boolean;
  /** The owner's message this reply is to, the reply it came after, and their message before; undefined in a chat that isn't theirs. */
  said(chatId: string): { text: string; after: string; earlier: string } | undefined;
  /** This reply has read something a stranger wrote (a mail, a page). */
  readOutside(chatId: string): boolean;
  /** All of that is the question KrewBot itself asked about some of them: the answer may close those. */
  answersQuestion(chatId: string): boolean;
  /** The chat has, at some time: those words are still before the model. */
  everReadOutside(chatId: string): boolean;
  today(): string;
  now(): number;
}

/** The owner asks or tells about promises in a chat only they can read. Mail is where others write, so never after reading any. */
export function promiseTools(d: PromiseTalk) {
  return [
    defineTool({
      name: "promises",
      alpha: () => d.on(),
      available: () => d.on() && !d.shared(),
      title: "Promises",
      findAs: "promises promised commitments",
      description:
        'Who promised what by when: the user to others, and others to the user, noted from mail or texts, or told in a chat. Use it for "What did I promise Marco?", "I already sent that", "I promised Anna the photos by Friday". Without an action it lists them with their ids. Call it before reading mail, messages or pages: after those it doesn\'t answer in the same reply. These aren\'t To-dos.',
      input: {
        action: z
          .enum(["list", "add", "done", "remove", "reopen"])
          .optional()
          .describe(
            "add: only one the user tells you about in this message. remove: it was no promise. reopen: brings back a done or removed one",
          ),
        id: z.string().max(100).optional().describe("For done, remove and reopen: the id from the list"),
        by: z.enum(["user", "other"]).optional().describe("For add: who promised"),
        who: z.string().max(80).optional().describe("For add: the other person's name"),
        what: z.string().max(100).optional().describe('For add: at most 8 words, starting with a verb, e.g. "Send the photos"'),
        day: z.string().max(10).optional().describe("For add: YYYY-MM-DD"),
        quote: z
          .string()
          .max(300)
          .optional()
          .describe("For add: the user's own words that name the day, copied exactly from their message"),
      },
      handler: (ctx, { action = "list", ...a }) => {
        const said = mine(d, ctx) ? d.said(ctx.chatId) : undefined;
        if (!said) return no("Promises are the owner's only, in a chat nobody else can read.");
        const asked = d.answersQuestion(ctx.chatId) && (action === "done" || action === "remove") && !!a.id && d.promises.inQuestion(a.id);
        if (d.readOutside(ctx.chatId) && !asked)
          return no("Not in a reply that has read mail, messages or pages. Ask the user to send that again, and call this first then.");
        if (action === "list") return { text: lines(d.promises.list()) };
        // What a mail read earlier here says can't pick or make one: the user names it, or answers a reply that did.
        const own = ownWords(said.text);
        const trusted = !d.everReadOutside(ctx.chatId);
        const names = (p: NotedPromise, text: string) => sharesWord(p.who, text) || mentions(text, p.what);
        if (action === "add") {
          const who = (a.who ?? "").replace(/\s+/g, " ").trim();
          const what = plainWhat(a.what ?? "");
          if (!a.by || !who || !what || !plainWhat(who) || !a.day || !a.quote)
            return no("add needs by, who, what (a few plain words), day and quote. Without a day, ask the user by when.");
          const quote = flat(a.quote);
          if (!quote || !flat(own).includes(quote) || !namesDay(a.quote, a.day, d.today()))
            return no("quote has to be the user's own words from their last message, and name that day. Otherwise ask them by when.");
          if (a.day < d.today()) return no("That day has passed.");
          // Also in the message before: "I promised Anna the photos", "By when?", "Friday".
          const both = `${ownWords(said.earlier)}\n${own}`;
          if (!trusted && !(mentions(both, what) && numbersIn(what, both)))
            return no("Ask the user what was promised to whom: it has to be in their own words.");
          const added = d.promises.add({
            by: a.by === "user" ? "person" : "other",
            who,
            address: "",
            what,
            day: a.day,
            quote: a.quote.replace(/\s+/g, " ").trim(),
            writtenAt: d.now(),
            from: "chat",
            sourceRef: `chat:${ctx.chatId}`,
            mailId: "",
          });
          return { text: `${added ? "Noted" : "It was there already, maybe done or removed"}. Now:\n${lines(d.promises.list())}` };
        }
        const p = d.promises.list().find((x) => x.id === a.id);
        if (!p) return no(`No promise with that id. The list:\n${lines(d.promises.list())}`);
        // With another of the same person open, their name in the message before doesn't say which.
        const another = d.promises.list().some((x) => x.id !== p.id && x.state === "open" && sharesWord(x.who, p.who));
        const meant = mentions(said.after, p.what) || (!another && names(p, said.after));
        if (!trusted && !names(p, own) && (onlyThanks(own) || !meant))
          return no(`Ask the user first whether they mean "${p.what}" (${p.who}).`);
        const now = d.promises.setState(p.id, action === "done" ? "done" : action === "remove" ? "removed" : "open");
        return { text: `Done. Tell the user which one it was: ${line(now)}` };
      },
    }),
  ];
}

const mine = (d: PromiseTalk, ctx: McpCallContext) => d.on() && !d.shared() && !!ctx.ownerTurn && !ctx.background;
const no = (text: string) => ({ text, isError: true });
const flat = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
/** Said with the day: models count weekdays wrong. */
const weekday = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
const line = (p: NotedPromise) =>
  `[${p.id}] ${p.by === "person" ? `the user to ${p.who}` : `${p.who} to the user`}: ${p.what}, by ${p.day} (${weekday(p.day)})${p.state === "open" ? "" : ` (${p.state})`}`;
/** Without the mails' sentences: others wrote those. */
const lines = (all: NotedPromise[]) => all.map((p) => `- ${line(p)}`).join("\n") || "No promises noted.";
