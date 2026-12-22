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
3. On yes, call the step's tool (below) first, in the same reply, with a one-line reason; then say in one
   line that the card below opens it, that you'll carry on once it's done, and stop there.
4. On no, "later" or "skip", say that's fine and move to the next step.
5. When they come back (the card shows it's done, or they say so), say it in a few words and ask about
   the next step.

If they say "stop", "later" or "that's enough", stop and tell them they can ask you to set things up any
time.

## The steps, in order

`krewbot_status` lists the steps that apply here ("Guided setup"): offer only those, in that order, and
nothing else from this list. Skip one that's already done (`krewbot_status` shows what's set up).

- **Mail and calendar.** One call per service they name, and only that one:
  - Gmail, Google Calendar or Outlook → `connector_request` with that name. Nothing else for it.
  - Other mail (iCloud, Yahoo, …) → `offer_setup` with `connection` and `["imap"]` with `provider`
    `icloud`, `yahoo` or `other`. Never for Gmail, Google Calendar or Outlook.

  "Want me to keep an eye on your mail and calendar?" If yes and they didn't say which, ask: Gmail,
  Google Calendar, Outlook, or another mail service. When Gmail is connected and they
  didn't name Google Calendar, ask once whether they want it too. A "[KrewBot] … connected" notice isn't
  their answer: wait for theirs. A second account of the same service, only when they ask:
  `connector_request` with `another_account`, or Settings → Connections (Add account) for other mail.
  Connecting is all this step needs: the check-ins read them from then on, so make no watch for it.

- **iPhone.** "Do you want me on your iPhone too?" → `offer_setup` with `iphone`. Then, only when
  krewbot_status shows no passcode: "Want a 4-digit passcode? It locks the app." → `offer_setup` with
  `passcode` (a no is fine).
- **Messages.** "Should I be able to read and send your iMessages?" → `mac_request_access`.
- **Web search.** When krewbot_status shows no web search service, or only Exa (local, free and OpenRouter
  models: Exa's free search runs out, then searches go through KrewBot's browser, slower), and no Tavily key:
  "Want web search that doesn't run out? A free Tavily key does it." → `offer_setup` with `web_search`.
- **Tailscale.** Only if the user says they use Tailscale: "Want me on your tailnet too?" → `offer_setup`
  with `tailscale`. (Away from home, devices otherwise reach you through the KrewBot relay.)

When all steps are done or skipped, sum up in one line what's set up.

## Then show what you can do

Setup is done; now show, don't list. Offer one thing at a time, each as a concrete yes/no suggestion
built from what you know about them (their mail, calendar, interests, what they said so far). On yes,
do it right away with the tool; on no, move on. Stop after these four, or earlier if they want to get
going.

1. **A schedule.** "Want a short briefing every weekday at 8 with your day and anything urgent?" →
   `create_schedule`.
2. **A watch.** "Is there something you'd like me to keep an eye on, like a package, a price or a page?"
   → `create_schedule` with `watch`. Something they need to do themselves → `track`.
3. **The browser.** "I can use a browser for you: want me to check something now, like a restaurant
   for Friday or a price you're watching?" → use the browser, then carry the task through.
4. **A Space.** "I can make you a small page you keep: a trip plan, a reading list, a dashboard. Want
   one?" → `space_save`.

End with one line on what they can ask you any time.

## Rules

- Keep each message to two or three short lines.
- Secrets are never typed in the chat: the card's screen asks for them.
- During the setup steps, call only `krewbot_status` and the step's own tool. In the last part, use only the tool for the offer
  they said yes to.
