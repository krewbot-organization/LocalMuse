import type { ChatStore } from "../chats/chat-store.ts";
import type { Services } from "../app.ts";
import { BUNDLED_LOGOS } from "../apps/logos.ts";
import { APP_MAIL, hasMail } from "../mail/accounts-api.ts";
import { RpcError } from "../core/errors.ts";
import { serial } from "../core/serial.ts";
import type { TurnRunner } from "../turns/turn-runner.ts";
import type { Settings } from "./settings.ts";

export function finishSetup(d: { settings: Settings; chats: ChatStore; turns: TurnRunner }): Promise<void> {
  return serial("setup.finish", async () => {
    const { settings, chats } = d;
    if (settings.setupDone) return;
    const { provider, status } = settings.model;
    if (!provider || status === "not_configured") throw RpcError.conflict("Connect a model first.");
    const main = chats.mainChatId();
    // This Mac can still be downloading its model. Its existing readiness UI owns that wait.
    if (provider !== "mac-local") {
      const revision = settings.modelRevision;
      const result = await d.turns.runHidden({
        chatId: main,
        passId: "setup",
        model: settings.model.model,
        timeZone: "UTC",
        systemPrompt: "This is a connection check. Reply with OK.",
        prompt: "Reply with OK.",
        onlyTools: [],
        refuse: () => "No tools during setup.",
      });
      if (revision !== settings.modelRevision) throw RpcError.conflict("The selected model changed. Try again.");
      if (!result.ok || !result.text)
        throw RpcError.conflict(result.error ? `The model didn't answer: ${result.error}` : "The model didn't answer. Try again.");

      settings.setModelStatus("ok");
    }
    const name = settings.file.value.user?.name?.trim();
    const text = `Hey${name ? " " + name : ""}! 👋 I'm ${settings.assistantName}, your personal assistant.`;
    if (!chats.findByClientId(main, "krewbot-welcome"))
      chats.addMessage(main, "agent", [{ type: "text", text }], "complete", "krewbot-welcome");
    settings.finishSetup();
  });
}

/** Only the first welcome chip opts into this response. Typed questions stay conversational. */
export function showDiscovery(s: Services, chatId: string) {
  const mailApps = s.connectors.list().filter((c) => APP_MAIL.includes(c.url));
  const hasInbox = s.accountsApi.all().some((a) => a.status === "ok" && hasMail(a)) || mailApps.some((c) => c.enabled && c.status === "ok");
  const existing = mailApps.find((c) => c.enabled);
  const offer = !hasInbox && (existing || !mailApps.length);
  const intro = "I can plan trips, book flights, and catch important emails before you miss them.";
  s.chats.addMessage(chatId, "agent", [{ type: "text", text: offer ? intro + "\n\nWant to start with your inbox?" : intro }]);
  if (!offer) return;
  // A sign-in started from Settings can be resumed here. Respect the provider already chosen.
  const needsSignIn = !s.settings.hasComposioKey && !s.connectors.composioSignedIn();
  s.chats.addMessage(
    chatId,
    "system",
    [
      {
        type: "card",
        card: "connector_request",
        connector: {
          name: existing?.name ?? "Gmail",
          url: existing?.url ?? "composio:gmail",
          logo: BUNDLED_LOGOS[existing?.url.slice("composio:".length) ?? "gmail"],
          reason: "Flag important emails for you.",
          ...(existing ? { action: "signin" as const, connectorId: existing.id } : needsSignIn ? { action: "composio" as const } : {}),
        },
      },
    ],
    "complete",
    "krewbot-inbox",
    "",
  );
}
