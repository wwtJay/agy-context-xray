/**
 * Context X-Ray sidecar server for Antigravity Desktop App.
 *
 * - Runs natively via Antigravity's `SidecarApp` SDK (`AUX_PANE` at `/` and `SIDEBAR` at `/full`).
 * - Supports `--standalone [--port 4319]` fallback mode for local preview & automated tests.
 * - Strictly read-only, zero LLM calls, zero prompt injection, ETag-cached polling.
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ID_RE,
  analyzeConversation,
  listRecentConversations,
  resolveConversationAppData,
} from './lib/analyzer.mjs';
import { collectCrossSessionInsights, collectRecentSessionsList } from './lib/insights.mjs';
import { readBridgeStatus, startComposerBridge } from './lib/host-bridge.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, 'web');
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const NO_STORE = { 'Cache-Control': 'no-store' };

const STATIC_ASSETS = {
  '/styles.css': { file: join(WEB_DIR, 'styles.css'), contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: join(WEB_DIR, 'app.js'), contentType: 'application/javascript; charset=utf-8' },
  '/assets/logo.svg': { file: join(PLUGIN_ROOT, 'assets', 'logo.svg'), contentType: 'image/svg+xml; charset=utf-8' },
};

function renderPageHtml(viewMode) {
  const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf-8');
  return html.replace('__XRAY_VIEW_MODE__', viewMode === 'full' ? 'full' : 'aux');
}

export function parseWorkspaceUris(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && u) : [];
    } catch {
      return [];
    }
  }
  return trimmed
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseThresholds(data = {}) {
  const out = {};
  for (const k of ['warnPct', 'critPct', 'lowCachePct', 'heavyToolTokens', 'heavyRulesTokens', 'largeMcpSchemaTokens']) {
    if (data[k] !== undefined && data[k] !== '') {
      const n = Number(data[k]);
      if (Number.isFinite(n)) out[k] = n;
    }
  }
  return out;
}

export async function handleContextRequest(data = {}, { hostConversationId = '', explicitAppData = '' } = {}) {
  const requestedConv = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
  const conv =
    requestedConv ||
    hostConversationId ||
    listRecentConversations(1, explicitAppData)[0]?.id ||
    '';

  const workspaceUris = parseWorkspaceUris(data.workspaces);
  const thresholds = parseThresholds(data);

  if (!conv || !ID_RE.test(conv)) {
    return { conversationId: conv || null, found: false };
  }

  const appData = resolveConversationAppData(conv, explicitAppData);
  if (!appData) {
    return { conversationId: conv, found: false };
  }

  const snap = await analyzeConversation(appData, conv, {
    workspaceUris,
    thresholds,
    skipLs: Boolean(explicitAppData),
  });
  if (!snap.found) {
    return { conversationId: conv, found: false };
  }

  const subSig = snap.details.spawnedSubagents
    .map((s) => `${s.conversationId || ''}:${s.stats?.steps || 0}`)
    .join(',');
  const thSig = `${snap.diagnostics.thresholds.warnPct}:${snap.diagnostics.thresholds.critPct}:${snap.diagnostics.thresholds.lowCachePct}:${snap.diagnostics.thresholds.heavyToolTokens}`;
  const etag = [
    conv,
    snap.contextLimit,
    snap.model?.id || '',
    snap.dataSource?.breakdown || '',
    workspaceUris.join(','),
    snap.transcriptStats.mtime,
    snap.transcriptStats.size,
    snap.stepCount,
    snap.compaction.count,
    snap.usedTokens,
    snap.categories.mcpDeferred,
    snap.categories.skillsDeferred,
    snap.details.artifacts.length,
    subSig,
    thSig,
  ].join('|');

  if (data.etag && data.etag === etag) {
    return { conversationId: conv, found: true, unchanged: true, etag };
  }

  return { ...snap, etag };
}

export function handleSessionsRequest(data = {}, { explicitAppData = '' } = {}) {
  const limit = Math.max(1, Math.min(100, Number(data.limit) || 40));
  return {
    sessions: collectRecentSessionsList(limit, explicitAppData),
  };
}

export function handleInsightsRequest(data = {}, { explicitAppData = '' } = {}) {
  const force = data.force === '1' || data.force === 'true' || data.force === true;
  const maxSessions = Math.max(10, Math.min(300, Number(data.maxSessions) || 160));
  const range = typeof data.range === 'string' && data.range ? data.range : '30d';
  const from = typeof data.from === 'string' ? data.from : '';
  const to = typeof data.to === 'string' ? data.to : '';
  const date = typeof data.date === 'string' ? data.date : '';
  return collectCrossSessionInsights({ explicitAppData, maxSessions, force, range, from, to, date });
}

/**
 * Create a standalone HTTP server (used for `--standalone` local preview and automated tests).
 */
