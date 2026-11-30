// The logo cache (design §15, I7) against hostile logos: where it may fetch from (https, public addresses,
// checked at every redirect), how much it reads, which SVGs pass the allowlist, and the PNG they become.
// The web is a fake (test/support/fake-web.ts); nothing here reaches the network.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kindOf, LogoCache, MAX_LOGO_BYTES, pngSize, svgToPng } from "../../src/apps/logos.ts";
import { cleanSvg } from "../../src/apps/svg.ts";
import { isPublicAddress } from "../../src/net/public-address.ts";
import { fakeWeb, PUBLIC_IP } from "../support/fake-web.ts";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"><path fill="#123456" d="M0 0h24v12H0z"/></svg>';
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "krewbot-logos-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A PNG header that declares this size (enough for the size check). */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b.set([8, 6, 0, 0, 0], 24);
  return b;
}

describe("where logos come from", () => {
  test("public addresses only", () => {
    for (const ok of ["93.184.215.14", "8.8.8.8", "2606:4700::6810:84e5", "::ffff:8.8.8.8"]) expect(isPublicAddress(ok)).toBe(true);
    for (const bad of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.100.100.100",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12::1",
      "fdaa:0:1::2",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::a00:1",
      "2002:a00:1::",
      "2001:db8::1",
      "ff02::1",
      "fe80::1%en0",
      "localhost",
      "",
    ])
      expect(isPublicAddress(bad)).toBe(false);
  });

  test("a clean SVG is kept as a PNG of at most 128 px, aspect kept, from the address that was checked", async () => {
    const web = fakeWeb(() => new Response(SVG));
    const cache = new LogoCache(tmp(), web.fetch, Date.now, web.resolve);
    const key = await cache.fetch("https://logos.example.com/a.svg");
    expect(key).toMatch(/^[a-f0-9]{32}$/);
    const logo = cache.get(key!)!;
    expect(logo.mime).toBe("image/png");
    expect(pngSize(logo.data)).toEqual({ width: 128, height: 64 });
    expect(web.requests).toEqual([{ url: "https://logos.example.com/a.svg", address: PUBLIC_IP }]);
    expect(cache.cached("https://logos.example.com/a.svg")).toBe(key);
  });

  test("http, other ports and credentials are refused before any request", async () => {
    const web = fakeWeb(() => new Response(SVG));
    const cache = new LogoCache(tmp(), web.fetch, Date.now, web.resolve);
    for (const url of ["http://logos.example.com/a.svg", "https://logos.example.com:8443/a.svg", "https://u:p@logos.example.com/a.svg"])
      expect(await cache.fetch(url)).toBeUndefined();
    expect(web.requests).toEqual([]);
  });

  test("a host that resolves to a private address (any of them) is refused", async () => {
    const web = fakeWeb(() => new Response(SVG), {
      "internal.example.com": ["10.0.0.5"],
      "mixed.example.com": [PUBLIC_IP, "127.0.0.1"],
      "metadata.example.com": ["169.254.169.254"],
      "sixpn.example.com": ["fdaa:0:1:a7b::2"],
    });
    const cache = new LogoCache(tmp(), web.fetch, Date.now, web.resolve);
    for (const host of ["internal", "mixed", "metadata", "sixpn"])
      expect(await cache.fetch(`https://${host}.example.com/a.svg`)).toBeUndefined();
    expect(await cache.fetch("https://127.0.0.1/a.svg")).toBeUndefined();
    expect(await cache.fetch("https://[::1]/a.svg")).toBeUndefined();
    expect(web.requests).toEqual([]);
  });

  test("redirects are followed by hand, each hop checked: to a private address or to http is refused", async () => {
    const web = fakeWeb(
      (url) => {
        if (url.pathname === "/to-private") return Response.redirect("https://internal.example.com/a.svg", 302);
        if (url.pathname === "/to-metadata") return Response.redirect("https://169.254.169.254/latest/meta-data", 301);
        if (url.pathname === "/to-http") return Response.redirect("http://logos.example.com/a.svg", 307);
        if (url.pathname === "/hop") return new Response(null, { status: 302, headers: { location: "/a.svg" } });
        if (url.pathname.startsWith("/loop")) return Response.redirect(`https://logos.example.com/loop${url.pathname.length}`, 302);
        return new Response(SVG);
      },
      { "internal.example.com": ["192.168.1.10"] },
    );
    const cache = new LogoCache(tmp(), web.fetch, Date.now, web.resolve);
    expect(await cache.fetch("https://logos.example.com/to-private")).toBeUndefined();
    expect(await cache.fetch("https://logos.example.com/to-metadata")).toBeUndefined();
    expect(await cache.fetch("https://logos.example.com/to-http")).toBeUndefined();
    expect(await cache.fetch("https://logos.example.com/loop")).toBeUndefined();
    // Never sent to the private, metadata or http targets.
    expect(web.requests.every((r) => r.address === PUBLIC_IP && r.url.startsWith("https://logos.example.com/"))).toBe(true);
    // Four hops in all: the first and three redirects.
    expect(web.requests.filter((r) => r.url.includes("/loop")).length).toBe(4);
    // A relative redirect on the same public host is fine.
    expect(await cache.fetch("https://logos.example.com/hop")).toMatch(/^[a-f0-9]{32}$/);
  });

  test("a body past 64 KB is cut off as it streams, whatever content-length says", async () => {
    let sent = 0;
    let cancelled = false;
    const web = fakeWeb(() => {
      // Chunked (no content-length), and endless: only the running count can stop it.
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          sent += 8192;
          c.enqueue(new Uint8Array(8192).fill(0x20));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { headers: { "content-type": "image/svg+xml" } });
    });
    const cache = new LogoCache(tmp(), web.fetch, Date.now, web.resolve);
    expect(await cache.fetch("https://logos.example.com/endless.svg")).toBeUndefined();
    expect(sent).toBeLessThanOrEqual(MAX_LOGO_BYTES + 3 * 8192);
    expect(cancelled).toBe(true);

    const lying = fakeWeb(() => new Response(Buffer.alloc(MAX_LOGO_BYTES + 1, 0x20), { headers: { "content-length": "10" } }));
    const cache2 = new LogoCache(tmp(), lying.fetch, Date.now, lying.resolve);
    expect(await cache2.fetch("https://logos.example.com/lying.svg")).toBeUndefined();
  });

  test("a list gets every logo's key at once; the logo itself waits for its download (renders run one at a time)", async () => {
    // 2026-11-16: lists waited 2 s for logos, and with 18 of them rendering one by one most arrived missing.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const web = fakeWeb(async (url) => {
      if (url.pathname.includes("slow")) await held;
      return url.pathname.includes("bad") ? new Response("<svg><script/></svg>") : new Response(SVG);
    });
    const cache = new LogoCache(tmp(), web.fetch, Date.now, web.resolve);
    const key = cache.keyFor("https://logos.example.com/slow.svg")!;
    expect(key).toMatch(/^[a-f0-9]{32}$/);
    expect(cache.get(key)).toBeUndefined(); // not in yet
    const loading = cache.load(key);
    release();
    expect((await loading)!.mime).toBe("image/png");
    expect(cache.keyFor("https://logos.example.com/slow.svg")).toBe(key);

    // An unusable one: its key loads nothing, and once it's failed it isn't listed again.
    const bad = cache.keyFor("https://logos.example.com/bad.svg")!;
    expect(await cache.load(bad)).toBeUndefined();
    expect(cache.keyFor("https://logos.example.com/bad.svg")).toBeUndefined();
    expect(await cache.load("0".repeat(32))).toBeUndefined(); // never promised
    expect(cache.keyFor("http://logos.example.com/a.svg")).toBeUndefined();
  });

  test("a failure isn't retried for a day; at most 500 failures are remembered", async () => {
    let now = 1_000_000;
    let asked = 0;
    const web = fakeWeb(() => {
      asked++;
      return new Response("nope", { status: 404 });
    });
    const cache = new LogoCache(tmp(), web.fetch, () => now, web.resolve);
    await cache.fetch("https://logos.example.com/gone.svg");
    await cache.fetch("https://logos.example.com/gone.svg");
    expect(asked).toBe(1);
    now += 25 * 60 * 60 * 1000;
    await cache.fetch("https://logos.example.com/gone.svg");
    expect(asked).toBe(2);
    for (let i = 0; i < 600; i++) await cache.fetch(`https://logos.example.com/gone-${i}.svg`);
    expect((cache as unknown as { failed: Map<string, number> }).failed.size).toBe(500);
  });
});

