// The Feed's "What I look for" for the apps' UI tests: serve-for-clients.ts --interests=some|long|empty|guest.
// The worked-out topics are made up: nothing is read from chats here.
import type { TestServer } from "./harness.ts";

export async function seedInterests(t: TestServer, state: string): Promise<void> {
  const s = t.app.services;
  const own = {
    some: ["Jazz concerts in Boston", "Skip: crypto"],
    long: [
      "New restaurants in Cambridge and Somerville that take bookings for eight people",
      "Trains between Boston and New York: strikes, new timetables and price changes",
      "Research on sleep in children between six and ten years",
    ],
    empty: [],
    guest: ["Jazz concerts in Boston", "Skip: crypto"],
  }[state];
  if (!own) throw new Error(`--interests=${state}?`);
  for (const line of own) await s.interests.add(line);
  const names = {
    some: ["Road cycling"],
    long: ["Small models that run on a laptop without a network", "Restoring wooden sailing boats from the fifties"],
  }[state];
  let found = (names ?? []).map((name, i) => ({ id: `topic-${i}`, name }));
  const topics = s.interests.topics();
  topics.list = () => found;
  topics.remove = (id) => {
    const gone = found.find((f) => f.id === id);
    found = found.filter((f) => f !== gone);
    return gone?.name;
  };
}

/** "Your week ahead", as the Sunday post writes it. */
export function seedWeekAhead(t: TestServer): void {
  t.app.services.feed.post(
    {
      title: "Your week ahead",
      body: [
        "Wednesday: “Parents' evening” and “Dinner with Marco” overlap.",
        "Still to answer: “Anna's birthday dinner” (Friday).",
        "Due: “Pay the rent” (Tuesday).",
        "Evenings taken: Monday, Wednesday, Friday.",
      ].join("\n"),
      lines: true,
    },
    { sourceType: "calendar", sourceRef: "cal:week-2027-01-04" },
    "seed-week",
  );
}
