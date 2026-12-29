/**
 * Runtime host bridge for Context X-Ray's native composer status bar.
 *
 * - Discovers the running Antigravity renderer through the local
 *   `DevToolsActivePort` file (no app.asar modification).
 * - Injects `host/composer-bar.js` into the Antigravity main window through
 *   that window's own loopback CDP DebuggerSocket and pushes small, read-only
 *   telemetry snapshots into it.
 * - Reconnects after page reloads / host restarts and self-heals when React
 *   replaces the composer DOM.
 * - Runs either inside the Context X-Ray sidecar process (automatic) or as a
 *   detached helper process through `composer-bridge-cli.mjs`.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import {
  LiveTelemetryClient,
  isValidConversationId,
} from './live-telemetry.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = join(__dirname, '..', 'host', 'composer-bar.js');
const BAR_SCRIPT = readFileSync(SCRIPT_PATH, 'utf8');

export const BRIDGE_VERSION = '1.0.0';
const GLOBAL_KEY = '__XRAY_COMPOSER_BAR__';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const DESTROY_EXPRESSION = `(function(){try{var g=window[${JSON.stringify(GLOBAL_KEY)}];if(g&&typeof g.destroy==='function'){g.destroy();return true;}}catch(e){}try{var n=document.querySelectorAll('.xray-composer-bar,#xray-composer-bar,[data-xray-composer-bar]');for(var i=0;i<n.length;i++)n[i].remove();var s=document.getElementById('xray-composer-bar-style');if(s)s.remove();}catch(e){}return true;})()`;

export function resolveStateDir(stateDir = '') {
  if (stateDir) return resolve(stateDir);
  if (process.env.XRAY_BRIDGE_STATE_DIR) return resolve(process.env.XRAY_BRIDGE_STATE_DIR);
  return join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-context-xray', 'xray');
}

export function bridgePaths(stateDir = '') {
  const dir = resolveStateDir(stateDir);
  return {
    dir,
    lock: join(dir, 'composer-bridge.lock.json'),
    status: join(dir, 'composer-bridge.status.json'),
    disabled: join(dir, 'composer-bridge.disabled'),
  };
}

export function resolveAntigravityAppDataDir(explicitDir = '') {
  if (explicitDir) return explicitDir;
  if (process.env.ANTIGRAVITY_USER_DATA_DIR) return process.env.ANTIGRAVITY_USER_DATA_DIR;
  const home = homedir();
  const candidates = [];
  if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'Antigravity'));
  if (process.platform === 'darwin') candidates.push(join(home, 'Library', 'Application Support', 'Antigravity'));
  if (process.platform === 'linux') {
    candidates.push(join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity'));
  }
  candidates.push(join(home, 'AppData', 'Roaming', 'Antigravity'));
  candidates.push(join(home, '.config', 'Antigravity'));
  for (const dir of candidates) {
    if (existsSync(join(dir, 'DevToolsActivePort'))) return dir;
  }
  return candidates[0] || join(home, '.config', 'Antigravity');
}

export function readDevToolsActivePort(appDataDir = resolveAntigravityAppDataDir()) {
  try {
    const file = join(appDataDir, 'DevToolsActivePort');
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    const port = Number(String(lines[0] || '').trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, browserPath: String(lines[1] || '').trim(), file };
  } catch {
    return null;
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch {}
}

function removeFile(file) {
  try { rmSync(file, { force: true }); } catch {}
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function iso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

export function readBridgeStatus({ stateDir = '' } = {}) {
  const paths = bridgePaths(stateDir);
  const lock = readJsonFile(paths.lock);
  const status = readJsonFile(paths.status);
  const ownerAlive = Boolean(lock && pidAlive(lock.pid));
  const disabled = existsSync(paths.disabled);
  return {
    ok: true,
    version: BRIDGE_VERSION,
    disabled,
    running: Boolean(ownerAlive && !disabled),
    lock: lock || null,
    status: status && lock && Number(status.pid) === Number(lock.pid) ? status : null,
    updatedAt: iso(),
  };
}

export function writeBridgeDisabledFlag({ stateDir = '' } = {}) {
  const paths = bridgePaths(stateDir);
  try { mkdirSync(paths.dir, { recursive: true }); writeFileSync(paths.disabled, `disabled ${iso()}\n`, 'utf8'); } catch {}
}

export function clearBridgeDisabledFlag({ stateDir = '' } = {}) {
  removeFile(bridgePaths(stateDir).disabled);
}

function validateCdpWsUrl(rawUrl, expectedPort) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch { return null; }
  if (url.protocol !== 'ws:') return null;
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (expectedPort && Number(url.port) !== Number(expectedPort)) return null;
  if (!/^\/devtools\/page\/[A-Za-z0-9_-]+$/.test(url.pathname)) return null;
  return url.href;
}

export function fetchJsonList(port, timeoutMs = 1400) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    try {
      const req = http.get({
        host: '127.0.0.1',
        port: Number(port),
        path: '/json/list',
        agent: false,
        timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            req.destroy();
            done(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) { done(null); return; }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            done(Array.isArray(parsed) ? parsed : null);
          } catch {
            done(null);
          }
        });
      });
      req.on('timeout', () => { req.destroy(); done(null); });
      req.on('error', () => done(null));
    } catch {
      done(null);
    }
  });
}

export function extractConversationIdFromUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''));
    const match = url.pathname.match(/\/c\/([0-9a-f][0-9a-f-]{7,63})(?:\/|$)/i);
    return match && isValidConversationId(match[1]) ? match[1] : null;
  } catch {
    return null;
  }
}

export function pickMainPageTargets(targets) {
  if (!Array.isArray(targets)) return [];
  const out = [];
  for (const target of targets) {
    if (!target || target.type !== 'page') continue;
    if (typeof target.webSocketDebuggerUrl !== 'string') continue;
    let url;
    try { url = new URL(String(target.url || '')); } catch { continue; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) continue;
    const title = String(target.title || '');
    const isConversation = /^\/c\/[0-9a-f][0-9a-f-]{7,63}(?:\/|$)/i.test(url.pathname);
    const looksLikeMain = /antigravity/i.test(title);
    if (!isConversation && !looksLikeMain) continue;
    out.push(target);
  }
  return out;
}

class CdpSession {
  constructor(target, { expectedPort } = {}) {
    this.target = target;
    this.expectedPort = expectedPort || null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = true;
  }

  get isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1 && !this.closed);
  }

  _rejectPending(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      try { entry.reject(error); } catch {}
    }
    this.pending.clear();
  }

  async connect(timeoutMs = 3000) {
    const wsUrl = validateCdpWsUrl(this.target.webSocketDebuggerUrl, this.expectedPort);
    if (!wsUrl) throw new Error('Refusing a non-loopback or malformed CDP target');
    const WebSocketImpl = globalThis.WebSocket;
    if (typeof WebSocketImpl !== 'function') throw new Error('WebSocket is unavailable in this Node runtime');
    const ws = new WebSocketImpl(wsUrl);
    this.ws = ws;
    await new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        rejectOpen(new Error('CDP connection timed out'));
      }, timeoutMs);
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveOpen();
      };
      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectOpen(new Error('CDP socket failed to connect'));
      };
    });
    this.closed = false;
    ws.onmessage = (event) => {
      let msg;
      try {
        const data = event?.data;
        msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`CDP error: ${msg.error.message || 'unknown'}`));
      else entry.resolve(msg.result || {});
    };
    ws.onclose = () => {
      this.closed = true;
      this._rejectPending(new Error('CDP socket closed'));
    };
    ws.onerror = () => {};
  }

  call(method, params = {}, timeoutMs = 5000) {
    return new Promise((resolveCall, rejectCall) => {
      if (!this.isOpen) {
        rejectCall(new Error('CDP socket is not open'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectCall(err);
      }
    });
  }

  close() {
    if (this.closed && !this.ws) return;
    this.closed = true;
    this._rejectPending(new Error('CDP session closed'));
    try {
      if (this.ws) {
        this.ws.onclose = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.close();
      }
    } catch {}
    this.ws = null;
  }
}

async function evaluateOn(session, expression, timeoutMs = 4500) {
  const response = await session.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false,
    userGesture: false,
  }, timeoutMs);
  if (response?.exceptionDetails) {
    const detail = response.exceptionDetails;
    const message = detail?.exception?.description || detail?.text || 'Runtime.evaluate failed';
    throw new Error(String(message).split('\n')[0]);
  }
  return response?.result?.value;
}

export function buildUpdateExpression(payload) {
  const literal = JSON.stringify(payload ?? null)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `(function(){try{var a=window[${JSON.stringify(GLOBAL_KEY)}];if(!a||typeof a.update!=='function'||a.version!==${JSON.stringify(BRIDGE_VERSION)})return {missing:true};var cid=a.update(${literal});return {missing:false,cid:(typeof cid==='string'?cid:null)};}catch(e){return {missing:false,error:String(e&&e.stack||e)};}})()`;
}

async function pushSnapshot(session, payload) {
  let result = await evaluateOn(session, buildUpdateExpression(payload), 4500);
  if (!result || result.missing) {
    await evaluateOn(session, `${BAR_SCRIPT}\n//# sourceURL=context-xray-composer-bar.js`, 6500);
    result = await evaluateOn(session, buildUpdateExpression(payload), 4500);
    if (!result || result.missing) throw new Error('Composer bar script did not initialise');
  }
  if (result.error) throw new Error(`Composer bar runtime error: ${String(result.error).split('\n')[0]}`);
  return isValidConversationId(result.cid) ? result.cid : null;
}

function publicMetrics(metrics) {
  if (!metrics) return null;
  return {
    conversationId: metrics.conversationId,
    updatedAt: metrics.updatedAt || null,
    speed: metrics.speed ? { ...metrics.speed } : null,
    cache: metrics.cache ? { ...metrics.cache } : null,
    latest: metrics.latest ? { ...metrics.latest } : null,
  };
}

function tryAcquireBridgeLock(opts, paths, nowMs) {
  try {
    mkdirSync(paths.dir, { recursive: true });
    if (!opts.ignoreDisabled && existsSync(paths.disabled)) return { acquired: false, reason: 'disabled' };
    const existing = readJsonFile(paths.lock);
    if (existing && Number(existing.pid) !== process.pid && pidAlive(existing.pid)) {
      return { acquired: false, reason: 'already-running', owner: existing };
    }
    const lock = {
      version: BRIDGE_VERSION,
      pid: process.pid,
      kind: opts.kind || 'sidecar',
      startedAt: iso(nowMs),
    };
    writeJsonAtomic(paths.lock, lock);
    return { acquired: true, lock };
  } catch (err) {
    return { acquired: false, reason: 'state-dir-unavailable', error: err?.message || String(err) };
  }
}

function releaseBridgeLock(paths) {
  try {
    const existing = readJsonFile(paths.lock);
    if (existing && Number(existing.pid) === process.pid) removeFile(paths.lock);
  } catch {}
}

/**
 * Start the composer status-bar bridge.
 *
 * The returned controller is synchronous; `.ready` resolves after the first
 * polling pass. If another bridge owns the lock (or the feature is disabled)
 * the controller is inactive and `.ready` resolves to false.
 */
