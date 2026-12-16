// No dependencies. Only the release environment on main supplies Apple credentials.
import { sign } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const app = "6840450461";
const base = "https://api.appstoreconnect.apple.com/v1/";
const encode = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function token() {
  const { ASC_KEY_ID: kid, ASC_ISSUER_ID: iss, ASC_KEY_P8: key } = process.env;
  if (!kid || !iss || !key)
    throw Error("Missing App Store Connect configuration");
  const iat = Math.floor(Date.now() / 1000);
  const payload =
    encode({ alg: "ES256", kid, typ: "JWT" }) +
    "." +
    encode({ iss, iat, exp: iat + 600, aud: "appstoreconnect-v1" });
  const signature = sign("sha256", Buffer.from(payload), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return payload + "." + signature.toString("base64url");
}

async function apple(path, body) {
  const url = new URL(path, base);
  if (!url.href.startsWith(base)) throw Error("Invalid Apple API URL");
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: "Bearer " + token(),
      "Content-Type": "application/json",
    },
    body: body && JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    const codes = result.errors?.map((e) => e.code).join(", ") || "";
    throw Error(
      `Apple ${url.pathname.split("/")[2]} returned HTTP ${response.status} ${codes}`,
    );
  }
  return result;
}

async function list(api, path) {
  const rows = [];
  while (path) {
    const page = await api(path);
    if (!Array.isArray(page.data)) throw Error("Expected an Apple collection");
    rows.push(...page.data);
    path = page.links?.next;
  }
  return rows;
}

function one(rows, label) {
  if (rows.length !== 1 || !rows[0].id)
    throw Error(`Expected one ${label}, found ${rows.length}`);
  return rows[0];
}

async function resolveWorkflow(api) {
  const { data: product } = await api(`apps/${app}/ciProduct`);
  const workflows = await list(
    api,
    `ciProducts/${product.id}/workflows?limit=200`,
  );
  const workflow = one(
    workflows.filter((w) => w.attributes.name === "Default"),
    "Default workflow",
  );
  if (!workflow.attributes.isEnabled) throw Error("Default workflow disabled");
  const { included } = await api(
    `ciWorkflows/${workflow.id}?include=repository`,
  );
  const repo = one(
    included.filter((r) => r.type === "scmRepositories"),
    "workflow repository",
  );
  const url = repo.attributes.httpCloneUrl?.toLowerCase().replace(/\.git$/, "");
  if (url !== "https://github.com/krewbot-organization/localmuse")
    throw Error("Unexpected repository");
  return { workflow: workflow.id, repo: repo.id };
}

const uploadFilter = (tag) =>
  `filter[app]=${app}&filter[preReleaseVersion.platform]=IOS&filter[preReleaseVersion.version]=${tag.slice(1)}`;

async function inspect(api, { repo, workflow }, tag, sha) {
  const refs = await list(
    api,
    `scmRepositories/${repo}/gitReferences?limit=200`,
  );
  const tags = refs.filter(
    (r) => r.attributes.kind === "TAG" && !r.attributes.isDeleted,
  );
  const matches = tags.filter(
    (r) => r.attributes.canonicalName === "refs/tags/" + tag,
  );
  const ref = matches.length ? one(matches, "release tag").id : undefined;
  console.log(
    `Apple lists ${tags.length} active tags. ${tag} present: ${Boolean(ref)}`,
  );
  const runs = await list(
    api,
    `ciWorkflows/${workflow}/buildRuns?include=sourceBranchOrTag&limit=200&sort=-number`,
  );
  const matching = runs.filter((r) => {
    const source = r.relationships?.sourceBranchOrTag?.data?.id;
    const commit = r.attributes.sourceCommit?.commitSha;
    if (ref && source === ref) {
      if (commit && commit !== sha)
        throw Error("Release tag has conflicting commits");
      return true;
    }
    if (
      commit === sha ||
      (!source && r.attributes.executionProgress !== "COMPLETE")
    )
      throw Error(
        "Possible existing build with an unresolved or different ref. Check Xcode Cloud.",
      );
    return false;
  });
  const query = uploadFilter(tag);
  const uploads = await list(api, "builds?" + query + "&limit=200");
  console.log(
    `Matching workflow runs: ${matching.length}. TestFlight uploads: ${uploads.length}.`,
  );
  return { ref, run: matching[0], uploads };
}

async function monitor(api, run, sha, ref, wait) {
  for (let i = 0; i < 95; i++) {
    const { data } = await api(
      `ciBuildRuns/${run.id}?include=sourceBranchOrTag`,
    );
    const { number, executionProgress, completionStatus, sourceCommit } =
      data.attributes;
    if (
      data.relationships?.sourceBranchOrTag?.data?.id !== ref ||
      (sourceCommit?.commitSha && sourceCommit.commitSha !== sha)
    )
      throw Error("Unexpected build source");
    console.log(
      `Xcode Cloud #${number}: ${completionStatus || executionProgress}`,
    );
    if (executionProgress === "COMPLETE") {
      if (completionStatus !== "SUCCEEDED" || sourceCommit?.commitSha !== sha)
        throw Error("Expected a successful build of the release commit");
      return;
    }
    await wait(30000);
  }
  throw Error("Timed out waiting for Xcode Cloud");
}

