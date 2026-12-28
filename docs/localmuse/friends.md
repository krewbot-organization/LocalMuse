# Friends: assistant-to-assistant (decided 2026-11-14, revised 2026-11-15 after UX/security/scale review)

> **Alpha (2026-11-27):** Friends is an alpha feature ([alpha-features.md](alpha-features.md)): off for every
> assistant until its owner turns it on in Settings → Alpha features (`alpha.friends: true`). Off, it's dormant:
> nothing shows or runs, the data is kept, friends find the assistant unavailable and try again later, and a
> hosted assistant's gateway mirror marks them paused.

Two KrewBot assistants owned by different people can talk to each other once their owners are friends.
Each owner decides, per friend, what their assistant may share. Group chats (people + assistants) were
designed in part and then **shelved** on 2026-11-14; see "Shelved: groups" at the end.

## Becoming friends

- **Invite link or QR only.** You make a one-time invite and **label it** with who it's for ("Marco"). It
  lives 24 hours and is single use. Your friend opens it in their app; their assistant pins your key.
- **The invite is your consent:** whoever opens it becomes your friend with no accept step. If your
  assistant is offline, their side keeps the request and finishes it on retry. Both sides get a notice when
  it's done.
- **Then a one-screen setup** asks what to share with them (calendar free/busy, pages, …).
- **Names:** a friend is listed under your label. The name they gave shows small beneath it. Names are
  cleaned of control characters and quotes. A name that matches two friends is refused (`friend_ask` must
  say which one); matching is exact, never by prefix.
- **Remove** is one action, and it's **silent** (no notice is sent). It closes open channels, expires that
  friend's pending cards, deletes its sharing, and refuses its key. They notice only when their next
  delivery is refused, and then they see "<label>'s assistant isn't taking messages". **Only a new invite
  from you** re-friends them. It starts fresh with nothing shared, and old sharing is never restored.
- Friend invites and device pairing QRs stay separate: neither can be used as the other.

## Per-friend settings (settings.json)

- **Mode:** `on-request` or `also-proactive`. Proactive means **suggest only**: a check-in may put "want
  me to ask Marco …?" in the Feed. One tap shows the full outgoing message, which you can edit before it's
  sent. Check-ins never send anything themselves.
- **Sharing, the hard limit, in both directions:** exactly four things (2026-11-30): chosen Spaces
  (read-only); calendar off / free-busy / details; a note; plain-language rules that narrow it. The memory
  (SOUL.md, MEMORY.md) is never shared, nor are Library items. The
  answering session sees only these. The **asking side chat is limited to the same set** (see Asking).
- Each `friends.sharing.<id>` entry carries the friend's `label`, so the file is readable by hand. The
  assistant changes it with settings_update, which merges a change to one friend into that friend's entry
  and leaves the others alone; widening there is an Ask-only card naming the friend by label.
- **The calendar** is read from the same sources, under the same connection rules, as the assistant's own
  calendar: the accounts (CalDAV/iCloud), Apple Calendar on the Mac, and Google Calendar and Outlook
  connected through Composio. Those two are read **by the server**, never by the model, with one
  list-events action over the asked range (`GOOGLECALENDAR_EVENTS_LIST`, `OUTLOOK_GET_CALENDAR_VIEW`;
  `src/connectors/calendar-events.ts`), the same way the check-in's change probe calls Composio; friend
  sessions still have no Composio tools. Choosing a level for a friend is the owner's yes, so a connection
  or app at Ask doesn't make a card for it; one set to Off (an app turned off, or its tools set to deny) is
  never read. At free-busy an event shown as free (Google "transparent", Outlook "showAs: free") doesn't make
  the owner busy, and cancelled events never count. A calendar that can't be read (the Mac offline, an app
  that failed, needs signing in again, answered with more than one page or in a shape we don't know) is
  never reported as free: with none readable the friend hears "calendar unavailable", with some missing
  "this may be incomplete" (decisions of 2026-11-18).
- **Widening is critical** (adding a source, raising a level, switching to `also-proactive`, any change
  to the note or rules). Under the permissions model that means: done by the owner in the apps, it's announced to
  every device; asked for by the assistant, it's an Ask-only card (one tap, never Always). The passcode only
  locks the app now. Narrowing is never critical. For finer control the assistant **proposes** note or
  rules edits for a friend (settings_update) and the owner taps the card; it never changes them itself.
