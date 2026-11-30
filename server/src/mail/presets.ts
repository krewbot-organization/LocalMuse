// Mail and calendar providers with fixed servers (decisions of 2026-11-08): the user picks one and pastes
// an app-specific password; "other" asks for the servers.

export interface ServerConfig {
  imap: { host: string; port: number; secure: boolean };
  smtp: { host: string; port: number; secure: boolean };
  /** CalDAV server root; absent when the provider has no calendar over CalDAV. */
  caldav?: string;
}

export type PresetId = "icloud" | "yahoo";

export const PRESETS: Record<PresetId, ServerConfig & { label: string; appPasswordUrl: string }> = {
  icloud: {
    label: "iCloud",
    imap: { host: "imap.mail.me.com", port: 993, secure: true },
    smtp: { host: "smtp.mail.me.com", port: 587, secure: false },
    caldav: "https://caldav.icloud.com",
    appPasswordUrl: "https://account.apple.com/account/manage",
  },
  yahoo: {
    label: "Yahoo",
    imap: { host: "imap.mail.yahoo.com", port: 993, secure: true },
    smtp: { host: "smtp.mail.yahoo.com", port: 465, secure: true },
    caldav: "https://caldav.calendar.yahoo.com",
    appPasswordUrl: "https://login.yahoo.com/account/security",
  },
};
