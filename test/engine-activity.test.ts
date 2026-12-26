import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { ActivityTracker } from "../src/core/activity.js";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();
const session = () => ({ id: "one", file: file("rollout"), paths: [file()], updatedAt: 1, harness: "codex" });
const project = () => ({ key: "p", name: "test", roots: [file()] });
vi.mock("../src/collectors/git.js", () => ({ gitSnapshot: () => undefined }));

it("detects replaced files with identical timestamps and sizes, and forgets inactive sessions", () => {
  const s = session();
  const tracker = new ActivityTracker();
  for (const name of ["rollout", "replacement"]) {
    fs.writeFileSync(file(name), "abc");
    fs.utimesSync(file(name), 10, 10);
  }
  tracker.prime([s]);
  expect(tracker.changed([s])).toEqual([]);
  fs.renameSync(file("replacement"), s.file);
  expect(tracker.changed([s])).toEqual([s]);
  tracker.changed([]);
  expect(tracker.changed([s])).toEqual([s]);
  expect(ActivityTracker.files([s, s, { ...s, file: file() }])).toEqual([s.file]);
});

it("switches from index activity to live file signatures", () => {
  const s = session();
  const tracker = new ActivityTracker();
  tracker.prime([s]);
  s.updatedAt++;
  expect(tracker.changed([s])).toEqual([s]);
  fs.writeFileSync(s.file, "");
  expect(tracker.changed([s])).toEqual([s]);
});

it("fails fast on a stalled collector and does not advance cursors", async () => {
  fs.mkdirSync(file("codex"));
  const { getHarness } = await import("../src/harness/registry.js");
  const collect = vi.spyOn(getHarness("codex")!, "collect").mockReturnValue({ events: [], cursor: { offset: 0 }, more: true });
  const { syncProjectContext } = await import("../src/core/engine.js");
  await expect(syncProjectContext(project(), [session()])).rejects.toThrow("stalled");
  expect(collect).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(file(".amux"))).toBe(false);
});

it("keeps dry runs side effect free and persists incremental cursors on success", async () => {
  fs.mkdirSync(file("codex"));
  const s = session();
  s.file = file("codex/rollout");
  fs.writeFileSync(s.file, JSON.stringify({ type: "event_msg", timestamp: "2026-01-01", payload: { type: "user_message", message: "hello" } }) + "\n");
  const { syncProjectContext } = await import("../src/core/engine.js");
  expect((await syncProjectContext(project(), [s], { dryRun: true })).newTurns).toEqual({ codex: 1 });
  expect(fs.existsSync(file(".amux"))).toBe(false);
  expect((await syncProjectContext(project(), [s])).newTurns).toEqual({ codex: 1 });
  expect((await syncProjectContext(project(), [s])).newEvents).toEqual({});
});

it("does not create a shadow project for a nested workspace", async () => {
  const { saveRegistry } = await import("../src/projects/sync.js");
  saveRegistry({ version: 1, updatedAt: "", initialized: true, projects: [{ ...project(), ids: {} }] });
  const { listContextProjects } = await import("../src/core/engine.js");
  expect(await listContextProjects([file("nested")])).toEqual([project()]);
});
