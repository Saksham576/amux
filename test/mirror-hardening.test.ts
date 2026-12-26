import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

it("recovers a damaged mirror state under lock and saves the damaged original", async () => {
  const state = await import("../src/mirror/state.js");
  fs.writeFileSync(file("mirror-state.json"), "{");
  expect(state.getLastSync("s")).toBeNull();
  expect(state.isMirrorTarget("constructor")).toBe(false);
  state.recordMirrorTarget("t", "codex", "s", 2);
  expect(state.getLastSync("s")?.turnCount).toBe(2);
  const backup = fs.readdirSync(file()).find((f) => f.includes(".corrupt-"));
  expect(fs.readFileSync(file(backup!), "utf8")).toBe("{");
});

it("retains valid legacy entries while rejecting malformed IDs and rows", async () => {
  const state = await import("../src/mirror/state.js");
  const good = { agent: "codex", sourceId: "source", turnCount: 1, createdAt: 1 };
  fs.writeFileSync(file("mirror-state.json"), JSON.stringify({
    mirroredTargets: { good, "../x": good, ["__proto__"]: good, bad: null }, sourceSyncMap: { source: [] },
  }));
  expect(state.getUnsupersededMirrorTargets().map((t) => t.targetSessionId)).toEqual(["good"]);
  expect(state.getLastSync("source")).toBeNull();
  expect(() => state.recordMirrorTarget("../bad", "codex", "s", 1)).toThrow();
});

it.each(["", ".", "..", "../outside", "..\\outside", "constructor"])("refuses unsafe cleanup ID %j", async (id) => {
  const { deleteAntigravityMirrorFiles } = await import("../src/mirror/dedup.js");
  fs.mkdirSync(file("agy/brain"), { recursive: true });
  fs.writeFileSync(file("agy/brain/keep"), "keep");
  expect(() => deleteAntigravityMirrorFiles(id)).toThrow();
  expect(fs.existsSync(file("agy/brain/keep"))).toBe(true);
});

it("refuses to traverse a linked brain directory", async () => {
  const { deleteAntigravityMirrorFiles } = await import("../src/mirror/dedup.js");
  fs.mkdirSync(file("agy"));
  fs.writeFileSync(file("target"), "safe");
  fs.symlinkSync(file(), file("agy/brain"));
  expect(() => deleteAntigravityMirrorFiles("target")).toThrow();
  expect(fs.readFileSync(file("target"), "utf8")).toBe("safe");
});

it("ignores broken transcript entries, malformed tool calls and linked full transcripts", async () => {
  const { extractAntigravitySession } = await import("../src/mirror/extract-antigravity.js");
  const prompt = { type: "USER_INPUT", content: "compact", step_index: 1, truncated_fields: ["content"] };
  fs.writeFileSync(file("full"), jsonl({ ...prompt, content: "outside" }));
  fs.symlinkSync(file("full"), file("transcript_full.jsonl"));
  fs.writeFileSync(file("transcript.jsonl"), "{\n" + jsonl(null, { type: "USER_INPUT", content: {} }, prompt,
    { type: "PLANNER_RESPONSE", content: "answer", tool_calls: [null, { name: "constructor", args: {} }] }));
  const result = await extractAntigravitySession(file("transcript.jsonl"), "s", file());
  expect(result?.turns.map((t) => t.text)).toEqual(["compact", "answer"]);
});

it("skips invalid parts but keeps subsequent Codex text and rejects linked rollouts", async () => {
  const { extractCodexSession } = await import("../src/mirror/extract-codex.js");
  fs.writeFileSync(file("r"), jsonl(null, { payload: { role: "user", content: [null, { text: {}, type: "text" }, { text: "ok", type: "text" }] } }));
  expect((await extractCodexSession(file("r"), "s", file()))?.turns[0].text).toBe("ok");
  fs.symlinkSync(file("r"), file("l"));
  expect(await extractCodexSession(file("l"), "s", file())).toBeNull();
});

it("matches exact workspace boundaries for raw URIs and corrupt JSON", async () => {
  const { antigravityWorkspaceMatches: matches } = await import("../src/mirror/dedup.js");
  expect(matches("file:///root-two", "/root", true)).toBe(false);
  expect(matches('["file:///root"', "/root")).toBe(false);
  expect(matches("file:///root/app", "/root", true)).toBe(true);
});

