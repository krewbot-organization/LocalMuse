/**
 * The login Keychain through Security.framework, called in-process (Bun FFI). Values never leave this
 * process: no `security` subprocess, nothing on a command line or a pipe, and no length limit (the
 * `security -i` it replaces cut lines at 4096 bytes, which truncated OAuth tokens; 2026-11-15).
 *
 * An item written here trusts the program that wrote it: the signed krewbot-server in the app (its
 * Developer ID designated requirement, so later builds keep access), or `bun` when run from source.
 * Items the `security` tool wrote earlier trust only that tool: they're read once through it and written
 * again here, marked with MARK in their comment so they're told apart without reading their data.
 */
import { dlopen, FFIType, read, toArrayBuffer, type Pointer } from "bun:ffi";

/** Comment on items this module wrote (attributes are readable without asking the user). */
export const MARK = "KrewBot server";

const errSecItemNotFound = -25300;

const T = FFIType;
const RTLD_NOW = 2;
const UTF8 = 0x08000100;

const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");

/** CoreFoundation and Security, loaded on first use (macOS only). */
function load() {
  const sys = dlopen("/usr/lib/libSystem.B.dylib", {
    dlopen: { args: [T.ptr, T.i32], returns: T.ptr },
    dlsym: { args: [T.ptr, T.ptr], returns: T.ptr },
  });
  const CF_PATH = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
  const SEC_PATH = "/System/Library/Frameworks/Security.framework/Security";
  const cf = dlopen(CF_PATH, {
    CFStringCreateWithCString: { args: [T.ptr, T.ptr, T.u32], returns: T.ptr },
    CFStringGetLength: { args: [T.ptr], returns: T.i64 },
    CFStringGetMaximumSizeForEncoding: { args: [T.i64, T.u32], returns: T.i64 },
    CFStringGetCString: { args: [T.ptr, T.ptr, T.i64, T.u32], returns: T.bool },
    CFDataCreate: { args: [T.ptr, T.ptr, T.i64], returns: T.ptr },
    CFDataGetLength: { args: [T.ptr], returns: T.i64 },
    CFDataGetBytePtr: { args: [T.ptr], returns: T.ptr },
    CFDictionaryCreate: { args: [T.ptr, T.ptr, T.ptr, T.i64, T.ptr, T.ptr], returns: T.ptr },
    CFDictionaryGetValue: { args: [T.ptr, T.ptr], returns: T.ptr },
    CFArrayGetCount: { args: [T.ptr], returns: T.i64 },
    CFArrayGetValueAtIndex: { args: [T.ptr, T.i64], returns: T.ptr },
    CFRelease: { args: [T.ptr], returns: T.void },
  }).symbols;
  const sec = dlopen(SEC_PATH, {
    SecItemCopyMatching: { args: [T.ptr, T.ptr], returns: T.i32 },
    SecItemAdd: { args: [T.ptr, T.ptr], returns: T.i32 },
    SecItemUpdate: { args: [T.ptr, T.ptr], returns: T.i32 },
    SecItemDelete: { args: [T.ptr], returns: T.i32 },
  }).symbols;

  // The constants are exported data (CFStringRef variables, callback structs): find them with dlsym.
  const handles = [CF_PATH, SEC_PATH].map((p) => sys.symbols.dlopen(cstr(p), RTLD_NOW));
  const address = (name: string): Pointer => {
    for (const h of handles) {
      const a = sys.symbols.dlsym(h, cstr(name)) as Pointer | null;
      if (a) return a;
    }
    throw new Error(`Keychain: ${name} not found`);
  };
  const value = (name: string) => read.ptr(address(name)) as Pointer;
  const k = {
    class: value("kSecClass"),
    genericPassword: value("kSecClassGenericPassword"),
    service: value("kSecAttrService"),
    account: value("kSecAttrAccount"),
    comment: value("kSecAttrComment"),
    valueData: value("kSecValueData"),
    returnData: value("kSecReturnData"),
    returnAttributes: value("kSecReturnAttributes"),
    matchLimit: value("kSecMatchLimit"),
    matchLimitOne: value("kSecMatchLimitOne"),
    matchLimitAll: value("kSecMatchLimitAll"),
    true: value("kCFBooleanTrue"),
    keyCallbacks: address("kCFTypeDictionaryKeyCallBacks"),
    valueCallbacks: address("kCFTypeDictionaryValueCallBacks"),
  };
  return { cf, sec, k };
}

let lib: ReturnType<typeof load> | undefined;
const L = () => (lib ??= load());

