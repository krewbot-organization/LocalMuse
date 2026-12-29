# Releasing

One line, `main`, and three stages every release goes through: **dev → beta → prod**. Each version is built
once, at its tag; promoting it never builds again, it offers the very same files to more people.

```
PR (Conventional title) ── CI ──▶ main ── merge "chore(main): release X.Y.Z" ──▶ tag vX.Y.Z
DEV   automatic: tests again; KrewBot.dmg (signed, notarized) → GitHub pre-release + the dev update feed;
      Xcode Cloud → TestFlight "Dev Team"; the container image and the hosted assistants' image
BETA  promote (by hand): the same DMG → the beta feed + /beta/KrewBot.dmg; the same iPhone build → "Beta" group
PROD  promote (by hand): the same DMG → the prod feed + /prod/KrewBot.dmg (krewbot.com), the GitHub release
      marked Latest; the same iPhone build submitted for App Store review
```

The maintainers' `release` skill walks through all of it; this page is the reference.

## Pull requests and versions

Pull requests are squash-merged, so a pull request's **title** becomes its commit on `main`, and it must be a
[Conventional Commit](https://www.conventionalcommits.org) (checked by `pr-title.yml`): `feat: …` makes the next
release a minor one, `fix: …` a patch, `feat!: …` a major one; `docs:`, `chore:`, `ci:`, `refactor:`, `test:`,
`perf:` and `build:` don't release by themselves. CI (`ci.yml`: the server and the tailscale helper on Linux) must
pass to merge.

[release-please](https://github.com/googleapis/release-please) (`release.yml`, on every push to `main`) keeps one
pull request open, **`chore(main): release X.Y.Z`**, with the next version and `CHANGELOG.md`. Merging it is the
decision to release. The version is the tag's, for the Mac app, its server, the images **and the iPhone app**
(`.release-please-manifest.json` holds the last one released): `apps/ci_scripts/ci_post_clone.sh` sets the
iPhone's version from Xcode Cloud's `CI_TAG` (an untagged build stays 1.0), with Xcode Cloud's build number.
**A version must always go up, never below what the App Store has approved** (1.0 on 2026-12-04): App Store
Connect rejects a lower one (ITMS-90062). That's why the public launch went to 1.1.0, not 0.1.0. Never force a
version below that with `Release-As`.

**Only the owner moves the minor or major number, and only by saying so explicitly.** Releases stay on the current
line (1.1.x since 2026-12-07) whatever release-please proposes: before merging the release pull request, check its
title; when a `feat:` (or `feat!:`) made it propose a new minor (or major), don't merge it. Pin it first: squash-merge
a pull request whose body has `Release-As: 1.1.N` (the next patch), and the release pull request follows. A version
moved without that approval (1.2.0–1.2.3 on 2026-12-07) goes back with the next pinned patch.

## Dev: the tag (automatic)

When release-please tags `vX.Y.Z` (about 30 minutes, much of it Apple's notary), `release.yml` marks its GitHub
release a **pre-release** at once (never shown as the newest release before prod), then:

1. runs CI again on the tagged commit;
2. builds the Mac app with the version, signs it as THREE NINE O SEVEN LLC, checks its bundled server starts and
   notarizes the DMG (`mac-dmg.yml`, [release-signing.md](release-signing.md));
3. attaches `KrewBot.dmg`, `KrewBot.dmg.sha256` and a build attestation to the GitHub release
   (anyone can check where a DMG came from: `gh attestation verify KrewBot.dmg --repo krewbot-organization/localmuse`);
4. offers it on the **dev** update channel (`publish-update.yml`), and uploads it once to `/dmg/KrewBot-vX.Y.Z.dmg`;
5. builds the container image (`image.yml`: `:X.Y.Z`, `:edge`, `:sha-<commit>`) and the hosted assistants' image
   (`fly-image.yml`, below).

Xcode Cloud normally sees the same tag and sends the iPhone build to internal TestFlight.
A green Mac release alone cannot establish iPhone delivery. If no build appears, use the
[manual check](../.github/workflows/testflight.yml) on main for a GitHub pre-release with its `KrewBot.dmg` attached.

```sh
gh workflow run testflight.yml --ref main -f tag=v1.7.1 -f mode=inspect
# After checking the result, request a missing build and verify internal delivery
gh workflow run testflight.yml --ref main -f tag=v1.7.1 -f mode=ensure
```

The [check](../.github/scripts/testflight.mjs) uses the release environment's App Store Connect key.
Inspection only reads Apple data. Ensure waits three minutes for an automatic run, then requests
at most one build of the exact tag. It follows an existing run, refuses a conflicting upload or
unknown tag, and requires a successful matching commit and a valid build in internal testing.
A build already uploaded outside Xcode Cloud needs manual verification. No external groups are changed.

Requests for a tag are serialized. Before submitting, ensure records a commit status for this
tag. A retry can monitor an existing run, but cannot resubmit if that status exists, even after
a lost response. An interruption after reservation may require a manual build in Xcode Cloud.
Apple can still start a build between the final read and
submission. After a timeout, cancellation or lost response, inspect Apple's runs and uploads
before retrying. Never move a published tag to force a build. See the [bounded checks](../verification/models/testflight.py)
and [API replay tests](../.github/scripts/testflight.test.mjs).

A failed run: **Re-run failed jobs** on it (e.g. the DMG job "was not acquired by Runner" when GitHub has no macOS runner free; setting the repo variable `MAC_RUNNER` to `macos-15-intel` moves the Mac jobs to Intel runners, and deleting it moves them back). A bad release is fixed by the next one (roll forward): Sparkle never
installs an older version.

## Promoting: beta, then prod (by hand)

After testing on dev (the maintainers' fresh-install and browser checks), check compatibility both ways against
the builds people run today ([`protocol/published-apps/builds.txt`](../protocol/published-apps/builds.txt)): the
version's server against those apps, and the version's iPhone app against the Mac server they run
(`published-apps.yml`, examples in its header). Promoting changes that set: update `builds.txt` afterwards.

```sh
gh workflow run publish-update.yml -f tag=v0.2.0 -f channel=beta   # later: -f channel=prod
```

It downloads the release's DMG, checks it against `KrewBot.dmg.sha256`, its notarization, its team and its update
key, and that it's newer than what the channel offers; then it points the channel's feed at `/dmg/KrewBot-vX.Y.Z.dmg`
and copies it to the channel's link (`/beta/KrewBot.dmg` for testers, `/prod/KrewBot.dmg` for krewbot.com).
`prod` also marks the GitHub release **Latest** and points the container image's `:latest` at the release's own
`:X.Y.Z` (no rebuild); a dev release never moves `:latest`.

The iPhone side is in App Store Connect: at beta, add the tag's build to the external group **Beta** (Apple
reviews each build for external testers, usually within hours); at prod, submit it for App Store review.

## Update channels

The update server (`updates/`, the `krewbot-updates` Worker and R2 bucket) serves:

| Path | What |
| --- | --- |
| `/dev/appcast.xml`, `/beta/appcast.xml`, `/prod/appcast.xml` | each channel's feed |
| `/beta/KrewBot.dmg`, `/prod/KrewBot.dmg` | the channel's download link (dev's is the GitHub pre-release) |
| `/dmg/KrewBot-vX.Y.Z.dmg` | each released version, uploaded once, never changed |
| `/models/llm/dev/`, `/models/llm/beta/`, `/models/llm/prod/` | each channel's list of models to run on a Mac: `manifest.json` and its signature `manifest.json.sig` (below) |
| `/models/<set>/` | voice calls' speech models (design §16): `manifest.json` and its files, one folder per set, never changed. `apps/scripts/voice-models.sh` uploads a new set (idempotent); the apps use only the manifest whose SHA-256 they pin (`VoiceModelSet.manifestSHA256`, its copy in `updates/models/<set>/`), so a new set ships with the app release that pins it |
| `/models/llm/<file>.gguf` (`.tar` for a lamq model) | "Run on this Mac"'s model weights, uploaded once and never changed (published separately with the list, below) |
| `/llama/<build>/llama-server-macos-arm64.tar.gz` | the llama-server the Mac app bundles, built once by the `llama-build` workflow and never changed ("llama-server", below) |
| `/ds4/<build>/ds4-server-macos-arm64.tar.gz` | the ds4-server the Mac app bundles, built once by the `ds4-build` workflow and never changed ("ds4-server", below) |
| `/lamq/<build>/lamq-runtime-macos-arm64.tar.gz` | the lamq runtime the Mac app downloads with a lamq model, built, signed and notarized once by the `lamq-build` workflow and never changed ("lamq", below) |

A Mac reads its channel's feed (`KrewBot.updateChannel`: `dev`, `beta` or `prod`). On its first launch it compares
its own version with each feed's current one: at most prod's → prod, else at most beta's → beta, else dev (a GitHub
pre-release newer than both). A Mac saved as `dev` before this rule is decided again once (prod when its version is
at most prod's, `KrewBot.updateChannelDecidedByVersion` records it). Until the channel is decided no update check runs:
a feed that doesn't answer, or answers 404, means the next launch (or Check for Updates…) tries again.
**Settings → Advanced → About → Updates** changes it. A Mac that moves to a
less advanced channel stays on its newer version until that channel catches up.

## Local models

"Run on this Mac" offers a tested list of models, one picked per memory tier. The list and its model files are
published separately, as a signed manifest per update channel, so models and their safe settings change without an
app release. The app has no list built in: this repository holds only its format (the parser,
`server/src/runtime/local/manifest.ts`) and how a Mac reads it.

- **What it may say:** per model `id`, `name`, `file` (its GGUF, under `/models/llm/` on the update server; one file
  per id), `sha256`, `sizeBytes`, `minMemoryGB` (smaller Macs get a warning when picking it), `slots`, an optional
  `bytesPerToken` (memory per token of context, for whether the model and its context fit; a default otherwise),
  an optional `maxContext` (the longest context tested with it and its settings: 32768, 49152, 65536 or 131072; a
  longer one doesn't fit, so Advanced doesn't offer it and Recommended doesn't pick it; an oMLX model's is 65536 when
  absent, another engine's is bounded by memory alone; apps before 1.7.7 read it on oMLX models only and leave out
  any other model that has it, so such an entry needs a `minApp` of 1.7.7),
  an optional `parts` (a model split in several GGUFs: the files after `file`, in order, each with its `file`,
  `sha256`, `sizeBytes` and `source`, named `<name>-0000N-of-0000M.gguf` as llama-server looks for them; every part
  is downloaded and checked, `file` last, and the disk check counts them all; the fit check counts all but a part
  marked `"gpu": false`, which llama-server keeps in CPU memory (older apps count it, so they pick the model only where
  it fits counted whole); older apps read only `file`, so a split model needs a `minApp` of 1.2.7 or later), an optional `settings` (its tested sampling and reasoning,
  given to llama-server when it starts: `temperature` 0–2, `topP` 0–1, `topK` 0–1000, `minP` 0–1,
  `presencePenalty` -2–2, `reasoning` `on` or `off`, `reasoningEffort` `low`, `medium` or `high`; known keys only,
  each range-checked, never raw flags; older apps ignore it and run llama-server's defaults; `mtp`, true or false,
  speculative decoding with the MTP head built into the model's file (ds4's `--mtp`; for llama-server `--spec-type
  draft-mtp` with no draft file, from 1.2.15, so such an entry needs that `minApp`; a `draft` takes its place); for a
  llama-server model also `ubatch`, a power of two from 32 to 4096 (its `-ub`, 2048 when absent), and with a `draft`
  or `mtp`: `draftMax` 1–16, `draftPMin` 0–1 and `draftCacheType`
  `f16`, `q8_0` or `q4_0` (its K/V cache type, f16 when absent); `cacheType`, the same for the model's own KV cache
  (`-ctk`/`-ctv`, from 1.2.22, so such an entry needs that `minApp`; `bytesPerToken` is then measured at it); and `cpuMoeLayers` 1–128, the MoE expert weights of
  the first this many layers kept in CPU memory (`--n-cpu-moe`), so a model fits a smaller Mac's GPU: give the
  GPU-resident bytes as `gpuBytes` for the fit check; apps up to 1.2.15 ignore it and would load the whole model on
  the GPU, so such an entry needs a `minApp` of 1.2.16; with it llama-server also gets `--fit off`, so it doesn't
  move more layers off the GPU on its own (other models keep its default fitting); ds4 ignores these), an optional
  `byMemory` (llama-server models only, from 1.2.17: a list of `{minMemoryGB, cpuMoeLayers, gpuBytes}` placements for
  Macs with more memory than the entry's `minMemoryGB`; the one with the biggest `minMemoryGB` a Mac reaches replaces
  `settings.cpuMoeLayers` and `gpuBytes` there, `cpuMoeLayers` 0 meaning all on the GPU; older apps ignore it and use
  the entry's own placement everywhere, so it needs no `minApp`), an optional `draft` (llama-server
  models only: an MTP draft model, a separate GGUF, with its `file`, `sha256`, `sizeBytes`, `bytesPerToken` (its KV
  cache per token of context at f16) and `source`; downloaded and checked like a part, before `file`; the fit check
  counts its weights and its KV for the whole context at `draftCacheType`; llama-server gets it as
  `--spec-type draft-mtp --spec-draft-model <file>`; apps up to 1.2.12 ignore it and these settings and would run the
  model without it, so an entry with either needs a `minApp` of 1.2.13 or later), an optional `engine` (`llama`, the default, `ds4`:
  DwarfStar's ds4-server runs it; older apps don't know it, so a ds4 model needs a `minApp` of the first release that
  bundles ds4-server; or `lamq`: LookAtMyQuant's runtime runs it, "lamq" below; its `file` and `parts` are plain `.tar`
  files with free names, unpacked into one folder, a part marked `"gpu": false` being one lamq reads from the disk; its
  settings are `temperature`, `topP` and `reasoning`/`reasoningEffort` only, and it takes no `draft` or `byMemory`;
  apps before it skip it (their parser wants a `.gguf`), and it needs a `minApp` of the first release that downloads
  lamq too), an optional `vision` (ds4 models only, from 1.2.19: the model's vision encoder, a separate
  GGUF, with its `file`, `sha256`, `sizeBytes` and `source`; downloaded and checked like a part, also by a Mac that
  already has the model; the fit check counts it on top of `gpuBytes`; ds4-server gets `--vision <file>` and the model
  reads images and is offered the screenshot tools; a model without one gets each image as a short note instead and
  isn't offered them; older apps ignore it and run the model text-only, so it needs no `minApp`),
  an optional `note` (shown under it) and `reasoning: "off"` (for older apps; `settings.reasoning` comes first), `minApp`, the oldest app version that runs it (a
  pre-release counts as older than its release), and `source`, where the file was copied from (ignored by
  the app); `tiers`, the pick for each memory size, read by apps before Recommended (keep it); the
  smallest tier is also the least memory "Run on this Mac" runs on (never under 8 GB, whatever it says; apps up
  to 1.2.15 never under 18 GB, up to 1.2.21 never under 16 GB);
  `recommended`, what Recommended runs per memory size and optionally chip class (`chip`: `base`, `pro`, `max` or
  `ultra`, from the Mac's `machdep.cpu.brand_string`; an entry with one comes before one without), a `model` and its
  `context` (`32768`, from 1.2.22, for a Mac with little memory: chats there list only KrewBot's core tools; `65536` or
  `131072`), the model's own `reasoning` going with it (a pick whose model this app skips for
  `minApp` falls back to `tiers`, and every pick must fit the Mac's GPU memory with its context); and `revoked`, SHA-256s of files that must never run again. Never an engine's flags, and the engine only among the bundled ones. Fields the app doesn't know (like `comment`) are ignored; an
  entry with a bad field, or for a newer app than the one reading it, is left out. A model's `file` and `sha256`
  never change once published: new weights get a new `id`.
- **macOS recommendations** can use an optional `minMacOS` string such as `"15.0"` or `"26.2.1"` on each `recommended` entry. For each memory and chip combination, put the generic pick first so older apps that ignore the field keep that pick. Use llama.cpp for the generic macOS 14 fallback. The server ranks matching entries by memory tier, then chip specificity, then the highest minimum OS version the inference Mac meets. A missing OS version matches only generic entries. Engine compatibility and memory checks still apply. The rule affects Recommended only. Advanced can still list any compatible model.
- **Reading it:** each Mac that can run a model (Apple Silicon with the memory for it), or has chosen one, reads its
  update channel's copy at launch and once a day (the Mac app passes the channel to its server as
  `KREWBOT_UPDATE_CHANNEL`), checks its Ed25519 signature against the keys built into the app, and keeps the last
  good one in its models folder (`catalog.json`); offline it uses that. With none yet (offline since it was installed)
  it offers no model, and picking Run on this Mac says the list isn't there yet. Each published copy is stamped with its `channel` and a `serial` that only goes up: a Mac ignores (and logs) a manifest whose
  signature fails, one signed for another channel, and one whose serial isn't above the one it has, and tries again
  in a few minutes (up to an hour apart). A build with no update channel (built from source) reads prod's. `KREWBOT_LOCAL_MODEL_MANIFEST_URL` reads another address (testing; its signature, channel and serial are
  still checked).
- **What changes on a Mac:** a model the list drops (or whose file it changes) keeps working for whoever has
  downloaded it, until deleted, also when the Mac moves channel. Settings → Model has two modes:
  - **Recommended** (`model` empty in `settings.json`; new installs, and Macs that never chose by hand): choosing it
    is the person's consent to KrewBot downloading and deleting the models it picks, recorded with the mode in
    `catalog.json`, which also records each file's origin (downloaded by Recommended or chosen by hand). A newer signed manifest can change the pick. When the saved signed list contains macOS rules, the server also
    rechecks those rules at startup so an OS upgrade can change the pick without a new serial. A channel move
    or unreadable `catalog.json` alone never changes it. The new pick downloads in the background (a status line in
    Settings, never the chat's card), only while Run on this Mac is in use and with room on the disk for both
    models (else it waits, quietly); a download that keeps failing stops after 3 tries until the next manifest. It
    switches once nothing has run for 10 minutes, at most once a day, a shorter context length first summarizing
    the long chats. The pick it replaced is kept 7 days after the new one served a call (an upstream flip back needs
    no download), then deleted; a file chosen by hand is never deleted. A revoked pick stops at once and the new
    one downloads in the foreground, with the chat's card.
  - **Advanced** (a model named): nothing downloads unasked; only a model the person chose is downloaded, in
    Settings → Model or by setting `model` in `settings.json`. A later list never chooses, and a changed file
    under the same id keeps the one chosen.

  A model whose file is revoked, or that doesn't fit the Mac's memory with its context length, doesn't load and
  says why.

The list is signed with an Ed25519 key held only where it's published; its public half is the first of
`MANIFEST_PUBLIC_KEYS` in `server/src/runtime/local/manifest.ts`. The second is the next key (empty for now): a new
key ships there in an app release first, then the list is signed with it and it becomes the first. A key the app
doesn't have is ignored: the Macs keep the last good list. A change to the list's format here ships in an app release
before any list uses it.

### llama-server

The Mac app bundles llama.cpp's `llama-server` (`apps/scripts/bundle-server.sh`, `llama/` in the server's folder),
downloaded from the update server and checked against the SHA-256 pinned in that script. For now it isn't llama.cpp's
official release: that one runs Inkling 2 Mini's attention on the CPU (much slower) until upstream merges llama.cpp
PR #32808. The `llama-build` workflow builds llama.cpp release b13445 with that change
(`apps/scripts/patches/llama-b13445-inkling.patch`) as one static arm64 binary (any Apple Silicon Mac from macOS 14,
only system libraries), checks it, and uploads it once to `/llama/b13445-inkling-<commit>/llama-server-macos-arm64.tar.gz`
(never replaced). **Rebuilding:** `gh workflow run llama-build.yml --ref <branch>`, then pin the `llama_url` and
`llama_sha256` it prints (the run's summary) in `bundle-server.sh`. **Once a llama.cpp release includes PR #32808:**
drop the patch and the workflow, and point `bundle-server.sh` at that official release again.

### ds4-server

The Mac app also bundles DwarfStar's `ds4-server` ([antirez/ds4](https://github.com/antirez/ds4); `ds4/` in the
server's folder, with its Metal shaders, which it compiles at load, and licences) for the models whose list entry says
`"engine": "ds4"`, meant for Macs with 96 GB or more. Same path as llama-server: the `ds4-build` workflow builds it
at the commit it pins (arm64, any Apple Silicon Mac from macOS 14, only system libraries), checks it, and uploads it
once to `/ds4/<ds4 commit>-<commit>/ds4-server-macos-arm64.tar.gz`; `bundle-server.sh` pins `ds4_build` and
`ds4_sha256` (a build without them bundles nothing, and a ds4 model then says the runtime isn't in the build). A ds4 model's optional `gpuBytes` gives its weights' bytes in GPU memory, for the fit check, when that is
less than its file (ds4 keeps n-gram tables on disk). KrewBot starts it with the context per conversation (`--ctx`), the model's `slots` as batched sessions
(`--batched-session`) and `--mtp` when its settings say so; its sampling and reasoning settings go in each request
(ds4-server takes no flags for them), under the call's own fields. Its one-instance lock is in KrewBot's own folder (`DS4_LOCK_FILE`), not
`/tmp/ds4.lock`, which another user's ds4 may hold. It keeps each session's cache itself, so the
queue sends it none of llama-server's slot fields. **Rebuilding:** `gh workflow run ds4-build.yml --ref <branch>`,
then pin what it prints.

### oMLX

The manual `omlx-build` workflow builds two standalone oMLX 0.8.5 text inference candidates for Apple Silicon. The macOS 15 build uses MLX 0.32.5 for 15.0. The wheel labeled 26.0 requires **26.2** according to its arm64 load commands. The server excludes 26.0 and 26.1. Both candidates require independent qualification.

1. Review the pinned dependencies, distribution notices and model code. Run `gh workflow run omlx-build.yml --ref main` from the reviewed revision. The release environment restricts signing to main. Each job checks native binary paths and deployment targets, signs with the team's Developer ID, submits the signed contents to Apple, and verifies the extracted archive. Library validation stays enabled.
2. Keep the two workflow artifacts separate. Each contains `omlx-runtime-macos-arm64.tar.gz` and `candidate.txt` with its unique build ID, byte count and both SHA-256 values. Workflow artifacts may be accessible to repository readers. The workflow leaves the update bucket and model channels untouched.
3. For each artifact, verify the archive digest and size against the run summary. Run the [live KrewBot checks](localmuse/omlx.md#run-the-application-checks) on the target OS with this exact archive, its tree hash and the reviewed model. Include the oldest supported version and current hardware, both slot counts, ordinary and Stable Context, restart, repair and recovery. Confirm Gatekeeper accepts the downloaded build. Record OS, hardware, commit, run, hashes and measurements. Running a lower-target binary on a newer OS alone cannot establish compatibility.
4. After qualification deploy the update Worker with the oMLX route. Run `gh workflow run omlx-publish.yml --ref main -f build="$BUILD" -f sha256="$SHA256"` with the exact ID and archive digest from qualification. The workflow uploads the unchanged archive once to `omlx/<build>/omlx-runtime-macos-arm64.tar.gz` in the update bucket and checks the R2 copy. Separately check the served size, digest and range requests through the Worker. Never overwrite an existing build. Record the four candidate fields and `engine: "omlx"` in the corresponding `builds` entry in `server/src/runtime/local/omlx.ts`. Check the packaged app downloads it through the dev channel before promoting a signed catalog entry. Model quality approval is separate.

For a local development build use `apps/scripts/build-omlx-env.sh <new-directory> 15` or `26` on an Apple Silicon Mac with uv, then `python3 apps/scripts/check-omlx-binaries.py <directory> <target>`. The build script already creates KrewBotEngine.app. Use the local signing instructions in [the oMLX guide](localmuse/omlx.md#metal-shader-cache) without rerunning the bundler. Never pin a local signature.

### lamq

A model whose `engine` is `"lamq"` runs on LookAtMyQuant's MLX runtime (`lamq serve`;
[lookatmyquant](https://github.com/ShinMegamiBoson/lookatmyquant), MIT): a standalone CPython with lamq at a pinned
commit, our patches (`apps/scripts/patches/lamq-*.patch`: `LAMQ_SINGLE_CLIENT` keeps its prompt cache on with
KrewBot's key; a dropped request stops reading its prompt between two chunks and keeps what it read) and its dependencies at the versions and SHA-256s in `apps/scripts/lamq-requirements.txt`, about 470 MB,
made by `apps/scripts/build-lamq-env.sh`. It isn't in the app: the `lamq-build` workflow builds it once (arm64, wheels
for macOS 14), signs every Mach-O in it with the Developer ID (hardened runtime, the team checked), checks it runs
signed, notarizes it and uploads it once to `/lamq/<lamq commit>-<commit>/lamq-runtime-macos-arm64.tar.gz`; the server
pins its build, SHA-256 and size (`LAMQ_RUNTIME` in `server/src/runtime/local/lamq.ts`). A Mac downloads it with the
first lamq model chosen, as one more file of that model's download (the same progress, disk check, resume and SHA-256
check, also before every load), unpacks it once into `models/lamq-runtime/<build>/`, and deletes it with the last lamq
model. A model's tars are unpacked into `models/lamq/<name>/` (plain files only; again only when a SHA-256 changed), and
the download's disk check counts that copy too. KrewBot starts it with its runtime's own Python (`python3 -I bin/lamq
serve <folder>`), on 127.0.0.1 with a random port and a key (`LAMQ_API_KEY`, needed on `/health` too), offline, in its
own sandbox profile (it runs and reads only its runtime's folder), the q8_0 cache and two prompt snapshots (with these, lamq serves
one request at a time, so a lamq entry's `slots` must be 1); it keeps
each conversation's cache itself, so the queue sends it none of llama-server's slot fields. Until `LAMQ_RUNTIME` is
pinned, and in a build that has none, lamq models are left out of the list (Recommended falls back to the next pick).
**Rebuilding:** `gh workflow run lamq-build.yml --ref main` (its `release` environment runs only on main), then pin the `build`, `sha256` and `sizeBytes` it
prints; an Intel Mac never runs it ("Run on this Mac" needs Apple silicon). **A build from source:**
`apps/scripts/build-lamq-env.sh <folder>` on an Apple silicon Mac, then `KREWBOT_LAMQ_BIN=<folder>/bin/lamq` runs lamq
models on it (unsigned, nothing downloaded). **A model:** `apps/scripts/pack-lamq-model.sh <model folder> <out> <id>`
packs a LookAtMyQuant model folder into its reproducible tars (`<id>.tar`, and `<id>-table.tar` for Qwen4's n-gram
table, `"gpu": false`) and prints their list fields.

## Hosted assistants (decided 2026-11-29)

Every release (at its tag) also builds the hosted assistants' image (`fly-image.yml`) and pushes it to Fly's registry as
`registry.fly.io/krewbot-assistants:<commit>`, the tagged commit's first 12 characters. The run's summary names the
image. Nothing changes for the hosted assistants until the hosted image is rolled out by the cloud operator. The same
job builds the browser machines' image (`container/browser.Dockerfile`) under the same label as
`registry.fly.io/krewbot-browsers:<commit>`; the cloud moves each browser machine to its assistant's label.

A change the hosted assistants need (Apple's IDs, the account protocol, the relay) isn't live for them until
that rollout, whatever the apps do.

### Setting it up (once)

A deploy token of `krewbot-assistants` alone, as the secret `FLY_ASSISTANTS_DEPLOY_TOKEN` of the `release` environment (needs admin
on the repository and on the hosted assistants' Fly org):

    fly tokens create deploy -a krewbot-assistants -n "GitHub: hosted assistant image" -x 8760h \
      | gh secret set FLY_ASSISTANTS_DEPLOY_TOKEN --env release -R krewbot-organization/localmuse

It can build and push that app's images and change its Machines, nothing else in the org; the cloud operator does
the rollouts. It expires in a year: make a new one the same way. The browser machines' image needs the same for their
app, as `FLY_BROWSERS_DEPLOY_TOKEN` (without it a release warns and builds no browser image):

    fly tokens create deploy -a krewbot-browsers -n "GitHub: browser machine image" -x 8760h \
      | gh secret set FLY_BROWSERS_DEPLOY_TOKEN --env release -R krewbot-organization/localmuse

A second pool in another Fly org gets the same images copied (not rebuilt) into its own apps, with one deploy token
for each (without them, a release skips the copy):

    fly tokens create deploy -a krewbot-assistants-p2 -n "GitHub: hosted assistant image" -x 8760h \
      | gh secret set FLY_ASSISTANTS_P2_DEPLOY_TOKEN --env release -R krewbot-organization/localmuse
    fly tokens create deploy -a krewbot-browsers-p2 -n "GitHub: browser machine image" -x 8760h \
      | gh secret set FLY_BROWSERS_P2_DEPLOY_TOKEN --env release -R krewbot-organization/localmuse

Roll out a release to each pool with its own registry's image.

## Updates in the app (Sparkle)

The Mac app checks for a new version once a day, with [Sparkle](https://sparkle-project.org) 2, and downloads it
by itself. Then, as a team chat app does, its window says so: a row at the bottom of the sidebar ("Update ready",
with the notes and **Restart**), and Settings → Advanced → About. Restart installs it and opens KrewBot again;
otherwise it goes in the next time KrewBot quits. The app stops its server first, without the "Quit KrewBot?"
question (`apps/Mac/Sources/Updates.swift`, `LocalMuseUI/AppUpdate.swift`). **KrewBot → Check for Updates…** (also
in the menu bar's menu and Settings) shows Sparkle's own window. About shows the app's version, the whole tag
(`0.1.0-dev.10 (build)`), next to the assistant's.

When the app starts and finds another copy's bundled server still answering on its port (left by a crash or a
force-quit), it stops it and starts its own, so an update never goes on talking to the old server.

- **The feed** is the channel's (above); `SUFeedURL` (from `KREWBOT_UPDATE_FEED` in `apps/project.yml`) is
  prod's, and the app swaps the folder for its channel. The URL is in every app people have: moving it means one
  update that points at the new place, while the old one still works.
- **The update key:** every update's DMG is signed with an Ed25519 key, and the app only installs one signed by
  it (`SUPublicEDKey`), and signed by the same Developer ID. Only an official DMG carries the key: `release.yml`
  builds with `updates: true`, and `mac-dmg.yml` sets `KREWBOT_UPDATE_KEY` from its `UPDATE_KEY`. Every other
  build (local, anyone's build of the open-source code) has it empty and never checks, so it's never offered the
  official KrewBot in place of itself. Losing the private key means a manual reinstall for everyone, so it is
  kept offline by the account holder as well as in the secret. (Made 2026-11-30; the earlier key was lost with
  the old repository's secret.)
- **The shown version** is the tag's (`0.2.0`), in the feed and in the app; Sparkle compares the build numbers
  (the build's UTC time).

## Secrets

All in the **`release` environment** (Settings → Environments; only `main` can use it), never repository-wide:
`MAC_DEVELOPER_ID_P12`, `MAC_DEVELOPER_ID_P12_PASSWORD`, `MAC_PROVISIONING_PROFILE`, `ASC_KEY_ID`, `ASC_ISSUER_ID`,
`ASC_KEY_P8` ([release-signing.md](release-signing.md)), `SPARKLE_ED_PRIVATE_KEY`, `R2_ACCOUNT_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (below) and `FLY_ASSISTANTS_DEPLOY_TOKEN` (above). Workflows pin every
action to a commit and keep the signing identity out of the logs.

### Setting it up (once)

1. **The update key.** From Sparkle's tools (`Sparkle-2.10.1.tar.xz` on its releases page): `bin/generate_keys --account krewbot`
   makes the key in your login Keychain and prints the public half. Put that in `UPDATE_KEY`
   (`.github/workflows/mac-dmg.yml`). `bin/generate_keys --account krewbot -x sparkle-key.txt` exports the private half: paste the file's
   contents into the `release` environment secret **`SPARKLE_ED_PRIVATE_KEY`**, then delete the file.
2. **The bucket.** In Cloudflare (the account with the relay): R2 → create the bucket **`krewbot-updates`**.
   Then R2 → Manage API tokens → a token with **Object Read & Write** on that bucket only. Secrets:
   **`R2_ACCOUNT_ID`** (the account id), **`R2_ACCESS_KEY_ID`** and **`R2_SECRET_ACCESS_KEY`** (the token's).
3. **The Worker.** `cd updates && npx wrangler@4 deploy` (it asks you to sign in to Cloudflare the first time).
   `https://krewbot-updates.threenineosevenllc.workers.dev/dev/appcast.xml` then answers 404 until the first release.

People who installed a build from before the updater have no way to hear of a new one: they need one DMG by
hand (email them `…workers.dev/beta/KrewBot.dmg` or `/prod/KrewBot.dmg`). From then on it comes in the app.