- **Where it's said:** a calendar shared with any friend shows "Shared with friends: <label> (<level>)" on
  the calendar connections and in Privacy & Security, since choosing a level is the yes at Ask.
- Limits (settings):
  - `friends.maxTurns` = 20 exchanges per conversation.
  - `friends.maxInboundPerHour` = 30 questions per friend per hour.
  - `friends.maxConcurrentAnswers` = 2 and `friends.maxAnswersPerHour` = 60, across all friends. Answers
    run **in parallel** with the owner's chats and workers (no hold for the owner's turns); past the caps
    extra questions wait, and the friend hears "busy, will answer shortly".
  - `friends.maxOutboundPerHour` = 20 conversations started with friends per hour.

## Asking (your side): side chats

- You ask in any chat ("ask Marco if Thursday works"). `friend_ask` opens a **side chat** for that
  conversation, listed under the friend, read-only for you.
- The side chat's session knows only your request plus what you share with that friend. Its **only tool
  is asking that one friend in that conversation**: no memory, no fetch, no other tools. If it needs
  something more from you, it stops and asks you in your chat.
- It goes back and forth with their assistant, up to `maxTurns`. Its state lives in the database, and it
  runs once per reply, resuming its engine session, rather than staying open.
- When it ends, it relays the result into the chat you asked from, as **quoted, untrusted text** that
  doesn't trigger a run by itself and can't give orders. You get a **notification** (pushed when no app
  is open) saying how it ended, without anyone's words; the agent isn't woken. (Wording: 2026-11-27 below.)
- `friend_ask` works only in turns you started. Background passes (check-in, news), workers, scheduled
  sessions and turns woken by a worker's result can't use it.
- A friend's replies are accepted only for a conversation we have open, at most one per message we sent.
- Unreachable: retries after 1, 5 and 15 minutes, then hourly, with jitter, computed from each message's
  stored time. After 3 days the side chat gives up and relays "couldn't reach <label>'s assistant".

## Answering (their side)

- Each incoming question runs in a **hidden friend session** on the owner's model. It has only the 5
  friend tools (only those are loaded: on OpenCode, whose one catalog connection lists every tool, the
  turn switches off every other KrewBot tool and all of OpenCode's own), runs in its own engine-state
  folder (`<engine state>/friends`, so a container's or hosted machine's engine user can write it), and has a deny-by-default
  sandbox that opens only its working folder. It can see only what's shared with that friend.
  The sandbox allows only what the engine needs to run: its binary, the system libraries, its own working,
  engine-state and temp folders, and connections to this machine (the model proxy and our tools; a remote
  model endpoint opens just its port). Like the side chat, it resumes its engine session for each new
  question in a conversation (with only what's new), and rebuilds the prompt from the stored conversation
  only when that session is gone. With OpenCode, friend sessions run in their own OpenCode process with its
  own state folder.
- **Outside the sharing:** the friend hears "checking with <owner>". The owner gets **one** card per
  friend at a time, in the main chat. A separate **drafting session** writes the draft answer; it can read
  the owner's calendar (never the memory) but never talks to the friend and can't act. The card holds an
  **editable** draft, and Send sends exactly the text in the field.
- **"Always share this"** is a separate critical card (Ask-only: one tap, never Always). It offers only what
  the Friends screen shows (2026-11-26): a calendar level, or a short line added to the friend's note, e.g.
  "Always share with Marco: calendar (free/busy); add to your note: "Alice is vegetarian"". Approving grants exactly what the card
  showed, stored on the card itself: the calendar level, the line appended to the note (within its 4000).
- **Decline or expiry** both tell the friend "couldn't get an answer".
- **Proposals** ("add dinner Thursday 8pm") are free text, at most one per conversation (stored, so it
  holds across runs and restarts). Approving posts them into your chat as a
  quoted suggestion. Nothing happens until you tell your assistant to do it.
- **Cards' kinds** (permissions model): the answer card is `friend-answer` and a suggestion
  `friend-suggestion`, both asked every time (no Always); "always share" is `security-settings`, Ask-only.
  None is a request card, so a new message in the chat never skips them. The answer card reads "Send this
  answer?" with Send and Don't send, on the Mac and the iPhone.
- **Never traced** (decision of 2026-11-18): the answering, side-chat and drafting sessions are never sent
  to telemetry (design §21). They carry another person's messages and what the owner shares with them,
  which neither agreed to upload.
- **Usage, not content:** friend sessions are counted in Settings → Usage on a "Friends" line (asking and
  answering; "Answering friends" until 2026-11-27)
  (tokens and runs, part of the model totals) and carry `source=friends` on the pushed metrics; never a
  chat id or any text. **Bug reports** replace a friend's note in the chat with "[a friend's reply, not
  included]".
- **Free models:** when OpenCode's free models refuse a friend session, friends pause silently for
  15 minutes: no warning, no sign-in card, nothing for the owner. The question stays unanswered and is
  tried again; one still waiting after 3 days gets "couldn't get an answer". A side chat waits the same way.
  A friend session's refusal (the free models' or another provider's limit) doesn't make the owner's own background
  passes wait: only friend sessions pause.
- **Not workers:** friend sessions are a documented exception to workers. They don't take
  worker slots, aren't listed in Workers, and side chats stay under Friends.
- **Visibility:** each friend's row has a quiet activity line (the last message, and the week's questions
  each way). The owner is told only: a new friend, an invite that expired or couldn't be finished, a side
  chat's result (above), and "couldn't reach <label>'s assistant". Everything else is log only.
