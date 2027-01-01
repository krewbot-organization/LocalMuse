# KrewBot Feed: design (reviewed 2026-11-06; see "Approved changes" at the end)

Feed is a quiet, frequent, low-stakes stream of things worth knowing. Tracking is the short, curated list of
things that need action. This proposal keeps most of the draft and changes five things. Each change is
listed with its reason:

1. **News runs in its own daily pass, separate from the check-in.** This avoids the cheap-skip conflict. It
   also keeps Gmail content and web search out of the same agent session, which closes an exfiltration path
   (§5).
2. **Each post is tied to one source (`source_ref`), and the server upserts by it.** Dedupe and updates
   then come from the data model instead of from the model's judgement.
3. **Feedback is stored on the post rows. The agent does not edit the Feed instructions page.** The page
   stays user-owned, so agent edits can't overwrite the user's own wording.
4. **The news pass gets `websearch` only, with no `webfetch`.** This cuts cost by about 3 to 5 times and
   leaves less room for prompt injection.
5. **The server checks every post's source before showing it.** This stops hallucinated posts and
   hallucinated links.

## 1. Content and the boundary

**Sources in v1:** Gmail and Calendar (through the existing check-in) and web news (through the new news
pass). Chat history, files and RSS feeds are deferred.

**One item has one home.** The check-in already decides "urgent → chat + alert". Feed adds a third output.
The rubric, in order:

| Question | Yes → | Examples |
| --- | --- | --- |
| Will something go wrong if the user doesn't act, or did they ask to be reminded? | **Tracking** (urgent: also chat + alert) | reply needed by Fri; invoice due; approval card |
| Would the user be glad to learn this today, with nothing to do about it? | **Feed** | appointment confirmed with time and address; flight moved 20 min; meeting cancelled; news on a stated interest |
| Otherwise | nothing | newsletters, receipts, routine meetings already on the calendar |

- **When unsure between Tracking and Feed, use Feed.** A wrong Feed post costs little, and the user can
  promote it with "Track this". Tracking has to stay curated.
- **Posts must synthesize, not mirror.** Write "Dentist moved to Thu 15:00 (was Wed)", not "New email from
  Dr. X". Don't post routine calendar events.
- **A check-in's post about an event needs news** (`server/src/checkin/calendar-news.ts`), checked by the server: since the
  last check-in it moved (time, place, confirmed), was cancelled, or came as somebody's invitation. Otherwise the post
  names what the event `affects`, and that is checked too: another event less than an hour away (not all-day ones, a
  cancelled one or the same one in a second calendar), a mail that's new in this check-in, or a To-do item due that day
  that was open before the check-in began. Posts someone asks for in a chat aren't held to it.
- **What the server can't check** is whether a new mail has to do with the event. For an app's calendar it goes by the
  times the app gives (`created`, `updated`), so any edit counts as a change; without them it isn't news.
- **What changed** comes from the cursor: each event's version and how it stood at the last look. Of a series it's the
  single time that moved or was taken out, or the next one when all of it moved. One that's over or came into the 90 days
  looked at isn't a change, except an invitation still to be answered. One that can't be read is left out.
- **A clash is named by the server:** what a new or moved event now overlaps is in the check-in's list of changes, once
  for a pair until one of them moves, and such an event may be posted. Left out: all-day events, those marked as free,
  declined or cancelled, the same event in a second calendar, and events that only touch.
- **The week ahead** (`server/src/feed/week-ahead.ts`): on Sunday from 15:00, whatever the check-in's hours, one post about
  Monday to Sunday, without a notification. A calendar that can't be read is tried again every half hour until 21:00. It names overlapping events, invitations still to answer, To-do items due, and three or
  more taken evenings (18:00 to 23:00), at most two of each by name (a
  series once); with none of these there's no post. The server writes
  it from the calendar accounts and To-do, without a model, in English. Calendars that come through an app aren't in it.
  Alpha: only with `alpha.proactive`, for now. Off: `feed.weekAhead`, also by "Less like this" on the post (the owner's; a guest's only hides it), which a
  chat message confirms.
- **Zero posts is a normal result.** Personal posts are capped at 3 per check-in, and news posts at 5 per
  day, the person's own (prompt rule plus a server cap).

**Dedupe and updates (server-enforced):**

