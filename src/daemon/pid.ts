import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AMUX_HOME } from "../core/paths.js";
import { regularFile } from "../core/files.js";

export const PID_FILE = path.join(AMUX_HOME, "daemon.pid");

export function daemonPid(): number | null {
  try {
    if (!regularFile(PID_FILE, AMUX_HOME) || fs.statSync(PID_FILE).size > 32) return null;
    const raw = fs.readFileSync(PID_FILE, "utf8").trim();
    if (!/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > 0x7fffffff) return null;
    const pid = Number(raw);
    process.kill(pid, 0);
    const command = execFileSync("ps", ["-ww", "-p", raw, "-o", "command="], {
      encoding: "utf8", timeout: 2000, maxBuffer: 65536,
    });
    return /(?:^|[\/\s])(?:cli\.[jt]s|amux)\s+daemon\s+run(?:\s|$)/.test(command) ? pid : null;
  } catch { return null; }
}
