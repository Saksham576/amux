import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { beforeEach, afterEach, vi } from "vitest";

export function isolatedHome() {
  let root: string;
  beforeEach(() => {
    vi.resetModules();
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "amux-test-")));
    vi.stubEnv("AMUX_HOME", root);
    vi.stubEnv("CODEX_HOME", path.join(root, "codex"));
    vi.stubEnv("AMUX_AGY_HOME", path.join(root, "agy"));
    vi.stubEnv("AMUX_AGY_PROJECTS_DIR", path.join(root, "projects"));
    vi.stubEnv("AMUX_LLM_API_KEY", "");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return (...parts: string[]) => path.join(root, ...parts);
}
