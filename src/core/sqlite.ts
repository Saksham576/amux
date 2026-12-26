import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { checkWritePath, privateDir } from "./files.js";

const require = createRequire(import.meta.url);

export interface Db {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  close(): void;
}

type BetterSqlite = typeof import("better-sqlite3");
type NodeSqlite = typeof import("node:sqlite");
const nodeSqlite = (): NodeSqlite => require("node:sqlite");
let BetterCtor: BetterSqlite | null | undefined;

function loadBetter(): BetterSqlite | null {
  if (BetterCtor !== undefined) return BetterCtor;
  try {
    const ctor = require("better-sqlite3") as BetterSqlite;
    // The package may load successfully but lack a working native binding.
    new ctor(":memory:").close();
    BetterCtor = ctor;
  } catch {
    BetterCtor = null;
  }
  return BetterCtor;
}

function openNode(file: string, readOnly: boolean, timeout: number) {
  const db = new (nodeSqlite().DatabaseSync)(file, { readOnly });
  try {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Common statement API used by adapters, state locks and native imports. */
export function openDatabase(file: string, { readonly = false, timeout = 3000 } = {}) {
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw new Error("Invalid SQLite timeout");
  if (!readonly) checkWritePath(file);
  const Ctor = loadBetter();
  return Ctor ? new Ctor(file, { readonly, fileMustExist: readonly, timeout }) : openNode(file, readonly, timeout);
}

function facade(db: ReturnType<typeof openDatabase>): Db {
  let closed = false;
  return {
    all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params as import("node:sqlite").SQLInputValue[]) as T[],
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

function openImmutable(file: string): Db {
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  // Pass the URI string so the SQLite URI parameters survive Node's path conversion.
  return facade(openNode(url.href, true, 3000));
}

function openDirect(file: string): Db {
  if (loadBetter()) {
    try { return facade(openDatabase(file, { readonly: true })); } catch { /* retry with Node */ }
  }
  return facade(openNode(file, true, 3000));
}

const SNAPSHOT_MAX = 256 * 1024 * 1024;

export function openReadonly(file: string): Db {
  try { return openDirect(file); } catch (error) {
    const wal = fs.statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    if (!wal) {
      try { return openImmutable(file); } catch { /* try a private copy */ }
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size + wal > SNAPSHOT_MAX) throw error;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amux-snap-"));
    const snap = path.join(dir, "snapshot.db");
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    try {
      fs.copyFileSync(file, snap);
      if (wal) fs.copyFileSync(file + "-wal", snap + "-wal");
      const db = openDirect(snap);
      return {
        all: db.all,
        close() { try { db.close(); } finally { cleanup(); } },
      };
    } catch (failure) {
      cleanup();
      throw failure;
    }
  }
}

interface Entry { db: Db; timer: NodeJS.Timeout; stat: fs.Stats }
const cache = new Map<string, Entry>();

function evict(db: Db): void {
  try { db.close(); } catch { /* Already removed from the cache, continue shutdown. */ }
}

export function closeCachedDbs(): void {
  for (const { db } of cache.values()) evict(db);
}

export function cachedDb(file: string, ttlMs = 5000): Db {
  const key = path.resolve(file);
  const hit = cache.get(key);
  const stat = fs.statSync(key, { throwIfNoEntry: false });
  const arm = (db: Db) => setTimeout(() => evict(db), ttlMs).unref();
  if (hit) {
    if (stat && hit.stat.dev === stat.dev && hit.stat.ino === stat.ino) {
      clearTimeout(hit.timer);
      hit.timer = arm(hit.db);
      return hit.db;
    }
    evict(hit.db);
  }
  if (!stat) throw new Error(`Database missing: ${file}`);
  const handle = openReadonly(key);
  const db: Db = {
    all: <T>(sql: string, ...params: unknown[]) => {
      try { return handle.all<T>(sql, ...params); }
      catch (error) { evict(db); throw error; }
    },
    close() {
      const entry = cache.get(key);
      if (entry?.db !== db) return;
      clearTimeout(entry.timer);
      cache.delete(key);
      handle.close();
    },
  };
  cache.set(key, { db, timer: arm(db), stat });
  return db;
}

export function withDb<T>(file: string, fn: (db: Db) => T): T {
  const db = openReadonly(file);
  try { return fn(db); } finally { db.close(); }
}

/** Publish a single consistent snapshot, including committed WAL frames. */
export async function backupDb(src: string, dest: string): Promise<void> {
  if (path.resolve(src) === path.resolve(dest)) throw new Error("Backup would overwrite its source");
  privateDir(path.dirname(dest));
  const dir = fs.mkdtempSync(path.join(path.dirname(dest), ".amux-backup-"));
  const tmp = path.join(dir, "backup.db");
  try {
    const db = openDatabase(src, { readonly: true, timeout: 5000 });
    try {
      if ("backup" in db) await db.backup(tmp);
      else if (nodeSqlite().backup) await nodeSqlite().backup(db, tmp);
      else db.prepare("VACUUM INTO ?").run(tmp);
    } finally { db.close(); }
    fs.chmodSync(tmp, 0o600);
    for (const ext of ["-wal", "-shm", "-journal"]) {
      if (fs.existsSync(dest + ext)) throw new Error("Backup destination has SQLite sidecars");
    }
    fs.renameSync(tmp, dest);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Hold an OS-released lock across async work without blocking the event loop while waiting. */
export async function withLock<T>(file: string, run: () => Promise<T>, timeoutMs = 60_000): Promise<T> {
  privateDir(path.dirname(file));
  const lock = openDatabase(file, { timeout: 0 });
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try { lock.exec("BEGIN EXCLUSIVE"); break; }
      catch (error) {
        const e = error as { code?: string; errcode?: number };
        if (!e.code?.startsWith("SQLITE_BUSY") && !(typeof e.errcode === "number" && (e.errcode & 0xff) === 5)) throw error;
        if (Date.now() >= deadline) throw new Error(`Lock timeout: ${path.basename(file)}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return await run();
  } finally { lock.close(); }
}
