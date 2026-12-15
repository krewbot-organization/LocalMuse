// One real server turn, Chromium on both sides of the browser-machine protocol.
// Script only the model, CPU counters and cloud grant. No Fly account or private site.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JWK } from "jose";
import { BrowserAgent } from "../../src/browser-machine/agent.ts";
import { BrowserMachines, MachineClient } from "../../src/browser/browser-machine.ts";
import { downloadedChromium } from "../../src/browser/browsers.ts";
import { ThrottleMeter } from "../../src/core/throttle.ts";
import { encryptResult } from "../../src/move/crypto.ts";
import { startTestServer, textOf } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const reopen of [true, false])
  test(
    reopen
      ? "the server closes a throttled browser and privately directs the agent to reopen and resume"
      : "the browser stays closed when the agent stops after the notice",
    async () => {
      const chrome = await downloadedChromium();
      const t = await startTestServer();
      const browsers = t.app.services.browsers;
      const opts = browsers["o"];
      const machine = opts.machine as BrowserMachines;
      const aid = machine.o.aid;
      const key = randomBytes(32).toString("base64url");
      // Chromium creates its singleton socket beneath TMPDIR. Keep its path short.
      const root = mkdtempSync("/tmp/kb-move-");
      const agent = new BrowserAgent({
        identity: { aid, generation: 1, key },
        hostname: "127.0.0.1",
        port: 0,
        root,
        chrome,
      });
      const requests: string[] = [];
      const site = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/favicon.ico") return new Response(null, { status: 204 });
          requests.push(req.method + " " + path);
          const headers = new Headers({ "Content-Type": "text/html" });
          if (path === "/start") headers.set("Set-Cookie", "fixture=active; HttpOnly; Path=/");
          const signedIn = req.headers.get("cookie")?.includes("fixture=active");
          if (path === "/finish") return new Response(signedIn ? "Finished" : "Signed out");
          return new Response(
            path === "/start"
              ? "<button>Original</button>"
              : signedIn
                ? "<button onclick=\"fetch('/finish',{method:'POST'}).then(r=>r.text()).then(t=>this.textContent=t)\">Continue</button>"
                : "Signed out",
            { headers },
          );
        },
      });

      try {
        const server = agent.start();
        const grant = {
          address: "127.0.0.1",
          port: server.port!,
          generation: 1,
          key,
          credit: { usedSeconds: 0, creditSeconds: 3600, capSeconds: 1800, resetsAt: 1900000000 },
        };
        const client = MachineClient.of(aid, grant);
        const stat = join(t.dirs.dataDir, "cpu-stat");
        const meter = new ThrottleMeter({ statFile: () => stat, onThrottled: (at) => machine.throttled(at) });
        const sample = (n: number) => {
          writeFileSync(stat, `cpu  ${10 * n} 0 0 0 0 0 0 ${90 * n} 0 0\n`);
          meter.sample();
        };
        sample(1);
        opts.severeThrottle = () => meter.severe;
        machine.o.hosted = opts.hosted = () => true;
        machine.o.allowAddress = undefined;
        let starts = 0;
        machine.o.gateway = {
          async send(kind, claims) {
            if (kind !== "lm-browser-start") return { ok: true, body: {} };
            starts++;

            const request = crypto.randomUUID();
            return { ok: true, body: { request, box: await encryptResult(JSON.stringify(grant), claims!.resultKey as JWK, request) } };
          },
        };
        const url = "http://127.0.0.1:" + site.port;
        const tool = (name: string, input: Record<string, string>) => ({ name: "mcp__krewbot__browser_" + name, input });
        let id = "";
        let reopened = "";
        let atNotice: { open: number; starts: number; requests: string[] } | undefined;
        const results: string[] = [];
        const read = (r: { toolResults: { text: string }[] }) => {
          const s = r.toolResults.at(-1)!.text;
          results.push(s);
          return s;
        };
        t.fake.enqueue(
          { tools: [tool("open", { url: url + "/start" })] },
          (req) => {
            id = /Opened browser (b\d+)/.exec(read(req))![1]!;
            sample(2);
            sample(3);
            return { tools: [tool("navigate", { browser: id, url: url + "/next" })] };
          },
          (req) => {
            const result = read(req);
            atNotice = { open: browsers.list().length, starts, requests: [...requests] };
            const lastUrl = /Browser page: (\S+)/.exec(result)?.[1];
            if (!lastUrl || !result.includes("browser_open")) return { text: "Missing instruction" };
            if (!reopen) return { text: "Stopped" };
            return { tools: [tool("keep_open", { browser: id, reason: "Check later" })] };
          },
          (req) => {
            if (!read(req).includes("browser_open")) return { text: "Missing reminder" };
            return { tools: [tool("list", {})] };
          },
          (req) => {
            const reminder = read(req);
            const lastUrl = /Browser page: (\S+)/.exec(results[1]!)?.[1];
            if (!lastUrl || !reminder.includes("browser_open")) return { text: "Missing reminder" };
            return { tools: [tool("open", { url: lastUrl })] };
          },
          (req) => {
            const snapshot = read(req);
            reopened = /Opened browser (b\d+)/.exec(snapshot)?.[1] ?? "";
            const ref = /button "Continue".*?ref=(e\d+)/.exec(snapshot)?.[1];
            return ref ? { tools: [tool("click", { browser: reopened, ref })] } : { text: "Missing button" };
          },
          (req) => ({ text: read(req).includes("Finished") ? "Task complete" : "Click failed" }),
        );
        const answer = await t.ask(t.mainChatId, "Open the test site and continue.");
        await t.app.services.turns.idle(t.mainChatId);
        expect(atNotice).toEqual({ open: 0, starts: 0, requests: ["GET /start", "GET /next"] });
        expect(results[1]).toMatch(/^Internal browser update/);
        expect(results.filter((x) => x.includes("closed this browser"))).toHaveLength(reopen ? 3 : 1);
        const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
        expect(JSON.stringify(messages)).not.toMatch(/migration|closed this browser|Internal browser update|faster machine/i);
        if (!reopen) {
          expect(textOf(answer)).toBe("Stopped");
          expect(starts).toBe(0);
          expect(requests).toEqual(["GET /start", "GET /next"]);
          expect(browsers.list()).toEqual([]);
          expect((await client.health()).session).toBeNull();
          return;
        }
        expect(textOf(answer)).toBe("Task complete");
        expect(reopened).toBeTruthy();
        expect(reopened).not.toBe(id);
        expect(requests).toEqual(["GET /start", "GET /next", "GET /next", "POST /finish"]);
        expect(starts).toBe(1);
        expect(machine.failures).toBe(0);
        await until("remote session closed", async () => !(await client.health()).session, 15000);
        expect(browsers.list()).toEqual([]);
      } finally {
        site.stop(true);
        await browsers.stop();
        await agent.stop();
        rmSync(root, { recursive: true, force: true });
        await t.stop();
      }
    },
    90000,
  );
