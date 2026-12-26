import path from "node:path";
import type { HandoffState, NormalizedEvent } from "./types.js";
import { appendText, isRecord, regularFile, safeId, writeJson } from "./files.js";
import { parseJsonLine, readJson, readTailLines } from "./jsonl.js";
import type { Cursor } from "../harness/types.js";
import { ensureDir, exists } from "./paths.js";

function validEvent(e: NormalizedEvent | null): e is NormalizedEvent {
  return !!e && typeof e.id === "string" && !!e.id && safeId(e.agent) && typeof e.sessionId === "string" &&
    typeof e.ts === "string" && typeof e.text === "string" &&
    ["user_message", "agent_message", "command", "file_change", "tool_error", "artifact", "decision", "pitfall"].includes(e.kind) &&
    (e.command === undefined || typeof e.command === "string") && (e.reason === undefined || typeof e.reason === "string") &&
    (e.files === undefined || (Array.isArray(e.files) && e.files.every((f) => typeof f?.path === "string")));
}

/** Per-project storage under `<primaryRoot>/.amux/`. */
export class ProjectStore {
  readonly dir: string;
  private recentIds: Set<string> | null = null;

  constructor(readonly primaryRoot: string) {
    this.dir = path.join(primaryRoot, ".amux");
  }

  get stateFile() {
    return path.join(this.dir, "state.json");
  }
  get historyFile() {
    return path.join(this.dir, "history.jsonl");
  }
  get manualFile() {
    return path.join(this.dir, "manual.jsonl");
  }
  get cursorsFile() {
    return path.join(this.dir, "cursors.json");
  }

  exists(): boolean {
    return exists(this.dir);
  }

  ensure(): void {
    ensureDir(this.dir);
  }

  loadState(): HandoffState | null {
    if (!regularFile(this.stateFile, this.dir)) return null;
    const s = readJson<HandoffState | null>(this.stateFile, null);
    if (!s || s.version !== 1 || typeof s.project?.name !== "string" || !Array.isArray(s.project.roots) ||
        !s.project.roots.every((r) => typeof r === "string") || typeof s.updatedAt !== "string" ||
        typeof s.currentObjective !== "string" || !isRecord(s.stats?.sessions) ||
        ![s.activeFiles, s.decisions, s.triedAndFailed, s.recentTurns].every((a) => Array.isArray(a) && a.every(isRecord))) return null;
    return s;
  }

  saveState(s: HandoffState): void {
    this.ensure();
    writeJson(this.stateFile, s);
  }

  loadCursors(): Record<string, Cursor> {
    if (!regularFile(this.cursorsFile, this.dir)) return {};
    const data = readJson<unknown>(this.cursorsFile, {});
    if (!isRecord(data)) return {};
    const cursors: Record<string, Cursor> = {};
    for (const [key, c] of Object.entries(data)) {
      if (Object.hasOwn(Object.prototype, key) || key === "prototype" || !isRecord(c)) continue;
      if (typeof c.offset !== "number" || !Number.isSafeInteger(c.offset) || c.offset < 0) continue;
      if (c.extra !== undefined && !isRecord(c.extra)) continue;
      cursors[key] = { offset: c.offset, ...(c.extra ? { extra: c.extra } : {}) };
    }
    return cursors;
  }

  saveCursors(c: Record<string, Cursor>): void {
    this.ensure();
    writeJson(this.cursorsFile, c);
  }

  private ids(): Set<string> {
    if (!this.recentIds) {
      this.recentIds = new Set(
        this.tailEvents(20000).map((event) => event.id),
      );
    }
    return this.recentIds;
  }

  /** Append events, skipping ids already present (bounded de-dup window). Returns appended events. */
  appendEvents(events: NormalizedEvent[]): NormalizedEvent[] {
    if (!events.length) return [];
    const ids = this.ids();
    const batch = new Set<string>();
    const fresh: NormalizedEvent[] = [];
    for (const e of events) {
      if (ids.has(e.id) || batch.has(e.id)) continue;
      batch.add(e.id);
      fresh.push(e);
    }
    if (fresh.length) {
      this.ensure();
      const manual = fresh.filter((e) => e.agent === "manual");
      if (manual.length) {
        const saved = new Set(this.manualEvents().map((e) => e.id));
        const pending = manual.filter((e) => !saved.has(e.id));
        if (pending.length) appendText(this.manualFile, pending.map((e) => JSON.stringify(e)).join("\n") + "\n");
      }
      appendText(this.historyFile, fresh.map((e) => JSON.stringify(e)).join("\n") + "\n");
      for (const id of batch) ids.add(id);
      while (ids.size > 20000) ids.delete(ids.values().next().value!);
    }
    return fresh;
  }

  /** Most recent `n` events (chronological). */
  tailEvents(n: number): NormalizedEvent[] {
    if (n <= 0 || !regularFile(this.historyFile, this.dir)) return [];
    return readTailLines(this.historyFile, n)
      .map((l) => parseJsonLine<NormalizedEvent>(l))
      .filter(validEvent);
  }

  manualEvents(): NormalizedEvent[] {
    if (!regularFile(this.manualFile, this.dir)) return [];
    return readTailLines(this.manualFile, 500)
      .map((l) => parseJsonLine<NormalizedEvent>(l))
      .filter(validEvent);
  }
}
