## Schedules and asynchronous work

Source snapshot `c9e88b1`. All paths below are under `server/src`. This is a hand-written abstraction, with one arbitrary fresh schedule ID and one independent background service instance. Each transition preserves the invariant from every state satisfying it. Ground examples require all guards and outcomes without premises. The two deliberately broken transitions have concrete violations checked by the same method.

~~~
create → due tick or manual → queued owner → started owner → accept or error → clear
                               ↓ pause       ↓ pause
                             cancel          retain owner
edit instructions or timing / delete → invalidate owner → late callback ignored
restart with debt → fresh owner twice at most → clear debt on next restart
~~~

- `schedules/schedules.ts:193–249,281–293,303–345`. A successful create has a future time. A reminder never acquires an owner; when it fires it is also posted in its chat, in the same synchronous section that advances it. A due tick advances the schedule, marks a task owed and coalesces with any existing owner. Manual runs can start while paused. An instructions or timing edit resets first-run status and cancels ownership, including an executing owner. Pause alone cancels queued work and preserves started work.
- `schedules/schedules.ts:355–405` and `turns/turn-runner.ts:1450–1477`. The unbounded sequence number represents fresh object identity. Only the current started owner can advance the accepted-result history. Replaced callbacks preserve the entire modeled state, including the replacement’s debt. Checking only the ID lets an old response clear a replacement after two edits. First-run status governs the quiet-result decision in the source. The proof stops at acceptance and does not guarantee delivery, revoke an already accepted batch, or undo worker effects.
- `schedules/schedules.ts:147–183,333–340,385–403`. The retry field equals an independent count of resumptions during one continuous owed period. A due tick during an active run preserves the count. Resetting it on every tick admits a third recovery. Completion including error normally clears debt and removes an exhausted unpaused one-time task. A started task paused before a crash may resume while paused. A result accepted after stop can still leave debt for restart. Both are positive traces of the model. There is no exactly-once execution guarantee.
- `ideas/ideas-pass.ts:86–120`, `feed/news-pass.ts:76–113`, `checkin/check-in.ts:163–195`. A running flag matches the number of outstanding calls, bounded by one per instance. For News or Ideas within one fixed local day, writing the marker before awaiting work permits at most one admission even after failure. The regular check-in tick leaves an interrupted slot unmarked on return. Its separate missed-morning path and memory passes are outside this model.

Assume single-process serialized synchronous sections, successful database writes, no reentrant callbacks, and fresh IDs. Restart drops volatile ownership and processes debt before another tick. A crash inside a synchronous section is excluded. No new timer tick begins after stop. The model abstracts validation, eligibility, hosted delays and calendar computation, with a Boolean for whether another time exists. Title changes, reminder metadata, rejected commands and waiting can stutter. A combined task edit and pause can be represented by successive steps. Callback order is relaxed beyond the per-chat queue in `core/serial.ts`. Uniqueness concerns authority to accept a result, not live processes. No cross-chat ordering, remote effects, fairness, timing accuracy, runtime conformance or engine-specific behavior is proved.

## 2026-12-15 delivery boundary

The scheduled run and its report have separate lifetimes. On acceptance the run clears its debt in
the same SQLite transaction that records a non-quiet report. The batching timer can disappear.
The next start recreates it from pending recipients. Transfer creates one hidden chat message and
consumes the batch atomically. See models/reports.py for the single-report model and broken controls.
The model stops there. It does not prove receipt by a device, crash recovery during the agent's reply,
or exactly-once external side effects. The existing active-owner overlap rule remains in effect.