/** Objects created during one call, released at its end. */
class Scope {
  private owned: Pointer[] = [];
  own<P extends Pointer | null>(p: P): P {
    if (p) this.owned.push(p);
    return p;
  }
  string(s: string): Pointer {
    const p = this.own(L().cf.CFStringCreateWithCString(null, cstr(s), UTF8) as Pointer | null);
    if (!p) throw new Error("Keychain: couldn't make a string");
    return p;
  }
  data(bytes: Buffer): Pointer {
    const p = this.own(L().cf.CFDataCreate(null, bytes.length ? bytes : Buffer.alloc(1), bytes.length) as Pointer | null);
    if (!p) throw new Error("Keychain: couldn't make data");
    return p;
  }
  dict(entries: Array<[Pointer, Pointer]>): Pointer {
    const keys = new BigUint64Array(entries.map(([key]) => BigInt(key)));
    const values = new BigUint64Array(entries.map(([, v]) => BigInt(v)));
    const { k } = L();
    const p = this.own(L().cf.CFDictionaryCreate(null, keys, values, entries.length, k.keyCallbacks, k.valueCallbacks) as Pointer | null);
    if (!p) throw new Error("Keychain: couldn't make a query");
    return p;
  }
  /** Runs SecItemCopyMatching; the result (if any) is released with the scope. */
  copyMatching(query: Pointer): { status: number; result: Pointer | null } {
    const out = new BigUint64Array(1);
    const status = L().sec.SecItemCopyMatching(query, out);
    const result = status === 0 && out[0] ? (Number(out[0]) as Pointer) : null;
    return { status, result: this.own(result) };
  }
  release() {
    for (const p of this.owned.reverse()) L().cf.CFRelease(p);
    this.owned = [];
  }
}

function scoped<R>(f: (s: Scope) => R): R {
  const s = new Scope();
  try {
    return f(s);
  } finally {
    s.release();
  }
}

function readString(p: Pointer | null): string | undefined {
  if (!p) return undefined;
  const { cf } = L();
  const size = Number(cf.CFStringGetMaximumSizeForEncoding(cf.CFStringGetLength(p), UTF8)) + 1;
  const buf = Buffer.alloc(size);
  if (!cf.CFStringGetCString(p, buf, size, UTF8)) return undefined;
  return buf.toString("utf8", 0, buf.indexOf(0));
}

function readData(p: Pointer): Buffer {
  const { cf } = L();
  const len = Number(cf.CFDataGetLength(p));
  if (len === 0) return Buffer.alloc(0);
  return Buffer.from(Buffer.from(toArrayBuffer(cf.CFDataGetBytePtr(p)!, 0, len)));
}

function check(status: number, what: string) {
  if (status !== 0) throw new Error(`Keychain ${what} failed (OSStatus ${status})`);
}

/** The item's base query: a generic password by service and account. */
function itemQuery(s: Scope, service: string, account: string, more: Array<[Pointer, Pointer]> = []) {
  const { k } = L();
  return s.dict([[k.class, k.genericPassword], [k.service, s.string(service)], [k.account, s.string(account)], ...more]);
}

/** Whether the item exists, and whether this module wrote it (from its attributes: no data, no prompt). */
export function itemInfo(service: string, account: string): { exists: false } | { exists: true; ours: boolean } {
  return scoped((s) => {
    const { k, cf } = L();
    const { status, result } = s.copyMatching(
      itemQuery(s, service, account, [
        [k.returnAttributes, k.true],
        [k.matchLimit, k.matchLimitOne],
      ]),
    );
    if (status === errSecItemNotFound) return { exists: false } as const;
    check(status, "lookup");
    return { exists: true, ours: readString(cf.CFDictionaryGetValue(result!, k.comment) as Pointer | null) === MARK } as const;
  });
}

/** The item's value; undefined when there's none. Asks the user only if the item doesn't trust this program. */
export function readItem(service: string, account: string): Buffer | undefined {
  return scoped((s) => {
    const { k } = L();
    const { status, result } = s.copyMatching(
      itemQuery(s, service, account, [
        [k.returnData, k.true],
        [k.matchLimit, k.matchLimitOne],
      ]),
    );
    if (status === errSecItemNotFound) return undefined;
    check(status, "read");
    return readData(result!);
  });
}

/** Writes the item's value: updates one this module wrote, or adds a new one marked as ours. */
export function writeItem(service: string, account: string, value: Buffer, existing: "ours" | "none"): void {
  scoped((s) => {
    const { k, sec } = L();
    if (existing === "ours") {
      const status = sec.SecItemUpdate(itemQuery(s, service, account), s.dict([[k.valueData, s.data(value)]]));
      if (status !== errSecItemNotFound) return check(status, "update");
    }
    check(
      sec.SecItemAdd(
        itemQuery(s, service, account, [
          [k.valueData, s.data(value)],
          [k.comment, s.string(MARK)],
        ]),
        null,
      ),
      "add",
    );
  });
}

/** Deletes an item this module wrote. */
export function deleteItem(service: string, account: string): void {
  scoped((s) => {
    const status = L().sec.SecItemDelete(itemQuery(s, service, account));
    if (status !== errSecItemNotFound) check(status, "delete");
  });
}

/** The account names of the service's items (attributes only: no data, no prompt). */
export function listItems(service: string): string[] {
  return scoped((s) => {
    const { k, cf } = L();
    const query = s.dict([
      [k.class, k.genericPassword],
      [k.service, s.string(service)],
      [k.returnAttributes, k.true],
      [k.matchLimit, k.matchLimitAll],
    ]);
    const { status, result } = s.copyMatching(query);
    if (status === errSecItemNotFound) return [];
    check(status, "list");
    const names: string[] = [];
    const n = Number(cf.CFArrayGetCount(result!));
    for (let i = 0; i < n; i++) {
      const name = readString(cf.CFDictionaryGetValue(cf.CFArrayGetValueAtIndex(result!, i) as Pointer, k.account) as Pointer | null);
      if (name !== undefined) names.push(name);
    }
    return [...new Set(names)];
  });
}