- A shortened event id (`cal:ev0122` for `…/work/ev0122.ics`) is taken for the one event whose address ends in it.
- Every post has a `source_ref`:
  - `gmail:<threadId>`;
  - `cal:<eventId>`;
  - `web:<normalized URL>` (lowercase host, no tracking params or fragment).
- `feed_post` with an existing `source_ref` **updates the post in place**: it bumps `updated_at` and shows
  an "Updated" chip. It never creates a second post. This handles "the flight time changed again". If the
  change arrives in a new thread, the agent passes `replaces: <postId>`. The pass prompt includes the last
  30 post headlines with their ids, so the agent can find the post.
- **Changed-source join (no model needed).** Calendar `syncToken` and Gmail `history.list` already return
  the ids that changed. The server matches them against existing posts. Those posts go into the pass prompt
  as "these posts reference changed sources: update or remove". A cancelled event leads to `feed_remove`,
  or to an update that says "Cancelled".
- **Cross-dedupe with Tracking.** If an open Tracking item has the same `source_ref`, `feed_post` is
  refused with "already tracked". "Track this" sets the post to `tracked` and copies its `source_ref` to
  the new Tracking item.
- Hidden or disliked posts stay as tombstones until retention runs. Otherwise a later pass would post them
  again.

## 2. Generation pipeline and cost

| Pass | When | Tools | Cheap skip |
| --- | --- | --- | --- |
| Check-in (existing) + feed rubric | every 2h 07–22 + morning | Gmail/Cal read, Tracking, feed_* , wiki read | no new Gmail messages and no Calendar changes → no model call |
| **News pass (new)** | once a day, right after the morning pass | `websearch`, posting and removing news; it gets MEMORY.md's Feed section and the topics it worked out (below) | no interests or topics → skip; no search provider configured → skip |

- **Why news is daily and not every 2h.** Personal-data changes have to trigger the check-in, but news
  doesn't. For a professional's topics, one batch a day is enough to feel fresh, and it's cheap. Running
  news every 2h would mean 8 sessions a day and mostly duplicates. Cadence is a deferred setting.
- **Cheap-skip details** (verified in the Google docs):
  - Gmail partial sync uses `history.list` from a stored `historyId`. Records last "about a week", may be
    shorter, and a 404 means a full sync is needed.
  - Calendar returns `nextSyncToken`, and a 410 means wipe and sync again.
  - **Filter Gmail history to added messages.** Without the filter, reading an email on the phone counts as
    a change and defeats the skip. `historyTypes=messageAdded` is from the API reference and not re-checked
    here.
  - On a 404 or 410, treat the run as "changed" and query a time window (`newer_than:3h`).
  - The morning pass should **not** skip. It is the only pass that runs when nothing has changed.

**Web search in OpenCode (verified, opencode.ai/docs/websearch):**

- Providers are Exa, Firecrawl, Parallel, Tavily and TinyFish, set with `"websearch": {"provider": …}`.
- Each provider needs **its own API key** (for example `TAVILY_API_KEY`). TinyFish's key is optional.
- Search is permission-gated by the `websearch` action, and `"websearch": false` removes the tool.
- So news needs a second key in Settings. Feed works without it: Gmail and Calendar posts only.
- A keyless fallback (webfetch on a news RSS search URL) is possible but not verified. It is listed under
  deferred.

**Token estimates.** All of these are assumptions: fast-model prices of $0.10–1.00 per million input
tokens and $0.40–5.00 per million output tokens, and an OpenCode system prompt plus tool schemas of about
10–15k tokens. An agent loop re-sends its context on every step, so total input is the sum over the steps.

| Item | Per run | Runs/day | Input tokens/day | Cost/day |
| --- | --- | --- | --- | --- |
| Feed extra inside a check-in (rubric, recent headlines, changed refs, feedback) | +3–6k per step × 3–5 steps | 3–9 non-skipped | 30–250k | $0.01–0.25 |
| News pass: about 5 searches × 2–4k results, 6–10 steps | 100–300k cumulative | 1 | 100–300k | $0.01–0.30 |
| Output (posts) | 1–3k | — | — | <$0.05 |
| Search provider calls | ≤5 | 1 | — | about $0.01–0.05 (assumed provider pricing; free tiers exist) |

