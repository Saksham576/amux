import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { regularFile } from '../core/files.js';
import { ANTIGRAVITY_APP_DATA } from '../core/paths.js';

interface Endpoint { pid: number; httpPort: number; csrfToken: string }

function discover(): Endpoint {
  const dir = path.join(ANTIGRAVITY_APP_DATA, 'daemon');
  let endpoint: Endpoint | undefined;
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^hub_\d+\.json$/.test(file)) continue;
    try {
      const full = path.join(dir, file);
      if (!regularFile(full, ANTIGRAVITY_APP_DATA) || fs.statSync(full).size > 65536) continue;
      const candidate = JSON.parse(fs.readFileSync(full, 'utf8')) as Endpoint;
      const { pid, httpPort, csrfToken } = candidate;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
          !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535 ||
          typeof csrfToken !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(csrfToken)) continue;
      process.kill(pid, 0);
      endpoint = candidate;
    } catch { /* A stale endpoint is expected after an app restart. */ }
  }
  if (!endpoint) throw new Error('Antigravity 未运行，等待应用启动后重试原生镜像');
  return endpoint;
}

/** Direct loopback only. The deadline includes connection and body streaming. */
export async function antigravityRequest<T = any>(method: string, body: unknown): Promise<T> {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(method)) throw new Error('Invalid Antigravity method');
  const endpoint = discover();
  const payload = JSON.stringify(body);
  const limit = 32 * 1024 * 1024;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    return await new Promise<T>((resolve, reject) => {
      const fail = (reason: string) => {
        reject(new Error(`Antigravity ${method} ${controller.signal.aborted ? '超时' : reason}`));
        req.destroy();
      };
      const req = http.request({
        hostname: '127.0.0.1', port: endpoint.httpPort, method: 'POST', agent: false, signal: controller.signal,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': endpoint.csrfToken, 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        res.on('error', () => fail('响应中断'));
        res.on('aborted', () => fail('响应中断'));
        if (res.statusCode !== 200) return fail(`HTTP ${res.statusCode}`);
        if (Number(res.headers['content-length']) > limit) return fail('响应过大');
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) return fail('响应过大');
          chunks.push(chunk);
        });
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T); }
          catch { fail('无效 JSON'); }
        });
      });
      req.on('error', () => fail('连接失败'));
      req.end(payload);
    });
  } finally { clearTimeout(timer); }
}
