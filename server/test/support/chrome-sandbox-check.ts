// CI (Linux): checks that chromeSandboxWorks() agrees with Chromium itself on this machine, by starting the
// downloaded Chromium with its sandbox. Run with the AppArmor user-namespace rule on and off
// (`bun test/support/chrome-sandbox-check.ts off|on`: what the check should find).
import { chromium } from "playwright-core";
import { chromeSandboxWorks } from "../../src/browser/chrome.ts";

const expected = process.argv[2] === "on";
const predicted = chromeSandboxWorks();
const run = Bun.spawnSync([chromium.executablePath(), "--headless=new", "--dump-dom", "about:blank"], { stdout: "pipe", stderr: "pipe" });
const actual = run.exitCode === 0;
console.log(`check says ${predicted ? "on" : "off"}; Chromium with its sandbox ${actual ? "started" : `failed (${run.exitCode})`}`);
if (predicted !== actual || predicted !== expected) {
  console.error(run.stderr.toString().slice(0, 500));
  process.exit(1);
}
