# Behavioral contracts

From the repository root, use a Python 3.12 virtual environment.

```sh
python3 -m venv verification/.venv
. verification/.venv/bin/activate
python -m pip install --only-binary=:all: -r verification/requirements.txt
python verification/run.py
(cd server && bun test test/e2e/approval-model.test.ts)
```

The CI verification job runs the first layer before the server job. The server job includes the replay.
An independent functional QA pass on the frozen candidate remains a separate human or agent step.
See [the change process](../AGENTS.md). CI cannot establish that a new product rule was modeled.

## What a green result means

- Z3 checks that each set of premises has a solution and that no solution violates its claim.
  cvc5 replays every exported negated claim in a fresh directory. Both use the same specification.
  Unknown results, missing exports and stale fixtures fail the run.
- For inductive claims, the initial state satisfies the invariant and each permitted transition
  preserves it. This covers arbitrary finite histories under the stated assumptions. Some checks are
  single-step implications, examples or negative controls. Check counts include these.
- Six finite searches under models/ exhaust their own reachable graphs. Read each header for its
  bounds. Their state counts cannot be interpreted as coverage of the whole application.
- The [server replay](../server/test/e2e/approval-model.test.ts) checks both orderings of two sibling
  decisions, all accept/reject combinations and repeated decisions against real RPC responses on
  two scripted provider paths. It holds admission to isolate this boundary. It does not check
  dispatch, client rendering or real provider behavior. For intentional changes regenerate with
  `python verification/examples.py --write` and review the diff before committing.

## Map of the proposed rules

| Boundary | Executable rule | Implementation to compare |
| --- | --- | --- |
| Interactive worker, review, grant, handoff | spec.py, prove.py, witnesses.py | server/src/{chats,turns,approvals,permissions} |
| Scheduling and background jobs | [jobs_proof.py](jobs_proof.py) and [scope](jobs_scope.md) | server/src/{schedules,checkin,turns} |
| Reconnect and offline sends | [sync_proof.py](sync_proof.py) and [scope](sync_scope.md) | LocalMuseCore Session, server/src/{core,rpc} |
| Page ownership, manual return, retained claims | application.py pages | server/src/browser/{browsers,challenge}.ts |
| Replacement callbacks, account-specific resolution | application.py callbacks | server/src/{settings,connectors,browser} |
| Single writer during a move | application.py handoff | server/src/{move,migration} |
| Content, state and pin updates after replacement | application.py saved_items | server/src/spaces/spaces.ts |

The worker projection assumes serialized local transitions, stable logical action IDs and a monotone
clock. It uses a 30-minute input wait, six-hour lifetime and ten-minute grant. Time passing prevents
late use. Eventual cleanup requires a running scheduler. A handoff can leave an unknown outcome.
A provider would need its own deduplication to guarantee a single remote effect across retries.

The additional contracts assume fresh generations before asynchronous work, verified account identity,
per-page tickets distinct from page identity, and persistent item revisions even after deletion.
Migration assumes authoritative knowledge of whether activation is still possible. Losing a reply
alone cannot authorize switching back. These projections omit physical storage, network delivery,
browser pixels, provider reasoning and platform APIs. There is no proof of composition or equivalence
to TypeScript or Swift. Treat model-only findings as hypotheses until reproduced in the product.

## Editing and replacement

[edits.py](edits.py) models a single object with fresh versions, one conditional publish
point and an immutable upload. The integer revision is a proof device. The implementation
only needs equality and freshness. A successful write invalidates outstanding saves and
Undo requests against its previous revision. A direct, unconditional memory edit wins over
Undo in both serial orders. Equal upload lengths alone cannot establish equal bytes.

| Assumption | Implementation check |
| --- | --- |
| A conditional publish checks the version at the write | system-files.test.ts races two saves, then tests a replacement with an unchanged timestamp. Swift IntegrationTests sends a stale revision with a current timestamp. |
| Undo targets the observed change | memory-mcp.test.ts exercises both orderings and a superseding agent edit. skills.test.ts edits a nested file and reinstalls identical contents. |
| A reused copy has the requested bytes | agent-planted-files.test.ts checks collision, original preservation and repeat copy. |

Files use one server event loop and memory uses the wiki queue. The comparison cannot exclude an
uncoordinated process writing between filesystem calls. A skill revision includes the metadata of
the entire tree and assumes the filesystem distinguishes a changed or recreated entry. Old skill
cards without evidence cannot remove an installation. Older clients without revision fields retain
timestamp or latest-edit semantics. Direct memory edits are still unconditional. Copy checks apply
when the path is returned, with no promise that a later workspace edit leaves those bytes unchanged.

Settings now returns the revision of the memory page being edited. New clients send it back.
A save with stale evidence fails while preserving the draft. The unconditional edit model
applies only to callers that omit the optional field. Each Settings edit and Undo commits its
own page. A different working-tree edit can still be attributed to a subsequent global commit.

The additional card checks require both a matching owner and the revision observed when the
tool succeeded. The server observes direct writes and installs in the originating turn.
The made-card unit test interleaves a writer, an unsuccessful write and an unrelated reply.
Files made by a shell command remain inferred from changes during that command. Overlapping
scripts do not provide evidence of unique authorship. Script-only skill creation without a
confirmed write or install does not receive destructive Undo.
