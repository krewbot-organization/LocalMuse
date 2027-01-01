// Mail and calendar accounts over IMAP/SMTP and CalDAV (decisions of 2026-11-08): a preset (iCloud,
// Yahoo) or the user's own servers, and an app-specific password. The servers are in the
// database; the password is in the secret store. Connecting checks the login first.
import { newId } from "../core/ids.ts";
import type { EventHub } from "../core/events.ts";
import { RpcError } from "../core/errors.ts";
import { kvGet, kvSet, type Db } from "../db/database.ts";
import type { Account } from "../protocol/models.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { CalDavCalendar } from "./caldav-calendar.ts";
import { fileTexts } from "./mail-files.ts";
import { ImapMail, MailCheckError } from "./imap-mail.ts";
import { presetFor, PRESETS, unencryptedServers, type PresetId, type ServerConfig } from "./presets.ts";
import type { AccountProvider, CalendarEvent } from "./types.ts";

interface Row {
  id: string;
  provider: string;
  email: string;
  status: string;
  connected_at: number;
}

interface Stored {
  imapUsername?: string;
  username: string;
  servers: ServerConfig;
}

const passwordKey = (id: string) => `MAIL_PASSWORD.${id}`;
const serversKey = (id: string) => `mail.servers.${id}`;

export interface ConnectMail {
  email: string;
  password: string;
  /** A provider with known servers; without one, `servers` is required. */
  preset?: PresetId;
  servers?: ServerConfig;
  /** Defaults to the email address. */
  username?: string;
}

