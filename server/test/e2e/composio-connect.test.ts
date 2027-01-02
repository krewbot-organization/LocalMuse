// Apps through the person's own Composio sign-in (the 2026-11-15 review) end to end: a fake of
// Composio's MCP server for people, the real server and Claude engine; only the model is scripted.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { calendarEvents, startFakeComposioConnect, type FakeComposioConnect } from "../support/fake-composio-connect.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";
import { fakeWeb } from "../support/fake-web.ts";

/** Composio's logos (logos.composio.dev) on a fake web: a small SVG for every app. */
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#e44"/></svg>';
const logoWeb = fakeWeb((url) =>
  url.hostname === "logos.composio.dev"
    ? new Response(LOGO, { headers: { "content-type": "image/svg+xml" } })
    : new Response("no", { status: 404 }),
);

let t: TestServer;
let hub: FakeComposioConnect;
beforeAll(async () => {
  hub = startFakeComposioConnect();
  t = await startTestServer({ composioConnectUrl: hub.url, logoFetch: logoWeb });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  hub?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tool = (name: string, input: Record<string, unknown> = {}) => ({ name: `mcp__krewbot__${name}`, input });
const signInAndReturn = async (authUrl: string) => (await fetch(authUrl, { redirect: "manual" })).headers.get("location")!;
const lastCard = async () =>
  (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
    m.parts.some((p) => p.type === "card" && p.card === "connector_request"),
  )!;
const connectorOf = (m: Awaited<ReturnType<typeof lastCard>>) => (m.parts[0] as { connector?: Record<string, unknown> }).connector!;

describe("Composio by sign-in", () => {
  test("before signing in, Add an app lists popular apps that need the Composio sign-in first", async () => {
    const { apps } = await t.host.call("apps.directory", {});
    const github = apps.find((a) => a.id === "github");
    expect(github).toMatchObject({ kind: "composio", url: "composio:github", needsComposio: true, added: false });
    expect(apps.some((a) => a.kind === "composio" && a.id === "notion")).toBe(false); // tested MCP servers aren't duplicated
    expect((await t.host.call("server.info", {})).apps?.composioSignedIn).toBeUndefined();
  });

  test("the agent asks for an app by name: the card signs in to Composio first, then finds the app", async () => {
    t.fake.enqueue({ tools: [tool("connector_request", { name: "GitHub", reason: "Your issues" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "check my github issues"))).toContain("A card is now showing");
    const card = await lastCard();
    expect(connectorOf(card)).toMatchObject({ name: "GitHub", action: "composio", reason: "Your issues" });
    // Composio's logo for the app, as a logo the server keeps (not the plain puzzle tile).
    expect(connectorOf(card).logoKey).toMatch(/^[a-f0-9]{32}$/);

    // Composio's own sign-in: an MCP sign-in like any app's. Its meta-tools never become the agent's.
    const { authUrl } = await t.host.call("apps.setUpComposio", {});
    await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(authUrl!) });
    expect((await t.host.call("server.info", {})).apps?.composioSignedIn).toBe(true);
    expect((await t.host.call("connectors.list", {})).connectors).toEqual([]);
    // The card found its app.
    await until("card resolved", async () => connectorOf(await lastCard()).url === "composio:github");
    expect(connectorOf(await lastCard()).action).toBeUndefined();

    // The card's button: Composio's sign-in page for GitHub; the card is done once it works.
    const out = await t.host.call("apps.connect", { id: "github", messageId: card.id });
    expect("authUrl" in out && out.authUrl).toBe(`${hub.base}/link/github`);
    expect("connector" in out && out.connector).toMatchObject({ name: "GitHub", status: "needs_signin", url: "composio:github" });
    hub.connected.add("github");
    await until("github connected", async () => (await t.host.call("connectors.list", {})).connectors[0]?.status === "ok", 20_000);
    await until("card done", async () => ((await lastCard()).parts[0] as { done?: boolean }).done);
    await t.app.services.turns.idle(t.mainChatId);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("GitHub is connected");
  }, 60_000);

  test("its tools are found by search; reads run, a delete asks; only single actions reach Composio", async () => {
    t.fake.enqueue(
      { tools: [tool("find_tools", { query: "github issues" })] },
      (req) => {
        expect(req.toolResults[0]!.text).toContain("github__list_repository_issues");
        return { tools: [tool("run_tool", { name: "github__list_repository_issues", input: {} })] };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    expect(textOf(await t.ask(t.mainChatId, "what's open on github?"))).toContain("Fix the gripper");

    t.fake.enqueue(
      { tools: [tool("find_tools", { query: "delete a repository" })] },
      () => ({
        tools: [tool("run_tool", { name: "github__delete_a_repository", input: { title: "robot" } })],
      }),
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    expect(textOf(await t.ask(t.mainChatId, "delete the robot repo"))).toContain("needs the user's approval");
    expect(hub.executed).toEqual(["GITHUB_LIST_REPOSITORY_ISSUES"]);
    const approval = (await t.host.call("approvals.list", { status: "pending" })).approvals.at(-1)!;
    expect(approval.action).toContain("GitHub:");

    const execs = hub.calls.filter((c) => c.tool === "COMPOSIO_MULTI_EXECUTE_TOOL");
    expect(execs.every((c) => (c.args as { tools: unknown[] }).tools.length === 1)).toBe(true);
    expect(hub.calls.some((c) => c.tool === "COMPOSIO_REMOTE_WORKBENCH")).toBe(false);
  }, 60_000);

  test("an app Composio doesn't have isn't available; code runners are never offered", async () => {
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Frobnitz" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "use frobnitz"))).toContain("isn't available to connect");
    t.fake.enqueue({ tools: [tool("connector_request", { name: "workbench" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "use the workbench"))).toContain("isn't offered");
    await expect(t.host.call("apps.connect", { id: "codeinterpreter" })).rejects.toThrow(/isn't offered/);
  }, 60_000);

  test("Gmail through Composio: the server checks for new mail before a check-in wakes the model", async () => {
    const out = await t.host.call("apps.connect", { id: "gmail" });
    expect("authUrl" in out && out.authUrl).toBe(`${hub.base}/link/gmail`);
    hub.connected.add("gmail");
    const connectors = t.app.services.connectors;
    await until("gmail connected", () => connectors.feedApps().some((a) => a.name === "Gmail" && a.mailOrCalendar), 20_000);
    expect(await connectors.mailOrCalendarChanged(Date.now() - 60_000)).toBe("quiet");
    hub.inbox.push({ messageId: "m1", subject: "PO needs your signature" });
    expect(await connectors.mailOrCalendarChanged(Date.now() - 60_000)).toBe("changed");
    // Only the one read, by the server; nothing that asks.
    expect(hub.executed.filter((s) => s.startsWith("GMAIL_"))).toEqual(["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_EMAILS"]);
  }, 60_000);

  test("the mail tools, which read IMAP accounts, point to Gmail as an app when that's what's connected", async () => {
    // Gmail through Composio is connected (the test before); no IMAP account.
    let result = "";
    let offered: string[] = [];
    t.fake.enqueue(
      (req) => {
        offered = (req.body.tools ?? []).map((x: { name: string }) => x.name);
        return { tools: [tool("mail_search", { query: "newer_than:7d" })] };
      },
      (req) => {
        result = req.toolResults[0]!.text;
        return { text: "ok" };
      },
    );
    await t.ask(t.mainChatId, "read my latest emails");
    expect(result).toContain("Gmail is connected as an app. Next: call find_tools");
    // What the model is offered, not only what the server would run if asked: find_tools must be listed.
    expect(offered).toEqual(expect.arrayContaining(["mcp__krewbot__find_tools", "mcp__krewbot__run_tool"]));
  }, 30_000);

  test("the server reads a whole thread of Gmail by itself, and not once the app is off", async () => {
    const full = (label: string, from: string, body: string) => ({
      labelIds: [label],
      internalDate: "1799150400000",
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: from },
          { name: "To", value: "you@example.com" },
          { name: "Subject", value: "Venue" },
        ],
        body: { data: Buffer.from(body).toString("base64url") },
      },
    });
    const others = hub.inbox.splice(0);
    hub.inbox.push(
      { messageId: "v1", threadId: "tv", subject: "Venue", full: full("INBOX", "anna@acme.com", "Is it fine?") },
      { messageId: "v2", threadId: "tv", subject: "Re: Venue", full: full("SENT", "me@gmail.com", "Yes.") },
    );
    const boxes = () => t.app.services.connectors.mailAppSources("x", { background: true }).flatMap((s) => s.box ?? []);
    expect(boxes()).toHaveLength(1);
    const mails = await boxes()[0]!.thread("tv", "v2");
    expect(mails.map((m) => [m.id, m.sent, m.body])).toEqual([
      ["v2", true, "Yes."],
      ["v1", false, "Is it fine?"],
    ]);
    hub.inbox.splice(0, 2, ...others);
    const { connectors } = await t.host.call("connectors.list", {});
    const gmail = connectors.find((c) => c.name === "Gmail")!;
    await t.host.call("connectors.setEnabled", { id: gmail.id, enabled: false });
    expect(boxes()).toHaveLength(0);
    await t.host.call("connectors.setEnabled", { id: gmail.id, enabled: true });
  }, 60_000);

  test("a model that may train gets nothing of Gmail as an app without a yes, whichever way it's called", async () => {
    const { training, connectors } = t.app.services;
    const { d } = training as unknown as { d: { provider: () => unknown } };
    const { provider } = d;
    d.provider = () => ({ id: "opencode-free", known: true });
    try {
      training.known();
      const results: string[] = [];
      const before = hub.executed.length;
      t.fake.enqueue(
        { tools: [tool("find_tools", { query: "gmail fetch emails" })] },
        (req) => ({
          tools: [tool("run_tool", { name: /gmail\w*__fetch_emails/.exec(req.toolResults[0]!.text)![0], input: { query: "PO" } })],
        }),
        (req) => {
          results.push(req.toolResults[0]!.text);
          return { tools: [tool("search_everywhere", { query: "PO" })] };
        },
        (req) => {
          results.push(req.toolResults[0]!.text);
          return { text: "ok" };
        },
      );
      await t.ask(t.mainChatId, "any mail about the PO?");
      for (const r of results) expect(r).toContain("I can't read your mail with this model until you've answered the card");
      expect(results).toHaveLength(2);
      expect(hub.executed.slice(before).filter((x) => x.startsWith("GMAIL_"))).toEqual([]);
      // What an update gives back isn't declared: only sending and adding goes without a yes.
      const reads = (name: string, readOnly = false) => {
        const find = connectors["findTool"];
        connectors["findTool"] = (() => ({ connector: { toolkit: "googlecalendar" }, tool: { name, readOnly } })) as never;
        try {
          return connectors.readsOf(name);
        } finally {
          connectors["findTool"] = find;
        }
      };
      for (const name of ["events_list", "sync_events", "events_instances", "patch_event", "find_free_slots", "create_draft_reply"])
        expect(reads(name), name).toEqual(["calendar"]);
      for (const name of ["create_event", "quick_add", "insert_text_action", "googlecalendar_create_event"])
        expect(reads(name), name).toEqual([]);
      expect(connectors.feedApps(["mail"]).some((a) => a.name === "Gmail")).toBe(false);
      expect(await connectors.mailOrCalendarChanged(0, ["mail"])).toBe("quiet");
    } finally {
      d.provider = provider;
      await training.check();
    }
  }, 60_000);

  test("search_everywhere searches Gmail with the query, and on a miss shows its newest inbox mail", async () => {
    // Gmail through Composio is connected (the tests before); its inbox holds the order above.
    hub.inbox.push({ messageId: "m-boiler", threadId: "t-boiler", subject: "Boiler service booked for the 9th" });
    try {
      const results: string[] = [];
      t.fake.enqueue(
        { tools: [tool("search_everywhere", { query: "boiler service" })] },
        (req) => {
          results.push(req.toolResults[0]!.text);
          return { tools: [tool("search_everywhere", { query: "chimney sweep" })] };
        },
        (req) => {
          results.push(req.toolResults[0]!.text);
          return { text: "ok" };
        },
      );
      const before = hub.executedArgs.length;
      await t.ask(t.mainChatId, "when is the boiler service?");
      expect(results[0]).toContain("## Gmail\n");
      expect(results[0]).toContain("“Boiler service booked for the 9th” (id m-boiler)");
      expect(results[0]).not.toContain("PO needs your signature");
      expect(results[0]).not.toContain('"messages"'); // short lines, never the app's JSON
      expect(results[0]).not.toMatch(/Not searched:[^\n]*Gmail/);
      expect(results[0]).not.toContain("Next: call find_tools"); // Gmail was just searched: no pointer to its own tools
      expect(results[1]).toContain("## Gmail: nothing matched; the newest inbox mail of the last 14 days");
      expect(results[1]).toContain("“PO needs your signature”");
      // Read only: the search with the words, then the inbox since 14 days ago, five at most.
      const ran = hub.executedArgs.slice(before);
      expect(ran[0]).toMatchObject({ query: "boiler service", max_results: 5, verbose: false });
      expect(ran.at(-1)).toMatchObject({ max_results: 5 });
      expect(String(ran.at(-1)!.query)).toMatch(/^in:inbox after:\d{4}\/\d\d\/\d\d$/);
      expect(hub.executed.slice(-3).every((s) => s === "GMAIL_FETCH_EMAILS")).toBe(true);
    } finally {
      hub.inbox.splice(
        hub.inbox.findIndex((m) => m.messageId === "m-boiler"),
        1,
      );
    }
  }, 60_000);

  test("search_everywhere names Gmail as not searched, with no card, while reading it asks", async () => {
    const settings = t.app.services.settings.file;
    settings.update((d) => {
      d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, gmail: { fetch_emails: "ask" } } };
    });
    try {
      let result = "";
      t.fake.enqueue({ tools: [tool("search_everywhere", { query: "boiler" })] }, (req) => {
        result = req.toolResults[0]!.text;
        return { text: "ok" };
      });
      const before = hub.executed.length;
      await t.ask(t.mainChatId, "anything about the boiler?");
      expect(result).toMatch(/Not searched:[^\n]*Gmail \(needs the person's OK to read it/);
      expect(hub.executed.length).toBe(before);
      const cards = (await t.host.call("approvals.list", { status: "pending" })).approvals;
      expect(cards.filter((a) => a.scope?.startsWith("gmail/"))).toEqual([]);
      // Off: named as off, nothing run either.
      settings.update((d) => {
        d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, gmail: { "*": "deny" } } };
      });
      t.fake.enqueue({ tools: [tool("search_everywhere", { query: "boiler" })] }, (req) => {
        result = req.toolResults[0]!.text;
        return { text: "ok" };
      });
      await t.ask(t.mainChatId, "anything about the boiler?");
      expect(result).toMatch(/Not searched:[^\n]*Gmail \(reading it is off/);
      expect(hub.executed.length).toBe(before);
    } finally {
      settings.update((d) => {
        delete d.connectors?.permissions?.gmail;
      });
    }
  }, 60_000);

  test("Gmail through Composio counts as connected in a check-in, which is shown only its own tools", async () => {
    // Gmail through Composio is connected (the tests before); no IMAP account, as for most beta testers.
    let prompt = "";
    let offered: string[] = [];
    t.fake.enqueue((req) => {
      prompt = req.lastUser;
      offered = (req.body.tools ?? []).map((x: { name: string }) => x.name);
      return { text: "Nothing urgent." };
    });
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const run = (t.app.services.checkIn as unknown as { run(morning: boolean, tz: string): Promise<{ ok?: boolean }> }).run.bind(
      t.app.services.checkIn,
    );
    expect((await run(true, tz)).ok).toBe(true);
    // Not "No mail or calendar account is connected" while Gmail is (and then read anyway).
    expect(prompt).not.toContain("No mail or calendar account is connected");
    expect(prompt).toContain("Mail and calendars come through Gmail");
    expect(prompt).toContain("today's calendar"); // the full morning pass, not the Tracking-only one
    // Only the check-in's own KrewBot tools, so it never reaches for a Mac or browser tool it would be refused.
    const ours = offered.filter((n) => n.startsWith("mcp__krewbot__")).map((n) => n.slice("mcp__krewbot__".length));
    expect(ours.length).toBeGreaterThan(0);
    const { CHECK_IN_TOOLS } = await import("../../src/checkin/check-in.ts");
    for (const name of ours) if (!name.includes("__")) expect(CHECK_IN_TOOLS.has(name), `${name} offered to the check-in`).toBe(true);
    expect(ours.some((n) => n.startsWith("mac_") || n.startsWith("browser_") || n === "settings_update")).toBe(false);
    expect(ours).toEqual(expect.arrayContaining(["feed_post", "track"]));
  }, 60_000);

  test("a check-in posts an email read through Composio to the Feed, cited as gmail:<thread>", async () => {
    // A beta tester (2026-11-26): Gmail connected through Composio, yet the Feed said the email wasn't connected.
    hub.inbox.unshift({ messageId: "m-dentist", threadId: "19a7dentist", subject: "Your cleaning moved to Thursday 15:00" });
    let postResult = "";
    t.fake.enqueue(
      { tools: [tool("find_tools", { query: "gmail fetch emails" })] },
      { tools: [tool("run_tool", { name: "gmail__fetch_emails", input: { max_results: 1 } })] },
      () => ({
        tools: [
          tool("feed_post", {
            title: "Dentist moved to Thu 15:00",
            body: "Your cleaning moved to Thursday 15:00.",
            sourceRef: "gmail:19a7dentist",
          }),
        ],
      }),
      (req) => {
        postResult = req.toolResults[0]!.text;
        return { text: "Nothing urgent." };
      },
    );
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const run = (t.app.services.checkIn as unknown as { run(morning: boolean, tz: string): Promise<{ ok?: boolean }> }).run.bind(
      t.app.services.checkIn,
    );
    try {
      expect((await run(false, tz)).ok).toBe(true);
    } finally {
      hub.inbox.splice(
        hub.inbox.findIndex((m) => m.messageId === "m-dentist"),
        1,
      );
    }
    expect(postResult).not.toContain("No mail or calendar account is connected");
    const { posts } = await t.host.call("feed.list", {});
    expect(posts.find((p: { title: string }) => p.title === "Dentist moved to Thu 15:00")).toMatchObject({
      sourceType: "app",
      sourceRef: "app:https://mail.google.com/mail/#all/19a7dentist",
      sourceUrl: "https://mail.google.com/mail/#all/19a7dentist",
      sourceLabel: "Gmail · mail.google.com",
    });
  }, 60_000);

  test("several Gmail accounts in Composio: find_tools finds Gmail's tools; run_tool reads with the default account", async () => {
    // As on a real account (2026-11-15): one Google address connected four times by earlier setups. Composio
    // sends toolkits in capitals, some schemas as pointers, and runs nothing until an account is named.
    hub.accountCount.set("gmail", 4);
    for (const subject of ["Lunch on Friday?", "Invoice 42", "Your flight"]) hub.inbox.push({ messageId: subject, subject });
    let found = "";
    let sample = "";
    t.fake.enqueue(
      { tools: [tool("find_tools", { query: "gmail fetch emails" })] },
      (req) => {
        found = req.toolResults[0]!.text;
        return { tools: [tool("run_tool", { name: "gmail__fetch_emails", input: { max_results: 4 } })] };
      },
      (req) => {
        // Four with their text is too large for Composio to return whole: a sample, and how to get it whole.
        sample = req.toolResults[0]!.text;
        return { tools: [tool("run_tool", { name: "gmail__fetch_emails", input: { max_results: 4, verbose: false } })] };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const reply = textOf(await t.ask(t.mainChatId, "show me my emails"));
    expect(found).toContain("gmail__fetch_emails");
    expect(found).toContain("gmail__batch_modify_messages"); // its schema came as a pointer
    expect(sample).toContain("only a sample");
    expect(sample).toContain("...2 more items");
    for (const subject of ["PO needs your signature", "Lunch on Friday?", "Invoice 42", "Your flight"]) expect(reply).toContain(subject);
    expect(hub.accountsNamed.at(-1)).toBe("gmail_account-1");
    // The check-in's own read names it too.
    expect(await t.app.services.connectors.mailOrCalendarChanged(Date.now() - 60_000)).toBe("changed");
    expect(hub.accountsNamed.at(-1)).toBe("gmail_account-1");
    hub.accountCount.delete("gmail");
  }, 60_000);

  test("sending with Gmail asks; the card offers Always with its warning; Always covers that tool, Back to Ask undoes it", async () => {
    // Decisions 1-4 and 7 of 2026-11-15 (the Gmail Send scenario, on Composio's Gmail).
    const email = { recipient_email: "bob@acme.com", subject: "PO 4411", body: "Please proceed with the gripper order." };
    const send = (input: Record<string, unknown>) => tool("run_tool", { name: "gmail__send_email", input });
    const sent = () => hub.executed.filter((x) => x === "GMAIL_SEND_EMAIL").length;
    t.fake.enqueue(
      { tools: [tool("find_tools", { query: "gmail send email" })] },
      () => ({ tools: [send(email)] }),
      (req) => ({
        text: req.toolResults[0]!.text,
      }),
    );
    expect(textOf(await t.ask(t.mainChatId, "send bob the PO"))).toMatch(/queued as #\d+/);
    expect(sent()).toBe(0);

    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.scope?.startsWith("gmail/"))!;
    expect(card).toMatchObject({ kind: "app-message", scope: "gmail/send_email", kindLabel: "Gmail: Send email", offersAlways: true });
    expect(card.alwaysWarning).toContain("Not recommended");

    // Always: approved now (the agent does it), and that one tool is set to Allow on Gmail's page.
    t.fake.enqueue(
      () => ({ tools: [send(email)] }),
      (req) => ({ text: `Sent: ${req.toolResults[0]!.text}` }),
    );
    await t.host.call("approvals.decide", { id: card.id, decision: "approve", always: true });
    await until("sent once", () => sent() === 1, 30_000);
    await t.app.services.turns.idle(t.mainChatId);
    expect(t.app.services.settings.file.value.connectors?.permissions?.gmail?.send_email).toBe("allow");
    // Listed with what the user set to Always (Privacy & Security), with Back to Ask.
    const { always } = await t.host.call("always.list", {});
    expect(always).toContainEqual(expect.objectContaining({ kind: "app-message", scope: "gmail/send_email", label: "Gmail: Send email" }));

    // The next send goes without a card.
    t.fake.enqueue({ tools: [send({ ...email, subject: "PO 4412" })] }, (req) => ({ text: `Sent: ${req.toolResults[0]!.text}` }));
    expect(textOf(await t.ask(t.mainChatId, "send the next PO"))).toContain("sent-PO 4412");
    expect(sent()).toBe(2);

    // Back to Ask: the tool goes back to its default, and the next send asks again.
    const after = (await t.host.call("always.backToAsk", { kind: "app-message", scope: "gmail/send_email" })).always;
    expect(after.some((a) => a.scope === "gmail/send_email")).toBe(false);
    expect(t.app.services.settings.file.value.connectors?.permissions?.gmail?.send_email).toBeUndefined();
    t.fake.enqueue({ tools: [send({ ...email, subject: "PO 4413" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "and the one after"))).toMatch(/queued as #\d+/);
    expect(sent()).toBe(2);
  }, 90_000);

  test("in a check-in, app calls by name or run_tool are only reads of Feed apps, capped", async () => {
    const connectors = t.app.services.connectors;
    await connectors.toolSource.search!("fetch emails from the inbox");
    const ctx = { chatId: t.mainChatId, timeZone: "UTC", turnId: "check-in test" };
    const end = connectors.beginBackgroundPass(ctx.turnId, { morning: false, max: 1 });
    try {
      expect((await connectors.call(ctx, "gmail__fetch_emails", {})).isError).toBeFalsy();
      const notFeed = await connectors.call(ctx, "github__delete_a_repository", {});
      expect(notFeed).toMatchObject({ isError: true });
      expect(notFeed.text).toContain("isn't on for check-ins");
      expect((await connectors.call(ctx, "gmail__fetch_emails", {})).text).toContain("1 app reads this check-in");
    } finally {
      end();
    }
    expect(hub.executed).not.toContain("GITHUB_DELETE_A_REPOSITORY");
    expect(
      (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.action.includes("Delete a repository")).length,
    ).toBeLessThanOrEqual(1);
  }, 60_000);

  test("signing out of Composio leaves the apps, saying Composio isn't set up", async () => {
    const { info } = await t.host.call("apps.signOutComposio", {});
    expect(info.apps?.composioSignedIn).toBeUndefined();
    const apps = (await t.host.call("connectors.list", {})).connectors;
    expect(apps.map((a) => [a.name, a.status])).toEqual([
      ["GitHub", "error"],
      ["Gmail", "error"],
    ]);
  }, 30_000);

  test("a Composio sign-in that doesn't work says so; a saved one that can't be read is signed in again", async () => {
    let { authUrl } = await t.host.call("apps.setUpComposio", {});
    const callbackUrl = await signInAndReturn(authUrl!);
    hub.failing = true;
    await expect(t.host.call("connectors.completeSignIn", { callbackUrl })).rejects.toThrow(
      "Couldn't finish signing in to Composio. Try again.",
    );
    hub.failing = false;
    expect((await t.host.call("server.info", {})).apps?.composioSignedIn).toBeUndefined();

    // A saved sign-in cut short (as the old Keychain writer did): signing in starts over instead of failing on it.
    const { id } = t.app.services.db.query("SELECT id FROM connectors WHERE kind = 'composio_hub'").get() as { id: string };
    const saved = await t.app.services.secrets.get(`connector.${id}`);
    await t.app.services.secrets.set(`connector.${id}`, saved!.slice(0, 40));
    ({ authUrl } = await t.host.call("apps.setUpComposio", {}));
    expect(authUrl).toBeTruthy();
    await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(authUrl!) });
    expect((await t.host.call("server.info", {})).apps?.composioSignedIn).toBe(true);
  }, 30_000);

  test("a well-known app asked for by name is found without a search, with the logo the apps ship", async () => {
    // Signed in again (the test before). Composio's search ranks tools: a name it doesn't return is still known.
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Google Calendar" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    await t.ask(t.mainChatId, "connect my calendar");
    expect(connectorOf(await lastCard())).toMatchObject({
      name: "Google Calendar",
      url: "composio:googlecalendar",
      logo: "google_calendar",
    });
  }, 30_000);

  test("an app already connected in the person's Composio account works at once, without a new sign-in", async () => {
    // Composio starts a new sign-in anyway (the fake does too); the old connection used to settle it while
    // the person was on it, and each Connect added another account.
    hub.connected.add("slack");
    const out = await t.host.call("apps.connect", { id: "slack" });
    expect("authUrl" in out ? out.authUrl : undefined).toBeUndefined();
    expect("connector" in out && out.connector).toMatchObject({ name: "Slack", status: "ok" });
  }, 30_000);

  test("a friend's question reads Google Calendar through Composio, by the server: Off is never read, Ask is", async () => {
    // friends.md: the owner chose the level for that friend, so Ask counts as yes; Off is never read.
    const out = await t.host.call("apps.connect", { id: "googlecalendar" });
    if ("authUrl" in out && out.authUrl) hub.connected.add("googlecalendar");
    const connectors = t.app.services.connectors;
    await until(
      "calendar connected",
      async () =>
        (await t.host.call("connectors.list", {})).connectors.some((c) => c.url === "composio:googlecalendar" && c.status === "ok"),
      20_000,
    );
    calendarEvents.push(
      {
        status: "confirmed",
        summary: "Dentist",
        start: { dateTime: "2026-11-19T09:00:00-05:00" },
        end: { dateTime: "2026-11-19T10:00:00-05:00" },
      },
      {
        status: "confirmed",
        summary: "Focus",
        transparency: "transparent",
        start: { dateTime: "2026-11-19T11:00:00-05:00" },
        end: { dateTime: "2026-11-19T12:00:00-05:00" },
      },
    );
    const before = hub.executed.length;
    const [gcal] = (await connectors.readCalendarApps("2026-11-19T00:00:00-05:00", "2026-11-20T00:00:00-05:00")).filter(
      (a) => a.name === "Google Calendar",
    );
    expect(gcal).toMatchObject({ state: "read" });
    expect(gcal!.state === "read" && gcal!.read.events.map((e) => [e.summary, e.status])).toEqual([
      ["Dentist", "confirmed"],
      ["Focus", "free"],
    ]);
    expect(hub.executed.slice(before)).toEqual(["GOOGLECALENDAR_EVENTS_LIST"]);
    // On its own (birthdays): read while it needs no asking, not once it's set to ask.
    const background = async () =>
      (await connectors.readCalendarApps("2026-11-19T00:00:00Z", "2026-11-20T00:00:00Z", { background: true, only: "googlecalendar" }))[0]
        ?.state;
    expect(await background()).toBe("read");
    const app = (t.app.services.db.query("SELECT slug FROM connectors WHERE url = 'composio:googlecalendar'").get() as { slug: string })
      .slug;
    const level = (value?: "ask") =>
      t.app.services.settings.file.update((d) => {
        const { [app]: _, ...rest } = d.connectors?.permissions ?? {};
        d.connectors = { ...d.connectors, permissions: { ...rest, ...(value ? { [app]: { "*": value } } : {}) } };
      });
    await level("ask");
    expect(await background()).toBe("off");
    await level();
    // Nothing reached the model and no card was made.
    expect(
      (await t.host.call("approvals.list", {})).approvals.filter((a) => a.status === "pending" && a.tool.includes("calendar")),
    ).toEqual([]);

    // Off (the app's tools set to deny in settings.json): never read.
    const { slug } = t.app.services.db.query("SELECT slug FROM connectors WHERE url = 'composio:googlecalendar'").get() as { slug: string };
    await t.app.services.settings.file.update((d) => {
      d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, [slug]: { "*": "deny" } } };
    });
    const n = hub.executed.length;
    expect(
      (await connectors.readCalendarApps("2026-11-19T00:00:00Z", "2026-11-20T00:00:00Z")).find((a) => a.name === "Google Calendar"),
    ).toMatchObject({
      state: "off",
    });
    expect(hub.executed.length).toBe(n);
    calendarEvents.length = 0;
  }, 60_000);
});
