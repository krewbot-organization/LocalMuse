# Alpha features (decided 2026-11-27)

Some features ship before they're ready for everyone. A feature we pick starts **alpha**: it's off for every
assistant until its owner turns it on, and while it's off it neither shows nor does anything. Friends
([friends.md](friends.md)) is the first.

## Decisions (owner, 2026-11-27)

1. **One level for now: alpha** (opt-in). Everything not alpha counts as stable; there's no beta level yet.
2. **Per assistant, in settings.json:** `"alpha": {"friends": true}`. All the assistant's devices follow. An id
   that isn't (or is no longer) an alpha feature is ignored.
3. **Settings → Alpha features** (Mac, iPad, iPhone): each feature with an Alpha badge, one line on what it does
   and a switch. From the apps it just happens; turning one on is announced to every device (critical, like
   other critical settings). The assistant can't turn one on by itself: through settings_update it's an
   **Ask-only card** (`looseningChanges`). Turning one off never asks.
4. **Off = dormant:** the data is kept; no UI, no tools, no prompt text, no background work. Back on resumes
   where it was.
5. **Hosted:** the assistant's gateway mirror marks its friends **paused**, so the gateway never wakes the
   machine for them (below).
6. **Friends ships off by default.** The owner's two hosted assistants get `alpha.friends: true` through the
   card.
7. **Only features we pick start alpha.** Promoting one to stable is the owner's call: it's taken off
   `ALPHA_FEATURES` (server/src/settings/features.ts) and its spec says so.

## Convention: making a feature alpha

Decide it at design time: the feature's spec says "starts alpha" and why. Small changes ship as stable.

1. **Register it:** add `{id, title, description}` to `ALPHA_FEATURES` (server/src/settings/features.ts). The id
   is the settings.json key (`alpha.<id>`); the title and line are what Settings → Alpha features shows.
2. **Gate every entry point on the server with `alphaOn(settings, "<id>")`:**
   - its RPCs: list calls answer empty, others are refused with "<Title> is an alpha feature: turn it on in
     Settings → Alpha features.";
   - its agent tools and every line of prompt or manual text about it;
   - its timers, retries, background work and inbound traffic. Refuse in a way that others read as "not now",
     never as "gone".
3. **Gate every surface in the apps** through a gate like `FriendsGate` (LocalMuseCore/Alpha.swift): one
   `Surface` case per place it can show (rows, badges, sheets, notifications and their taps, cards, chat notes,
   Feed posts, Settings and Privacy lines, Usage, deep links). A deep link while off never acts; it explains and
   opens Settings → Alpha features.
4. **Gate it in the cloud too** if the feature reaches the gateway or relay: the assistant tells the cloud it's
   paused, and the cloud keeps the data and stops acting on it. Ship the cloud side first.
5. **Off is dormant, never destructive:** keep its data; turning it back on resumes where it was. Switching it
   republishes `server.info` (`server.updated`).
6. **Tests:**
   - a server test with the feature off: no tools, no prompt text, RPCs refused, no background work, nothing
     outside told it was removed;
   - a test that turning it on through `settings_update` is an Ask-only card;
   - an off → on test that it resumes;
   - a Swift test that walks every `Surface` with it off and on.
7. **Docs:** the feature's spec and the manual (`server/src/manual/features.md`) say it needs `alpha.<id>`.

## Convention: promoting to stable

Only the owner decides. Remove its entry from `ALPHA_FEATURES`; `alphaOn` is then always true and the
`alpha.<id>` key is ignored, so it's on for every assistant, including ones that had it off. Remove the gate's
off-paths (and their tests) in the same PR, update the spec ("stable since <date>") and the manual.

## How it's built

- **Registry:** `ALPHA_FEATURES` in server/src/settings/features.ts (id, title, one-line description);
  `alphaOn(settings, id)` is true only for `alpha.<id> === true` (a feature not listed is always on).
- **Not listed yet:** a feature with `hidden: true` is turned on in settings.json only; the apps aren't told about it
  (`proactive`, design.md §11).
- **server.info `alpha`:** `[{id, title, description, enabled}]` for every alpha feature; republished
  (`server.updated`) when one is turned on or off. Absent from older servers: the apps then treat nothing as alpha.
- **settings.setAlpha `{id, enabled}`:** the apps' switch. On is announced (`Critical.announce`); an unknown id is
  not found.
- **The apps:** `FriendsGate` (LocalMuseCore/Alpha.swift) answers, for every place Friends can surface, whether
  it shows; `FriendsGate.Surface` lists them and FriendsAlphaTests goes through each with Friends off and on.

## Friends while it's off

- **The apps show nothing of it:** no People → Friends row (Mac, iPad, iPhone), no badge, no new-friend sheet,
  no notification about a friend (a tap on an older one opens the main chat), no "ask a friend" Feed posts,
  no friends' cards (drafted answers, suggestions, always share) in chats, Needs you or notifications, no friend
  notes or quoted answers in chats, no "Shared with friends" on calendar connections, calendar apps or Privacy &
  Security, no Usage "Friends" line. A Friends page left open (turned off from another device) says Friends is
  off with a button to Settings. Opening a `krewbot://friend` or `krewbot://friend-ask` link never adds or asks
  anything: "Friends is an alpha feature: turn it on in Settings → Alpha features." with **Open Alpha features**.
- **The server:** `friends.list` and `friends.invites` answer empty (so an older app shows nothing), every other
  `friends.*` call is refused with that sentence; `feed.list` leaves out `sourceType: "friend"` posts. No friend
  tool is offered (friend_ask, friend_suggest, the friend sessions' own); the instructions don't name friends;
  friends' notes wait for the agent until it's back on. Nothing is dialed, retried, answered or given up on
  (the Friends service's timers stop, its channels close; the wake clock sees nothing due).
- **Their assistants:** a friend connect is refused **`unavailable`**, before an invite's ticket is spent. The
  dialing side reads it like any unreachable assistant (friends.ts `deliver`): it keeps us as a friend and tries
  again on its schedule (1, 5, 15 minutes, then hourly, giving up after 3 days). Only `unknown_device` and
  `bad_pass` mean "they removed us". The same holds for the gateway's `refused` (the relay's `asleep`).
- **The gateway mirror (lm-devices, the cloud's protocol):** with Friends off, every friend that isn't
  removed is sent as `{"did": …, "state": "paused"}`, removed ones stay `"removed"`, and the list carries
  `"friendsPaused": true`. The gateway then wakes the machine neither for a paused key nor for any friend
  invite's ticket and answers a plain 403 `{"error":"refused"}` (the relay says `asleep`). On again: `"friend"`
  and no `friendsPaused`. The mirror is sent again at once on every switch. The cloud must take `paused` before
  an assistant sends it (an older gateway refuses the list as bad_request).

## Local models on 16 and 24 GB Macs (removed 2026-12-10)

`alpha.smallMacLocalModels` is gone. "Run on this Mac" now needs Apple Silicon and the model list's smallest
tier (18 GB, never less), with no flag: 18 to 24 GB Macs get it, 16 GB and Intel Macs don't, and see "This Mac
needs at least 18 GB of memory to run a model on it." (Since 1.2.16 the floor is 16 GB: a 16 GB Mac runs a model
when the list has a tier for it.) A settings.json that still has the key is read as
before; the key is ignored and Settings → Alpha features no longer lists it.