That comes to roughly **$0.03–0.60 a day, or $1–18 a month**. The low end is a Flash-class model with
caching; the high end is a Haiku-class model without caching. Adding `webfetch` would multiply the news
cost by about 3 to 5, which is why it is excluded.

**Cost bounds** (all hard limits, not prompt hopes):

- the news-pass step limit is set through the OpenCode agent config (assumed: a per-agent `steps` limit);
- the guard plugin counts calls, allowing 5 `websearch` calls per pass and 5 news posts per day;
- the news pass always uses the fast model.

### Topics it works out

Only while the alpha feature `proactive` is on, until it's for everyone. Nobody is asked what they're interested in:
the after-chat memory pass also names what the person likes, in the same answer as its facts (no extra call), and
code decides what counts (`server/src/feed/topics.ts`).

- **Source:** only the owner's own messages of up to 500 characters, with the quote found in the message. Never a
  reply, a mail, a page, a worker's or a task's chat, a guest, notes pasted from another assistant, a post or mail
  they quote, or a message an idea sent. A topic with a word the assistant used first, in any chat (within 14 days), doesn't count when the person
  answers.
- **Counts** once it came up on 2 days, and not before the owner's 4th conversation (a chat on one day). It goes
  after 60 days without coming up. At most 5 together with the person's own lines, which come first.
- **Never:** health, money, religion, politics, relationships (the model's own kind, plus a word list in the main
  languages over the topic and the words it's from); places, a local club, towns of the world's time zones, and names
  from a memory line that says where they live; names of people on the memory's pages, friends, and contacts (asked of the
  Mac; a name waits until the Mac can answer), also in "chess with Anna"; numbers, links and addresses. Unsure means no.
- **"What I look for"** on top of the Feed lists the person's own lines and the topics (`feed.interests`), with Edit
  (`feed.addInterest`, `feed.removeInterest`); in a chat, `feed_interests`. A topic taken off never comes back, nor one
  that shares a main word with it. The person's own lines are only changed when they ask. Guests see the written lines
  only, and can't change them.
- **News on a topic** is the owner's only (`ownerOnly`), as soon as its search isn't plainly about a written line. A
  guest's app doesn't get such a post in the list, live, in the catch-up after a reconnect or in search. Chats are
  read by everyone, so on a shared assistant `feed_list` and `feed_interests` leave them out, and the check-in and the
  ideas never see them. Moved to To-do by the owner, it's an item like any other.
- **Searched for** only once one of the owner's apps has asked for that list, so the topics can be seen first. The
  person's own lines are searched for as before.
- **A Feed line the assistant wrote** in MEMORY.md after its chat read something from outside isn't searched for,
  unless the person's message named it, also once it's reworded; what the line replaced goes on counting. It's told
  apart when the reply ends, and before an edit or a pass saves the page. They can add it under Edit.
- **What was remembered before** is looked through once: one call over at most 150 facts with the person's kept words,
  then the same checks. Facts from a chat that had read something from outside earlier that day, or in the 6 hours
  before, are left out. A failed call is tried again the next day, 3 times in all.

## 3. Data model and tools

`feed_posts` (SQLite):

| Field | Notes |
| --- | --- |
| `id`, `created_at`, `updated_at` | `updated_at > created_at` → "Updated" chip |
| `title` | ≤ 80 chars |
| `body` | 1–2 lines, plain text (no Markdown links) |
| `source_type` | `gmail` / `calendar` / `web` |
| `source_ref` | unique among non-expired rows; see §1 |
| `source_url` | Gmail web link, Calendar htmlLink, or the article URL |
| `source_label` | sender, calendar name, or domain (shown on the card) |
| `pass_id` | which check-in or news run created or last updated it (for debugging and the "why" view) |
| `status` | `active` / `hidden` / `tracked` |
| `feedback` | `null` / `less` |

- Plus one global value, `feed_last_seen_at`. It drives the "New" divider and is shared across devices.
- Retention is 30 days after `updated_at`. Rows with feedback are kept 90 days, because they are the
  learning signal.

**MCP tools (3):**

- `feed_post(title, body, source_type, source_ref, source_url, source_label, replaces?)` → upserts, returns
  the id or a refusal reason;
- `feed_list(limit=30)` → recent posts with id, title, status and feedback (used for dedupe and replace);
- `feed_remove(id, reason)` → for cancelled or wrong items. It hides the post rather than deleting it.

