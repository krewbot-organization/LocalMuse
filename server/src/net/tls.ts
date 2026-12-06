import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { systemBin } from "../core/system-bin.ts";

export interface LanCertificate {
  cert: string;
  key: string;
  /** SHA-256 of the DER certificate, lowercase hex. Clients pin this (it's in the pairing QR). */
  fingerprint: string;
}

/**
 * The self-signed certificate for same-Wi-Fi connections (design §4). Created once with openssl and
 * kept in the data folder; clients pin its fingerprint instead of trusting a CA.
 */
export async function ensureLanCertificate(certDir: string): Promise<LanCertificate> {
  const certPath = join(certDir, "lan.crt");
  const keyPath = join(certDir, "lan.key");
  if (!existsSync(certPath) || !existsSync(keyPath)) {
    // The key on its own first, on its named curve, then the certificate, as OpenSSL 3 makes it by default: with
    // the system's LibreSSL, one step writes a key Bun's TLS can't read and a v1 certificate Apple's TLS refuses.
    const openssl = systemBin("openssl");
    const steps = [
      [openssl, "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath],
      [
        openssl,
        "req",
        "-new",
        "-x509",
        "-key",
        keyPath,
        "-days",
        "36500",
        "-subj",
        "/CN=KrewBot",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "subjectKeyIdentifier=hash",
        "-out",
        certPath,
      ],
    ];
    for (const cmd of steps) {
      const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
      if ((await p.exited) !== 0) throw new Error(`openssl failed: ${await new Response(p.stderr).text()}`);
    }
  }
  const cert = readFileSync(certPath, "utf8");
  return { cert, key: readFileSync(keyPath, "utf8"), fingerprint: await pemFingerprint(cert) };
}

export async function pemFingerprint(pem: string): Promise<string> {
  const b64 = pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  const der = Buffer.from(b64, "base64");
  return Buffer.from(await crypto.subtle.digest("SHA-256", der)).toString("hex");
}

/** A private-range IPv4 address (10/8, 172.16/12, 192.168/16): never Tailscale's 100.64/10 or a public one. */
export function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

type Interfaces = ReturnType<typeof networkInterfaces>;

/** Tailscale's address range (100.64.0.0/10). */
export function isTailnetIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

/** The machine's own Tailscale addresses: the system Tailscale app is connected (design §4). */
export function tailnetAddresses(ifaces: Interfaces = networkInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal && isTailnetIPv4(a.address)) out.push(a.address);
  }
  return out;
}

/** The machine's LAN IPv4 addresses (private ranges only). */
export function lanAddresses(ifaces: Interfaces = networkInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (isPrivateIPv4(a.address)) out.push(a.address);
    }
  }
  return out;
}

/**
 * Where the LAN listener binds: "private" (the default) = loopback plus each private-range address and the
 * system Tailscale's address, so a
 * server on a machine with a public address (a VPS) never listens on the internet; "all" = every interface;
 * "off" = no LAN listener (Tailscale only).
 */
export type LanBind = "private" | "all" | "off";

export function lanBindAddresses(mode: LanBind, ifaces: Interfaces = networkInterfaces()): string[] {
  if (mode === "off") return [];
  if (mode === "all") return ["0.0.0.0"];
  // The system Tailscale's address too: only the user's tailnet reaches it (decision of 2026-11-08).
  return ["127.0.0.1", ...lanAddresses(ifaces), ...tailnetAddresses(ifaces)];
}
