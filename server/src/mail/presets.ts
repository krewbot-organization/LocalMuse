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

/**
 * The preset an address belongs to, by its domain (security audit 2026-12-03, #13): such an account always uses
 * the built-in servers, whatever the agent asks for.
 */
export function presetFor(email: string): PresetId | undefined {
  const domain = email.trim().toLowerCase().split("@").pop() ?? "";
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud";
  if (/^yahoo\.[a-z.]+$/.test(domain) || ["ymail.com", "rocketmail.com"].includes(domain)) return "yahoo";
  return undefined;
}

/** Why servers would send a password unencrypted (a CalDAV URL that isn't https://); undefined when they don't. */
export function unencryptedServers(servers: ServerConfig): string | undefined {
  return servers.caldav && !/^https:\/\//i.test(servers.caldav.trim()) ? "The calendar server must use https://" : undefined;
}

/** Whether two server settings are the same (an account's servers changing needs the user's say). */
export function sameServers(a: ServerConfig, b: ServerConfig): boolean {
  const key = (s: ServerConfig) =>
    JSON.stringify([s.imap.host, s.imap.port, s.imap.secure, s.smtp.host, s.smtp.port, s.smtp.secure, s.caldav ?? ""]);
  return key(a) === key(b);
}

/** "IMAP imap.example.com:993, SMTP smtp.example.com:465, calendar https://…": servers in words. */
export function describeServers(s: ServerConfig): string {
  return `IMAP ${s.imap.host}:${s.imap.port}, SMTP ${s.smtp.host}:${s.smtp.port}${s.caldav ? `, calendar ${s.caldav}` : ""}`;
}
