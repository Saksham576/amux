import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexAppServerClient, listAllProjects } from "../src/harness/codex/appserver.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

function processFixture() {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  spawn.mockReturnValue(proc);
  return proc;
}
beforeEach(() => { spawn.mockReset(); vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

it("shares initialization and handles split replies, nulls and invalid JSON", async () => {
  const proc = processFixture();
  const client = new CodexAppServerClient("fake");
  const starts = [client.start(), client.start()];
  proc.stdout.write('bad\nnull\n{"id":1,');
  proc.stdout.write('"result":{}}\n');
  await Promise.all(starts);
  expect(spawn).toHaveBeenCalledTimes(1);
  const response = client.request("test", {});
  proc.stdout.write('{"id":2,"result":42}\n');
  expect(await response).toBe(42);
  const stopping = client.stop();
  proc.emit("exit", 0);
  await stopping;
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects all pending work and escalates termination on timeout", async () => {
  const proc = processFixture();
  const client = new CodexAppServerClient("fake");
  const start = client.start();
  proc.stdout.write('{"id":1,"result":{}}\n');
  await start;
  const timeout = expect(client.request("slow", {}, 10)).rejects.toThrow("timeout");
  const aborted = expect(client.request("other", {})).rejects.toThrow("stopped");
  await vi.advanceTimersByTimeAsync(2010);
  await Promise.all([timeout, aborted, client.stop()]);
  expect(proc.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["error", "stdin", "oversize"])("tears down after %s during startup and allows retry", async (kind) => {
  const proc = processFixture();
  const client = new CodexAppServerClient("fake");
  const failure = expect(client.start()).rejects.toThrow();
  if (kind === "oversize") proc.stdout.write("x".repeat(16 * 1024 * 1024 + 1));
  else if (kind === "stdin") proc.stdin.emit("error", new Error("broken pipe"));
  else proc.emit("error", new Error("spawn failed"));
  proc.emit("close");
  await failure;
  const next = processFixture();
  const start = client.start();
  next.stdout.write('{"id":2,"result":{}}\n');
  await start;
  const stop = client.stop();
  next.emit("exit", 0);
  await stop;
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds stderr in exit errors", async () => {
  const proc = processFixture();
  const client = new CodexAppServerClient("fake");
  const start = client.start();
  proc.stderr.write("x".repeat(10000) + "tail");
  proc.emit("exit", 1);
  await expect(start).rejects.toThrow(/^.{1,550}tail$/);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects incomplete pagination instead of treating it as a complete list", async () => {
  const client = new CodexAppServerClient("fake");
  vi.spyOn(client, "request").mockResolvedValue({ data: [], nextCursor: "loop" });
  await expect(listAllProjects(client)).rejects.toThrow("stalled");
});

it.each(["EOF", "SIGTERM"])("exchanges RPCs with a real Node app-server and shuts down via %s", async (shutdown) => {
  vi.useRealTimers();
  const childProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "amux-child-"));
  const client = new CodexAppServerClient(process.execPath);
  try {
    fs.writeFileSync(path.join(cwd, "app-server"), `
      const input = require("node:readline").createInterface({ input: process.stdin });
      let initialized = false;
      input.on("line", line => {
        const { id, method } = JSON.parse(line);
        if (method === "initialized") initialized = true;
        if (method === "pending" || !id) return;
        process.stdout.write(JSON.stringify({ id, result: { method, initialized, pid: process.pid } }) + "\\n");
      });
      input.on("close", () => {
        require("node:fs").writeFileSync("closed", "eof");
        if (${shutdown === "SIGTERM"}) setInterval(() => {}, 1000);
      });
    `);
    // Node resolves the client's unmodified "app-server" argv relative to the fixture directory.
    spawn.mockImplementationOnce((bin, args, options) => childProcess.spawn(bin, args, { ...options, cwd }));
    await client.start();
    const reply = await client.request("ping", {});
    expect(reply).toMatchObject({ method: "ping", initialized: true });
    expect(reply.pid).not.toBe(process.pid);
    const pending = expect(client.request("pending", {})).rejects.toThrow("stopped");
    await Promise.all([client.stop(), pending]);
    expect(fs.readFileSync(path.join(cwd, "closed"), "utf8")).toBe("eof");
    const child = spawn.mock.results[0].value;
    expect(child.pid).toBe(reply.pid);
    if (shutdown === "SIGTERM") expect(child.signalCode).toBe("SIGTERM");
    else expect(child.exitCode).toBe(0);
  } finally {
    await client.stop();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
