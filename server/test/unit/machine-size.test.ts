import { expect, test } from "bun:test";
import { machineSize } from "../../src/core/machine-size.ts";

test("D233: the Machine's memory names its size, the nearest one", () => {
  expect(machineSize({ FLY_VM_MEMORY_MB: "2048" }, 2)).toBe("base");
  expect(machineSize({ FLY_VM_MEMORY_MB: "4096" }, 4)).toBe("plus");
  expect(machineSize({ FLY_VM_MEMORY_MB: "8192" }, 8)).toBe("pro");
  // Near enough (a size with a little memory more or less), and the memory wins over the CPUs.
  expect(machineSize({ FLY_VM_MEMORY_MB: "3900" }, 2)).toBe("plus");
  expect(machineSize({ FLY_VM_MEMORY_MB: "1024" }, 8)).toBe("base");
  expect(machineSize({ FLY_VM_MEMORY_MB: "16384" }, 2)).toBe("pro");
});

test("without the memory, an exact CPU count; anything else is unknown, never Base", () => {
  expect(machineSize({}, 2)).toBe("base");
  expect(machineSize({}, 4)).toBe("plus");
  expect(machineSize({ FLY_VM_MEMORY_MB: "" }, 8)).toBe("pro");
  expect(machineSize({ FLY_VM_MEMORY_MB: "lots" }, 8)).toBe("pro");
  expect(machineSize({}, 1)).toBeUndefined();
  expect(machineSize({}, 6)).toBeUndefined();
  expect(machineSize({ FLY_VM_MEMORY_MB: "0" }, 12)).toBeUndefined();
});
