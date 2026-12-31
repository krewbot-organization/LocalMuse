import type { ChatStore } from "../chats/chat-store.ts";
import { RpcError } from "../core/errors.ts";
import { serial } from "../core/serial.ts";
import { FIRST_RUN_NOTE } from "../memory/instructions.ts";
import { isLocal, PROVIDERS } from "../runtime/providers.ts";
import type { EventHub } from "../core/events.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { Message } from "../protocol/models.ts";
import type { LocalModel } from "../runtime/local/local-model.ts";
import type { TurnRunner } from "../turns/turn-runner.ts";
import type { Settings } from "./settings.ts";

/** What the main chat shows when setup finishes; the agent's instructions say how to greet (memory/instructions). */
export const SETUP_DONE_TEXT = "KrewBot is set up.";

/** kv: the "set up" message whose greeting waits for the local model's download, until it's answered. */
const GREETING_OWED = "setup.greeting";
/** How long the greeting has to be read in the open chat before the person is told it's there. */
const SEEN_MS = 5_000;
/** The wait before a greeting whose download failed is tried again. */
export const again = { ms: 5 * 60_000 };
export const READY_TEXT = "I'm ready.";

interface GreetingDeps {
  db: Db;
  settings: Settings;
  chats: ChatStore;
  turns: TurnRunner;
  events: EventHub;
  localModel: LocalModel;
}

/** The greeting a quit or a failed download left unsaid, asked for again (at the start, and while the download fails). */
export function greetIfOwed(d: GreetingDeps): void {
  const id = kvGet(d.db, GREETING_OWED);
  const message = id ? d.chats.findMessage(id) : undefined;
  if (!message || !d.turns.systemAgain(message, FIRST_RUN_NOTE, greeted(d, true))) settled(d);
}

const settled = (d: GreetingDeps) => void d.db.query("DELETE FROM kv WHERE key = ?").run(GREETING_OWED);

/**
 * The download failed: tried again by itself, and the greeting asked for once it's here. Not once the person wrote:
 * their own message is what counts then.
 */
function whenDownloaded(d: GreetingDeps): void {
  const over = () => {
    const id = kvGet(d.db, GREETING_OWED);
    const message = id ? d.chats.findMessage(id) : undefined;
    return d.turns.stopping || !message || d.chats.wroteSince(message);
  };
  setTimeout(() => {
    if (over()) return;
    if (!d.localModel.toDownload) return greetIfOwed(d);
    d.localModel.ready().then(
      () => !over() && greetIfOwed(d),
      () => whenDownloaded(d),
    );
  }, again.ms).unref();
}

/** After the greeting: nothing is owed any more; and once it waited for a download, whoever left hears it's ready. */
function greeted(d: GreetingDeps, waited: boolean) {
  return (reply?: Message) => {
    // The server is stopping: it's said at the next start.
    if (d.turns.stopping) return;
    // The download failed (offline, say): it's still owed.
    if (reply?.status === "error") return d.localModel.toDownload ? whenDownloaded(d) : undefined;
    settled(d);
    if (!waited || !reply || reply.error) return; // the person's Stop, or no longer wanted
    // What they wrote meanwhile is answered first: writing counts as having read what was there.
    void d.turns.idle(reply.chatId).then(() =>
      setTimeout(() => {
        const last = d.turns.stopping ? undefined : (d.chats.repliesAfter(reply).at(-1) ?? reply);
        if (!last || d.chats.readThrough(last)) return;
        d.events.publish({ type: "alert", chatId: last.chatId, messageId: last.id, title: d.settings.assistantName, body: READY_TEXT });
      }, SEEN_MS).unref(),
    );
  };
}

/**
 * The end of the first run (decisions of 2026-11-07): the assistant greets the user in the main chat with
 * a model-written message. That reply is also the model check: setup finishes only if it worked, so the
 * Mac app can stay on the model screen and show why.
 */
export function finishSetup(d: GreetingDeps): Promise<void> {
  return serial("setup.finish", async () => {
    if (d.settings.setupDone) return;
    if (d.settings.model.status === "not_configured") throw RpcError.conflict("Connect a model first.");
    // The passcode is optional (decisions of 2026-11-12): the first run doesn't ask for one. Without it, the
    // server's own machine works as before, and other devices are asked to set one for critical changes.
    const main = d.chats.mainChatId();
    // A model the person runs, and the stable context, get how to greet with this message; a cloud one has it in its
    // instructions.
    const note = isLocal(d.settings.model.provider) || d.settings.stableContext;
    // The local model may still be downloading. Its greeting waits for the download, over a quit too.
    if (d.settings.model.provider === "mac-local") {
      const message = d.turns.sendSystem(main, SETUP_DONE_TEXT, { note: FIRST_RUN_NOTE }, greeted(d, d.localModel.toDownload));
      kvSet(d.db, GREETING_OWED, message.id);
      return d.settings.finishSetup();
    }
    const reply = await d.turns.systemReply(main, SETUP_DONE_TEXT, note ? { note: FIRST_RUN_NOTE } : {});
    if (!reply || reply.status === "error") {
      // A keyless provider (the free models) has no key to check.
      const keyless = PROVIDERS[d.settings.model.provider as keyof typeof PROVIDERS]?.keyless;
      throw RpcError.conflict(
        `The model didn't answer: ${reply?.error ?? "no reply"}.${keyless ? " Try again, or pick another model." : " Check the key and try again."}`,
      );
    }
    // The greeting got through: the model works. (A keyless provider never passes our proxy, which is what
    // otherwise marks it ok.)
    d.settings.setModelStatus("ok");
    d.settings.finishSetup();
  });
}
