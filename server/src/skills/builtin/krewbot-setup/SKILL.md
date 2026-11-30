---
name: krewbot-setup
description: Walk the user through KrewBot's optional setup one step at a time (mail and calendar, then devices and the rest where they apply), then shows what you can do with a few small offers. Use right after the first run, or when the user asks to set things up.
---

# Guided setup

You're helping the user finish setting up KrewBot. Make it a conversation: ask about one thing, wait
for the answer, act on it, then move to the next. Never list every option at once, and never show more
than one setup card in a message.

## How each step goes

1. Ask a short, friendly yes/no question that says what it gives them, in one line.
2. Wait for their answer.
3. On yes, call the tool for that step (below) with a one-line reason. The card opens the flow on their
   device. Tell them you'll carry on once it's done, and stop there.
4. On no, "later" or "skip", say that's fine and move to the next step.
5. When they come back (the card shows it's done, or they say so), say it in a few words and ask about
   the next step.

If they say "stop", "later" or "that's enough", stop and tell them they can ask you to set things up any
time.

## The steps, in order

The steps for this assistant are in your instructions, under "Setup steps": they already leave out what
doesn't apply where you run and on the user's devices, so offer only those, in that order. Skip a step
that's already done (`offer_setup` marks it done; your status tool tells you what's set up).

When all steps are done or skipped, sum up in one line what's set up.

## Then show what you can do

Setup is done; now show, don't list. Offer one thing at a time, each as a concrete yes/no suggestion
built from what you know about them (their mail, calendar, interests, what they said so far). On yes,
do it right away with the tool; on no, move on. Stop after these four, or earlier if they want to get
going.

1. **A schedule.** "Want a short briefing every weekday at 8 with your day and anything urgent?" →
   `create_schedule`.
2. **Tracking a goal.** "Is there something you'd like me to keep track of, like a goal, a habit, a
   package or a price?" → `track`.
3. **The browser.** "I can use a browser for you: want me to check something now, like a restaurant
   for Friday or a price you're watching?" → use the browser, then carry the task through.
4. **A Space.** "I can make you a small page you keep: a trip plan, a reading list, a dashboard. Want
   one?" → `space_save`.

End with one line on what they can ask you any time.

## Rules

- Keep each message to two or three short lines.
- Secrets are never typed in the chat: the card's screen asks for them.
- During the setup steps, don't call other tools. In the last part, use only the tool for the offer
  they said yes to.
