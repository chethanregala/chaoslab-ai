import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { dashboardDefaults } from './contracts.ts';
import { ChaosLabEvidenceReader, isValidNightId, isValidRunId } from './reader.ts';
import { DashboardSnapshotService } from './snapshot.ts';

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const staticAssets = new Map<string, { file: string; mime: string }>([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', mime: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', mime: 'application/javascript; charset=utf-8' }],
  ['/agents.js', { file: 'agents.js', mime: 'application/javascript; charset=utf-8' }],
]);

const cspPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Security-Policy': cspPolicy,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headOnly = false) {
  const body = JSON.stringify(payload);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  }));
  res.end(headOnly ? undefined : body);
}

function sendText(res: ServerResponse, status: number, contentType: string, text: string, extraHeaders: Record<string, string> = {}, headOnly = false) {
  res.writeHead(status, baseHeaders({
    'Content-Type': contentType,
    'Content-Length': String(Buffer.byteLength(text)),
    ...extraHeaders,
  }));
  res.end(headOnly ? undefined : text);
}

function isAllowedLoopbackHostHeader(headerValue: string | undefined): boolean {
  if (!headerValue) return true;
  const trimmed = headerValue.trim().toLowerCase();
  if (/^127\.0\.0\.1(?::\d{1,5})?$/.test(trimmed)) return true;
  if (/^localhost(?::\d{1,5})?$/.test(trimmed)) return true;
  if (/^\[::1\](?::\d{1,5})?$/.test(trimmed)) return true;
  return false;
}

function isAllowedLoopbackOriginHeader(originValue: string | undefined): boolean {
  if (!originValue) return true;
  try {
    const parsed = new URL(originValue);
    return parsed.protocol === 'http:' && loopbackHosts.has(parsed.hostname);
  } catch {
    return false;
  }
}

function hasUnsafeUrlInput(rawUrl: string) {
  if (rawUrl.includes('\\') || rawUrl.includes('\0') || rawUrl.includes(':')) return true;
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    return true;
  }
  return decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0') || decoded.includes(':');
}

export interface DashboardServerOptions {
  root?: string;
  host?: string;
  port?: number;
  uiDir?: string;
  runCacheTtlMs?: number;
}