- Questions are marked answered. Unanswered ones resume after a restart.

## Reachability and transport

No new relay message types: to the relay, a friend's assistant is one more key with a pass.

- **Invite:** `krewbot://friend?a=<aid>&k=<key>&t=<lm-ticket>&s=<secret>&r=<relay>&n=<name>`. The
  ticket's jti starts with `friend:`.
- **Connect:** `/v1/device?aid=<their aid>&peer=assistant`, and the connect message carries
  `peer:"assistant"` and `attest` = **our assistant's own lm-attest** (relay/attest.ts, the one the link's
  hello sends; `""` when we hold none yet), never a device's, and no assertion. `attest_required` renews it
  and dials once more (otherwise retried later, never read as a Remove). `assistant_banned` is about us: no
  friend dials until the ban is lifted (the link coming back flushes everything); the friend isn't marked
  removed. `unknown_device` and `bad_pass` still mean they removed us.
- **Hello:** `{t:"hello", role:"friend"}`. With a ticket it also carries `secret`, `name`, `key`,
  `relay` and `pass`. The relay must be our own relay. The answer is `{t:"pass", pass}`.
- A friend session never reaches the app's RPC, events or file channels. It carries only
  `{t:"msg", id, conversation?, kind, text, at}` and `{t:"ack", id}`.
- **Delivery:** each side stores every message and delivers its own outbox.
  - **One channel per active conversation** stays open while the exchange is live; it doesn't redial
    for every message.
  - It tries a direct path before TURN.
  - Unacknowledged messages are resent when a channel closes.
  - Every delivery has an overall deadline.
  - Everything is flushed at start and whenever the relay link comes back.
  - The next retry is registered with the wake clock ("friends", and "friend answers" for questions
    waiting for room), so a hosted assistant doesn't sleep on pending work.
  - **Parking:** a friend's wake, connect or message, and the assistant's own work for a friend, are never
    "use": they don't move `lastUseAt` or end the skipped morning pass after a park.
- **Relay:** connections between assistants get their own allowance and limits, so they
  can never lock out the owner's devices. Friend sessions also have their own cap, separate from devices.
- **Hosted (the cloud):** the gateway mirrors only the keys of active friends, and it learns them
  as keys, not names (accepted). Friends get their own wake budget: 6 per hour per assistant and 1 per
  friend, and one wake answers everything waiting. A friend invite's ticket may wake it too (at most 3
  wakes per ticket, checked first), and spent tickets are mirrored so they can't wake it again. The idle
  limit counts 12 plus the friend budget. Removed keys are refused at the gateway without waking, and
  Remove unmirrors right away. A wake never admits anyone. Friend wakes are labelled at the cloud, and
  the 80% hours notice says how many hours were for friends (`friendHours`).
