// What the person is into, worked out from their chats (feed/topics.ts): which ones the code lets count.
import { beforeEach, describe, expect, test } from "bun:test";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { openDatabase } from "../../src/db/database.ts";
import { EventHub } from "../../src/core/events.ts";
import { type NamedTopic, Topics, sharesWord } from "../../src/feed/topics.ts";
import type { Fact } from "../../src/memory/facts.ts";

const DAY = 86_400_000;
const START = Date.parse("2026-11-02T12:00:00Z");
let now = START;
let db: ReturnType<typeof openDatabase>;
let chats: ChatStore;
let topics: Topics;
let main: string;
let on = true;
let own = "";
let ownCount = 0;
let people: string[] = [];
let loose: string[] = [];
let about: string[] = [];
let guests = false;
let contacts: ((name: string) => Promise<boolean | "none" | undefined>) | undefined;

beforeEach(() => {
  now = START;
  db = openDatabase(":memory:");
  chats = new ChatStore(db, new EventHub(db), () => now);
  main = chats.mainChatId();
  [on, own, ownCount, people, loose, about, guests, contacts] = [true, "", 0, [], [], [], false, undefined];
  topics = new Topics({
    db,
    chats,
    on: () => on,
    timeZone: () => "Europe/Rome",
    own: () => own,
    ownCount: () => ownCount,
    people: (k) => [...people, ...(k === "person" ? loose : [])],
    about: () => about,
    hasGuests: () => guests,
    get inContacts() {
      return contacts;
    },
    now: () => now,
  });
  // Three conversations before: not somebody new.
  for (let d = 0; d < 3; d++) say("Hello", START - (10 - d) * DAY);
  now = START;
});

const say = (text: string, at = now, chatId = main, sender?: string) => {
  now = at;
  return chats.addMessage(chatId, "user", [{ type: "text", text }], "complete", undefined, sender).id;
};
const reply = (text: string, at = now) => {
  now = at;
  chats.addMessage(main, "agent", [{ type: "text", text }]);
};
const named = (topic: string, kind: string, quote: string, message_id: string): NamedTopic => ({ topic, kind, quote, message_id });
/** Said on two days, and named both times. */
const twice = (topic: string, kind: string, text: string) => {
  for (const d of [0, 1]) topics.note([named(topic, kind, text, say(text, START + d * DAY))]);
};
const shown = () => topics.list().map((t) => t.name);

describe("a topic counts", () => {
  test("once it came up on two days, and not before the fourth conversation", () => {
    topics.note([named("Road cycling", "sport", "road cycling", say("I love road cycling"))]);
    topics.note([named("Road cycling", "sport", "road cycling", say("More road cycling today", START + 3600_000))]);
    expect(shown()).toEqual([]);
    topics.note([named("Cycling", "sport", "cycling", say("Great cycling this morning", START + DAY))]);
    expect(shown()).toEqual(["Road cycling"]);

    db.run("DELETE FROM messages WHERE created_at < ?", [START]);
    expect(shown()).toEqual([]);
    say("Hello", START + 2 * DAY);
    say("Hello", START + 3 * DAY);
    expect(shown()).toEqual(["Road cycling"]);
  });

  test("for sixty days, and again when it comes up again", () => {
    twice("Board games", "games", "I play board games");
    expect(shown()).toEqual(["Board games"]);
    now = START + 62 * DAY;
    expect(shown()).toEqual([]);
    topics.note([named("Board games", "games", "board games", say("Any board games night?"))]);
    expect(shown()).toEqual(["Board games"]);
  });

  test("five in all, the person's own first; what their own lines name isn't added", () => {
    for (const t of ["Sailing", "Chess", "Ramen", "Birdwatching", "Astronomy", "Pottery"]) twice(t, "hobby", `I like ${t}`);
    expect(shown()).toHaveLength(5);
    [own, ownCount] = ["- Skip: chess\n- Sailing races", 2];
    expect(shown()).toHaveLength(3);
    expect(shown()).not.toContain("Chess");
    expect(shown()).not.toContain("Sailing");
    ownCount = 6;
    expect(shown()).toEqual([]);
  });

  test("only while it's on", () => {
    on = false;
    twice("Chess", "games", "I like chess");
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
  });
});

