import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { isolatedHome } from "./fixtures.js";
import { writeFileAtomic } from "../src/core/files.js";
import { isWithin, validRoot, normRoot } from "../src/core/paths.js";
import { findProjectForPath, routeSessions } from "../src/core/router.js";
import { ProjectStore } from "../src/core/store.js";

const file = isolatedHome();

it.each(["null", "[1]", "{", "42"])("recovers defaults from corrupt config %s", async (bad) => {
  fs.writeFileSync(file("config.json"), bad);
  const { loadConfig, DEFAULT_CONFIG } = await import("../src/core/config.js");
  expect(loadConfig()).toEqual(DEFAULT_CONFIG);
  loadConfig().projects.exclude.push("test");
  expect(DEFAULT_CONFIG.projects.exclude).toEqual([]);
});

it("retains false and zero, discards unknown keys and validates numeric fields", async () => {
  fs.writeFileSync(file("config.json"), '{"__proto__":{"bad":1},"codexBin":{},"projects":{"exclude":["a",7],"propagateDeletes":false,"maxAutoDeletes":0},"context":{"constructor":1,"debounceMs":0,"windowEvents":0,"backfillDays":-1}}');
  const { loadConfig, saveConfig } = await import("../src/core/config.js");
  const cfg = loadConfig();
  expect(cfg).toEqual({ projects: { exclude: ["a"], propagateDeletes: false, maxAutoDeletes: 0 },
    context: { backfillDays: 0, debounceMs: 0, windowEvents: 400 } });
  saveConfig(cfg);
  expect(loadConfig()).toEqual(cfg);
});

it.each(["writeFileSync", "renameSync"] as const)("preserves old data when %s fails", (method) => {
  const target = file("state");
  writeFileAtomic(target, "old");
  vi.spyOn(fs, method).mockImplementationOnce(() => { throw new Error("disk"); });
  expect(() => writeFileAtomic(target, "new")).toThrow("disk");
  expect(fs.readFileSync(target, "utf8")).toBe("old");
  expect(fs.readdirSync(file())).toEqual(["state"]);
});

it("uses distinct private files under a fixed clock", () => {
  vi.useFakeTimers();
  const rename = vi.spyOn(fs, "renameSync");
  writeFileAtomic(file("state"), "one");
  writeFileAtomic(file("state"), "two");
  expect(rename.mock.calls[0][0]).not.toEqual(rename.mock.calls[1][0]);
  expect(fs.statSync(file("state")).mode & 0o077).toBe(0);
});

it("routes ..-prefixed child names and rejects parent escapes and prefix siblings", () => {
  const projects = [{ key: "a", name: "a", roots: ["/p"] }, { key: "b", name: "b", roots: ["/p/..cache"] }];
  const session = { harness: "codex", id: "s", file: "", paths: ["/p", "/p/..cache/x"], updatedAt: 0 };
  expect(routeSessions([session], projects).get("b")).toEqual([session]);
  expect(findProjectForPath("/p/..cache/x", projects)?.key).toBe("b");
  expect(isWithin("/p/../x", "/p")).toBe(false);
  expect(isWithin("/proj", "/p")).toBe(false);
  expect(isWithin("/p/.", "/p")).toBe(true);
});

it("normalizes local URIs without double decoding or accepting malformed roots", () => {
  expect(normRoot(pathToFileURL(file("# %23 ?")).href)).toBe(file("# %23 ?"));
  expect(validRoot("file:///a%zz")).toBe(false);
  expect(validRoot("file://remote/a")).toBe(false);
  expect(() => normRoot("file:///a%zz")).not.toThrow();
});

it("filters unusable cursors and malformed state and events", () => {
  const store = new ProjectStore(file());
  store.ensure();
  fs.writeFileSync(store.cursorsFile, '{"__proto__":{"offset":1},"bad":{"offset":-1},"ok":{"offset":0},"broken":null}');
  expect(store.loadCursors()).toEqual({ ok: { offset: 0 } });
  fs.writeFileSync(store.historyFile, 'null\n{"id":"x","ts":42}\n{\n');
  fs.writeFileSync(store.stateFile, '{"version":1}');
  expect(store.tailEvents(10)).toEqual([]);
  expect(store.loadState()).toBeNull();
});

it("retries a failed history append without duplicating a manual entry", () => {
  const store = new ProjectStore(file());
  store.ensure();
  fs.symlinkSync(file("outside"), store.historyFile);
  const event = { agent: "manual", id: "m", sessionId: "s", ts: "2026-01-01", text: "ok", kind: "decision" as const };
  expect(() => store.appendEvents([event])).toThrow();
  expect(fs.existsSync(file("outside"))).toBe(false);
  fs.unlinkSync(store.historyFile);
  expect(store.appendEvents([event])).toEqual([event]);
  expect(store.manualEvents()).toEqual([event]);
  expect(store.tailEvents(0)).toEqual([]);
});

it("refuses a symlinked project store", () => {
  fs.symlinkSync(file(), file(".amux"));
  expect(() => new ProjectStore(file()).saveCursors({})).toThrow();
  expect(fs.existsSync(file("cursors.json"))).toBe(false);
});

