import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppEnv, ExecutionContextLike } from './core/types.ts';
import worker from './worker.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function parseEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function loadLocalEnv(): void {
  parseEnvFile(path.join(ROOT_DIR, '.env'));
  parseEnvFile(path.join(ROOT_DIR, '.dev.vars'));
}

function buildAppEnv(): AppEnv {
  return {
    COINGECKO_API_KEY: process.env.COINGECKO_API_KEY,
    COINGECKO_BASE_URL: process.env.COINGECKO_BASE_URL,
    FINNHUB_API_KEY: process.env.FINNHUB_API_KEY,
    SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
    JUPITER_QUOTE_URL: process.env.JUPITER_QUOTE_URL,
    CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS,
    RATE_LIMIT_PER_MIN: process.env.RATE_LIMIT_PER_MIN,
    ENVIRONMENT: process.env.ENVIRONMENT || 'development',
  };
}

function serveStaticFile(reqPath: string): Response {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const decoded = decodeURIComponent(cleanPath);
  const candidate = path.resolve(PUBLIC_DIR, `.${decoded}`);

  if (candidate !== PUBLIC_DIR && !candidate.startsWith(PUBLIC_DIR + path.sep)) {
    return new Response('Forbidden', { status: 403 });
  }

  let target = candidate;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    const htmlFallback = path.join(PUBLIC_DIR, 'index.html');
    if (decoded === '/' && fs.existsSync(htmlFallback)) {
      target = htmlFallback;
    } else {
      return new Response('Not Found', { status: 404 });
    }
  }

  const ext = path.extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const buf = fs.readFileSync(target);
  return new Response(buf, {
    status: 200,
    headers: {
      'content-type': contentType,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
    },
  });
}

async function readNodeRequestBody(req: http.IncomingMessage): Promise<Uint8Array | undefined> {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;

  const chunks: Buffer[] = [];
  let total = 0;
  const hardLimit = 80 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    chunks.push(buf);
    if (total > hardLimit) {
      break;
    }
  }
  return chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : undefined;
}

export async function handleNodeRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  customWorker = worker,
): Promise<void> {
  try {
    const host = req.headers.host || '127.0.0.1:4101';
    const url = new URL(req.url || '/', `http://${host}`);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }
      if (!headers.has('x-forwarded-for') && req.socket?.remoteAddress) {
        headers.set('x-forwarded-for', req.socket.remoteAddress);
      }

      const body = await readNodeRequestBody(req);
      const webRequest = new Request(url.toString(), {
        method: req.method || 'GET',
        headers,
        body,
      });

      const backgroundTasks: Promise<unknown>[] = [];
      const ctx: ExecutionContextLike = {
        waitUntil(promise: Promise<unknown>) {
          backgroundTasks.push(promise);
        },
      };

      const webResponse = await customWorker.fetch(webRequest, buildAppEnv(), ctx);
      if (backgroundTasks.length > 0) {
        await Promise.allSettled(backgroundTasks);
      }

      const outHeaders: Record<string, string> = {};
      webResponse.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(webResponse.status, outHeaders);
      const arrayBuf = await webResponse.arrayBuffer();
      res.end(Buffer.from(arrayBuf));
      return;
    }

    const staticRes = serveStaticFile(url.pathname);
    const outHeaders: Record<string, string> = {};
    staticRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(staticRes.status, outHeaders);
    const staticBuf = await staticRes.arrayBuffer();
    res.end(Buffer.from(staticBuf));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Node dev-server error';
    console.error(JSON.stringify({ event: 'dev_server_error', error: msg }));
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Internal dev-server error' }));
  }
}

export function createNodeHttpServer(customWorker = worker): http.Server {
  return http.createServer((req, res) => handleNodeRequest(req, res, customWorker));
}

const isMainEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  loadLocalEnv();
  const port = Number(process.env.PORT) || 4101;
  const host = process.env.HOST || '127.0.0.1';
  const server = createNodeHttpServer(worker);
  server.listen(port, host, () => {
    console.log(
      JSON.stringify({
        event: 'dev_server_listening',
        url: `http://${host}:${port}`,
        dataMode: process.env.COINGECKO_API_KEY ? 'live-or-hybrid' : 'sample-snapshot',
      }),
    );
  });
}
