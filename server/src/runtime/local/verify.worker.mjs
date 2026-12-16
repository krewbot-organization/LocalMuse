// Embedded in the server so a downloaded runtime never supplies its own verifier.
import { parentPort, workerData } from "node:worker_threads";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, readdirSync, openSync, readSync, closeSync, constants, realpathSync } from "node:fs";
import { join, isAbsolute, sep } from "node:path";
import { Buffer } from "node:buffer";

const buffer = Buffer.allocUnsafe(1024 * 1024);
function hashFile(path) {
  const hash = createHash("sha256");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (!size) return hash.digest("hex");
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
}

// Include names, directory structure, executable bits and Python's relative links.
// Never walk a directory through a symlink. Reject links outside this runtime.
function runtimeDigest(root) {
  if (!lstatSync(root).isDirectory()) throw new Error("Invalid runtime root");
  const prefix = realpathSync(root) + sep;
  const digest = createHash("sha256");
  function visit(parent) {
    for (const entry of readdirSync(join(root, parent), { encoding: "buffer" }).sort(Buffer.compare)) {
      const name = entry.toString();
      if (!Buffer.from(name).equals(entry)) throw new Error("Invalid runtime filename");
      const relative = join(parent, name);
      const path = join(root, relative);
      const stat = lstatSync(path);
      let value;
      if (stat.isDirectory()) value = ["directory"];
      else if (stat.isFile() && stat.nlink === 1) value = ["file", stat.mode & 0o111, hashFile(path)];
      else if (stat.isSymbolicLink()) {
        const link = readlinkSync(path);
        if (isAbsolute(link) || !realpathSync(path).startsWith(prefix)) throw new Error("External runtime link");
        value = ["link", link];
      } else throw new Error("Invalid runtime entry");
      digest.update(JSON.stringify([relative, ...value]) + "\n");
      if (stat.isDirectory()) visit(relative);
    }
  }
  visit("");
  return digest.digest("hex");
}
parentPort.postMessage(workerData.runtime ? runtimeDigest(workerData.runtime) : workerData.paths.map(hashFile));
