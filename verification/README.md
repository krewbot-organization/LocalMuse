# Behavioral contracts

## Changing behavior

Start with the user's goal and the shortest sequence that breaks it. A useful rule
names the owner, the event and the visible result. For example, when a worker has
two open requests, deciding the second must leave the first answerable.

1. **Trace the current path.** Follow the request from the UI through the server and
   engine and back. Compare it with the [design](../docs/localmuse/design.md).
   Reproduce the smallest failure on the baseline. Record unconfirmed explanations
   separately. Identify the existing owner before introducing another one.
2. **Agree on the rule.** Use the [glossary](../GLOSSARY.md). Record the decision,
   rationale, important alternative and failure behavior in the relevant domain guide.
   Link the rule to its implementation and checks. Retire superseded instructions.
3. **Challenge the design.** For stateful changes, extend the smallest relevant model.
   Reverse competing events. Try duplicates, delays, cancellation, expiry and restart
   where relevant. Include a broken alternative that the check must reject. Document
   bounds, assumptions and which operations are atomic. Run the models before coding.
4. **Compare with the product.** Replay the distinguishing sequence against the real
   boundary. Use scripted Claude Code and OpenCode paths for shared behavior. Prefer
   one shared implementation. Run regression tests and inspect affected screens.
   If a trace disagrees, check the rule, the model and the implementation separately.
5. **Challenge the candidate independently.** Freeze a commit. Give a fresh reviewer
   or QA agent the source, user goals and isolated fixtures. Withhold the implementer's
   findings on the first pass. Their task is to break the behavior through normal use.
   Keep external services and real user data out. Reproduce each failure with a control,
   count distinct violated rules, fix separately and replay on the next candidate.
6. **Report the evidence.** In the PR identify the revision tested, which checks ran,
   known gaps and any changes since QA. Use synthetic examples. Leave private research,
   account details, local paths, screenshots with user data and raw traces out of public artifacts.

For documentation-only changes, check the references and examples. A new model is
useful when the change introduces a rule that existing checks cannot express.

### Worked example

A worker asks for A and B. The user approves B, then declines A. A single field for
the last answer loses B. Store the decisions by request and reverse their arrival
order. Repeat each answer and check that only its own request changes. Then stop
the worker before dispatch and check that its unused authorization retires.

The [shared page model](models/shared_page.py) exercises the lost-sibling case.
The [RPC replay](../server/test/e2e/approval-model.test.ts) checks ordering and duplicate
answers. [Worker tests](../server/test/e2e/worker-question.test.ts) separately cover stop
and late answers. None of those checks establishes that a card is visible on a device.

### First chat and recovery

[Discovery](models/discovery.py) explores a finite graph to closure from a fresh assistant.
It tracks model verification (including stale credentials), the shared welcome, first tap,
open inbox offer, mail readiness, work in a second chat and naming. Every reachable state
has a route to an answered task assuming a successful model check and reply. No route needs
to accept a suggestion. This is reachability, not a time bound or a guarantee of success
if a provider fails. The check rejects deliberate faults and prints shortest failing prefixes.

The model serializes server events. A restart is between events, preserving committed chat
history. It does not cover a crash inside a write, arbitrary networking, multiple simultaneous
mailboxes, legacy profiles, permissions, push delivery or the separate Mac model download.
The phone and Mac represent two owner clients of one server. In the model a question,
completed result and refusal are distinct inputs. The implementation uses conversation
history and language cues. The invitation requires a standalone acknowledgment in English or Italian or a thumbs-up or folded-hands emoji. Ambiguous replies skip it. No proof establishes semantic understanding or model compliance.

[Replay tests](../server/test/e2e/discovery-model.test.ts) drive a paired client and host
through [selected paths](discovery.json) on both scripted engines, checking observations
after each action. They actually restart the server on the same temporary data. Other
[discovery tests](../server/test/e2e/discovery.test.ts) cover in-flight credential changes,
Gmail and Outlook completion, morning checks and task interleavings. A green replay
establishes correspondence for those paths, not every implementation state.
When changing the model, run `python verification/models/discovery.py --write`, review the
trace diff, then run `cd server && bun test test/e2e/discovery{,-model}.test.ts`.

## Running the checks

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
CI cannot establish that a new product rule was modeled.

## What a green result means

- Z3 checks that each set of premises has a solution and that no solution violates its claim.
  cvc5 replays every exported negated claim in a fresh directory. Both use the same specification.
  Unknown results, missing exports and stale fixtures fail the run.
- For inductive claims, the initial state satisfies the invariant and each permitted transition
  preserves it. This covers arbitrary finite histories under the stated assumptions. Some checks are
  single-step implications, examples or negative controls. Check counts include these.
- Finite searches under [models/](models/) exhaust their own reachable graphs. Read each header for its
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
| Stopping a chat turn | [Grace timer and late events](models/turn_stop.py) | [Claude adapter](../server/src/runtime/claude/claude-engine.ts), [RPC replay](../server/test/e2e/claude-stop.test.ts) |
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
