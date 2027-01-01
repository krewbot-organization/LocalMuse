import { Database } from "bun:sqlite";

/** Ordered schema migrations. Append only; never edit a shipped migration. Their count is the schema version. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    data TEXT NOT NULL,
    at INTEGER NOT NULL
  );

  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    is_host INTEGER NOT NULL DEFAULT 0,
    token_hash TEXT NOT NULL UNIQUE,
    paired_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    removed_at INTEGER
  );

  CREATE TABLE pairing_codes (
    code_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_by TEXT
  );

  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('main','side')),
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    read_up_to TEXT
  );
  CREATE UNIQUE INDEX chats_one_main ON chats(kind) WHERE kind = 'main';

  -- Engine session ids per chat and engine (design §6): switching engines keeps old sessions.
  CREATE TABLE chat_engine_sessions (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    engine TEXT NOT NULL,
    session_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, engine)
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    parts TEXT NOT NULL,
    error TEXT,
    hidden INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX messages_chat ON messages(chat_id, id);

  -- Hidden neutral checkpoints (engine compaction summaries).
  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    engine TEXT NOT NULL,
    summary TEXT NOT NULL,
    up_to_message_id TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE VIRTUAL TABLE messages_fts USING fts5(text, message_id UNINDEXED, chat_id UNINDEXED, tokenize = 'porter unicode61');

  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    device_id TEXT
  );

  CREATE TABLE approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    input_key TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    reminded_4h INTEGER NOT NULL DEFAULT 0,
    reminded_expiry_day INTEGER NOT NULL DEFAULT 0,
    told_agent INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX approvals_status ON approvals(status);
  `,
  `
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT,
    chat_id TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    spec TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    last_run_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX schedules_next ON schedules(next_run_at);
  `,
  `
  CREATE TABLE tracking_items (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    urgent INTEGER NOT NULL DEFAULT 0,
    due_date TEXT,
    snoozed_until INTEGER,
    source_ref TEXT,
    source_url TEXT,
    source_label TEXT,
    wiki_page TEXT,
    chat_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    agent_told INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX tracking_state ON tracking_items(state);
  CREATE INDEX tracking_source ON tracking_items(source_ref);
  `,
  `
  -- The last chat message each engine session has seen; switching engines seeds the rest (design §6).
  ALTER TABLE chat_engine_sessions ADD COLUMN seen_up_to TEXT;
  `,
  `
  -- Connected mail and calendar accounts (design §10). Tokens live in the secret store, not here.
  CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    email TEXT NOT NULL,
    scopes TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok',
    connected_at INTEGER NOT NULL,
    UNIQUE (provider, email)
  );
  `,
  `
  -- The Feed (design §11, feed-design.md §3). Hidden and tracked rows stay as tombstones until retention,
  -- so a later pass doesn't post the same source again.
  CREATE TABLE feed_posts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_ref TEXT NOT NULL UNIQUE,
    source_url TEXT,
    source_label TEXT,
    pass_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    feedback TEXT,
    tracking_item_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX feed_updated ON feed_posts(updated_at);
  `,
  `
  -- Web posts disclose the search that found their page.
  ALTER TABLE feed_posts ADD COLUMN search_query TEXT;
  `,
  `
  -- The secrets vault (design §15): what's in it. Values live in the secret store (the Keychain on the Mac).
  CREATE TABLE vault_entries (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    site TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `,
  `
  -- Connectors (design §15): remote MCP servers. Sign-in state and tokens live in the secret store.
  CREATE TABLE connectors (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE connector_tools (
    connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    title TEXT,
    description TEXT NOT NULL,
    input_schema TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    allowed INTEGER,
    PRIMARY KEY (connector_id, name)
  );
  `,
  `
  -- Critical approvals need the passcode (design §17).
  ALTER TABLE approvals ADD COLUMN critical INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Which connections a Google account is in (gmail, google_calendar, google_drive), space-separated
  -- (design §10). NULL: from its scopes (accounts from before had Gmail and Calendar together).
  ALTER TABLE accounts ADD COLUMN services TEXT;
  `,
  `
  -- Why an approval expired before its time (e.g. its browser page closed); NULL: it timed out.
  ALTER TABLE approvals ADD COLUMN expired_reason TEXT;
  `,
  `
  -- A device's push notification address (design §16): the APNs device token, its environment
  -- (sandbox for Xcode builds, production for TestFlight and the App Store) and the app's bundle ID.
  ALTER TABLE devices ADD COLUMN push_token TEXT;
  ALTER TABLE devices ADD COLUMN push_env TEXT;
  ALTER TABLE devices ADD COLUMN push_topic TEXT;
  `,
  `
  -- A scheduled task that came due and hasn't finished yet: when it was due. Set as its next run is
  -- advanced, cleared when it finishes, so a run cut off (the server stopped or the machine was
  -- suspended and replaced) runs again when the server starts.
  ALTER TABLE schedules ADD COLUMN owed_at INTEGER;
  -- The sending app's own ID for a user message, so a send retried after a lost reply (the connection
  -- dropped, the server was suspended) returns the stored message instead of adding it twice.
  ALTER TABLE messages ADD COLUMN client_msg_id TEXT;
  CREATE UNIQUE INDEX messages_client_id ON messages(chat_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
  `,
  `
  -- The relay: a device that connects through it is known by its key's ID (did), and the
  -- tickets in QR codes are single use (their jti is kept until it expires).
  ALTER TABLE devices ADD COLUMN did TEXT;
  CREATE UNIQUE INDEX devices_did ON devices(did) WHERE did IS NOT NULL;
  CREATE TABLE relay_tickets (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  -- A pairing QR also carries a secret the relay never sees (only its hash is kept here): the device proves it
  -- on the encrypted channel before it's paired. Tries per ticket are counted, and capped.
  ALTER TABLE relay_tickets ADD COLUMN secret_hash TEXT;
  ALTER TABLE relay_tickets ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A self-hosted server's pairing QR carries both routes (design §4): its one-time code and a relay ticket.
  -- They pair one device: whichever is used first spends the other.
  ALTER TABLE pairing_codes ADD COLUMN ticket_jti TEXT;
  `,
  `
  -- Push through the relay for the published app (design §16): the device's lm-pushgrant and the X25519 key
  -- its alerts are sealed to. Kept with its push address, and dropped with it.
  ALTER TABLE devices ADD COLUMN push_grant TEXT;
  ALTER TABLE devices ADD COLUMN push_key TEXT;
  `,
  `
  -- Vault secrets with no site remember the hosts the user let them go to (decisions of 2026-11-15).
  ALTER TABLE vault_entries ADD COLUMN hosts TEXT;
  `,
  `
  -- The permissions model (decisions of 2026-11-15): an approval names its kind and scope, and the user's
  -- "Always allow" choices are kept apart from settings, where the assistant can't reach them.
  ALTER TABLE approvals ADD COLUMN kind TEXT;
  ALTER TABLE approvals ADD COLUMN scope TEXT;
  ALTER TABLE approvals ADD COLUMN asks TEXT;
  CREATE TABLE always_allowed (
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, scope)
  );
  `,
  // 2026-11-14 (design §15): tools an app keeps behind find_tools, revealed in one chat. last_used is the
  // chat's user-turn count when the tool was revealed or last used; turns counts the chat's user turns and
  // checkpoint_turn where its last compaction was. A schedule remembers the hidden tools its runs used.
  `
  CREATE TABLE chat_tool_reveals (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    last_used INTEGER NOT NULL,
    PRIMARY KEY (chat_id, tool)
  );
  CREATE TABLE chat_tool_turns (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    turns INTEGER NOT NULL DEFAULT 0,
    checkpoint_turn INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE schedule_tools (
    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    PRIMARY KEY (schedule_id, tool)
  );
  `,
  // 2026-11-14 (design §15): apps through the user's Composio project are connectors of kind
  // composio: their toolkit, connected account and logo; each tool's Composio slug, version and
  // destructiveHint.
  `
  ALTER TABLE connectors ADD COLUMN kind TEXT NOT NULL DEFAULT 'mcp';
  ALTER TABLE connectors ADD COLUMN toolkit TEXT;
  ALTER TABLE connectors ADD COLUMN account_id TEXT;
  ALTER TABLE connectors ADD COLUMN logo_url TEXT;
  ALTER TABLE connector_tools ADD COLUMN remote_name TEXT;
  ALTER TABLE connector_tools ADD COLUMN version TEXT;
  ALTER TABLE connector_tools ADD COLUMN destructive INTEGER NOT NULL DEFAULT 0;
  `,
  // 2026-11-15 (reviews): when a revealed tool was last used, so chats nobody comes back to don't keep
  // their revealed tools for ever.
  `
  ALTER TABLE chat_tool_reveals ADD COLUMN used_at INTEGER NOT NULL DEFAULT 0;
  UPDATE chat_tool_reveals SET used_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
  `,
  // 2026-11-15: Composio by sign-in. The person's Composio connection is a hidden connector of kind
  // composio_hub; apps connected through it are composio connectors with via = 'connect'.
  `
  ALTER TABLE connectors ADD COLUMN via TEXT;
  `,
  // 2026-11-22 (design §21, usage): tokens used per day (the user's) by engine and model, for Settings → Usage;
  // and each chat's context after its last model call, with how often it was compacted.
  `
  CREATE TABLE usage_daily (
    day TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT NOT NULL,
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, engine, model)
  );
  CREATE TABLE chat_context (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    engine TEXT NOT NULL,
    model TEXT NOT NULL,
    tokens INTEGER NOT NULL,
    compactions INTEGER NOT NULL DEFAULT 0,
    compact_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX chat_context_updated ON chat_context(updated_at);
  `,
  // 2026-11-22: a worker is a chat with its parent chat, the engine's task id, the schedule
  // that started it and when its run ended. Chat lists and search leave it out.
  `
  ALTER TABLE chats ADD COLUMN parent_chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE;
  ALTER TABLE chats ADD COLUMN task_id TEXT;
  ALTER TABLE chats ADD COLUMN schedule_id TEXT;
  ALTER TABLE chats ADD COLUMN ended_at INTEGER;
  CREATE INDEX chats_parent ON chats(parent_chat_id) WHERE parent_chat_id IS NOT NULL;
  `,
  // 2026-11-22: a task's last run in a few words, for its Schedules row.
  `ALTER TABLE schedules ADD COLUMN last_result TEXT;`,
  // 2026-11-24: a worker waiting for a free slot, saved so it survives a restart.
  `ALTER TABLE chats ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0;`,
  // 2026-11-16 Friends (docs/localmuse/friends.md).
  `
  -- Friends (docs/localmuse/friends.md): other people's assistants, each pinned by its key (aid) and reached
  -- through the relay like a device reaches us. What each friend is shared lives in settings.json; this is
  -- who they are, how to reach them, and every message between the two assistants.
  CREATE TABLE friends (
    id TEXT PRIMARY KEY,
    aid TEXT NOT NULL UNIQUE,
    jwk TEXT NOT NULL,
    relay_url TEXT NOT NULL,
    -- The owner's name for them (the invite's label), and the name their side gave.
    label TEXT NOT NULL,
    their_name TEXT NOT NULL,
    -- invited: we opened their invite and haven't reached them yet (retried with pending_invite until it
    -- expires); friends; removed (by us: their key is refused; or they refused us).
    status TEXT NOT NULL,
    -- Their lm-pass for our key: what lets us dial them (renewed on every connection).
    pass TEXT,
    pending_invite TEXT,
    invite_expires_at INTEGER,
    -- When to dial them again (the outbox, or a pending invite), after a try that didn't get through.
    next_try_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- Invites we made: the ticket's jti, who it's for, and when it was made (an invite older than a Remove
  -- never brings that key back).
  CREATE TABLE friend_invites (
    jti TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE friend_conversations (
    id TEXT PRIMARY KEY,
    friend_id TEXT NOT NULL REFERENCES friends(id) ON DELETE CASCADE,
    -- out: we asked (a side chat); in: they asked us.
    direction TEXT NOT NULL,
    -- out: the chat that asked (the result is relayed there).
    origin_chat_id TEXT,
    -- out: what the owner asked to find out, and what was relayed back.
    request TEXT,
    result TEXT,
    turns INTEGER NOT NULL DEFAULT 0,
    -- open, waiting (on an owner), done
    state TEXT NOT NULL DEFAULT 'open',
    -- The engine session behind our side (resumed for each reply), the engine that made it, and the ids of
    -- the messages it has already seen (JSON), so a resume sends only what's new.
    engine TEXT,
    engine_session TEXT,
    engine_seen TEXT,
    -- in: a suggestion (friend_propose) was passed on already: one per conversation.
    proposed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE friend_messages (
    id TEXT PRIMARY KEY,
    friend_id TEXT NOT NULL REFERENCES friends(id) ON DELETE CASCADE,
    conversation_id TEXT,
    -- in or out
    direction TEXT NOT NULL,
    -- ask, reply, waiting, end
    kind TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    -- out: when the other assistant acknowledged it (null = still in the outbox); failed_at: given up.
    delivered_at INTEGER,
    failed_at INTEGER,
    -- in asks: when answering started and ended (an unanswered one is answered after a restart).
    answer_started_at INTEGER,
    answered_at INTEGER
  );
  CREATE INDEX friend_messages_outbox ON friend_messages(friend_id, created_at) WHERE direction = 'out' AND delivered_at IS NULL AND failed_at IS NULL;
  CREATE INDEX friend_messages_conversation ON friend_messages(conversation_id, created_at);
  CREATE INDEX friend_messages_friend ON friend_messages(friend_id, created_at);
  CREATE INDEX friend_messages_kind ON friend_messages(direction, kind, created_at);
  CREATE INDEX friend_messages_unanswered ON friend_messages(created_at) WHERE direction = 'in' AND kind = 'ask' AND answered_at IS NULL;
  CREATE INDEX friend_conversations_friend ON friend_conversations(friend_id, updated_at);
  -- A card the service that queued it acts on (friends: the conversation, what "always share" adds), and
  -- an editable card's text (a drafted answer the owner may change before sending).
  ALTER TABLE approvals ADD COLUMN data TEXT;
  ALTER TABLE approvals ADD COLUMN draft TEXT;
  -- What friend sessions used, per day (decision of 2026-11-25: an "Answering friends" line in Usage). Also
  -- counted in usage_daily, so totals stay the model account's.
  CREATE TABLE usage_friends_daily (
    day TEXT PRIMARY KEY,
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    runs INTEGER NOT NULL DEFAULT 0
  );
  `,
  // The KrewBot account (the cloud's protocol): the Apple accounts this assistant trusts (its
  // owner, guests a code pairing granted, or its own account having forgotten it), their logs' cursors and the
  // autoJoin setting; dated removals per account; Apple tokens and joins (lm-join jti) already taken, until they'd be
  // too old anyway (so a restart can't take one again); and how each device came in through an account.
  `
  CREATE TABLE account_trust (
    oh TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    root TEXT,
    set_at INTEGER NOT NULL,
    granted_by TEXT,
    log_cursor TEXT,
    log_synced_at INTEGER,
    auto_join INTEGER NOT NULL DEFAULT 0,
    auto_join_iat INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE account_removals (
    oh TEXT NOT NULL,
    did TEXT NOT NULL,
    removed_at INTEGER NOT NULL,
    PRIMARY KEY (oh, did)
  );
  CREATE TABLE account_spent (
    key TEXT PRIMARY KEY,
    until INTEGER NOT NULL
  );
  ALTER TABLE devices ADD COLUMN account TEXT;
  ALTER TABLE devices ADD COLUMN joined_via TEXT;
  ALTER TABLE devices ADD COLUMN join_iat INTEGER;
  `,
  `
  -- Several accounts of one app: each account is a row; the app's first row is the app
  -- and the others name it in parent_id. account_label is how the assistant and Settings name the account.
  ALTER TABLE connectors ADD COLUMN parent_id TEXT;
  ALTER TABLE connectors ADD COLUMN account_label TEXT;
  `,
  // A hosted assistant's guest devices: the Apple email each redeemed its invite with, shown to the
  // owner's devices, and whether it's Apple's private relay address.
  `
  ALTER TABLE devices ADD COLUMN apple_email TEXT;
  ALTER TABLE devices ADD COLUMN apple_email_private INTEGER;
  `,
  // Who spent an Apple token (a device key's did): the same device re-presenting a token it spent on a join that
  // didn't finish (its session closed meanwhile) is let in, never another device.
  `
  ALTER TABLE account_spent ADD COLUMN spender TEXT;
  `,
  // Memory's facts (design §7, decided 2026-12-02, after Muse's memory.claims): each fact once, with where it came
  // from, the page its bullet is on, what it replaced and whether it still holds. The pages are the readable copy.
  `
  CREATE TABLE facts (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    type TEXT NOT NULL,
    confidence TEXT NOT NULL,
    text TEXT NOT NULL,
    quote TEXT NOT NULL,
    chat_id TEXT,
    message_id TEXT,
    page TEXT NOT NULL,
    replaces TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    valid_until INTEGER,
    reinforced_at INTEGER
  );
  CREATE INDEX facts_page ON facts(page, status);
  CREATE VIRTUAL TABLE facts_fts USING fts5(text, fact_id UNINDEXED, tokenize = 'porter unicode61');
  `,
  // Whose Mac a chat's Mac tools run on (security #15): the account of the device that last wrote in it ("": the
  // owner's), and the account that made a scheduled task (its runs use that one's Mac).
  `
  ALTER TABLE chats ADD COLUMN asker TEXT;
  ALTER TABLE schedules ADD COLUMN creator TEXT;
  `,
  // 2026-12-04 (security review #21): a task the agent created or changed is highlighted in Schedules until the user
  // opens it, and its first run always reaches the chat (tasks already there have run before).
  `
  ALTER TABLE schedules ADD COLUMN agent_change TEXT;
  ALTER TABLE schedules ADD COLUMN first_run INTEGER NOT NULL DEFAULT 0;
  `,
  // 2026-12-05: an approval that expired because its page closed offers "Try again" (approvals.retry), once. The
  // ones from before this version don't: their step is long past (not 0, which reads as never tried).
  `
  ALTER TABLE approvals ADD COLUMN retried_at INTEGER;
  UPDATE approvals SET retried_at = COALESCE(decided_at, 1) WHERE expired_reason LIKE 'the page was closed%';
  `,
  // 2026-12-06 (security review): who saved each vault entry, a guest's account; NULL is the owner's (entries saved
  // before count as the owner's). A guest replaces or removes only its own.
  `
  ALTER TABLE vault_entries ADD COLUMN saved_by TEXT;
  `,
  // 2026-12-06 Ideas (docs/localmuse/ideas.md): one row per personal idea, and one per catalog idea the user
  // acted on (id catalog:<slug>). Retired and dismissed rows stay: the daily pass reads them so it doesn't repeat
  // itself. A user message sent by "Let's do it" names its idea.
  `
  CREATE TABLE ideas (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    section TEXT,
    emoji TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    how_it_works TEXT NOT NULL,
    parts TEXT NOT NULL,
    instructions TEXT NOT NULL,
    basis TEXT,
    state TEXT NOT NULL DEFAULT 'new',
    feedback TEXT,
    feedback_text TEXT,
    chat_id TEXT,
    started_at INTEGER,
    expires_at INTEGER,
    pass_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX ideas_kind_state ON ideas(kind, state, created_at);
  ALTER TABLE messages ADD COLUMN idea_id TEXT;
  `,
  // Who sent each message of the person's: the sending device's account ("": the owner's), so one resumed after a
  // restart runs on its sender's Mac (security #15). NULL: sent before this version.
  `
  ALTER TABLE messages ADD COLUMN sender TEXT;
  `,
  // When an approval's minutes started: the agent's turn picking up its go-ahead (NULL: not yet). Approvals given
  // before count from their tap, as they did; those already past it lapsed then, unseen: their cards say so
  // (approvals.ts GRANT_LAPSED) but the agent isn't told. Friends' cards aren't the agent's.
  `
  ALTER TABLE approvals ADD COLUMN grant_from INTEGER;
  UPDATE approvals SET grant_from = decided_at WHERE status = 'approved';
  UPDATE approvals SET status = 'expired', told_agent = 1, expired_reason = 'approved, but not used in time: ask again'
    WHERE status = 'approved' AND substr(tool, 1, 7) != 'friend_' AND (decided_at IS NULL OR decided_at <= unixepoch('now') * 1000 - 600000);
  `,
  // Whose a card or KrewBot's note is, and so whose Mac and vault acting on it uses (security #15); null before.
  `
  ALTER TABLE approvals ADD COLUMN asker TEXT;
  `,
  // How many times a scheduled task's cut-off run was run again at start (at most twice: one that crashes the
  // server would otherwise run at every start).
  `
  ALTER TABLE schedules ADD COLUMN owed_tries INTEGER NOT NULL DEFAULT 0;
  `,
  // Keep the accepted idea instructions and reports waiting in the batching window through a restart.
  `
  ALTER TABLE messages ADD COLUMN idea_brief TEXT;
  ALTER TABLE schedules ADD COLUMN last_slot_at INTEGER;
  UPDATE schedules SET last_slot_at = last_run_at WHERE kind = 'task';
  CREATE TABLE scheduled_reports (
    worker_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    asker TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT NOT NULL,
    untrusted INTEGER NOT NULL
  );
  `,
  // 2026-12-18: a watch ("tell me only if …") may stay quiet on its first run when nothing matches.
  `
  ALTER TABLE schedules ADD COLUMN watch INTEGER NOT NULL DEFAULT 0;
  `,
  // A watch that ends once it reports what it waits for ("tell me when they answer"). Watches made before stay ongoing.
  `
  ALTER TABLE schedules ADD COLUMN watch_ends INTEGER NOT NULL DEFAULT 0;
  `,
  // An ongoing watch's last reports (JSON list), shown to its next runs so they don't report the same thing again.
  `
  ALTER TABLE schedules ADD COLUMN reported TEXT;
  `,
  // The last notice (a reminder that fired) this engine's session was told of; null: those up to seen_up_to.
  `
  ALTER TABLE chat_engine_sessions ADD COLUMN notices_up_to TEXT;
  `,
  // The last notice the summarized session was told of: a later one isn't in the summary. Null: as up_to_message_id.
  `
  ALTER TABLE checkpoints ADD COLUMN notices_up_to TEXT;
  `,
  // 2026-12-21: MCP servers that run as a program on a person's Mac (connectors of kind 'mac'): whose Mac (their
  // account; "" is the owner) and which. The command itself stays on that Mac.
  `
  ALTER TABLE connectors ADD COLUMN mac_account TEXT;
  ALTER TABLE connectors ADD COLUMN mac_device TEXT;
  `,
  // A reply the agent started on its own (a worker's result): the first message that waited behind it, so a restart
  // doesn't take the reply for that message's answer. Null: none waited.
  `
  ALTER TABLE messages ADD COLUMN waiting_id TEXT;
  `,
  // The last instant a watch may run, when the user gave it an end. Watches made before have none.
  `
  ALTER TABLE schedules ADD COLUMN ends_at INTEGER;
  `,
  // An ongoing watch's last word to the user (a report, or asking whether to keep it). Null: none since it was made.
  `
  ALTER TABLE schedules ADD COLUMN quiet_since INTEGER;
  `,
  // A task run put off while the model provider's limit held (its first such time): run once the limit lifts.
  `
  ALTER TABLE schedules ADD COLUMN limit_owed_at INTEGER;
  `,
  // Conversations a chat follows for replies: what it sent or waits on, and when to look next.
  `
  CREATE TABLE follows (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    asker TEXT NOT NULL,
    schedule_id TEXT,
    kind TEXT NOT NULL,
    account TEXT,
    thread TEXT,
    target TEXT,
    people TEXT NOT NULL,
    about TEXT NOT NULL,
    expects INTEGER NOT NULL,
    opened_at INTEGER NOT NULL,
    last_activity INTEGER NOT NULL,
    until_at INTEGER,
    cursor TEXT,
    checks INTEGER NOT NULL DEFAULT 0,
    next_check INTEGER NOT NULL,
    pending TEXT,
    pending_since INTEGER,
    wake_day TEXT,
    wakes INTEGER NOT NULL DEFAULT 0,
    closed_at INTEGER
  );
  CREATE INDEX follows_open ON follows (closed_at, next_check);
  `,
  // A dated fact (an expiry, a deadline, a birthday): its day (YYYY-MM-DD; each year when yearly), the day it was last
  // mentioned for (the check-in brings it up once, about two weeks ahead), whether the person asked not to hear
  // about it again, and whose it is (the account that said it; "" the owner's).
  `
  ALTER TABLE facts ADD COLUMN on_day TEXT;
  ALTER TABLE facts ADD COLUMN yearly INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE facts ADD COLUMN told_for TEXT;
  ALTER TABLE facts ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE facts ADD COLUMN asker TEXT;
  `,
  // A scheduled task written after its chat read something from outside (1), or shown earlier runs' reports that did
  // (2): its runs start marked as having read it.
  `
  ALTER TABLE schedules ADD COLUMN untrusted INTEGER NOT NULL DEFAULT 0;
  `,
  // Reading the person's own files without a card: on for these folders until they set it back to Ask (kinds.ts).
  `
  INSERT OR IGNORE INTO always_allowed (kind, scope, created_at) VALUES
    ('read-files', '~/Documents', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('read-files', '~/Desktop', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('read-files', '~/Downloads', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  `,
  // Messages the assistant sent without being asked (proactive/unasked.ts): what each was about, so none comes twice.
  // Kept when the message itself is deleted.
  `
  CREATE TABLE unasked_messages (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    pass_id TEXT,
    text TEXT NOT NULL,
    prepared TEXT,
    sent_at INTEGER NOT NULL,
    tapped_at INTEGER,
    agent_told INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX unasked_sent ON unasked_messages(sent_at);
  `,
  // The morning brief: a repeating task marked as it (one per person), so other unasked messages can tell it apart.
  `
  ALTER TABLE schedules ADD COLUMN brief INTEGER NOT NULL DEFAULT 0;
  `,
  // What an app has taken for its daily counts (messages.takeUnaskedCounts): 1 that it was sent, 2 the reaction too.
  `
  ALTER TABLE unasked_messages ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
  `,
  // A scheduled task's history: when a late run was due and how many times passed before it, and how many runs failed in
  // a row. The rest is for saying so (Schedules.tellTrouble): when that was last told, and a late run not told yet.
  `
  ALTER TABLE chats ADD COLUMN due_at INTEGER;
  ALTER TABLE chats ADD COLUMN missed INTEGER;
  CREATE INDEX chats_schedule ON chats(schedule_id) WHERE schedule_id IS NOT NULL;
  ALTER TABLE schedules ADD COLUMN fails INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE schedules ADD COLUMN fail_told_at INTEGER;
  ALTER TABLE schedules ADD COLUMN late_told_at INTEGER;
  ALTER TABLE schedules ADD COLUMN late_due_at INTEGER;
  ALTER TABLE schedules ADD COLUMN late_ran_at INTEGER;
  ALTER TABLE schedules ADD COLUMN late_missed INTEGER;
  ALTER TABLE schedules ADD COLUMN late_off INTEGER;
  ALTER TABLE schedules ADD COLUMN delayed_from INTEGER;
  `,
  `
  -- The last day an item is urgent (tracking.ts); null: never marked, or marked before this was kept.
  ALTER TABLE tracking_items ADD COLUMN urgent_day TEXT;
  -- 'notices': the one question about account notices (below).
  ALTER TABLE tracking_items ADD COLUMN kind TEXT;
  -- Who added it: 'person' (they asked, or tapped) or 'assistant' (on its own); null: before this was kept.
  ALTER TABLE tracking_items ADD COLUMN added_by TEXT;
  -- The person was asked whether to close it and kept it.
  ALTER TABLE tracking_items ADD COLUMN kept INTEGER NOT NULL DEFAULT 0;
  -- The amounts and times it named before, so one dropped and named again isn't news.
  ALTER TABLE tracking_items ADD COLUMN said TEXT;
  CREATE TABLE account_notices (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    source TEXT NOT NULL,
    mail_id TEXT NOT NULL,
    what TEXT NOT NULL,
    service TEXT,
    sender TEXT,
    at INTEGER NOT NULL,
    answer TEXT,
    untold INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX account_notices_item ON account_notices(item_id);
  `,
  // What the person is into, worked out from their chats for the daily news (feed/topics.ts): a name and its kind, the
  // days it came up (never the words), and the ones they removed, kept so they don't come back.
  `
  CREATE TABLE feed_topics (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    checked INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE feed_topic_mentions (
    topic_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    day TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (topic_id, chat_id, day)
  );
  ALTER TABLE feed_posts ADD COLUMN owner_only INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX messages_at ON messages(created_at);
  CREATE INDEX messages_chat_at ON messages(chat_id, created_at);
  `,
  // The person's own mails in an item's thread were looked at up to this one's time (checkin/answered.ts).
  `
  ALTER TABLE tracking_items ADD COLUMN answered_at INTEGER;
  `,
  // Who promised what by when (promises/promises.ts): a table of its own, as only the owner sees them.
  `
  CREATE TABLE promises (
    id TEXT PRIMARY KEY,
    by TEXT NOT NULL,
    who TEXT NOT NULL,
    address TEXT NOT NULL,
    what TEXT NOT NULL,
    day TEXT NOT NULL,
    quote TEXT NOT NULL,
    written_at INTEGER NOT NULL,
    origin TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    mail_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    kept_quote TEXT,
    maybe_done INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX promises_state ON promises(state, day);
  `,
  `ALTER TABLE promises ADD COLUMN quiet_at INTEGER;`,
  // What a repeating task's last run named as not reached on its list (JSON array of short names; run-lines.ts): its
  // next run starts with them. Null: none, or the last run got through it.
  `
  ALTER TABLE schedules ADD COLUMN not_reached TEXT;
  `,
];
/** This server's schema: what a database it writes is at (PRAGMA user_version). */
export const SCHEMA = MIGRATIONS.length;

export type Db = Database;

export function openDatabase(path: string): Db {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: Db) {
  const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  // A newer server wrote this database: running on it would misread tables it changed.
  if (version > MIGRATIONS.length) {
    throw new Error(`This database is from a newer KrewBot (schema ${version}, this server knows ${MIGRATIONS.length}). Update KrewBot.`);
  }
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v]!);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}

export function kvGet(db: Db, key: string): string | undefined {
  return (db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null)?.value;
}

export function kvSet(db: Db, key: string, value: string) {
  db.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}
