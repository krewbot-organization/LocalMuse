# Client usage and privacy

Only the Mac and iPhone apps collect these metrics. The purpose is to understand repeat use and
reliability without collecting conversations or identifying accounts. A fresh random key identifies
each client to the usage service. Daily history is **pseudonymous**. The same key links multiple days,
and an unusual hardware combination could make a client recognizable. A person using two devices
counts twice. A client switching between eligible assistants contributes to one set of totals.

## Device controls

An eligible client sees a disclosure with a Turn off button. Settings → Privacy & Security → Share app
usage on this device defaults on. This choice applies across assistants on this device, independently
of conversation sharing, bug reports and every other device. Turning it off cancels uploads, removes
the local queue and forgets the random key. Re-enabling creates a new key. A request already delivered
may be stored. Existing daily rows expire after 90 UTC days. Database recovery can retain older copies
for up to 30 additional days. Population totals can outlive individual rows.

Eligibility comes from local relay credentials, including local connections, or relay registration
status for the Mac running its own assistant. No user messages, names, email, account, relay, server,
device, chat or message identifiers go into the JSON. No feature events, individual action times, model
names, token counts, screen dimensions or disk sizes are reported. Networking necessarily exposes the
source address to the provider. The Worker uses it transiently for rate limiting and omits it from D1.

## Measurement

- The first eligible foreground interval in a process counts as a launch. Each subsequent activation
  counts as a return, including quick switches. Changing assistants in place never adds a return.
  Background starts and time without an eligible selection are excluded.
- Foreground time follows scene activity. Active time pauses after five idle minutes. The app observes
  interaction timing only. Sheet interactions and long suspension gaps can be missed. Time is split
  at UTC midnight. Thirty-second checkpoints limit lost time on abrupt termination.
- User turns count at acknowledgement, including outbox delivery. The same message ID is deduplicated
  in memory per day. Sessions with a turn count once per foreground interval. Terminal agent updates
  consume outstanding acknowledgements in the same chat. The protocol lacks a guaranteed reply-to
  link. Concurrent devices, queued turns, reconnects and app restarts can affect these estimates.
  Outcomes count on the day observed and can differ from sends. Automated work has no separate metric.
- Chat creation, opening and acknowledged sends contribute to the distinct chat count. Only salted
  digests used for local deduplication are saved with the daily counters. No digest is uploaded.
- OS major, model identifier, CPU family when available, RAM, processor count and compiled architecture
  accompany daily snapshots. Unsupported values are omitted. No serial numbers or arbitrary brand strings.

## Local review

The XcodeGen build setting `KREWBOT_CLIENT_USAGE_URL` supplies the full HTTPS endpoint ending in
`/v1/daily`. Leaving it unset keeps uploads off. Local counters can still be inspected with synthetic
data. Use the separate usage Worker in the telemetry repository. Never point it at trace ingestion.
The user defaults queue retains today and six previous UTC dates. A running eligible app attempts
changed snapshots after six hours and retries failures after an hour. No background wake is requested.

Run ClientUsageTests in LocalMuseCore. On both Apple platforms check first appearance, rapid app switches,
a foreground break over five minutes, switching assistants and turning off while offline. Verify that
the next process stays opted out and a new ID appears only after re-enabling. Use a synthetic account
and a private test endpoint. Never attach a real payload, key, IP address or device profile to a PR.
