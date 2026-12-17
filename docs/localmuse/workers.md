# Interactive workers

A user can delegate a task, continue chatting and answer a question later. A model turn
can finish in the meantime. If the turn owned the question, the answer could arrive
with nowhere to go. The [worker](../../GLOSSARY.md) owns the task across attempts.
The original conversation gives the asker a place to answer.

## Lifetime and ownership

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Running: slot available
    Running --> Waiting: attempt ends with an open request
    Waiting --> Queued: answer makes work runnable
    Running --> Finished: work complete
    Queued --> Retired: stop, restart or expiry
    Running --> Retired: stop, restart or expiry
    Waiting --> Retired: stop, restart or expiry
```

This diagram follows one task. Several requests may coexist. A worker can continue
independent work while a request is open. If a live tool is waiting for the answer,
it receives it directly. Otherwise the worker can release its engine slot and resume
with its history through the queue. A snapshot identifies a current request by kind,
ID and deadline. The transcript retains the individual decisions.

| Event | Rule and reason |
| --- | --- |
| A correction arrives after admission | Route it to the running session. Native children receive corrections through their parent engine. Starting a second worker would duplicate the task. |
| Two decisions arrive in reverse order | Match each to its request. Resolving one leaves its sibling intact. The parent presents the decision and cannot spend the worker's grant. |
| Tools change or an old attempt finishes | Check ownership before applying a result. A previous attempt cannot complete the current one. |
| A worker waits for input | Limit the wait to 30 minutes. An earlier request expiry or the worker lifetime can shorten it. Unrelated chat activity leaves the question alone. |
| Six hours pass since creation | Retire the worker. Queue time counts so retries cannot keep abandoned work alive indefinitely. |
| The user stops the worker or the host restarts | Retire outstanding requests and unused grants, keep the transcript and release worker pages. Replaying a brief in the parent could repeat an action whose outcome is unknown. |

Scheduled occurrences and ordinary message recovery have separate rules. See
[scheduling](../../verification/jobs_scope.md) and [reconnects](../../verification/sync_scope.md).

## When the chat stops responding

A worker can finish and release its slot while the chat is still answering its report.
If the user or silence watchdog stops that reply, Claude Code has five seconds to
finish the interruption. A timely result leaves the process available. Otherwise the
adapter closes the query and settles the turn locally, even if the stream never ends.
Waiting for the stream after abort could block the whole chat. A late timer belongs
only to its original turn. A late stream event cannot finish the replacement.

If the old process ends while a new prompt is waiting behind a background reply,
the adapter knows it never sent that prompt. The runner can submit it once with a
fresh connection. Silence alone cannot establish that a prompt was unsent.
Claude Code releases a cancelled reservation before starting its process.
OpenCode checks for cancellation after session setup and before sending the
prompt. A session interrupt sent during setup cannot stop a later submission.

This rule releases the chat queue. It cannot confirm whether an external action completed.

## Example to check

Open A and B on one worker. Approve B, decline A, repeat the decision on B, then stop
the worker before it uses B. Only B was authorized, once. After stop neither action
can start. Reverse the answers and check again. If B had already been handed off,
the outcome might still need to be checked before retrying.

[Approval policy](permissions.md#approval-lifecycle) defines when permission expires.
[Browser handback](browser.md) determines who controls the page. These are separate decisions.

## Evidence

- [Stop orderings](../../verification/models/turn_stop.py) and the [stalled stream replay](../../server/test/e2e/claude-stop.test.ts) cover cancellation and queued work.
- [Worker transitions](../../verification/models/worker.py) explore admission, clocks and late attempts.
- [Shared pages](../../verification/models/shared_page.py) cover competing decisions and page ownership.
- [RPC replay](../../server/test/e2e/approval-model.test.ts) checks sibling decisions before dispatch.
- [Worker scenarios](../../server/test/e2e/worker-question.test.ts) exercise questions, resume and stop.
  See [verification limits](../../verification/README.md#what-a-green-result-means) for the assumptions.

### Returning a result to the conversation

When a delegated or queued worker owes a report to an open conversation,
save the hidden report for the worker's original asker and end the worker in
one transaction. Publish completion after commit. Otherwise an observer can
see no work while the conversation still owes an answer. The most recent
speaker can be someone else. A failed write rolls back both changes and a
late duplicate cannot add another report. Scheduled runs keep their own
acceptance step so a replaced schedule can discard an obsolete result.

See ChatStore.finishWithReport and TurnRunner.runWaiting in the server,
the worker-report, worker-handoff and queued-worker-correction tests, and
[the bounded lifetime model](../../verification/models/work_lifetime.py).
The model describes the intended request lifetime. It does not verify
phone registration or notification delivery.

### Live Activity recovery

An iPhone asks session.ongoingWork for a conversation with work belonging to
the paired account. The assistant is implicit in the session. A successful
empty result means idle. Disconnects and failed reads cannot settle work.
A device may register its ActivityKit address for that assistant. The
server rechecks the same view before ending it. The sending phone's
messages.activity lookup remains available to older clients.

The runner checks the original asker on workers, queued and running turns,
pending returns and scheduled reports. The scheduler covers the interval
from starting a run until accepting or discarding its result. A future
schedule or an open page alone does not count. See ongoing-work and
phone-activity in server/test/e2e. A new activity needs a foreground
opportunity. A registered activity can end through push while disconnected.

### Local inference during a worker handoff

When a foreground chat interrupts a background prompt, the worker yields its generation slot. During a llama.cpp cache save or restore, the worker keeps the slot until preparation settles. Releasing it earlier can send two saves to the same slot and block every waiting chat. The person goes first once the slot is available. If the worker was cancelled it leaves the queue. Otherwise it can resume after the foreground work.

See `LocalGate.handle` in `server/src/runtime/local/gate.ts`, the snapshot test in `server/test/unit/local-gate-give-way.test.ts` and `verification/models/local_slot.py`.
