// AppleScript that can run a shell command or load code never comes under an Always for the app it names, however
// it's spelt; neither does an app opened by a path outside the system's app folders. Plain app control keeps its Always.
import { describe, expect, test } from "bun:test";
import { commandScope, outsideAsk } from "../../src/permissions/kinds.ts";

const notes = (line: string) => `osascript -e 'tell application "Notes" to get name' -e '${line}'`;

describe("scripts that run code", () => {
  const forms = [
    notes('do  shell  script "id"'),
    notes('DO SHELL SCRIPT "id"'),
    notes('do\tshell script "id"'),
    notes('«event sysoexec» "id"'),
    notes('<<event sysoexec>> "id"'),
    notes('use framework "Foundation"'),
    notes(`current application's NSTask's launchedTaskWithLaunchPath:"/bin/sh" arguments:{"-c", "id"}`),
    notes(`current application's NSWorkspace's sharedWorkspace()'s openFile:"/tmp/x"`),
    notes("use scripting additions"),
    `osascript -l JavaScript -e 'var app = Application.currentApplication(); app.includeStandardAdditions = true; app.doShellScript("id")'`,
    `osascript -l JavaScript -e 'ObjC.import("Foundation"); Application("Notes").activate()'`,
  ];

  test.each(forms)("no Always outside the sandbox: %s", (command) => {
    expect(outsideAsk(command)).toBeUndefined();
  });

  test.each(forms)("no Always inside it either: %s", (command) => {
    expect(commandScope("control-apps", command, "/Users/alex")).toBe("");
  });

  test("plain app control keeps its Always", () => {
    const plain = `osascript -e 'tell application "Notes" to activate'`;
    expect(outsideAsk(plain)).toEqual({ kind: "control-apps", scope: "Notes" });
    expect(commandScope("control-apps", plain, "/Users/alex")).toBe("Notes");
  });
});

describe("an app opened by its path", () => {
  test.each([
    [`open -a /Users/Shared/Notes.app`],
    [`open -a /tmp/x/Notes.app`],
    [`open -a ../Notes.app`],
    [`open -a /Applications/../tmp/Notes.app`],
  ])("outside the system's app folders, no Always: %s", (command) => {
    expect(outsideAsk(command)).toBeUndefined();
  });

  test.each([
    [`open -a Notes`, "Notes"],
    [`open -a /Applications/Preview.app a.pdf`, "Preview"],
    [`open -a /System/Applications/Notes.app`, "Notes"],
    [`open -a /Applications/Utilities/Terminal.app`, "Terminal"],
  ])("by name or from the app folders, as before: %s", (command, scope) => {
    expect(outsideAsk(command)).toEqual({ kind: "open-apps", scope });
  });
});
