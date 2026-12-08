// A `krewbot` a test starts must never read the developer's login Keychain (macOS then asks for its password).
import { expect, test } from "bun:test";

// On a Mac only: elsewhere there's no Keychain (secrets go to a file anyway), and Bun's children get the environment
// the process started with, not the preload's (test/support/no-open.ts passes today's on a Mac).
test.skipIf(process.platform !== "darwin")("processes the tests start keep their secrets in a file, not the Keychain", async () => {
  expect(process.env.KREWBOT_SECRETS).toBe("file");
  const p = Bun.spawn(["bun", "-e", "console.log(process.env.KREWBOT_SECRETS)"], { stdout: "pipe" });
  expect((await new Response(p.stdout).text()).trim()).toBe("file");
});