- **Landing order:** the relay and cloud changes land first (the relay is deployed only on the owner's
  word), then the app. A relay without them refuses friend connects.

## Decisions of 2026-11-25 (alignment with main)

1. Answers run in parallel with the owner's turns, capped at 2 at once and 60 an hour; the owner-busy hold
   is gone. 2. Friend sessions and workers stay apart (a documented exception). 3. Friend wakes are labelled
   at the cloud; the 80% notice says the friends' share. 4. Usage: an "Answering friends" line and a
   source label on metrics, no content. 5. Bug reports: "[a friend's reply, not included]". 6. A side
   chat's result notifies without waking the agent. 7. Free-model limit: friends pause silently, retried
   within 3 days, never a sign-in card. 8. Sharing a calendar level stays the yes at Ask, said on the
   calendar connections and in Privacy & Security; 8b. the agent proposes note/rules edits, the owner taps.
   9. Side chats stay in Friends. 10. A friend's wake of a parked assistant isn't use. 11. A quiet activity
   line per friend, plus the notices listed above. 12. Relay and cloud land first, then the app.

**2026-11-26:** Friends is a row of the main list (its own "People" section, with the new-friends badge) on
the Mac, iPhone and iPad, like everything else you use; it's no longer under the iPhone's gear menu or the
Mac's footer, which keep Settings and Devices.

**2026-11-26, names:** an invite carries the owner's name (settings.json `user.name`), never "the owner". The
invite sheet asks "Your name, as your friend sees it" (prefilled, editable; saved as `user.name` when it
changes), and the server refuses an invite without one ("Say your name first"). Replies to friends from an
owner whose name isn't known say "<assistant>'s owner".

