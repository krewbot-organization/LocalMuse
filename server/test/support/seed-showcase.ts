// Demo content for the README screenshots (serve-for-clients.ts --showcase, apps/scripts/screenshots.sh).
// Runs after seed-ui.ts and makes every screen look like a real day with KrewBot. Everything here is made
// up: example.com addresses, generic names, no real accounts.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Part, ToolPart } from "../../src/protocol/models.ts";
import { friendlyToolName, toolPhrases, toolSummary } from "../../src/turns/tool-display.ts";
import type { TestServer } from "./harness.ts";

const RESTAURANT = "Osteria Verde";
const HOST = "osteriaverde.example.com";

export async function seedShowcase(t: TestServer, opts: { theme?: "light" | "dark" } = {}): Promise<void> {
  const s = t.app.services;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (opts.theme) s.settings.file.update((d) => void (d.appearance = { ...d.appearance, theme: opts.theme }));
  s.settings.file.update((d) => void (d.user = { name: "Alex" }));

  // The UI-test chats that would look odd in a README: archive the Mac-only cards chat.
  for (const c of s.chats.list()) if (c.title === "Mac requests") s.chats.setArchived(c.id, true);

  // Side chats with believable previews (oldest first: the list shows the latest on top).
  const vendors = s.chats.list().find((c) => c.title === "Vendors");
  if (vendors) {
    s.chats.addMessage(vendors.id, "user", [{ type: "text", text: "Did Acme's October invoice get paid?" }]);
    s.chats.addMessage(vendors.id, "agent", [
      { type: "text", text: "Yes, paid on the 3rd. The next one is due December 1; I'll remind you the week before." },
    ]);
  }
  const kitchen = s.chats.create("Kitchen quotes");
  s.chats.addMessage(kitchen.id, "user", [{ type: "text", text: "Compare the three kitchen quotes when they're all in." }]);
  s.chats.addMessage(kitchen.id, "agent", [
    {
      type: "text",
      text: "All three are in. Northside Builders is lowest at $14,200 and can start January 12; the table is in Library › home/kitchen-quotes.md.",
    },
  ]);
  const lisbon = s.chats.create("Lisbon in December");
  s.chats.addMessage(lisbon.id, "user", [{ type: "text", text: "Find flights to Lisbon for the first week of December." }]);
  s.chats.addMessage(lisbon.id, "agent", [
    {
      type: "text",
      text: "Best option: nonstop Tue Dec 1, back Sun Dec 6, $612 round trip. I'm tracking the price and will tell you if it drops.",
    },
  ]);

  // The seeded live browser becomes the restaurant's booking page the conversation below talks about.
  const browser = s.browsers.list().find((b) => b.chatId === t.mainChatId);
  if (browser) {
    const page = s.browsers.forAgent(browser.id, t.mainChatId);
    await page.goto(`data:text/html,${encodeURIComponent(BOOKING_PAGE)}`).catch(() => {});
  }

  // The main chat: book dinner through the browser, with the final click waiting for approval.
  const main = t.mainChatId;
  s.chats.addMessage(main, "user", [
    { type: "text", text: "Can you book dinner for two on Friday around 7:30? Somewhere Italian near the office, not too loud." },
  ]);
  const action = `Click “Reserve” on ${HOST}\nTable for 2 · Fri 7:30 PM`;
  const approval = s.approvals.queue(
    main,
    "browser_click",
    JSON.stringify({
      kind: "krewbot",
      tool: "browser_click",
      args: { browser: browser?.id ?? "b1", url: `https://${HOST}/book`, name: "Reserve" },
    }),
    action,
  );
  const parts: Part[] = [
    {
      type: "text",
      text: `${RESTAURANT} is a ten-minute walk from the office and reviewers say the back room is quiet. Checking their booking page.`,
    },
    tool("browser_open", { url: `https://${HOST}/book` }, "done", `Opened browser ${browser?.id ?? "b1"}.`),
    tool(
      "browser_snapshot",
      { browser: browser?.id ?? "b1" },
      "done",
      "- heading “Book a table”\n- button “7:00 PM”\n- button “7:30 PM”\n- button “Reserve”",
    ),
    tool("browser_click", { browser: browser?.id ?? "b1", ref: "e14" }, "done", "Clicked “7:30 PM”."),
    {
      ...tool(
        "browser_click",
        { browser: browser?.id ?? "b1", ref: "e21" },
        "awaiting_approval",
        `This needs the user's approval and is queued as #${approval.id}.`,
      ),
      approvalId: approval.id,
    },
    {
      type: "text",
      text: "Friday at 7:30 is free in the quiet room. Approve and I'll book it and add it to your calendar.",
    },
  ];
  s.chats.addMessage(main, "agent", parts);

  // More Feed posts, from a few kinds of source.
  s.feed.post(
    { title: "Package arriving today", body: "Your order from Example Outfitters is out for delivery, expected between 2 and 5pm." },
    {
      sourceType: "gmail",
      sourceRef: "gmail:showcase-package",
      sourceUrl: "https://mail.example.com/showcase-package",
      sourceLabel: "Example Outfitters",
    },
    "showcase",
  );
  s.feed.post(
    { title: "Lisbon fare dropped to $574", body: "The Dec 1 nonstop you're watching is $38 cheaper than yesterday." },
    {
      sourceType: "web",
      sourceRef: "web:fares.example.com/lis",
      sourceUrl: "https://fares.example.com/lis",
      sourceLabel: "fares.example.com",
      searchQuery: "Lisbon fares December",
    },
    "showcase-news",
  );
  s.feed.post(
    { title: "Team offsite moved to the 19th", body: "Jordan moved the offsite from the 12th to the 19th; the agenda is unchanged." },
    {
      sourceType: "calendar",
      sourceRef: "cal:showcase-offsite",
      sourceUrl: "https://calendar.example.com/offsite",
      sourceLabel: "alex@example.com",
    },
    "showcase",
  );

  // More Tracking items.
  s.tracking.track(main, {
    title: "Dinner Friday at 7:30",
    status: `${RESTAURANT} is holding the table; waiting for your okay`,
    dueDate: nextFriday(tz),
  });
  s.tracking.track(lisbon.id, { title: "Lisbon flights", status: "Watching the Dec 1 nonstop; lowest so far $574" });
  s.tracking.track(kitchen.id, { title: "Pick a kitchen contractor", status: "Northside can start Jan 12 if you confirm by Friday" });

  // Library: a few documents and two real images.
  const ws = join(t.dirs.userDir, "workspace");
  for (const d of ["trips", "home", "notes"]) mkdirSync(join(ws, d), { recursive: true });
  writeFileSync(
    join(ws, "trips/lisbon-itinerary.md"),
    "# Lisbon, Dec 1–6\n\n- Tue: arrive, Alfama walk\n- Wed: Belém\n- Thu: Sintra day trip\n",
  );
  writeFileSync(
    join(ws, "home/kitchen-quotes.md"),
    "# Kitchen quotes\n\n| Contractor | Quote | Start |\n|---|---|---|\n| Northside Builders | $14,200 | Jan 12 |\n| Harbor & Co | $15,900 | Feb 2 |\n| Oak Street Renovation | $17,350 | Jan 20 |\n",
  );
  writeFileSync(
    join(ws, "notes/dinner-shortlist.md"),
    `# Dinner shortlist\n\n1. ${RESTAURANT}: quiet back room\n2. Little Fig: great pasta, loud\n`,
  );
  writeFileSync(join(ws, "budget-2026.csv"), "month,spent\nJan,2410\nFeb,2280\nMar,2655\n");
  writeFileSync(join(ws, "chart.png"), barChart());
  writeFileSync(join(ws, "trips/lisbon-sunset.png"), sunset());

  // A Space with some design to it.
  s.spaces.save("lisbon-trip", "Lisbon trip", LISBON_SPACE);
  s.spaces.setPinned("lisbon-trip", true);
}

