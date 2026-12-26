import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { parseAgyLines } from "../src/harness/antigravity/parser.js";
import { parseCodexLines, parseCodexItems } from "../src/harness/codex/parser.js";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();

it.each([false, true])("reads legacy Codex history and nullable update ordinals (column present %s)", async (updated) => {
  fs.mkdirSync(file("codex"));
  const db = new DatabaseSync(file("codex/thread_history_1.sqlite"));
  db.exec(`CREATE TABLE thread_items(thread_id, item_type, item_json, created_at_ms, rollout_ordinal${updated ? ", updated_at_ordinal" : ""})`);
  db.prepare("INSERT INTO thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal) VALUES ('s','userMessage',?,100,5)")
    .run(JSON.stringify({ id: "msg", content: [{ text: "question" }] }));
  db.close();
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  const { closeCachedDbs } = await import("../src/core/sqlite.js");
  const adapter = createCodexAdapter();
  const session = { id: "s", file: "codex-history:s", harness: "codex", updatedAt: 100, paths: [file()] };
  try {
    const first = adapter.collect(session, { offset: 0 });
    expect(first.events.map((e) => e.text)).toEqual(["question"]);
    expect(adapter.collect(session, first.cursor).events).toEqual([]);
  } finally { closeCachedDbs(); }
});

it("handles Codex seconds-only schemas and ignores invalid paths without losing good rows", async () => {
  fs.mkdirSync(file("codex"));
  const db = new DatabaseSync(file("codex/state_5.sqlite"));
  db.exec("CREATE TABLE threads(id,cwd,title,archived,rollout_path,updated_at)");
  db.exec("INSERT INTO threads VALUES ('bad',NULL,'bad',0,NULL,100),('s','/project','good',0,NULL,50)");
  db.close();
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  expect(createCodexAdapter().listSessions(10)).toEqual([expect.objectContaining({ id: "s", updatedAt: 50000 })]);
});