// Serialized by the workflow. Persist the reservation before sending a POST,
// even when Apple loses the response or takes time to list the resulting run.
function releaseStatus(sha, tag) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GH_TOKEN } = process.env;
  const context = "TestFlight fallback / " + tag;
  const request = async (path, body) => {
    const response = await fetch(
      "https://api.github.com/repos/" + repo + "/" + path,
      {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: "Bearer " + GH_TOKEN,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      },
    );
    if (!response.ok)
      throw Error("GitHub release status HTTP " + response.status);
    return response.json();
  };
  return {
    async exists() {
      for (let page = 1; ; page++) {
        const rows = await request(
          "commits/" + sha + "/statuses?per_page=100&page=" + page,
        );
        if (rows.some((row) => row.context === context)) return true;
        if (rows.length < 100) return false;
      }
    },
    set(state) {
      return request("statuses/" + sha, {
        state,
        context,
        target_url: "https://github.com/" + repo + "/actions/runs/" + id,
      });
    },
  };
}

export async function check({
  tag,
  sha,
  mode,
  api = apple,
  wait = sleep,
  marker = releaseStatus(sha, tag),
}) {
  if (
    !/^v\d+\.\d+\.\d+$/.test(tag) ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !["inspect", "ensure"].includes(mode)
  )
    throw Error("Invalid release inputs");
  const target = await resolveWorkflow(api);
  let snapshot = await inspect(api, target, tag, sha);
  if (mode === "inspect") {
    if (!snapshot.ref)
      throw Error("Release tag missing from Apple. No build requested.");
    return;
  }
  // Give automatic delivery time to arrive. Always recheck before submitting.
  for (let i = 0; i < 6 && !snapshot.run && !snapshot.uploads.length; i++) {
    await wait(30000);
    snapshot = await inspect(api, target, tag, sha);
  }
  let { ref, run, uploads } = snapshot;
  if (!ref) throw Error("Release tag missing from Apple. No build requested.");
  if (!run && uploads.length)
    throw Error(
      "Existing upload without matching run. Verify its origin manually.",
    );
  const reserved = await marker.exists();
  if (!run && reserved)
    throw Error(
      "Prior submission recorded. Check Apple manually before any new request.",
    );
  if (!run) await marker.set("pending");
  try {
    await deliver(api, target, tag, sha, ref, run, wait);
  } catch (error) {
    if (reserved || !run) await marker.set("error");
    throw error;
  }
  if (reserved || !run) await marker.set("success");
}

async function deliver(api, target, tag, sha, ref, run, wait) {
  if (!run) {
    console.log(
      "Requesting one build. If interrupted, inspect Apple before retrying.",
    );
    const relationships = {
      workflow: { data: { type: "ciWorkflows", id: target.workflow } },
      sourceBranchOrTag: { data: { type: "scmGitReferences", id: ref } },
    };
    ({ data: run } = await api("ciBuildRuns", {
      data: { type: "ciBuildRuns", relationships },
    }));
  }
  await monitor(api, run, sha, ref, wait);
  for (let i = 0; i < 18; i++) {
    // The Xcode Cloud relationship can return a sparse build with null
    // attributes. Keep its identity, then read the TestFlight record itself.
    const linked = await api(
      `ciBuildRuns/${run.id}/builds?${uploadFilter(tag)}&limit=2`,
    );
    if (linked.data.length) {
      const { id } = one(linked.data, "iOS upload");
      if (!id) throw Error("Missing Xcode Cloud build ID");
      const result = await api(
        `builds?${uploadFilter(tag)}&filter[id]=${encodeURIComponent(id)}&include=buildBetaDetail,betaGroups&limit=2`,
      );
      if (!result.data.length) {
        console.log("Awaiting the matching TestFlight upload.");
        await wait(30000);
        continue;
      }
      const build = one(result.data, "TestFlight upload");
      if (build.id !== id) throw Error("Unexpected TestFlight build ID");
      const { processingState, version, expired } = build.attributes;
      const state = result.included?.find((i) => i.type === "buildBetaDetails")
        ?.attributes.internalBuildState;
      const internal = result.included?.some(
        (i) => i.type === "betaGroups" && i.attributes.isInternalGroup,
      );
      console.log(
        `TestFlight ${tag} (${version}): ${processingState}, ${state || "pending"}, internal group: ${!!internal}`,
      );
      if (expired || ["FAILED", "INVALID"].includes(processingState))
        throw Error("Invalid TestFlight build");
      if (
        version &&
        expired === false &&
        processingState === "VALID" &&
        state === "IN_BETA_TESTING" &&
        internal
      )
        return;
    }
    await wait(30000);
  }
  throw Error("Internal TestFlight delivery not confirmed");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { TAG: tag, RELEASE_SHA: sha, MODE: mode } = process.env;
  await check({ tag, sha, mode });
}
