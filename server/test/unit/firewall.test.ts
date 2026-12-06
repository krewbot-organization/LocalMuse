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

  test("only the server's user may reach the browser machine's one address (set at run time), on its port, before the private ranges are refused", () => {
    const me = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
    const uid = Bun.spawnSync(["id", "-u"]).stdout.toString().trim();
    const r = run(policy("http://[fdaa::3]:8081"), { KREWBOT_SERVER_USER: me });
    expect(r.rules).toContain("set browser6 { type ipv6_addr; }");
    const lines = chain(r.rules, "output")
      .split("\n")
      .map((l) => l.trim());
    const rule = `meta skuid ${uid} ip6 daddr @browser6 tcp dport 8801 accept`;
    expect(lines).toContain(rule);
    expect(lines.indexOf(rule)).toBeLessThan(lines.indexOf("ip6 daddr { fc00::/7, fe80::/10 } reject"));
    // No such user (a test container): no such rule, so nobody reaches it.
    expect(run(policy("http://[fdaa::3]:8081"), { KREWBOT_SERVER_USER: "no-such-user-krewbot" }).rules).not.toContain("skuid");
  });
});

const BROWSER = resolve(import.meta.dir, "../../../container/browser-firewall.sh");

/** browser-firewall.sh on this browser.json, with a stand-in nft. */
function runBrowser(config: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-bfw-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "nft"), `#!/bin/sh\ncat > "${dir}/rules"\n`);
  chmodSync(join(dir, "bin", "nft"), 0o755);
  writeFileSync(join(dir, "browser.json"), JSON.stringify(config));
  const r = Bun.spawnSync(["sh", BROWSER], {
    env: { PATH: `${dir}/bin:/usr/bin:/bin`, KREWBOT_BROWSER_CONFIG: join(dir, "browser.json") },
    stderr: "pipe",
  });
  let rules = "";
  try {
    rules = readFileSync(join(dir, "rules"), "utf8");
  } catch {
    // none written
  }
  rmSync(dir, { recursive: true, force: true });
  return { ok: r.exitCode === 0, rules };
}

describe("the browser machine's firewall", () => {
  test("inbound only from its own assistant, on the agent's port; outbound never to a private address", () => {
    const r = runBrowser({ aid: "a", generation: 1, assistant: "fdaa:0:1:a7b::2", port: 8801 });
    expect(r.ok).toBe(true);
    const input = chain(r.rules, "input");
    expect(input).toContain("policy drop");
    expect(input).toContain("ip6 saddr fdaa:0:1:a7b::2 tcp dport 8801 accept");
    expect(input.match(/saddr/g)).toHaveLength(1);
    const output = chain(r.rules, "output");
    expect(output).toContain("ip6 daddr { fc00::/7, fe80::/10 } reject");
    expect(output).toContain("tcp dport 25 reject with tcp reset");
    expect(output).not.toContain("@gw");
  });

  test("no assistant address, or something that isn't one: it doesn't start", () => {
    expect(runBrowser({ aid: "a" }).ok).toBe(false);
    expect(runBrowser({ assistant: "10.0.0.1" }).ok).toBe(false);
    expect(runBrowser({ assistant: "fdaa::1 } accept; ip saddr 0.0.0.0/0" }).ok).toBe(false);
  });
});
