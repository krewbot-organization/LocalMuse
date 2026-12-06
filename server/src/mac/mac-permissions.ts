// Settings → Privacy & Security (design §13): the macOS permissions KrewBot may ask for, as the Mac app
// reads them without asking (its non-agent tool mac_permissions). The server only relays them, so a device
// other than the Mac (the iPhone) sees the same list, read-only.
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { logger } from "../core/log.ts";
import { MacPermission } from "../protocol/models.ts";
import { type MacBridge, OWNER } from "./mac-bridge.ts";

const log = logger("mac");
export const PERMISSIONS_TOOL = "mac_permissions";
const List = Type.Array(MacPermission, { maxItems: 50 });

/** connected false: no Mac app that can tell is connected now. `ids`: only these (the access cards' checks). */
/** `account`: whose Mac (MacBridge OWNER, or a guest's own: security #15). */
export async function macPermissions(
  bridge: MacBridge,
  ids?: string[],
  account = OWNER,
): Promise<{ connected: boolean; permissions: MacPermission[] }> {
  if (!bridge.has(PERMISSIONS_TOOL, account)) return { connected: false, permissions: [] };
  const r = await bridge.call(PERMISSIONS_TOOL, ids ? { ids } : {}, false, undefined, account);
  if (r.isError) {
    log.warn("the Mac couldn't list its permissions", { error: r.text.slice(0, 200) });
    return { connected: bridge.connectedFor(account), permissions: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.text);
  } catch {
    parsed = undefined;
  }
  if (!Value.Check(List, parsed)) {
    log.warn("the Mac's permissions list doesn't fit the schema");
    return { connected: true, permissions: [] };
  }
  return { connected: true, permissions: parsed };
}