export function startComposerBridge(options = {}) {
  const opts = {
    pollMs: 650,
    kind: 'sidecar',
    stateDir: '',
    appDataDir: '',
    hostConversationId: '',
    hostGoneMs: 0,
    persistStatus: true,
    removeBarsOnStop: true,
    ignoreDisabled: false,
    env: process.env,
    homeDir: homedir(),
    log: null,
    ...options,
  };
  const paths = bridgePaths(opts.stateDir);
  const startedAtMs = Date.now();
  const lockResult = tryAcquireBridgeLock(
    { ...opts, kind: opts.kind, ignoreDisabled: opts.ignoreDisabled },
    paths,
    startedAtMs
  );
  if (!lockResult.acquired) {
    const inactive = {
      active: false,
      reason: lockResult.reason,
      owner: lockResult.owner || null,
      version: BRIDGE_VERSION,
      ready: Promise.resolve(false),
      status() {
        return {
          active: false,
          running: false,
          phase: 'inactive',
          reason: lockResult.reason,
          owner: lockResult.owner || null,
          version: BRIDGE_VERSION,
          updatedAt: iso(),
        };
      },
      async stop() {},
    };
    return inactive;
  }

  const telemetry = opts.telemetry || new LiveTelemetryClient({
    env: opts.env,
    homeDir: opts.homeDir,
    rpc: opts.rpcImpl || undefined,
    providerCandidates: opts.providerCandidates || null,
  });
  const appDataDir = resolveAntigravityAppDataDir(opts.appDataDir);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const sessions = new Map();
  let stopped = false;
  let stopReason = null;
  let loopPromise = null;
  let timer = null;
  let wake = null;
  let noHostSince = null;
  let resolveReady;
  let readyResolved = false;
  const ready = new Promise((res) => { resolveReady = res; });
  const status = {
    active: true,
    running: true,
    version: BRIDGE_VERSION,
    pid: process.pid,
    kind: opts.kind,
    phase: 'starting',
    attached: 0,
    hostPort: null,
    targets: [],
    conversationId: null,
    metrics: null,
    telemetryError: null,
    lastError: null,
    startedAt: iso(startedAtMs),
    updatedAt: iso(startedAtMs),
  };
  let lastPersistedAt = 0;
  let lastPersistedSig = '';

  function finishReady(value = true) {
    if (readyResolved) return;
    readyResolved = true;
    resolveReady(value);
  }

  function persistStatus(force = false) {
    status.updatedAt = iso();
    if (!opts.persistStatus) return;
    const sig = JSON.stringify({
      ...status,
      updatedAt: '',
    });
    const now = Date.now();
    if (!force && sig === lastPersistedSig && now - lastPersistedAt < 1500) return;
    lastPersistedSig = sig;
    lastPersistedAt = now;
    writeJsonAtomic(paths.status, { ...status, pid: process.pid, version: BRIDGE_VERSION });
  }

  function closeSession(id) {
    const sess = sessions.get(id);
    if (!sess) return;
    try { sess.cdp.close(); } catch {}
    sessions.delete(id);
  }

  function closeAllSessions() {
    for (const id of Array.from(sessions.keys())) closeSession(id);
  }

  async function finalize() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    for (const sess of sessions.values()) {
      if (opts.removeBarsOnStop) {
        try { await evaluateOn(sess.cdp, DESTROY_EXPRESSION, 1200); } catch {}
      }
      try { sess.cdp.close(); } catch {}
    }
    sessions.clear();
    releaseBridgeLock(paths);
    status.active = false;
    status.running = false;
    status.phase = 'stopped';
    status.stopReason = stopReason || 'stopped';
    status.attached = 0;
    status.targets = [];
    status.lastError = null;
    persistStatus(true);
    finishReady(false);
  }

  async function pushOrInject(sess, payload) {
    return await pushSnapshot(sess.cdp, payload);
  }

  async function tickOnce() {
    if (stopped) return;
    if (existsSync(paths.disabled)) {
      stopReason = 'disabled';
      stopped = true;
      return;
    }
    const tickAt = Date.now();
    const portInfo = readDevToolsActivePort(appDataDir);
    let targets = [];
    if (portInfo) {
      const list = await fetchJsonList(portInfo.port, 1100);
      targets = pickMainPageTargets(list);
    }
    if (!targets.length) {
      closeAllSessions();
      if (noHostSince === null) noHostSince = tickAt;
      status.phase = 'waiting-host';
      status.attached = 0;
      status.hostPort = portInfo?.port || null;
      status.targets = [];
      status.conversationId = null;
      status.metrics = null;
      status.telemetryError = null;
      status.lastError = portInfo
        ? 'Antigravity main window is not ready yet'
        : 'DevToolsActivePort not found — host CDP is disabled. Run "node tools/enable-host-cdp.mjs", then fully restart Antigravity.';
      persistStatus();
      if (opts.hostGoneMs > 0 && tickAt - noHostSince >= opts.hostGoneMs) {
        stopReason = 'host-gone';
        stopped = true;
      }
      return;
    }
    noHostSince = null;
    status.hostPort = portInfo.port;

    const wantedIds = new Set(targets.map((t) => t.id));
    for (const id of Array.from(sessions.keys())) {
      if (!wantedIds.has(id)) closeSession(id);
    }

    const telemetryErrors = [];
    const targetStatuses = [];
    let attached = 0;
    let primaryMetrics = null;

    for (const target of targets) {
      let sess = sessions.get(target.id);
      try {
        if (!sess) {
          const cdp = new CdpSession(target, { expectedPort: portInfo.port });
          await cdp.connect(2800);
          sess = { cdp, cid: null, error: null };
          sessions.set(target.id, sess);
        }
        sess.target = target;

        const urlCid = extractConversationIdFromUrl(target.url);
        const envCid = isValidConversationId(opts.hostConversationId) ? opts.hostConversationId : null;
        let cid = sess.cid || urlCid || envCid || null;
        if (!isValidConversationId(cid)) cid = null;

        if (cid) {
          try { await telemetry.refresh(cid); } catch (err) { telemetryErrors.push(err?.message || String(err)); }
        }
        let payload = cid ? telemetry.peek(cid) : null;
        let observed = await pushOrInject(sess, payload);

        if (observed !== cid) {
          sess.cid = observed;
          cid = observed;
          if (cid) {
            try { await telemetry.refresh(cid); } catch (err) { telemetryErrors.push(err?.message || String(err)); }
            payload = telemetry.peek(cid);
            const again = await pushOrInject(sess, payload);
            if (again !== cid) sess.cid = again;
          } else {
            await pushOrInject(sess, null);
          }
        } else {
          sess.cid = cid;
        }

        sess.error = null;
        attached += 1;
        const finalMetrics = sess.cid ? telemetry.peek(sess.cid) : null;
        if (!primaryMetrics && finalMetrics) primaryMetrics = finalMetrics;
        targetStatuses.push({
          id: target.id,
          title: String(target.title || ''),
          url: String(target.url || ''),
          conversationId: sess.cid || null,
          injected: true,
          error: null,
        });
      } catch (err) {
        const message = err?.message || String(err);
        if (sess) sess.error = message;
        targetStatuses.push({
          id: target.id,
          title: String(target.title || ''),
          url: String(target.url || ''),
          conversationId: sess?.cid || null,
          injected: false,
          error: message,
        });
        if (!sess || !sess.cdp.isOpen) closeSession(target.id);
      }
    }

    status.phase = attached > 0 ? 'injected' : 'waiting-host';
    status.attached = attached;
    status.targets = targetStatuses;
    status.telemetryError = telemetryErrors.length ? Array.from(new Set(telemetryErrors)).join(' | ') : null;
    const firstOk = targetStatuses.find((t) => t.injected) || null;
    status.conversationId = firstOk?.conversationId || null;
    status.metrics = publicMetrics(primaryMetrics);
    const firstErr = targetStatuses.find((t) => t.error)?.error || null;
    status.lastError = attached > 0 ? null : (firstErr || status.lastError);
    persistStatus();
    finishReady(true);
  }

  async function runLoop() {
    try {
      while (!stopped) {
        const started = Date.now();
        try {
          await tickOnce();
        } catch (err) {
          status.lastError = err?.message || String(err);
          persistStatus();
        }
        if (!readyResolved) finishReady(true);
        if (stopped) break;
        const waitMs = Math.max(120, opts.pollMs - (Date.now() - started));
        await new Promise((res) => {
          wake = res;
          timer = setTimeout(() => {
            timer = null;
            wake = null;
            res();
          }, waitMs);
        });
        wake = null;
      }
    } finally {
      await finalize();
    }
  }

  const controller = {
    active: true,
    version: BRIDGE_VERSION,
    ready,
    get pid() { return process.pid; },
    get phase() { return status.phase; },
    status() {
      return JSON.parse(JSON.stringify(status));
    },
    async stop(reason = 'manual') {
      if (!stopReason) stopReason = reason;
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (wake) {
        const fn = wake;
        wake = null;
        try { fn(); } catch {}
      }
      if (loopPromise) await loopPromise;
      finishReady(false);
    },
  };
  loopPromise = runLoop();
  return controller;
}

