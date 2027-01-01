// Every connected mail account's mail and calendar behind one interface (decisions of 2026-11-08): IMAP/SMTP
// and CalDAV. Gmail, Google Calendar and Outlook come through Composio as apps (2026-11-15). The agent's
// tools, the check-in and the Feed use this.
import type { Account } from "../protocol/models.ts";
import type { MailAccounts } from "./mail-accounts.ts";
import type {
  AccountProvider,
  CalendarEvent,
  FileSearch,
  Found,
  InviteAnswer,
  MailMessage,
  MailSummary,
  NewEvent,
  OpenedFile,
  OutgoingMail,
  SavedFileData,
} from "./types.ts";

export class AccountsApi {
  constructor(private readonly mail: MailAccounts) {}

  all(): Account[] {
    return this.mail.list().sort((a, b) => a.connectedAt - b.connectedAt);
  }

  /** Accounts with mail or a calendar (what the check-in, the Feed and the mail tools look at). */
  list(): Account[] {
    return this.all();
  }

  private async of(accountId: string): Promise<AccountProvider> {
    return this.mail.provider(accountId);
  }

  async searchMail(accountId: string, query: string, max = 10): Promise<Found<MailSummary>> {
    return (await this.of(accountId)).searchMail(query, max);
  }
  async readThread(accountId: string, threadId: string, messageId?: string): Promise<Found<MailMessage>> {
    return (await this.of(accountId)).readThread(threadId, messageId);
  }
  async threadInfo(accountId: string, threadId: string): Promise<{ from: string; subject: string; threadId?: string }> {
    return (await this.of(accountId)).threadInfo(threadId);
  }
  async searchFiles(accountId: string, query: string, max: number, share: number): Promise<FileSearch | undefined> {
    return (await this.of(accountId)).searchFiles(query, max, share);
  }
  async openFile(accountId: string, messageId: string, number: number): Promise<OpenedFile> {
    return (await this.of(accountId)).openFile(messageId, number);
  }
  /** A mail's file as it is; undefined where the account's provider can't give files. */
  async downloadFile(accountId: string, messageId: string, number: number, most: number): Promise<SavedFileData | undefined> {
    const p = await this.of(accountId);
    return p.downloadFile ? p.downloadFile(messageId, number, most) : undefined;
  }
  async createDraft(accountId: string, mail: OutgoingMail): Promise<{ id: string }> {
    return (await this.of(accountId)).createDraft(mail);
  }
  async send(accountId: string, mail: OutgoingMail): Promise<{ id: string; threadId: string }> {
    return (await this.of(accountId)).send(mail);
  }
  async moveMail(accountId: string, id: string, to: string): Promise<{ id: string }> {
    return (await this.of(accountId)).moveMail(id, to);
  }
  async plainFolder(accountId: string, to: string): Promise<boolean> {
    try {
      return (await (await this.of(accountId)).plainFolder?.(to)) === true;
    } catch {
      return false;
    }
  }
  async flagMail(accountId: string, id: string, flagged: boolean): Promise<void> {
    return (await this.of(accountId)).flagMail(id, flagged);
  }
  async mailHistoryId(accountId: string): Promise<string> {
    return (await this.of(accountId)).mailCursor();
  }
  async mailAddedSince(accountId: string, cursor: string) {
    return (await this.of(accountId)).mailAddedSince(cursor);
  }
  async mailSummaries(accountId: string, ids: string[]): Promise<MailSummary[]> {
    return (await this.of(accountId)).mailSummaries(ids);
  }
  async mailSince(accountId: string, folder: "sent" | "inbox", cursor?: string) {
    return (await this.of(accountId)).mailSince(folder, cursor);
  }
  async sentFolder(accountId: string) {
    return (await this.of(accountId)).sentFolder();
  }
  async calendarChanges(accountId: string, syncToken?: string) {
    return (await this.of(accountId)).calendarChanges(syncToken);
  }
  async listEvents(accountId: string, opts: { from: string; to: string; query?: string; max?: number }): Promise<CalendarEvent[]> {
    return (await this.of(accountId)).listEvents(opts);
  }
  async getEvent(accountId: string, eventId: string): Promise<CalendarEvent> {
    return (await this.of(accountId)).getEvent(eventId);
  }
  async createEvent(accountId: string, e: NewEvent): Promise<CalendarEvent> {
    return (await this.of(accountId)).createEvent(e);
  }
  async moveEvent(accountId: string, eventId: string, start: string, end: string, timeZone: string): Promise<CalendarEvent> {
    return (await this.of(accountId)).moveEvent(eventId, start, end, timeZone);
  }
  async cancelEvent(accountId: string, eventId: string): Promise<void> {
    return (await this.of(accountId)).cancelEvent(eventId);
  }
  async respondEvent(accountId: string, eventId: string, answer: InviteAnswer): Promise<CalendarEvent> {
    return (await this.of(accountId)).respondEvent(eventId, answer);
  }
}

/** Every mail account has mail; a calendar too when its provider has CalDAV. */
export function hasMail(_a: Account): boolean {
  return true;
}

export function hasCalendar(_a: Account): boolean {
  return true;
}
