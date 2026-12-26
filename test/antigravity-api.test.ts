import fs from "node:fs";
import http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isolatedHome } from "./fixtures.js";

const file = isolatedHome();
let server: http.Server;
let port: number;
const endpoint = (overrides: object = {}) => fs.writeFileSync(file("agy/daemon/hub_1.json"), JSON.stringify({
  pid: process.pid, httpPort: port, csrfToken: "fixture", ...overrides,
}));

beforeEach(async () => {
  fs.mkdirSync(file("agy/daemon"), { recursive: true });
  server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  port = address.port;
  endpoint();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("sends JSON and the CSRF header only to loopback", async () => {
  const { antigravityRequest } = await import("../src/mirror/antigravity-api.js");
  server.once("request", (req, res) => {
    res.end(JSON.stringify({ url: req.url, token: req.headers["x-codeium-csrf-token"], method: req.method, host: req.headers.host }));
  });
  expect(await antigravityRequest("StartCascade", { text: "你好" })).toEqual({
    url: "/exa.language_server_pb.LanguageServerService/StartCascade", token: "fixture", method: "POST", host: "127.0.0.1:" + port,
  });
});

it.each(["../bad", "Bad?query", "http://example.invalid", "a\nb"])("rejects invalid method %j", async (method) => {
  const { antigravityRequest } = await import("../src/mirror/antigravity-api.js");
  await expect(antigravityRequest(method, {})).rejects.toThrow("method");
});

it.each([{ pid: 0 }, { pid: -1 }, { httpPort: 65536 }, { httpPort: 0.2 }, { csrfToken: "bad\nheader" }])("ignores invalid endpoint %j", async (overrides) => {
  endpoint(overrides);
  const { antigravityRequest } = await import("../src/mirror/antigravity-api.js");
  await expect(antigravityRequest("Test", {})).rejects.toThrow("未运行");
});

it.each([200, 302, 500])("reports safe errors without echoing the response for HTTP %i", async (code) => {
  const { antigravityRequest } = await import("../src/mirror/antigravity-api.js");
  server.once("request", (_, res) => res.writeHead(code).end("private text"));
  await expect(antigravityRequest("Test", {})).rejects.toThrow(code === 200 ? /无效 JSON$/ : new RegExp("HTTP " + code + "$"));
});

it("refuses oversized responses before buffering", async () => {
  const { antigravityRequest } = await import("../src/mirror/antigravity-api.js");
  server.once("request", (_, res) => res.writeHead(200, { "Content-Length": 1e8 }).flushHeaders());
  await expect(antigravityRequest("Test", {})).rejects.toThrow("响应过大");
});

it("aborts a stalled response at the absolute deadline", async () => {
  const { antigravityRequest } = await import("../src/mirror/antigravity-api.js");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const connected = new Promise<void>((resolve) => server.once("request", (_, res) => {
    res.write("{");
    resolve();
  }));
  const response = expect(antigravityRequest("Test", {})).rejects.toThrow("超时");
  await connected;
  await vi.advanceTimersByTimeAsync(30000);
  await response;
});