export function createStandaloneServer({ explicitAppData = '' } = {}) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const params = Object.fromEntries(url.searchParams.entries());

      if (pathname === '/' || pathname === '/full') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
        res.end(renderPageHtml(pathname === '/full' ? 'full' : 'aux'));
        return;
      }

      if (pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE });
        res.end('window.sidecar = window.sidecar || { standalone: true };');
        return;
      }

      const asset = STATIC_ASSETS[pathname];
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset.contentType, ...NO_STORE });
        res.end(readFileSync(asset.file));
        return;
      }

      if (pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify({ ok: true, mode: 'standalone', readOnly: true, zeroQuota: true }));
        return;
      }

      if (pathname === '/api/context') {
        const payload = await handleContextRequest(params, { explicitAppData });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify(payload));
        return;
      }

      if (pathname === '/api/sessions') {
        const payload = handleSessionsRequest(params, { explicitAppData });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify(payload));
        return;
      }

      if (pathname === '/api/insights') {
        const payload = handleInsightsRequest(params, { explicitAppData });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify(payload));
        return;
      }

      if (pathname === '/api/bridge-status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify(readBridgeStatus()));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  });
}

async function boot() {
  const args = process.argv.slice(2);
  const standaloneFlag = args.includes('--standalone');

  if (!standaloneFlag) {
    let sdk = null;
    try {
      sdk = await import('sidecar_sdk');
    } catch {
      try {
        const sdkPath = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
        sdk = await import(pathToFileURL(sdkPath).href);
      } catch {
        sdk = null;
      }
    }

    if (sdk?.SidecarApp && sdk?.Response) {
      const { SidecarApp, Response } = sdk;
      const app = new SidecarApp();
      let composerBridge = null;

      app.page('/', () => new Response(renderPageHtml('aux'), {
        contentType: 'text/html; charset=utf-8',
        headers: NO_STORE,
      }));

      app.page('/full', () => new Response(renderPageHtml('full'), {
        contentType: 'text/html; charset=utf-8',
        headers: NO_STORE,
      }));

      for (const [route, info] of Object.entries(STATIC_ASSETS)) {
        app.api(
          route,
          () => new Response(readFileSync(info.file), { contentType: info.contentType, headers: NO_STORE }),
          'GET'
        );
      }

      app.api('/api/health', () => ({ ok: true, mode: 'sidecar', readOnly: true, zeroQuota: true }), 'GET');

      app.api(
        '/api/context',
        async (data) => handleContextRequest(data, { hostConversationId: app.config?.conversationId || '' }),
        'GET'
      );

      app.api('/api/sessions', (data) => handleSessionsRequest(data), 'GET');

      app.api('/api/insights', (data) => handleInsightsRequest(data), 'GET');

      app.api('/api/bridge-status', () => {
        const disk = readBridgeStatus();
        const own = composerBridge?.status() || null;
        if (own?.active) {
          return { ...disk, running: true, disabled: false, status: own, owner: { pid: process.pid, kind: own.kind } };
        }
        return { ...disk, controller: own };
      }, 'GET');

      await app.run();
      if (process.env.XRAY_COMPOSER_BAR !== '0' && process.env.XRAY_COMPOSER_BAR_AUTO !== '0') {
        composerBridge = startComposerBridge({
          kind: 'sidecar',
          hostConversationId: app.config?.conversationId || '',
          log: process.env.XRAY_BRIDGE_DEBUG === '1'
            ? (msg) => console.error(`[Context X-Ray][composer-bar] ${msg}`)
            : null,
        });
      }
      return;
    }
  }

  // Standalone HTTP preview mode
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) || 4319 : 4319;
  const appDataIdx = args.indexOf('--appdata');
  const explicitAppData = appDataIdx >= 0 ? args[appDataIdx + 1] || '' : '';
  const server = createStandaloneServer({ explicitAppData });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[Context X-Ray] Standalone preview running at http://127.0.0.1:${port}/full`);
  });
}

const isDirectEntry =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isDirectEntry) {
  boot();
}
