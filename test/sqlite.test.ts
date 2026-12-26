import fs from "node:fs";
import os from "node:os";
import { DatabaseSync, backup } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();
afterEach(() => vi.doUnmock("node:module"));

function nodeOnly(ctor: typeof DatabaseSync = DatabaseSync) {
  vi.doMock("node:module", () => ({
    createRequire: () => (name: string) => {
      if (name === "node:sqlite") return { DatabaseSync: ctor, backup };
      throw new Error("No native addon");
    },
  }));
}

function seed(name = "db", value = 1) {
  const db = new DatabaseSync(file(name));
  db.exec("CREATE TABLE test(n)");
  db.prepare("INSERT INTO test VALUES (?)").run(value);
  db.close();
  return file(name);
}

it.each([false, true])("opens read-only special paths and preserves committed WAL frames (Node only %s)", async (fallback) => {
  if (fallback) nodeOnly();
  const { withDb, backupDb } = await import("../src/core/sqlite.js");
  const src = seed("a#b ?%23 %.sqlite");
  const dest = file("saved #?.db");
  const live = new DatabaseSync(src);
  try {
    live.exec("PRAGMA journal_mode=WAL; INSERT INTO test VALUES (2)");
    expect(fs.statSync(src + "-wal").size).toBeGreaterThan(0);
    await backupDb(src, dest);
    expect(withDb(dest, (db) => db.all("SELECT * FROM test"))).toEqual([{ n: 1 }, { n: 2 }]);
    expect(() => withDb(src, (db) => db.all("DELETE FROM test"))).toThrow();
  } finally { live.close(); }
});

it.each([false, true])("publishes over an old backup with missing or empty WAL (%s)", async (empty) => {
  nodeOnly();
  const { withDb, backupDb } = await import("../src/core/sqlite.js");
  const src = seed();
  if (empty) fs.writeFileSync(src + "-wal", "");
  const dest = seed("saved", 99);
  await backupDb(src, dest);
  expect(withDb(dest, (db) => db.all("SELECT * FROM test"))).toEqual([{ n: 1 }]);
  expect(fs.existsSync(dest + "-wal")).toBe(false);
});

it("preserves an existing backup and removes temporary data if publication fails", async () => {
  nodeOnly();
  const { backupDb } = await import("../src/core/sqlite.js");
  const src = seed();
  fs.writeFileSync(file("previous"), "previous");
  vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("locked"); });
  await expect(backupDb(src, file("previous"))).rejects.toThrow("locked");
  expect(fs.readFileSync(file("previous"), "utf8")).toBe("previous");
  expect(fs.readdirSync(file()).sort()).toEqual(["db", "previous"]);
});

it("encodes the immutable URI exactly once when direct open fails", async () => {
  const src = seed("space %23#?.db");
  const opened: string[] = [];
  nodeOnly(class extends DatabaseSync {
    constructor(name: string, opts: object) {
      opened.push(name);
      if (name === src) throw new Error("direct denied");
      super(name, opts);
    }
  } as typeof DatabaseSync);
  const { withDb } = await import("../src/core/sqlite.js");
  expect(withDb(src, (db) => db.all("SELECT * FROM test"))).toEqual([{ n: 1 }]);
  expect(opened[1]).toContain("space%20%2523%23%3F.db?immutable=1");
  expect(opened).toHaveLength(2);
});

it.each(["copy", "open", "close"])("cleans snapshot directories after %s failure", async (phase) => {
  const src = seed();
  vi.spyOn(os, "tmpdir").mockReturnValue(file());
  nodeOnly(class extends DatabaseSync {
    constructor(name: string, opts: object) {
      if (!name.includes("amux-snap-") || phase === "open") throw new Error("open");
      super(name, opts);
    }
    close() { super.close(); throw new Error("close"); }
  } as typeof DatabaseSync);
  if (phase === "copy") vi.spyOn(fs, "copyFileSync").mockImplementationOnce(() => { throw new Error("copy"); });
  const { openReadonly } = await import("../src/core/sqlite.js");
  expect(() => openReadonly(src).close()).toThrow(phase);
  expect(fs.readdirSync(file())).toEqual(["db"]);
});

it("evicts closed, replaced and expired handles, clearing all timers on shutdown", async () => {
  vi.useFakeTimers();
  const { cachedDb, closeCachedDbs } = await import("../src/core/sqlite.js");
  const src = seed();
  try {
    const first = cachedDb(src, 50);
    vi.advanceTimersByTime(40);
    expect(cachedDb(src, 50)).toBe(first);
    vi.advanceTimersByTime(20);
    expect(first.all("SELECT * FROM test")).toEqual([{ n: 1 }]);
    first.close();
    const second = cachedDb(src, 50);
    expect(second).not.toBe(first);
    fs.renameSync(seed("new", 2), src);
    const third = cachedDb(src, 50);
    expect(() => second.all("SELECT 1")).toThrow();
    expect(third.all("SELECT * FROM test")).toEqual([{ n: 2 }]);
    vi.advanceTimersByTime(51);
    expect(() => third.all("SELECT 1")).toThrow();
    cachedDb(src);
  } finally { closeCachedDbs(); }
  expect(vi.getTimerCount()).toBe(0);
});

it("releases the cross-process lock after failure and bounds contention", async () => {
  const { withLock } = await import("../src/core/sqlite.js");
  const lock = file("lock");
  await withLock(lock, async () => {
    await expect(withLock(lock, async () => {}, 0)).rejects.toThrow("Lock timeout");
  });
  await expect(withLock(lock, async () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
  await expect(withLock(lock, async () => 3)).resolves.toBe(3);
});

it.each([{ errcode: 261 }, { errcode: 517 }, { code: "SQLITE_BUSY_RECOVERY" }, { code: "SQLITE_BUSY_SNAPSHOT" }])(
  "retries extended busy results %j and runs the callback once", async (busy) => {
    let attempts = 0;
    nodeOnly(class extends DatabaseSync {
      exec(sql: string) {
        if (sql === "BEGIN EXCLUSIVE" && ++attempts === 1) throw Object.assign(new Error("busy"), busy);
        super.exec(sql);
      }
    });
    const { withLock } = await import("../src/core/sqlite.js");
    const run = vi.fn(async () => 42);
    expect(await withLock(file("busy.db"), run, 2000)).toBe(42);
    expect(attempts).toBe(2);
    expect(run).toHaveBeenCalledOnce();
  },
);
