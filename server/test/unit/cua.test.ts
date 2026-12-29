import { expect, test } from "bun:test";
import { openDatabase, kvGet, kvSet } from "../../src/db/database.ts";
import { CuaDriver, WAIT_HOLD_MS } from "../../src/mac/cua.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import { until } from "../support/wait.ts";

function setup({
  rejectCapture = false,
  single = false,
  size = "10x20",
  claim = (): string => "ready",
  status = (): string | undefined => undefined,
  errors = {} as Record<string, string>,
  asked = (_chat: string): boolean => false,
} = {}) {
  const calls: Record<string, unknown>[] = [];
  let frame = 0;
  const inputs: unknown[] = [];
  const db = openDatabase(":memory:");
  const mac = new MacBridge(1000);
  const resume: string[] = [];
  const notes: string[] = [];
  const sent: string[] = [];
  const holds = { active: 0, taken: 0 };
  const clock = { now: Date.now() };
  const driver = new CuaDriver(mac, db, {
    now: () => clock.now,
    hold: () => {
      holds.active++;
      holds.taken++;
      let released = false;
      return () => {
        if (!released) holds.active--;
        released = true;
      };
    },
    known: () => true,
    asked,
    label: (id) => id,
    owner: (id) => id !== "guest",
    signal: () => undefined,
    untrusted: () => {},
    timeZone: () => "America/New_York",
    resume: (chat, text) => {
      resume.push(chat);
      notes.push(text);
    },
  });
  const register = (id: string, account = "") =>
    mac.register(
      id,
      ["mac_cua"],
      (e) => {
        if (e.type !== "mac.call") return;
        const { op, tool } = e.args;
        sent.push(id + ":" + op);
        calls.push(e.args);
        if (op === "run") inputs.push(e.args.input);
        if (op === "run" && typeof tool === "string" && errors[tool]) {
          mac.result(id, e.callId, { text: errors[tool]!, isError: true });
          return;
        }
        if (rejectCapture && tool === "click") {
          mac.result(id, e.callId, { text: "capture binding failed: Not dispatching click.", isError: true });
          return;
        }
        if (single && tool === "get_window_state") {
          mac.result(id, e.callId, {
            text: `Screenshot pixels: ${size}, origin top left. capture_id=cap-${++frame}\nwindow`,
            images: [{ data: "YQ==", mimeType: "image/png" }],
          });
          return;
        }
        const text =
          op === "list"
            ? JSON.stringify(
                ["click", "get_window_state", "run_steps", "list_windows", "invoke_menu", "hotkey", "set_value"].map((name) => ({
                  name,
                  ...(name === "list_windows" ? { annotations: { readOnlyHint: true } } : {}),
                  inputSchema: {
                    type: "object",
                    required: name === "click" ? ["session", "pid"] : ["session"],
                    properties: { session: { type: "string" }, screenshot_out_file: { type: "string" }, pid: { type: "integer" } },
                  },
                })),
              )
            : op === "claim"
              ? claim()
              : op === "status" && status() !== undefined
                ? status()!
                : tool === "click"
                  ? "Sent, effect not verified: click"
                  : String(tool);
        mac.result(id, e.callId, {
          text,
          images:
            op === "run"
              ? [
                  { data: "YQ==", mimeType: "image/png" },
                  { data: "Yg==", mimeType: "image/png" },
                ]
              : undefined,
        });
      },
      false,
      account,
      id,
    );
  const ctx = (chatId: string) => ({
    chatId,
    timeZone: "UTC",
    turnId: "turn",
    ownerTurn: false,
    desktopSignal: new AbortController().signal,
  });
  driver.start();
  return {
    mac,
    driver,
    ctx,
    resume,
    notes,
    sent,
    calls,
    inputs,
    holds,
    clock,
    register,
    db,
    close: async () => {
      await driver.stop();
      db.close();
    },
  };
}

