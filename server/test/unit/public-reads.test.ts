import { expect, test } from "bun:test";
import { dataLinks, type NeutralCall } from "../../src/permissions/guard.ts";
import { privateQuery, publicSearchLink } from "../../src/permissions/search.ts";

test("the request can name a public subject without granting other subjects or extra fields", () => {
  const text = "Compare Airbnb and www.stripe.com";
  const allowed = (query: string) => publicSearchLink(new URL("https://research.invalid/?" + query), text);
  expect(allowed("page=Airbnb&format=json")).toBe(true);
  expect(allowed("url=stripe.com&timestamp=20100601")).toBe(true);
  expect(allowed("url=stripe.com.other.invalid&timestamp=20100601")).toBe(false);
  expect(allowed("page=Airbnb&page=Airbnb")).toBe(false);
  expect(allowed("page=Airbnb&action=delete")).toBe(false);
  expect(allowed("page=Airbnb&format=unrelated")).toBe(false);
});

test("calendar dates require a date field and a real day", () => {
  const query = (params: string) => privateQuery(new URL("https://research.invalid/?" + params));
  expect(query("timestamp=20100601")).toBeUndefined();
  expect(query("date=20240229")).toBeUndefined();
  for (const params of ["date=20230229", "id=20100601", "timestamp=20100601&passport=AB1234567"])
    expect(query(params)?.kind).toBe("private-search");
});

test("an archive timestamp must include a real date and clock time", () => {
  const allowed = (stamp: string) => publicSearchLink(new URL("https://archive.invalid/?url=stripe.com&timestamp=" + stamp), "");
  expect(allowed("20100601145301")).toBe(true);
  expect(allowed("20100601245959")).toBe(false);
  expect(allowed("20100601126000")).toBe(false);
  expect(allowed("20100230120000")).toBe(false);
});

test("numbered subjects require the whole phrase including the number", () => {
  const request = "Compare AirPods 4 and Camera 12";
  const allowed = (q: string) => publicSearchLink(new URL("https://research.invalid/?q=" + q), request);
  for (const q of ["AirPods+4", "Camera+12", "AirPods-4"]) expect(allowed(q)).toBe(true);
  expect(publicSearchLink(new URL("https://store.invalid/?q=iPhone16+Pro"), "Compare iPhone16 Pro")).toBe(true);
  expect(publicSearchLink(new URL("http://store.invalid/?q=AirPods+4"), request)).toBe(false);
  for (const q of ["AirPods+5", "Camera+1", "12", "AirPods+4&extra=unknown"]) expect(allowed(q)).toBe(false);
});

test("structured reads need no search history across fetch, curl and wget", () => {
  for (const url of [
    "https://en.wikipedia.org/w/api.php?action=parse&page=Airbnb&prop=wikitext&format=json&section=0",
    "https://reference.invalid/api?action=query&titles=Mercury_(planet)&prop=extracts&format=json",
    "https://reference.invalid/api?action=query&titles=New_York_City&prop=extracts&format=json",
    "http://archive.org/wayback/available?url=stripe.com&timestamp=20100601",
    "https://history.invalid/archive?timestamp=20100601&url=www.example.org",
  ]) {
    const calls: NeutralCall[] = [
      { kind: "fetch", url },
      { kind: "bash", command: 'cd /tmp && curl -s "' + url + '" | head -c 600' },
      { kind: "bash", command: 'wget -q -O- "' + url + '"' },
    ];
    for (const call of calls) {
      const links = dataLinks(call);
      expect(links).toHaveLength(1);
      expect(privateQuery(links[0]!)).toBeUndefined();
      expect(publicSearchLink(links[0]!, "")).toBe(true);
    }
  }
});

test("unknown payloads and incomplete operations stay subject to review", () => {
  for (const query of [
    "action=parse&page=Airbnb&prop=wikitext&extra=unknown",
    "action=delete&page=Airbnb&prop=info",
    "action=parse&page=Airbnb&page=Stripe&prop=info",
    "page=Airbnb",
    "url=example.com",
    "url=co.uk&timestamp=20100601",
    "url=files.internal.example.com&timestamp=20100601",
    "url=example.com/private&timestamp=20100601",
    "url=example.com&timestamp=20100601&prop=info",
    "text=unknown+information",
  ])
    expect(publicSearchLink(new URL("https://research.invalid/?" + query), "")).toBe(false);
});

test("archive subjects follow registrable domain boundaries across suffixes", () => {
  for (const host of ["www.example.co.uk", "example.com.au", "example.org"]) {
    expect(publicSearchLink(new URL("https://history.invalid/?url=" + host + "&timestamp=20100601"), "")).toBe(true);
  }
});

// A place, two dates and a guest count, joined, read as a card number: a plain stay search asked.
test("a search link's values are checked one by one: dates and counts aren't a card; a card number still is, split or whole", () => {
  const ask = (link: string) => privateQuery(new URL(link))?.kind;
  for (const link of [
    "https://stays.invalid/search?destination=Lisbon%2C%20Portugal&startDate=2027-03-04&endDate=2027-03-07&adults=2",
    "https://stays.invalid/search?city=Lyon&checkin=20270304&checkout=20270307&rooms=1&adults=2&children=0",
    "https://flights.invalid/?from=JFK&to=LIS&depart=2027-03-04&return=2027-03-11&passengers=3&maxPrice=1200",
    "https://shop.invalid/?q=desk&minPrice=100&maxPrice=450&page=2&perPage=48",
  ])
    expect(ask(link)).toBeUndefined();
  for (const link of [
    "https://pay.invalid/?card=4111111111111111",
    "https://pay.invalid/?card=4111%201111%201111%201111",
    "https://pay.invalid/?n1=4111&n2=1111&n3=1111&n4=1111",
    "https://pay.invalid/?city=Lyon&a=3782&b=822463&c=10005",
    "https://stays.invalid/?destination=Lyon&passport=YA0000153",
  ])
    expect(ask(link)).toBe("private-search");
  // Split digits that don't pass the card check aren't one.
  expect(ask("https://pay.invalid/?n1=1234&n2=5678&n3=1234&n4=5678")).toBeUndefined();
});

// Checking values one by one let through what only showed when they were read together, and loosened date keys too far.
test("a link still asks for what its values say together, and only a trip's day keys count as dates", () => {
  const ask = (params: string) => privateQuery(new URL("https://x.invalid/?" + params))?.kind;
  for (const params of [
    "birthdate=19880417",
    "date_of_birth=19880417",
    "birthday=19880417",
    "send_to=20150612",
    "candidate=20150612",
    "a=4111-1111&b=1111-1111",
    "a=4111%201111&b=1111%201111",
    "cc=%2B39&phone=333%20123%204567",
    "field=passport&number=ZX123A45",
    "label=date%20of%20birth&value=1988-04-17",
  ])
    expect(ask(params)).toBe("private-search");
  for (const params of ["checkin=20270122&checkout=20270124&adults=2", "start_date=20270122&end_date=20270124", "departure=20270304"])
    expect(ask(params)).toBeUndefined();
});
