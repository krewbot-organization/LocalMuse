// Real IMAP/SMTP and CalDAV servers for the e2e tests: GreenMail and Radicale in Docker, on loopback ports.
// Tests that need them are skipped when Docker isn't running.
import { chmodSync, copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";

// 2.1.16+: STARTTLS on the plain ports (greenmail.setup.starttlsenabled, on by default).
const GREENMAIL = "greenmail/standalone:2.1.16";
const RADICALE = "tomsquest/docker-radicale:3.3.0.1";
// TLS everywhere, as the server requires (test/fixtures/mail-tls/README.md): trusted through NODE_EXTRA_CA_CERTS.
const TLS = join(import.meta.dir, "..", "fixtures", "mail-tls");
const CA = join(TLS, "ca.pem");

export const dockerAvailable = (() => {
  try {
    return Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false; // no docker binary at all
  }
})();

function docker(...args: string[]): string {
  const r = Bun.spawnSync(["docker", ...args], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`docker ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const hostPort = (container: string, port: number) => Number(docker("port", container, String(port)).split("\n")[0]!.split(":").at(-1));

async function until(what: string, ok: () => Promise<boolean>, container?: string, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ok().catch(() => false)) return;
    await Bun.sleep(300);
  }
  // Say why: the container's last output, or that it's gone (it ran with --rm, so it exited).
  const r = container ? Bun.spawnSync(["docker", "logs", "--tail", "30", container], { stderr: "pipe" }) : undefined;
  const why = !r ? "" : r.exitCode === 0 ? `\n${r.stdout.toString()}${r.stderr.toString()}` : " (its container exited)";
  throw new Error(`${what} didn't start${why}`);
}

export interface MailUser {
  email: string;
  password: string;
}

export class MailServers {
  readonly imapPort: number;
  /** The plain ports, where a login needs STARTTLS first (the server's choice for any port but 993/465). */
  readonly starttlsPorts: { imap: number; smtp: number };
  readonly smtpPort: number;
  readonly caldavPort: number;
  private readonly containers: string[];

  private constructor(
    containers: string[],
    ports: { imap: number; smtp: number; caldav: number; starttls: { imap: number; smtp: number } },
  ) {
    this.containers = containers;
    this.imapPort = ports.imap;
    this.smtpPort = ports.smtp;
    this.caldavPort = ports.caldav;
    this.starttlsPorts = ports.starttls;
  }

  static async start(users: MailUser[]): Promise<MailServers> {
    if (!process.env.NODE_EXTRA_CA_CERTS?.endsWith(join("fixtures", "mail-tls", "ca.pem"))) {
      throw new Error(`the mail servers' certificate isn't trusted: run with NODE_EXTRA_CA_CERTS=${CA} (as \`bun run test\` does)`);
    }
    const tag = `krewbot-test-${process.pid}-${Date.now()}`;
    const mail = docker(
      "run",
      "-d",
      "--rm",
      "--name",
      `${tag}-mail`,
      "-p",
      "127.0.0.1::3993",
      "-p",
      "127.0.0.1::3465",
      "-p",
      "127.0.0.1::3143",
      "-p",
      "127.0.0.1::3025",
      "-v",
      `${join(TLS, "greenmail.p12")}:/certs/greenmail.p12:ro`,
      "-e",
      `GREENMAIL_OPTS=-Dgreenmail.setup.test.all -Dgreenmail.tls.keystore.file=/certs/greenmail.p12 -Dgreenmail.tls.keystore.password=changeit -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users.login=email -Dgreenmail.users=${users.map((u) => `${u.email.split("@")[0]}:${u.password}@${u.email.split("@")[1]}`).join(",")}`,
      GREENMAIL,
    );
    const config = mkdtempSync(join(tmpdir(), "radicale-"));
    writeFileSync(
      join(config, "config"),
      "[server]\nhosts = 0.0.0.0:5232\nssl = True\ncertificate = /config/cert.pem\nkey = /config/key.pem\n[auth]\ntype = none\n[rights]\ntype = owner_only\n[storage]\nfilesystem_folder = /data/collections\n",
      { mode: 0o644 },
    );
    chmodSync(join(config, "config"), 0o644); // whatever the umask: the container's radicale user reads it
    for (const f of ["cert.pem", "key.pem"]) {
      copyFileSync(join(TLS, f), join(config, f));
      chmodSync(join(config, f), 0o644);
    }
    chmodSync(config, 0o755); // the container's radicale user reads it (mkdtemp makes it owner-only)
    const cal = docker("run", "-d", "--rm", "--name", `${tag}-cal`, "-p", "127.0.0.1::5232", "-v", `${config}:/config:ro`, RADICALE);
    const servers = new MailServers([mail, cal], {
      imap: hostPort(mail, 3993),
      smtp: hostPort(mail, 3465),
      caldav: hostPort(cal, 5232),
      starttls: { imap: hostPort(mail, 3143), smtp: hostPort(mail, 3025) },
    });
    await until("Radicale", async () => (await fetch(`${servers.caldavUrl}/.web/`)).ok, cal);
    await until(
      "GreenMail",
      async () => {
        await servers.imap(users[0]!, async () => {});
        return true;
      },
      mail,
    );
    return servers;
  }

  get caldavUrl() {
    return `https://127.0.0.1:${this.caldavPort}`;
  }

  /** The "Other" servers form, filled in for this setup. */
  get servers() {
    return {
      imap: { host: "127.0.0.1", port: this.imapPort, secure: true },
      smtp: { host: "127.0.0.1", port: this.smtpPort, secure: true },
      caldav: this.caldavUrl,
    };
  }

  async imap<T>(user: MailUser, run: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = new ImapFlow({
      host: "127.0.0.1",
      port: this.imapPort,
      secure: true,
      auth: { user: user.email, pass: user.password },
      logger: false,
    });
    await c.connect();
    try {
      return await run(c);
    } finally {
      await c.logout().catch(() => c.close());
    }
  }

  /** Delivers a message as someone else would: over SMTP. */
  async deliver(from: MailUser, mail: { to: string; subject: string; text: string; messageId?: string }) {
    const t = nodemailer.createTransport({
      host: "127.0.0.1",
      port: this.smtpPort,
      secure: true,
      auth: { user: from.email, pass: from.password },
    });
    await t.sendMail({ from: from.email, ...mail });
  }

  /** What a calendar app would have made: one calendar in the user's home, with these events. */
  async calendar(user: MailUser, events: Record<string, string>) {
    const auth = `Basic ${btoa(`${user.email}:${user.password}`)}`;
    const home = `${this.caldavUrl}/${encodeURIComponent(user.email)}/`;
    await fetch(home, { method: "PROPFIND", headers: { authorization: auth, depth: "0" } });
    const made = await fetch(`${home}calendar/`, {
      method: "MKCALENDAR",
      headers: { authorization: auth, "content-type": "application/xml" },
      body: `<?xml version="1.0"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>Calendar</D:displayname><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>`,
    });
    if (!made.ok) throw new Error(`MKCALENDAR ${made.status}`);
    for (const [name, ics] of Object.entries(events)) {
      const put = await fetch(`${home}calendar/${name}.ics`, {
        method: "PUT",
        headers: { authorization: auth, "content-type": "text/calendar" },
        body: ics,
      });
      if (!put.ok) throw new Error(`PUT ${name} ${put.status}`);
    }
  }

  async events(user: MailUser): Promise<string[]> {
    const auth = `Basic ${btoa(`${user.email}:${user.password}`)}`;
    const r = await fetch(`${this.caldavUrl}/${encodeURIComponent(user.email)}/calendar/`, {
      method: "REPORT",
      headers: { authorization: auth, depth: "1", "content-type": "application/xml" },
      body: `<?xml version="1.0"?><C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"/></C:filter></C:calendar-query>`,
    });
    return [...(await r.text()).matchAll(/BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/g)].map((m) => m[0].replace(/&#13;|\r/g, ""));
  }

  stop() {
    for (const c of this.containers) Bun.spawnSync(["docker", "rm", "-f", c], { stdout: "ignore", stderr: "ignore" });
  }
}
