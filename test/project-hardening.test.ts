import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { reconcile } from "../src/projects/reconcile.js";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();
const opts = { harnesses: ["codex", "antigravity"], propagateDeletes: true, maxAutoDeletes: 2, exclude: [], exists: () => true };
const codex = [{ harness: "codex", id: "c", name: "test", roots: ["/p"] }];
const antigravity = [{ harness: "antigravity", id: "a", name: "test", roots: ["/p"] }];
const base = () => reconcile({ codex, antigravity }, [], opts).registry;

it("preserves all links and the old merge base during a partial outage", () => {
  const before = base();
  const plan = reconcile({ codex: [], antigravity: [] }, before, { ...opts, unreliable: ["codex"] });
  expect(plan.registry).toEqual(before);
  expect(plan.actions).toEqual([]);
});

it("recognizes same-root ID replacement without propagating a delete", () => {
  const plan = reconcile({ codex, antigravity: [{ ...antigravity[0], id: "replacement" }] }, base(), opts);
  expect(plan.actions).toEqual([]);
  expect(plan.registry[0].ids.antigravity).toBe("replacement");
});

it("checks current exclusions before destructive actions", () => {
  const plan = reconcile({ codex, antigravity: [] }, base(), { ...opts, exclude: ["/p"] });
  expect(plan.actions).toEqual([]);
  expect(plan.registry[0].excluded).toBe(true);
});

it("drops entries deleted on every side", () => {
  expect(reconcile({ codex: [], antigravity: [] }, base(), opts).registry).toEqual([]);
});

it("rejects malformed or prototype-bearing registry data", async () => {
  const { loadRegistry } = await import("../src/projects/sync.js");
  fs.writeFileSync(file("registry.json"), JSON.stringify({ version: 1, initialized: true,
    projects: [{ ...base()[0], ids: { ["__proto__"]: "bad" } }] }));
  expect(loadRegistry()).toMatchObject({ initialized: false, projects: [] });
});

it("rejects unsafe project paths and mismatched JSON identities", async () => {
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  const projects = createAntigravityAdapter().projects!;
  fs.mkdirSync(file("projects"));
  fs.writeFileSync(file("projects/wrong.json"), JSON.stringify({ id: "another" }));
  await expect(projects.list()).rejects.toThrow();
  await expect(projects.delete("wrong")).rejects.toThrow();
  await expect(projects.update("../escape", { name: "test" })).rejects.toThrow();
  expect(fs.existsSync(file("projects/wrong.json"))).toBe(true);
});

it("stops the preview subprocess even when project/list fails", async () => {
  const { CodexAppServerClient } = await import("../src/harness/codex/appserver.js");
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  vi.spyOn(CodexAppServerClient.prototype, "start").mockResolvedValue();
  vi.spyOn(CodexAppServerClient.prototype, "request").mockRejectedValue(new Error("offline"));
  const stop = vi.spyOn(CodexAppServerClient.prototype, "stop").mockResolvedValue();
  await expect(createCodexAdapter().projects!.list()).rejects.toThrow("offline");
  expect(stop).toHaveBeenCalledOnce();
});

it("serializes two apply cycles so a missing peer is created only once", async () => {
  const registry = await import("../src/harness/registry.js");
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  const a = createCodexAdapter(), b = createAntigravityAdapter();
  vi.spyOn(registry, "getHarnesses").mockReturnValue([a, b]);
  const current = { ...codex[0], roots: [file()] };
  const peer = { ...antigravity[0], roots: [file()] };
  vi.spyOn(a.projects!, "list").mockResolvedValue([current]);
  vi.spyOn(b.projects!, "list").mockResolvedValueOnce([]).mockResolvedValue([peer]);
  const create = vi.spyOn(b.projects!, "create").mockResolvedValue(peer);
  const { syncProjects } = await import("../src/projects/sync.js");
  await Promise.all([syncProjects({ apply: true }), syncProjects({ apply: true })]);
  expect(create).toHaveBeenCalledOnce();
});

it("does not advance the merge base for unavailable replacement roots", () => {
  const before = base();
  const next = { codex, antigravity: [{ ...antigravity[0], roots: ["/offline"] }] };
  const deferred = reconcile(next, before, { ...opts, exists: (p) => p === "/p" });
  expect(deferred.actions).toHaveLength(0);
  expect(deferred.registry[0].lastSynced).toEqual(before[0].lastSynced);
  expect(reconcile(next, deferred.registry, opts).actions).toEqual([
    expect.objectContaining({ type: "update", harness: "codex", roots: ["/offline"] }),
  ]);
});

it.each(["{", '{"projects":{"propagateDeletes":"false"}}', '{"projects":{"exclude":true}}'])("pauses project writes on damaged settings %s", async (config) => {
  fs.writeFileSync(file("config.json"), config);
  const { syncProjects } = await import("../src/projects/sync.js");
  await expect(syncProjects({ apply: true })).rejects.toThrow("Invalid project sync configuration");
  expect(fs.existsSync(file("registry.json"))).toBe(false);
});

async function projectPair() {
  fs.mkdirSync(file("codex"));
  fs.mkdirSync(file("agy"));
  const { getHarness } = await import("../src/harness/registry.js");
  const cx = getHarness("codex")!.projects!;
  const ag = getHarness("antigravity")!.projects!;
  const c = { ...codex[0], roots: [file("one")] };
  const a = { ...antigravity[0], roots: c.roots };
  fs.mkdirSync(file("one"));
  vi.spyOn(cx, "list").mockResolvedValue([c]);
  vi.spyOn(ag, "list").mockResolvedValue([a]);
  vi.spyOn(cx, "prepareWrite").mockResolvedValue();
  vi.spyOn(cx, "finishWrite").mockResolvedValue();
  vi.spyOn(cx, "delete").mockResolvedValue();
  return { cx, ag, c, a, ...await import("../src/projects/sync.js") };
}

