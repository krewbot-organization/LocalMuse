// The checks on a migration target before the handoff (design §17): the engine starts and a model call
// works, the browser starts. Any failure keeps the old server in charge. Tailscale
// isn't checked: the devices follow through the relay (2026-11-12).
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Services } from "../app.ts";
import { logger } from "../core/log.ts";

const log = logger("migration");

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

async function check(name: string, run: () => Promise<string | undefined>): Promise<Check> {
  try {
    return { name, ok: true, detail: await run() };
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runDiagnostics(s: Services): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(
    await check("Engine and model", async () => {
      if (s.settings.model.status === "not_configured") return "No model set up yet";
      const r = await s.turns.runHidden({
        chatId: s.chats.mainChatId(),
        passId: "migration-check",
        prompt: "This is a connectivity check. Reply with just: OK",
        timeZone: "UTC",
        refuse: () => "No tools during the connectivity check",
      });
      if (!r.ok) throw new Error(r.error ?? "The model call failed");
      return `${s.settings.model.provider} replied`;
    }),
  );
  checks.push(
    await check("Browser", async () => {
      try {
        const { id } = await s.browsers.openPage(s.chats.mainChatId(), "about:blank");
        await s.browsers.close(id, "a setup check");
        return "started";
      } catch (err) {
        // A refusal seen only now and then on a cloud move's target: the next one says who was refused, and what the
        // folder and its mount were at that moment.
        const why = refusalDetail(err);
        if (!why) throw err;
        log.warn("the browser check was refused", { error: String(err), why });
        throw new Error(`${err instanceof Error ? err.message : String(err)} (${why})`, { cause: err });
      }
    }),
  );
  return checks;
}

/**
 * For a file-system refusal (EPERM or EACCES) on Linux: this process (its pid, how long it has run, its user, groups and
 * restrictions), and the refused path's folder (owner, mode, and the mount it is on). Undefined for anything else.
 */
export function refusalDetail(
  err: unknown,
  o: { platform?: string; read?: (path: string) => string; uptime?: number } = {},
): string | undefined {
  const e = err as { code?: string; path?: string } | undefined;
  if ((o.platform ?? process.platform) !== "linux" || (e?.code !== "EPERM" && e?.code !== "EACCES") || !e.path) return undefined;
  const read = o.read ?? ((path: string) => readFileSync(path, "utf8"));
  const parts = [`pid ${process.pid}, up ${Math.round(o.uptime ?? process.uptime())} s`];
  try {
    const status = read("/proc/self/status");
    for (const key of ["Uid", "Gid", "Groups", "NoNewPrivs", "Seccomp"]) {
      const m = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(status);
      if (m) parts.push(`${key} ${m[1]!.trim().replace(/\s+/g, " ")}`);
    }
  } catch {
    // No /proc: the rest still says something.
  }
  const dir = dirname(e.path);
  try {
    const st = statSync(dir);
    parts.push(`${dir} ${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`);
  } catch (x) {
    parts.push(`${dir}: ${x instanceof Error ? x.message : String(x)}`);
  }
  try {
    const under = (mountPoint: string) => dir === mountPoint || dir.startsWith(mountPoint === "/" ? "/" : `${mountPoint}/`);
    const mount = read("/proc/mounts")
      .split("\n")
      .map((line) => line.split(" "))
      .filter((f) => f[1] && under(f[1]))
      .sort((a, b) => b[1]!.length - a[1]!.length)[0];
    if (mount) parts.push(`on ${mount[1]} ${mount[2]} (${mount[3]})`);
  } catch {
    // No /proc/mounts.
  }
  return parts.join("; ");
}