test("unattended owner jobs use a pinned device, wait for reconnect and verify before resuming", async () => {
  const s = setup();
  try {
    s.register("A");
    s.register("guest", "guest-account");
    await until("tools", () => s.driver.list().length > 0);
    const ctx = s.ctx("scheduled");
    const run = () => s.driver.call(ctx, "cua_run_steps", { private: "never stored" });
    expect((await s.driver.call(s.ctx("guest"), "cua_run_steps", {})).isError).toBe(true);
    expect((await run()).images).toHaveLength(2);
    s.register("B");
    await run();
    expect(s.sent.filter((x) => x.endsWith(":run"))).toEqual(["A:run", "A:run"]);
    s.mac.unregister("A");
    expect((await run()).text).toContain("I can't reach A right now.");
    s.driver.end(ctx.chatId, ctx.desktopSignal);
    expect(kvGet(s.db, "desktop.queue.v1")).not.toContain("never stored");
    s.register("A");
    await until("resume", () => s.resume.length > 0);
    expect(s.resume).toEqual(["scheduled"]);
    expect(s.notes[0]).toMatch(/requested at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}-0[45]:00\. /);
    const next = s.ctx("scheduled");
    expect((await s.driver.call(next, "cua_run_steps", {})).text).toContain("Inspect");
    expect((await s.driver.call(next, "cua_get_window_state", {})).images).toHaveLength(2);
    expect((await s.driver.call(next, "cua_run_steps", {})).text).toBe("run_steps");
    expect(s.sent).not.toContain("B:run");
  } finally {
    await s.close();
  }
}, 15000);

test("multiple Macs require selection, lock queues work, disabling clears pending jobs", async () => {
  const s = setup();
  try {
    s.register("A");
    s.register("B");
    await until("tools", () => s.driver.list().length > 0);
    const c = s.ctx("chat");
    expect((await s.driver.call(c, "cua_run_steps", {})).text).toContain("Choose which Mac to use in the desktop card");
    s.driver.end(c.chatId, c.desktopSignal);
    const pending = (await s.driver.control({ action: "status" })).choices[0]!;
    s.mac.setLocked("B", true);
    await s.driver.control({ action: "choose", task: pending.task, deviceId: "B" });
    expect(s.resume).toHaveLength(0);
    expect(s.sent).not.toContain("B:run");
    s.mac.setLocked("B", false);
    await until("resume", () => s.resume.length > 0);
    expect(s.sent).toContain("B:claim");
    await s.driver.stop(true);
    expect(s.driver.list()).toEqual([]);
    expect(kvGet(s.db, "desktop.queue.v1")).toBe("");
  } finally {
    await s.close();
  }
}, 15000);

test("turn cancellation and revocation clear the active claim without replaying input", async () => {
  const s = setup();
  try {
    s.register("A");
    await until("tools", () => s.driver.list().length > 0);
    const c = s.ctx("worker");
    const ctl = new AbortController();
    c.desktopSignal = ctl.signal;
    await s.driver.call(c, "cua_run_steps", {});
    ctl.abort();
    expect(s.sent).toContain("A:cancel");
    expect((await s.driver.call(c, "cua_run_steps", {})).isError).toBe(true);
    expect(s.sent.filter((x) => x === "A:run")).toHaveLength(1);
    const other = s.ctx("other");
    await s.driver.call(other, "cua_run_steps", {});
    s.mac.register("A", [], () => {});
    expect((await s.driver.call(other, "cua_run_steps", {})).isError).toBe(true);
    expect(s.driver.list()).toEqual([]);
  } finally {
    await s.close();
  }
});

test("sleep interrupts input, retains the original device and requires a fresh observation", async () => {
  const s = setup();
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const c = s.ctx("chat");
    const ctl = new AbortController();
    c.desktopSignal = ctl.signal;
    await s.driver.call(c, "cua_run_steps", {});
    s.driver.sleep();
    ctl.abort();
    s.driver.end(c.chatId, c.desktopSignal);
    expect(s.driver.pending(c.chatId)).toBe(true);
    expect(s.sent).toContain("A:cancel");
    s.register("B");
    s.driver.wake();
    await until("wake on the original Mac", () => s.resume.length > 0);
    const next = s.ctx("chat");
    expect((await s.driver.call(next, "cua_run_steps", {})).isError).toBe(true);
    expect(s.sent).not.toContain("B:claim");
  } finally {
    await s.close();
  }
}, 15000);

