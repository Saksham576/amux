import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();
function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, NO_COLOR: "1" },
  });
  expect(result.error).toBeUndefined();
  return result;
}

it.each([
  ["dashboard", "--port", "0"], ["dashboard", "--port", "65536"], ["dashboard", "--port", "1e3"],
  ["daemon", "log", "-n", "3x"], ["daemon", "log", "-n", "-1"],
  ["mirror", "--to", "unknown"], ["mirror", "--to", "codex", "--from", "codex"],
  ["mirror", "--workspace", "  "],
])("rejects invalid arguments %s %s %s before side effects", (...args) => {
  const result = cli(...args);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("amux:");
  expect(result.stderr).not.toContain("at Command");
  expect(fs.readdirSync(file())).toEqual([]);
});

it("prints the requested log tail and exits cleanly", () => {
  fs.writeFileSync(file("daemon.log"), "first\nlast\n");
  const result = cli("daemon", "log", "-n", "1");
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("last\n");
});

it("lists and syncs a new project after the only Antigravity project disappears", () => {
  for (const dir of ["codex", "agy", "projects", "old", "new"]) fs.mkdirSync(file(dir));
  const index = file("codex/state_5.sqlite");
  const db = new DatabaseSync(index);
  db.exec(`CREATE TABLE projects(id, name, position, updated_at_ms);
    CREATE TABLE project_roots(project_id, path, position);
    INSERT INTO projects VALUES ('c1','old',1,1)`);
  db.prepare("INSERT INTO project_roots VALUES ('c1',?,1)").run(file("old"));
  db.close();
  fs.writeFileSync(file("projects/a1.json"), JSON.stringify({
    id: "a1", name: "old", projectResources: { resources: [{ folderUri: file("old") }] },
  }));
  expect(cli("projects", "sync", "--yes").status).toBe(0);
  fs.unlinkSync(file("projects/a1.json"));
  expect(cli("projects", "list").status).toBe(0);
  const updated = new DatabaseSync(index);
  updated.exec("INSERT INTO projects VALUES ('c2','new',2,2)");
  updated.prepare("INSERT INTO project_roots VALUES ('c2',?,1)").run(file("new"));
  updated.close();
  expect(cli("projects", "sync", "--yes").status).toBe(0);
  const files = fs.readdirSync(file("projects"));
  expect(files).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(file("projects", files[0]), "utf8")).name).toBe("new");
});
