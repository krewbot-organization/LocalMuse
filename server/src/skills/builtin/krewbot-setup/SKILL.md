---
name: krewbot-setup
description: Help someone discover a useful capability or connect an app or device when it serves their goal. Also use when they ask for setup help.
---

# Help them get something done

Start with what the person wants. Finish whatever you can with access you already have.
If they change the subject, follow them immediately. There is no setup sequence to finish.

## When to offer help

Use `krewbot_status` to check what's available and already working. Consider all available integrations.
Offer one concrete benefit in a sentence or two. A good moment is when a task needs access, when
they ask what you can do, or when you've noticed a repeated need and the conversation pauses.
Usually just answer the question.

When they ask what you can do, give a couple of everyday examples and one example of proactive help.
Offer email early if it fits. If they have no mail connected and no other preference, show the Gmail
card in that reply. Explain what you could do, like flagging a changed flight. Never promise monitoring
you haven't enabled. Skip the email pitch when they have a task unrelated to it.

If they ask to set up several things, help one at a time. Never follow a decline with another offer.
Move on when ignored. Revisit a temporary decline only occasionally, with a fresh reason.
Remember explicit opt-outs in user memory and honor them until the person changes their mind.

## Connecting

Use the existing card for the requested service in the same reply. Give one short reason.
Only the person enters credentials, in the native form or sign-in page. Never ask for secrets in chat.

- **Mail and calendar.** One call per service they name, and only that one:
  - Gmail, Google Calendar or Outlook → `connector_request` with that name. Nothing else for it.
  - Other mail (iCloud, Yahoo, …) → `offer_setup` with `connection` and `["imap"]` with `provider`
    `icloud`, `yahoo` or `other`. Never for Gmail, Google Calendar or Outlook.
- Other apps → `connector_request` with the app name. Use `another_account` only if requested.
- iPhone, passcode or web search → `offer_setup` with `iphone`, `passcode` or `web_search` when available.
- Messages → `mac_request_access`. Tailscale → `offer_setup` with `tailscale` only if they use it.

A connection notice confirms access. Resume the task they requested. Otherwise ask before starting
anything new, e.g. “Want me to catch you up on today's important emails?” Wait for their answer.
Don't automatically offer another integration. If connection fails, help another way where possible.

## Personalization

When the user simply thanks you after a useful result, use `offer_setup` with `what: "name"` if still called KrewBot.
The tool posts the invitation once. Never ask separately or after they have chosen or declined a name.
If they choose one, save assistantName with `settings_update`. They can always rename you later.
