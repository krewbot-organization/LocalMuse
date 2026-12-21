# Testing oMLX in Run on this Mac

KrewBot runs oMLX through its server, OpenCode, model proxy, local queue and device RPCs. The Mac app and iPhone use the existing provider and model picker. The signed channel catalog and the runtime available to the server determine which models appear. When needed, the Mac downloads oMLX 0.8.5 from the update server. macOS 15.x uses the Sequoia build of MLX 0.32.5. macOS 26.2 and later use the newer build of the same version.

Advanced and Recommended use the macOS version of the Mac running inference, including when a phone opens Settings. Both require Apple Silicon and a compatible runtime. On macOS 14, macOS 26.0–26.1 or an unknown OS version, Advanced omits oMLX and rejects a direct selection. Recommended skips those entries and tries the next compatible pick, then the catalog tiers. Include a llama.cpp fallback for older Macs.

## Catalog and installation

A model with `engine` set to `omlx` supplies one or more plain, uncompressed tar archives. Pack the contents of the model directory at the root of each archive. Give each part a unique name, size and SHA-256. KrewBot checks every part before extracting it. The unpacked directory must contain regular files and directories only. A single directory named `weights` is exposed to discovery for the selected entry. The app verifies the engine recognizes just this one ID and loads it with a private key before serving chat.

