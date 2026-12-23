// Everything KrewBot publishes is signed by one Apple team, THREE NINE O SEVEN LLC (docs/release-signing.md).
// Every Apple team ID the repository names, in build settings, workflows, code and tests, must be that one:
// a build, check or fixture tied to any other team is a mistake (and another team's certificate can carry a
// person's name into everything it signs).
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APPLE_AUDIENCES } from "../../src/account/identity-tokens.ts";
import { PUBLISHED_TOPIC } from "../../src/push/relay-push.ts";

const TEAM = "6AQ67LPTC4";
const root = join(import.meta.dir, "../../..");

/** Where a file names an Apple team: build settings, workflow env, Swift constants, `<TEAM>.com.krewbot.…` App IDs. */
const TEAM_REFERENCES = [
  /DEVELOPMENT_TEAM\s*[:=]\s*"?([A-Z0-9]{10})\b/g,
  /\bTEAM_ID\s*[:=]\s*"?([A-Z0-9]{10})\b/g,
  /\bteamID\s*=\s*"([A-Z0-9]{10})"/g,
  /\b([A-Z0-9]{10})\.com\.krewbot\./g,
];

function teamReferences(): Array<{ file: string; team: string }> {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  return files.flatMap((file) => {
    let text: string;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      return [];
    }
    return TEAM_REFERENCES.flatMap((re) => [...text.matchAll(re)].map((m) => ({ file, team: m[1]! })));
  });
}

describe("the Apple team", () => {
  test("every team ID the repository names is KrewBot's", () => {
    const refs = teamReferences();
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.filter((r) => r.team !== TEAM)).toEqual([]);
  });

  test("the published apps' IDs agree between the build, the server and the app", () => {
    const project = readFileSync(join(root, "apps/project.yml"), "utf8");
    const swift = (path: string) => readFileSync(join(root, "apps/LocalMuseCore/Sources/LocalMuseCore", path), "utf8");
    expect(project).toContain(`PRODUCT_BUNDLE_IDENTIFIER: ${PUBLISHED_TOPIC}\n`);
    expect(swift("Relay/PushKey.swift")).toContain(`publishedTopic = "${PUBLISHED_TOPIC}"`);
    const services = swift("KrewBotAccount.swift").match(/servicesID = "([^"]+)"/)?.[1];
    const published = swift("Relay/PublishedBuild.swift").match(/bundleIDs: Set<String> = \[([^\]]+)\]/)?.[1];
    const ids = [...(published ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect([...APPLE_AUDIENCES].sort()).toEqual([...ids, services!].sort());
  });
});
