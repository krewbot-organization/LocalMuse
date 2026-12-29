// The stable context lists the Apple apps' everyday tools for a model the person runs: notes, reminders, contacts and
// Messages. A small model that had to find them wrote notes and lists as files and never searched Contacts.
import { expect, test } from "bun:test";
import { STABLE_CORE } from "../../src/memory/instructions.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";

test("the stable core lists Notes, Reminders, Contacts search and Messages, and every name is a real Mac tool", () => {
  const apple = [
    "mac_notes_search",
    "mac_note_read",
    "mac_note_create",
    "mac_note_edit",
    "mac_reminders_list",
    "mac_reminder_create",
    "mac_reminder_update",
    "mac_reminder_complete",
    "mac_contacts_search",
    "mac_messages_search",
    "mac_messages_chats",
    "mac_messages_read",
    "mac_message_send",
  ];
  for (const name of apple) expect(STABLE_CORE.has(name)).toBe(true);
  const any = {} as never;
  const real = new Set(macTools(any, any, any, any, any).map((t) => t.name));
  for (const name of STABLE_CORE) if (name.startsWith("mac_")) expect(real.has(name)).toBe(true);
});

// A small model that had to find them answered without them: a draft, a file on the Mac, and the calendar an event
// goes in (mac_calendar_create names one; calendar_create writes an account's main calendar).
test("the stable core lists mail_draft, Spotlight file search and the Apple Calendar create that names a calendar", () => {
  for (const name of ["mail_draft", "mac_spotlight", "mac_calendar_create"]) expect(STABLE_CORE.has(name)).toBe(true);
  const any = {} as never;
  const create = macTools(any, any, any, any, any).find((t) => t.name === "mac_calendar_create")!;
  expect(Object.keys(create.input)).toContain("calendar");
  expect(mailCalendarTools(any, any, any).some((t) => t.name === "mail_draft")).toBe(true);
});

// With mail_draft listed and mail_send not, a reply was saved as a draft; new events on the Work calendar went through
// calendar_create, and a move was a copy and a delete.
test("the stable core lists mail_send; the descriptions route drafts, named calendars, invitations and moves", () => {
  expect(STABLE_CORE.has("mail_send")).toBe(true);
  const any = {} as never;
  const tools = [...macTools(any, any, any, any, any), ...mailCalendarTools(any, any, any)];
  const about = (name: string) => tools.find((t) => t.name === name)!.description;
  expect(about("mail_draft")).toContain("only when the user asks for a draft: replies and sends use mail_send");
  expect(about("mac_calendar_create")).toContain("on the calendar named (Work, Home…");
  expect(about("mac_calendar_create")).toContain("It doesn't invite guests.");
  expect(about("calendar_create")).toContain("the account's main calendar, and invite people to it");
  expect(about("calendar_create")).toContain("For a Work or Home event with no guests, use mac_calendar_create.");
  expect(about("calendar_move")).toContain("Never copy it and delete the old one.");
});

// The instructions hand the page over with browser_show_user at the payment step; a model that had to find it carried on.
test("the stable core lists browser_show_user", () => {
  expect(STABLE_CORE.has("browser_show_user")).toBe(true);
});

// It searched mail, memory and chats for an address that was in Contacts, and said it had none.
test("Contacts search says to look there before calling an address missing", () => {
  const any = {} as never;
  const contacts = macTools(any, any, any, any, any).find((t) => t.name === "mac_contacts_search")!;
  expect(contacts.description).toContain("Look here before saying someone's address, email or phone is missing.");
});

// A tool the always-on instructions name must be at hand: on the list a model the person runs gets, or one the
// capability index says is found with find_tools. The instructions named mac_contact_add, track and space_save while
// none was listed, and a model that didn't search wrote a new number into memory instead of the contact card.
// On a small context To-do and Spaces are found, and the instructions say so where they name them.
for (const small of [false, true])
  test(`every tool the stable instructions name is listed, or covered by the capability index${small ? " (small context)" : ""}`, async () => {
    const { mkdtempSync, readdirSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { buildStableInstructions, howTo, STABLE_CORE_SMALL } = await import("../../src/memory/instructions.ts");
    const { Wiki } = await import("../../src/memory/wiki.ts");
    const core = small ? STABLE_CORE_SMALL : STABLE_CORE;
    const dir = join(import.meta.dir, "../../src/mcp/tools");
    const real = new Set<string>();
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts")))
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/\bname: "([a-z_]+)"/g)) real.add(m[1]!);
    for (const name of core) expect(real.has(name)).toBe(true);

    const root = mkdtempSync(join(tmpdir(), "lm-core-"));
    const wiki = new Wiki(join(root, "memory"), join(root, "memory.git"));
    await wiki.init();
    const texts: string[] = [];
    for (const harness of [false, true])
      for (const cua of [undefined, "ready", "unavailable"] as const)
        for (const runsOn of ["mac", "hosted", "server"] as const)
          texts.push(
            buildStableInstructions({
              assistantName: "Muse",
              wiki,
              memoryDir: root,
              workspaceDir: root,
              skillsDir: root,
              sandboxed: true,
              runsOn,
              paired: ["mac", "iphone"],
              harness,
              cua,
              friends: ["Sam"],
              smallCore: small,
            }),
          );
    // The how-tos the listed tools carry are read at every start too.
    texts.push(...[...core].map((n) => howTo(n) ?? ""));
    const all = texts.join("\n");
    const named = new Set([...all.matchAll(/\b[a-z]+(?:_[a-z]+)*\b/g)].map((m) => m[0]).filter((n) => real.has(n)));
    expect(named.size).toBeGreaterThan(5);

    // Left behind find_tools on purpose, each under the capability index's words for it (or, on a small context, the
    // instructions' own words where they name it).
    const indexed: Record<string, string> = {
      friend_ask: "friends",
      memory_forget: "forgetting memory",
      vault_list: "the vault",
      vault_request: "the vault",
      ...(small ? { track: "(find_tools finds both)", space_save: "(find_tools finds both)" } : {}),
    };
    expect(all).toContain("Tools named here that aren't in your list run with run_tool (find_tools gives their input).");
    const unlisted = [...named].filter((n) => !core.has(n) && !(n in indexed));
    expect(unlisted).toEqual([]);
    for (const [name, words] of Object.entries(indexed)) {
      expect(core.has(name)).toBe(false); // listed now: drop it from here
      expect(real.has(name)).toBe(true);
      expect(all).toContain(words);
    }
    for (const name of ["mac_contact_add", "mac_contact_update", "mac_calendar_update", "browser_select", "browser_login"])
      expect(core.has(name)).toBe(true);
    if (!small) for (const name of ["track", "space_save"]) expect(core.has(name)).toBe(true);
    else expect(all).not.toContain("for longer notes. No file");
  });
