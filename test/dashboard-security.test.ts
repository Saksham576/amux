import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import vm from "node:vm";
import { expect, it, vi } from "vitest";
import { isolatedHome } from "./fixtures.js";
import { dashboardHtml } from "../src/dashboard/page.js";

const file = isolatedHome();
const script = dashboardHtml.split("<script>")[1].split("</script>")[0];
const hostile = '<img src=x onerror="bad()">\' & </script>';

it("serves only local requests with a matching script hash, strict routes and methods", async () => {
  const { startDashboard } = await import("../src/dashboard/index.js");
  const server = await startDashboard({ port: 0 });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    expect(address.address).toBe("127.0.0.1");
    const request = (path: string, method = "GET") => new Promise<http.IncomingMessage>((resolve, reject) => {
      http.request({ host: address.address, port: address.port, method, path }, (res) => {
        res.resume();
        res.on("end", () => resolve(res));
      }).on("error", reject).end();
    });
    const page = await request("/");
    const hash = createHash("sha256").update(script).digest("base64");
    expect(page.headers["content-security-policy"]).toContain("script-src 'sha256-" + hash + "'");
    expect(page.headers["x-frame-options"]).toBe("DENY");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect((await request("//[")).statusCode).toBe(400);
    expect((await request("/missing")).statusCode).toBe(404);
    expect((await request("/", "PUT")).statusCode).toBe(405);
    expect((await request("/api/status?refresh=1")).statusCode).toBe(200);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

it("isolates broken status sources and out-of-range timestamps", async () => {
  const { getDashboardStatus } = await import("../src/dashboard/status.js");
  fs.writeFileSync(file("daemon-health.json"), "null");
  fs.writeFileSync(file("registry.json"), '{"projects":[null,{"name":2},{"name":"ok","roots":["/a"]}]}');
  fs.writeFileSync(file("mirror-state.json"), '{"sourceSyncMap":{"x":null,"y":{"targetSessionId":"a","updatedAt":1e25}}}');
  fs.writeFileSync(file("mirror-events.jsonl"), 'null\n{"timestamp":"bad","status":"error"}\n');
  fs.symlinkSync(file("registry.json"), file("daemon.log"));
  const status = getDashboardStatus();
  expect(status.warnings).toHaveLength(1);
  expect(status.events).toEqual([]);
  expect(status.projects.map((p) => p.name)).toEqual(["ok"]);
  expect(status.logs).toEqual([]);
});

it("renders titles, tooltips, paths, names, errors and logs as literal DOM values", () => {
  class Element {
    textContent = "";
    title = "";
    value = "";
    children: Element[] = [];
    classList = { remove() {} };
    append(...els: Element[]) { this.children.push(...els); }
    replaceChildren() { this.children = []; }
    addEventListener() {}
    set innerHTML(_: string) { throw new Error("HTML sink"); }
    set outerHTML(_: string) { throw new Error("HTML sink"); }
  }
  const els: Record<string, Element> = {};
  const document = { createElement: () => new Element(), querySelectorAll: () => [],
    getElementById: (id: string) => els[id] ??= new Element() };
  const data = { health: {}, state: "stopped", unresolvedErrors: [], events: [{ status: "error", title: hostile, error: hostile, timestamp: "2026-01-01" }],
    projects: [{ name: hostile, roots: [hostile] }], logs: [hostile], warnings: [], checkedAt: "2026-01-01" };
  vm.runInNewContext(script.split("\nrefresh();")[0] + "\nrender(data);", { document, data, location: { host: "localhost" } });
  const main = els["recent-events"].children[0].children[1];
  expect(main.children[0]).toMatchObject({ textContent: hostile, title: hostile });
  expect(main.children.at(-1)?.textContent).toBe(hostile);
  expect(els["project-rows"].children[0].children.slice(0, 2).map((c) => c.textContent)).toEqual([hostile, hostile]);
  expect(els.logs.textContent).toBe(hostile);
});

it.each(["dashboard", "append"])("closes a FIFO swapped in between the %s check and open", async (mode) => {
  const { getDashboardStatus } = await import("../src/dashboard/status.js");
  const { openAppend } = await import("../src/core/files.js");
  const target = file("daemon.log");
  fs.writeFileSync(target, "old");
  execFileSync("mkfifo", [file("pipe")]);
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  // A reader lets even a non-blocking writer open the FIFO, so fstat must reject it.
  const reader = mode === "append" ? fs.openSync(file("pipe"), O_RDONLY | O_NONBLOCK) : undefined;
  const open = fs.openSync;
  const read = vi.spyOn(fs, "readSync");
  let opened: number | undefined;
  let flagsUsed = 0;
  vi.spyOn(fs, "openSync").mockImplementation((name, flags, permissions) => {
    if (name !== target) return open(name, flags, permissions);
    fs.renameSync(file("pipe"), target);
    flagsUsed = Number(flags);
    // Force non-blocking even on regression so this test cannot hang the worker.
    opened = open(name, flagsUsed | O_NONBLOCK, permissions);
    return opened;
  });
  try {
    if (mode === "append") expect(() => openAppend(target)).toThrow("Expected regular file");
    else expect(getDashboardStatus().logs).toEqual([]);
    expect(opened).toBeDefined();
    expect(flagsUsed & O_NONBLOCK).toBe(O_NONBLOCK);
    expect(flagsUsed & O_NOFOLLOW).toBe(O_NOFOLLOW);
    expect(read.mock.calls.some(([fd]) => fd === opened)).toBe(false);
    expect(() => fs.fstatSync(opened!)).toThrow(/EBADF/);
  } finally {
    if (reader !== undefined) fs.closeSync(reader);
    if (opened !== undefined) {
      try { fs.closeSync(opened); } catch { /* already closed */ }
    }
  }
});
