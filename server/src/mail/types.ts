// What the agent's mail and calendar tools, the check-in and the Feed need from any account (design §10,
// decisions of 2026-11-08): mail over IMAP/SMTP, calendars over CalDAV. Gmail, Google Calendar and Outlook
// come through Composio as apps (2026-11-15).
import type { FileText } from "../files/file-text.ts";

/** What stands for a mail's text that the server didn't send in time. */
export const LATE_TEXT = "[This message's text didn't come in time: read it with its messageId.]";

export interface MailSummary {
  id: string;
  /** The folder it's in ("Inbox", "Sent", "Archive"…), as the person's mail app shows it. */
  folder?: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  /** The mail's own Date header: the sender's word. */
  date: string;
  /** When the server took it. */
  arrived?: string;
  snippet: string;
  unread: boolean;
}

/** A file in a mail. */
export interface MailFile {
  /** Its place among the mail's files, from 1: how it's opened. */
  number: number;
  name: string;
  type: string;
  /** Bytes, about. */
  size: number;
}

/** A file's text, or why there's none: of a type that isn't read, too big, or a problem reading it. */
export interface OpenedFile extends MailFile {
  text?: string;
  /** Only the first part was read: it's very long. */
  cut?: boolean;
  /** Of a PDF's pages, how many have no text that can be read. */
  blank?: number;
  pages?: number;
  problem?: FileProblem;
}
/** A mail's file as it is, for saving: its bytes, or why there are none ("big": past the limit; "failed": not downloaded). */
export interface SavedFileData {
  file: MailFile;
  data?: Buffer;
  problem?: "big" | "failed";
}
/** "type": not of a kind that's read. "mail": it has some of the words, but its email's text, to look for the others, didn't come. */
export type FileProblem = NonNullable<FileText["problem"]> | "type" | "mail";

/** What a search inside files found, and what it couldn't look at. */
export interface FileSearch {
  matches: Array<{ mail: Omit<MailSummary, "snippet">; file: MailFile; line: string }>;
  /** Files read. */
  looked: number;
  /** Files that couldn't be. */
  unread: OpenedFile[];
  /** Files read only in part: very long ones, and PDFs with pages that are pictures. */
  partly: OpenedFile[];
  /** How many files there were of kinds that aren't read (photos, zip files, older Office formats). */
  others: number;
  /** Everything since this day was looked at (ISO); older files weren't. Absent: all that the search's dates allow. */
  back?: string;
  /** The time was up before all were looked at. */
  slow?: boolean;
  unsearched: string[];
}

export interface MailMessage extends MailSummary {
  cc: string;
  messageIdHeader: string;
  body: string;
  files?: MailFile[];
}

/** What a search or a thread read found, and the folders it couldn't look in (the server failed, or the time was up). */
export interface Found<T> {
  messages: T[];
  unsearched: string[];
  /** A search: how many more matched than it returned; `moreAtLeast` when a folder had too many to count them all. */
  more?: number;
  moreAtLeast?: boolean;
}

export interface CalendarEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  /** The times as written, for an event without a time zone (09:00 wherever the person is): start and end read them in the server's. */
  wall?: { start: string; end: string };
  location?: string;
  description?: string;
  attendees: Array<{ email: string; self?: boolean; responseStatus?: string }>;
  organizer?: string;
  /** The organizer is this account (under any of its addresses). */
  organizerIsSelf?: boolean;
  status: string;
  /** Marked as free: it takes no time. */
  free?: boolean;
  /** Repeats: an answer to it covers every occurrence. */
  recurring?: boolean;
  htmlLink?: string;
}

/** An event that isn't as it was at the last look. */
export interface ChangedEvent extends CalendarEvent {
  /** "moved": another time, place or standing (also when how it was isn't known). Left out: something else in it changed. */
  change?: "new" | "moved" | "cancelled";
  was?: Pick<CalendarEvent, "start" | "end" | "wall" | "location" | "status">;
  /** New or moved onto these (checkin/calendar-news.ts). */
  overlaps?: CalendarEvent[];
}