describe("which logos are kept", () => {
  test("a small PNG, or an SVG that passes the allowlist", () => {
    expect(kindOf(Buffer.from(SVG))).toBe("svg");
    expect(kindOf(Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<!-- logo -->\n' + SVG))).toBe("svg");
    expect(kindOf(pngHeader(64, 64))).toBe("png");
    expect(kindOf(pngHeader(1024, 512))).toBe("png");
    // A PNG declaring a huge image (it would unpack into gigabytes on a phone), or no real header.
    expect(kindOf(pngHeader(50_000, 50_000))).toBeUndefined();
    expect(kindOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBeUndefined();
    expect(kindOf(Buffer.alloc(70_000, 0x20))).toBeUndefined();
    expect(kindOf(Buffer.from("GIF89a"))).toBeUndefined();
  });

  test("real-world shapes pass: gradients, clip paths, masks, local <use>, style with plain values", () => {
    const ok = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="48px" height="48px" viewBox="0 0 48 48" xml:space="preserve">
  <title>Logo &amp; mark</title>
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop offset="0%" stop-color="#f00"/><stop offset="1" style="stop-color:rgb(0, 0, 255);stop-opacity:0.5"/></linearGradient>
    <radialGradient id="g2" xlink:href="#g" cx="24" cy="24" r="20"/>
    <clipPath id="c"><circle cx="24" cy="24" r="20"/></clipPath>
    <mask id="m"><rect width="48" height="48" fill="white"/></mask>
    <path id="p" d="M4 4L44 44"/>
  </defs>
  <g clip-path="url(#c)" mask="url(#m)" transform="translate(1, 2) scale(0.5)">
    <rect x="0" y="0" width="48" height="48" rx="8" fill="url(#g)" style="fill-opacity: .9"/>
    <use href="#p" stroke="url(#g2) #000" stroke-width="2" stroke-linecap="round"/>
    <polygon points="1,2 3,4 5,6" fill-rule="evenodd"/>
  </g>
</svg>`;
    expect(kindOf(Buffer.from(ok))).toBe("svg");
  });

  test("each bypass the reviews found is refused", () => {
    const wrap = (body: string, root = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"') => `<svg ${root}>${body}</svg>`;
    const uses = (levels: number) => {
      let defs = '<path id="l0" d="M0 0h1v1z"/>';
      for (let i = 1; i <= levels; i++) defs += `<g id="l${i}"><use href="#l${i - 1}"/><use href="#l${i - 1}"/></g>`;
      return wrap(`<defs>${defs}</defs><use href="#l${levels}"/>`);
    };
    const bad: Record<string, string> = {
      "namespaced script": wrap(
        "<svg:script>alert(1)</svg:script>",
        'xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"',
      ),
      "namespaced foreignObject": wrap(
        '<x:foreignObject xmlns:x="http://www.w3.org/2000/svg"><iframe src="https://evil.example"/></x:foreignObject>',
      ),
      "entity-encoded javascript in animate": wrap('<a href="#x"><animate attributeName="href" values="&#106;avascript:alert(1)"/></a>'),
      "entity-encoded javascript in an allowed attribute": wrap('<path fill="&#106;avascript:alert(1)" d="M0 0"/>'),
      "CSS @import": wrap('<style>@import url("https://evil.example/x.css");</style>'),
      "style attribute url(https)": wrap('<rect width="1" height="1" style="fill:url(https://evil.example/x.svg#a)"/>'),
      "style attribute @import": wrap('<rect width="1" height="1" style="@import \'https://evil.example\'"/>'),
      "style attribute escape": wrap('<rect width="1" height="1" style="fill:u\\72l(https://evil.example)"/>'),
      "fill url(https)": wrap('<rect width="1" height="1" fill="url(https://evil.example/p.svg#a)"/>'),
      "external use": wrap('<use href="https://evil.example/s.svg#a"/>'),
      "external use via xlink": wrap(
        '<use xlink:href="data:image/svg+xml;base64,PHN2Zz4=#a"/>',
        'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"',
      ),
      "nested use bomb": uses(13),
      "too many uses": wrap('<path id="a" d="M0 0"/>' + '<use href="#a"/>'.repeat(51)),
      "use cycle": wrap('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'),
      "50000 px canvas": '<svg xmlns="http://www.w3.org/2000/svg" width="50000" height="50000"><path d="M0 0"/></svg>',
      "50000 viewBox": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 50000 50000"><path d="M0 0"/></svg>',
      "huge in inches": '<svg xmlns="http://www.w3.org/2000/svg" width="100in" height="1in"><path d="M0 0"/></svg>',
      "empty viewBox": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 0"><path d="M0 0"/></svg>',
      script: wrap("<script>x</script>"),
      "event handler": '<svg xmlns="http://www.w3.org/2000/svg" onload="x"></svg>',
      image: wrap('<image href="https://evil.example.com/x.png"/>'),
      "javascript link": wrap('<a xlink:href="javascript:x"></a>'),
      text: wrap("<text>hi</text>"),
      "text in a path": wrap('<path d="M0 0">text</path>'),
      DOCTYPE: '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "y">]>' + wrap("<path d='M0 0'/>"),
      "undefined entity": wrap("<title>&x;</title>"),
      CDATA: wrap("<title><![CDATA[x]]></title>"),
      "processing instruction": '<?xml-stylesheet href="https://evil.example/x.css"?>' + wrap(""),
      class: wrap('<path class="a" d="M0 0"/>'),
      "other root": "<html><svg></svg></html>",
      "nested svg": wrap('<svg viewBox="0 0 1 1"/>'),
      "unknown namespace on root": wrap("", 'xmlns="http://www.w3.org/1999/xhtml"'),
      "trailing content": SVG + "<script>x</script>",
      unclosed: '<svg xmlns="http://www.w3.org/2000/svg"><g>',
      "duplicate attribute": wrap('<path d="M0 0" d="M1 1"/>'),
      "not utf-8 declared": '<?xml version="1.0" encoding="UTF-16"?>' + SVG,
      "deep nesting": wrap("<g>".repeat(40) + "</g>".repeat(40)),
    };
    for (const [name, svg] of Object.entries(bad)) expect({ name, kind: kindOf(Buffer.from(svg)) }).toEqual({ name, kind: undefined });
    // A use tree just under the limits passes.
    expect(kindOf(Buffer.from(uses(8)))).toBe("svg");
  });

  test("what's rendered is what was checked: written out again from the parse", () => {
    const clean = cleanSvg(Buffer.from('<svg viewBox="0 0 10 20"><title>a &lt;b&gt;</title><path d="M0 0"/></svg>'))!;
    expect(clean).toEqual({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 20"><title>a &lt;b&gt;</title><path d="M0 0"/></svg>',
      width: 10,
      height: 20,
    });
  });

  test("an SVG renders to a PNG of at most 128 px a side; a refused one doesn't render", async () => {
    const tall = await svgToPng(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="32"><rect width="16" height="32" fill="red"/></svg>'),
    );
    expect(pngSize(tall!)).toEqual({ width: 64, height: 128 });
    const big = await svgToPng(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4096 4096"><rect width="4096" height="4096"/></svg>'),
    );
    expect(pngSize(big!)).toEqual({ width: 128, height: 128 });
    expect(await svgToPng(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="50000" height="50000"/>'))).toBeUndefined();
  });
});
