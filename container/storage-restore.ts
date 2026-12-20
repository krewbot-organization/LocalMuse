// The storage folder's index restored from the bucket (container/storage.sh restore), run as root at boot:
//   fetch OUT        the newest hourly copy JuiceFS keeps in the bucket (<NAME>/meta/dump-<UTC time>.json.gz, under
//                    the folder's name) into OUT; ENDPOINT, BUCKET, NAME, ACCESS_KEY, SECRET_KEY from the environment.
//   key DB PEMFILE   the loaded index's settings get the folder's key back: JuiceFS's copies write "removed" in its
//                    place, and an encrypted folder can't be read without it.
import { Database } from "bun:sqlite";
import { chmodSync, readFileSync } from "node:fs";

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "fetch" && a) {
  const e = process.env;
  const s3 = new Bun.S3Client({ endpoint: e.ENDPOINT, bucket: e.BUCKET, accessKeyId: e.ACCESS_KEY, secretAccessKey: e.SECRET_KEY });
  let newest = "";
  let token: string | undefined;
  do {
    const page = await s3.list({ prefix: `${e.NAME}/meta/dump-`, ...(token ? { continuationToken: token } : {}) });
    // The names sort by time (dump-2026-12-20-140000.json.gz).
    for (const o of page.contents ?? []) if (o.key.endsWith(".json.gz") && o.key > newest) newest = o.key;
    token = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (token);
  if (!newest) throw new Error("no index copy in the bucket");
  await Bun.write(a, s3.file(newest));
  chmodSync(a, 0o600);
  console.log(`storage-restore: fetched ${newest}`);
} else if (cmd === "key" && a && b) {
  const db = new Database(a);
  const row = db.query("SELECT value FROM jfs_setting WHERE name = 'format'").get() as { value: string } | null;
  if (!row) throw new Error("no settings in the index");
  const format = JSON.parse(row.value);
  // Plain here: the boot's `juicefs config --encrypt-secret` encrypts it as JuiceFS keeps it.
  format.EncryptKey = readFileSync(b, "utf8");
  format.KeyEncrypted = false;
  db.run("UPDATE jfs_setting SET value = ? WHERE name = 'format'", [JSON.stringify(format)]);
  db.close();
  console.log("storage-restore: key put back");
} else {
  console.error("usage: storage-restore.ts fetch OUT | key DB PEMFILE");
  process.exit(2);
}
