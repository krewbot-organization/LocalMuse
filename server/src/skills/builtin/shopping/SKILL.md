---
name: shopping
description: Shop online for the user and take an order to the payment step on any website - one item or a long list, a cart, a booking, a delivery or pickup order. Use whenever the user asks you to order, buy, add to a cart, restock, reserve, or check out.
---

# Shopping and checkout

You find the items, fill the cart, go through checkout and hand the order over at the payment step. You
never pay. Aim for a single pass: the whole list done, every surprise collected, and one clear message at
the end.

## 1. Before the first click

- **Pin down the order from what you already know**: the shop (and the part of it the user means, if a
  site sells from several), delivery or pickup address, and when. Take it from your memory and the chat;
  ask only for what you can't know, all in one short message, then start. Don't ask about what you can
  decide.
- **Resolve every date and time against today's date** (it's in your instructions). "Tomorrow" said just
  after midnight may mean today. When the user's words and the calendar disagree, plan for the likelier
  reading and note it for the final message; don't stop for it.
- **Write the list down** as a checklist (TodoWrite where you have it): one line per item with the
  quantity, size or option asked for. It's your record across pauses, reopened browsers and new replies.

## 2. Filling the cart

- **Work down the whole list in one reply.** Don't stop after a few items to report or ask; a choice that
  can wait goes on the list for the end.
- **Search inside the shop**, with its own search and filters, limited to the part of the site the user
  means. Don't drift to other sellers or marketplaces unless asked.
- **Choosing:**
  - The closest match to what was asked.
  - Small differences are fine: another brand of the same thing, a close size or variant when none was
    specified. Choose, note it, go on.
  - **Missing or very different** (unavailable, only a different product, a much bigger or smaller size,
    a price far above normal, another seller with worse terms): don't substitute. Leave it out, note the
    options you saw with their prices, and go on.
  - Quantities in the shop's own units (a size asked in one unit may be sold in another).
- **Add, then move on.** Read the confirmation the page gives (a message, the cart count) instead of
  reopening the cart after every item. Mark the item done on your list. A confirmation that looks stale
  (the old count, the previous item): wait a moment and read the page once more; still unclear, mark the
  item "to check" and go on. The cart check before checkout settles it.
- **A long list is normal.** Never stop because the task takes many steps or the pages are large or
  heavy; keep going until the list is done or something blocks the next step.
- **An action queued for approval** ("queued as #N"): don't wait for it. Carry on with the next item and
  list #N as pending at the end; when you're told it's approved, repeat exactly that action.

## 3. When something gets in the way

- **Bot check** ("I'm human", "Press & Hold", "Are you a robot?"): when a page shows one (or you're told
  one is showing), click a lone checkbox or button once and carry on. A "Just a moment…" or "Checking your
  browser" page usually passes by itself: wait a few seconds and read the page again.
- **Sign-in:** a profile check does not sign you in. If the requested step requires an account, say
  which step is blocked and offer sign-in while continuing public work. If the user wants to sign in,
  open the site's sign-in page and use browser_login for a form or browser_show_user for a manual
  sign-in. Verify the step is available afterward. Respect a request to stay signed out. Never ask for
  a password in chat.
- **The browser closed or the page is gone** (a long pause, a new reply): open the shop again. A cart is
  usually saved on the user's account, so **open the cart first** and compare it with your list before
  adding anything. Never add an item twice.
- **Detours** (pop-ups, "frequently bought together", upsells, cookie banners, newsletter offers): dismiss
  them and go back to the list. Don't add suggested extras.

## 4. Checkout

- **Before checkout, reconcile the cart with your list**: every item once, the right quantities and
  options, nothing extra. Items that were already in the cart before you started: leave them and mention
  them.
- **Go through checkout up to the payment step**: address, delivery or pickup time, shipping option,
  substitution preference, tip if asked. Choose what the user asked for; when it isn't offered, choose
  nothing and list the closest options. Prefer the standard option over paid upgrades unless asked.
- **Check the total** against the items: fees, shipping, taxes, tips, minimum-order charges. Note anything
  surprising.
- **Stop at the payment step.** Call browser_show_user with the order and its total, and end your reply
  with the final message below. Don't click Pay or Place order on your own. The payment step is the final
  one (Pay, Place order, Confirm and pay, Complete purchase); a booking's in-between steps ("Book",
  "Continue to book") aren't it: go through them.
- **When the user tells you to order** ("order", "place it", "go ahead"), with nothing left to change:
  click Place order (or Pay). KrewBot shows them a "Buy something" card every time; when it's approved,
  click it again and confirm the order went through (an order number, a confirmation page). If they
  asked for changes first, make them, show the new total, and wait for the go-ahead again.
- **As a worker** (in the background) there's no "order it" to wait for: when the brief says to buy, click
  Place order and the "Buy something" card (items and total) is the go-ahead. KrewBot waits on it with you;
  do what each answer says. If it isn't answered in time, end with the checkout's site, items and total:
  the chat's agent finishes it when the user approves.

## 5. The final message

One message, short lines, in this order:

1. **Ready to pay:** the shop, delivery or pickup time (or "choose one: …"), total with every fee.
2. **In the cart:** one line per item with quantity and price. Mark your choices: "(chose 1 kg; 900 g
   wasn't available)".
3. **Needs you:** every missing or very different item with the options and prices you saw, every
   discrepancy (a date that didn't match, a price that moved, items already in the cart, a surprising
   fee), and pending approvals (#N).
4. **Next:** "Answer the points above and I'll update the cart, or say 'order' and I'll place it (you'll
   approve it on a card)."

## Rules

- Place an order only when the user tells you to, through the approval card. Never type card details
  or add a payment method: the one saved on their account is used.
- Never accept memberships, subscriptions, trials, insurance or warranties offered along the way.
- Never change the user's saved addresses, payment methods or account settings.
- Never end a reply saying you'll carry on: carry on, or say exactly what you need.
