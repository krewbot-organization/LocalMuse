// The machine's own Tailscale name and its certificate (design §4). When the machine's Tailscale app carries
// KrewBot (PreferSystemTailscale), the server is reached at <machine>.<tailnet>.ts.net with a real
// certificate from Tailscale, so the iPhone needs no exception to App Transport Security. The certificate
// comes from `tailscale cert` on stdout (the Mac App Store app is sandboxed: its files aren't ours to read),
// asked again daily; Tailscale renews it itself when it's close to expiring.
import { existsSync } from "node:fs";
import { logger } from "../core/log.ts";
import { systemBin } from "../core/system-bin.ts";

const log = logger("tailscale");
const MAC_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

export interface NamedCert {
  /** The ts.net name, without the trailing dot. */
  name: string;
  /** The certificate chain, PEM. */
  cert: string;
  /** Its private key, PEM. */
  key: string;
}

/** Fetches the name and certificate now; undefined when this machine can't have one. */
export type CertSource = () => Promise<NamedCert | undefined>;

const CLI_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/**
 * The Tailscale command line, from the folders it's installed in (the system's, Homebrew's, the Mac app), never from
 * PATH: the agent's sandbox can write none of them.
 */
export function tailscaleCli(dirs = CLI_DIRS, app = MAC_APP_CLI): string | undefined {
  const cli = systemBin("tailscale", dirs);
  return cli !== "tailscale" ? cli : existsSync(app) ? app : undefined;
}

/** `tailscale status` for this machine's name, then `tailscale cert` for it. */
export function systemCertSource(cli: string): CertSource {
  const run = async (args: string[]) => {
    // The Mac app's binary is the CLI only when it looks run from a terminal (TERM, SHLVL…), which a server started by
    // launchd isn't: it would start as a second app instead. TAILSCALE_BE_CLI is Tailscale's switch for scripts.
    const p = Bun.spawn([cli, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(err.trim() || `tailscale ${args[0]} exited ${code}`);
    return out;
  };
  return async () => {
    const status = JSON.parse(await run(["status", "--json"])) as { Self?: { DNSName?: string }; CertDomains?: string[] };
    const name = status.Self?.DNSName?.replace(/\.$/, "");
    // No CertDomains: HTTPS certificates are off in this tailnet (its admin turns them on).
    if (!name || !status.CertDomains?.includes(name)) return undefined;
    return { name, ...splitPem(await run(["cert", "--cert-file", "-", "--key-file", "-", name])) };
  };
}

/** `tailscale cert` with both outputs on stdout: the certificate blocks (once each) and the key. */
export function splitPem(out: string): { cert: string; key: string } {
  const blocks = out.match(/-----BEGIN ([A-Z ]+)-----[\s\S]+?-----END \1-----/g) ?? [];
  const certs = [...new Set(blocks.filter((b) => b.startsWith("-----BEGIN CERTIFICATE")))];
  const key = blocks.find((b) => b.includes("PRIVATE KEY"));
  if (!certs.length || !key) throw new Error("tailscale cert gave no certificate and key");
  return { cert: `${certs.join("\n")}\n`, key: `${key}\n` };
}

/** Keeps the current certificate while the machine's Tailscale is in use, asking again every `everyMs`. */
export class SystemCert {
  current?: NamedCert;
  private timer?: ReturnType<typeof setInterval>;
  private listeners = new Set<() => void>();

  constructor(
    private readonly source: CertSource,
    /** Whether the machine's own Tailscale carries KrewBot now. */
    private readonly inUse: () => boolean,
    private readonly everyMs = 24 * 3_600_000,
  ) {}

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async refresh(): Promise<void> {
    let next: NamedCert | undefined;
    if (this.inUse()) {
      try {
        next = await this.source();
      } catch (err) {
        log.warn("couldn't get a certificate from the machine's Tailscale; devices use its address instead", {
          error: String(err),
        });
        next = this.current; // keep serving the one we have
      }
    }
    if (next?.cert === this.current?.cert && next?.name === this.current?.name) return;
    this.current = next;
    if (next) log.info("serving the machine's Tailscale name", { name: next.name });
    for (const l of this.listeners) l();
  }
}
