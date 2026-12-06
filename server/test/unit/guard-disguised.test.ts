// The command rules hold for a command however it's written: shell code after -lc/-ec, a wrapper's options, the
// program by its full path, rm's options in another order. Nothing that never asked asks now.
import { describe, expect, test } from "bun:test";
import { evaluate, type GuardContext } from "../../src/permissions/guard.ts";
import { buildPolicy } from "../../src/permissions/policy.ts";
import { parseShell } from "../../src/permissions/shell-parse.ts";

const HOME = "/Users/alex";
const policy = buildPolicy({ home: HOME, protectedDirs: [`${HOME}/Library/Application Support/KrewBot`] });
const full: GuardContext = { policy, cwd: `${HOME}/KrewBot/workspace` };
const bash = (command: string) => evaluate({ kind: "bash", command }, full).tier;

describe("shell code after an option cluster", () => {
  test.each([
    ["bash -lc 'git push origin main'", "ask"],
    ["sh -ec 'git push'", "ask"],
    ["zsh -fc 'ssh host'", "ask"],
    ["bash -o pipefail -c 'git push'", "ask"],
    ["bash -euo pipefail -c 'git push'", "ask"],
    ["bash -lc 'sudo ls'", "deny"],
    ["sh -xc 'security find-generic-password -s x'", "deny"],
  ])("%s: %s", (command, tier) => {
    expect(bash(command) as string).toBe(tier);
  });

  test("a shell's -c with nothing after it asks; a script file stays as it was", () => {
    expect(parseShell("bash -lc").opaque).not.toEqual([]);
    expect(bash("bash -lc 'ls -la'")).toBe("allow");
    expect(parseShell("curl -s x | bash -lc 'cat'").opaque).toEqual([]);
  });
});

describe("wrappers", () => {
  test.each([
    ["env -u PATH git push", "ask"],
    ["env -S 'git push' origin", "ask"],
    ["exec -a name git push", "ask"],
    ["nice -n 5 git push", "ask"],
    ["timeout 5 git push", "ask"],
    ["timeout -s KILL 5 sudo ls", "deny"],
    ["caffeinate -t 60 ssh host", "ask"],
    ["command -p git push", "ask"],
  ])("%s: %s", (command, tier) => {
    expect(bash(command) as string).toBe(tier);
  });

  test("a wrapped command that never asked still doesn't", () => {
    expect(bash("timeout 5 ls")).toBe("allow");
    expect(bash("nice -n 5 git status")).toBe("allow");
  });
});

describe("the program by its full path, rm's options in any order", () => {
  test.each([
    ["/usr/bin/security find-generic-password -s x", "deny"],
    ["/usr/bin/ssh host", "ask"],
    ["/usr/bin/osascript -e 'tell application \"Finder\" to quit'", "ask"],
    ["rm -fr ~", "deny"],
    ["rm -Rf ~", "deny"],
    ["rm -R ~", "deny"],
    ["rm --recursive ~", "deny"],
    ["/bin/rm -rf ~", "deny"],
    ["rm -fr ~/Projects/old", "ask"],
  ])("%s: %s", (command, tier) => {
    expect(bash(command) as string).toBe(tier);
  });

  test("rm -r of a folder ending in / is forbidden only at the top of the disk", () => {
    for (const flags of ["-rf", "-fr", "-R", "--recursive"]) {
      expect(bash(`rm ${flags} /opt/`)).toBe("deny");
      expect(bash(`rm ${flags} ${HOME}/KrewBot/workspace/proj/node_modules/`)).toBe("ask");
      expect(bash(`rm ${flags} ${HOME}/KrewBot/workspace/dist/`)).toBe(bash(`rm ${flags} ${HOME}/KrewBot/workspace/dist`));
    }
  });

  test("ordinary commands stay allowed", () => {
    expect(bash("/bin/ls -la")).toBe("allow");
    expect(bash("rm -f notes.txt")).toBe("allow");
    expect(bash("rm -fr build")).toBe(bash("rm -rf build"));
  });
});
