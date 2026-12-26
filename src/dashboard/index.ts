import { createHash } from "node:crypto";
import http from "node:http";
import { dashboardHtml } from "./page.js";
import { getDashboardStatus } from "./status.js";

const script = dashboardHtml.split("<script>")[1].split("</script>")[0];
const hash = createHash("sha256").update(script).digest("base64");

export async function startDashboard(options: { port?: number } = {}): Promise<http.Server> {
  const port = options.port ?? 4317;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError("Invalid dashboard port");
  const server = http.createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? "") || request.headers["sec-fetch-site"] === "cross-site") {
      response.writeHead(403).end();
      return;
    }
    const pathname = request.url?.split("?", 1)[0];
    if (!pathname?.startsWith("/") || pathname.startsWith("//")) {
      response.writeHead(400).end();
      return;
    }
    if (pathname === "/api/status" || pathname === "/healthz") {
      try {
        const status = getDashboardStatus();
        const json = JSON.stringify(status);
        response.writeHead(pathname === "/healthz" && status.state !== "running" ? 503 : 200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(json);
      } catch {
        response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "状态数据读取失败" }));
      }
      return;
    }
    if (pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(dashboardHtml);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}
