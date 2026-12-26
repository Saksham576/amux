import fs from "node:fs";
import path from "node:path";
import { daemonPid } from "../daemon/pid.js";
import { isRecord, regularFile } from "../core/files.js";
import { AMUX_HOME } from "../core/paths.js";

interface DaemonHealth {
  pid?: number;
  startedAt?: string;
  heartbeatAt?: string;
  lastScanAt?: string;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  lastError?: string;
  projects?: number;
  activeJobs?: number;
  syncCount?: number;
  errorCount?: number;
}

interface MirrorEvent {
  timestamp: string;
  sourceAgent?: string;
  targetAgent?: string;
  sourceSessionId?: string;
  targetSessionId?: string;
  title?: string;
  workspacePath?: string;
  turnCount?: number;
  status: string;
  error?: string;
  nativeReadbackVerified?: boolean;
}

interface RegistryProject {
  key: string;
  name: string;
  roots: string[];
  ids?: Record<string, string>;
  excluded?: boolean;
  lastSynced?: { at?: string };
}

function readJson<T>(file: string, fallback: T, warnings: string[]): T {
  try {
    const full = path.join(AMUX_HOME, file);
    if (!regularFile(full, AMUX_HOME)) return fallback;
    const data = JSON.parse(fs.readFileSync(full, "utf8"));
    if (!isRecord(data)) throw new Error("Invalid JSON object");
    return data as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`${file} 读取失败`);
    return fallback;
  }
}

/** Bound reads so long-running installations keep a lightweight dashboard. */
function readTail(file: string): string {
  let fd: number | undefined;
  try {
    const full = path.join(AMUX_HOME, file);
    if (!regularFile(full, AMUX_HOME)) return "";
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return "";
    const size = stat.size;
    const start = Math.max(0, size - 256 * 1024);
    const buffer = Buffer.alloc(size - start);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8", 0, bytes);
    return start ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function getDashboardStatus(now = Date.now()) {
  const warnings: string[] = [];
  const health = readJson<DaemonHealth>("daemon-health.json", {}, warnings);
  for (const key of ["heartbeatAt", "startedAt", "lastErrorAt", "lastSuccessAt", "lastScanAt", "lastError"] as const) {
    if (typeof health[key] !== "string") delete health[key];
  }
  for (const key of ["pid", "projects", "activeJobs", "syncCount", "errorCount"] as const) {
    if (!Number.isSafeInteger(health[key])) delete health[key];
  }
  const pid = daemonPid();
  const alive = pid !== null;
  const heartbeat = Date.parse(health.heartbeatAt ?? "");
  const heartbeatAgeMs = Number.isFinite(heartbeat) ? now - heartbeat : null;
  const healthy = alive && health.pid === pid && heartbeatAgeMs !== null && Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs >= -5000 && heartbeatAgeMs <= 45000;
  const unresolvedError = Boolean(
    health.lastErrorAt &&
      (!health.lastSuccessAt || Date.parse(health.lastErrorAt) > Date.parse(health.lastSuccessAt)) &&
      !/没有可提取的有效对话内容|既未找到 Codex 会话，也未找到 Antigravity 会话/.test(health.lastError ?? "")
  );
  const events: MirrorEvent[] = [];
  for (const line of readTail("mirror-events.jsonl").split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as MirrorEvent;
      if (typeof event?.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp)) ||
          !["success", "skipped", "error", "historical"].includes(event.status)) continue;
      if ([event.sourceAgent, event.targetAgent, event.sourceSessionId, event.targetSessionId, event.workspacePath, event.title, event.error]
        .some((v) => v != null && typeof v !== "string")) continue;
      if (event.turnCount != null && !Number.isSafeInteger(event.turnCount)) continue;
      events.push(event);
    } catch { /* An in-progress final append is retried on the next refresh. */ }
  }
  // For equal timestamps the last append wins.
  events.reverse();
  const syncState = readJson<{ sourceSyncMap?: Record<string, { targetAgent: string; targetSessionId: string; turnCount: number; updatedAt: number }> }>("mirror-state.json", {}, warnings);
  const knownTargets = new Set(events.map((e) => e.targetSessionId));
  for (const [sourceId, sync] of Object.entries(isRecord(syncState.sourceSyncMap) ? syncState.sourceSyncMap : {})) {
    if (!sync || typeof sync.targetSessionId !== "string" || knownTargets.has(sync.targetSessionId) ||
        !["codex", "antigravity"].includes(sync.targetAgent) || !Number.isFinite(sync.updatedAt) ||
        !Number.isSafeInteger(sync.turnCount) || Math.abs(sync.updatedAt) > 8.64e15) continue;
    events.push({
      timestamp: new Date(sync.updatedAt).toISOString(),
      sourceAgent: sync.targetAgent === "codex" ? "antigravity" : "codex",
      targetAgent: sync.targetAgent,
      sourceSessionId: sourceId,
      targetSessionId: sync.targetSessionId,
      turnCount: sync.turnCount,
      status: "historical",
    });
  }
  events.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const latestByProject = new Map<string, MirrorEvent>();
  for (const event of events) {
    if (event.status !== "success" && event.status !== "error" && event.status !== "skipped") continue;
    const key = JSON.stringify([event.sourceAgent, event.workspacePath ?? event.sourceSessionId ?? event.title]);
    if (!latestByProject.has(key)) latestByProject.set(key, event);
  }
  const unresolvedErrors = [...latestByProject.values()].filter(
    (event) =>
      event.status === "error" &&
      !/没有可提取的有效对话(?:内容|轮次)|既未找到 Codex 会话，也未找到 Antigravity 会话/.test(event.error ?? "")
  );
  const state: "stopped" | "degraded" | "running" = !alive ? "stopped" : !healthy || unresolvedError || unresolvedErrors.length > 0 ? "degraded" : "running";
  const verification = readJson<{ verifiedAt?: string; agent?: string; sessionId?: string; modelContinuation?: boolean; persistedReply?: boolean; independentReload?: boolean }>("verification.json", {}, warnings);
  const registry = readJson<{ initialized?: boolean; updatedAt?: string; projects?: RegistryProject[] }>("registry.json", {}, warnings);
  const projects = (Array.isArray(registry.projects) ? registry.projects : []).filter((project) =>
    typeof project?.name === "string" && Array.isArray(project.roots) && project.roots.every((r) => typeof r === "string")
  ).map((project) => ({
    key: project.key,
    name: project.name,
    roots: project.roots,
    codex: Boolean(project.ids?.codex),
    antigravity: Boolean(project.ids?.antigravity),
    excluded: Boolean(project.excluded),
    lastSyncedAt: project.lastSynced?.at ?? null,
  }));
  return {
    checkedAt: new Date(now).toISOString(),
    verification,
    state,
    alive,
    pid: alive ? pid : null,
    health,
    heartbeatAgeMs,
    warnings,
    unresolvedErrors,
    lastMirrorAt: events.find((event) => event.status === "success" || event.status === "historical")?.timestamp ?? null,
    registryInitialized: registry.initialized === true,
    registryUpdatedAt: registry.updatedAt ?? null,
    projects,
    events: events.slice(0, 60),
    logs: readTail("daemon.log").split("\n").filter(Boolean).slice(-30),
  };
}
