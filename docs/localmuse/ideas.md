# Ideas (decided 2026-12-06)

Ideas are things the assistant offers to build or do for you: "I can turn your inbox into a plan for the day",
"I can add kickoff times to your Serie A Space". They answer the question new users have most: what can it do
for me? Modelled on Meta Muse's Ideas tab (studied on its Mac and iPhone apps, 2026-12-06).

**Stable since 2026-12-17.** Ideas is available to every assistant. The server ignores any old
`alpha.ideas` value. The daily model call still follows the morning check-in schedule.

## Decisions (owner, 2026-12-06)

1. **Two kinds of idea.** *Personal* ideas are written for you by a daily pass. The *catalog* is a short list
   that ships with the server: what KrewBot can do for anyone. Personal ideas come first; the catalog follows
   in sections.
2. **Personal ideas come from a daily pass**, right after the morning check-in (like the news pass,
   feed-design.md §2). No "run now".


## What you see

- **Where:** an **Ideas** page (lightbulb) after Feed: on the Mac's rail and iPad's sidebar, and on the iPhone a
  fifth tab, full screen like Muse's (Chat, Feed, Ideas, To-do, Library; 2026-12-08).
- **The list:** personal ideas first, with no heading; then the catalog in sections (Everyday, Mail and
  calendar, Spaces, On the web, On your Mac). Catalog ideas that need something you haven't set up (mail, a web
  search service, the browser, the Mac) aren't shown.
- **A row:** its emoji, a first-person title ("I can…", "Give me X, I'll…") in full, up to five lines under it, and a ⋯ menu
  (Mac) or a long press (iPhone) with **Let's do it**, **More like this** and **Not interested**. A started idea
  shows a ✓.
- **Tapping a row opens its preview** (a sheet): the title, the summary, **What's included** (its parts, each a
  Space, a schedule, a To-do, an email, a memory note or a one-off task, with a line about it; on the preview
  each part has a tick you can turn off), **How it works**, and **Let's do it**.
- **Let's do it** opens the main chat and sends "Let's do it: <title>" there, quoting the idea. The assistant
  gets the idea's instructions with it and starts. It goes through approvals like anything else (sending mail,
  paying, outside commands still ask).
- **More like this** says thanks; the next pass leans that way.
- **Not interested** removes the row and offers **Give feedback**: Not relevant, Too repetitive, Too specific,
  I don't like it, I just want to hide it, or a few words. The next pass reads them.

## In the first chat (2026-12-30)

- **What:** under the assistant's first greeting, "Or start with one of these:", three catalog ideas (emoji and title) and
  **More ideas**, which opens the Ideas page. Where the main chat is still empty they take the place of its suggestions.
- **Until when:** the person's first message in the main chat. The owner's devices only.
- **One tap starts one**, the same as Let's do it (`ideas.start`), without the preview: only ideas that ask first or only
  look things up are offered here.
- **Which:** the first three of `STARTERS` (catalog.ts) that work with what's set up and are still new. The server sends each
  one's place as `starter`; the last ones need nothing set up, so there are always three.
- An older server sends no `starter`: the app keeps its general suggestions in an empty chat and shows nothing under the
  greeting.

## Lifecycle

- A personal idea is **new** until you start it (**started**, ✓), dismiss it (**dismissed**) or it retires.
- **Retiring:** a personal idea retires at its `expiresAt` (if the pass set one: an idea about Thursday's flight
  expires after Thursday), 14 days after it was made, or the day after it was started. Retired and dismissed
  ideas stay in the database (the pass reads them so it doesn't repeat itself); they aren't listed.
- **Catalog ideas** never retire: started ones keep their ✓, dismissed ones aren't listed.
- At most **8** personal ideas are live; the pass adds at most **3** a day.

## The daily ideas pass

- **When:** once a day, after today's morning check-in has run (`checkIn.lastDay`), like the news pass, in its own
  slot (`ideas.lastDay`). It follows the check-in's on/off switch. It runs even without a search service.
- **How:** a hidden run on the fast model in the main chat's context, with SOUL.md and MEMORY.md as its system
  prompt (like the news pass).
- **What it reads (in its prompt, nothing fetched):** the current time; USER.md and NOW.md; the open To-do
  items; the last 20 Feed posts; the Spaces (names and titles); the live personal ideas and the last 30
  started, dismissed or retired ones with their feedback; which catalog ideas were started; what's set up (mail,
  calendar, search, browser, Mac).
