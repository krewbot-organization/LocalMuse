// A browser or password manager may fill a saved login while the agent drives the person's Mac (Computer use): what's
// in a field never reaches the model, and page code, scripts and checks on a field's value are refused while a
// sign-in is on screen. Rows are in Cua Driver's own shapes (0.73.7: `- [N] Role "title" = "value" (description)
// [actions=[…]]`, nothing escaped).
import { expect, test } from "bun:test";
import { kvGet, openDatabase } from "../../src/db/database.ts";
import { CuaDriver } from "../../src/mac/cua.ts";
import {
  HIDDEN,
  PAGE_CODE_REFUSED,
  QUERY_REFUSED,
  SCRIPT_REFUSED,
  SIGN_IN_HOLD_MS,
  VALUE_CHECK_REFUSED,
  maskSecrets,
  refusal,
} from "../../src/mac/cua-secrets.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import { until } from "../support/wait.ts";

const SECRETS = ["hunter2", "mara@example.test", "geheim", "leak", "4417", "second"];
const clean = (text: string) => SECRETS.filter((s) => text.includes(s));

test("desktop outline: field values hidden, the label and the row's index kept; a Chrome password field is a sign-in", () => {
  const { text, signIn } = maskSecrets(
    [
      "window_id=7 pid=42 snapshot_id=s1",
      '- [1] AXTextField = "mara@example.test" (Email) [actions=[press]]',
      '- [2] AXTextField = "hunter2" (Password) [actions=[press]]',
      '- [3] AXButton "Sign in" [actions=[press]]',
      '- AXStaticText = "Welcome back"',
      '- [4] AXTextArea = "Dear Anna, the meeting moved to Friday." (Notes) [actions=[press]]',
    ].join("\n"),
  );
  expect(text).toContain("Dear Anna, the meeting moved to Friday.");
  expect(signIn).toBe(true);
  expect(clean(text)).toEqual([]);
  expect(text).toContain(`- [2] AXTextField = "${HIDDEN}" (Password) [actions=[press]]`);
  expect(text).toContain('- [3] AXButton "Sign in" [actions=[press]]');
  expect(text).toContain('- AXStaticText = "Welcome back"');
});

test("values with quotes, a trailing backslash, line breaks or a fake tail don't run past the mask", () => {
  const rows = [
    '- [3] AXTextField "Email" = "a"leak@x.com" (Email) [actions=[press]]',
    '- [4] AXTextField "Password" = "hunt\\" (Password) [actions=[press]]',
    '- [5] AXComboBox "To" = "first\nsecondleak" (To) [actions=[press]]',
    '- [6] AXTextField = "hunter2 (Password) [actions=[press]]" (Password) [actions=[press]]',
    '- [7] AXTextField = "geheim) (x"',
  ];
  for (const row of rows) {
    const { text } = maskSecrets(row);
    expect(clean(text)).toEqual([]);
    expect(text).toContain(HIDDEN);
  }
  expect(maskSecrets(rows[2]!).text).toBe(`- [5] AXComboBox "To" = "${HIDDEN}" (To) [actions=[press]]`);
});

test("a group or a static text labelled as a secret hides what's inside it", () => {
  const { text, signIn } = maskSecrets(
    [
      '- [9] AXGroup "password" [actions=[press]]',
      '  - AXStaticText = "hunter2"',
      '- AXStaticText "PIN" = "4417"',
      '- AXStaticText = "after"',
    ].join("\n"),
  );
  expect(clean(text)).toEqual([]);
  expect(text).toContain('- AXStaticText = "after"');
  expect(signIn).toBe(true);
});

test("the browser's own address bar keeps its address (the agent checks it before signing in)", () => {
  const bar = '- [2] AXTextField "Address and search bar" = "https://accounts.google.com/signin" [actions=[press]]';
  expect(maskSecrets(bar).text).toBe(bar);
  // Not an address: hidden.
  expect(maskSecrets('- [2] AXTextField "Address and search bar" = "hunter2 my secret" [actions=[press]]').text).not.toContain("hunter2");
});

