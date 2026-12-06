// Apps asking less is a critical settings change (security review 2026-11-15): the agent can't loosen
// approvals without the user's passcode, and a hand edit is announced on every device.
import { expect, test } from "bun:test";
import { criticalChanges, looseningChanges } from "../../src/security/critical.ts";

test("a tool or app newly allowed, or askEveryChange turned off, is critical; tightening isn't", () => {
  expect(criticalChanges({}, { connectors: { permissions: { linear: { "*": "allow" } } } })).toEqual([
    "apps no longer ask before linear: every action",
  ]);
  expect(criticalChanges({ apps: { askEveryChange: true } }, { apps: { askEveryChange: false } })).toEqual([
    "apps no longer ask before every change",
  ]);
  expect(criticalChanges({}, { connectors: { permissions: { linear: { delete_issue: "deny" } } } })).toEqual([]);
  expect(criticalChanges({ connectors: { permissions: { linear: { list: "allow" } } } }, {})).toEqual([]);
});

// Security review 2026-11-25: emptying connectors.permissions dropped the user's Deny back to the default (reads
// run) with only an Undo card, and an app taken off connectors.disabled came back the same way.
test("an app action leaving deny or ask, or an app turned back on, loosens: Ask-only", () => {
  const denied = { connectors: { permissions: { notion: { "*": "deny" as const }, github: { create_issue: "ask" as const } } } };
  expect(looseningChanges(denied, { connectors: { permissions: {} } })).toEqual([
    "notion: every action set to its default",
    "github: create_issue set to its default",
  ]);
  expect(looseningChanges(denied, { connectors: { permissions: { notion: { "*": "ask" }, github: { create_issue: "ask" } } } })).toEqual([
    "notion: every action set to ask",
  ]);
  expect(criticalChanges(denied, { connectors: { permissions: {} } })).not.toEqual([]);
  expect(looseningChanges({ connectors: { disabled: ["notion", "slack"] } }, { connectors: { disabled: ["slack"] } })).toEqual([
    "notion turned back on",
  ]);
  // Tightening, or an allow going back to its default, isn't.
  expect(looseningChanges({}, { connectors: { permissions: { notion: { "*": "deny" } }, disabled: ["slack"] } })).toEqual([]);
  expect(looseningChanges({ connectors: { permissions: { linear: { list: "allow" } } } }, {})).toEqual([]);
  expect(
    looseningChanges(
      { connectors: { permissions: { linear: { list: "ask" } } } },
      { connectors: { permissions: { linear: { list: "deny" } } } },
    ),
  ).toEqual([]);
});

// Second pass: a tool's own level wins over "*", so a tool's ask under "*": deny takes it out of deny.
test("a tool's own level under an app's deny is compared with the deny it replaces", () => {
  const denied = { connectors: { permissions: { github: { "*": "deny" as const } } } };
  expect(looseningChanges(denied, { connectors: { permissions: { github: { "*": "deny", delete_repo: "ask" } } } })).toEqual([
    "github: delete_repo set to ask",
  ]);
  expect(
    looseningChanges(
      { connectors: { permissions: { github: { "*": "ask", delete_repo: "deny" } } } },
      {
        connectors: { permissions: { github: { "*": "ask" } } },
      },
    ),
  ).toEqual(["github: delete_repo set to ask"]);
  expect(looseningChanges(denied, { connectors: { permissions: { github: { "*": "deny", delete_repo: "deny" } } } })).toEqual([]);
  // Its own deny removed under "*": "allow": allowed now, and criticalChanges, which reads only own keys, misses it.
  expect(
    looseningChanges(
      { connectors: { permissions: { gmail: { "*": "allow", send_email: "deny" } } } },
      {
        connectors: { permissions: { gmail: { "*": "allow" } } },
      },
    ),
  ).toEqual(["gmail: send_email set to allow"]);
});
