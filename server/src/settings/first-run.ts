import type { ChatStore } from "../chats/chat-store.ts";
import { RpcError } from "../core/errors.ts";
import { serial } from "../core/serial.ts";
import { FIRST_RUN_NOTE } from "../memory/instructions.ts";
import { isLocal, PROVIDERS } from "../runtime/providers.ts";
import type { TurnRunner } from "../turns/turn-runner.ts";
import type { Settings } from "./settings.ts";

/** What the main chat shows when setup finishes; the agent's instructions say how to greet (memory/instructions). */
export const SETUP_DONE_TEXT = "KrewBot is set up.";

/**
 * The end of the first run (decisions of 2026-11-07): the assistant greets the user in the main chat with
 * a model-written message. That reply is also the model check: setup finishes only if it worked, so the
 * Mac app can stay on the model screen and show why.
 */
export function finishSetup(d: { settings: Settings; chats: ChatStore; turns: TurnRunner; passcode: { isSet: boolean } }): Promise<void> {
  return serial("setup.finish", async () => {
    if (d.settings.setupDone) return;
    if (d.settings.model.status === "not_configured") throw RpcError.conflict("Connect a model first.");
    // The passcode is optional (decisions of 2026-11-12): the first run doesn't ask for one. Without it, the
    // server's own machine works as before, and other devices are asked to set one for critical changes.
    const main = d.chats.mainChatId();
    // A model the person runs, and the stable context, get how to greet with this message; a cloud one has it in its
    // instructions.
    const note = isLocal(d.settings.model.provider) || d.settings.stableContext;
    const said = d.turns.sendSystem(main, SETUP_DONE_TEXT, note ? { note: FIRST_RUN_NOTE } : {});
    // Run on this Mac: the model may still be downloading. Setup finishes now; the greeting comes once it's loaded
    // (its turn waits for the model), and nothing goes to a cloud model meanwhile.
    if (d.settings.model.provider === "mac-local") return d.settings.finishSetup();
    await d.turns.idle(main);
    const reply = d.chats.listMessages(main, { limit: 20 }).messages.find((m) => m.author === "agent" && m.id > said.id);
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
