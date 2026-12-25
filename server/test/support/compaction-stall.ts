// A stand-in for the database check's child process: takes the write lock, as VACUUM does, writes a row it never
// commits, and waits until it's killed.
import { Database } from "bun:sqlite";

const db = new Database(process.argv[2]!, { readwrite: true, create: false });
db.run("PRAGMA busy_timeout=0");
db.query("PRAGMA journal_mode").values(); // opens the WAL before the lock is taken
db.run("BEGIN IMMEDIATE");
db.run("INSERT INTO kv (key, value) VALUES ('stand-in.uncommitted', 'x')");
// Referenced from the timer: a connection nothing refers to is closed by the garbage collector, and its lock with it.
setInterval(() => db.inTransaction, 60_000);
