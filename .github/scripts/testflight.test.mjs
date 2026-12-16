import assert from "node:assert/strict";
import test from "node:test";
import { check } from "./testflight.mjs";

const tag = "v1.7.1";
const sha = "a".repeat(40);
function fixture(options = {}) {
  const posts = [];
  const states = [];
  const marker = {
    exists: async () => states.length > 0,
    set: async (state) => {
      if (options.readonly) throw Error("marker unavailable");
      states.push(state);
    },
  };
  let tick = 0;
  const wait = async () => tick++;
  const build = {
    id: "ios",
    attributes: {
      version: "102",
      processingState: "VALID",
      expired: !!options.expired,
    },
  };
  const run = {
    id: "run",
    relationships: { sourceBranchOrTag: { data: { id: "tag" } } },
    attributes: {
      executionProgress: "COMPLETE",
      completionStatus: options.status || "SUCCEEDED",
      sourceCommit: { commitSha: options.sha || sha },
    },
  };
  const api = async (path, body) => {
    if (body) {
      posts.push(body);
      assert.equal(path, "ciBuildRuns");
      if (options.lost) throw Error("lost response");
      return { data: run };
    }
    const route = path.split("?")[0];
    switch (route) {
      case "apps/6840450461/ciProduct":
        return { data: { id: "product" } };
      case "ciProducts/product/workflows":
        return {
          data: [
            { id: "flow", attributes: { name: "Default", isEnabled: true } },
          ],
        };
      case "ciWorkflows/flow":
        return {
          included: [
            {
              type: "scmRepositories",
              id: "repo",
              attributes: {
                httpCloneUrl:
                  options.url ||
                  "https://github.com/krewbot-organization/LocalMuse.git",
              },
            },
          ],
        };
      case "scmRepositories/repo/gitReferences":
        return { data: [], links: { next: "page2" } };
      case "page2":
        return {
          data: [
            {
              id: "tag",
              attributes: {
                kind: "TAG",
                canonicalName: "refs/tags/" + tag,
                isDeleted: options.missing,
              },
            },
          ],
        };
      case "ciWorkflows/flow/buildRuns":
        return { data: tick >= options.auto ? [run] : [] };
      case "ciBuildRuns/run":
        return { data: run };
      case "ciBuildRuns/run/builds":
        assert.match(path, /filter\[preReleaseVersion.version\]=1\.7\.1&/);
        return {
          data: [
            {
              id: build.id,
              attributes: { version: null, processingState: null },
            },
          ],
        };
      case "builds":
        if (!path.includes("filter[id]"))
          return { data: options.upload ? [build] : [] };
        assert.match(
          path,
          /filter\[id\]=ios&include=buildBetaDetail,betaGroups/,
        );
        assert.match(path, /filter\[preReleaseVersion.version\]=1\.7\.1&/);
        if (options.pending) return { data: [] };
        return {
          data: [options.mismatch ? { ...build, id: "other" } : build],
          included: [
            {
              type: "buildBetaDetails",
              attributes: { internalBuildState: "IN_BETA_TESTING" },
            },
            {
              type: "betaGroups",
              attributes: { isInternalGroup: !options.external },
            },
          ],
        };
      default:
        throw Error("Unexpected request " + path);
    }
  };
  return {
    posts,
    states,
    start: (mode = "ensure") => check({ api, tag, sha, mode, wait, marker }),
  };
}

test("inspection never creates a build", async () => {
  const f = fixture();
  await f.start("inspect");
  assert.equal(f.posts.length, 0);
});
test("only start the specific Apple tag and workflow", async () => {
  const f = fixture();
  await f.start();
  assert.deepEqual(f.posts, [
    {
      data: {
        type: "ciBuildRuns",
        relationships: {
          workflow: { data: { type: "ciWorkflows", id: "flow" } },
          sourceBranchOrTag: { data: { type: "scmGitReferences", id: "tag" } },
        },
      },
    },
  ]);
});
for (const auto of [0, 3, 6])
  test("reuse an automatic run at poll " + auto, async () => {
    const f = fixture({ auto });
    await f.start();
    assert.equal(f.posts.length, 0);
  });
for (const [label, opts, error, count = 0] of [
  ["missing tag", { missing: true }, /missing/],
  ["wrong repository", { url: "https://example.com" }, /Unexpected repository/],
  ["unknown upload", { upload: true }, /Existing upload/],
  ["failed archive", { auto: 0, status: "FAILED" }, /successful build/],
  ["wrong commit", { auto: 0, sha: "b".repeat(40) }, /conflicting/],
  ["wrong upload ID", { auto: 0, mismatch: true }, /Unexpected TestFlight/],
  ["expired upload", { auto: 0, expired: true }, /Invalid TestFlight/],
  ["not listed yet", { auto: 0, pending: true }, /not confirmed/],
  ["external only", { auto: 0, external: true }, /not confirmed/],
  ["lost response", { lost: true }, /lost response/, 1],
])
  test(label, async () => {
    const f = fixture(opts);
    await assert.rejects(f.start(), error);
    assert.equal(f.posts.length, count);
  });

test("stale Apple list across retries after a lost response", async () => {
  const f = fixture({ lost: true });
  await assert.rejects(f.start(), /lost response/);
  await assert.rejects(f.start(), /Prior submission/);
  assert.deepEqual(f.states, ["pending", "error"]);
  assert.equal(f.posts.length, 1);
});
test("failed reservation prevents a submission", async () => {
  const f = fixture({ readonly: true });
  await assert.rejects(f.start(), /marker unavailable/);
  assert.equal(f.posts.length, 0);
});
test("retry follows the accepted build once it appears", async () => {
  const f = fixture({ lost: true, auto: 7 });
  await assert.rejects(f.start(), /lost response/);
  await f.start();
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.states, ["pending", "error", "success"]);
});