function tool(rawName: string, input: Record<string, unknown>, status: ToolPart["status"], output: string): ToolPart {
  const titles: Record<string, string> = {
    browser_open: "Open a browser",
    browser_snapshot: "Read the page",
    browser_click: "Click",
    browser_type: "Type into a field",
  };
  const raw = `mcp__krewbot__${rawName}`;
  const name = friendlyToolName(raw, (n) => titles[n]);
  // Each step 4 s after the one before, taking 3 s: the reply's "How I did this · 3 steps · 11s".
  const startedAt = Date.now() - 60_000 + showcaseSteps++ * 4000;
  return {
    type: "tool",
    toolCallId: `toolu_showcase_${crypto.randomUUID().slice(0, 8)}`,
    name,
    rawName: raw,
    status,
    summary: toolSummary(raw, input),
    ...toolPhrases(name, raw, input),
    startedAt,
    ...(status === "done" ? { endedAt: startedAt + 3000 } : {}),
    input: JSON.stringify(input),
    output,
  };
}
let showcaseSteps = 0;

function nextFriday(tz: string): string {
  const d = new Date();
  d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7 || 7));
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const BOOKING_PAGE = `<!doctype html><meta charset="utf-8"><title>${RESTAURANT} · Book a table</title>
<style>body{font-family:-apple-system,sans-serif;margin:32px;color:#2b2b2b}button{margin:4px;padding:8px 14px;border-radius:8px;border:1px solid #bbb;background:#fff}.on{background:#2f6b4f;color:#fff}</style>
<h1>${RESTAURANT}</h1><h2>Book a table</h2><p>Friday · 2 guests</p>
<button>7:00 PM</button><button class="on">7:30 PM</button><button>8:15 PM</button>
<p><label>Notes <input value="Quiet table, please"></label></p><button class="on">Reserve</button>`;

