// Data for the apps' UI tests (serve-for-clients.ts --seed): a side chat, Feed posts of each kind,
// Tracking items, a reminder and a task, and Library files, so every screen has something to show.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestServer } from "./harness.ts";

/** `browser`: also open a live browser (it starts Chrome on this machine, so only when asked). */
export async function seedForUi(t: TestServer, o: { browser?: boolean } = {}): Promise<void> {
  const s = t.app.services;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Memory (design §7): a person's page for People & topics, and what's going on now.
  await s.wiki.update(
    () => ({
      "pages/anna.md": "Anna: the user's sister, a nurse in Milan. Also: sorella\n\n- Anna, the user's sister, is a nurse in Milan\n",
      "NOW.md": "# NOW.md\n\n- Trip to Lisbon, Tue 8 to Fri 11 Dec\n",
    }),
    'Memory from "Family"',
  );
  const vendors = s.chats.create("Vendors");
  // Settings → Usage: one call's tokens, the chat's context from it, and one compaction.
  const at = new Date();
  s.usage.generation(
    "claude",
    {
      model: "claude-opus-5-5",
      startedAt: at,
      endedAt: at,
      usage: { input: 1_200, output: 3_400, cache_read_input_tokens: 130_000, cache_creation_input_tokens: 8_000 },
      text: "",
      toolCalls: [],
    },
    vendors.id,
  );
  s.usage.compacted(vendors.id, "claude");

  const pass = "seed";
  // An email read through Gmail by Composio (no mail account), as the check-in posts it now. Seeded first: older, so it sits below the others.
  s.feed.post(
    { title: "Parcel arrives Saturday", body: "Your order from Bloom & Co. ships today and arrives Saturday before noon." },
    {
      sourceType: "app",
      sourceRef: "app:https://mail.google.com/mail/#all/seed-parcel",
      sourceUrl: "https://mail.google.com/mail/#all/seed-parcel",
      sourceLabel: "Gmail · mail.google.com",
    },
    pass,
  );
  s.feed.post(
    { title: "Dentist moved to Thu 15:00", body: "Lee Dental moved your cleaning from Wednesday to Thursday 15:00, same place." },
    {
      sourceType: "gmail",
      sourceRef: "gmail:seed-dentist",
      sourceUrl: "https://mail.google.com/mail/#all/seed-dentist",
      sourceLabel: "Lee Dental",
    },
    pass,
  );
  s.feed.post(
    { title: "Board meeting cancelled", body: "Tomorrow's 09:00 board meeting was cancelled by the organizer." },
    {
      sourceType: "calendar",
      sourceRef: "cal:seed-board",
      sourceUrl: "https://calendar.google.com/calendar/event?eid=seed",
      sourceLabel: "me@example.com",
    },
    pass,
  );
  s.feed.post(
    { title: "Humanoid robots reach a second carmaker", body: "A second automaker signed a pilot; relevant to your robotics interest." },
    {
      sourceType: "web",
      sourceRef: "web:example-news.com/robots",
      sourceUrl: "https://example-news.com/robots",
      sourceLabel: "example-news.com",
      searchQuery: "humanoid robot pilots",
    },
    "seed-news",
  );

  s.tracking.track(t.mainChatId, { title: "Sign the Acme PO", status: "Anna needs it signed by 5pm", urgent: true, dueDate: today(tz) });
  s.tracking.track(t.mainChatId, { title: "Renew car insurance", status: "Quote expires Friday" });

  s.schedules.create({ kind: "reminder", title: "Call the bank", chatId: t.mainChatId, timeZone: tz, when: { cron: "0 9 * * 1" } });
  s.schedules.create({
    kind: "task",
    title: "Weekly summary",
    prompt: "Summarize my week",
    chatId: t.mainChatId,
    timeZone: tz,
    when: { cron: "0 8 * * 5" },
  });

  const ws = join(t.dirs.userDir, "workspace");
  mkdirSync(join(ws, "reports"), { recursive: true });
  writeFileSync(join(ws, "reports/q3-summary.md"), "# Q3\n\nRevenue up 12%.\n");
  // An app in Settings → Connections, for its page and Back: nothing answers there, so it needs sign-in.
  await s.connectors.add({ url: "http://127.0.0.1:9/mcp", name: "Example Notes" }).catch(() => undefined);
  const skill = join(s.skills.dir, "weekly-report");
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: weekly-report\ndescription: Write the weekly report from Tracking items\n---\n\nList what closed this week.\n",
  );
  writeFileSync(
    join(ws, "chart.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  );

  // A pinned Space whose button saves state through window.krewbot (design §16).
  s.spaces.save(
    "reading-list",
    "Reading list",
    `<!doctype html><html><body><h1>Books</h1><p>Dune</p><button id="b">Mark read</button><p id="s">loading</p>
<script>
let state = { done: 0 };
const show = () => { document.getElementById("s").textContent = state.done + " done"; };
window.krewbot.load().then((saved) => { if (saved) state = saved; show(); });
document.getElementById("b").onclick = () => { state.done += 1; show(); try { window.krewbot.save(state); } catch (e) { document.getElementById("s").textContent = "save failed: " + e; } };
</script></body></html>`,
  );
  s.spaces.setPinned("reading-list", true);

  // One live browser on a small page, for the live view and take-over. Held, as a page waiting on the user
  // is: otherwise the next turn in the main chat (another UI test's message) closes it as finished.
  if (o.browser) {
    // The box fills the middle of the page (a tap on the live view's centre lands in it); what's typed in it
    // becomes the page's title, which the apps show. "Copyme" is a word to select and copy (at 9%, 17%).
    const page = `<title>Seeded page</title><h1>Hello from the browser</h1><p style="position:fixed;left:20px;top:110px;margin:0;font-size:60px">Copyme</p><input aria-label="Box" oninput="document.title = this.value" style="position:fixed;left:0;top:250px;width:100%;height:330px;font-size:60px"><div style="height:3000px"></div><script>onscroll = () => (document.title = "scrolled")</script>`;
    const { id: browserId } = await s.browsers.openPage(t.mainChatId, `data:text/html,${encodeURIComponent(page)}`);
    s.browsers.hold(browserId);
  }

  // Settings → Connections: two mail accounts and one choice changed from its default. Accounts only (no
  // passwords): nothing here reaches a mail server.
  const insert = s.db.query("INSERT INTO accounts (id, provider, email, scopes, status, connected_at) VALUES (?, 'imap', ?, '', 'ok', ?)");
  insert.run("seed-mail-1", "me@icloud.com", Date.now() - 2000);
  insert.run("seed-mail-2", "team@example.com", Date.now() - 1000);
  s.connections.setPermission("imap", "drafts", "ask");

  // A side chat with the Mac-only cards (the iPhone shows where to do them).
  const mac = s.chats.create("Mac requests");
  s.chats.addMessage(mac.id, "system", [
    { type: "card", card: "mac_access", access: { kind: "messages", reason: "To find Lee's address" } },
  ]);
  s.chats.addMessage(mac.id, "system", [
    { type: "card", card: "cookie_import", cookies: { browser: "chrome", site: "linkedin.com", reason: "To read your inbox" } },
  ]);

  // A side chat with an app that needs the Composio sign-in first.
  const connect = s.chats.create("Connect my mail");
  s.chats.addMessage(connect.id, "system", [
    { type: "card", card: "connector_request", connector: { name: "Gmail", url: "", action: "composio", reason: "To read your mail" } },
  ]);

  // A side chat with the password cards: a new password the site refused (it asks for the current one too, with
  // no saved login), one set, and a sign-up handed back.
  const passwords = s.chats.create("Password cards");
  const login = { browserId: "b9", site: "shop.example.com" };
  s.chats.addMessage(passwords.id, "system", [
    {
      type: "card",
      card: "browser",
      browser: {
        id: "b9",
        reason: "Create your account on shop.example.com: fill in the form yourself, then hand the browser back.",
        signup: "shop.example.com",
      },
      done: true,
    },
  ]);
  s.chats.addMessage(passwords.id, "system", [
    { type: "card", card: "browser_login", login: { ...login, site: "mail.example.com", newPassword: true }, done: true },
  ]);
  s.chats.addMessage(passwords.id, "system", [
    { type: "card", card: "browser_login", login: { ...login, newPassword: true, current: true, rejected: "Use at least 12 characters" } },
  ]);
}

function today(tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
