// A side chat whose session fails (the model or the engine) tells the owner it went wrong on our side: the
// failure itself is logged (code and message, no content), or there is nothing to tell why.
import { expect, test } from "bun:test";
import { recentProblems } from "../../src/core/log.ts";
import { FriendAnswerer } from "../../src/friends/answer.ts";

test("a side session that ends with an error is logged, and the owner gets the fallback", async () => {
  const finished: string[] = [];
  const answerer = new FriendAnswerer({
    events: { subscribe: () => () => {} },
    limits: () => ({ maxTurns: 4 }),
    ownerName: () => "Sam",
    assistantName: () => "Dough",
    sharing: () => ({}),
    timeZone: () => "UTC",
    model: () => undefined,
    workDir: "/tmp",
    stateDir: "/tmp",
    sandboxProfile: () => undefined,
    runHidden: async () => ({ ok: false, text: "", error: "the sign-in is missing", toolCalls: [], engine: "opencode" }),
  } as never);
  answerer.friends = {
    conversation: () => ({ id: "c1", state: "open", turns: 0 }),
    finish: (_id: string, result: string) => finished.push(result),
  } as never;
  const conversation = { id: "c1", turns: 0, request: "How is Bob?", state: "open" };
  await answerer.side({ id: "f1", label: "Bob" } as never, conversation as never, []);
  expect(finished).toEqual(["Something went wrong on my side, so I couldn't ask Bob's assistant. Try again."]);
  const line = recentProblems().find((l) => l.includes("c1"));
  expect(line).toContain("WARN");
  expect(line).toContain("the sign-in is missing");
  expect(line).not.toContain("How is Bob");
});
