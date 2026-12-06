/**
 * Since 2026-11-15: Gmail, Google Calendar, Google Drive and Outlook connect through Composio now, and
 * KrewBot's own Google and Microsoft sign-ins are gone. On the first start after the update, accounts
 * from those sign-ins are removed: Google is asked to drop its grant (Microsoft has no revocation for
 * public clients; dropping the refresh token is what it documents), their tokens and check-in cursors are
 * deleted, and the user is told once what to reconnect. IMAP mail accounts stay.
 */
import type { Db } from "../db/database.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { logger } from "../core/log.ts";

const log = logger("retire-google-outlook");

/** Google's token revocation endpoint (tests point it at a fake). */
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export interface RetireDeps {
  db: Db;
  secrets: SecretStore;
  notify: (text: string, level: "info" | "warning") => void;
  revokeUrl?: string;
  fetch?: typeof fetch;
}

/** Removes the old Google and Microsoft accounts; returns the addresses removed. */
export async function retireGoogleOutlook(d: RetireDeps): Promise<string[]> {
  const rows = d.db.query("SELECT id, provider, email FROM accounts WHERE provider IN ('google', 'microsoft')").all() as Array<{
    id: string;
    provider: "google" | "microsoft";
    email: string;
  }>;
  const doFetch = d.fetch ?? fetch;
  for (const r of rows) {
    const key = `${r.provider}.refresh.${r.id}`;
    const stored = await d.secrets.get(key).catch(() => undefined);
    if (r.provider === "google" && stored) {
      // Best effort, a few seconds at most: a revoke that fails leaves a grant the person can remove at
      // myaccount.google.com; the token itself is deleted either way.
      await doFetch(`${d.revokeUrl ?? GOOGLE_REVOKE_URL}?token=${encodeURIComponent(stored)}`, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
      }).catch((err) => log.warn("google revoke failed", { error: String(err) }));
    }
    await d.secrets.delete(key).catch(() => undefined);
    d.db.query("DELETE FROM accounts WHERE id = ?").run(r.id);
    d.db.query("DELETE FROM kv WHERE key LIKE ?").run(`checkIn.%.${r.id}`);
  }
  await d.secrets.delete("google.client-secret").catch(() => undefined);
  if (rows.length) {
    const names = [...new Set(rows.map((r) => (r.provider === "google" ? "Gmail and Google Calendar" : "Outlook")))].join(" and ");
    d.notify(
      `${names} now connect through Composio. ${rows.map((r) => r.email).join(", ")} ${rows.length > 1 ? "were" : "was"} disconnected here: connect again in Settings → Connections → See all.`,
      "warning",
    );
    log.info("retired google and microsoft accounts", { count: rows.length });
  }
  return rows.map((r) => r.email);
}
