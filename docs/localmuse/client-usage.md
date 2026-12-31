# Client usage and privacy

Only the Mac and iPhone apps collect these metrics. The purpose is to understand repeat use and
reliability without collecting conversations or identifying accounts. A fresh random key identifies
each client to the usage service. Daily history is **pseudonymous**. The same key links multiple days,
and an unusual hardware combination could make a client recognizable. A person using two devices
counts twice. A client switching between eligible assistants contributes to one set of totals.

## Device controls

During assistant setup, the AI selection screen has separate checkboxes for conversation sharing
(off by default) and device usage (on by default). Pairing with an already configured assistant can
skip this screen. There is no chat banner. Settings → Privacy & Security → Share app
usage on this device defaults on. This choice applies across assistants on this device, independently
of conversation sharing, bug reports and every other device. Turning it off cancels uploads, removes
the local queue and forgets the random key. Re-enabling creates a new key. A request already delivered
may be stored. Existing daily rows expire after 90 UTC days. Database recovery can retain older copies
for up to 30 additional days. Population totals can outlive individual rows.

Eligibility comes from local relay credentials, including local connections, or relay registration
status for the Mac running its own assistant. No user messages, names, email, account, relay, server,
device, chat or message identifiers go into the JSON. No feature events, individual action times, model
names, token counts, screen dimensions or disk sizes are reported. Networking necessarily exposes the
source address to the provider. The service uses it transiently for rate limiting and excludes it from usage reports.

## Private upload authorization

For each report the app creates a fresh nonce and hashes it with the random usage key and the
exact report bytes. The paired assistant receives only this digest through `relay.usagePass`.
It proves registration to obtain a five-minute pass. The app sends its report directly to the
usage service. The assistant never receives the usage key, hardware profile or totals through this
protocol. The pass contains no assistant or account ID. The issuer sees the assistant identity
and request time. Matching traffic timing across services could still link requests, so complete
anonymity cannot be guaranteed. A pass establishes eligibility only. Counts are self-reported.

## Measurement

- The first eligible foreground interval in a process counts as a launch. Each subsequent activation
  counts as a return, including quick switches. Changing assistants in place never adds a return.
  Background starts and time without an eligible selection are excluded.
- Foreground time follows scene activity. Active time pauses after five idle minutes. The app observes
  interaction timing only. Sheet interactions and long suspension gaps can be missed. Time is split
  at UTC midnight. Thirty-second checkpoints limit lost time on abrupt termination.
- User turns count at acknowledgement, including outbox delivery and an idea started with "Let's do it". The same message ID is deduplicated
  in memory per day. Sessions with a turn count once per foreground interval. Only the latest pending acknowledgement
  per chat can match a terminal update, using the preceding user message on the same connection.
  Pending matches expire after 30 minutes or on deselection. Unmatched outcomes stay unknown. The protocol lacks a guaranteed reply-to
  link. Concurrent devices, queued turns, reconnects and app restarts can affect these estimates.
  Outcomes count on the day observed and can differ from sends. Automated work has no separate metric,
  except the next one.
- Where the assistant can send messages on its own, two numbers: how many it sent, and how many the person
  answered or opened. The app asks the assistant for them at most every ten minutes while it's in front, only
  for messages since this device began sharing. The assistant hands each one out once, so two devices don't
  count it twice, and gives a guest's device none. They count on the day the app hears of them. Without any,
  the report doesn't have these fields. Never what a message was about, or which one it was.
- Chat creation, opening and acknowledged sends contribute to the distinct chat count. Only salted
  digests used for local deduplication are saved with the daily counters. Chat and message digests stay on the device.
- OS major, model identifier, CPU family when available, RAM, processor count and compiled architecture
  accompany daily snapshots. Unsupported values are omitted. No serial numbers or arbitrary brand strings.

## Local review

Publisher-signed Mac and iPhone releases use the dedicated production endpoint. If the team or
bundle ID cannot be verified, release uploads stay off. Debug builds have no default destination.
For a debug build, the XcodeGen build setting `KREWBOT_CLIENT_USAGE_URL` supplies the full HTTPS endpoint ending in
`/v1/daily`. Leaving it unset keeps uploads off. Local counters can still be inspected with synthetic
data. Use only a test endpoint for the daily usage protocol.
The queue retains today and six previous UTC dates. Only days with foreground activity qualify.
The first upload is due after about 30 seconds or on leaving the foreground, whichever comes first.
Changed totals follow roughly every six hours. A device's first message brings one extra report, once: three to
seven minutes later, or on leaving the foreground before that. Without it, someone who writes once and never
returns would count as never having written. The delay keeps the report's arrival from saying when they wrote;
leaving early shortens it, as the first upload does. It has the same fields as any other report. If the assistant is sleeping or reconnecting, due reports wait for a live connection without waking it.
Before the first acceptance, failures retry after 30 seconds, two minutes, then five minutes.
Later failures and explicit intake rate limits wait an hour. These are minimum waits, checked while
the app runs. The counter survives restarts and opt-out erases it. Older queues lacked an acceptance
flag. On upgrade, a pending wait of up to an hour with no clean day can be shortened once to 30 seconds.
That can bring a previously successful upload forward by up to an hour.

Privacy & Security shows the current delivery stage locally. It adds no network requests,
identifiers or logs. Raw errors and payloads stay out of the status. Daily reports remain
pseudonymous because the random ID links days. A missing, older or
offline assistant can delay delivery. The app requests no background wake, so short visits can be
missed. Reports use the first app version recorded that day. Recent totals are provisional.

Run ClientUsageTests in LocalMuseCore. On both Apple platforms check first appearance, rapid app switches,
a foreground break over five minutes, switching assistants and turning off while offline. Verify that
the next process stays opted out and a new ID appears only after re-enabling. Use a synthetic account
and a private test endpoint. Never attach a real payload, key, IP address or device profile to a PR.
