import { safeId } from "../core/files.js";
import { log } from "../core/log.js";
import { validRoot } from "../core/paths.js";
import type { HarnessProject } from "../core/types.js";

/** Validate identities before filtering, including projects without any local folders. */
export function localProjects(harness: string, rows: HarnessProject[], onSkipped?: (id: string) => void): HarnessProject[] {
  const seen = new Set<string>();
  const local: HarnessProject[] = [];
  for (const p of rows) {
    if (!safeId(p?.id) || seen.has(p.id) || p.harness !== harness ||
        typeof p.name !== "string" || !Array.isArray(p.roots)) throw new Error("Invalid project list");
    seen.add(p.id);
    const roots = p.roots.filter(validRoot);
    if (roots.length) local.push({ ...p, roots });
    else {
      onSkipped?.(p.id);
      log(harness, `跳过没有本地根目录的项目「${p.name}」`, "warn");
    }
  }
  return local;
}
