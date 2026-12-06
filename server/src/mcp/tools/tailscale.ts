import type { ChatStore } from "../../chats/chat-store.ts";
import type { TailscaleControl } from "../../tailscale/tailscale.ts";
import { defineTool } from "../endpoint.ts";

/**
 * Tailscale tools for the agent (design §4). The agent only ever sees "connected as … / not connected";
 * sign-in happens on a secure card in the apps, whose contents go straight to the server.
 */
export function tailscaleTools(tailscale: TailscaleControl, chats: ChatStore) {
  return [
    defineTool({
      name: "tailscale_status",
      title: "Tailscale status",
      description:
        "Whether KrewBot is reachable over the user's own tailnet, and under which name. Optional: devices reach KrewBot away from home through the KrewBot relay without it.",
      input: {},
      readOnly: true,
      handler: () => ({ text: describe(tailscale.state()) }),
    }),
    defineTool({
      name: "tailscale_sign_in",
      title: "Start Tailscale sign-in",
      description:
        "Show the user a secure Tailscale sign-in card in this chat (a sign-in link, or a field for an auth key), for reaching KrewBot over their own tailnet; signing in turns the built-in Tailscale on. You never see the link or the key; you'll only learn whether it worked by calling tailscale_status later.",
      input: {},
      handler: (ctx) => {
        if (tailscale.state().state === "running") return { text: describe(tailscale.state()) };
        // Off because it's turned off (not unavailable): the card turns it on.
        if (tailscale.state().state === "off" && tailscale.state().enabled !== false)
          return { text: describe(tailscale.state()), isError: true };
        chats.addMessage(ctx.chatId, "system", [{ type: "card", card: "tailscale_signin" }]);
        return { text: "A sign-in card is now showing in the chat. Ask the user to complete it." };
      },
    }),
  ];
}

function describe(s: ReturnType<TailscaleControl["state"]>): string {
  switch (s.state) {
    case "running":
      return s.via === "system"
        ? `Connected through the Tailscale app on this machine (${s.address}); KrewBot's own node isn't needed.`
        : `Connected as ${s.dnsName}.`;
    case "needs_login":
      return "Not connected: Tailscale needs the user to sign in.";
    case "starting":
      return "Tailscale is starting.";
    case "off":
      return s.enabled === false
        ? "The built-in Tailscale is turned off (settings.json tailscale.enabled); devices reach KrewBot away from home through the relay."
        : `Tailscale is off${s.error ? ` (${s.error})` : ""}.`;
    case "error":
      return `Tailscale has a problem: ${s.error ?? "unknown"}.`;
  }
}
