// Reached directly (design §4): a LAN listener with the pinned certificate (and the machine's Tailscale name
// with its real one), the server's own Tailscale node, and pairing with one-time codes.
import { join } from "node:path";
import { kvGet, kvSet, type Db } from "../db/database.ts";
import type { HttpServers } from "../http/server.ts";
import { DEFAULT_PORTS } from "../protocol/http.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import { SystemCert, systemCertSource, tailscaleCli, type CertSource } from "../tailscale/system-cert.ts";
import { NoTailscale, PreferSystemTailscale, TsnetHelper, type TailscaleControl } from "../tailscale/tailscale.ts";
import type { Reachability } from "./reachability.ts";
import { lanAddresses, tailnetAddresses, type LanCertificate } from "./tls.ts";

export interface DirectReachDeps {
  http: HttpServers;
  cert: LanCertificate;
  settingsFile: SettingsFile;
  db: Db;
  dataDir: string;
  onMac: boolean;
  /** The listeners' ports: the caller's (tests, a migration standby; null: none), else settings.json, else the defaults. */
  ports?: { lan?: number | null; tailnet?: number | null };
  /** The krewbot-tailscale helper; no Tailscale node without it. */
  helperPath?: string;
  tailscaleAuthKey?: string;
  /** The machine's own Tailscale addresses (tests replace it); default: from the network interfaces. */
  systemTailnet?: () => string[];
  /** The machine's own Tailscale name and certificate; null: none; default: its CLI. */
  systemCert?: CertSource | null;
  /** This Mac's Bonjour name, put in pairing links. */
  localHostName?: string;
  /** What devices are told changed (addresses, Tailscale state). */
  onChange(): void;
}

/**
 * The built-in Tailscale became optional (decisions of 2026-11-12): off for new installs. One that was already
 * signed in (its node got a name on a tailnet) keeps it on, written into settings.json once so it shows there.
 */
export function keepSignedInTailscaleOn(settingsFile: SettingsFile, db: Db): void {
  if (settingsFile.value.tailscale?.enabled !== undefined || !kvGet(db, "tailscale.name")) return;
  settingsFile.update((d) => void (d.tailscale = { ...d.tailscale, enabled: true }));
}

export class DirectReach implements Reachability {
  readonly pairing = true;
  private node: TailscaleControl = new NoTailscale();
  private systemCert?: SystemCert;
  private stopped = false;

  constructor(private readonly d: DirectReachDeps) {}

  get tailscale(): TailscaleControl {
    return this.node;
  }

  start(): void {
    const { http, settingsFile, ports } = this.d;
    http.openDeviceListeners({
      lanPort: ports?.lan === null ? undefined : (ports?.lan ?? settingsFile.value.network?.lanPort ?? DEFAULT_PORTS.lan),
      tailnetPort: ports?.tailnet === null ? undefined : (ports?.tailnet ?? settingsFile.value.network?.tailnetPort ?? 47112),
      lanCert: this.d.cert,
      lanBind: () => settingsFile.value.network?.lanBind ?? "private",
      namedCert: () => this.systemCert?.current,
    });
    settingsFile.onChange((next, prev) => {
      if (next.network?.lanBind !== prev.network?.lanBind) void http.refreshLan();
    });
    const helperPath = this.d.helperPath;
    if (!helperPath || !http.ports.tailnet || !TsnetHelper.available(helperPath)) return;
    keepSignedInTailscaleOn(settingsFile, this.d.db);
    const helper = new TsnetHelper({
      binary: helperPath,
      stateDir: join(this.d.dataDir, "tailscale"),
      target: `http://127.0.0.1:${http.ports.tailnet}`,
      loadName: () => kvGet(this.d.db, "tailscale.name"),
      saveName: (n) => kvSet(this.d.db, "tailscale.name", n),
    });
    // The built-in node runs only when it's turned on (settings.json tailscale.enabled, decisions of 2026-11-12),
    // or when the server was started with an auth key: devices reach the server away from home through the relay.
    const enabled = () => !!this.d.tailscaleAuthKey || settingsFile.value.tailscale?.enabled === true;
    const preferred = new PreferSystemTailscale(
      helper,
      () =>
        // With no LAN listener (lanBind "off") nothing listens on the system Tailscale's address.
        // A server without a Mac (a container) keeps its own node: the "system" there would be the host's network.
        settingsFile.value.network?.lanBind === "off" || (!this.d.onMac && !this.d.systemTailnet)
          ? []
          : (this.d.systemTailnet ?? tailnetAddresses)(),
      undefined,
      enabled,
    );
    settingsFile.onChange((next, prev) => {
      if (next.tailscale?.enabled !== prev.tailscale?.enabled) void preferred.enabledChanged();
    });
    this.node = preferred;
    preferred.onChange(() => {
      if (this.stopped) return; // shutting down: nothing to refresh or announce
      this.d.onChange();
      void this.systemCert?.refresh();
    });
    preferred.start(this.d.tailscaleAuthKey);
    const cli = this.d.systemCert === undefined ? tailscaleCli() : undefined;
    const source = this.d.systemCert === undefined ? (cli ? systemCertSource(cli) : undefined) : (this.d.systemCert ?? undefined);
    if (source) {
      this.systemCert = new SystemCert(source, () => this.node.state().via === "system");
      this.systemCert.onChange(() => {
        void http.reloadLanCerts();
        this.d.onChange();
      });
      this.systemCert.start();
    }
  }

  addresses(): string[] {
    const { http } = this.d;
    const port = http.ports.lan;
    const out: string[] = [];
    if (port) {
      const bound = http.lanBound;
      const ips = bound.includes("0.0.0.0")
        ? [...lanAddresses(), ...tailnetAddresses()]
        : bound.filter((a) => a !== "127.0.0.1" && a !== "::1");
      // Names first (design §4): the iPhone accepts the Tailscale name's real certificate, and the pinned
      // one at a .local name; an IP address with the pinned certificate is refused there.
      if (this.systemCert?.current) out.push(`wss://${this.systemCert.current.name}:${port}`);
      if (this.d.localHostName && ips.some((ip) => lanAddresses().includes(ip))) out.push(`wss://${this.d.localHostName}.local:${port}`);
      for (const ip of ips) out.push(`wss://${ip}:${port}`);
    }
    const ts = this.node.state();
    if (ts.state === "running" && ts.dnsName) out.push(`wss://${ts.dnsName}`);
    return out;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.node.stop();
    this.systemCert?.stop();
  }
}
