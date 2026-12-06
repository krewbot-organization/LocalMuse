// The checks on a migration target before the handoff (design §17): the engine starts and a model call
// works, the browser starts. Any failure keeps the old server in charge. Tailscale
// isn't checked: the devices follow through the relay (2026-11-12).
import type { Services } from "../app.ts";

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

async function check(name: string, run: () => Promise<string | undefined>): Promise<Check> {
  try {
    return { name, ok: true, detail: await run() };
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runDiagnostics(s: Services): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(
    await check("Engine and model", async () => {
      if (s.settings.model.status === "not_configured") return "No model set up yet";
      const r = await s.turns.runHidden({
        chatId: s.chats.mainChatId(),
        passId: "migration-check",
        prompt: "This is a connectivity check. Reply with just: OK",
        timeZone: "UTC",
        refuse: () => "No tools during the connectivity check",
      });
      if (!r.ok) throw new Error(r.error ?? "The model call failed");
      return `${s.settings.model.provider} replied`;
    }),
  );
  checks.push(
    await check("Browser", async () => {
      const { id } = await s.browsers.openPage(s.chats.mainChatId(), "about:blank");
      await s.browsers.close(id);
      return "started";
    }),
  );
  return checks;
}