**Grouping.** Posts are individual and grouped by day header in the UI. Digest-per-check-in was rejected
for three reasons:

- it hides individual items;
- it breaks "Track this" and "Less like this" on a single item;
- updates to one item would rewrite the whole digest.

## 4. Feedback loop

- Card actions:
  - **Open in chat**, which reuses the Tracking behaviour and quotes the post;
  - **Track this**;
  - **Less like this**, which sets `feedback=less` and hides the post;
  - **Hide**.
- **Where feedback lives.** It is structured, on the row. Each pass prompt gets the latest 20 posts marked
  "less", tracked or opened, labelled as signals. No model call is needed when the user taps, and the
  instructions page is never rewritten by the agent. If a pattern keeps repeating, the agent may *suggest*
  an instructions edit in chat, and the user decides. "Make this permanent" therefore stays a deliberate
  edit by the user.
- **"More like this": deferred.** "Track this" and "Open in chat" already serve as positive signals. One
  explicit button keeps the menu short.
- **Read state.** There's no per-post read state, only the single `feed_last_seen_at` divider. A Feed that
  is meant to be quiet shouldn't create an unread count to clear.
- **Known weakness.** "Less like this" is ambiguous: it could mean the topic, the sender or the type of
  post. The agent infers which. If that's not enough, the user edits the instructions. A free-text reason is
  deferred.

## 5. Quality risks

| Risk | Mitigation in v1 |
| --- | --- |
| **Noise** (Feed becomes an inbox echo) | "Synthesize, don't mirror" rubric with examples; caps of 3 per check-in and 5 news posts per day; zero is fine; "Less like this" |
| **Hallucinated posts and links** | **Source check:** the server rejects `feed_post` unless the `source_ref` is real. Gmail and Calendar ids are confirmed with one cheap API call. For web, the URL must appear in this session's `websearch` results (the server already sees session tool events). `source_url` comes from the source, not from the model. |
| **Stale or wrong summaries** | Changed-source join (§1); the card shows when the source was checked ("as of 14:02"); tapping a card opens the real source |
| **Prompt injection into posts** (phishing text or link in an email or web page becomes "assistant says click here") | Body is plain text and links come only from `source_url`; the card always shows the real sender or domain; the rubric says not to repeat calls to action from the content |
| **Injection into actions** (web page says "save this to memory" or "search for X") | News pass tool profile: only `websearch`, and posting and removing news. It has no wiki write, no Gmail, no bash and no webfetch. Check-in sends and invites stay behind approvals (unchanged). |
| **Exfiltration through search queries** | The check-in never has `websearch`, so email content can't end up in a query. News queries are built only from MEMORY.md's Feed section and the topics worked out from chats, which never include a private kind, a place or someone the person knows. |
| **Search privacy** | Queries go to the chosen provider, and results come from public sites. **Proposed tier: Allow.** Search is a read, like GET, and doesn't reach people or publish, so it isn't "external-facing" under permissions.md. It is disclosed instead: the Settings toggle names the provider, and each news post's detail shows the query that found it. |
| **Model misclassifies Tracking vs Feed** | Ordered rubric; the tie goes to Feed; the server refuses Feed if the item is already tracked; one-tap promotion |
| **Agent rewrites `feed.md`** | Wiki schema rule: `feed.md` and "Your instructions" are user-owned and changed only on explicit request; the git history allows undo |

## 6. UI

- **iPhone.** A Feed tab next to Tracking.
  - **Instructions card** pinned at the top. It is collapsed to 2 lines with "Edit", and expanding it
    opens a plain-text editor of `feed.md`. On save, the server writes the file and makes a git commit.
  - **Day sections** follow ("Today", "Yesterday", "Mon 3 Nov") with a thin "New" divider at
    `feed_last_seen_at`.
  - **Card layout:**
    - the source icon (mail, calendar or globe) next to the title in bold;
    - 1–2 body lines;
    - a meta line, for example "Gmail · Acme Bank · 09:41" or "ft.com · 07:30 · Updated".
  - **Card gestures:** tap opens `source_url`; the "…" menu has Open in chat, Track this, Less like this and
    Hide; swipe right tracks and swipe left hides.
- **Mac.** A "Feed" sidebar item in the main window: a single centred column (max about 640pt) with the same
  cards and a right-click context menu. It is not in the menu bar popover in v1.