test("page outline rows: text box values hidden, a password label is a sign-in; a postcode is hidden, no sign-in", () => {
  const { text, signIn } = maskSecrets(
    ['- heading "Your trips"', '- textbox "Passwort": geheim [focusable=true]', "- StaticText: Booking 12345, Rome"].join("\n"),
  );
  expect(clean(text)).toEqual([]);
  expect(text).toContain(`- textbox "Passwort": ${HIDDEN} [focusable=true]`);
  expect(text).toContain("Booking 12345, Rome");
  expect(signIn).toBe(true);
  const post = maskSecrets('- textbox "Postal code": 80331 [focusable=true]');
  expect(post.text).not.toContain("80331");
  expect(post.signIn).toBe(false);
});

test("JSON the driver echoes, also escaped inside a string: values and typed text hidden; a password type is a sign-in", () => {
  const r = maskSecrets(
    JSON.stringify({ readback: { value: "hunter2", innerText: "Sign in" }, typed: "geheim", field: { type: "password" } }),
  );
  expect(clean(r.text)).toEqual([]);
  expect(r.text).toContain('"innerText":"Sign in"');
  expect(r.signIn).toBe(true);
  const nested = maskSecrets(JSON.stringify({ result: JSON.stringify([{ type: "password", value: "hunter2" }]) }));
  expect(clean(nested.text)).toEqual([]);
  expect(nested.signIn).toBe(true);
});

test("refusals: scripts always; page code and value checks during a sign-in; value checks on a secret field always", () => {
  expect(refusal("run_script", { script: "1" }, false)).toBe(SCRIPT_REFUSED);
  expect(refusal("page", { action: "get_text" }, false)).toBeUndefined();
  expect(refusal("page", { action: "get_text" }, true)).toBe(PAGE_CODE_REFUSED);
  const check = { steps: [{ tool: "click" }], expect: [{ role: "AXTextField", name: "Email", value_contains: "a" }] };
  expect(refusal("run_steps", check, false)).toBeUndefined();
  expect(refusal("run_steps", check, true)).toBe(VALUE_CHECK_REFUSED);
  expect(refusal("verify_state", { name: "Password", value_equals: "x" }, false)).toBe(VALUE_CHECK_REFUSED);
  // Setting a value (the agent's own typing) isn't a check.
  expect(refusal("set_value", { value: "Rome" }, true)).toBeUndefined();
});

type Reply = (tool: string, input: Record<string, unknown>) => string;

function setup(replies: Record<string, string | Reply>) {
  const db = openDatabase(":memory:");
  const mac = new MacBridge(1000);
  const ran: string[] = [];
  const clock = { now: Date.now() };
  const driver = new CuaDriver(mac, db, {
    now: () => clock.now,
    hold: () => () => {},
    known: () => true,
    label: (id) => id,
    owner: () => true,
    signal: () => undefined,
    untrusted: () => {},
    timeZone: () => "UTC",
    resume: () => {},
  });
  const tools = ["get_window_state", "click", "page", "run_steps", "run_script", "set_value"];
  mac.register(
    "A",
    ["mac_cua"],
    (e) => {
      if (e.type !== "mac.call") return;
      const { op, tool, input } = e.args as { op: string; tool: string; input: Record<string, unknown> };
      if (op === "run") ran.push(tool);
      const reply = replies[tool];
      const text =
        op === "list"
          ? JSON.stringify(tools.map((name) => ({ name, inputSchema: { type: "object", properties: { session: { type: "string" } } } })))
          : op === "claim"
            ? "ready"
            : typeof reply === "function"
              ? reply(tool, input)
              : (reply ?? tool);
      mac.result("A", e.callId, { text, isError: tool === "click" && text.includes("error") });
    },
    false,
    "",
    "A",
  );
  driver.start();
  const ctx = () => ({ chatId: "c", timeZone: "UTC", turnId: "t", ownerTurn: true, desktopSignal: new AbortController().signal });
  return { driver, ctx, ran, clock, db, close: async () => (await driver.stop(), db.close()) };
}

// A browser (pid 42) showing a site's sign-in with a saved login filled, then its bookings; Notes (pid 9) beside it.
const LOGIN =
  'window_id=7 pid=42\n- [1] AXTextField "Address and search bar" = "https://www.example.test/login" [actions=[press]]\n- [2] AXTextField = "mara@example.test" (Email) [actions=[press]]\n- [3] AXTextField = "hunter2" (Password) [actions=[press]]\n- [4] AXButton "Sign in" [actions=[press]]';
