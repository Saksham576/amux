import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CODEX_HOME } from "../../core/paths.js";

const DESKTOP_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const DESKTOP_CODEX_ALT = "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex";

/** Locate a codex binary that supports the experimental project API. */
export function findCodexBin(override?: string): string {
  if (override) return override;
  if (process.env.AMUX_CODEX_BIN) return process.env.AMUX_CODEX_BIN;
  for (const p of [DESKTOP_CODEX, DESKTOP_CODEX_ALT]) if (fs.existsSync(p)) return p;
  return "codex";
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Minimal JSON-RPC client for `codex app-server` (stdio).
 * Writes go through Codex' own code path (migrations, locks, idempotency keys) — amux never writes Codex SQLite directly.
 */
export class CodexAppServerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = "";
  private stderr = "";

  constructor(private bin: string = findCodexBin()) {}

  private starting?: Promise<void>;
  private stopping?: Promise<void>;

  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    if (this.proc) return;
    this.starting = this.initialize();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  private async initialize(): Promise<void> {
    const proc = spawn(this.bin, ["app-server", "--disable", "shell_snapshot"], {
      env: { ...process.env, CODEX_HOME },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.buf = this.stderr = "";
    const fail = (error: Error) => {
      if (this.proc !== proc) return;
      this.rejectPending(error);
      void this.stop();
    };
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (this.proc !== proc) return;
      try { this.onData(chunk); } catch { fail(new Error("Invalid codex app-server response")); }
    });
    proc.stderr.on("data", (d: Buffer) => {
      if (this.proc === proc) this.stderr = (this.stderr + d.toString()).slice(-4000);
    });
    for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream.on("error", fail);
    proc.on("error", fail);
    proc.once("exit", (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.rejectPending(new Error(`codex app-server exited (${code}): ${this.stderr.trim().slice(-500)}`));
    });
    try {
      await this.request("initialize", {
        clientInfo: { name: "amux", title: "amux (Agent Multiplexer)", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      if (this.proc !== proc) throw new Error("codex app-server stopped during initialization");
      this.notify("initialized");
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private rejectPending(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.buf = "";
  }

  private onData(chunk: string): void {
    const maxLine = 16 * 1024 * 1024;
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      if (nl > maxLine) throw new Error("Oversized response");
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg?.id === "number" && this.pending.has(msg.id) && ("result" in msg || "error" in msg)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`codex ${typeof msg.error.code === "number" ? msg.error.code : ""}: ${typeof msg.error.message === "string" ? msg.error.message.slice(0, 1000) : "RPC failed"}`));
        else p.resolve(msg.result);
      }
    }
    if (this.buf.length > maxLine) throw new Error("Oversized response");
  }

  private notify(method: string, params?: unknown): void {
    this.proc?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n");
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 15000): Promise<T> {
    if (!this.proc) return Promise.reject(new Error("codex app-server not started"));
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) return Promise.reject(new Error("Invalid request timeout"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server timeout on ${method}`));
        void this.stop();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc!.stdin.write(line); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
        void this.stop();
      }
    });
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.rejectPending(new Error("codex app-server stopped"));
    this.stopping = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        proc.off("exit", done);
        proc.off("close", done);
        proc.stdin.destroy();
        proc.stdout.destroy();
        proc.stderr.destroy();
        resolve();
      };
      let timer = setTimeout(() => {
        timer = setTimeout(() => { proc.kill("SIGKILL"); done(); }, 500);
        proc.kill("SIGTERM");
      }, 1500);
      proc.once("exit", done);
      proc.once("close", done);
      proc.stdin.end();
    });
    try { await this.stopping; } finally { this.stopping = undefined; }
  }
}

export interface CodexApiProject {
  id: string;
  name: string;
  roots: { path: string }[];
  metadata?: Record<string, string>;
  position?: number;
  updatedAt?: number;
}

export async function listAllProjects(client: CodexAppServerClient): Promise<CodexApiProject[]> {
  const out: CodexApiProject[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const res: { data: CodexApiProject[]; nextCursor?: string | null } = await client.request("project/list", {
      limit: 100,
      cursor,
    });
    if (!Array.isArray(res?.data) || (res.nextCursor != null && typeof res.nextCursor !== "string")) {
      throw new Error("Invalid Codex project page");
    }
    out.push(...res.data);
    if (!res.nextCursor) return out;
    if (res.nextCursor === cursor) throw new Error("Codex project pagination stalled");
    cursor = res.nextCursor;
  }
  throw new Error("Codex project list incomplete");
}

export function codexStateDb(): string {
  return path.join(CODEX_HOME, "state_5.sqlite");
}