it("selects the deepest enclosing project and ignores descendants and linked files", async () => {
  const { findAntigravityProjectId } = await import("../src/mirror/project-resolver.js");
  fs.mkdirSync(file("projects"));
  const project = (id: string, root: string) => JSON.stringify({ id, projectResources: { resources: [{ folderUri: pathToFileURL(root).href }] } });
  fs.writeFileSync(file("projects/a.json"), project("a", "/p"));
  fs.writeFileSync(file("projects/b.json"), project("b", "/p/work/deeper"));
  fs.writeFileSync(file("outside"), project("link", "/p/work"));
  fs.symlinkSync(file("outside"), file("projects/link.json"));
  expect(findAntigravityProjectId("/p/work")).toBe("a");
  expect(findAntigravityProjectId("/p/work/deeper/app")).toBe("b");
});

it("does not substitute a different source when the pinned thread is absent", async () => {
  fs.mkdirSync(file("codex"));
  fs.writeFileSync(file("codex/r.jsonl"), jsonl({ payload: { role: "user", content: [{ type: "text", text: "different" }] } }));
  const db = new DatabaseSync(file("codex/state_5.sqlite"));
  db.exec("CREATE TABLE threads(id, title, cwd, archived, rollout_path, updated_at_ms)");
  db.prepare("INSERT INTO threads VALUES ('other','other',?,0,?,10)").run(file(), file("codex/r.jsonl"));
  db.close();
  const { mirrorLatestSession } = await import("../src/mirror/index.js");
  await expect(mirrorLatestSession({ workspacePath: file(), source: "codex", sourceSessionId: "missing" }))
    .rejects.toMatchObject({ code: "AMUX_EMPTY_SESSION" });
});

it("never retires a target when readback fails or returns an incomplete page", async () => {
  const state = await import("../src/mirror/state.js");
  const api = await import("../src/mirror/antigravity-api.js");
  const { cleanupSupersededAntigravityTargets: cleanup } = await import("../src/mirror/dedup.js");
  const request = vi.spyOn(api, "antigravityRequest");
  state.recordMirrorTarget("old", "antigravity", "s", 2);
  fs.mkdirSync(file("imports"));
  fs.writeFileSync(file("imports/old.db"), "keep");
  request.mockRejectedValueOnce(new Error("HTTP 500"))
    .mockResolvedValueOnce({ trajectory: { steps: [] }, numTotalSteps: 2 })
    .mockResolvedValueOnce({ steps: [] });
  for (let i = 0; i < 2; i++) expect(await cleanup("s", "new")).toBe(0);
  expect(state.getPriorMirrorTargets("s", "antigravity")).toHaveLength(1);
  expect(fs.readFileSync(file("imports/old.db"), "utf8")).toBe("keep");
  expect(request.mock.calls.some(([method]) => method === "DeleteCascadeTrajectory")).toBe(false);
});

it("does not archive Codex threads with unreadable rollouts", async () => {
  const state = await import("../src/mirror/state.js");
  const { cleanupSupersededCodexTargets } = await import("../src/mirror/dedup.js");
  const { CodexAppServerClient } = await import("../src/harness/codex/appserver.js");
  state.recordMirrorTarget("old", "codex", "s", 1);
  const client = new CodexAppServerClient();
  const request = vi.spyOn(client, "request").mockResolvedValue({ thread: { id: "old", path: file("missing") } });
  expect(await cleanupSupersededCodexTargets(client, "s", "new")).toBe(0);
  expect(request).toHaveBeenCalledTimes(1);
});

it("cleans staged imports when a template already has user data", async () => {
  const { prepareNativeImport } = await import("../src/mirror/antigravity-storage.js");
  fs.mkdirSync(file("agy/conversations"), { recursive: true });
  const db = new DatabaseSync(file("agy/conversations/old.db"));
  db.exec("CREATE TABLE steps(i); INSERT INTO steps VALUES (1)");
  db.close();
  await expect(prepareNativeImport("old", "new", { sourceAgent: "codex", targetAgent: "antigravity",
    title: "sample", sourceSessionId: "s", turns: [], workspacePath: file() }, file("imports"))).rejects.toThrow("模板");
  expect(fs.readdirSync(file("imports"))).toEqual([]);
});

it("allows the Codex writer to publish a canonical rollout after thread/read through a linked home", async () => {
  fs.symlinkSync(file(), file("linked-home"));
  vi.stubEnv("CODEX_HOME", file("linked-home/codex"));
  vi.useFakeTimers();
  fs.mkdirSync(file("codex"));
  const { CodexAppServerClient } = await import("../src/harness/codex/appserver.js");
  const { mirrorToCodex } = await import("../src/mirror/to-codex.js");
  vi.spyOn(CodexAppServerClient.prototype, "start").mockResolvedValue();
  const stop = vi.spyOn(CodexAppServerClient.prototype, "stop").mockResolvedValue();
  vi.spyOn(CodexAppServerClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "thread/start") return { thread: { id: "new" } };
    if (method === "thread/read") return { thread: { id: "new", path: file("codex/new.jsonl") } };
    return {};
  });
  const result = mirrorToCodex({ sourceAgent: "antigravity", targetAgent: "codex", sourceSessionId: "s",
    title: "test", workspacePath: file(), turns: [{ role: "user", text: "hi", timestamp: 1 }] });
  await vi.advanceTimersByTimeAsync(1);
  fs.writeFileSync(file("codex/new.jsonl"), jsonl({ type: "response_item", payload: { type: "message", role: "user", content: [{ text: "hi" }] } }));
  await vi.advanceTimersByTimeAsync(150);
  expect((await result).nativeReadbackVerified).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
});

