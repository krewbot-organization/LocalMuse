// UX-18: devices that share a name are numbered in pairing order wherever they're listed.
import { expect, test } from "bun:test";
import { deviceLabel, deviceLabels } from "../../src/devices/names.ts";

const d = (id: string, name: string, pairedAt: number) => ({ id, name, pairedAt });

test("the first keeps its name; later ones with the same name are numbered in pairing order", () => {
  const list = [d("c", "iPhone 15 Pro", 30), d("a", "iPhone 15 Pro", 10), d("m", "Lee's MacBook Pro", 5), d("b", "iphone 15 pro ", 20)];
  expect(Object.fromEntries(deviceLabels(list))).toEqual({
    m: "Lee's MacBook Pro",
    a: "iPhone 15 Pro",
    b: "iphone 15 pro (2)",
    c: "iPhone 15 Pro (3)",
  });
});

test("Macs that share a name are numbered too; distinct names are left alone; removing one renumbers the rest", () => {
  const macs = [d("x", "MacBook Air", 1), d("y", "MacBook Air", 2), d("z", "iPad Air 11-inch (M2)", 3)];
  expect(deviceLabel(macs[1]!, macs)).toBe("MacBook Air (2)");
  expect(deviceLabel(macs[2]!, macs)).toBe("iPad Air 11-inch (M2)");
  expect(deviceLabel(macs[1]!, macs.slice(1))).toBe("MacBook Air");
});
