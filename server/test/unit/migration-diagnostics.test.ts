// A refusal in a move's checks says who was refused and what the folder was then (seen now and then on a cloud move's
// target: "EPERM: operation not permitted, mkdir '/data/browser'").
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refusalDetail } from "../../src/migration/diagnostics.ts";

const proc: Record<string, string> = {
  "/proc/self/status": "Name:\tbun\nUid:\t999\t999\t999\t999\nGid:\t999\t999\t999\t999\nGroups:\t999 2000 \nNoNewPrivs:\t0\nSeccomp:\t0\n",
  "/proc/mounts": "/dev/vda / ext4 rw 0 0\nvol /data fuse.example rw,default_permissions,allow_other 0 0\n",
};
const read = (path: string) => proc[path] ?? "";
const refused = (code: string, path: string) =>
  Object.assign(new Error(`${code}: operation not permitted, mkdir '${path}'`), { code, path });

test("an EPERM on Linux: the process, its user and restrictions, the folder's owner and mode, and its mount", () => {
  const dir = mkdtempSync(join(tmpdir(), "refusal-"));
  const why = refusalDetail(refused("EPERM", join(dir, "browser")), { platform: "linux", read, uptime: 42 });
  expect(why).toContain(`pid ${process.pid}, up 42 s`);
  expect(why).toContain("Uid 999 999 999 999; Gid 999 999 999 999; Groups 999 2000; NoNewPrivs 0; Seccomp 0");
  expect(why).toMatch(new RegExp(`${dir} \\d+:\\d+ 7\\d\\d`));
  expect(why).toEndWith("on / ext4 (rw)");
  // The longest mount point the folder is under.
  const data = refusalDetail(refused("EACCES", "/data/browser"), { platform: "linux", read, uptime: 1 });
  expect(data).toContain("/data: ");
  expect(data).toEndWith("on /data fuse.example (rw,default_permissions,allow_other)");
});

test("anything else, or another system: no detail", () => {
  expect(refusalDetail(refused("ENOENT", "/x/y"), { platform: "linux", read })).toBeUndefined();
  expect(refusalDetail(new Error("no code"), { platform: "linux", read })).toBeUndefined();
  expect(refusalDetail(refused("EPERM", "/x/y"), { platform: "darwin", read })).toBeUndefined();
});
