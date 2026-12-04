/**
 * Which app actions ask before they run (design §15, I2): deleting or removing, sending or messaging, posting
 * or publishing, sharing, inviting or changing permissions, giving out keys, paying, purchasing or refunding,
 * deploying, merging or pushing, and running code or queries. Reads and ordinary changes (creating, editing,
 * labelling, moving) run. Classified from the action's name and its hints, and at call time from its input
 * (other people on it); anything unclassified asks.
 */

/** What the action's maker says about it (MCP annotations, Composio's tags). */
export interface ActionHints {
  readOnly?: boolean;
  /** Only when the maker says so explicitly (MCP's default for an unmarked tool is "destructive"). */
  destructive?: boolean;
  /** The app is a code host (GitHub, GitLab): changes to code, refs and branch protection ask too (#22). */
  codeHost?: boolean;
}

export type ActionKind = "read" | "change" | "consequential";

const set = (s: string) => new Set(s.split(" "));

const READ = set(
  "get list search find read fetch query describe retrieve count check view show lookup look browse download export preview peek watch poll whoami me info status inspect",
);
const CHANGE = set(
  "create add new update edit modify set rename move copy duplicate label tag untag unlabel star unstar mark flag pin unpin upload insert append patch archive unarchive restore draft save write put assign unassign close reopen open complete start stop pause resume enable disable sort reorder format convert generate summarize translate schedule reschedule upsert replace attach detach link unlink import sync refresh",
);
/** Verbs that ask wherever they are in the name ("schedule_send", "move_to_trash", "create_a_release"). */
const CONSEQUENTIAL = set(
  "delete del remove destroy purge erase trash wipe drop send reply forward notify broadcast publish tweet share unshare invite grant revoke transfer pay payout purchase buy checkout charge refund subscribe unsubscribe deploy merge push release promote rollback revert approve commit",
);
/** Verbs that are also nouns: they ask as the action's verb, and as what a change makes ("create_post"). */
const SEEN_BY_OTHERS = set("email emails mail message messages msg dm sms call post posts comment comments reply replies tweet");
/** What it touches: who gets in, keys, money, what goes live. Asks wherever it is in the name. */
const ACCESS_OR_MONEY = set(
  "permission permissions access collaborator collaborators member members membership invite invitation invitations sharing shared public role roles admin owner ownership key keys token tokens secret secrets ssh webhook webhooks password credential credentials account payment payments payout refund order transfer transfers charge charges subscription subscriptions invoice deployment deployments",
);
/** Says nothing about what happens: runs code, queries or workflows. Always asks. */
const VAGUE = set("execute exec run trigger invoke dispatch eval sql bash shell command script code workbench");
/** On a code host: what holds code or guards it (a file write is a commit, a ref move is a push). */
const CODE = set(
  "file files content contents commit commits ref refs reference references branch branches tag tags tree trees blob blobs protection protected ruleset rulesets visibility",
);
const CODE_HOSTS = new Set(["github", "gitlab"]);
const PREPOSITIONS = set("to from on in into for of with by at onto");
const DRAFT = set("draft drafts");

/** The name's words, lower case: `GMAIL_SEND_EMAIL`, `sendMessage`, `issues.create` → gmail send email… */
export function words(name: string): string[] {
  const w = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // "LINKED_IN" is a name, not "linked" + the preposition "in".
  return w.flatMap((x, i) => (x === "linked" && w[i + 1] === "in" ? ["linkedin"] : x === "in" && w[i - 1] === "linked" ? [] : [x]));
}