export class MailAccounts {
  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
    private readonly secrets: SecretStore,
    private readonly now: () => number = Date.now,
  ) {}

  list(): Account[] {
    return (this.db.query("SELECT * FROM accounts WHERE provider = 'imap' ORDER BY connected_at").all() as Row[]).map((r) => ({
      id: r.id,
      provider: "imap" as const,
      email: r.email,
      status: r.status as Account["status"],
      connectedAt: r.connected_at,
      services: ["imap" as const],
    }));
  }

  has(id: string): boolean {
    return this.list().some((a) => a.id === id);
  }

  async connect(input: ConnectMail): Promise<Account> {
    const email = input.email.trim().toLowerCase();
    const servers = this.serversFor(email, input);
    if (!servers) throw RpcError.invalidParams("Pick a provider or give the servers");
    const unencrypted = unencryptedServers(servers);
    if (unencrypted) throw RpcError.invalidParams(unencrypted);
    // The published iPhone app may send a hidden username from the Other provider form.
    const explicit = input.preset === "icloud" ? undefined : input.username?.trim();
    const stored: Stored = { username: explicit || email, servers };
    const apple = presetFor(email) === "icloud";
    if (input.preset === "icloud" && /@(gmail|googlemail)\.com$/.test(email))
      throw RpcError.invalidParams(
        "For iCloud Mail, enter your iCloud mailbox address. Your Apple Account sign-in can be a different address.",
      );
    const password = apple ? input.password.trim() : input.password;
    if (apple && !password) throw RpcError.invalidParams("Enter an app-specific password for iCloud Mail.");
    // Apple documents the mailbox name for IMAP and the full address for SMTP.
    // Only try the second form after an explicit login refusal on the built-in preset.
    if (apple && !explicit && /^[^@]+@[^@]+$/.test(email)) stored.imapUsername = email.slice(0, email.indexOf("@"));
    for (;;) {
      try {
        await new ImapMail({ email, ...stored, password }).verify();
        break;
      } catch (err) {
        if (!(err instanceof MailCheckError)) throw err;
        if (err.rejected && stored.imapUsername) {
          delete stored.imapUsername;
          continue;
        }
        if (err.rejected && (apple || input.preset === "icloud"))
          throw RpcError.invalidParams(
            "iCloud Mail rejected the incoming login (IMAP). Check that iCloud Mail is enabled and use its primary mailbox address and an app-specific password.",
          );
        throw RpcError.invalidParams(err.message);
      }
    }
    if (servers.caldav) {
      try {
        await new CalDavCalendar({ serverUrl: servers.caldav, username: stored.username, password, email }).verify();
      } catch (error) {
        if (error instanceof Error && error.message === "No calendars found on the CalDAV server")
          throw RpcError.invalidParams("Mail works. No calendars found on the CalDAV server.");
        throw RpcError.invalidParams("Mail works, but calendar verification failed (CalDAV). Check the calendar account and server.");
      }
    }
    const existing = this.db.query("SELECT id FROM accounts WHERE provider = 'imap' AND email = ?").get(email) as { id: string } | null;
    const id = existing?.id ?? newId();
    await this.secrets.set(passwordKey(id), password);
    kvSet(this.db, serversKey(id), JSON.stringify(stored));
    this.db
      .query(
        "INSERT INTO accounts (id, provider, email, scopes, status, connected_at) VALUES (?, 'imap', ?, ?, 'ok', ?) ON CONFLICT(id) DO UPDATE SET status = 'ok', connected_at = excluded.connected_at",
      )
      .run(id, email, servers.caldav ? "mail calendar" : "mail", this.now());
    const account = this.list().find((a) => a.id === id)!;
    this.events.publish({ type: "account.upserted", account });
    return account;
  }

  /** The servers an account would use: an iCloud or Yahoo address always its preset's (security audit 2026-12-03, #13). */
  serversFor(email: string, input: { preset?: PresetId; servers?: ServerConfig }): ServerConfig | undefined {
    const preset = presetFor(email) ?? input.preset;
    return preset ? stripLabel(PRESETS[preset]) : input.servers;
  }

  /** The servers an address's account uses now; undefined when there's no such account. */
  savedServers(email: string): ServerConfig | undefined {
    const row = this.db.query("SELECT id FROM accounts WHERE provider = 'imap' AND email = ?").get(email.trim().toLowerCase()) as {
      id: string;
    } | null;
    const raw = row && kvGet(this.db, serversKey(row.id));
    return raw ? (JSON.parse(raw) as Stored).servers : undefined;
  }

  async remove(id: string): Promise<void> {
    if (!this.has(id)) throw RpcError.notFound("Account");
    const email = this.list().find((a) => a.id === id)?.email;
    if (email) fileTexts.forget(`${email} `);
    this.db.query("DELETE FROM accounts WHERE id = ?").run(id);
    this.db.query("DELETE FROM kv WHERE key = ?").run(serversKey(id));
    await this.secrets.delete(passwordKey(id));
    this.events.publish({ type: "account.removed", accountId: id });
  }

  /** Whether it has a calendar: some providers, and some accounts, are mail alone. */
  hasCalendar(id: string): boolean {
    const raw = kvGet(this.db, serversKey(id));
    return !raw || !!(JSON.parse(raw) as Stored).servers.caldav;
  }

  async provider(id: string): Promise<AccountProvider> {
    const raw = kvGet(this.db, serversKey(id));
    const password = await this.secrets.get(passwordKey(id));
    const email = this.list().find((a) => a.id === id)?.email;
    if (!raw || !password || !email) throw RpcError.notFound("Account");
    const { username, imapUsername, servers } = JSON.parse(raw) as Stored;
    const mail = new ImapMail({ email, username, imapUsername, password, servers });
    const calendar = servers.caldav ? new CalDavCalendar({ serverUrl: servers.caldav, username, password, email }) : undefined;
    const noCalendar = (): never => {
      throw new Error(`${email} has no calendar connected`);
    };
    return {
      searchMail: (q, max) => mail.searchMail(q, max),
      readThread: (t, m) => mail.readThread(t, m),
      threadInfo: (t) => mail.threadInfo(t),
      searchFiles: (q, max, share) => mail.searchFiles(q, max, share),
      openFile: (id, n) => mail.openFile(id, n),
      downloadFile: (id, n, most) => mail.downloadFile(id, n, most),
      createDraft: (m) => mail.createDraft(m),
      send: (m) => mail.send(m),
      moveMail: (id, to) => mail.moveMail(id, to),
      plainFolder: (to) => mail.plainFolder(to),
      flagMail: (id, flagged) => mail.flagMail(id, flagged),
      mailCursor: () => mail.mailCursor(),
      mailAddedSince: (c) => mail.mailAddedSince(c),
      mailSummaries: (ids) => mail.mailSummaries(ids),
      mailSince: (folder, c) => mail.mailSince(folder, c),
      sentFolder: () => mail.sentFolder(),
      // Mail-only accounts have nothing to report for the check-in, and no events to list.
      calendarChanges: async (token) => (calendar ? calendar.calendarChanges(token) : { events: [] as CalendarEvent[], syncToken: "none" }),
      listEvents: async (o) => (calendar ? calendar.listEvents(o) : []),
      getEvent: (e) => (calendar ? calendar.getEvent(e) : noCalendar()),
      createEvent: (e) => (calendar ? calendar.createEvent(e) : noCalendar()),
      moveEvent: (e, s, en, tz) => (calendar ? calendar.moveEvent(e, s, en, tz) : noCalendar()),
      cancelEvent: (e) => (calendar ? calendar.cancelEvent(e) : noCalendar()),
      respondEvent: (e, answer) => (calendar ? calendar.respondEvent(e, answer) : noCalendar()),
    };
  }
}

function stripLabel(p: (typeof PRESETS)[PresetId]): ServerConfig {
  return { imap: p.imap, smtp: p.smtp, ...(p.caldav ? { caldav: p.caldav } : {}) };
}