const BOOKINGS =
  'window_id=7 pid=42\n- [1] AXTextField "Address and search bar" = "https://www.example.test/bookings" [actions=[press]]\n- [2] AXHeading "My bookings"\n- [3] AXTable "Bookings"\n  - AXStaticText = "Hotel Roma, 3–6 March"\n  - AXStaticText = "Flight to Rome, 3 March"';
const NOTES = 'window_id=3 pid=9\n- [1] AXTextArea = "Packing list: charger" (Notes) [actions=[press]]';

test("through the driver: sign in, open the bookings, read the table; the hold is that browser's and ends with the sign-in", async () => {
  let screen = LOGIN;
  const s = setup({
    get_window_state: (_t, input) => {
      const text = input.pid === 9 ? NOTES : screen;
      const q = typeof input.query === "string" ? input.query.toLowerCase() : "";
      return q
        ? text
            .split("\n")
            .filter((l, i) => i === 0 || l.toLowerCase().includes(q))
            .join("\n")
        : text;
    },
    click: () => ((screen = BOOKINGS), "clicked Sign in"),
    set_value: "set",
    run_steps: "steps ran",
    page: (_t, input) =>
      input.pid === 42 ? (screen === BOOKINGS ? "Hotel Roma, 3–6 March; Flight to Rome, 3 March" : "Email Password Sign in") : "notes text",
  });
  try {
    await until("tools", () => s.driver.list().length > 0);
    expect(s.driver.list().map((t) => t.name)).not.toContain("cua_run_script");
    const turn = s.ctx();
    const call = (name: string, args: Record<string, unknown>) => s.driver.call(turn, name, args);
    // The sign-in page: nothing filled reaches the model; the site's address does.
    const login = await call("cua_get_window_state", { pid: 42, window_id: 7 });
    expect(clean(login.text)).toEqual([]);
    expect(login.text).toContain("https://www.example.test/login");
    // During it, in that browser: page code and filtered reads refused; filling and clicking work.
    expect(await call("cua_page", { pid: 42, window_id: 7, action: "get_text" })).toEqual({ text: PAGE_CODE_REFUSED, isError: true });
    expect(await call("cua_get_window_state", { pid: 42, window_id: 7, query: "hu" })).toEqual({ text: QUERY_REFUSED, isError: true });
    const fill = { steps: [{ tool: "set_value", args: { element_token: "t2", value: "mara@example.test" } }] };
    expect((await call("cua_run_steps", fill)).text).toBe("steps ran");
    // Other apps are untouched: a filtered read and page code in Notes run.
    expect((await call("cua_get_window_state", { pid: 9, window_id: 3, query: "packing" })).text).toContain("Packing list");
    expect((await call("cua_page", { pid: 9, window_id: 3, action: "get_text" })).text).toBe("notes text");
    // Sign in: the click lands; the next full read shows the bookings and ends the hold at once.
    expect((await call("cua_click", { pid: 42, window_id: 7, element_index: 4 })).isError).toBeFalsy();
    const bookings = await call("cua_get_window_state", { pid: 42, window_id: 7 });
    expect(bookings.text).toContain("Hotel Roma, 3–6 March");
    expect(bookings.text).toContain("https://www.example.test/bookings");
    expect(JSON.parse(kvGet(s.db, "desktop.signin.v2") || "{}")).toEqual({});
    expect((await call("cua_get_window_state", { pid: 42, window_id: 7, query: "rome" })).text).toContain("Flight to Rome, 3 March");
    expect((await call("cua_page", { pid: 42, window_id: 7, action: "get_text" })).text).toContain("Hotel Roma");
  } finally {
    await s.close();
  }
});

