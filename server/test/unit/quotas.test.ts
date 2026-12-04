import { expect, test } from "bun:test";
import { Quotas } from "../../src/core/quotas.ts";

const GB = 1024 ** 3;

function setup() {
  const disks: Record<string, { total: number; free: number }> = {
    "/data": { total: 10 * GB, free: 9 * GB },
    "/data/files/storage": { total: 10 * GB, free: 10 * GB },
  };
  const mem = { total: 2 * GB, available: 2 * GB };
  const dev = { cap: { mac: 2, mobile: 3 }, use: { mac: 0, mobile: 0 } };
  let mounted = true;
  let hosted = true;
  const q = new Quotas({
    hosted: () => hosted,
    volume: "/data",
    storage: () => (mounted ? "/data/files/storage" : undefined),
    memory: () => mem,
    devices: () => dev,
    statfs: (p) => {
      const d = disks[p];
      if (!d) throw new Error("ENOENT");
      return d;
    },
  });
  return { q, disks, mem, dev, unmount: () => (mounted = false), selfHosted: () => (hosted = false) };
}

test("D229: the agent is told once at 80% and once at 95%, again only after use drops back", () => {
  const { q, disks } = setup();
  q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  disks["/data/files/storage"]!.free = 1.5 * GB; // 85%
  q.check();
  const [note] = q.takeAgentNotes();
  expect(note).toContain("Storage folder (/data/files/storage, the plan's limit): 85% used (8.5 GB of 10 GB)");
  expect(note).toContain("ask before deleting");
  q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  disks["/data/files/storage"]!.free = 0.3 * GB; // 97%
  q.check();
  expect(q.takeAgentNotes()[0]).toContain(": 97% used");
  // A small swing doesn't warn again; going back well under does.
  disks["/data/files/storage"]!.free = 0.6 * GB; // 94%
  q.check();
  disks["/data/files/storage"]!.free = 0.3 * GB;
  q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  disks["/data/files/storage"]!.free = 5 * GB;
  q.check();
  disks["/data/files/storage"]!.free = 1.5 * GB;
  q.check();
  expect(q.takeAgentNotes()).toHaveLength(1);
});

test("D229: memory warns only when it stays high (three checks in a row)", () => {
  const { q, mem } = setup();
  mem.available = 0.2 * GB; // 90%
  q.check();
  q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  mem.available = 2 * GB;
  q.check();
  mem.available = 0.2 * GB;
  q.check();
  q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  q.check();
  expect(q.takeAgentNotes()[0]).toContain("Memory: 90% used");
});

test("D229: devices at the cap warn; the status lists every quota; an unmounted folder is left out", () => {
  const { q, dev, unmount } = setup();
  dev.use.mobile = 3;
  q.check();
  expect(q.takeAgentNotes()[0]).toContain("Paired iPhones and iPads: 100% used (3 of 3)");
  const status = q.status();
  for (const label of ["Storage folder", "Assistant's disk", "Memory", "Paired Macs: 0 of 2"]) expect(status).toContain(label);
  unmount();
  expect(q.status()).not.toContain("Storage folder");
});

test("D229: on a Mac or the person's own server only the devices are watched: a full disk there isn't a KrewBot limit", () => {
  const { q, disks, mem, selfHosted } = setup();
  selfHosted();
  disks["/data"]!.free = 0.1 * GB;
  mem.available = 0.1 * GB;
  for (let i = 0; i < 4; i++) q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  expect(q.status()).toBe("- Paired Macs: 0 of 2 (0%)\n- Paired iPhones and iPads: 0 of 3 (0%)");
});

test("D235: the month's running hours are watched at 80% and 95%, shown in the status, and only hosted", () => {
  let hosted = true;
  const hours = { used: 100, budget: 232 };
  const q = new Quotas({
    hosted: () => hosted,
    volume: "/data",
    storage: () => undefined,
    hours: () => hours,
    statfs: () => ({ total: 0, free: 0 }),
  });
  q.check();
  expect(q.takeAgentNotes()).toEqual([]);
  expect(q.status()).toBe("- Running hours this month (resets on the 1st, UTC): 100 of 232 hours (43%)");
  hours.used = 190.5; // 82%
  q.check();
  const [note] = q.takeAgentNotes();
  expect(note).toContain("Running hours this month (resets on the 1st, UTC): 82% used (190.5 of 232 hours)");
  expect(note).toContain("Settings → Plan");
  hours.used = 221; // 95%
  q.check();
  expect(q.takeAgentNotes()[0]).toContain("95% used");
  hosted = false;
  expect(q.status()).toBe("Nothing measurable here.");
});

test("D235: a warning on a quota the plan sets says a bigger plan has more, and that only the owner can change it", () => {
  const { q, disks } = setup();
  disks["/data/files/storage"]!.free = 1 * GB;
  q.check();
  expect(q.takeAgentNotes()[0]).toContain("a bigger plan (Plus or Pro) has more: the account's owner can change it");
  // The volume is the same size on every plan: no upgrade said for it.
  disks["/data"]!.free = 1 * GB;
  q.check();
  expect(q.takeAgentNotes()[0]).not.toContain("bigger plan");
});
