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