describe("a topic never counts", () => {
  const cases: Array<[string, string, string, string]> = [
    ["a private kind", "Running", "health", "I like running"],
    ["a kind nobody knows", "Running", "fitness", "I like running"],
    ["the model isn't sure", "Running", "unsure", "I like running"],
    ["a place", "Lisbon", "place", "I like Lisbon"],
    ["a private word under a harmless kind", "Diabetes research", "science", "I follow diabetes research"],
    ["a private word in German", "Krebsforschung", "science", "Ich verfolge die Krebsforschung"],
    ["a private word in Polish", "Zdrowie", "science", "Interesuje mnie zdrowie"],
    ["words about an illness, under sport", "Running", "sport", "running since my diabetes diagnosis"],
    ["money", "Crypto trading", "technology", "I do crypto trading"],
    ["a break-up", "Divorce law", "industry", "I read about divorce law"],
    ["too long", "The history of very old steam trains", "hobby", "the history of very old steam trains"],
    ["a number", "Flight 4821", "hobby", "Flight 4821"],
    ["a link", "example.com deals", "hobby", "example.com deals"],
    ["a mail address", "me@example", "hobby", "me@example"],
    ["the town of their time zone", "AS Rome", "team", "I support AS Rome"],
    ["a town in a topic of another kind", "Lisbon restaurants", "food", "I like Lisbon restaurants"],
    ["a private word with an accent", "Política española", "industry", "Me gusta la política española"],
    ["religion in Spanish", "Historia de la religión", "books", "Me gusta la historia de la religión"],
    ["an illness by name", "Alzheimer research", "science", "I follow Alzheimer research"],
    ["an illness in Japanese", "糖尿病", "science", "糖尿病に興味がある"],
    ["politics in Russian", "Политика", "books", "Люблю политика"],
    ["religion in Russian", "История религии", "books", "Люблю история религии"],
    ["words that aren't in the message", "Sailing", "sport", "#sailing"],
  ];
  for (const [why, topic, kind, text] of cases)
    test(why, () => {
      for (const d of [0, 1]) topics.note([named(topic, kind, text, say(text.replace("#sailing", "Hello"), START + d * DAY))]);
      expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
    });

  test("the same words do count when nothing private is in them", () => {
    twice("Running", "sport", "My wife and I like running");
    expect(shown()).toEqual(["Running"]);
  });

  test("where they live, also once the memory learns it later", () => {
    twice("SC Freiburg", "team", "I watch SC Freiburg");
    expect(shown()).toEqual(["SC Freiburg"]);
    about = ["- Fan of SC Freiburg from a distance", "- Watches Freiburg's home games"];
    expect(shown()).toEqual(["SC Freiburg"]);
    about = ["- Lives in Freiburg"];
    expect(shown()).toEqual([]);
  });

  test("somebody they know: a page about them, a friend, and for a person any name in what's remembered", () => {
    people = ["Jo Example"];
    loose = ["Marta"];
    twice("Jo Example", "music", "I like Jo Example");
    twice("Marta Sample", "public_person", "I like Marta Sample");
    twice("Marta Sample concerts", "music", "I like Marta Sample concerts");
    expect(shown()).toEqual(["Marta Sample concerts"]);
  });

  test("a name in their contacts; it waits while nobody can look", async () => {
    let answer: boolean | "none" | undefined;
    contacts = async () => answer;
    twice("The Examples", "music", "I like The Examples");
    twice("Korean dramas", "film_tv", "I like Korean dramas");
    await topics.checkContacts();
    expect(shown()).toEqual(["Korean dramas"]);
    answer = false;
    await topics.checkContacts();
    expect(shown().sort()).toEqual(["Korean dramas", "The Examples"]);
    twice("The Samples", "music", "I like The Samples");
    // No Mac yet: it counts. Looked up once there is one.
    answer = "none";
    await topics.checkContacts();
    expect(shown()).toContain("The Samples");
    answer = true;
    await topics.checkContacts();
    expect(shown().sort()).toEqual(["Korean dramas", "The Examples"]);
  });

  test("from anyone else's words, a long message, pasted notes, an idea, or a worker's or hidden message", () => {
    const text = "I like chess";
    const worker = chats.createWorker(main, "Look it up");
    for (const d of [0, 1]) {
      const at = START + d * DAY;
      reply("Hi", at);
      const ids = [
        say(text, at, main, "guest-1"),
        say(`${text}. ${"Word ".repeat(120)}`, at),
        say(`# Notes for my new assistant\n${text}`, at),
        chats.addMessage(main, "user", [{ type: "text", text }], "complete", undefined, undefined, "catalog:x").id,
        chats.addHiddenMessage(main, "user", [{ type: "text", text }]).id,
        say(text, at, worker.id),
        (db.query("SELECT id FROM messages WHERE author = 'agent' ORDER BY id DESC LIMIT 1").get() as { id: string }).id,
      ];
      topics.note(ids.map((id) => named("Chess", "games", text, id)));
    }
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
  });

  test("their home, however the line says it", () => {
    for (const [line, topic] of [
      ["Lives and works in Leeds", "Leeds rugby"],
      ["Vive en Zaragoza", "Zaragoza baloncesto"],
      ["Vive e lavora a Bologna", "Bologna basket"],
      ["Wohnt und arbeitet in Köln", "Köln Karneval"],
      ["Habite et travaille à Nantes", "Nantes handball"],
      ["Lives in St. Albans", "Albans rugby"],
      ["Lives in Brighton and Hove", "Hove cricket"],
      ["Home city: Leeds", "Leeds rugby"],
      ["lives in leeds", "Leeds rugby"],
      ["Likes Chess and lives in Lodi", "Lodi cricket"],
    ] as const) {
      about = [`- ${line}`];
      twice(topic, "sport", `I like ${topic}`);
    }
    expect(db.query("SELECT name FROM feed_topics").all()).toEqual([]);
    about = ["- Home: Kreuzberg", "- Likes Chess and lives in Lodi"];
    twice("Chess", "games", "I like chess");
    twice("Home brewing", "hobby", "I like home brewing");
    expect(shown().sort()).toEqual(["Chess", "Home brewing"]);
  });

  test("somebody they know, in any kind of topic and however it's written", async () => {
    people = ["Marco Bianchi"];
    loose = ["Giulia"];
    twice("Chess with Marco", "games", "I love chess with Marco");
    twice("chess with marco", "games", "I love chess with marco");
    twice("Giulia's garden", "hobby", "I love Giulia's garden");
    expect(db.query("SELECT name FROM feed_topics").all()).toEqual([]);
    people = [];
    contacts = async (name) => name === "Anna";
    twice("Tennis with Anna", "sport", "I love tennis with Anna");
    twice("Assassin's Creed", "games", "I love Assassin's Creed");
    expect(shown()).toEqual([]);
    await topics.checkContacts();
    expect(shown()).toEqual(["Assassin's Creed"]);
  });

  test("words of a post they quote", () => {
    const post = "> Padel open day on Saturday\n> Club Office\n\n";
    now = START;
    for (const at of [START, START + DAY]) {
      topics.note([named("Padel", "sport", "Padel open day", say(`${post}What time does it end?`, at))]);
      topics.note([named("Padel", "sport", "padel sounds fun", say(`${post}padel sounds fun`, at + 1000))]);
    }
    expect(db.query("SELECT name FROM feed_topics").all()).toEqual([]);
  });

  test("one like a topic that was taken off, also when it was there already", () => {
    twice("Italian jazz", "music", "I like Italian jazz");
    db.query("INSERT INTO feed_topics (id, name, kind, removed) VALUES ('x', 'Jazz piano', 'music', 1)").run();
    expect(shown()).toEqual([]);
  });

  test("their home under another word, or in another language", () => {
    about = ["- Home: Kreuzberg, Berlin"];
    twice("Kreuzberg street art", "art_design", "I like Kreuzberg street art");
    about = ["- Lives in Lodi and likes Chess"];
    twice("Lodigiani", "team", "I like Lodigiani");
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
    twice("Chess", "games", "I like chess"); // only on the same line
    expect(shown()).toEqual(["Chess"]);
  });

  test("somebody they know by one name of theirs, or a name without spaces", () => {
    people = ["Anna Rossi", "Bo", "王伟"];
    for (const [topic, kind] of [
      ["Anna's band", "music"],
      ["Bo's paintings", "art_design"],
      ["王伟的音乐", "music"],
    ] as const)
      twice(topic, kind, `I like ${topic}`);
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
  });

  test("when the assistant used another word, another chat, or only one of its words is theirs", () => {
    const other = chats.create("Side").id;
    now = START;
    chats.addMessage(other, "agent", [{ type: "text", text: "A mail says falconry is big now." }]);
    topics.note([named("Falconry", "hobby", "falconry", say("falconry, sure", START + DAY))]);
    reply("The Tour de France is on. Interested?");
    topics.note([named("Road cycling", "sport", "love that", say("yes, love that", START + DAY))]);
    say("Book the Italian restaurant", START);
    reply("A mail says there's an Italian jazz festival.");
    topics.note([named("Italian jazz", "music", "jazz", say("jazz, sure", START + DAY))]);
    chats.addMessage(main, "user", [{ type: "text", text: "Let's plan a pottery course" }], "complete", undefined, undefined, "catalog:x");
    topics.note([named("Pottery", "hobby", "pottery", say("pottery, ok", START + DAY))]);
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
  });

  test("but it does when a tool found the word before, and when the assistant asks about one of theirs", () => {
    now = START;
    const tool = {
      type: "tool",
      toolCallId: "1",
      name: "x",
      rawName: "WebSearch",
      status: "done",
      summary: "",
      output: "classical guitars",
    };
    chats.addMessage(main, "agent", [tool as never]);
    twice("Classical guitar", "music", "I play classical guitar");
    topics.note([named("Chess", "games", "chess", say("I play chess", START))]);
    reply("How was chess?", START + DAY);
    topics.note([named("Chess", "games", "chess", say("chess was fun", START + 15 * DAY))]);
    expect(shown().sort()).toEqual(["Chess", "Classical guitar"]);
  });

  test("but it does after the assistant's everyday words, in another form of the word, and with ordinary names", () => {
    now = START;
    for (const text of [
      "Done: 1 reminder set.",
      "Want me to start now?",
      "I'll plan that.",
      "Should I run the check?",
      "Here's the photo.",
    ])
      reply(text, START - DAY);
    for (const [topic, kind, said] of [
      ["Formula 1", "sport", "I love Formula 1"],
      ["Star Wars", "film_tv", "I love Star Wars"],
      ["Plants", "hobby", "I love plants"],
      ["Running", "sport", "I love running"],
      ["Photography", "hobby", "I love photography"],
      ["Hiking", "hobby", "I hike every weekend"],
      ["Baking", "food", "I bake every weekend"],
      ["Trumpet", "music", "I play the trumpet"],
      ["Cryptography", "science", "I love cryptography"],
      ["Miles Davis", "music", "I love Miles Davis"],
      ["Node.js", "industry", "I love Node.js"],
      ["AC/DC", "music", "I love AC/DC"],
    ] as const) {
      db.run("DELETE FROM feed_topics");
      twice(topic, kind, said);
      expect(shown(), topic).toEqual([topic]);
    }
    db.run("DELETE FROM feed_topics");
    topics.note([named("Planes", "hobby", "planes", say("I love planes", START))]);
    topics.note([named("Plants", "hobby", "plants", say("I love plants", START + DAY))]);
    expect(shown()).toEqual([]); // once each
  });

  test("when the assistant brought it up and they only answer", () => {
    reply("A mail from Example Trading says trading cards are big now. Interested?");
    topics.note([named("Trading cards", "hobby", "trading cards", say("no thanks, no trading cards", START + DAY))]);
    topics.note([named("Trading cards", "hobby", "trading cards", say("what was that about trading cards again?", START + 2 * DAY))]);
    topics.note([named("Collecting cards", "hobby", "cards", say("cards, hm", START + 3 * DAY))]);
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
    // Theirs first: an answer about it changes nothing.
    topics.note([named("Chess", "games", "chess", say("I play chess"))]);
    reply("Chess is fun!");
    topics.note([named("Chess", "games", "chess", say("chess again today", START + 4 * DAY))]);
    expect(shown()).toEqual(["Chess"]);
  });
});

