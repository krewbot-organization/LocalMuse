import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:tls";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../src/db/database.ts";
import { EventHub } from "../../src/core/events.ts";
import { MailAccounts } from "../../src/mail/mail-accounts.ts";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
async function fake(greeting: string, reply: (line: string) => string) {
  const pem = (file: string) => readFileSync(join(import.meta.dir, "../fixtures/mail-tls", file));
  const s = createServer({ key: pem("key.pem"), cert: pem("cert.pem") }, (socket) => {
    socket.on("error", () => {});
    socket.write(greeting + "\r\n");
    let buf = "";
    socket.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        socket.write(reply(line) + "\r\n");
      }
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { host: "127.0.0.1", port: (s.address() as { port: number }).port, secure: true };
}
for (const accepted of ["alex", "alex@icloud.com", "neither", "smtp-failure", "status-failure", "unavailable-failure"]) {
  test("iCloud mail verification with " + accepted, async () => {
    const users: string[] = [];
    const outgoing: string[] = [];
    const imap = await fake("* OK IMAP4rev1 ready", (line) => {
      const [tag, cmd, user] = line.split(" ");
      if (cmd === "CAPABILITY") return "* CAPABILITY IMAP4rev1\r\n" + tag + " OK done";
      if (cmd === "LOGIN") {
        const name = user!.replaceAll('"', "");
        users.push(name);
        if (accepted === "unavailable-failure") return tag + " NO [UNAVAILABLE] service down";
        if (name !== accepted && !accepted.endsWith("-failure")) return tag + " NO [AUTHENTICATIONFAILED] sensitive server text";
      }
      if (cmd === "STATUS")
        return accepted === "status-failure"
          ? tag + " NO sensitive server text"
          : "* STATUS INBOX (MESSAGES 0 UIDNEXT 1 UIDVALIDITY 1)\r\n" + tag + " OK done";
      if (cmd === "LOGOUT") return "* BYE done\r\n" + tag + " OK done";
      return tag + " OK done";
    });
    const smtp = await fake("220 fake ESMTP", (line) => {
      if (line.startsWith("EHLO")) return "250-fake\r\n250 AUTH PLAIN";
      if (line.startsWith("AUTH")) {
        outgoing.push(Buffer.from(line.split(" ")[2]!, "base64").toString().split("\0")[1]!);
        return accepted === "smtp-failure" ? "535 sensitive server text" : "235 authenticated";
      }
      return "221 bye";
    });
    const db = openDatabase(":memory:");
    const secrets = new Map<string, string>();
    const accounts = new MailAccounts(db, new EventHub(db), {
      get: async (k) => secrets.get(k),
      set: async (k, v) => {
        secrets.set(k, v);
      },
      delete: async (k) => {
        secrets.delete(k);
      },
      list: async () => [...secrets.keys()],
    });
    accounts.serversFor = () => ({ imap, smtp });
    try {
      const result = accounts.connect({
        email: "alex@icloud.com",
        preset: "icloud",
        username: "hidden-other-login",
        password: accepted === "alex@icloud.com" ? "  abcd-efgh-ijkl-mnop\n" : "abcd-efgh-ijkl-mnop",
      });
      if (accepted === "neither" || accepted.endsWith("-failure")) {
        await expect(result).rejects.toThrow(
          accepted === "neither"
            ? "iCloud Mail"
            : accepted === "smtp-failure"
              ? "SMTP"
              : accepted === "unavailable-failure"
                ? "server connection"
                : "INBOX",
        );
        expect(users.length).toBe(accepted === "neither" ? 2 : 1);
        expect(secrets.size).toBe(0);
        expect(accounts.list()).toEqual([]);
      } else {
        const account = await result;
        expect(outgoing).toEqual(["alex@icloud.com"]);
        expect([...secrets.values()]).toEqual(["abcd-efgh-ijkl-mnop"]);
        const provider = await accounts.provider(account.id);
        await provider.mailCursor();
        expect(users.slice(-2)).toEqual([accepted, accepted]);
      }
    } finally {
      db.close();
    }
  });
}
