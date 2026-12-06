// The hosted machine's firewall rules (container/firewall.sh), as it would install them:
// run with a stand-in `nft` that keeps the ruleset, so it runs anywhere, without Docker or root.
// container/firewall-test.sh checks the same rules in force, in Docker.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../../../container/firewall.sh");

/** Runs the script on this policy; the ruleset it gave nft, and whether it resolved any name. */
function run(policy: unknown, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-fw-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "nft"), `#!/bin/sh\ncat > "${dir}/rules"\n`);
  writeFileSync(join(bin, "getent"), `#!/bin/sh\ntouch "${dir}/resolved"\necho "10.9.9.9 STREAM x"\n`);
  for (const f of ["nft", "getent"]) chmodSync(join(bin, f), 0o755);
  writeFileSync(join(dir, "policy.json"), JSON.stringify(policy));
  const r = Bun.spawnSync(["sh", SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, KREWBOT_POLICY_FILE: join(dir, "policy.json"), ...env },
    stderr: "pipe",
  });
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return undefined;
    }
  };
  const out = { ok: r.exitCode === 0, stderr: r.stderr.toString(), rules: read("rules") ?? "", resolved: read("resolved") !== undefined };
  rmSync(dir, { recursive: true, force: true });
  return out;
}

/** One chain's body: from its name to its closing brace (two spaces in). */
const chain = (rules: string, name: string) => {
  const start = rules.indexOf(`chain ${name}`);
  return rules.slice(start, rules.indexOf("\n  }", start));
};
const policy = (url: string) => ({ enforced: { gateway: { url } } });

describe("the hosted machine's firewall", () => {
  test("the gateway is allowed by the address in gateway.url (the pool's Flycast IP), never resolved", () => {
    const v6 = run(policy("http://[fdaa:0:1::3]:8081"));
    expect(v6.ok).toBe(true);
    expect(v6.rules).toContain("set gw6 { type ipv6_addr;     elements = { fdaa:0:1::3 } }");
    const v4 = run(policy("http://10.1.2.3:8081"));
    expect(v4.rules).toContain("elements = { 10.1.2.3 }");
    expect(v6.resolved || v4.resolved).toBe(false);
  });

  test("a gateway named by its public name gets no exception and isn't resolved: it's reached as the internet is", () => {
    const named = run(policy("https://gateway.example.com"));
    expect(named.ok).toBe(true);
    expect(named.resolved).toBe(false);
    expect(named.rules).not.toContain("elements = { 10.");
  });

  test("an IPv6 gateway is hex digits and colons only: anything else stops the boot and writes no rules", () => {
    for (const bad of ["fdaa::1;}", "fdaa::1}accept", "fe80::1%eth0"]) {
      const viaEnv = run(policy("http://10.1.2.3:8081"), { FIREWALL_GATEWAY: bad });
      expect(viaEnv.ok).toBe(false);
      expect(viaEnv.rules).toBe("");
    }
    const viaPolicy = run(policy("http://[fdaa::1;}accept]:8081"));
    expect(viaPolicy.ok).toBe(false);
    expect(viaPolicy.rules).toBe("");
    expect(run(policy("http://10.1.2.3:8081"), { FIREWALL_GATEWAY: "fdaa:0:1::3 10.1.2.3" }).ok).toBe(true);
  });

  test("FIREWALL_GATEWAY gives the addresses instead; a name there, or no gateway.url at all, stops the boot", () => {
    expect(run({}, { FIREWALL_GATEWAY: "fdaa::3 10.0.0.5" }).rules).toContain("elements = { 10.0.0.5 }");
    expect(run({}, { FIREWALL_GATEWAY: "gateway.internal" }).ok).toBe(false);
    expect(run({}).ok).toBe(false);
  });

  test("nothing comes in but replies, not even from the gateway", () => {
    const input = chain(run(policy("http://[fdaa::3]:8081")).rules, "input");
    expect(input).toContain("policy drop");
    expect(input).toContain("ct state established,related accept");
    expect(input).not.toContain("saddr");
  });

  test("outbound port 25 is refused before anything is allowed, even to the gateway; 465 and 587 stay open", () => {
    const output = chain(run(policy("http://[fdaa::3]:8081")).rules, "output");
    const lines = output.split("\n").map((l) => l.trim());
    expect(lines.indexOf("tcp dport 25 reject with tcp reset")).toBeGreaterThan(0);
    expect(lines.indexOf("tcp dport 25 reject with tcp reset")).toBeLessThan(lines.indexOf("ip6 daddr @gw6 accept"));
    expect(output).not.toMatch(/\b(465|587)\b/);
    // The private ranges stay out of reach.
    expect(output).toContain("ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } reject");
  });
});
