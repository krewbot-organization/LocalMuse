// Published apps against this server: each iPhone and Mac app build people run (protocol/published-apps/builds.txt)
// must decode what this server sends and send what it accepts. For each build this compiles its Swift protocol types
// (Models, Events, API, HTTP) and decodes the current protocol/fixtures with them, then checks the request params its app
// encodes (its own params.json fixture) against the current method schemas. Fails on anything the build can't take.
// Run from server/: bun scripts/published-apps.ts (needs swiftc; Linux or macOS).
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Methods } from "../src/protocol/methods.ts";

const root = join(import.meta.dir, "../..");
const here = join(root, "protocol/published-apps");
const core = "apps/LocalMuseCore/Sources/LocalMuseCore";
// Methods only the Mac running the server may call (its handler refuses any other device first): an iPhone-only build
// never calls them, so they aren't checked for one.
const macOnly = new Set(
  [
    ...readFileSync(join(import.meta.dir, "../src/rpc/handlers.ts"), "utf8").matchAll(
      /\br\.on\("([\w.]+)",[^\n]*=> \{\n(?:\s*\/\/[^\n]*\n)*\s*(?:hostOnly\(device\)|if \(!device\.isHost\) throw)/g,
    ),
  ].map((m) => m[1]!),
);

// A build's file: from its snapshot here (builds whose commit isn't in this repo's history), else from git.
const read = (sha: string, path: string) => {
  const snap = join(here, sha, path.split("/").pop()!);
  if (existsSync(snap)) return readFileSync(snap, "utf8");
  return execFileSync("git", ["-C", root, "show", `${sha}:${path}`], { encoding: "utf8", maxBuffer: 1 << 26 });
};

// The models each fixture holds; a build without the type (older than the feature) skips it.
const models: [string, string][] = [
  ["chat.json", "Chat"],
  ["message.json", "Message"],
  ["message-error.json", "Message"],
  ["approval.json", "Approval"],
  ["approval-expired.json", "Approval"],
  ["device.json", "Device"],
  ["server-info.json", "ServerInfo"],
  ["account.json", "Account"],
  ["schedules.json", "[Schedule]"],
  ["tracking-item.json", "TrackingItem"],
  ["feed-posts.json", "[FeedPost]"],
  ["library-items.json", "[LibraryItem]"],
  ["search-hits.json", "[SearchHit]"],
];

const main = (types: string, defined: (t: string) => boolean) => `
import Foundation
let dir = URL(fileURLWithPath: CommandLine.arguments[1])
func load(_ n: String) throws -> Data { try Data(contentsOf: dir.appendingPathComponent(n)) }
func decode<T: Decodable>(_: T.Type) -> (Data) throws -> Void { { _ = try JSONDecoder().decode(T.self, from: $0) } }
var fails = 0
func check(_ what: String, _ f: () throws -> Void) { do { try f() } catch { fails += 1; print("FAIL \\(what): \\(error)") } }
let types: [String: (Data) throws -> Void] = [${types}
]
let results = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
for (method, value) in results.sorted(by: { $0.key < $1.key }) {
  // A method newer than the build: it never calls it.
  guard let t = types[method] else { continue }
  check("result \\(method)") { try t(JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])) }
}
for f in try JSONSerialization.jsonObject(with: load("events.json")) as! [[String: Any]] {
  let p = f["params"] as! [String: Any]
  check("event \\(p["type"] as? String ?? "?")") {
    let env = try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: p))
    if case .unknown(let u) = env.event { print("ignored (unknown to this build): event \\(u)") }
  }
}
${models
  .filter(([, t]) => defined(t.replace(/[[\]]/g, "")))
  .map(([file, t]) => `check("${file}") { try decode(${t}.self)(load("${file}")) }`)
  .join("\n")}
exit(fails == 0 ? 0 : 1)
`;

let failed = false;
const builds = readFileSync(join(here, "builds.txt"), "utf8")
  .split("\n")
  .filter((l) => l.trim() && !l.startsWith("#"));
for (const line of builds) {
  const sha = line.trim().split(/\s+/).pop()!;
  const calls = (method: string) => /\bMac\b/.test(line) || !macOnly.has(method);
  console.log(`== ${line.trim()}`);
  const tmp = mkdtempSync(join(tmpdir(), `published-${sha}-`));
  const sources = ["Models.swift", "Events.swift", "API.swift", "HTTP.swift"].map((f) => read(sha, `${core}/${f}`));
  // The API's calls need the whole connection (WebRTC, the Keychain): only its types are kept.
  sources[2] = sources[2]!.replace(/^public extension Connection \{[\s\S]*?^\}\n/m, "");
  const all = sources.join("\n");
  const defined = (t: string) => new RegExp(`(struct|enum|class) ${t}\\b`).test(all);
  const types = read(sha, "apps/LocalMuseCore/Tests/LocalMuseCoreTests/FixtureTests.swift").match(
    /let types: \[String: \(Data\) throws -> Void\] = \[(.*?)\n {8}\]\n/s,
  )?.[1];
  if (!types) throw new Error(`${sha}: no types map in its FixtureTests.swift`);
  // Its result types, less the tests' own (a CLI-only method's, not an app's).
  const appTypes = types
    .split("\n")
    .filter((l) => !/decode\(\[?(\w+)/.test(l) || defined(l.match(/decode\(\[?(\w+)/)![1]!))
    .filter((l) => calls(l.match(/^\s*"([\w.]+)"/)?.[1] ?? ""))
    .join("\n");
  const files = sources.map((s, i) => join(tmp, `${i}.swift`));
  sources.forEach((s, i) => writeFileSync(files[i]!, s));
  writeFileSync(join(tmp, "main.swift"), main(appTypes, defined));
  execFileSync(
    "swiftc",
    ["-Onone", "-module-name", "Published", "-o", join(tmp, "decode"), ...files, join(here, "Shim.swift"), join(tmp, "main.swift")],
    { stdio: "inherit" },
  );
  try {
    execFileSync(join(tmp, "decode"), [join(root, "protocol/fixtures")], { stdio: "inherit" });
  } catch {
    failed = true;
  }

  const params = JSON.parse(read(sha, "protocol/fixtures/params.json")) as Record<string, unknown>;
  for (const [method, p] of Object.entries(params)) {
    if (!calls(method)) continue;
    const def = (Methods as Record<string, { params: Parameters<typeof TypeCompiler.Compile>[0] }>)[method];
    if (!def) {
      failed = true;
      console.log(`FAIL request ${method}: this server has no such method`);
      continue;
    }
    const c = TypeCompiler.Compile(def.params);
    if (!c.Check(p)) {
      failed = true;
      const why = [...c.Errors(p)].slice(0, 3).map((e) => `${e.path} ${e.message}`);
      console.log(`FAIL request ${method}: ${why.join("; ")}`);
    }
  }
}
if (failed) {
  console.log("A published app build can't work with this server (above). Keep the old shape until it's retired.");
  process.exit(1);
}
console.log(`OK: ${builds.length} published builds`);