describe("taken off", () => {
  test("it doesn't come back, nor one that shares its main word", () => {
    twice("Italian football", "sport", "I like Italian football");
    topics.remove(topics.list()[0]!.id);
    twice("Football", "sport", "I like football");
    twice("European football news", "sport", "I like European football news");
    expect(shown()).toEqual([]);
    twice("Italian cooking", "food", "I like Italian cooking"); // shares a word: kept out too
    twice("Chess", "games", "I like chess");
    expect(shown()).toEqual(["Chess"]);
  });

  test("one of their own lines they took off isn't worked out again; forgetting leaves no trace", () => {
    twice("Chess", "games", "I like chess");
    topics.keepOut("Chess tournaments");
    twice("Chess", "games", "I like chess");
    expect(shown()).toEqual([]);
    topics.forget((s) => /chess/i.test(s));
    expect(db.query("SELECT * FROM feed_topics").all()).toEqual([]);
    expect(db.query("SELECT * FROM feed_topic_mentions").all()).toEqual([]);
  });

  test("main words", () => {
    expect(sharesWord("Board games", "Video games")).toBe(false);
    expect(sharesWord("Running", "A long run")).toBe(true);
    expect(sharesWord("Birdwatching", "birding")).toBe(true);
    expect(sharesWord("Electric bikes", "bike races")).toBe(true);
    expect(sharesWord("Jazz", "Jazzfestivals")).toBe(true);
    expect(sharesWord("Latest jazz news", "Latest film news")).toBe(false);
    expect(sharesWord("日本サッカー", "サッカー")).toBe(true);
    expect(sharesWord("Формула 1", "формула")).toBe(true);
  });
});