export function createDashboardServer(options: DashboardServerOptions = {}): {
  server: Server;
  reader: ChaosLabEvidenceReader;
  snapshotService: DashboardSnapshotService;
  start: () => Promise<{ host: string; port: number; url: string }>;
  stop: () => Promise<void>;
} {
  const host = options.host ?? dashboardDefaults.host;
  if (!loopbackHosts.has(host)) {
    throw Error('Dashboard server must bind to loopback only');
  }
  const port = options.port ?? dashboardDefaults.port;
  const uiDir = realpathSync.native(resolve(options.uiDir ?? join(import.meta.dirname, '../../dashboard')));
  const reader = new ChaosLabEvidenceReader(options.root, options.runCacheTtlMs);
  const snapshotService = new DashboardSnapshotService(reader);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host header' }, method === 'HEAD');
      return;
    }
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!isAllowedLoopbackOriginHeader(originHeader)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' }, method === 'HEAD');
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, baseHeaders({
        Allow: 'GET, HEAD',
        'Content-Type': 'application/json; charset=utf-8',
      }));
      res.end(JSON.stringify({ error: 'Method not allowed; dashboard is read-only' }));
      return;
    }
    const headOnly = method === 'HEAD';
    const rawTarget = req.url ?? '/';
    const [rawPath] = rawTarget.split('?');
    if (hasUnsafeUrlInput(rawPath)) {
      sendJson(res, 400, { error: 'Invalid path' }, headOnly);
      return;
    }

    let url: URL;
    try {
      url = new URL(rawTarget, `http://${host}`);
    } catch {
      sendJson(res, 400, { error: 'Malformed URL' }, headOnly);
      return;
    }
    const pathname = url.pathname;

    // 1. Static allowlisted dashboard files
    const asset = staticAssets.get(pathname);
    if (asset) {
      const full = join(uiDir, asset.file);
      if (!existsSync(full)) {
        sendJson(res, 404, { error: 'Asset not found' }, headOnly);
        return;
      }
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(full) !== resolve(full)) {
        sendJson(res, 403, { error: 'Unsafe asset path' }, headOnly);
        return;
      }
      const text = readFileSync(full, 'utf8');
      sendText(res, 200, asset.mime, text, {}, headOnly);
      return;
    }

    // 2. Reject secret/sensitive routes explicitly
    if (/\.env|\.sqlite|usage\.sqlite|owner\.sqlite|live\.sqlite/i.test(pathname)) {
      sendJson(res, 403, { error: 'Forbidden' }, headOnly);
      return;
    }

    // 3. Snapshot endpoint
    if (pathname === '/api/snapshot') {
      const runParam = url.searchParams.get('run') ?? undefined;
      const nightParam = url.searchParams.get('night') ?? undefined;
      if (runParam !== undefined && !isValidRunId(runParam)) {
        sendJson(res, 400, { error: 'Invalid run identifier' }, headOnly);
        return;
      }
      if (nightParam !== undefined && !isValidNightId(nightParam)) {
        sendJson(res, 400, { error: 'Invalid night identifier' }, headOnly);
        return;
      }
      try {
        const snap = snapshotService.getSnapshot({
          runId: runParam,
          nightId: nightParam,
          force: url.searchParams.get('refresh') === '1',
        });
        sendJson(res, 200, snap, headOnly);
      } catch {
        sendJson(res, 503, { error: 'Snapshot temporarily unavailable' }, headOnly);
      }
      return;
    }

    // 4. Server-Sent Events live stream
    if (pathname === '/api/events') {
      res.writeHead(200, baseHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
      }));
      if (headOnly) {
        res.end();
        return;
      }
      try {
        const initial = snapshotService.getSnapshot();
        res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
      } catch {
        res.write(`event: unavailable\ndata: ${JSON.stringify({ stale: true, error: 'Snapshot unavailable' })}\n\n`);
      }
      const unsub = snapshotService.subscribe(snap => {
        if (!res.destroyed) {
          res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
        }
      });
      const keepalive = setInterval(() => {
        if (!res.destroyed) res.write(': ping\n\n');
      }, 15_000);
      keepalive.unref();
      req.on('close', () => {
        clearInterval(keepalive);
        unsub();
      });
      return;
    }

    // 5. Filtered & paginated runs collection
    if (pathname === '/api/runs') {
      const modeFilter = url.searchParams.get('mode') ?? 'ALL';
      const verdictFilter = url.searchParams.get('verdict') ?? 'ALL';
      const searchRaw = (url.searchParams.get('q') ?? '').trim();
      if (searchRaw && !/^[A-Za-z0-9_-]{1,32}$/.test(searchRaw)) {
        sendJson(res, 400, { error: 'Invalid search query' }, headOnly);
        return;
      }
      const limitRaw = Number(url.searchParams.get('limit') ?? '25');
      const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 25;
      const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

      const nights = reader.listNights();
      const activePipeline = nights.find(n => n.state === 'RUNNING')?.currentPipeline ?? null;
      let runs = reader.listRuns(false, activePipeline);
      if (modeFilter === 'DEMO_LIVE' || modeFilter === 'SIMULATED') {
        runs = runs.filter(r => r.mode === modeFilter);
      }
      if (verdictFilter !== 'ALL') {
        runs = runs.filter(r => r.verdict === verdictFilter);
      }
      if (searchRaw) {
        const needle = searchRaw.toLowerCase();
        runs = runs.filter(r => r.run.toLowerCase().includes(needle) || (r.scheduleId?.toLowerCase().includes(needle) ?? false));
      }
      const total = runs.length;
      const items = runs.slice(offset, offset + limit);
      sendJson(res, 200, { total, offset, limit, items }, headOnly);
      return;
    }

    // 6. Single run detail
    if (pathname.startsWith('/api/runs/')) {
      const id = pathname.slice('/api/runs/'.length);
      if (!isValidRunId(id)) {
        sendJson(res, 400, { error: 'Invalid run identifier' }, headOnly);
        return;
      }
      const nights = reader.listNights();
      const activePipeline = nights.find(n => n.state === 'RUNNING')?.currentPipeline ?? null;
      const detail = reader.readRunDetail(id, activePipeline);
      if (!detail) {
        sendJson(res, 404, { error: 'Run not found' }, headOnly);
        return;
      }
      sendJson(res, 200, detail, headOnly);
      return;
    }

    // 7. Nights list, single night, or morning report
    if (pathname === '/api/nights') {
      sendJson(res, 200, { items: reader.listNights() }, headOnly);
      return;
    }

    if (pathname.startsWith('/api/nights/')) {
      const rest = pathname.slice('/api/nights/'.length);
      const parts = rest.split('/');
      const id = parts[0];
      if (!isValidNightId(id)) {
        sendJson(res, 400, { error: 'Invalid schedule identifier' }, headOnly);
        return;
      }
      if (parts.length === 1) {
        const night = reader.readNight(id);
        if (!night) {
          sendJson(res, 404, { error: 'Schedule not found' }, headOnly);
          return;
        }
        sendJson(res, 200, night, headOnly);
        return;
      }
      if (parts.length === 2 && parts[1] === 'report') {
        const format = url.searchParams.get('format') ?? 'json';
        if (format !== 'json' && format !== 'md') {
          sendJson(res, 400, { error: 'Unsupported report format' }, headOnly);
          return;
        }
        const report = reader.readMorningReport(id);
        if (!report.available) {
          sendJson(res, 404, { error: report.error ?? 'Report not found' }, headOnly);
          return;
        }
        const download = url.searchParams.get('download') === '1';
        if (download) {
          const filename = `${id}-morning-report.${format}`;
          const content = format === 'md'
            ? (report.markdownText ?? '')
            : JSON.stringify(report.jsonReport, null, 2);
          const mime = format === 'md' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8';
          sendText(res, 200, mime, content, {
            'Content-Disposition': `attachment; filename="${filename}"`,
          }, headOnly);
          return;
        }
        sendJson(res, 200, report, headOnly);
        return;
      }
    }

    // 8. Anything else rejected cleanly
    const ext = extname(pathname);
    if (ext && ext !== '.json') {
      sendJson(res, 404, { error: 'Not found' }, headOnly);
      return;
    }
    sendJson(res, 404, { error: 'Route not found' }, headOnly);
  });

  const start = () => new Promise<{ host: string; port: number; url: string }>((resolveStart, rejectStart) => {
    const onError = (err: Error) => rejectStart(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolveStart({ host, port: actualPort, url: `http://${host}:${actualPort}` });
    });
  });

  const stop = () => new Promise<void>(resolveStop => {
    snapshotService.stopTimer();
    server.close(() => resolveStop());
  });

  return { server, reader, snapshotService, start, stop };
}

function parseCliArgs(argv: string[]) {
  let root: string | undefined;
  let port: number = dashboardDefaults.port;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      root = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
    }
  }
  return { root, port };
}

if (import.meta.main) {
  const { root, port } = parseCliArgs(process.argv.slice(2));
  const envPort = process.env.CHAOSLAB_DASHBOARD_PORT ? Number(process.env.CHAOSLAB_DASHBOARD_PORT) : port;
  const app = createDashboardServer({ root, port: Number.isInteger(envPort) && envPort > 0 ? envPort : port });
  const info = await app.start();
  console.log(`ChaosLab AI DOT MATRIX dashboard listening at ${info.url} (read-only, root: ${app.reader.getRootLabel()})`);
  const shutdown = async () => {
    await app.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}