it("keeps logs on one line, tolerates invalid paths and avoids symlink writes", async () => {
  const { log, setLogFile, setQuiet } = await import("../src/core/log.js");
  setQuiet(true);
  setLogFile(file("log"));
  log("__proto__", "one\ntwo\x1b");
  const original = fs.readFileSync(file("log"), "utf8");
  expect(original.trim().split("\n")).toHaveLength(1);
  fs.symlinkSync(file("log"), file("link"));
  setLogFile(file("link"));
  log("test", "skip");
  expect(fs.readFileSync(file("log"), "utf8")).toEqual(original);
  expect(() => setLogFile(file("log", "bad"))).not.toThrow();
});

it("canonicalizes trusted home ancestors even before storage directories exist", async () => {
  fs.mkdirSync(file("actual"));
  fs.symlinkSync(file("actual"), file("home"));
  vi.stubEnv("AMUX_HOME", file("home/.amux"));
  vi.stubEnv("CODEX_HOME", file("home/.codex"));
  vi.stubEnv("AMUX_AGY_HOME", file("home/.gemini/antigravity"));
  vi.stubEnv("AMUX_AGY_PROJECTS_DIR", file("home/.gemini/config/projects"));
  const { AMUX_HOME, CODEX_HOME, AGY_HOME, AGY_PROJECTS_DIR } = await import("../src/core/paths.js");
  const { regularFile, checkPath, privateDir } = await import("../src/core/files.js");
  expect([AMUX_HOME, CODEX_HOME, AGY_HOME, AGY_PROJECTS_DIR]).toEqual(
    [".amux", ".codex", ".gemini/antigravity", ".gemini/config/projects"].map((name) => file("actual", name)));
  privateDir(file("home/.codex/sessions"), file("home/.codex"));
  const rollout = file("actual/.codex/sessions/log");
  fs.writeFileSync(rollout, "ok");
  expect(regularFile(rollout, file("home/.codex"))).toBe(true);
  expect(regularFile(file("home/.codex/sessions/log"), CODEX_HOME)).toBe(true);
  expect(() => checkPath(CODEX_HOME, file("actual/.codex-other/log"))).toThrow("outside");
  fs.symlinkSync(file("actual/.codex/sessions"), file("actual/.codex/linked"));
  expect(regularFile(file("home/.codex/linked/log"), CODEX_HOME)).toBe(false);
  fs.symlinkSync(file("actual/.codex"), AMUX_HOME);
  expect(regularFile(file("actual/.amux/sessions/log"), AMUX_HOME)).toBe(false);
  expect(() => privateDir(file("actual/.amux/escape"), AMUX_HOME)).toThrow("symbolic link");
});

it("uses a symlinked TMPDIR inside HOME for private directories and atomic writes", async () => {
  fs.mkdirSync(file("home"));
  fs.mkdirSync(file("scratch"));
  fs.symlinkSync(file("scratch"), file("home/.tmp"), "dir");
  vi.stubEnv("HOME", file("home"));
  vi.stubEnv("TMPDIR", file("home/.tmp"));
  const { privateDir } = await import("../src/core/files.js");
  privateDir(file("home/.tmp/data"));
  expect(fs.statSync(file("scratch/data")).isDirectory()).toBe(true);
  writeFileAtomic(file("home/.tmp/data/state"), "saved");
  expect(fs.readFileSync(file("scratch/data/state"), "utf8")).toBe("saved");
});

it("supports direct atomic writes, regular files and SQLite in a linked system temp directory", async () => {
  fs.mkdirSync(file("private"));
  fs.symlinkSync(file("private"), file("tmp"));
  vi.stubEnv("TMPDIR", file("tmp"));
  const { regularFile } = await import("../src/core/files.js");
  const { openDatabase } = await import("../src/core/sqlite.js");
  writeFileAtomic(file("tmp/log"), "hello");
  expect(regularFile(file("tmp/log"))).toBe(true);
  const db = openDatabase(file("tmp/lock.sqlite"));
  db.close();
  expect(regularFile(file("private/lock.sqlite"))).toBe(true);
  fs.symlinkSync(file("private/log"), file("tmp/link"));
  expect(regularFile(file("tmp/link"))).toBe(false);
  expect(() => openDatabase(file("tmp/link"))).toThrow("symbolic link");
});

it("rejects intermediate directory links before creating files, logs, locks or backups", async () => {
  fs.mkdirSync(file("storage"));
  fs.mkdirSync(file("outside"));
  fs.symlinkSync(file("outside"), file("storage/link"));
  const { privateDir } = await import("../src/core/files.js");
  const { withLock, backupDb } = await import("../src/core/sqlite.js");
  const { log, setLogFile, setQuiet } = await import("../src/core/log.js");
  const directory = file("storage/link/missing/nested");
  const target = file("storage/link/missing/nested/file");
  expect(() => privateDir(directory, file("storage"))).toThrow("symbolic link");
  expect(() => privateDir(directory)).toThrow("symbolic link");
  expect(() => writeFileAtomic(target, "bad")).toThrow("symbolic link");
  await expect(withLock(target, async () => {})).rejects.toThrow("symbolic link");
  await expect(backupDb(file("source"), target)).rejects.toThrow("symbolic link");
  setQuiet(true);
  setLogFile(target);
  log("test", "ignored");
  expect(fs.readdirSync(file("outside"))).toEqual([]);
});
