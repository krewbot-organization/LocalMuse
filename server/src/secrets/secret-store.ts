import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serial } from "../core/serial.ts";
import * as native from "./keychain-native.ts";
import { systemBin } from "../core/system-bin.ts";

/**
 * Where the server keeps secrets (the model token for now; the vault later). On the Mac this is the
 * login Keychain; in the container it's a file in the data volume readable only by the server user.
 */
export interface SecretStore {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /** Every secret's name (live migration copies them all). */
  list(): Promise<string[]>;
}

/**
 * The Mac app keeps its own items in the same Keychain service (CredentialStore: `assistant:<serverId>` for each
 * assistant it's paired with, `server` from before several): they aren't this server's to erase or move.
 */
export function isAppItem(name: string): boolean {
  return name.startsWith("assistant:") || name === "server";
}

/**
 * A JSON file with 0600 permissions, encrypted with AES-256-GCM (the container and tests). The key comes
 * from `secretKey` (decisions of 2026-11-07): a Docker secret or KREWBOT_SECRET_KEY when given, so a
 * copy of the data volume alone doesn't expose the secrets; otherwise one generated on first start.
 */
export class FileSecretStore implements SecretStore {
  constructor(
    private readonly path: string,
    private readonly key: Buffer,
  ) {}

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    const file = JSON.parse(readFileSync(this.path, "utf8"));
    if (file.v !== 1) return file; // written before encryption: re-encrypted on the next write
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(file.iv, "base64"));
    decipher.setAuthTag(Buffer.from(file.tag, "base64"));
    try {
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(file.data, "base64")), decipher.final()]).toString("utf8"));
    } catch {
      throw new Error(`Can't decrypt ${this.path}: the secret key isn't the one it was saved with.`);
    }
  }

  private write(data: Record<string, string>) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
    const file = { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: enc.toString("base64") };
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  async get(name: string) {
    return this.read()[name];
  }
  async set(name: string, value: string) {
    this.write({ ...this.read(), [name]: value });
  }
  async delete(name: string) {
    const data = this.read();
    delete data[name];
    this.write(data);
  }
  async list() {
    return Object.keys(this.read());
  }
}

/** Where a secret key passed to the container is read from (`docker secret create krewbot_key …`). */
export const DOCKER_SECRET_PATH = "/run/secrets/krewbot_key";

/**
 * The secrets file's key: KREWBOT_SECRET_KEY, else the Docker secret, else a key generated on first
 * start in the data folder (readable only by the server user). `generated` says the last happened.
 */
export function secretKey(dataDir: string, env = process.env, dockerSecret = DOCKER_SECRET_PATH): { key: Buffer; generated: boolean } {
  // LocalMuse is now KrewBot (2026-11-17): an old key name would otherwise be ignored and the secrets unreadable.
  if (env.LOCALMUSE_SECRET_KEY && !env.KREWBOT_SECRET_KEY?.trim())
    throw new Error("LOCALMUSE_SECRET_KEY is now KREWBOT_SECRET_KEY: pass the same value under the new name.");
  if (existsSync(dockerSecret.replace(/krewbot_key$/, "localmuse_key")) && !existsSync(dockerSecret))
    throw new Error("The Docker secret localmuse_key is now krewbot_key: create it under the new name.");
  const given = env.KREWBOT_SECRET_KEY?.trim() || (existsSync(dockerSecret) ? readFileSync(dockerSecret, "utf8").trim() : "");
  if (given) return { key: createHash("sha256").update(given).digest(), generated: false };
  const path = join(dataDir, "secret.key");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o400 });
  return { key: createHash("sha256").update(readFileSync(path, "utf8").trim()).digest(), generated: true };
}

/**
 * The macOS login Keychain, through Security.framework in-process (keychain-native.ts): values never pass
 * through another program, and any length fits. Items the `security` tool wrote before 2026-11-15 trust
 * only that tool; each is read through it once, without asking the user, and written again natively.
 */
export class KeychainSecretStore implements SecretStore {
  constructor(private readonly service = "KrewBot") {}

  // One operation at a time per item: moving an old item is read, delete, add.
  get(name: string) {
    return serial(`keychain:${name}`, () => this.getNow(name));
  }

  set(name: string, value: string) {
    return serial(`keychain:${name}`, () => this.setNow(name, value));
  }

  delete(name: string) {
    return serial(`keychain:${name}`, () => this.deleteNow(name));
  }

  private async getNow(name: string) {
    const info = native.itemInfo(this.service, name);
    if (!info.exists) return undefined;
    if (info.ours) return native.readItem(this.service, name)?.toString("utf8");
    // Written by the `security` tool: read it through the tool (which the item trusts), then move it.
    const value = await this.legacyGet(name);
    if (value === undefined) return undefined;
    await this.legacyDelete(name);
    native.writeItem(this.service, name, Buffer.from(value, "utf8"), "none");
    return value;
  }

  private async setNow(name: string, value: string) {
    const info = native.itemInfo(this.service, name);
    if (info.exists && !info.ours) await this.legacyDelete(name);
    native.writeItem(this.service, name, Buffer.from(value, "utf8"), info.exists && info.ours ? "ours" : "none");
  }

  private async deleteNow(name: string) {
    const info = native.itemInfo(this.service, name);
    if (!info.exists) return;
    if (info.ours) native.deleteItem(this.service, name);
    else await this.legacyDelete(name);
  }

  async list() {
    return native.listItems(this.service);
  }

  private async legacyGet(name: string) {
    // -g prints `password: "text"`, or `password: 0xHEX  "…"` when the value has quotes or non-ASCII.
    const p = Bun.spawn([systemBin("security"), "find-generic-password", "-s", this.service, "-a", name, "-g"], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const out = await new Response(p.stderr).text();
    if ((await p.exited) !== 0) return undefined;
    return parsePasswordLine(out);
  }

  private async legacyDelete(name: string) {
    await Bun.spawn([systemBin("security"), "delete-generic-password", "-s", this.service, "-a", name], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited;
  }
}

/** The value in `security find-generic-password -g` output (its `password:` line). */
export function parsePasswordLine(out: string): string | undefined {
  const line = out.split("\n").find((l) => l.startsWith("password:"));
  if (line === undefined) return undefined;
  const hex = line.match(/^password: 0x([0-9A-Fa-f]*)/);
  if (hex) return Buffer.from(hex[1]!, "hex").toString("utf8");
  return line.match(/^password: "(.*)"$/)?.[1] ?? "";
}