* Set `slots` to the number of simultaneous calls qualified for this entry. KrewBot accounts for the configured window per slot. Set `minMemoryGB`, `gpuBytes` and `bytesPerToken` from measurements for this configuration. Set `maxContext` to 32768, 49152, 65536 (default) or 131072. The memory check can still reject a smaller window.
* A 48K window gives each slot 49,152 tokens. Use it in a test catalog on a 32 GB Mac to exercise two slots with more room before compaction than 32K. Test both Recommended and Advanced, then restart and verify the runtime window. KrewBot 1.7.0 and 1.7.1 retain the existing entries and omit unsupported oMLX entries. The publishing check requires a parser that understands both oMLX and 49152.
* Set `trustRemoteCode` only after reviewing all executable files. It defaults to false. Only the currently verified channel manifest can authorize execution. A retained catalog record alone cannot enable oMLX. A published list change can withdraw authorization even while a model is running.
* To reuse an installation, sign `treeSha256` with the entry. This is SHA-256 over JSON.stringify of the sorted [relative path, lowercase SHA-256] pairs, excluding the root .krewbot-sha256 marker. Use treeDigest in server/src/runtime/local/lamq.ts. Without this field KrewBot extracts a fresh copy from verified archives on every load.
* For the Qwen4 build evaluated here, `pleOffload` keeps PLE tables on disk and `settings.mtp` enables the model's MTP head. Both default to false. Do not extrapolate these settings to other builds.
* A build pin selects a specific runtime archive for macOS 15 or macOS 26.2 and later. See [the release procedure](../releasing.md#omlx). Archive layout is a single root containing bin/python3, bin/omlx and all libraries. The application verifies the archive digest before extraction. To enable reuse, also pin the runtime's `treeSha256` in the server build. Compute it from a clean extraction of the final signed distributable before first launch. From server/ run `bun -e 'import {runtimeDigest} from "./src/runtime/local/verify.ts";console.log(await runtimeDigest(process.argv[1]))' "$runtime"` with runtime pointing at the extracted root. Without that pin KrewBot extracts a fresh runtime on every load. Keep release pins empty until each distributable has passed packaging, signing, notarization and on-device qualification.
* The engine runs as a single sandboxed child. Its private cache budget is the smaller of 10 GiB and 5% of the disk. Deleting a chat clears the entire shared oMLX cache after in-flight requests drain. Keep Loaded starts a fresh engine after that cleanup when power permits.

## Preparation and recovery

Keep Loaded defaults to on. With an installed, authorized oMLX selection that fits the Mac, KrewBot begins loading in the background when the server opens, when Keep Loaded is enabled and after deleting a chat. This uses the same power check as background reads. A chat arriving during preparation joins that load. Turning Keep Loaded off preserves on-demand loading and the ten-minute idle timeout. Selecting a model explicitly still prepares it immediately.

For a model with a signed tree digest, both Recommended and Advanced process uncompressed tar archives largest first. Give every archive disjoint paths. Package large weight shards individually. A single monolithic archive still needs space for a second copy while extracting. The installer budgets the maximum of the bytes already unpacked plus twice the current archive, with credit for completed stages and local downloads. It also allows for the runtime download, a 10 GiB cache and 2 GiB of disk headroom on a fresh install.

Each archive passes its signed SHA-256 check before extraction. KrewBot moves plain files into a private staging folder, checkpoints the completed archive, then removes that archive. After an interruption it resumes the current download by HTTP range or replays the last uncommitted archive. The checkpoint is only a progress hint. Only a full match against the signed tree permits the final directory rename. This avoids keeping an entire archive set as a local backup. A verified older installation can also release its leftover model archives. The separate runtime archive remains available for runtime repair.

See [the installer](../../server/src/runtime/local/omlx-install.ts), [the interruption model](../../verification/models/omlx_install.py) and [the transfer checks](../../server/test/unit/omlx-install.test.ts).

KrewBot checks each downloaded archive before installing it. When the model has a signed tree digest, installation checks the extracted files against it and saves the hashes and file identities of the .safetensors shards in .krewbot-sha256. Older installations without a usable receipt get one full check on their next load.

On subsequent loads KrewBot checks each shard's device, inode, size, modification time and change time. It hashes all other model files again and checks the combined file list and hashes against the signed digest. Unchanged weights need no verification reads. This can miss silent corruption that preserves metadata or deliberate changes to both weights and receipt. A changed identity or digest mismatch prevents loading. Complete local archives can repair the installation offline. Otherwise a fresh download is necessary. Unexpected links or special files fail closed. Models without a signed tree digest still require archive verification and extraction on every load.

In parallel KrewBot hashes the installed runtime, including paths, executable bits and internal link targets. A mismatch triggers replacement from the checked runtime archive. The replacement must match the pinned tree before execution. Authorization, withdrawal and memory checks still apply.

New chats use stable context by default, on every provider. Explicit `model.stableContext: false` keeps the previous layout, as do conversations that already have a session without a snapshot. With Keep Loaded and enough power, an idle engine reads the shared instructions, tools and current memory. When the engine reports at least 512 uncached tokens, a second one-token request with a different ending lets it cache the common prefix between block boundaries. The same approach applies after a summary when at least 576 tokens are uncached, allowing space for the checkpoint footer. Both reads yield to foreground work. Neither creates a visible chat message.

On a 32 GB Mac the Qwen4 35B oQ2.5e MTP profile selects the runtime’s safe memory guard. It leaves more memory for other apps and starts throttling earlier. The model still uses its catalogue context and slot count. This setting applies on each engine launch.

Local compaction with stable context asks for exact user-designated facts and a concise description of repetitive input. The instruction goes at the end of the summary request to preserve the shared prefix. A generated summary can still omit information.

### Large messages

A paste can fill a partly used window before the chat reaches its usual compaction point. For user turns of at least 8 KiB, the local gate checks the incoming text against the last reported context and reserves 1,024 tokens for framing and the reply. The fully assembled request still goes through the exact token check. Short turns avoid the extra tokenizer call.

When the history needs summarizing, the turn runner holds the chat and compacts through the last message the engine had seen before the paste. It starts a new session from the saved checkpoint to avoid retaining a bulky recent exchange twice. The runner checks the new summary and incoming text together before submitting the message once. If a final assembled prompt still exceeds the window before any output, the chat can resume from its checkpoint. The transcript keeps unsent messages and excludes them from later session seeds. Pending workers keep their session. If the message alone is too large, the user is asked to split it. A stopped summary cannot replace the checkpoint. See `LocalGate.promptFit`, `TurnRunner.compactNow`, `verification/models/local_context.py` and the large paste scenarios in `server/test/e2e/omlx-recovery.test.ts`.

Start Fresh clears the prior snapshot, so the first turn reads current memory and connected apps. Settings-triggered compaction holds the chat until it finishes. Its tool definitions match the stable chat’s. Idle compaction checks long OpenCode chats after 30 minutes. It skips busy or unloaded engines, avoids summarizing the same checkpoint twice and lets a new message interrupt the summary. The checkpoint covers only the submitted messages. KrewBot refreshes that chat’s memory and reads the instructions, tools, memory and checkpoint ahead when possible. For a stable chat whose request has aged out, the shared start supplies instructions and tools. Each chat supplies its own memory. oMLX manages shared SSD pages and may evict them. A partial hit or missing usage report leaves cache residency unknown. The next turn can always rebuild from history.

The chat reports `modelWait` during queueing, prompt reads and recovery. Devices reload visible transcripts on reconnect and send `chats.markRead` with the last displayed message ID in `through`. The server accepts older requests without this field and ignores stale boundaries.

The signed model entry supplies the exact slot count for Recommended and Advanced. A single model archive can have a base `slots` value and optional `slotsByMemory` overrides. For example, `"slots": 1, "slotsByMemory": [{"minMemoryGB": 96, "slots": 2}]` selects two on Macs with at least 96 GB. The largest matching minimum wins. An optional `slotsByContext` entry for the selected window takes precedence over that count. For example, `[{"context":49152,"slots":2},{"context":65536,"slots":1}]` offers a second slot at 48K while keeping a 64K request on one slot. Other windows use the memory tier or base count. Older apps ignore the window overrides. The fit check budgets the entire context for every selected slot. If that configuration exceeds the GPU budget, Recommended tries its next compatible pick and Advanced disables the oversized context. Older builds ignore the optional field, so keep the base value safe and set `minApp` appropriately.

Prefer two slots where the tested model, memory and context support them. The gate reserves one for a person when scheduling background generation. Two visible conversations can still use both. The slots share a process and the same restart limit. If a restart is refused, both waiting calls receive the failure. An unexpected idle exit can trigger one automatic reload in ten minutes under the same preload conditions. Intentional stops never trigger crash recovery. KrewBot gives people priority over background prefill. A request can retry once after a transport failure during prompt processing, including after HTTP headers. A partial event, generated content, reasoning or tool output blocks that replay. If an answer breaks off, KrewBot preserves the partial reply, marks it incomplete and stops OpenCode from replaying it. A disconnect after the finish frame can lose usage statistics but cannot replay the answer. The next user turn can proceed normally.

On Macs with 32–47 GB of memory and two oMLX slots, KrewBot checks macOS memory pressure before starting an overlapping request. A warning, critical level or unavailable reading limits new work to one active request. Both existing streams can finish. With one still running, a queued foreground request can use the second slot again after a normal reading at least ten seconds after the last observed warning or failed reading. While blocked by pressure the queue retries once a second. Stop still removes a waiting turn. A single request can always proceed subject to the engine guards. The model stays loaded with its original slot count and context, so this avoids a reload and preserves sessions. It does not reclaim existing allocations or guarantee a prefill fits.

On a 32 GB Mac, two long prompts can exhaust Metal headroom before macOS posts a warning. A request with at least 32 KiB of serialized history runs alone, including during compaction and read-ahead. This conservative scheduling threshold counts UTF-8 message bytes except system and developer instructions. It leaves out tool definitions. Token fit, model selection and context limits remain independent. Two short foreground requests can overlap again as soon as the long one finishes and pressure allows it.

See `pressure.ts`, `LocalGate.freeSlot`, `verification/models/omlx_pressure.py`, `local-gate-give-way.test.ts` and `omlx-recovery.test.ts`.

Stop removes a queued request before the model can read it. Cancelling during startup releases the caller while the shared load continues. A chat being deleted rejects new sends while other streams drain. Removing the chat also removes its memory snapshot and its workers’ snapshots. Invalid delete requests leave the engine and shared cache alone. A two-read warm-up only succeeds if both reads return valid model responses.

## Metal shader cache

For a fresh, trusted standalone development runtime, run these commands from the repository root on Apple Silicon. Supply the directory containing bin/omlx. The script adds a background app bundle and refuses to overwrite an existing one. The local signature below is for development only.

```sh
runtime=/absolute/path/to/runtime
apps/scripts/bundle-omlx-engine.sh "$runtime"
codesign --force --sign - "$runtime/KrewBotEngine.app"
codesign --verify --strict "$runtime/KrewBotEngine.app"
```

For distribution, create the bundle before signing the runtime. Sign the native dependencies and the final bundle with the same Developer ID team and hardened runtime. Keep library validation enabled. Verify the signed archive after extraction, notarize it and run the live checks on each supported macOS family before pinning. An ad hoc signature cannot establish the team identity required for this check.

The app launches the bundle executable directly with isolated Python. Its bundle ID scopes Metal's cache to `com.krewbot.omlx.engine` under the current user's Darwin cache directory. The server validates ownership, directory type and permissions before granting the engine only the `com.apple.metal` and `com.apple.metalfe` subtrees there. The compiler service can receive a sandbox extension only for the latter directory. No shared shader cache or general temporary directory is opened. With no bundle or an unsuitable directory the original sandbox remains in effect.

These are writable compiler caches, separate from the prompt cache and its size limit. Only reviewed runtime and model code may run here. The sandbox restricts paths, not the contents a program can write there. macOS may evict compiled shaders at any time. Cache reuse is an optimization and needs verification after OS upgrades.

## Run the application checks

Use an isolated Apple Silicon Mac with no competing performance work. From server/, run `bun install --frozen-lockfile`. The ordinary recovery test is `bun test test/e2e/omlx-recovery.test.ts`. It injects a refusal from a scripted external service while keeping the real KrewBot server and OpenCode in the loop.

For the live test, make a private fixture folder containing a copy of the reviewed Qwen4 oQ4e model at weights/, its uncompressed engine-model.tar, and a self-contained oMLX 0.8.5 runtime at runtime/. The test pins the reviewed model tree. Set KREWBOT_TEST_ARCHIVE_SHA to the independently verified digest if archive metadata differs. The test uses APFS clones and temporary settings. For the download path, add runtime.tar.gz with one top-level directory and provide its trusted SHA-256 as KREWBOT_TEST_RUNTIME_SHA. Set KREWBOT_TEST_RUNTIME_TREE alongside KREWBOT_TEST_RUNTIME_SHA to exercise runtime reuse and repair. The development archive is served on loopback. Keep the tests serial.

```sh
export KREWBOT_OMLX_FIXTURE=/absolute/path/to/fixture
for window in 65536 131072; do
  for slots in 1 2; do
    KREWBOT_TEST_CONTEXT=$window KREWBOT_TEST_SLOTS=$slots bun test test/e2e/omlx-app.test.ts || exit 1
  done
done
for slots in 1 2; do
  KREWBOT_TEST_PAIRS=1 KREWBOT_TEST_SLOTS=$slots bun test test/e2e/omlx-app.test.ts || exit 1
  KREWBOT_TEST_BACKGROUND=1 KREWBOT_TEST_SLOTS=$slots bun test test/e2e/omlx-app.test.ts || exit 1
done
```

The paired test warms two chats and sends three pairs of sustained requests. It reports combined completion tokens divided by elapsed time from sending both requests until both replies finish. Overlap measures the intersection of the streams from first to last delta, including reasoning. Compare queue stages and time to first visible text separately. Overlap at the app boundary cannot establish how the runtime groups individual GPU operations.

To isolate engine warm-up, run `KREWBOT_TEST_TIMING=1 bun test test/e2e/omlx-app.test.ts` with the same fixture in a fresh app home. Four new chats each make a short request followed by a list request. Three hidden turns then vary the start of the system prompt. Check the returned cached token counts before interpreting the latter as fresh prompts. The stream records gaps of 100 ms or more between content, reasoning or tool deltas. A delta can carry several tokens. The final delay is the difference between `doneMs` and `last`.

Two additional modes of the same live app test cover the lifecycle. Keep the fixture and archive variables above. Add `KREWBOT_TEST_BACKGROUND=1` to the preload run to test Stable Context too.

```sh
KREWBOT_TEST_PRELOAD=1 KREWBOT_TEST_SLOTS=2 bun test test/e2e/omlx-app.test.ts
KREWBOT_TEST_RESUME=1 KREWBOT_TEST_SLOTS=2 KREWBOT_TEST_CONTEXT=65536 bun test test/e2e/omlx-app.test.ts
KREWBOT_TEST_FAILURE=1 KREWBOT_TEST_SLOTS=2 bun test test/e2e/omlx-app.test.ts
```

The resume mode measures a fresh chat, a long history across slot switches and a server restart, then evicts the recent request metadata by visiting nine other chats. It changes memory, advances only the idle checker clock, and verifies a single real summary, updated memory in the read-ahead request and reuse beyond the shared instructions on the next turn.

The preload mode restarts the server in a temporary home and waits for automatic readiness before sending a message. It also checks preparation after chat deletion and sends a message immediately on another restart. With the runtime tree pin it adds an unexpected Python file to the disposable installation and checks that KrewBot replaces the runtime without replacing the weights. The failure mode stops the disposable engine during two concurrent prompt reads. Both chats must finish and accept a follow-up. Run only on an isolated test machine.

For bundled runtimes the timing series also uses the launched profile to verify that both private Metal directories work and writes to their parent and shared counterparts fail. Repeat with a fresh app home to measure reuse across process restarts.

The foreground series records time to a nonempty text delta at the device and through completion, pair contention, manual tool use, context pressure, prefix reuse and deletion. The background series also enables stable context, exercises a sustained answer, runs hidden turns during foreground messages and terminates the disposable engine to verify recovery. The client observes RPC events on loopback. Physical display, network transit and answer quality require separate evidence.

## Optional DeepSeek V4.1 Flash 1214

The signed oQ2e MTP tree has a dedicated launch profile for 96 GB and 128 GB Apple silicon Macs. It uses one slot, up to 65,536 tokens, a 76 GB process memory guard and SSD offloading for Engram and expert weights. Each layer retains 80 of its 384 experts in memory. Prompt caching and speculative background reads are disabled for this profile. Other model trees keep their existing cache settings.

Select it under Advanced. For a first installation, allow 350 GB of free storage and a 313 GB download. For long chats, start at 32K and allow extra time to read the prompt at 64K. The 96 GB Studio was used for live qualification. The 128 GB tier has the same conservative settings and was checked for selection in software.