it("rejects invalid mirror records before creating a lock or copying a corrupt state", async () => {
  const { recordMirrorTarget } = await import("../src/mirror/state.js");
  fs.writeFileSync(file("mirror-state.json"), "{");
  expect(() => recordMirrorTarget("../bad", "codex", "s", 1)).toThrow();
  expect(() => recordMirrorTarget("t", "other" as "codex", "s", 1)).toThrow();
  expect(() => recordMirrorTarget("t", "codex", "constructor", 1)).toThrow();
  for (const n of [-1, 1.5, Infinity]) expect(() => recordMirrorTarget("t", "codex", "s", n)).toThrow();
  expect(fs.readdirSync(file())).toEqual(["mirror-state.json"]);
  expect(fs.readFileSync(file("mirror-state.json"), "utf8")).toBe("{");
});

it("supersedes a missing Antigravity mirror once without removing local data or the newer mapping", async () => {
  const state = await import("../src/mirror/state.js");
  const api = await import("../src/mirror/antigravity-api.js");
  const { cleanupSupersededAntigravityTargets: cleanup } = await import("../src/mirror/dedup.js");
  const request = vi.spyOn(api, "antigravityRequest").mockRejectedValue(new Error("GetCascadeTrajectory HTTP 404"));
  state.recordMirrorTarget("old", "antigravity", "s", 2);
  state.recordMirrorTarget("new", "antigravity", "s", 3);
  fs.mkdirSync(file("imports"));
  fs.writeFileSync(file("imports/old.db"), "keep");
  for (let i = 0; i < 2; i++) expect(await cleanup("s", "new")).toBe(0);
  expect(request).toHaveBeenCalledOnce();
  expect(state.getMirrorTargetInfo("old")?.supersededAt).toBeGreaterThan(0);
  expect(state.getLastSync("s")?.targetSessionId).toBe("new");
  expect(fs.readFileSync(file("imports/old.db"), "utf8")).toBe("keep");
});

it("drops the source mapping for a missing subagent mirror and stops retrying", async () => {
  fs.mkdirSync(file("codex"));
  const db = new DatabaseSync(file("codex/state_5.sqlite"));
  db.exec("CREATE TABLE threads(id,thread_source); INSERT INTO threads VALUES ('sub','subagent')");
  db.close();
  const state = await import("../src/mirror/state.js");
  const api = await import("../src/mirror/antigravity-api.js");
  const { reconcileMirrorDuplicates } = await import("../src/mirror/dedup.js");
  state.recordMirrorTarget("gone", "antigravity", "sub", 2);
  const request = vi.spyOn(api, "antigravityRequest").mockResolvedValueOnce({ trajectorySummaries: {} })
    .mockRejectedValue(new Error("GetCascadeTrajectory HTTP 404"));
  await reconcileMirrorDuplicates();
  await reconcileMirrorDuplicates();
  expect(state.getLastSync("sub")).toBeNull();
  expect(state.getMirrorTargetInfo("gone")?.supersededAt).toBeGreaterThan(0);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["GetAllCascadeTrajectories", "GetCascadeTrajectory"]);
});

it("discovers and collects canonical rollouts under an aliased Codex home parent", async () => {
  fs.symlinkSync(file(), file("alias"));
  vi.stubEnv("CODEX_HOME", file("alias/codex"));
  fs.mkdirSync(file("codex/sessions"), { recursive: true });
  const rollout = file("codex/sessions/r.jsonl");
  fs.writeFileSync(rollout, jsonl({ type: "event_msg", timestamp: "2026-01-01", payload: { type: "user_message", message: "hello" } }));
  const db = new DatabaseSync(file("codex/state_5.sqlite"));
  db.exec("CREATE TABLE threads(id, title, cwd, archived, rollout_path, updated_at_ms)");
  db.prepare("INSERT INTO threads VALUES ('thread','test',?,0,?,10)").run(file(), rollout);
  db.close();
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  const adapter = createCodexAdapter();
  const [session] = adapter.listSessions(0);
  expect(session.file).toBe(rollout);
  expect(adapter.collect(session, { offset: 0 }).events[0].text).toBe("hello");
});
