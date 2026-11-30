import type { Platform } from "../protocol/models.ts";

/** What the server knows about where the assistant runs and where the user talks to it from. */
export interface SetupFacts {
  /** Where the assistant runs: the user's Mac, a machine KrewBot hosts for them, or a server of their own. */
  runsOn: "mac" | "hosted" | "server";
  /** The platforms of the paired devices (the host Mac included). */
  paired: Platform[];
  /** The platform of the device the user last wrote from, when known. */
  writingFrom?: Platform;
}

const NAMES: Record<Platform, string> = { mac: "Mac", iphone: "iPhone", cli: "terminal" };

/** The device the user is on now: the one they last wrote from, else the only kind of app they have. */
function current(f: SetupFacts): Platform | undefined {
  if (f.writingFrom) return f.writingFrom;
  const apps = [...new Set(f.paired.filter((p) => p !== "cli"))];
  return apps.length === 1 ? apps[0] : undefined;
}

/**
 * The opening line on where the user talks from (it used to say "their Mac and iPhone" for everyone, so a
 * hosted assistant talking to an iPhone told the user they were on a Mac at home).
 */
export function devicesLine(f: SetupFacts): string {
  const apps = (["mac", "iphone"] as const).filter((p) => f.paired.includes(p)).map((p) => NAMES[p]);
  const from = apps.length ? `their ${apps.join(" and ")}` : "the KrewBot app";
  const now = current(f);
  return `they talk to you from ${from}${now ? ` (right now from their ${NAMES[now]})` : ""}.`;
}

/**
 * Whether the user has a Mac for what only the Mac app does (the mac_* tools, a cookie import from their
 * browsers): the assistant runs on it, or one is paired. A hosted assistant with only an iPhone has none.
 */
export function hasMac(f: Pick<SetupFacts, "runsOn" | "paired">): boolean {
  return f.runsOn === "mac" || f.paired.includes("mac");
}

/** Whether the guided setup offers to pair an iPhone. */
export function offersIphone(f: SetupFacts): boolean {
  if (f.paired.includes("iphone") || current(f) === "iphone") return false;
  // Hosted, devices are added with Add device on a paired Mac (through the relay): the card works only there.
  if (f.runsOn === "hosted") return f.paired.includes("mac") && current(f) === "mac";
  return true;
}

/**
 * The guided setup's steps for this assistant (the krewbot-setup skill walks through them): only those that
 * apply here, worded for where it runs and the device the user is on.
 */
export function setupSteps(f: SetupFacts): string[] {
  const steps: string[] = [
    `**Mail and calendar.** "Want me to keep an eye on your mail and calendar?" If yes, ask which:
   Gmail, Google Calendar, Outlook, or another mail service (iCloud, Yahoo, …). Connect only what they
   name: Gmail, Google Calendar and Outlook with \`connector_request\` by name (through Composio); others
   with \`offer_setup\` with \`connection\` and \`["imap"]\` with \`provider\` \`icloud\`, \`yahoo\` or \`other\`. When
   Gmail is connected and they didn't name Google Calendar, ask once whether they want it too, and
   request it only on a yes. A "[KrewBot] … connected" notice isn't their answer: wait for theirs.
   A second account of the same service, only when they ask: Gmail, Google Calendar and Outlook with
   \`connector_request\` and \`another_account\`; another mail service in Settings → Connections (Add account).`,
  ];
  if (offersIphone(f)) {
    steps.push(`**iPhone.** "Do you want me on your iPhone too?" → \`offer_setup\` with \`iphone\`. Then, only when krewbot_status
   shows no passcode: "Want a 4-digit passcode? It locks the app on your iPhone." → \`offer_setup\` with \`passcode\`. (It's optional: a no is fine.)`);
  }
  if (f.runsOn === "mac") {
    steps.push(`**Messages.** "Should I be able to read and send your iMessages?" → \`mac_request_access\`.`);
  }
  steps.push(`**Web search.** Only when krewbot_status shows no web search service (a Claude subscription and most
   API keys have one built in): "Want me to be able to search the web?" → \`offer_setup\` with \`web_search\`.`);
  if (f.runsOn !== "hosted") {
    steps.push(`**Tailscale (optional).** Away from home, devices reach you through the KrewBot relay, which the
   server joins when the first device is added. Only if the user says they use Tailscale: "Want me on
   your tailnet too?" → \`offer_setup\` with \`tailscale\`.`);
  }
  return steps;
}

/** The system prompt's "Setup steps" section: the facts the steps rest on, then the steps in order. */
export function setupSection(f: SetupFacts): string {
  const now = current(f);
  const where =
    f.runsOn === "hosted"
      ? `You run in the KrewBot cloud, not on the user's computer: never say you run at home or on their Mac, or that a computer of theirs must stay on for you to keep running.${now ? ` They're on their ${NAMES[now]}.` : ""}`
      : now
        ? `They're on their ${NAMES[now]}.`
        : "";
  const steps = setupSteps(f)
    .map((s, i) => `${i + 1}. ${s}`)
    .join("\n");
  return `## Setup steps
The krewbot-setup skill's steps for this assistant, in order (what doesn't apply here is already left out:
don't offer anything else from it).${where ? `\n${where}` : ""}
${steps}`;
}