it("accepts reordered Codex items and tolerates malformed file URIs", () => {
  const rows = [
    { type: "event_msg", payload: { type: "item_completed", item: { id: "x", type: "UserMessage", content: "hello" } } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", cwd: "file:///bad%", parsed_cmd: [{ type: "read", path: "a" }] } } },
  ];
  const events = parseCodexLines(rows.map((r) => JSON.stringify(r)), { sessionId: "s", cwd: "/fallback" });
  expect(events[0].text).toBe("hello");
  expect(events[1].files?.[0].path).toBe("/fallback/a");
  expect(parseCodexItems([{ item_type: "userMessage", item_json: '{"id":"x"}', created_at_ms: Infinity }], { sessionId: "s" })).toEqual([]);
});

it("ignores prototype names in tool calls and preserves valid edits in the same row", () => {
  const events = parseAgyLines([JSON.stringify({
    type: "PLANNER_RESPONSE", step_index: 0, tool_calls: [
      { name: "__proto__", args: {} }, { name: "constructor" }, { name: "edit_file", args: { Path: "/p" } },
    ],
  })], { sessionId: "s" }, { pending: [] });
  expect(events[0].files).toEqual([{ path: "/p", op: "edit" }]);
});

it("isolates malformed Antigravity workspace data from valid conversations", async () => {
  fs.mkdirSync(file("agy/brain/good/.system_generated/logs"), { recursive: true });
  fs.writeFileSync(file("agy/brain/good/.system_generated/logs/transcript.jsonl"), "");
  const db = new DatabaseSync(file("agy/conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,last_modified_time)");
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, 'title', ?, '2026-01-01 00:00:00Z')");
  insert.run("bad", "{}");
  insert.run("good", '[null,"file:///work"]');
  db.close();
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  expect(createAntigravityAdapter().listSessions(0)).toEqual([expect.objectContaining({ id: "good", paths: ["/work"] })]);
});

it("keeps local Codex SQLite roots when other roots are remote or missing", async () => {
  fs.mkdirSync(file("codex"));
  const db = new DatabaseSync(file("codex/state_5.sqlite"));
  db.exec(`CREATE TABLE projects(id, name, position, updated_at_ms);
    CREATE TABLE project_roots(project_id, path, position);
    INSERT INTO projects VALUES ('empty','none',1,1),('local','local',2,2);
    INSERT INTO project_roots VALUES ('local','file://remote/work',1),('local','/project',2)`);
  db.close();
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  expect(await createCodexAdapter().projects!.list()).toEqual([expect.objectContaining({ id: "local", roots: ["/project"] })]);
});

it("filters rootless app-server projects and still rejects duplicate or unsafe identities", async () => {
  const { CodexAppServerClient } = await import("../src/harness/codex/appserver.js");
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  vi.spyOn(CodexAppServerClient.prototype, "start").mockResolvedValue();
  const request = vi.spyOn(CodexAppServerClient.prototype, "request");
  const empty = { id: "empty", name: "empty", roots: [] };
  const local = { id: "p", name: "p", roots: [{}, { path: "/local" }, { path: "vscode-remote://work" }] };
  const projects = createCodexAdapter().projects!;
  request.mockResolvedValueOnce({ data: [empty, local] });
  expect(await projects.list()).toEqual([expect.objectContaining({ id: "p", roots: ["/local"] })]);
  for (const id of ["p", "../invalid"]) {
    request.mockResolvedValueOnce({ data: [{ ...empty, id }, local] });
    await expect(projects.list()).rejects.toThrow("Invalid project list");
  }
});

it("skips empty and remote Antigravity projects and retains non-local resources on update", async () => {
  fs.mkdirSync(file("projects"));
  const remote = [{ folderUri: "vscode-remote://host/a" }, { folderUri: "file://remote/x" }, { other: true }];
  for (const [id, resources] of Object.entries({ empty: [], remote, mixed: [...remote, { folderUri: "file:///local" }] })) {
    fs.writeFileSync(file("projects", id + ".json"), JSON.stringify({ id, projectResources: { resources } }));
  }
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  const projects = createAntigravityAdapter().projects!;
  expect(await projects.list()).toEqual([expect.objectContaining({ id: "mixed", roots: ["/local"] })]);
  await projects.update("mixed", { roots: ["/changed"] });
  const saved = JSON.parse(fs.readFileSync(file("projects/mixed.json"), "utf8"));
  expect(saved.projectResources.resources).toEqual(expect.arrayContaining([...remote, { folderUri: "file:///changed" }]));
});

it("copies Antigravity projects into a private backups directory", async () => {
  fs.mkdirSync(file("projects"));
  fs.writeFileSync(file("projects/p.json"), '{"id":"p"}');
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  await createAntigravityAdapter().projects!.prepareWrite!();
  if (process.platform !== "win32") expect(fs.statSync(file("backups")).mode & 0o777).toBe(0o700);
  const [backup] = fs.readdirSync(file("backups"));
  expect(fs.readFileSync(file("backups", backup, "p.json"), "utf8")).toBe('{"id":"p"}');
});

it("rejects a symlinked Antigravity backups directory before copying", async () => {
  fs.mkdirSync(file("projects"));
  fs.mkdirSync(file("elsewhere"));
  fs.symlinkSync(file("elsewhere"), file("backups"), "dir");
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  await expect(createAntigravityAdapter().projects!.prepareWrite!()).rejects.toThrow("symbolic link");
  expect(fs.readdirSync(file("elsewhere"))).toEqual([]);
});

it("rejects a symlinked Antigravity project directory even when empty", async () => {
  fs.mkdirSync(file("elsewhere"));
  fs.symlinkSync(file("elsewhere"), file("projects"));
  const { createAntigravityAdapter } = await import("../src/harness/antigravity/index.js");
  const projects = createAntigravityAdapter().projects!;
  await expect(projects.list()).rejects.toThrow("symbolic link");
  await expect(projects.prepareWrite!()).rejects.toThrow("symbolic link");
});

it.each(["linked", "corrupt", "duplicate"])("fails closed for a %s Codex project index", async (kind) => {
  fs.mkdirSync(file("codex"));
  const index = file("codex/state_5.sqlite");
  if (kind === "linked") fs.symlinkSync(file("outside"), index);
  else if (kind === "corrupt") fs.writeFileSync(index, "not a database");
  else {
    const db = new DatabaseSync(index);
    db.exec(`CREATE TABLE projects(id, name, position, updated_at_ms);
      CREATE TABLE project_roots(project_id, path, position);
      INSERT INTO projects VALUES ('dup','one',1,1),('dup','two',2,2)`);
    db.close();
  }
  const { CodexAppServerClient } = await import("../src/harness/codex/appserver.js");
  const start = vi.spyOn(CodexAppServerClient.prototype, "start").mockRejectedValue(new Error("unexpected start"));
  const { createCodexAdapter } = await import("../src/harness/codex/index.js");
  await expect(createCodexAdapter().projects!.list()).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
});