/** An answer to a calendar invite. */
export type InviteAnswer = "accept" | "decline" | "maybe";

export interface OutgoingMail {
  to: string[];
  cc?: string[];
  subject?: string;
  body: string;
  /** Reply in this thread. */
  threadId?: string;
  /** Files sent with it (read from the workspace when it goes). */
  attachments?: Array<{ filename: string; content: Buffer }>;
}

export interface NewEvent {
  summary: string;
  start: string;
  end: string;
  timeZone: string;
  location?: string;
  description?: string;
  attendees?: string[];
}

/** One account's mail and calendar. */
export interface AccountProvider {
  searchMail(query: string, max: number): Promise<Found<MailSummary>>;
  /** With `messageId`, only that message's text is read; the others come without. */
  readThread(threadId: string, messageId?: string): Promise<Found<MailMessage>>;
  threadInfo(threadId: string): Promise<{ from: string; subject: string; threadId?: string }>;
  /** Looks for the query's words inside files; undefined for a query without any. `share`: how many accounts are searched at once. */
  searchFiles(query: string, max: number, share: number): Promise<FileSearch | undefined>;
  /** A mail's file by its number, read. */
  openFile(messageId: string, number: number): Promise<OpenedFile>;
  /** A mail's file by its number, its bytes (any type), at most `most`. Absent where a provider can't give them. */
  downloadFile?(messageId: string, number: number, most: number): Promise<SavedFileData>;
  createDraft(mail: OutgoingMail): Promise<{ id: string }>;
  send(mail: OutgoingMail): Promise<{ id: string; threadId: string }>;
  /** Moves one message to Archive, Trash, Junk, the inbox or a named folder; returns its id there. */
  moveMail(id: string, to: string): Promise<{ id: string }>;
  /**
   * The folder a move to `to` lands in is one of the person's own, with nothing special about it (not the trash, junk,
   * sent, drafts or a shared folder): a move there needs no card. Unknown or unsure: false.
   */
  plainFolder?(to: string): Promise<boolean>;
  /** Sets or clears one message's flag (IMAP \Flagged: Mail's flag, Gmail's star). */
  flagMail(id: string, flagged: boolean): Promise<void>;
  /** The cursor for `mailAddedSince`. */
  mailCursor(): Promise<string>;
  mailAddedSince(cursor: string): Promise<{ messages: Array<{ id: string; threadId: string }>; historyId: string } | "expired">;
  mailSummaries(ids: string[]): Promise<MailSummary[]>;
  /** The Sent folder's path; an account may have none. */
  sentFolder(): Promise<string | undefined>;
  /**
   * What was put in Sent or the Inbox since the cursor, oldest first, and the cursor for next time. Without a cursor, or with
   * one that no longer holds: none, and where the folder stands now.
   */
  mailSince(folder: "sent" | "inbox", cursor?: string): Promise<{ messages: SinceMail[]; cursor: string }>;
  /** Without a token: a full sync whose events callers ignore (they keep the token). */
  calendarChanges(syncToken?: string): Promise<{ events: ChangedEvent[]; syncToken: string } | "expired">;
  listEvents(opts: { from: string; to: string; query?: string; max?: number }): Promise<CalendarEvent[]>;
  getEvent(eventId: string): Promise<CalendarEvent>;
  createEvent(e: NewEvent): Promise<CalendarEvent>;
  moveEvent(eventId: string, start: string, end: string, timeZone: string): Promise<CalendarEvent>;
  cancelEvent(eventId: string): Promise<void>;
  /** Answers an invite as this account; the calendar server tells the organizer. */
  respondEvent(eventId: string, answer: InviteAnswer): Promise<CalendarEvent>;
}

/** A failed call, with an HTTP-like status (404: the message or event is gone). */
export class AccountApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A mail that came or went, by its ids. `starts`: it's the first of its thread, an answer to nothing. */
export interface SinceMail {
  id: string;
  threadId: string;
  at: string;
  /** The sender's address, as the mail has it. */
  from?: string;
  starts?: boolean;
}
