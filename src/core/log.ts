import { appendText, privateDir } from "./files.js";
import path from "node:path";
import pc from "picocolors";
import { fmtTime } from "./text.js";

export type LogLevel = "info" | "warn" | "error" | "debug";

let logFile: string | null = null;
let quiet = false;
/** When true, log to stderr (MCP stdio mode must never write to stdout). */
let useStderr = false;

export function setLogFile(file: string | null): void {
  logFile = null;
  if (file) {
    try { privateDir(path.dirname(file)); logFile = file; } catch { /* console only */ }
  }
}
export function setQuiet(q: boolean): void {
  quiet = q;
}
export function setStderr(v: boolean): void {
  useStderr = v;
}

const tagColor: Record<string, (s: string) => string> = {
  codex: pc.cyan,
  antigravity: pc.magenta,
  projects: pc.yellow,
  amux: pc.green,
  mcp: pc.blue,
};

export function singleLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ");
}

export function log(tag: string, msg: string, level: LogLevel = "info"): void {
  if (level === "debug" && !process.env.AMUX_DEBUG) return;
  tag = singleLine(tag);
  msg = singleLine(msg);
  const ts = fmtTime();
  const plain = `[${ts}] [${tag}] ${msg}`;
  if (logFile) {
    try {
      appendText(logFile, plain + "\n");
    } catch {
      /* ignore */
    }
  }
  if (quiet) return;
  const key = tag.toLowerCase().split(/\s|→/)[0];
  const color = Object.hasOwn(tagColor, key) ? tagColor[key] : pc.white;
  const lvl = level === "error" ? pc.red : level === "warn" ? pc.yellow : (s: string) => s;
  const line = `${pc.dim(`[${ts}]`)} ${color(`[${tag}]`)} ${lvl(msg)}`;
  if (useStderr || level === "error") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}
