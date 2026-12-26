import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import type { HarnessProject, NormalizedEvent, SessionRef } from "../../core/types.js";
import { checkPath, privateDir, regularFile, safeId, writeFileAtomic } from "../../core/files.js";
import { validRoot, AGY_GLOBAL_RULES, AGY_HOME, AGY_PROJECTS_DIR, AMUX_HOME, exists, normRoot } from "../../core/paths.js";
import { withDb } from "../../core/sqlite.js";
import { readAppended, readJson } from "../../core/jsonl.js";
import { hashString } from "../../core/text.js";
import { log } from "../../core/log.js";
import type { CollectResult, Cursor, HarnessAdapter, ProjectInput, ProjectStore } from "../types.js";
import { localProjects } from "../projects.js";
import { parseAgyLines, summarizeArtifact, type AgyParseState } from "./parser.js";

const SUMMARIES_DB = () => path.join(AGY_HOME, "conversation_summaries.db");
const ARTIFACTS = ["task.md", "implementation_plan.md", "walkthrough.md"];

function transcriptPath(convId: string): string {
  return path.join(AGY_HOME, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
}

function parseAgyTime(s: string): number {
  // "2026-11-09 10:31:38.319973+00:00" → ISO
  const iso = s.replace(" ", "T").replace(/(\.\d{3})\d*/, "$1");
  const t = Date.parse(iso);
  return isNaN(t) ? 0 : t;
}

interface AgyProjectResource {
  folderUri?: string;
  gitFolder?: { folderUri?: string; [k: string]: unknown };
  workspaceRoot?: { folderUri?: string; [k: string]: unknown };
}

interface AgyProjectFile {
  id: string;
  name: string;
  projectResources?: { resources?: AgyProjectResource[] };
  [k: string]: unknown;
}

function resourceUri(r: AgyProjectResource): string | undefined {
  return r?.gitFolder?.folderUri ?? r?.folderUri ?? r?.workspaceRoot?.folderUri;
}

function toResource(root: string): Record<string, unknown> {
  const uri = pathToFileURL(root).href;
  return exists(path.join(root, ".git")) ? { gitFolder: { folderUri: uri } } : { folderUri: uri };
}

class AgyProjectStore implements ProjectStore {
  private backedUp = false;

  private file(id: string): string {
    if (!safeId(id)) throw new Error("Invalid project id");
    const file = path.join(AGY_PROJECTS_DIR, `${id}.json`);
    checkPath(AGY_PROJECTS_DIR, file);
    return file;
  }

  async list(onSkipped?: (id: string) => void): Promise<HarnessProject[]> {
    checkPath(AGY_PROJECTS_DIR, AGY_PROJECTS_DIR);
    if (!fs.lstatSync(AGY_PROJECTS_DIR, { throwIfNoEntry: false })) return [];
    const out: HarnessProject[] = [];
    for (const f of fs.readdirSync(AGY_PROJECTS_DIR)) {
      if (!f.endsWith(".json")) continue;
      const fp = path.join(AGY_PROJECTS_DIR, f);
      if (!regularFile(fp, AGY_PROJECTS_DIR)) throw new Error("Invalid project file");
      let d: AgyProjectFile | null = null;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const raw = fs.readFileSync(fp, "utf8");
          d = JSON.parse(raw) as AgyProjectFile;
          if (d && safeId(d.id) && f === `${d.id}.json`) break;
          d = null;
          lastErr = new Error(`invalid project file ${f}: missing id`);
        } catch (err) {
          // A file disappearing mid-list is not a reliable deletion signal.
          lastErr = err;
        }
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (lastErr && !d) {
        throw new Error(`读取 Antigravity 项目配置 ${f} 失败: ${(lastErr as Error).message}`);
      }
      if (!d?.id) continue;
      const resources = d.projectResources?.resources;
      if (resources !== undefined && !Array.isArray(resources)) throw new Error(`Invalid project resources: ${f}`);
      const roots = (resources ?? []).map(resourceUri).filter(validRoot).map(normRoot);
      out.push({ harness: "antigravity", id: d.id, name: d.name ?? d.id, roots, updatedAt: fs.statSync(fp).mtimeMs });
    }
    return localProjects("antigravity", out, onSkipped);
  }

  async prepareWrite(): Promise<void> {
    if (this.backedUp || !exists(AGY_PROJECTS_DIR)) return;
    const backups = path.join(AMUX_HOME, "backups");
    privateDir(backups, AMUX_HOME);
    const dest = path.join(backups, `agy-projects-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    checkPath(AGY_PROJECTS_DIR, AGY_PROJECTS_DIR);
    fs.cpSync(AGY_PROJECTS_DIR, dest, { recursive: true });
    log("antigravity", `已备份 projects 目录 → ${dest}`);
    this.backedUp = true;
  }

  async create(p: ProjectInput): Promise<HarnessProject> {
    const id = crypto.randomUUID();
    // Same field layout as files written by Antigravity itself — no custom fields.
    const doc = {
      id,
      name: p.name,
      projectResources: { resources: p.roots.map(toResource) },
      permissionGrants: { v2Migrated: true },
      settings: {},
      isWorkspaceOnly: false,
    };
    privateDir(AGY_PROJECTS_DIR);
    writeFileAtomic(this.file(id), JSON.stringify(doc, null, 2));
    return { harness: "antigravity", id, name: p.name, roots: p.roots };
  }

  async update(id: string, p: Partial<ProjectInput>): Promise<void> {
    const fp = this.file(id);
    if (!regularFile(fp, AGY_PROJECTS_DIR)) throw new Error("Invalid project file");
    const d = readJson<AgyProjectFile | null>(fp, null);
    if (!d || d.id !== id || !Array.isArray(d.projectResources?.resources) ||
        !d.projectResources.resources.some((r) => validRoot(resourceUri(r)))) throw new Error(`Antigravity project ${id} not found`);
    if (p.name) d.name = p.name;
    if (p.roots) {
      const existing = new Map<string, AgyProjectResource>();
      const nonLocal = d.projectResources.resources.filter((r) => {
        const uri = resourceUri(r);
        if (!validRoot(uri)) return true;
        existing.set(normRoot(uri), r);
        return false;
      });
      d.projectResources = {
        ...(d.projectResources ?? {}),
        resources: [...p.roots.map((r) => existing.get(r) ?? toResource(r)), ...nonLocal],
      };
    }
    writeFileAtomic(fp, JSON.stringify(d, null, 2));
  }

  async delete(id: string): Promise<void> {
    const fp = this.file(id);
    if (!exists(fp)) return;
    if (!regularFile(fp, AGY_PROJECTS_DIR) || readJson<AgyProjectFile | null>(fp, null)?.id !== id) throw new Error("Invalid project file");
    const trash = path.join(AMUX_HOME, "backups", "trash");
    privateDir(trash, AMUX_HOME);
    fs.renameSync(fp, path.join(trash, `${id}.${crypto.randomUUID()}.json`));
  }

  async finishWrite(): Promise<string | void> {
    this.backedUp = false;
    return "Antigravity：如项目列表未自动刷新，请重启 Antigravity 应用。";
  }
}

export function createAntigravityAdapter(): HarnessAdapter {
  return {
    id: "antigravity",
    displayName: "Antigravity",
    globalRuleFile: AGY_GLOBAL_RULES,
    detect: () => exists(AGY_HOME),
    projects: new AgyProjectStore(),

    listSessions(sinceMs: number): SessionRef[] {
      const db = SUMMARIES_DB();
      if (!exists(db)) return [];
      try {
        return withDb(db, (d) => {
          const cols = new Set(d.all<{ name: string }>("PRAGMA table_info(conversation_summaries)").map((c) => c.name));
          const subClauses: string[] = [];
          if (cols.has("parent_conversation_id")) subClauses.push("(parent_conversation_id IS NULL OR parent_conversation_id = '')");
          if (cols.has("nesting_depth")) subClauses.push("(nesting_depth IS NULL OR nesting_depth = 0)");
          const whereSql = subClauses.length ? `WHERE ${subClauses.join(" AND ")}` : "";
          return d
            .all<{ conversation_id: string; title: string; workspace_uris: string; last_modified_time: string }>(
              `SELECT conversation_id, title, workspace_uris, last_modified_time FROM conversation_summaries ${whereSql}`,
            )
            .filter((r) => safeId(r.conversation_id) && typeof r.last_modified_time === "string")
            .map((r) => {
              let uris: string[] = [];
              try {
                uris = r.workspace_uris ? (JSON.parse(r.workspace_uris) as string[]) : [];
              } catch {
                uris = [];
              }
              return {
                harness: "antigravity" as const,
                id: r.conversation_id,
                title: typeof r.title === "string" ? r.title : "",
                paths: Array.isArray(uris) ? uris.filter(validRoot).map(normRoot) : [],
                updatedAt: parseAgyTime(r.last_modified_time),
                file: transcriptPath(r.conversation_id),
              };
            })
            .filter((s) => s.updatedAt > sinceMs && s.paths.length > 0 && regularFile(s.file, AGY_HOME));
        });
      } catch (e) {
        log("antigravity", `读取 conversation_summaries 失败：${(e as Error).message}`, "warn");
        return [];
      }
    },

    collect(session: SessionRef, cursor: Cursor): CollectResult {
      if (!regularFile(session.file, AGY_HOME)) return { events: [], cursor, more: false };
      const pending = cursor.extra?.pending;
      const state: AgyParseState = { pending: Array.isArray(pending) ? pending.filter((v) =>
        typeof v?.name === "string" && (v.command === undefined || typeof v.command === "string")) : [] };
      const r = readAppended(session.file, cursor.offset);
      if (r.reset) state.pending = [];
      const events = parseAgyLines(r.lines, { sessionId: session.id, sessionTitle: session.title }, state);
      // artifacts (only when the transcript moved, or first read)
      const artHashes: Record<string, string> = { ...((cursor.extra?.artifacts as Record<string, string>) ?? {}) };
      if (!r.more && (r.lines.length || cursor.offset === 0)) {
        const dir = path.dirname(path.dirname(path.dirname(session.file)));
        for (const name of ARTIFACTS) {
          const fp = path.join(dir, name);
          if (!regularFile(fp, AGY_HOME)) continue;
          const content = fs.readFileSync(fp, "utf8");
          const h = hashString(content);
          if (artHashes[name] === h) continue;
          artHashes[name] = h;
          const ev: NormalizedEvent = {
            id: `agy:${session.id}:artifact:${name}:${h}`,
            agent: "antigravity",
            sessionId: session.id,
            sessionTitle: session.title,
            ts: new Date(fs.statSync(fp).mtimeMs).toISOString(),
            kind: "artifact",
            text: summarizeArtifact(name, content),
          };
          events.push(ev);
        }
      }
      return {
        events,
        cursor: { offset: r.newOffset, extra: { pending: state.pending.slice(-50), artifacts: artHashes } },
        more: r.more,
      };
    },

    watchTargets(): string[] {
      const db = SUMMARIES_DB();
      return [db + "-wal", db, AGY_PROJECTS_DIR].filter(exists);
    },
  };
}