it("holds a last-project disappearance without blocking new creates or losing the old base", async () => {
  const { cx, ag, c, a, syncProjects, loadRegistry } = await projectPair();
  await syncProjects({ apply: true });
  const original = loadRegistry().projects[0];
  vi.mocked(ag.list).mockResolvedValue([]);
  vi.mocked(cx.list).mockResolvedValue([{ ...c, name: "renamed" }]);
  for (const apply of [false, true]) {
    const empty = await syncProjects({ apply });
    expect(empty.incomplete).toBeFalsy();
    expect(empty.plan.actions).toEqual([]);
    expect(empty.plan.registry).toEqual([original]);
  }
  fs.mkdirSync(file("two"));
  const next = { ...c, id: "c2", name: "new", roots: [file("two")] };
  const peer = { ...a, id: "a2", name: next.name, roots: next.roots };
  vi.mocked(cx.list).mockResolvedValue([c, next]);
  vi.spyOn(ag, "create").mockResolvedValue(peer);
  const created = await syncProjects({ apply: true });
  expect(created.applied).toEqual([{ ok: true, action: expect.objectContaining({ type: "create", name: "new" }) }]);
  expect(loadRegistry().projects[0]).toEqual(original);
  expect(cx.delete).not.toHaveBeenCalled();
  vi.mocked(ag.list).mockResolvedValue([peer]);
  await syncProjects({ apply: true });
  expect(cx.delete).toHaveBeenCalledWith("c");
  expect(loadRegistry().projects.map((p) => p.name)).toEqual(["new"]);
});

it("allows explicit confirmation of the only project deletion", async () => {
  const { cx, ag, syncProjects, loadRegistry } = await projectPair();
  await syncProjects({ apply: true });
  vi.mocked(ag.list).mockResolvedValue([]);
  await syncProjects({ apply: true, confirmDeletes: true });
  expect(cx.delete).toHaveBeenCalledWith("c");
  expect(loadRegistry().projects).toEqual([]);
});

it.each(["empty", "error"])("discovers healthy context before initialization with an %s peer", async (kind) => {
  const { cx, ag, a, syncProjects } = await projectPair();
  const { listContextProjects } = await import("../src/core/engine.js");
  fs.writeFileSync(file("config.json"), JSON.stringify({ projects: { exclude: ["excluded"] } }));
  vi.mocked(ag.list).mockResolvedValue([a, { ...a, id: "x", name: "excluded", roots: [file()] }]);
  if (kind === "error") vi.mocked(cx.list).mockRejectedValue(new Error("offline"));
  else vi.mocked(cx.list).mockResolvedValue([]);
  expect(await listContextProjects()).toEqual([expect.objectContaining({ name: a.name, roots: a.roots })]);
  const result = await syncProjects({ apply: kind === "error", confirmDeletes: true });
  expect(!!result.incomplete).toBe(kind === "error");
  expect(result.plan.actions.map((x) => x.type)).toEqual(kind === "error" ? [] : ["create"]);
  expect(cx.prepareWrite).not.toHaveBeenCalled();
  expect(fs.existsSync(file("registry.json"))).toBe(false);
});

it("never infers deletion from an unreadable list or a skipped non-local ID", async () => {
  const { cx, ag, a, syncProjects, loadRegistry } = await projectPair();
  await syncProjects({ apply: true });
  const before = loadRegistry();
  vi.mocked(ag.list).mockRejectedValueOnce(new Error("offline"));
  const failed = await syncProjects({ apply: true, confirmDeletes: true });
  expect(failed.incomplete).toBe(true);
  expect(loadRegistry()).toEqual(before);
  vi.mocked(ag.list).mockResolvedValue([{ ...a, roots: [] }, { ...a, id: "b", roots: ["/absent"] }]);
  const healthy = await syncProjects({ apply: true, confirmDeletes: true });
  expect(healthy.incomplete).toBeFalsy();
  expect(loadRegistry().projects[0]).toEqual(before.projects[0]);
  expect(cx.delete).not.toHaveBeenCalled();
});

it.each(["{", '{"version":1,"initialized":true,"projects":[null]}'])("preserves invalid registry bytes on apply (%s)", async (bad) => {
  const { syncProjects, loadRegistry } = await import("../src/projects/sync.js");
  fs.writeFileSync(file("registry.json"), bad);
  expect(loadRegistry().initialized).toBe(false);
  expect(fs.readdirSync(file())).toEqual(["registry.json"]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(syncProjects({ apply: true })).rejects.toThrow("Invalid project registry");
  }
  expect(fs.readFileSync(file("registry.json"), "utf8")).toBe(bad);
  const backups = fs.readdirSync(file()).filter((f) => f.startsWith("registry.json.corrupt-"));
  expect(backups).toHaveLength(1);
  expect(fs.readFileSync(file(backups[0]), "utf8")).toBe(bad);
});

it.each(["registry.json", "config.json"])("refuses a dangling %s before applying changes", async (name) => {
  const { syncProjects } = await import("../src/projects/sync.js");
  fs.symlinkSync(file("missing"), file(name));
  await expect(syncProjects({ apply: true })).rejects.toThrow("Invalid project");
  expect(fs.lstatSync(file(name)).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(file("missing"))).toBe(false);
});