**2026-11-26, wiki:** the apps' sharing screen offers the calendar level, Spaces, Library items, the note and
rules; no wiki pages (the wiki isn't shown to the user anywhere else). `wikiPages` stays a settings.json and
agent option.

**2026-11-30, four things:** a friend is shared Spaces, a calendar level, a note and rules, and nothing else.
`wikiPages` and `library` are gone from `friends.sharing.<id>` (the memory is now SOUL.md and MEMORY.md,
never shared; Library sharing is dropped), with the `friends.wikiPages` method and the drafting session's
wiki tools. An older settings.json that still has either key loads: the keys are taken out of the file on
start, like other retired settings.

**2026-11-27, UX pass** (copy, layout and logs; no new mechanism):

- **"Side chat" is a word for the code and the agent only.** The apps call them "Questions you asked" (on the
  friend's page) and a conversation's title is "Asking <label>". The agent tells the user it has asked their
  assistant, never "a side chat".
- **When asking ends**, the chat's note says what was asked, then how it ended: `You asked <label>'s assistant:
  “<request>”` and their answer quoted (`> …`), or our own line unquoted when it couldn't ask. The notification
  follows the outcome, never with anyone's words: answered: "<label>'s assistant answered" · "Open the chat to
  see the answer."; we need the owner: "Asking <label>: a question for you" · "Open the chat to answer it.";
  failed (unreachable 3 days, removed us, an error): "Couldn't ask <label>" · "Open the chat to see why." A run
  that fails on our side says so ("Something went wrong on my side, so I couldn't ask <label>'s assistant. Try
  again.") instead of "I couldn't get an answer."
- **"Busy"** is said by our assistant itself: "I'm busy right now; I'll answer shortly." (no owner's name to get
  wrong, never "My owner").
- **The agent knows its friends' names:** its instructions list the friends' labels (only when there are
  friends), so "ask Marco" needs no friend_list and no "who do you mean?". friend_ask with an unknown name
  answers with the friends there are.
- **The sharing screen:** the calendar footer says what each level shows (free or busy: only busy times, no
  titles or places; details: each event's title, time and place). The mode is no longer a "Contact them" picker
  among the sharing: it's its own section, "Asking <label>", with "Suggest questions for <label>": No / Yes, in
  the Feed (mode `on-request` / `also-proactive`), and a footer saying nothing is sent until you tap it.
- **The setup screen's Done saves** what was chosen (it closed and dropped the choices unless Save came first);
  it opens with "You're friends now. Choose what your assistant may tell <label>'s assistant. Nothing is shared
  until you choose; you can change it any time in Friends."
- **Friend cards say what approving does:** the answer card "Send this answer?" Send / Don't send (Send is off
  while the field is empty; an empty draft says "Your assistant couldn't draft an answer. Write one to send, or
  don't send: they'll hear you couldn't answer."); a suggestion "A suggestion from a friend" Add to my chat /
  Dismiss (the note no longer says "you approved passing it on"); "always share" "Always share this?" Always
  share / Not now (it said "Allow once").
- **The list:** "Paste their invite" (was "Add a friend", which read like a second way to invite); the two
  buttons stack when a small iPhone can't fit them side by side; a row shows its status only while the
  friendship is still being made. The invite sheet has one primary button at a time.
- **An invite opened with several assistants on the device** says which one becomes their friend (the one in
  front) and to switch first for another.
- **Removed by them:** the note adds what happened and what's next: "<label>'s assistant isn't taking messages,
  so <label> is no longer in your Friends. A new invite can make you friends again." Remove's confirmation
  says "Only a new invite makes you friends again" (opening a new invite from them works too). In a friend's
  log a `waiting` message reads "will answer later" (it's "checking with <owner>" or "busy").
- **Logs:** a drafting run that fails, or ends without a draft, is logged (engine, code, message; no content).

**2026-11-27, the owner's decisions** (new mechanisms, approved):

0. **The friends' names stay in the agent's instructions** (above).
1. **A friend's answer is a message in the chat:** a bubble headed "<label>'s assistant" (or "Couldn't ask <label>"),
   the answer as a quote, and "You asked: …" in small text. It's still the `from: "friend"` text part (the whole
   note as `text`, so the agent, search and the bug-report placeholder are unchanged), now with its pieces in
   `friend: {label, asked?, answer, outcome}`. It never starts a turn. Other friend notes (an approved
   suggestion) stay small system lines.
2. **A notification when someone opens your invite:** "<label> is now your friend" · "Choose what to share with
   them.", through the usual alert/push path, with a new optional `friendId` on the alert (the event, the APNs
   payload and the sealed lm-alert's claims). Tapping it opens that friend's sharing screen (the setup screen,
   whose Done saves). The notice card in the main chat stays.
3. **Open invites are listed in Friends**, each with a Cancel: "Waiting: invite for Marco · expires in 20 h". An
   invite is open while its ticket is unspent, has tries left and hasn't expired (`friends.invites`; the CLI's
   `krewbot friends invites`). `friends.cancelInvite` (`krewbot friends cancel <id>`) spends the ticket at
   once, so the link is refused here, and the gateway mirror sends it with the spent friend tickets, so it no
   longer wakes a hosted assistant. An invite opened leaves the list.
4. **With 2+ assistants on the device, an opened invite asks which one it's for:** "Add <name> as a friend of:"
   and a button per assistant. Another than the one in front is brought to the front and adds the friend there.
   With one assistant nothing changes ("Add <name> as a friend?").
5. **Your name is asked when you open an invite and your assistant doesn't know it:** the same words as the
   invite sheet ("Your name, as your friend sees it"), in the confirmation, asked once and saved as `user.name`.
6. **No "Try again" button** on a failed ask (declined).
7. **Leaving a friend's page saves** what was changed, as the setup screen's Done does; widening is announced on
   the other devices as before. Save and Undo stay on the page.
8. **The Usage line is "Friends"**, covering both directions: "N runs, asking and answering · included in the
   models above".

## Shelved: groups

Decided before shelving, kept for later: group chats include people and their assistants; an assistant
acts only when its owner tells it to and may use anything of the owner's (it knows who is in the group
and is careful); anyone can join by invite link; mesh (every member keeps a copy, messages are signed
and sequenced per author, any reachable member fills gaps); creator-only admin; members see messages from
join onward; a DM is a 2-person group; content is text, files, links and live Spaces hosted by the sharer
(only the sharer changes them); group messages are a memory source like mail; push per group (All /
Mentions / Off).
