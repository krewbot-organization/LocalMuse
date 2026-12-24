// A move starts the release this KrewBot runs on the new server, not whatever was built last, and a download the
// registry refuses ends the move with a plain message: nobody is asked for a registry token.
import { expect, test } from "bun:test";
import { IMAGE_UNAVAILABLE, moveImage, pullFailText } from "../../src/migration/migration.ts";

test("the new server gets this KrewBot's own release; a build that isn't a release gets edge", () => {
  expect(moveImage("1.7.27")).toBe("ghcr.io/krewbot-organization/krewbot:1.7.27");
  expect(moveImage("1.8.0-beta.2")).toBe("ghcr.io/krewbot-organization/krewbot:1.8.0-beta.2");
  expect(moveImage("dev")).toBe("ghcr.io/krewbot-organization/krewbot:edge");
  expect(moveImage("1.7")).toBe("ghcr.io/krewbot-organization/krewbot:edge");
});

test("a refused or missing image says moving isn't available, without asking for a token", () => {
  for (const stderr of [
    "Error response from daemon: denied",
    'Error response from daemon: Head "https://ghcr.io/v2/x/manifests/1.7.27": unauthorized',
    "Error response from daemon: manifest for ghcr.io/krewbot-organization/krewbot:1.7.99 not found: manifest unknown",
  ]) {
    const text = pullFailText(stderr);
    expect(text).toBe(IMAGE_UNAVAILABLE);
    expect(text).not.toMatch(/token|login|ghcr|vault/i);
  }
  expect(pullFailText("dial tcp: lookup ghcr.io: no such host\n")).toBe("Downloading the image: dial tcp: lookup ghcr.io: no such host");
  expect(pullFailText("sh: docker: command not found")).toBe("Downloading the image: sh: docker: command not found");
});
