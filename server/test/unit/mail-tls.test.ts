// Security audit 2026-12-03 (#13, #23): a mail password never goes out in the clear. A server that doesn't offer
// STARTTLS (or one an on-path attacker stripped it from) fails before any login; an http:// CalDAV URL is refused.
import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { CalDavCalendar } from "../../src/mail/caldav-calendar.ts";
import { ImapMail } from "../../src/mail/imap-mail.ts";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A line-based server with no STARTTLS: `reply` answers each line; every line it got is kept. */
async function fake(greeting: string, reply: (line: string) => string): Promise<{ port: number; lines: string[] }> {
  const lines: string[] = [];
  const server = createServer((socket) => {
    socket.write(greeting);
    let buf = "";
    socket.on("data", (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        lines.push(line);
        socket.write(reply(line));
      }
    });
    socket.on("error", () => {});
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as { port: number }).port, lines };
}

const smtpNoStartTls = () =>
  fake("220 fake ESMTP\r\n", (line) =>
    /^EHLO/i.test(line)
      ? "250-fake\r\n250 AUTH PLAIN LOGIN\r\n"
      : /^AUTH/i.test(line)
        ? "235 ok\r\n"
        : /^QUIT/i.test(line)
          ? "221 bye\r\n"
          : "502 no\r\n",
  );
const imapNoStartTls = () =>
  fake("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n", (line) => {
    const [tag, cmd] = line.split(" ");
    if (/^CAPABILITY$/i.test(cmd ?? "")) return `* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`;
    if (/^(LOGIN|AUTHENTICATE|ID|LOGOUT)$/i.test(cmd ?? "")) return `${tag} OK done\r\n`;
    return `${tag} BAD no\r\n`;
  });

const login = (imap: number, smtp: number) =>
  new ImapMail({
    email: "me@example.com",
    username: "me@example.com",
    password: "app-pass-1234",
    servers: { imap: { host: "127.0.0.1", port: imap, secure: false }, smtp: { host: "127.0.0.1", port: smtp, secure: false } },
  });

test("SMTP without STARTTLS: sending fails before AUTH", async () => {
  const smtp = await smtpNoStartTls();
  await expect(login(1, smtp.port).send({ to: ["a@example.com"], body: "hi" })).rejects.toThrow();
  expect(smtp.lines.some((l) => /^EHLO/i.test(l))).toBe(true);
  expect(smtp.lines.some((l) => /^AUTH/i.test(l))).toBe(false);
}, 20_000);

test("IMAP without STARTTLS: connecting fails before LOGIN", async () => {
  const imap = await imapNoStartTls();
  const smtp = await smtpNoStartTls();
  await expect(login(imap.port, smtp.port).verify()).rejects.toThrow();
  expect(imap.lines.some((l) => /\b(LOGIN|AUTHENTICATE)\b/i.test(l))).toBe(false);
  expect(smtp.lines.some((l) => /^AUTH/i.test(l))).toBe(false);
}, 20_000);

test("CalDAV over http:// is refused before any request", async () => {
  const cal = new CalDavCalendar({
    serverUrl: "http://127.0.0.1:9/dav",
    username: "me",
    password: "app-pass-1234",
    email: "me@example.com",
  });
  await expect(cal.verify()).rejects.toThrow("The calendar server must use https://");
});