/**
 * Force-remove any injected status bars from current Antigravity main windows.
 * Used by the CLI detach command. Safe to call when Antigravity is not running.
 */
export async function removeInjectedBars({ appDataDir = '', stateDir = '' } = {}) {
  const dir = resolveAntigravityAppDataDir(appDataDir);
  const portInfo = readDevToolsActivePort(dir);
  if (!portInfo) return { ok: true, removedTargets: 0, reason: 'host-not-running' };
  const targets = pickMainPageTargets(await fetchJsonList(portInfo.port));
  let removedTargets = 0;
  for (const target of targets) {
    const cdp = new CdpSession(target, { expectedPort: portInfo.port });
    try {
      await cdp.connect(1600);
      await evaluateOn(cdp, DESTROY_EXPRESSION, 1800);
      removedTargets += 1;
    } catch {
    } finally {
      cdp.close();
    }
  }
  return { ok: true, removedTargets, reason: removedTargets ? 'removed' : 'no-target' };
}

export async function probeComposerBars({ appDataDir = '' } = {}) {
  const dir = resolveAntigravityAppDataDir(appDataDir);
  const portInfo = readDevToolsActivePort(dir);
  if (!portInfo) return { ok: false, reason: 'host-not-running', targets: [] };
  const targets = pickMainPageTargets(await fetchJsonList(portInfo.port));
  const out = [];
  const expression = `(() => {
    const bars = Array.from(document.querySelectorAll('.xray-composer-bar'));
    const rectOf = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100, width: Math.round(r.width * 100) / 100, height: Math.round(r.height * 100) / 100, bottom: Math.round(r.bottom * 100) / 100 }; };
    return {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight },
      lang: document.documentElement.lang,
      apiVersion: window[${JSON.stringify(GLOBAL_KEY)}]?.version || null,
      bars: bars.map((bar) => {
        const surface = bar.previousElementSibling;
        const speedNode = bar.querySelector('[data-xray-cb="speed"]');
        const cacheNode = bar.querySelector('[data-xray-cb="cache"]');
        const labelNode = bar.querySelector('[data-xray-cb="cache-label"]');
        const speedGroup = bar.querySelector('[data-xray-cb-group="speed"]');
        const cacheGroup = bar.querySelector('[data-xray-cb-group="cache"]');
        const cs = getComputedStyle(bar);
        return {
          id: bar.id,
          className: bar.className,
          speed: speedNode ? speedNode.textContent : null,
          cache: cacheNode ? cacheNode.textContent : null,
          cacheLabel: labelNode ? labelNode.textContent : null,
          state: bar.getAttribute('data-xray-cb-state'),
          ready: bar.getAttribute('data-xray-cb-ready'),
          ariaLabel: bar.getAttribute('aria-label'),
          speedTitle: speedGroup ? speedGroup.getAttribute('title') : null,
          cacheTitle: cacheGroup ? cacheGroup.getAttribute('title') : null,
          barRect: rectOf(bar),
          surfaceRect: rectOf(surface),
          surfaceClass: surface ? String(surface.className || '') : '',
          parentTestId: bar.parentElement ? bar.parentElement.getAttribute('data-testid') : null,
          directlyAfterSurface: Boolean(surface && surface.nextElementSibling === bar),
          display: cs.display,
          fontSize: cs.fontSize,
          color: cs.color,
          visibility: cs.visibility,
          opacity: cs.opacity,
        };
      }),
    };
  })()`;
  for (const target of targets) {
    const cdp = new CdpSession(target, { expectedPort: portInfo.port });
    try {
      await cdp.connect(1800);
      const value = await evaluateOn(cdp, expression, 2200);
      out.push({ id: target.id, ...value });
    } catch (err) {
      out.push({ id: target.id, error: err?.message || String(err) });
    } finally {
      cdp.close();
    }
  }
  return { ok: true, hostPort: portInfo.port, targets: out };
}

export const __bridgeTestables = {
  validateCdpWsUrl,
  pidAlive,
  tryAcquireBridgeLock,
  releaseBridgeLock,
  readJsonFile,
  writeJsonAtomic,
};