test("an unverified click must be inspected before any further input", async () => {
  const s = setup();
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    const click = () => s.driver.call(ctx, "cua_click", { scope: "desktop", x: 120, y: 80 });
    expect((await click()).text).toContain("Inspect");
    expect((await click()).isError).toBe(true);
    expect(s.sent.filter((x) => x.endsWith(":run"))).toHaveLength(1);
    await s.driver.call(ctx, "cua_get_window_state", {});
    expect((await click()).text).toContain("effect not verified");
  } finally {
    await s.close();
  }
});

test("capture and click share the private driver session even with conflicting model labels", async () => {
  const s = setup({ single: true });
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    for (const t of s.driver.list()) {
      expect(t.inputSchema).toEqual({
        type: "object",
        ...(t.name === "cua_click" ? { required: ["pid"] } : {}),
        properties: { pid: { type: "integer" } },
      });
    }
    const ctx = s.ctx("canvas");
    const target = { pid: 123, window_id: 456 };
    const click = { ...target, x: 77, y: 99, capture_id: "cap-1" };
    await s.driver.call(ctx, "cua_get_window_state", { ...target, session: "reader", screenshot_out_file: "/tmp/unsolicited.png" });
    await s.driver.call(ctx, "cua_click", { ...click, session: "writer" });
    expect(s.inputs).toEqual([target, click]);
  } finally {
    await s.close();
  }
});

test("capture binding failures prevent retries through clicks and batches for this turn only", async () => {
  const s = setup({ rejectCapture: true, single: true });
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    await s.driver.call(ctx, "cua_get_window_state", {});
    const click = { x: 77, y: 99, capture_id: "cap-1" };
    expect((await s.driver.call(ctx, "cua_click", click)).isError).toBe(true);
    await s.driver.call(ctx, "cua_get_window_state", {});
    expect((await s.driver.call(ctx, "cua_click", click)).isError).toBe(true);
    expect((await s.driver.call(ctx, "cua_run_steps", { steps: [{ click }] })).isError).toBe(true);
    expect(s.inputs).toEqual([{}, click, {}]);
    s.driver.end(ctx.chatId, ctx.desktopSignal);
    expect((await s.driver.call(s.ctx("canvas"), "cua_run_steps", {})).text).toBe("run_steps");
  } finally {
    await s.close();
  }
});

test("a previous turn's capture never reaches the Mac and a fresh capture can be used once", async () => {
  const s = setup({ single: true });
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const old = s.ctx("canvas"),
      next = s.ctx("canvas");
    const target = { pid: 123, window_id: 456 };
    await s.driver.call(old, "cua_get_window_state", target);
    s.driver.end(old.chatId, old.desktopSignal);
    const click = (capture_id: string) => s.driver.call(next, "cua_click", { ...target, x: 2, y: 4, capture_id });
    expect((await click("cap-1")).text).toContain("No click sent");
    const read = await s.driver.call(next, "cua_get_window_state", target);
    expect(read.text).toContain('"capture_id":"cap-2"');
    expect((await click("cap-2")).isError).toBeFalsy();
    await s.driver.call(next, "cua_get_window_state", target);
    expect((await click("cap-2")).isError).toBe(true);
    expect(s.inputs).toEqual([target, target, { ...target, x: 2, y: 4, capture_id: "cap-2" }, target]);
  } finally {
    await s.close();
  }
});

test("an action after an unconfirmed one is not sent and says so", async () => {
  // Hosted E2E 2026-12-20: Calculator presses batched after an unconfirmed press; the refusals must say nothing was sent.
  const s = setup();
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    await s.driver.call(ctx, "cua_get_window_state", {});
    await s.driver.call(ctx, "cua_click", { pid: 1, x: 1, y: 1 });
    const second = await s.driver.call(ctx, "cua_click", { pid: 1, x: 2, y: 2 });
    expect(second.isError).toBe(true);
    expect(second.text).toStartWith("Not sent: the previous action is unconfirmed. Take one desktop action per call.");
    expect(s.inputs).toEqual([{}, { pid: 1, x: 1, y: 1 }]);
  } finally {
    await s.close();
  }
});

