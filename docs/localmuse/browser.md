# Browser access and sign-in

A public lookup should still work when the user has never connected a browser.
KrewBot distinguishes opening a page, asking for account access and approving an action.
A successful sign-in alone grants no permission to submit a purchase.

Use the simplest tool that can answer the request. Search or fetch a public page
when that suffices. Open a browser for an interactive step or a page requiring sign-in.

## When to ask

| Situation                                            | Behavior                                                                                                                                                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public navigation in KrewBot's own Mac browser       | Use existing choices. Optional profile discovery never holds up this visit. A user who skipped it can keep browsing.                                                                                        |
| The user explicitly selected their own Chrome        | That engine needs its own setup and may need a profile choice. Show the missing requirements together. See [the engine details](design.md#14-browser).                                                      |
| A page needs authentication                          | When the assistant invokes the login tool, it checks the form. A saved login takes its usual path. A confirmed login form without one can trigger site-specific discovery. A sign-up form goes to the user. |
| The user allows discovery                            | Offer matching profiles for the site, or let the user sign in directly. A candidate is a hint. The site can still require sign-in.                                                                          |
| A Mac permission is missing                          | Use the same permission guide as Settings. Show the latest confirmed state. Opening Settings alone proves nothing about the result. The phone directs the user to the Mac.                                  |
| The user declines or the worker stops during a check | Recheck the request before showing results. A late completion must not bring a dismissed card back.                                                                                                         |

The default path depends on the assistant reaching the login tool. Opening a page
does not by itself establish that authentication is required. Public search and
sensitive queries follow [the search policy](permissions.md#public-research).

## One decision across surfaces

Chat and Settings can present the same operation. Reserve its request ID while an
answer is in flight on a device and allow retry after failure. The server arbitrates
between devices. Concurrent login requests share the discovery prompt. The user's
choice about discovery is distinct from permission to use a particular site login.
A remembered choice applies within its recorded scope.

## Where the live card belongs

An open page has one full-size preview. A worker's preview stays by the reply
that launched it, including after the worker finishes. An explicit later use of
the same browser moves its card to that reply. Launching another worker, handing
back a page or refreshing its picture leaves the card in place.

Show the acknowledgment, then the preview, then the answer. A worker can
finish before the answer arrives. Keep its preview below text that began
while that worker was running, even after closing the page or reloading.
A lone text beginning at or after completion stays below the preview.
Use server milliseconds on the text and its owning worker in
[MessageView.placeCards](../../apps/LocalMuseCore/Sources/LocalMuseUI/ChatView.swift).
The last visible line alone cannot distinguish these cases. For older history
without timing, prefer the answer-last layout once work ends. A direct lookup
does not inherit timing from another worker. Treat its only line as provisional
while streaming. If it ends without another step or text, move the page
above this sole answer. When the same page is used
again after the line, put the preview below that line even if the later
action is folded. Ignore unrelated steps.

The client matches the owning worker's start time to its launch reply. For pages
shared with the parent chat, the server supplies a stable opening time. Older
servers have only the last use time, so only a single running worker can
supersede an earlier direct reference on those servers. If multiple workers
could own a shared page, show the live preview without a worker label and
omit the worker snapshot on close. A direct chat page also gets no worker
snapshot. Folded steps and whitespace after an answer never move the card
below it. If the origin is outside loaded history,
keep the page reachable before the trailing assistant reply so the answer stays
last. See the [placement model](../../verification/models/browser_placement.py)
and [chat tests](../../apps/LocalMuseCore/Tests/LocalMuseCoreTests/UILogicTests.swift).

## Returning a page

A user can hand back a page explicitly or through an accepted message. A failed
send leaves control with the user. Returning control lets the owning worker continue.
It does not approve a pending action. If a checkout page is lost, another attempt
requires fresh permission. Blank and browser error pages are excluded from previews.

## Evidence

[Request ordering](../../verification/models/requests.py) and
[shared page ownership](../../verification/models/shared_page.py) model competing events.
[Site login tests](../../server/test/unit/site-logins.test.ts) exercise concurrent visits
and dismissal. [Chrome setup tests](../../server/test/unit/chrome-setup.test.ts) cover
the permission guide. Inspect the live view separately because these models cannot
establish what the user sees.

## Following up on a worker's page

A finished interactive worker cannot answer a new request. After normal turn cleanup,
[the server](../../server/src/browser/browsers.ts) hands its retained page to the
originating chat. Reopening could lose a form or checkout. The same requester can
use browser_list, take a fresh snapshot and continue or close the tab. The worker's
report alone does not close it. Idle expiry still applies. An unanswered worker
question keeps the worker in control. An ordinary browser card offers a view and
allows the worker to finish so the parent can handle replies without forwarding
private messages. Takeover, bot checks, sign-up requests and pending approvals
still pause the worker. A canceled purchase stays canceled.

See the [ownership model](../../verification/models/browser_owner.py),
[engine tests](../../server/test/e2e/worker-question.test.ts) and
[checkout tests](../../server/test/e2e/browser.test.ts).

## Cart and checkout

A store or cart can display a subtotal on the button that opens checkout.
[Browser actions](../../server/src/browser/actions.ts) recognize a priced checkout
label on a same-origin checkout link from a cart or store before payment,
including the DoorDash cart drawer on home, search, tabs and store pages. A price alone would ask too
early. Skipping every checkout label could miss a final purchase. Payment frames,
form submissions with a priced checkout label, payment language and final review
stay protected. The final action still requires its own approval. A changed
button total invalidates the match.

[Navigation](../../server/src/mcp/tools/browser.ts) can return to an exact checkout
URL from the same tab's same-origin history. A changed private query, a different
origin or missing history still goes through privacy review. See the
[model](../../verification/models/checkout_navigation.py) and
[Chromium replay](../../server/test/e2e/checkout-navigation.test.ts).

## Replying to a browser card

A person can reply without opening the live view. A private note points the agent back
to the shown tab for a fresh snapshot. Only the same requester in that chat can resume
it this way. Taking control and bot checks keep their separate handback rules.

Never ask for sign-in codes in chat. If the person volunteers one for an unambiguous
sign-in they initiated, use it once on that site and tab. A reply alone never fills a
field or authorizes payment. Ask for clarification when the destination is unclear.
See [browser tests](../../server/test/e2e/browser.test.ts) and
[access tests](../../server/test/unit/browser-limits.test.ts).