const LISBON_SPACE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;--ink:#2a2420;--muted:#7a6e66;--card:#fff;--bg:#f7f1ea;--accent:#e0704f}
@media (prefers-color-scheme:dark){:root{--ink:#f2ebe4;--muted:#b0a49a;--card:#2a2522;--bg:#1d1916}}
body{margin:0;padding:20px;font-family:-apple-system,system-ui,sans-serif;background:var(--bg);color:var(--ink)}
h1{font-size:26px;margin:0 0 4px}.sub{color:var(--muted);margin:0 0 18px}
.day{background:var(--card);border-radius:14px;padding:14px 16px;margin-bottom:10px;display:flex;gap:14px;align-items:center}
.d{font-weight:700;color:var(--accent);width:44px}.t{font-weight:600}.n{color:var(--muted);font-size:14px}
.bar{height:8px;border-radius:4px;background:rgba(128,128,128,.2);overflow:hidden;margin:18px 0 6px}.bar i{display:block;height:100%;width:60%;background:var(--accent)}
</style></head><body>
<h1>Lisbon trip</h1><p class="sub">Dec 1 – 6 · 2 travelers</p>
<div class="day"><span class="d">Tue</span><div><div class="t">Arrive, Alfama walk</div><div class="n">Check in 3pm · Dinner near Largo do Chafariz</div></div></div>
<div class="day"><span class="d">Wed</span><div><div class="t">Belém</div><div class="n">Tower, monastery, pastries</div></div></div>
<div class="day"><span class="d">Thu</span><div><div class="t">Sintra day trip</div><div class="n">Train from Rossio 9:11</div></div></div>
<div class="day"><span class="d">Fri</span><div><div class="t">LX Factory, sunset at Miradouro</div><div class="n">Free afternoon</div></div></div>
<div class="bar"><i></i></div><p class="n">Budget: $1,480 of $2,400 planned</p>
</body></html>`;

// ---- tiny PNG writer, for Library images that look like something ----

function png(w: number, h: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) raw.set(pixel(x, y), y * (w * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Bun.hash.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function barChart(): Buffer {
  const values = [0.45, 0.6, 0.52, 0.75, 0.68];
  const w = 400,
    h = 400;
  return png(w, h, (x, y) => {
    const slot = Math.floor((x - 40) / 66);
    const inBar = x >= 40 && slot < values.length && (x - 40) % 66 < 42 && y > h - 30 - values[slot]! * (h - 70) && y < h - 30;
    if (inBar) return slot === values.length - 1 ? [224, 112, 79] : [118, 150, 132];
    if (y === h - 30 && x > 30 && x < w - 20) return [180, 170, 160];
    return [250, 246, 241];
  });
}

function sunset(): Buffer {
  const w = 400,
    h = 400;
  return png(w, h, (x, y) => {
    const t = y / h;
    const sun = Math.hypot(x - 250, y - 270) < 50;
    if (y > 290) return [Math.round(40 + 30 * t), Math.round(60 + 20 * t), Math.round(90 + 10 * t)];
    if (sun) return [255, 214, 140];
    return [Math.round(250 - 30 * t), Math.round(170 - 60 * t), Math.round(120 + 40 * t)];
  });
}