test("through the driver: a sign-in left on screen holds across turns, at most half an hour", async () => {
  const s = setup({ get_window_state: LOGIN, page: "page ran" });
  try {
    await until("tools", () => s.driver.list().length > 0);
    const turn1 = s.ctx();
    await s.driver.call(turn1, "cua_get_window_state", { pid: 42, window_id: 7 });
    s.driver.end("c", turn1.desktopSignal);
    const turn2 = s.ctx();
    expect(await s.driver.call(turn2, "cua_page", { pid: 42, window_id: 7 })).toEqual({ text: PAGE_CODE_REFUSED, isError: true });
    s.clock.now += SIGN_IN_HOLD_MS + 1;
    expect((await s.driver.call(turn2, "cua_page", { pid: 42, window_id: 7 })).text).toBe("page ran");
  } finally {
    await s.close();
  }
});

test("through the driver: an error's text is masked too", async () => {
  const s = setup({ click: 'error: no change; field is - [2] AXTextField = "hunter2" (Password) [actions=[press]]' });
  try {
    await until("tools", () => s.driver.list().length > 0);
    const r = await s.driver.call(s.ctx(), "cua_click", {});
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("hunter2");
  } finally {
    await s.close();
  }
});

test("second review: multi-line values, labels beside a value, fake tails and odd JSON don't leak", () => {
  const leaks = [
    '- [5] AXTextField = "first\n- leak1" (Email) [actions=[press]]',
    '- [5] AXTextField = "first\nNote: leak2" (Email) [actions=[press]]',
    '- [5] AXTextField = "first\n{leak3" (Email) [actions=[press]]',
    '- [5] AXTextField "Password" = "para1\n\nleak4 para3" [actions=[press]]',
    '- [6] AXTextField = "p1 [id=leak5" (Password) [actions=[press]]',
    '- [6] AXTextField = "x (leak6) [help=y" [actions=[press]]',
    '- [7] AXStaticText = "Password"\n- [8] AXStaticText = "leak7"',
    '  - [7] AXStaticText "password"\n  - [8] AXStaticText = "leak8"',
    '- [9] AXStaticText = "leak9" (Password)',
    JSON.stringify({ value: 445566, current_value: "leak12" }),
    'set_value failed on AXTextField (Password): readback "leak17"',
  ];
  for (const row of leaks) {
    const { text } = maskSecrets(row);
    expect([row, text.match(/leak\d+|445566/)?.[0]]).toEqual([row, undefined]);
  }
  for (const row of [leaks[6]!, leaks[7]!, leaks[8]!]) expect(maskSecrets(row).signIn).toBe(true);
  // An address keeps its site and path, never its query or fragment (reset links, codes).
  const bar = maskSecrets(
    '- [6] AXTextField "Address and search bar" = "accounts.example.com/reset?token=leak10&code=123456" [actions=[press]]',
  );
  expect(bar.text).toContain('= "accounts.example.com/reset"');
  expect(bar.text).not.toContain("leak10");
  // A heading about passwords isn't a sign-in.
  expect(maskSecrets('- [17] AXHeading "Password reset"').signIn).toBe(false);
});

test("second review: a filtered read is refused during a sign-in; ordinary form filling isn't", () => {
  expect(refusal("get_window_state", { pid: 1, window_id: 2, query: "hu|xy" }, true)).toBe(QUERY_REFUSED);
  expect(refusal("get_window_state", { pid: 1, window_id: 2, query: "Sign in" }, false)).toBeUndefined();
  // Filling a login form in one batch, typing text that says "page", a promo code: all allowed.
  const fill = {
    steps: [
      { tool: "set_value", args: { element_token: "t1", value: "mara@example.test" } },
      { tool: "type_text", args: { text: "next page" } },
    ],
  };
  expect(refusal("run_steps", fill, true)).toBeUndefined();
  expect(refusal("set_value", { element_token: "t2", value: "SAVE10", name: "Promo code" }, false)).toBeUndefined();
  expect(refusal("verify_state", { name: "Zip code", value_equals: "80331" }, false)).toBeUndefined();
  expect(refusal("run_steps", { steps: [{ tool: "page", args: { action: "get_text" } }] }, true)).toBe(PAGE_CODE_REFUSED);
});