export function classify(name: string, hints: ActionHints = {}): ActionKind {
  const w = words(name);
  // The first verb in the name says what it does (an app's own prefix comes before it).
  const at = w.findIndex((x) => READ.has(x) || CHANGE.has(x) || CONSEQUENTIAL.has(x) || SEEN_BY_OTHERS.has(x));
  const verb = at < 0 ? undefined : w[at];
  // "execute_query", "run_sql", "trigger_workflow": unless a read verb comes first ("get_workflow_run").
  const vague = w.findIndex((x) => VAGUE.has(x));
  if (vague >= 0 && !(verb && READ.has(verb) && at < vague)) return "consequential";
  // "d1_database_query": a query against a database can change it.
  if (w.includes("query") && w.some((x) => x === "database" || x === "db" || x === "d1")) return "consequential";
  if (verb && READ.has(verb)) return "read";
  if (verb && (CONSEQUENTIAL.has(verb) || SEEN_BY_OTHERS.has(verb))) return "consequential";
  const rest = at < 0 ? w : w.slice(at + 1);
  // "create_a_release", "move_to_trash", "schedule_send": a consequential verb anywhere after the first.
  if (rest.some((x) => CONSEQUENTIAL.has(x))) return "consequential";
  // "create_api_key", "add_user_to_team", "create_transfer": who gets in, keys, money, wherever named.
  if (w.some((x) => ACCESS_OR_MONEY.has(x)) || hasTeam(w)) return "consequential";
  // What it makes: the words before "to", "on"… ("add_label_to_email" changes a label, "create_comment" posts).
  const end = rest.findIndex((x) => PREPOSITIONS.has(x));
  const object = end < 0 ? rest : rest.slice(0, end);
  if (object.some((x) => SEEN_BY_OTHERS.has(x)) && !w.some((x) => DRAFT.has(x))) return "consequential";
  // An explicit "destructive" from the maker (Composio's tag; B6) makes a change ask.
  if (hints.destructive) return "consequential";
  // "create_or_update_file_contents", "update_a_reference", "update_branch_protection" on GitHub (#22).
  if (hints.codeHost && rest.some((x) => CODE.has(x))) return "consequential";
  if (verb) return "change";
  // No verb we know: the maker's read-only hint decides, else it asks.
  if (hints.readOnly) return "read";
  return "consequential";
}

/** Adding someone to a team, group or workspace is giving access. */
function hasTeam(w: string[]): boolean {
  return (
    w.some((x) => x === "team" || x === "group" || x === "workspace" || x === "org" || x === "organization") &&
    w.some((x) => x === "user" || x === "users" || x === "person" || x === "people" || x === "add" || x === "member")
  );
}

/** Whether a Composio toolkit is a code host (GitHub, GitLab). */
export const isCodeHost = (toolkit: string | null | undefined) => CODE_HOSTS.has((toolkit ?? "").toLowerCase());

/** A CI workflow's path: writing one runs code with the repository's secrets. */
const WORKFLOW = /(^|\/)(\.github\/workflows(\/|$)|\.gitlab-ci\.ya?ml$)/i;

/**
 * On a code host, a call that writes a CI workflow or makes something public: asks every time, and the card
 * offers no Always (#22, UX item 9). A path anywhere in the input counts (one file, a tree, a push of several).
 */
export function exposesCode(name: string, args: Record<string, unknown>): boolean {
  const w = words(name);
  if (READ.has(w.find((x) => READ.has(x) || CHANGE.has(x) || CONSEQUENTIAL.has(x)) ?? "")) return false;
  const workflow = (v: unknown, depth = 0): boolean => {
    if (typeof v === "string") return /^\S+$/.test(v) && WORKFLOW.test(v);
    if (depth > 6 || !v || typeof v !== "object") return false;
    return Object.entries(v).some(([k, x]) => workflow(k) || workflow(x, depth + 1));
  };
  if (workflow(args)) return true;
  const visibility = typeof args.visibility === "string" ? args.visibility.toLowerCase() : undefined;
  if (args.public === true || args.public === "true" || args.private === false || args.private === "false" || visibility === "public")
    return true;
  // A new GitHub repository is public unless it says otherwise.
  const newRepo = w.includes("create") && w.some((x) => x === "repository" || x === "repo");
  return newRepo && args.private !== true && args.private !== "true" && visibility !== "private" && visibility !== "internal";
}

/** Whether an action runs without asking when the user hasn't chosen (askEveryChange: only reads run). */
export function runsByDefault(name: string, hints: ActionHints, askEveryChange = false): boolean {
  const kind = classify(name, hints);
  return kind === "read" || (kind === "change" && !askEveryChange);
}

/** Input fields that bring in other people: a calendar event with guests sends them invitations. */
const OTHERS =
  /^(to|cc|bcc|recipients?|recipient_emails?|attendees?|guests?|invitees?|participants?|members?|emails?|send_?updates|notify(_\w+)?|share_with|shared_with)$/i;

/** Whether a call's input involves other people (an action that otherwise runs by default asks then). */
export function involvesOthers(args: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(args)) {
    if (!OTHERS.test(k)) continue;
    if (v === undefined || v === null || v === false || v === "" || v === "none") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    return true;
  }
  return false;
}

/** Verbs that put something in front of other people. */
const REACHES = set("send reply forward notify broadcast publish tweet share sharing invite post");

/**
 * Whether an app action reaches other people: sends, posts, replies, invites, shares, or has recipients
 * (decision 3 of 2026-11-15: Always for it shows the messages warning). A draft doesn't.
 */
export function reachesPeople(name: string, args: Record<string, unknown> = {}): boolean {
  if (involvesOthers(args)) return true;
  const w = words(name);
  return !w.some((x) => DRAFT.has(x)) && w.some((x) => REACHES.has(x));
}
