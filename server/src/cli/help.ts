// `krewbot help`, `--help` and `-h`, for the CLI and each command (decisions of 2026-11-12, UX 16).

interface CommandHelp {
  /** One line for the list. */
  summary: string;
  /** The usage lines, and what to know. */
  usage: string[];
}

export const COMMANDS: Record<string, CommandHelp> = {
  serve: {
    summary: "run the server",
    usage: ["krewbot serve", "On a Mac the KrewBot app runs it for you; the container runs it too. A bare krewbot prints this list."],
  },
  status: { summary: "what's set up and what's missing", usage: ["krewbot status"] },
  name: {
    summary: "the assistant's name: show it, rename it, or draw another",
    usage: [
      "krewbot name                 its name",
      "krewbot name <name>          rename it (everywhere: the apps, the account page, friends)",
      "krewbot name --another       a new generated name, saved",
      "A new assistant gets a generated name; it's settings.json's assistantName.",
    ],
  },
  pair: {
    summary: "show a pairing QR and link for a new device",
    usage: [
      "krewbot pair [--valid <30m|48h|30d>]",
      "The code works once, for 5 minutes. At a terminal it waits: it says when a device pairs, and shows a new",
      "code when one expires.",
      "--valid: one code that lasts that long instead (at most 30 days), printed once, for a QR or link left with",
      "someone who pairs later. It still works once, and a device pairing by any code ends it.",
    ],
  },
  "start-fresh": {
    summary: "start the main chat fresh",
    usage: [
      "krewbot start-fresh",
      "The assistant starts over with nothing of the main chat in mind (no summary); a reply under way stops. The",
      "messages stay, in search too; memory, workers and schedules don't change. Refused while its workers run.",
    ],
  },
  devices: { summary: "list or remove paired devices", usage: ["krewbot devices list", "krewbot devices rm <id>"] },
  friends: {
    summary: "other people's assistants yours can talk to",
    usage: [
      "krewbot friends list",
      "krewbot friends invite <name>     a one-time link (24 hours) for <name>; opening it makes you friends",
      "krewbot friends add <link>        open a friend's invite",
      "krewbot friends invites           your invites nobody has opened yet",
      "krewbot friends cancel <id>       cancel one (the link stops working at once)",
      "krewbot friends rename <id> <name>",
      "krewbot friends log <id>          everything the two assistants said",
      "krewbot friends rm <id>           remove (silent; only a new invite from you undoes it)",
      "What each friend is shared: settings.json, friends.sharing.<id> (spaces, calendar, note, rules, mode).",
    ],
  },
  accounts: { summary: "list or remove mail and calendar accounts", usage: ["krewbot accounts list", "krewbot accounts rm <id>"] },
  "connect-mail": {
    summary: "connect mail (and calendars) with an app password",
    usage: [
      "krewbot connect-mail <email> --preset icloud|yahoo",
      "krewbot connect-mail <email> --imap host:993 --smtp host:465 [--caldav https://…] [--username name]",
      "It asks for the app-specific password (hidden); piped, it reads it from stdin.",
    ],
  },
  settings: {
    summary: "where settings.json is, whether it's valid, its JSON Schema",
    usage: ["krewbot settings path", "krewbot settings check", "krewbot settings schema"],
  },
  secret: {
    summary: "store a secret: the model's token or key, the Tavily key, the Composio key or the metrics token",
    usage: [
      "krewbot secret set model-token [--provider <provider>] [--model <model>]",
      "krewbot secret set tavily-key",
      "krewbot secret set composio      (your Composio project's API key: apps via Composio in Connections)",
      "krewbot secret set metrics-token (the bearer token for telemetry.metrics.url, if it needs one)",
      "krewbot secret set model-server-key (the key for localModel.url, if your model server needs one)",
      "krewbot secret set provider-key --provider <id> [--model <model>]",
      "                                 (another provider OpenCode offers, from krewbot providers: the key is",
      "                                 checked with a tiny request, OpenCode keeps it, and it becomes the model)",
      "It asks for the value (hidden); piped, it reads it from stdin. Secrets never go in settings.json.",
      "model-token uses the provider in settings.json; without one, give --provider (claude-subscription,",
      "anthropic, openai, openrouter, google), or it's told from the token's form where that's clear.",
    ],
  },
  "sign-in": {
    summary: "connect a ChatGPT plan, or another plan OpenCode signs in to, as the model (no token to paste)",
    usage: [
      "krewbot sign-in chatgpt",
      "krewbot sign-in <provider> [--method <id>]   a plan from krewbot providers (xai, github-copilot, poe…)",
      "Prints a link (and a code to enter there, or asks for the code the page shows): open the link on any device",
      "and sign in. It waits until that's done (up to 15 minutes), then the plan is the model.",
    ],
  },
  providers: {
    summary: "the other providers OpenCode can connect (plans to sign in to, API keys)",
    usage: [
      "krewbot providers [<text>]",
      "Each provider's id, name, how it connects (plan: krewbot sign-in <id>; key: krewbot secret set provider-key",
      "--provider <id>) and where to get a key. <text> keeps those whose id or name has it.",
    ],
  },
  passcode: {
    summary: "set the 4-digit passcode, or forget a forgotten one",
    usage: ["krewbot passcode set", "krewbot passcode reset", "set asks for the 4 digits (hidden); piped, it reads them from stdin."],
  },
  push: {
    summary: "push notifications to an iPhone app you build yourself, with your APNs key",
    usage: [
      "krewbot push set-key --key-id <Key ID> --team-id <Team ID> < AuthKey_XXXXXXXXXX.p8",
      "krewbot push test",
      "krewbot push off",
      "The published KrewBot iPhone app needs none of this: its notifications come through the relay.",
    ],
  },
  relay: {
    summary: "whether this assistant is on the KrewBot relay (the Mac app's and hosted ones are; others use Tailscale)",
    usage: ["krewbot relay status"],
  },
  account: {
    summary: "the KrewBot account this assistant is on (its owner, shared accounts, devices that joined through them)",
    usage: ["krewbot account status", "Its owner is set from the KrewBot Mac app (Settings → Account), never here."],
  },
  "finish-setup": { summary: "the assistant greets you in the main chat; checks the model works", usage: ["krewbot finish-setup"] },
  help: { summary: "this list, or one command's help", usage: ["krewbot help [<command>]", "krewbot <command> --help"] },
};

export const wantsHelp = (args: string[]): boolean => args.some((a) => a === "--help" || a === "-h");

/** The CLI's help, or one command's. */
export function helpText(command?: string): string {
  const c = command ? COMMANDS[command] : undefined;
  if (c) return [`krewbot ${command}: ${c.summary}`, "", ...c.usage.map((l) => `  ${l}`)].join("\n");
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  return [
    "Usage: krewbot <command> [options]",
    "",
    ...Object.entries(COMMANDS).map(([name, h]) => `  ${name.padEnd(width)}  ${h.summary}`),
    "",
    "krewbot <command> --help says more about one.",
  ].join("\n");
}
