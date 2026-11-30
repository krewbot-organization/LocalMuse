// Full access turned off stops what the engines started (decisions of 2026-11-15, Q1): their whole process tree.
import { expect, test } from "bun:test";
import { stopProcesses, treeOf } from "../../src/turns/process-tree.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a tree is the root and everything below it, and stopping it ends them all", async () => {
  // A shell with a background job and a foreground one, like a command the assistant ran.
  const root = Bun.spawn(["sh", "-c", "sleep 300 & sleep 300; true"], { stdout: "ignore", stderr: "ignore" });
  let tree: number[] = [];
  for (let i = 0; i < 50 && tree.length < 3; i++) {
    await Bun.sleep(50);
    tree = treeOf([root.pid]);
  }
  expect(tree).toContain(root.pid);
  expect(tree.length).toBe(3);
  expect(treeOf([999_999_999])).toEqual([]);
  stopProcesses(tree);
  await root.exited;
  for (let i = 0; i < 50 && tree.some(alive); i++) await Bun.sleep(50);
  expect(tree.filter(alive)).toEqual([]);
});