test("after an unconfirmed action, read-only tools like list_windows still run, and actions stay blocked", async () => {
  // Hosted E2E 2026-12-20: Safari opened a new window after an unconfirmed click; list_windows was refused, so the
  // assistant could never find the window to inspect.
  const s = setup();
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    await s.driver.call(ctx, "cua_get_window_state", {});
    await s.driver.call(ctx, "cua_click", { pid: 1, x: 1, y: 1 });
    const list = await s.driver.call(ctx, "cua_list_windows", {});
    expect(list.isError).toBeFalsy();
    expect((await s.driver.call(ctx, "cua_click", { pid: 1, x: 2, y: 2 })).text).toStartWith("Not sent");
    expect(s.inputs).toEqual([{}, { pid: 1, x: 1, y: 1 }, {}]);
  } finally {
    await s.close();
  }
});

test("an error that sent nothing doesn't block the next action, and one that may have acted does", async () => {
  // Hosted E2E 2026-12-20: Safari's File > Close Window was refused as ambiguous (nothing sent), yet Cmd+W was then
  // refused as unconfirmed, so the assistant pressed an unnamed title-bar button and minimized the window instead.
  const s = setup({ errors: { invoke_menu: "invoke_menu: path segment 1 is ambiguous", run_steps: "step 2 failed: timeout" } });
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    expect((await s.driver.call(ctx, "cua_invoke_menu", { pid: 1, path: ["File", "Close Window"] })).isError).toBe(true);
    const hotkey = await s.driver.call(ctx, "cua_hotkey", { pid: 1, keys: ["cmd", "w"] });
    expect(hotkey.isError).toBeFalsy();
    expect((await s.driver.call(ctx, "cua_run_steps", { steps: [] })).isError).toBe(true);
    expect((await s.driver.call(ctx, "cua_hotkey", { pid: 1, keys: ["cmd", "w"] })).text).toStartWith("Not sent");
  } finally {
    await s.close();
  }
});

test("a refused input sent nothing, but a refusal that timed out may still land", async () => {
  // Hosted E2E 2026-12-20: set_value was refused (element_outside_target_window) and the next press_key was still blocked.
  // A Finder rename refused after a 30 s automation timeout then went through once the owner allowed macOS's prompt.
  const errors: Record<string, string> = {
    set_value: "Background input refused (element_outside_target_window): take a fresh get_window_state snapshot",
    invoke_menu: "set_value refused (file_name_needs_rename): automation_timeout",
    run_steps: "step 2: Background input refused (element_outside_target_window)",
  };
  const s = setup({ errors });
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    expect((await s.driver.call(ctx, "cua_set_value", { pid: 1, element_token: "s1:0", value: "x" })).isError).toBe(true);
    expect((await s.driver.call(ctx, "cua_hotkey", { pid: 1, keys: ["return"] })).isError).toBeFalsy();
    expect((await s.driver.call(ctx, "cua_invoke_menu", { pid: 1, path: ["File"] })).isError).toBe(true);
    expect((await s.driver.call(ctx, "cua_hotkey", { pid: 1, keys: ["return"] })).text).toStartWith("Not sent");
    await s.driver.call(ctx, "cua_get_window_state", { pid: 1 });
    // The Mac app gave up on a rename behind macOS's prompt for the folder (CuaProcess.noAnswer).
    errors.set_value =
      "set_value did not answer in time, so the desktop driver was restarted. It may have gone through anyway: a file rename usually has.";
    expect((await s.driver.call(ctx, "cua_set_value", { pid: 1, element_token: "s1:0", value: "x" })).isError).toBe(true);
    expect((await s.driver.call(ctx, "cua_hotkey", { pid: 1, keys: ["return"] })).text).toStartWith("Not sent");
    await s.driver.call(ctx, "cua_get_window_state", { pid: 1 });
    // A batch refused at step 2 may have acted at step 1.
    expect((await s.driver.call(ctx, "cua_run_steps", { steps: [] })).isError).toBe(true);
    expect((await s.driver.call(ctx, "cua_hotkey", { pid: 1, keys: ["return"] })).text).toStartWith("Not sent");
  } finally {
    await s.close();
  }
});

