## Client synchronization and outbox

Reference design checked against source at `c9e88b1`. The two independent state machines permit arbitrary finite interleavings. A step of either leaves the other unchanged. Event order, duplicate counts and integer positions are unbounded. Both machines have initial and preservation obligations. Ground paths exercise successful transitions and show violations under seven altered policies. The proof covers these abstract rules only. No Swift or TypeScript refinement proof is supplied.

### Cursor

Current flow in `apps/LocalMuseCore/Sources/LocalMuseCore/Session.swift` lines 1097–1133, 1220–1276, 1553–1563 and 1690–1710

`connect → publish baseline sequence → await loads → process live events → catch up on detected gap`

A required load can throw after publishing 3. Reconnecting from 3 with no new events can then skip the missing baseline. The live gap guard also allows 2 after 0 even if 1 was lost. The catch-up task lacks a post-await connection check. A reply from a different epoch may still reach replay. These are source-level concerns illustrated by model traces, without a runtime reproduction.

Proposed flow

`connect → stage full baseline → atomically publish on success → accept only next live position or certified replay`

For each arbitrary positive position k, the ghost bit records whether a snapshot, individual live event or complete replay interval has accounted for k. Induction proves it equals k ≤ cursor. A failed baseline changes nothing. A zero baseline is distinct from an absent one. Reconnect preserves the prefix and rotates the epoch. Forced resync clears the prefix and rotates the epoch. Stale epochs cannot mutate state. Replay from b to n may extend the prefix only when 0 ≤ b ≤ cursor < n. The cursor never decreases within an epoch.

Assumptions include a stable server log across ordinary reconnects, mandatory reset on replacement, unique epochs, one authoritative baseline per epoch, atomic installation, and complete ordered replay with harmless overlap. A collapsed event must be subsumed by a retained result, consistent with the intent of `server/src/core/events.ts` (`collapseMessage`, `since`). Coverage tracks positions, without proving payload equivalence, snapshot consistency, cache correctness, eventual gap repair or arbitrary RPC freshness.

### Outbox

`enqueue → dispatch → server lookup or insert → response, live event or reload → reconcile by key`

See `Outbox.swift` lines 94–125, 145–167, 191–202 and 224–230 in the same Swift directory, `Session.swift` lines 1575–1577, 1722–1732 and 1879–1893, and `server/src/rpc/handlers.ts` lines 147–160 with `server/src/chats/chat-store.ts` lines 351–383.

For one arbitrary fresh (chatId, clientMsgId), a dispatched request can arrive repeatedly, even after loss or discard. Timeout preserves an outstanding call. Retry advances the timer generation. Only a matching observation of a committed message (ack argument 1) replaces the pending item with a canonical row. Induction proves at most one server insert and at most one visible row including the pending item. Old timers and unrelated acknowledgements have no effect. Discard cannot cancel a server write.

This assumes immutable unique keys across retries, serialized server lookup and insertion, retention of the deduplication record, truthful observations, and atomic reconciliation in a loaded chat. The model omits legacy text matching, eviction, deletion of server history, crash recovery, RPC rejection, queue ordering, cross-key interactions and downstream model execution. It does not establish eventual delivery or exactly-once external effects.
