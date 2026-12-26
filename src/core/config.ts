import fs from "node:fs";
import path from "node:path";
import { AMUX_HOME } from "./paths.js";
import { isRecord, writeJson, regularFile } from "./files.js";
import { readJson } from "./jsonl.js";

export interface AmuxConfig {
  projects: {
    /** Root paths (or names) that must never be synced. */
    exclude: string[];
    /** Propagate deletions across harnesses (with guardrails). */
    propagateDeletes: boolean;
    /** Max deletions applied automatically per reconcile cycle. */
    maxAutoDeletes: number;
  };
  context: {
    /** Backfill horizon in days for the first run; 0 = full history. */
    backfillDays: number;
    /** Debounce (ms) after the last change before re-compacting a project. */
    debounceMs: number;
    /** Events per agent considered by the compactor. */
    windowEvents: number;
  };
  codexBin?: string;
}

export const DEFAULT_CONFIG: AmuxConfig = {
  projects: { exclude: [], propagateDeletes: true, maxAutoDeletes: 2 },
  context: { backfillDays: 0, debounceMs: 3000, windowEvents: 400 },
};

export const CONFIG_FILE = path.join(AMUX_HOME, "config.json");

export function loadConfig(forProjectWrite = false): AmuxConfig {
  const parsed = regularFile(CONFIG_FILE, AMUX_HOME) ? readJson<unknown>(CONFIG_FILE, null) : null;
  const raw = isRecord(parsed) ? parsed : {};
  const p = isRecord(raw.projects) ? raw.projects : {};
  const c = isRecord(raw.context) ? raw.context : {};
  // Never silently enable deletes or lose the exclusion list on a damaged config.
  if (forProjectWrite && fs.lstatSync(CONFIG_FILE, { throwIfNoEntry: false }) && (!isRecord(parsed) ||
      (raw.projects !== undefined && !isRecord(raw.projects)) ||
      (p.exclude !== undefined && (!Array.isArray(p.exclude) || !p.exclude.every((x) => typeof x === "string" && x.trim()))) ||
      (p.propagateDeletes !== undefined && typeof p.propagateDeletes !== "boolean") ||
      (p.maxAutoDeletes !== undefined && (typeof p.maxAutoDeletes !== "number" || !Number.isSafeInteger(p.maxAutoDeletes) || p.maxAutoDeletes < 0)))) {
    throw new Error("Invalid project sync configuration");
  }
  const { projects, context } = DEFAULT_CONFIG;
  const integer = (v: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
  return {
    projects: {
      exclude: Array.isArray(p.exclude) ? p.exclude.filter((x): x is string => typeof x === "string" && !!x.trim()) : [],
      propagateDeletes: typeof p.propagateDeletes === "boolean" ? p.propagateDeletes : projects.propagateDeletes,
      maxAutoDeletes: integer(p.maxAutoDeletes, projects.maxAutoDeletes),
    },
    context: {
      backfillDays: integer(c.backfillDays, context.backfillDays),
      debounceMs: integer(c.debounceMs, context.debounceMs, 0, 2 ** 31 - 1),
      windowEvents: integer(c.windowEvents, context.windowEvents, 1),
    },
    ...(typeof raw.codexBin === "string" && raw.codexBin.trim() && !raw.codexBin.includes("\0") ? { codexBin: raw.codexBin } : {}),
  };
}

export function saveConfig(cfg: AmuxConfig): void {
  writeJson(CONFIG_FILE, cfg);
}
