import { expect, test } from "bun:test";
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
  const terms = new Set(["stripe.com"]);
  const allowed = (stamp: string) => publicSearchLink(new URL("https://archive.invalid/?url=stripe.com&timestamp=" + stamp), "", terms);
  expect(allowed("20100601145301")).toBe(true);
  expect(allowed("20100601245959")).toBe(false);
  expect(allowed("20100601126000")).toBe(false);
  expect(allowed("20100230120000")).toBe(false);
});

test("numbered subjects require the whole phrase including the number", () => {
  const request = "Compare AirPods 4 and Camera 12";
  const allowed = (q: string) => publicSearchLink(new URL("https://research.invalid/?q=" + q), request);
  for (const q of ["AirPods+4", "Camera+12"]) expect(allowed(q)).toBe(true);
  for (const q of ["AirPods+5", "Camera+1", "12", "AirPods+4&extra=unknown"]) expect(allowed(q)).toBe(false);
});