test("third review: a row that can't be closed doesn't show the field it swallowed; ordinary rows aren't lost", () => {
  for (const row of [
    '- [3] AXCheckBox = "1" (Remember me (30 days)) [actions=[press]]\n- [5] AXTextField "Password" = "leak1" [actions=[press]]',
    '- [3] AXStaticText = "Terms" [help="Read the "terms" first"]\n- [4] AXTextField = "leak2" (Email) [actions=[press]]',
    '- [2] AXStaticText = "Hello" [id=welcome text]\n- [4] AXTextField = "leak3" (Card number) [actions=[press]]',
    '- [3] AXStaticText = "x" (a "quoted" (b) desc\n- [4] AXTextField = "leak4" (Email) [actions=[press]]',
  ])
    expect([row, maskSecrets(row).text.match(/leak\d/)?.[0]]).toEqual([row, undefined]);
  // A description with parentheses closes its row: the button after it stays.
  expect(
    maskSecrets('- [2] AXTextField = "a@x.com" (Email (work)) [actions=[press]]\n- [3] AXButton "Sign in" [actions=[press]]').text,
  ).toContain('- [3] AXButton "Sign in"');
});

test("third review: mentions of a password aren't a sign-in; page text in JSON stays", () => {
  for (const row of [
    '- [12] AXStaticText = "Passwords"',
    '- [5] AXStaticText = "Forgot password?"',
    '- [5] AXStaticText = "Use a passkey or PIN?"',
  ])
    expect([row, maskSecrets(row).signIn]).toEqual([row, false]);
  expect(maskSecrets('- [5] AXStaticText = "Forgot password?"\n- [6] AXPopUpButton = "English"').text).toContain('"English"');
  expect(maskSecrets(JSON.stringify({ text: "Inbox (3)" })).text).toContain("Inbox (3)");
});

test("third review: during a sign-in, text checks, label checks and nested queries are refused; typing isn't", () => {
  const click = { tool: "click", args: { element_index: 4 } };
  expect(refusal("run_steps", { steps: [{ ...click, expect: [{ text: "48" }] }] }, true)).toBe(VALUE_CHECK_REFUSED);
  expect(refusal("run_steps", { steps: [click], observe: { query: "48" } }, true)).toBe(QUERY_REFUSED);
  expect(refusal("run_steps", { steps: [click, { tool: "get_window_state", args: { query: "48" } }] }, true)).toBe(QUERY_REFUSED);
  expect(refusal("verify_state", { label_contains: "48" }, true)).toBe(VALUE_CHECK_REFUSED);
  expect(refusal("run_steps", { steps: [{ tool: "type_text", args: { text: "Rome" } }] }, true)).toBeUndefined();
  expect(refusal("run_steps", { steps: [{ ...click, expect: [{ text: "Bookings" }] }] }, false)).toBeUndefined();
});

test("through the driver: only a complete read of the sign-in's own window ends the hold; a batch naming another app is held", async () => {
  const s = setup({
    get_window_state: (_t, input) =>
      input.window_id === 8
        ? 'window_id=8 pid=42\n- [1] AXHeading "Other tab"'
        : input.include_accessibility_tree === false
          ? "window_id=7 pid=42 size=800x600"
          : LOGIN,
    get_browser_state: "bound target with 2 tab(s)",
    page: "page ran",
    run_steps: "steps ran",
  });
  try {
    await until("tools", () => s.driver.list().length > 0);
    const turn = s.ctx();
    const call = (name: string, args: Record<string, unknown>) => s.driver.call(turn, name, args);
    await call("cua_get_window_state", { pid: 42, window_id: 7 });
    await call("cua_get_window_state", { pid: 42, window_id: 7, include_accessibility_tree: false });
    await call("cua_get_window_state", { pid: 42, window_id: 7, max_elements: 1 });
    await call("cua_get_window_state", { pid: 42, window_id: 8 });
    expect(await call("cua_page", { pid: 42, window_id: 7 })).toEqual({ text: PAGE_CODE_REFUSED, isError: true });
    // A batch given another app's pid but naming the browser is still held.
    const probe = { pid: 9, steps: [{ tool: "click", args: { app: "Google Chrome" }, expect: [{ value_contains: "4" }] }] };
    expect(await call("cua_run_steps", probe)).toEqual({ text: VALUE_CHECK_REFUSED, isError: true });
  } finally {
    await s.close();
  }
});