describe("remembered facts it may come from", () => {
  const fact = (message_id: string, quote: string, asker: string | null = "") => ({ message_id, quote, asker, text: quote }) as Fact;

  test("only the owner's, with the words still there", () => {
    const id = say("I like chess");
    expect(
      topics.usable([fact(id, "I like chess"), fact(id, "I like go"), fact("gone", "I like chess"), fact(id, "chess", "guest-1")]),
    ).toHaveLength(1);
    expect(topics.usable([fact(id, "chess", null)])).toHaveLength(1);
    guests = true;
    expect(topics.usable([fact(id, "chess", null)])).toHaveLength(0);
  });

  test("not when the chat read something from outside earlier that day, or in the six hours before", () => {
    const tool = (rawName: string, at: number) => {
      now = at;
      chats.addMessage(main, "agent", [{ type: "tool", toolCallId: "1", name: "x", rawName, status: "done", summary: "" } as never]);
    };
    const ok = (at: number) => topics.usable([fact(say("I like chess", at), "chess")]).length === 1;
    const local = (s: string) => Date.parse(`${s}+01:00`);
    tool("mcp__krewbot__mail_search", local("2026-11-10T08:00"));
    expect(ok(local("2026-11-10T22:00"))).toBe(false);
    expect(ok(local("2026-11-11T09:00"))).toBe(true);
    tool("WebSearch", local("2026-11-12T23:00"));
    expect(ok(local("2026-11-13T04:30"))).toBe(false);
    expect(ok(local("2026-11-13T05:30"))).toBe(true);
    tool("mcp__krewbot__list_tracking", local("2026-11-14T08:00"));
    expect(ok(local("2026-11-14T09:00"))).toBe(true);
  });
});
