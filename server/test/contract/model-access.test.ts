// Every ModelAccess in this repo against the shared contract.
import { afterAll, describe } from "bun:test";
import { REAL_TOKEN, startTestServer, type TestServer } from "../support/harness.ts";
import { modelAccessContract } from "./model-access.contract.ts";

let t: TestServer | undefined;
afterAll(async () => {
  await t?.stop();
}, 30_000);

describe("ModelAccess", () => {
  modelAccessContract("the local key proxy (the person's own subscription)", async () => {
    t ??= await startTestServer();
    t.fake.rejectAuth = false;
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN }).catch(() => {});
    const fake = t.fake;
    return {
      access: t.app.services.modelAccess,
      secret: REAL_TOKEN,
      provider: () => ({ calls: fake.authHeaders.length, lastAccepted: fake.authHeaders.at(-1) === `Bearer ${REAL_TOKEN}` }),
      revoke: () => {
        fake.rejectAuth = true;
      },
      status: () => t!.app.services.settings.model.status,
    };
  });
});