- **Day-one empty state.**
  - The instructions card starts expanded with a prefilled template:
    - "Interests: (add a few)";
    - "Tone: clear and direct, quick to skim, no clickbait";
    - "Skip: newsletters, promotions".
  - Below it: "Posts appear as KrewBot checks your mail and calendar (every 2 hours). Add interests above for
    a daily news batch."
  - Separate prompts when Google isn't connected and when no search provider is set.
  - A **"Suggest interests"** button opens chat with a prefilled request. The agent proposes interests
    from memory and edits `feed.md` in front of the user. This reuses chat; it isn't a new mechanism.
  - No news runs until at least one interest is written down, so there are no guessed topics on day one.

## 7. Recommended v1 (simplest that still delivers the intent)

**Included:**

- Feed tab on iPhone and Mac, cards grouped by day, and a "New" divider.
- `feed.md` instructions card, user-owned, with a template.
- Check-in also writes Feed posts with the ordered rubric (no extra pass).
- Daily news pass with `websearch` only, a restricted tool profile and the fast model. It runs only if a
  search key is set and interests exist.
- Dedupe and update through a unique `source_ref` upsert, plus the changed-source join.
- Source check on every post.
- Actions: Open in chat, Track this, Less like this, Hide.
- No notifications and no badge. 30-day retention.

**Deferred:**

- "More like this" and a free-text reason on feedback.
- Per-post read state, unread badges, and a Feed section in the menu bar.
- Configurable news cadence and a dollar budget setting.
- `webfetch` in the news pass (full articles); keyless RSS news fallback.
- Other sources: chat history, files, user-supplied RSS feeds or sites, and connectors.
- Thumbnails and images, and clustering of related posts.

## 8. New mechanisms needing approval

1. **Feed tab and `feed_posts` table**, with 30-day retention (90 days for rows with feedback).
2. **`feed.md` wiki page** (user-owned) shown as the editable instructions card.
3. **Feed rubric in the check-in pass**, with the ordered Tracking > Feed > nothing rule and a cap of 3
   posts per pass.
4. **Daily news pass**: a second scheduled hidden run after the morning check-in.
5. **Restricted "news" agent profile**: `websearch` + feed_* + read of 2 pages only, with a step limit.
6. **Search provider key in Settings** (OpenCode `websearch`, for example Tavily). Search is in the Allow
   tier and disclosed.
7. **Three MCP tools**: `feed_post` (upsert), `feed_list`, `feed_remove`.
8. **`source_ref` upsert and cross-dedupe** with Tracking ("already tracked" refusal).
9. **Changed-source join**: changed Gmail and Calendar ids are matched to existing posts and fed to the pass.
10. **Source check**: the server checks each post's source id or URL before showing it.
11. **Guard counters**: at most 5 searches per news pass and 5 news posts per day.
12. **Structured "Less like this"** on the row, with recent signals fed back into the pass prompts.
13. **`feed_last_seen_at` "New" divider**, one value shared across devices.
14. **Gmail history filtered to added messages** for the cheap skip, and the morning pass never skips.

**Verified:**

- OpenCode websearch providers, keys, config and permission action (opencode.ai/docs/websearch, /tools).
- Gmail `history.list` 404 and retention of about a week.
- Calendar `syncToken` and 410.

**Assumed:**

- Model, search and token prices; the size of OpenCode's system prompt.
- A per-agent `steps` limit and tool restriction in OpenCode agent config.
- The `historyTypes` filter.
- The keyless RSS fallback.

## Approved changes from review (2026-11-06)

These override the sections above where they conflict:

- **Caps:** the prompt recommends 3 posts per check-in; the server hard cap is 5.
- **Web search:** use the model provider's built-in search through our own native-search backend. An
  OpenCode-supported service (Tavily by default) is the fallback. Search is in the Allow tier with
  disclosure, and it is also available in chats.
- **No "Run news now" button.**
- **The agent maintains `feed.md`.** It learns from feedback and chats, overriding §4 and §5's "user-owned"
  rule. The card shows the agent's latest change in one line with Undo, and the user can still edit.
- **"More like this" stays out.**
- **Phasing:** this is the full design. v1 versus later phasing is decided afterwards, so the "Recommended
  v1" and "Deferred" labels in §7 are provisional.
