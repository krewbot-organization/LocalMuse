// The container's entrypoint makes every key file the hosts deliver under /run/secrets the server user's alone
// (container/Dockerfile): hosts like Fly write them root-owned and world-readable (0755), where the agent user could
// read them. Security review L-3: the cloud move's file (the transfer private key and the receiver's code) was
// missing from that list.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MOVE_FILE } from "../../src/move/target.ts";
import { ATTEST_FILE } from "../../src/relay/attest.ts";
import { IDENTITY_FILE } from "../../src/relay/identity.ts";
import { DOCKER_SECRET_PATH } from "../../src/secrets/secret-store.ts";

const DOCKERFILE = readFileSync(resolve(import.meta.dir, "../../../container/Dockerfile"), "utf8");

test("SEC L-3: the entrypoint locks every /run/secrets file the server reads, the move file included", () => {
  const loop = DOCKERFILE.match(
    /for f in ((?:\/run\/secrets\/\S+ ?)+); do' \\\n\s+'\s+if \[ -e "\$f" \] && ! \{ chown krewbot:krewbot "\$f" && chmod 0400 "\$f"; \}/,
  );
  expect(loop).not.toBeNull();
  const locked = loop![1]!.trim().split(/\s+/);
  for (const f of [MOVE_FILE, ATTEST_FILE, IDENTITY_FILE, DOCKER_SECRET_PATH]) expect(locked).toContain(f);
  // Every /run/secrets path the server names is one of them.
  const named = new Set<string>();
  for (const src of ["move/target.ts", "relay/attest.ts", "relay/identity.ts", "secrets/secret-store.ts"])
    for (const [p] of readFileSync(resolve(import.meta.dir, "../../src", src), "utf8").matchAll(/\/run\/secrets\/[a-z_]+/g)) named.add(p);
  expect([...named].sort()).toEqual([...locked].sort());
});
