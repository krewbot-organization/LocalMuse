import { expect, test } from "bun:test";
import { toolPhrases } from "../../src/turns/tool-display.ts";

test("a tool call reads as what it's doing, then what it did, with its object (Muse's, 2026-12-13)", () => {
  const p = (name: string, raw: string, input: unknown) => {
    const { doing, did } = toolPhrases(name, raw, input);
    return [doing, did];
  };
  // Our tools by their titles: regular and irregular verbs.
  expect(p("Add to To-do", "mcp__krewbot__track", { title: "Call the dentist" })).toEqual([
    "Adding to To-do: Call the dentist",
    "Added to To-do: Call the dentist",
  ]);
  expect(p("Send an email", "mcp__krewbot__mail_send", { subject: "Friday" })).toEqual([
    "Sending an email: Friday",
    "Sent an email: Friday",
  ]);
  expect(p("Create a calendar event", "mcp__krewbot__calendar_create", {})).toEqual([
    "Creating a calendar event",
    "Created a calendar event",
  ]);
  expect(p("Stop a worker", "mcp__krewbot__worker_stop", {})).toEqual(["Stopping a worker", "Stopped a worker"]);
  expect(p("Copy to the clipboard", "mcp__krewbot__mac_clipboard_write", {})).toEqual([
    "Copying to the clipboard",
    "Copied to the clipboard",
  ]);
  // Built-ins: a file by its name, a page by its site, the web search by its query.
  expect(p("Read a file", "Read", { file_path: "/Users/x/KrewBot/notes/dinner.md" })).toEqual([
    "Reading a file: dinner.md",
    "Read a file: dinner.md",
  ]);
  expect(p("Read a web page", "WebFetch", { url: "https://www.example.com/a/b?c" })).toEqual([
    "Reading a web page: example.com",
    "Read a web page: example.com",
  ]);
  expect(p("Search the web", "WebSearch", { query: "pizza" })).toEqual(["Searching the web: pizza", "Searched the web: pizza"]);
  // A command by the model's description, never the command itself.
  expect(p("Run a command", "Bash", { command: "rm -rf x", description: "List files in the folder" })).toEqual([
    "Listing files in the folder",
    "Listed files in the folder",
  ]);
  expect(p("Run a command", "Bash", { command: "curl -s secret" })).toEqual(["Running a command", "Ran a command"]);
  // A browser step with no description: the site it goes to, else the browser.
  expect(
    p("Run a command", "Bash", { command: `BH_OWNER=shoes browser-harness <<'PY'\nnew_tab("https://www.google.com/search?q=x")\nPY` }),
  ).toEqual(["Looking at google.com", "Looked at google.com"]);
  expect(p("Run a command", "Bash", { command: "browser-harness <<'PY'\nprint(js('1'))\nPY" })).toEqual([
    "Using the browser",
    "Used the browser",
  ]);
  // A connector's tool: the verb after the app's name; no known verb, as it is.
  expect(p("Linear: List issues", "mcp__krewbot__linear__list_issues", {})).toEqual(["Linear: Listing issues", "Linear: Listed issues"]);
  expect(p("KrewBot's status", "mcp__krewbot__status", {})).toEqual(["KrewBot's status", "KrewBot's status"]);
  // A browser step by what it's for, when the model says; else by its title.
  expect(
    p("Type into a field", "mcp__krewbot__browser_type", { browser: "b1", ref: "e3", intent: "Enter Stockholm as the destination" }),
  ).toEqual(["Entering Stockholm as the destination", "Entered Stockholm as the destination"]);
  expect(p("Wait for the page", "krewbot_browser_wait", { browser: "b1", intent: "Wait for the results" })).toEqual([
    "Waiting for the results",
    "Waited for the results",
  ]);
  expect(p("Click", "mcp__krewbot__browser_click", { browser: "b1", ref: "e3", intent: " " })).toEqual(["Clicking", "Clicked"]);
});