test("a click in a window capture's title-bar corner is never sent; Cmd+W and other points are", async () => {
  // Hosted E2E 2026-12-20: told to close Safari's window with Cmd+W, the assistant clicked the red button at (21, 21).
  const s = setup({ single: true, size: "1365x771" });
  try {
    s.register("A");
    await until("catalog", () => s.driver.list().length > 0);
    const ctx = s.ctx("canvas");
    const target = { pid: 123, window_id: 456 };
    await s.driver.call(ctx, "cua_get_window_state", target);
    for (const [x, y] of [
      [21, 21],
      [81, 46],
    ]) {
      const r = await s.driver.call(ctx, "cua_click", { ...target, x, y, capture_id: "cap-1" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("cmd+w");
    }
    expect(s.inputs).toEqual([target]);
    // Nothing was sent, so nothing waits for a look, and the capture is still good for a real click.
    expect((await s.driver.call(ctx, "cua_hotkey", { ...target, keys: ["cmd", "w"] })).isError).toBeFalsy();
    expect((await s.driver.call(ctx, "cua_click", { ...target, x: 300, y: 200, capture_id: "cap-1" })).text).toContain(
      "effect not verified",
    );
    expect(s.inputs).toEqual([target, { ...target, keys: ["cmd", "w"] }, { ...target, x: 300, y: 200, capture_id: "cap-1" }]);
  } finally {
    await s.close();
  }
});

test("an offline Mac's cached session-only schema is valid before it reconnects", async () => {
  const s = setup();
  try {
    await s.driver.stop();
    kvSet(
      s.db,
      "desktop.queue.v1",
      JSON.stringify({
        targets: [{ id: "A", name: "Mac" }],
        jobs: [],
        tools: [
          {
            name: "cua_get_agent_cursor_state",
            inputSchema: { type: "object", properties: {}, required: ["session"], additionalProperties: false },
          },
          {
            name: "cua_get_window_state",
            inputSchema: {
              type: "object",
              properties: { screenshot_out_file: { type: "string" }, pid: { type: "integer" } },
              required: ["pid"],
            },
          },
        ],
      }),
    );
    s.driver.start();
    expect(s.driver.list().map((t) => t.inputSchema)).toEqual([
      { type: "object", properties: {}, additionalProperties: false },
      { type: "object", properties: { pid: { type: "integer" } }, required: ["pid"] },
    ]);
  } finally {
    await s.close();
  }
});

test("a hosted machine stays awake while a desktop task waits on a connected Mac, and only that long", async () => {
  // Regression: nothing held the wake clock between turns, so a gateway suspended the machine and the Mac couldn't wake it.
  let state = "queued";
  const s = setup({ claim: () => state });
  try {
    s.register("A");
    await until("tools", () => s.driver.list().length > 0);
    const ctx = s.ctx("waiting");
    expect((await s.driver.call(ctx, "cua_run_steps", {})).text).toContain("is using A right now");
    expect(s.holds.active).toBe(0); // the turn itself holds the machine
    s.driver.end(ctx.chatId, ctx.desktopSignal);
    expect(s.holds.active).toBe(1);
    s.mac.unregister("A");
    await until("released when the Mac is gone", () => s.holds.active === 0, 6000);
    s.register("A");
    await until("held again once it's back", () => s.holds.active === 1, 6000);
    s.clock.now += WAIT_HOLD_MS + 1;
    await until("released after the cap", () => s.holds.active === 0, 6000);
    const taken = s.holds.taken;
    state = "ready";
    await until("resumed", () => s.resume.length > 0, 6000);
    expect(s.holds.taken).toBe(taken);
  } finally {
    await s.close();
  }
  expect(s.holds.active).toBe(0);
}, 30000);

// Regression: a task waiting for "Allow this task to take focus" told the model only "Desktop paused" or "queued",
// so the assistant couldn't say why. Each reason now gives one true sentence to pass on.
test("a waiting desktop task says why: focus, behind a task that waits for a click, another assistant, paused, locked, gone", async () => {
  let claim = "focus";
  let status: string | undefined;
  const s = setup({ claim: () => claim, status: () => status, errors: { hotkey: "focus", set_value: "reconnect" } });
  try {
    s.register("A");
    await until("tools", () => s.driver.list().length > 0);
    const focus = "You're using A right now. Click \"Allow this task to take focus\" on the desktop card, and I'll continue.";
    const first = s.ctx("first");
    expect((await s.driver.call(first, "cua_run_steps", {})).text).toContain("Tell the owner: " + focus);
    s.driver.end(first.chatId, first.desktopSignal);

    // An action that needs the front, refused by the Mac while the person types.
    claim = "ready";
    const typing = s.ctx("typing");
    const refused = await s.driver.call(typing, "cua_hotkey", {});
    expect(refused.text).toContain("Tell the owner: " + focus);
    expect(refused.text).toContain("Inspect the window again");
    s.driver.end(typing.chatId, typing.desktopSignal);

    claim = "queued";
    const task = (JSON.parse(kvGet(s.db, "desktop.queue.v1")!) as { jobs: { chat: string; task: string }[] }).jobs.find(
      (j) => j.chat === "first",
    )!.task;
    status = JSON.stringify({ task, paused: false, focus: true, queue: ["Ada · first", "Ada · second"] });
    expect((await s.driver.call(s.ctx("second"), "cua_run_steps", {})).text).toContain(
      'Another task ("first") is ahead of this one on A and waits for you to click "Allow this task to take focus" on the desktop card. This one starts after it.',
    );
    status = JSON.stringify({ task: "", paused: false, focus: false, queue: ["Another assistant", "Ada · third"] });
    expect((await s.driver.call(s.ctx("third"), "cua_run_steps", {})).text).toContain(
      "Another assistant is using A right now. This one starts when it's done.",
    );
    status = JSON.stringify({ task: "", paused: true, focus: false, queue: [] });
    expect((await s.driver.call(s.ctx("fourth"), "cua_run_steps", {})).text).toContain(
      'The desktop queue on A is paused. Click "Resume queue" on the desktop card, and I\'ll continue.',
    );
    // The Mac shows nothing ahead (a lock it hasn't reported yet): no other task is named.
    status = JSON.stringify({ task: "", paused: false, focus: false, queue: [] });
    expect((await s.driver.call(s.ctx("empty"), "cua_run_steps", {})).text).toContain(
      "A isn't ready for this task yet. I'll continue when it is.",
    );
    // A run the Mac cut off, then no status answer: the Mac can't be reached, not "another task".
    claim = "ready";
    status = undefined;
    const cut = await s.driver.call(s.ctx("cut"), "cua_set_value", {});
    expect(cut.text).toContain("I can't reach A right now.");
    expect(cut.text).toContain("Inspect the window again");
    claim = "queued";
    s.mac.setLocked("A", true);
    expect((await s.driver.call(s.ctx("fifth"), "cua_run_steps", {})).text).toContain("A is locked. Unlock it, and I'll continue.");
    s.mac.setLocked("A", false);
    s.mac.unregister("A");
    expect((await s.driver.call(s.ctx("sixth"), "cua_run_steps", {})).text).toContain(
      "I can't reach A right now. I'll continue when it's back.",
    );
  } finally {
    await s.close();
  }
}, 15000);

// When nobody has touched the Mac for a minute, the Mac answers "ready" for a task that waited for the focus click.
// A hosted assistant must still be awake to hear it, and its model checks the window before acting, as after the click.
test("a hosted task waiting for the focus click stays awake and, once the Mac lets it go on, checks the window first", async () => {
  let claim = "focus";
  const s = setup({ claim: () => claim });
  try {
    s.register("A");
    await until("tools", () => s.driver.list().length > 0);
    const ctx = s.ctx("hosted");
    expect((await s.driver.call(ctx, "cua_run_steps", {})).isError).toBeFalsy();
    s.driver.end(ctx.chatId, ctx.desktopSignal);
    expect(s.holds.active).toBe(1);
    expect(s.sent).not.toContain("A:run");
    claim = "ready";
    await until("resumed", () => s.resume.length > 0, 6000);
    expect(s.resume).toEqual(["hosted"]);
    expect(s.notes[0]).toContain("Inspect the window again");
    const next = s.ctx("hosted");
    expect((await s.driver.call(next, "cua_run_steps", {})).text).toContain("Not sent: the previous action is unconfirmed");
    expect(s.sent).not.toContain("A:run");
    expect((await s.driver.call(next, "cua_get_window_state", {})).isError).toBeFalsy();
    expect((await s.driver.call(next, "cua_run_steps", {})).text).toBe("run_steps");
  } finally {
    await s.close();
  }
}, 15000);

// The owner's own message is the permission: its desktop task carries `asked` to the Mac, which then takes focus
// without the card's question. KrewBot's own starts (schedules, check-ins, notices) don't. Decided from the turn's
// origin by the server; a Mac too old to know `asked` ignores it and asks as before.
test("a desktop task from the owner's message tells the Mac it was asked; a scheduled one doesn't", async () => {
  let owner = true;
  const s = setup({ asked: () => owner });
  try {
    s.register("A");
    await until("tools", () => s.driver.list().length > 0);
    const sent = (op: string) => s.calls.filter((c) => c.op === op);
    const mine = s.ctx("mine");
    expect((await s.driver.call(mine, "cua_run_steps", {})).text).toBe("run_steps");
    expect(sent("claim").at(-1)).toMatchObject({ asked: true });
    expect(sent("run").at(-1)).toMatchObject({ asked: true });
    s.driver.end(mine.chatId, mine.desktopSignal);

    owner = false;
    const scheduled = s.ctx("scheduled");
    expect((await s.driver.call(scheduled, "cua_run_steps", {})).text).toBe("run_steps");
    expect(sent("claim").at(-1)).not.toHaveProperty("asked");
    expect(sent("run").at(-1)).not.toHaveProperty("asked");
  } finally {
    await s.close();
  }
}, 15000);

test("a second message in the same chat makes a waiting task the owner's request, and the notice after the wait keeps it", async () => {
  let owner = false;
  let claim = "focus";
  const s = setup({ asked: () => owner, claim: () => claim });
  try {
    s.register("A");
    await until("tools", () => s.driver.list().length > 0);
    const claims = () => s.calls.filter((c) => c.op === "claim");
    const first = s.ctx("chat");
    await s.driver.call(first, "cua_run_steps", {});
    s.driver.end(first.chatId, first.desktopSignal);
    expect(claims().every((c) => !("asked" in c))).toBe(true);

    // The owner writes in the same chat while the task waits.
    owner = true;
    const second = s.ctx("chat");
    await s.driver.call(second, "cua_run_steps", {});
    expect(claims().at(-1)).toMatchObject({ asked: true });
    s.driver.end(second.chatId, second.desktopSignal);

    // Another turn finds the task waiting (a schedule's note, a notice): not the owner's request, so no `asked`.
    owner = false;
    const other = s.ctx("chat");
    await s.driver.call(other, "cua_run_steps", {});
    expect(claims().at(-1)).not.toHaveProperty("asked");
    s.driver.end(other.chatId, other.desktopSignal);

    // The Mac lets it go on; the continuation this server resumes is still the owner's request.
    claim = "ready";
    await until("resumed", () => s.resume.length > 0, 6000);
    const notice = s.ctx("chat");
    await s.driver.call(notice, "cua_get_window_state", {});
    expect((await s.driver.call(notice, "cua_run_steps", {})).text).toBe("run_steps");
    expect(s.calls.filter((c) => c.op === "run").at(-1)).toMatchObject({ asked: true });
  } finally {
    await s.close();
  }
}, 15000);
