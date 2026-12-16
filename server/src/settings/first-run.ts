import type { ChatStore } from "../chats/chat-store.ts";
import { RpcError } from "../core/errors.ts";
import { serial } from "../core/serial.ts";
import { PROVIDERS } from "../runtime/providers.ts";
import type { TurnRunner } from "../turns/turn-runner.ts";
import type { Settings } from "./settings.ts";

export function finishSetup(d: { settings: Settings; chats: ChatStore; turns: TurnRunner }): Promise<void> {
  return serial("setup.finish", async () => {
    const { settings, chats } = d;
    if (settings.setupDone) return;
    const { provider, status, model } = settings.model;
    if (!provider || status === "not_configured") throw RpcError.conflict("Connect a model first.");
    const main = chats.mainChatId();
    // This Mac can still be downloading its model. Its existing readiness UI owns that wait.
    if (provider !== "mac-local") {
      const result = await d.turns.runHidden({
        chatId: main,
        passId: "setup",
        timeZone: "UTC",
        systemPrompt: "This is a connection check. Reply with OK.",
        prompt: "Reply with OK.",
        onlyTools: [],
        refuse: () => "No tools during setup.",
      });
      if (!result.ok || !result.text)
        throw RpcError.conflict(
          `The model didn't answer: ${result.error ?? "no reply"}.${PROVIDERS[provider]?.keyless ? " Try again in a minute." : " Check the key and try again."}`,
        );
      if (settings.model.provider !== provider || settings.model.model !== model)
        throw RpcError.conflict("The selected model changed. Try again.");
      settings.setModelStatus("ok");
    }
    const name = settings.file.value.user?.name?.trim();
    const text = `Hey${name ? " " + name : ""}! 👋 I'm ${settings.assistantName}, your personal assistant.`;
    if (!chats.findByClientId(main, "krewbot-welcome"))
      chats.addMessage(main, "agent", [{ type: "text", text }], "complete", "krewbot-welcome");
    settings.finishSetup();
  });
}