- **Its tools:** only `idea_add`, `idea_retire` and `idea_list`. No mail, web, files, shell or browser: what it
  knows of your mail it knows through To-do and the Feed, which the check-in wrote. Step limit 10.
- **What it writes:** at most 3 new ideas, each grounded in something it read (a To-do, a Feed post, a Space, a
  memory line), in the user's language, first person, and doable with what's set up. It retires ideas that no
  longer fit. It writes none when nothing is worth proposing.

## Data

`ideas` table (migration): one row per personal idea, and one per catalog idea you've acted on (its id is the
catalog id, `catalog:<slug>`).

| Field | |
| --- | --- |
| `id` | `idea_…` or `catalog:<slug>` |
| `kind` | `personal` or `catalog` |
| `section` | catalog: its section title |
| `emoji` | one emoji |
| `title` | ≤ 100 chars, first person |
| `summary` | ≤ 240 chars, the line under the title |
| `howItWorks` | ≤ 400 chars |
| `parts` | 1–4 of `{kind: space|schedule|todo|email|memory|task, title ≤ 60, detail ≤ 120}` |
| `instructions` | ≤ 4000 chars, what the assistant does on Let's do it. **Never sent to the apps** |
| `basis` | ≤ 200 chars, what it's grounded in (shown nowhere; the pass and the logs read it) |
| `state` | `new`, `started`, `dismissed`, `retired` |
| `feedback` | `more`, or a dismissal reason: `not_relevant`, `repetitive`, `too_specific`, `dislike`, `hide` |
| `feedbackText` | ≤ 500 chars |
| `chatId`, `startedAt`, `expiresAt`, `createdAt`, `updatedAt` | |

The catalog lives in `server/src/ideas/catalog.ts` with the same fields (plus `needs`: what must be set up, and `needsAny`:
one of these is enough).

Three catalog ideas have rules of their own, in their instructions (2026-12-30):

- **Birthdays:** nothing is set up before the person has picked who matters from what the calendars show.
- **The next two ask before they set a reminder** or the weekly look at the mail: first the list, then one question. After
  a no only the list stays. That's what lets them start with one tap in the first chat.
- **Important documents:** a list of where each one is. Nothing is moved or shared (a copy made to
  read a file is deleted when the answer is finished), and no number of an ID, a tax or
  social security number is written on the page, in the chat or in memory.
- **Subscriptions:** from mail only, never a bank. One counts only with a receipt or welcome mail from the same address
  more than two weeks old (a trial: a day), since fake renewal mails are common; others are listed apart as "Is this yours?",
  outside the totals; no link or phone number from such a mail is passed on. Reminders are for
  yearly plans and trials, not monthly ones. It searches in the languages the mailbox shows and names them. The guided setup offers it once mail is connected.

## Protocol

Models: `Idea` = the table's fields except `instructions` and `basis`; `IdeaPart`.

| Method | Params | Result |
| --- | --- | --- |
| `ideas.list` | `{}` | `{ideas: Idea[]}`: live personal ideas (newest first), then the catalog in its order, without dismissed ones. |
| `ideas.start` | `{id, skipParts?: number[]}` | `{idea, chatId, message}`: sends "Let's do it: <title>" to the main chat (with `ideaId`), runs the turn with the idea's instructions (minus skipped parts), marks it started |
| `ideas.feedback` | `{id, feedback: "more"}` | `{idea}` |
| `ideas.dismiss` | `{id, reason?, text?}` | `{idea}`: dismisses; called again with a reason or text, it only records them |

Events: `idea.upserted {idea}`, `idea.deleted {ideaId}`. Messages get an optional `ideaId` (the app shows the
quoted idea above "Let's do it").

## Not now

Sharing an idea by link, featured collections, a "Reset ideas" setting, ideas inside Feed posts, running an idea
in place with live progress on its card.
