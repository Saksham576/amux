import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { HarnessProject, UnifiedProject } from "../core/types.js";
import { isRecord, regularFile, safeId, writeJson } from "../core/files.js";
import { withLock } from "../core/sqlite.js";
import { AMUX_HOME, validRoot } from "../core/paths.js";
import { loadConfig } from "../core/config.js";
import { log } from "../core/log.js";
import { localProjects } from "../harness/projects.js";
import { getHarnesses } from "../harness/registry.js";
import { reconcile, type Action, type Plan } from "./reconcile.js";

export const REGISTRY_FILE = path.join(AMUX_HOME, "registry.json");

export interface RegistryFile {
  version: 1;
  /** Set after the first confirmed `amux projects sync --yes`; the daemon only auto-applies afterwards. */
  initialized: boolean;
  updatedAt: string;
  projects: UnifiedProject[];
}

export function loadRegistry(forWrite = false): RegistryFile {
  const empty: RegistryFile = { version: 1, initialized: false, updatedAt: "", projects: [] };
  let bytes: Buffer | undefined;
  let raw: RegistryFile | null = null;
  if (regularFile(REGISTRY_FILE, AMUX_HOME)) {
    try {
      bytes = fs.readFileSync(REGISTRY_FILE);
      raw = JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      if (forWrite && !(error instanceof SyntaxError)) throw error;
    }
  }
  const roots = (v: unknown) => Array.isArray(v) && v.every(validRoot);
  const dict = (v: unknown) => isRecord(v) && Object.entries(v).every(([key, value]) => safeId(key) && typeof value === "string");
  if (raw?.version !== 1 || typeof raw.initialized !== "boolean" || !Array.isArray(raw.projects) ||
      !raw.projects.every((e) => safeId(e?.key) && typeof e.name === "string" && roots(e.roots) && dict(e.ids) &&
        Object.values(e.ids).every(safeId) && !("__deleting" in e || "__drop" in e) &&
        (e.excluded === undefined || typeof e.excluded === "boolean") &&
        (e.detached === undefined || (Array.isArray(e.detached) && e.detached.every(safeId))) &&
        (e.aliases === undefined || (Array.isArray(e.aliases) && e.aliases.every((a) => safeId(a?.id) && safeId(a.harness)))) &&
        (e.lastSynced === undefined || (e.lastSynced && roots(e.lastSynced.roots) && dict(e.lastSynced.names) && dict(e.lastSynced.ids))))) {
    if (forWrite && fs.lstatSync(REGISTRY_FILE, { throwIfNoEntry: false })) {
      // Preserve the exact bytes once per damaged version, even across repeated retries.
      if (bytes) {
        const backup = REGISTRY_FILE + ".corrupt-" + createHash("sha256").update(bytes).digest("hex");
        try { fs.writeFileSync(backup, bytes, { flag: "wx", mode: 0o600 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      throw new Error("Invalid project registry, refusing to overwrite registry.json");
    }
    return empty;
  }
  return raw;
}

export function saveRegistry(r: RegistryFile): void {
  r.updatedAt = new Date().toISOString();
  writeJson(REGISTRY_FILE, r);
}

export interface SyncResult {
  plan: Plan;
  applied: { action: Action; ok: boolean; error?: string }[];
  hints: string[];
  incomplete?: boolean;
  current: Record<string, HarnessProject[]>;
}

export async function listAllProjects(skipped = new Set<string>()) {
  const current: Record<string, HarnessProject[]> = {};
  const failed: string[] = [];
  for (const h of getHarnesses()) {
    if (!h.projects) continue;
    try {
      const onSkipped = (id: string) => skipped.add(`${h.id}:${id}`);
      current[h.id] = localProjects(h.id, await h.projects.list(onSkipped), onSkipped);
    } catch (e) {
      failed.push(h.id);
      current[h.id] = [];
      log(h.id, `读取项目列表失败：${(e as Error).message}`, "warn");
    }
  }
  return { current, failed };
}

/** Compute (and optionally apply) a project sync across all installed harnesses. */
export async function syncProjects(opts: { apply: boolean; confirmDeletes?: boolean; propagateDeletes?: boolean }): Promise<SyncResult> {
  return opts.apply ? withLock(path.join(AMUX_HOME, "projects-lock.sqlite"), () => syncOnce(opts)) : syncOnce(opts);
}

async function syncOnce(opts: { apply: boolean; confirmDeletes?: boolean; propagateDeletes?: boolean }): Promise<SyncResult> {
  const cfg = loadConfig(opts.apply);
  const reg = loadRegistry(opts.apply);
  const harnesses = getHarnesses().filter((h) => h.projects);
  const skipped = new Set<string>();
  const { current, failed } = await listAllProjects(skipped);
  if (failed.length) {
    const message = `项目列表不完整，暂停本轮同步 (${failed.join(", ")})`;
    return {
      incomplete: true, current, applied: [], hints: [message],
      plan: { registry: reg.projects, actions: [], heldDeletes: [], removed: [],
        skipped: failed.map((harness) => ({ key: "", name: harness, harness, reason: message })) },
    };
  }
  // An empty list is a valid creation target. Require confirmation before inferring total loss.
  const unreliable = opts.confirmDeletes ? [] : Object.keys(current).filter((h) => !current[h].length);
  const plan = reconcile(current, reg.projects, {
    harnesses: harnesses.map((h) => h.id),
    exclude: cfg.projects.exclude,
    propagateDeletes: opts.propagateDeletes ?? cfg.projects.propagateDeletes,
    maxAutoDeletes: cfg.projects.maxAutoDeletes,
    unreliable,
    skipped,
    confirmDeletes: opts.confirmDeletes,
  });
  const result: SyncResult = { plan, applied: [], hints: [], current };
  if (!opts.apply) return result;

  const byKey = new Map(plan.registry.map((e) => [e.key, e]));
  const origByKey = new Map(reg.projects.map((e) => [e.key, e]));
  const prepared = new Set<string>();
  const succeededDeleteHarnessesByKey = new Map<string, Set<string>>();
  const failedDeleteKeys = new Set<string>();
  try {
    for (const action of plan.actions) {
      const h = harnesses.find((x) => x.id === action.harness);
      if (!h?.projects) continue;
      try {
        if (!prepared.has(h.id)) {
          await h.projects.prepareWrite?.();
          prepared.add(h.id);
        }
        const entry = byKey.get(action.key);
        if (action.type === "create") {
          const created = await h.projects.create({ name: action.name, roots: action.roots, peers: action.peers });
          if (!safeId(created?.id)) throw new Error("Missing created project ID");
          if (entry) {
            entry.ids[h.id] = created.id;
            if (entry.lastSynced) {
              entry.lastSynced.ids[h.id] = created.id;
              entry.lastSynced.names[h.id] = created.name;
            }
          }
          log("projects", `${h.displayName} 新建项目「${action.name}」(${action.roots.join(", ")})`);
        } else if (action.type === "update") {
          await h.projects.update(action.id, { name: action.name, roots: action.roots });
          log("projects", `${h.displayName} 更新项目「${action.name ?? entry?.name}」${action.roots ? " 根目录 → " + action.roots.join(", ") : ""}`);
        } else {
          await h.projects.delete(action.id);
          const done = succeededDeleteHarnessesByKey.get(action.key) ?? new Set<string>();
          done.add(action.harness);
          succeededDeleteHarnessesByKey.set(action.key, done);
          log("projects", `${h.displayName} 删除项目「${action.name}」（${action.reason}）`, "warn");
        }
        result.applied.push({ action, ok: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        result.applied.push({ action, ok: false, error: msg });
        log("projects", `${h.displayName} ${action.type} 失败：${msg}`, "error");
        // roll back the sync base so the next cycle retries instead of reverting or resurrecting the other side
        if (action.type === "delete") {
          failedDeleteKeys.add(action.key);
        } else {
          const entry = byKey.get(action.key);
          if (entry) entry.lastSynced = origByKey.get(action.key)?.lastSynced;
        }
      }
    }
    for (const key of failedDeleteKeys) {
      if (byKey.has(key)) continue;
      const orig = origByKey.get(key);
      if (!orig) continue;
      const restored = structuredClone(orig);
      const deletedSides = succeededDeleteHarnessesByKey.get(key);
      if (deletedSides) {
        for (const hId of deletedSides) {
          delete restored.ids[hId];
          if (restored.lastSynced?.ids) delete restored.lastSynced.ids[hId];
        }
      }
      plan.registry.push(restored);
      byKey.set(key, restored);
    }
    saveRegistry({ ...reg, initialized: true, projects: plan.registry });
  } finally {
    for (const id of prepared) {
      try {
        const hint = await harnesses.find((x) => x.id === id)?.projects?.finishWrite?.();
        if (hint) result.hints.push(hint);
      } catch (error) {
        result.hints.push(`${id} 清理失败: ${String(error)}`);
      }
    }
  }
  return result;
}
