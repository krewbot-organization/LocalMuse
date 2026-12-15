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
