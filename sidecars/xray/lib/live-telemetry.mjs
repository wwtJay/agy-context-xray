/**
 * Read-only live telemetry for the native composer status bar.
 *
 * Antigravity keeps per-generation usage and timing in the language server's
 * `GeneratorMetadata`. We only call two read-only Connect RPC methods:
 *   - GetCascadeTrajectoryGeneratorMetadata
 *
 * The RPC payload is incremental: after the first full snapshot only the last
 * entry (which may still be mutating while streaming) and newly appended
 * entries are fetched. No model requests are made, no quota is consumed, and
 * the CSRF token never leaves this process.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';

export const CONVERSATION_ID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/i;
const SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/';
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_REASONABLE_TPS = 5000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isValidConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

export function normalizeLoopbackOrigin(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  try {
    const url = new URL(text);
    const protocol = url.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) return null;
    const port = url.port ? `:${url.port}` : '';
    return `${protocol}//${host}${port}`;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(raw) {
  return Boolean(normalizeLoopbackOrigin(raw));
}

export function parseFiniteNonNeg(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/** Parse protobuf JSON durations such as "2.980313600s" and plain seconds. */
export function parseDurationSec(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const sec = parseFiniteNonNeg(value.seconds ?? value.sec ?? value.secondsValue);
    const nanos = parseFiniteNonNeg(value.nanos ?? value.nanoseconds);
    if (sec !== null || nanos !== null) return Number(((sec || 0) + (nanos || 0) / 1e9).toFixed(9));
    return null;
  }
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  let match = text.match(/^(\d+(?:\.\d+)?)s$/i);
  if (match) return Number(match[1]);
  match = text.match(/^(\d+(?:\.\d+)?)ms$/i);
  if (match) return Number(match[1]) / 1000;
  match = text.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
  if (match && (match[1] || match[2] || match[3])) {
    return (Number(match[1] || 0) * 3600) + (Number(match[2] || 0) * 60) + Number(match[3] || 0);
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function tokenCount(value) {
  const n = parseFiniteNonNeg(value);
  return n === null ? 0 : Math.max(0, Math.round(n));
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function emptyTotals() {
  return { uncachedInput: 0, cacheRead: 0, output: 0, calls: 0 };
}

/**
 * Normalize one raw generatorMetadata row. Missing usage stays zero; number
 * fields may be strings because Connect JSON encodes int64 as string.
 */
export function normalizeGeneratorEntry(raw) {
  const cm = raw && typeof raw === 'object' && raw.chatModel && typeof raw.chatModel === 'object'
    ? raw.chatModel
    : {};
  const retries = Array.isArray(cm.retryInfos) ? cm.retryInfos : [];
  const lastRetry = retries.length ? retries[retries.length - 1] : null;
  const usage = (lastRetry && lastRetry.usage && typeof lastRetry.usage === 'object')
    ? lastRetry.usage
    : ((cm.usage && typeof cm.usage === 'object') ? cm.usage : {});

  const inputTokens = tokenCount(firstDefined(usage.inputTokens, usage.input_tokens));
  const cacheWriteTokens = tokenCount(firstDefined(
    usage.cacheCreationInputTokens,
    usage.cacheCreationTokens,
    usage.cacheWriteTokens,
    usage.cache_write_tokens,
    usage.cache_creation_input_tokens
  ));
  const cacheReadTokens = tokenCount(firstDefined(
    usage.cacheReadTokens,
    usage.cacheTokens,
    usage.cache_read_tokens
  ));
  const outputTokens = tokenCount(firstDefined(usage.outputTokens, usage.output_tokens));
  const thinkingTokens = tokenCount(firstDefined(usage.thinkingOutputTokens, usage.thinkingTokens, usage.thinking_tokens));
  const responseTokensRaw = parseFiniteNonNeg(firstDefined(usage.responseOutputTokens, usage.responseTokens));
  const uncachedInput = inputTokens + cacheWriteTokens;
  const totalInput = uncachedInput + cacheReadTokens;

  const ttftSec = firstDuration(
    cm.timeToFirstToken,
    cm.ttft,
    raw?.timeToFirstToken,
    raw?.ttftSec
  );
  const streamingSec = firstDuration(
    cm.streamingDuration,
    raw?.streamingDuration,
    raw?.streamingSec
  );
  const durationSec = ttftSec !== null && streamingSec !== null
    ? ttftSec + streamingSec
    : (ttftSec !== null ? ttftSec : streamingSec);

  let tps = null;
  let speedKind = null;
  if (outputTokens > 0 && streamingSec !== null && streamingSec > 0) {
    tps = outputTokens / streamingSec;
    speedKind = 'streaming';
  } else if (outputTokens > 0 && ttftSec !== null && streamingSec === null && durationSec > 0) {
    // Rare fallback when only total time is present. Normal Antigravity rows
    // always contain streamingDuration for completed generations.
    tps = outputTokens / durationSec;
    speedKind = 'end-to-end';
  }
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_REASONABLE_TPS) {
    tps = null;
    speedKind = null;
  }

  const model = String(cm.modelDisplayName || cm.responseModel || cm.model || '').trim();
  const executionId = String(raw?.executionId || '').trim();
  const hasUsage = totalInput > 0 || outputTokens > 0;

  return {
    executionId,
    model,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    uncachedInput,
    totalInput,
    outputTokens,
    thinkingTokens,
    responseTokens: responseTokensRaw === null ? null : Math.round(responseTokensRaw),
    ttftSec,
    streamingSec,
    durationSec,
    tps,
    speedKind,
    hasUsage,
  };
}

function firstDuration(...values) {
  for (const value of values) {
    const d = parseDurationSec(value);
    if (d !== null) return d;
  }
  return null;
}

function addContribution(totals, entry, sign = 1) {
  totals.uncachedInput = Math.max(0, totals.uncachedInput + sign * entry.uncachedInput);
  totals.cacheRead = Math.max(0, totals.cacheRead + sign * entry.cacheReadTokens);
  totals.output = Math.max(0, totals.output + sign * entry.outputTokens);
  totals.calls = Math.max(0, totals.calls + sign * 1);
}

function speedFromEntry(entry, source = entry.speedKind) {
  return {
    tps: Number(entry.tps.toFixed(2)),
    source,
    outputTokens: entry.outputTokens,
    streamingSec: entry.streamingSec,
    ttftSec: entry.ttftSec,
    model: entry.model,
  };
}

/**
 * Pure, testable accumulator for generator metadata pages.
 *
 * Pages are either a full snapshot at offset 0 or an incremental tail at
 * `totalCount - 1` (the previous last entry is re-read because it can change
 * while streaming, and new entries are appended after it).
 */
export class GeneratorMetadataLedger {
  constructor() {
    this.conversations = new Map();
  }

  reset(conversationId) {
    this.conversations.delete(conversationId);
  }

  _freshState(now) {
    return {
      totalCount: 0,
      totals: emptyTotals(),
      lastEntry: null,
      lastSpeed: null,
      live: null,
      lastFullAt: now,
      lastPageAt: now,
      latestOutput: 0,
    };
  }

  /**
   * Apply a metadata page. Returns { reset: true } when an incremental page
   * cannot be reconciled (the caller should request a full offset 0 page).
   */
  applyPage(conversationId, rawEntries, offset = 0, { now = Date.now() } = {}) {
    const entries = Array.isArray(rawEntries) ? rawEntries : [];
    const off = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    let state = this.conversations.get(conversationId);
    if (off === 0) {
      state = this._freshState(now);
      this.conversations.set(conversationId, state);
      for (let i = 0; i < entries.length; i++) this._append(state, entries[i], i, now);
      state.totalCount = entries.length;
      state.lastFullAt = now;
      return { reset: false, count: state.totalCount };
    }
    if (!state || off !== state.totalCount - 1 || entries.length === 0) {
      return { reset: true, count: state?.totalCount || 0 };
    }

    const first = normalizeGeneratorEntry(entries[0]);
    const isReplacingExisting = off === state.totalCount - 1;
    if (isReplacingExisting) {
      if (state.lastEntry) addContribution(state.totals, state.lastEntry, -1);
      addContribution(state.totals, first, 1);
      this._trackLive(state, off, first, state.lastEntry, now, true);
      state.lastEntry = first;
      if (first.tps !== null) state.lastSpeed = speedFromEntry(first);
    }
    for (let i = 1; i < entries.length; i++) {
      this._append(state, entries[i], off + i, now);
    }
    state.totalCount = off + entries.length;
    state.lastPageAt = now;
    return { reset: false, count: state.totalCount };
  }

  _append(state, raw, index, now) {
    const entry = normalizeGeneratorEntry(raw);
    addContribution(state.totals, entry, 1);
    this._trackLive(state, index, entry, null, now, false);
    state.lastEntry = entry;
    if (entry.tps !== null) state.lastSpeed = speedFromEntry(entry);
  }

  _trackLive(state, index, entry, previous, now, replacing) {
    if (entry.tps !== null) {
      state.live = null;
      state.latestOutput = entry.outputTokens;
      return;
    }
    const prevLive = state.live && state.live.index === index ? state.live : null;
    const prevOutput = replacing && previous ? previous.outputTokens : (prevLive ? prevLive.outputTokens : 0);
    const grew = entry.outputTokens > prevOutput;
    if (!prevLive) {
      state.live = { index, outputTokens: entry.outputTokens, atMs: now, emaTps: null };
    } else if (grew) {
      const dt = (now - prevLive.atMs) / 1000;
      const dOut = entry.outputTokens - prevLive.outputTokens;
      if (dt >= 0.12 && dOut >= 2) {
        const inst = dOut / dt;
        if (inst > 0 && inst <= MAX_REASONABLE_TPS) {
          const prevEma = prevLive.emaTps;
          const ema = prevEma === null
            ? inst
            : prevEma * 0.55 + inst * 0.45;
          state.live = {
            index,
            outputTokens: entry.outputTokens,
            atMs: now,
            emaTps: Number(ema.toFixed(2)),
          };
        } else {
          state.live = { ...prevLive, outputTokens: entry.outputTokens, atMs: now };
        }
      } else {
        state.live = { ...prevLive, outputTokens: entry.outputTokens, atMs: now };
      }
    } else {
      state.live = { ...prevLive };
    }
    state.latestOutput = entry.outputTokens;
  }

  getMetrics(conversationId, { now = Date.now() } = {}) {
    const state = this.conversations.get(conversationId);
    if (!state || state.totalCount === 0) return null;
    const totals = state.totals;
    const hitPct = totals.uncachedInput + totals.cacheRead > 0
      ? (totals.cacheRead / (totals.uncachedInput + totals.cacheRead)) * 100
      : null;
    let speed = null;
    const latest = state.lastEntry;
    if (latest && latest.tps !== null) {
      speed = speedFromEntry(latest, latest.speedKind || 'streaming');
    } else if (state.live && state.live.index === state.totalCount - 1 && state.live.emaTps > 0) {
      speed = {
        tps: state.live.emaTps,
        source: 'live',
        outputTokens: latest ? latest.outputTokens : state.live.outputTokens,
        streamingSec: null,
        ttftSec: latest ? latest.ttftSec : null,
        model: latest ? latest.model : '',
      };
    } else if (state.lastSpeed) {
      speed = { ...state.lastSpeed, source: 'last' };
    }
    return {
      conversationId,
      updatedAt: state.lastPageAt || now,
      speed,
      cache: {
        hitPct: hitPct === null ? null : Number(hitPct.toFixed(2)),
        cacheReadTokens: totals.cacheRead,
        uncachedInputTokens: totals.uncachedInput,
        totalInputTokens: totals.uncachedInput + totals.cacheRead,
        calls: totals.calls,
      },
      latest: latest ? {
        model: latest.model,
        outputTokens: latest.outputTokens,
        ttftSec: latest.ttftSec,
        streamingSec: latest.streamingSec,
      } : null,
    };
  }

  getState(conversationId) {
    return this.conversations.get(conversationId) || null;
  }
}

function readDaemonCandidates(homeDir, limit = 16) {
  const dir = join(homeDir, '.gemini', 'antigravity', 'daemon');
  if (!existsSync(dir)) return [];
  let files = [];
  try {
    files = readdirSync(dir)
      .filter((name) => /^hub_\d+\.json$/.test(name))
      .map((name) => {
        const file = join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = statSync(file).mtimeMs; } catch {}
        return { file, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit);
  } catch {
    return [];
  }
  const out = [];
  for (const { file } of files) {
    try {
      const obj = JSON.parse(readFileSync(file, 'utf8'));
      const token = String(obj?.csrfToken || '').trim();
      if (!token) continue;
      const origins = [];
      const httpPort = Number(obj?.httpPort) || 0;
      const httpsPort = Number(obj?.httpsPort) || 0;
      if (httpPort > 0) origins.push(`http://127.0.0.1:${httpPort}`);
      if (httpsPort > 0) origins.push(`https://127.0.0.1:${httpsPort}`);
      if (origins.length) out.push({ origins, token, source: 'daemon-hub' });
    } catch {}
  }
  return out;
}

export function sidecarEnvProvider(env = process.env) {
  const rawAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !token) return null;
  const origins = [];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawAddr)) {
    const origin = normalizeLoopbackOrigin(rawAddr);
    if (origin) origins.push(origin);
  } else {
    for (const proto of ['http', 'https']) {
      const origin = normalizeLoopbackOrigin(`${proto}://${rawAddr}`);
      if (origin && !origins.includes(origin)) origins.push(origin);
    }
  }
  return origins.length ? { origins, token, source: 'sidecar-env' } : null;
}

export function buildProviderCandidates({ env = process.env, homeDir = homedir(), extra = [] } = {}) {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!p || !p.token || !Array.isArray(p.origins) || !p.origins.length) return;
    const origins = p.origins.map(normalizeLoopbackOrigin).filter(Boolean);
    if (!origins.length) return;
    const key = `${p.token}|${origins.join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ origins, token: p.token, source: p.source || 'provider' });
  };
  push(sidecarEnvProvider(env));
  for (const p of extra) push(p);
  for (const p of readDaemonCandidates(homeDir)) push(p);
  return out;
}

function rawJsonRequest(origin, method, body, token, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(`${origin}${SERVICE_PATH}${method}`); } catch (e) { reject(e); return; }
    if (!isLoopbackOrigin(url.origin)) {
      reject(new Error('Refusing non-loopback telemetry origin'));
      return;
    }
    const mod = url.protocol === 'https:' ? https : http;
    const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve(value);
    };
    const req = mod.request(url, {
      method: 'POST',
      rejectUnauthorized: false,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': token,
        'Content-Length': payload.length,
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('Local telemetry response is too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', (err) => finish(err));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          const err = new Error(`Local telemetry RPC returned HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          finish(err);
          return;
        }
        try { finish(null, JSON.parse(text)); } catch (err) { finish(err); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Local telemetry RPC timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', (err) => finish(err));
    req.end(payload);
  });
}

export async function callLsRpc(provider, method, body, { timeoutMs = 4500 } = {}) {
  let lastError = null;
  for (const origin of provider.origins || []) {
    try {
      return await rawJsonRequest(origin, method, body, provider.token, timeoutMs);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('No local language-server origin available');
}

function probeLoopback(origin, timeoutMs = 600) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(`${origin}/json/version`); } catch { resolve(false); return; }
    if (!isLoopbackOrigin(url.origin)) { resolve(false); return; }
    const mod = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; resolve(ok); };
    const req = mod.get(url, { rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      res.resume();
      done(res.statusCode === 200);
    });
    req.on('error', () => done(false));
    req.on('timeout', () => { req.destroy(); done(false); });
  });
}

/**
 * Stateful live telemetry client. One instance can serve several visible
 * Antigravity panes / conversations.
 */
export class LiveTelemetryClient {
  constructor({
    env = process.env,
    homeDir = homedir(),
    rpc = callLsRpc,
    providerCandidates = null,
    now = Date.now,
    fullResyncMs = 30000,
  } = {}) {
    this.env = env;
    this.homeDir = homeDir;
    this.rpcImpl = rpc;
    this.now = now;
    this.fullResyncMs = fullResyncMs;
    this.providerCandidates = providerCandidates;
    this.providers = null;
    this.providersAt = 0;
    this.activeProvider = null;
    this.ledger = new GeneratorMetadataLedger();
    this.inflight = new Map();
    this.lastError = null;
    this.extraProviders = [];
  }

  async _discoverProviders() {
    const now = this.now();
    if (this.providers && now - this.providersAt < 5000) return this.providers;
    let list = [];
    if (typeof this.providerCandidates === 'function') {
      list = await this.providerCandidates();
    } else if (Array.isArray(this.providerCandidates)) {
      list = this.providerCandidates;
    } else {
      list = buildProviderCandidates({ env: this.env, homeDir: this.homeDir, extra: this.extraProviders });
    }
    const valid = [];
    for (const p of list || []) {
      if (!p || !p.token || !Array.isArray(p.origins)) continue;
      // Daemon directories contain many stale hubs. Probe newer candidates
      // quickly, but never block long on dead ports.
      if (p.source === 'daemon-hub') {
        let alive = false;
        for (const origin of p.origins) {
          if (await probeLoopback(origin)) { alive = true; break; }
        }
        if (!alive) continue;
      }
      valid.push(p);
    }
    this.providers = valid;
    this.providersAt = now;
    return valid;
  }

  invalidateProviders() {
    this.providers = null;
    this.providersAt = 0;
    this.activeProvider = null;
  }

  addExtraProviders(providers) {
    if (!Array.isArray(providers) || !providers.length) return;
    const before = JSON.stringify(this.extraProviders);
    const merged = [...providers, ...this.extraProviders].slice(0, 4);
    if (JSON.stringify(merged) !== before) {
      this.extraProviders = merged;
      this.invalidateProviders();
    }
  }

  async rpc(method, body, { timeoutMs = 4500 } = {}) {
    if (this.rpcImpl !== callLsRpc) {
      return this.rpcImpl(null, method, body);
    }
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const providers = await this._discoverProviders();
      if (!providers.length) break;
      const ordered = this.activeProvider
        ? [this.activeProvider, ...providers.filter((p) => p !== this.activeProvider)]
        : providers;
      for (const provider of ordered) {
        try {
          const result = await this.rpcImpl(provider, method, body, { timeoutMs });
          this.activeProvider = provider;
          this.lastError = null;
          return result;
        } catch (err) {
          lastError = err;
          if (this.activeProvider === provider) this.activeProvider = null;
          if (this.providers) this.providers = this.providers.filter((p) => p !== provider);
        }
      }
      this.invalidateProviders();
    }
    const err = lastError || new Error('No live Antigravity language-server provider found');
    this.lastError = err.message || String(err);
    throw err;
  }

  async refresh(conversationId, { forceFull = false } = {}) {
    if (!isValidConversationId(conversationId)) return null;
    const existing = this.inflight.get(conversationId);
    if (existing && !forceFull) return existing;
    const task = this._refresh(conversationId, { forceFull });
    this.inflight.set(conversationId, task);
    try {
      return await task;
    } finally {
      if (this.inflight.get(conversationId) === task) this.inflight.delete(conversationId);
    }
  }

  async _refresh(conversationId, { forceFull = false } = {}) {
    const now = this.now();
    const state = this.ledger.getState(conversationId);
    const shouldFull = Boolean(forceFull || !state || (now - state.lastFullAt) >= this.fullResyncMs);
    const offset = shouldFull ? 0 : Math.max(0, state.totalCount - 1);
    const request = async (off) => this.rpc('GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId: conversationId,
      generatorMetadataOffset: off,
      includeMessages: false,
    });
    let response = await request(offset);
    let entries = Array.isArray(response?.generatorMetadata) ? response.generatorMetadata : [];
    let result = this.ledger.applyPage(conversationId, entries, offset, { now: this.now() });
    if (result.reset) {
      response = await request(0);
      entries = Array.isArray(response?.generatorMetadata) ? response.generatorMetadata : [];
      if (!entries.length) return null;
      this.ledger.applyPage(conversationId, entries, 0, { now: this.now() });
    }
    return this.ledger.getMetrics(conversationId, { now: this.now() });
  }

  peek(conversationId) {
    return this.ledger.getMetrics(conversationId, { now: this.now() });
  }

  reset(conversationId) {
    this.ledger.reset(conversationId);
  }
}

/**
 * One-shot read-only telemetry used by CLI diagnostics/tests. Does not alter
 * any persisted state.
 */
export async function readLiveTelemetry(conversationId, options = {}) {
  const client = new LiveTelemetryClient(options);
  const metrics = await client.refresh(conversationId, { forceFull: true });
  return { metrics, provider: client.activeProvider?.source || null, error: client.lastError };
}

export const __testables = {
  addContribution,
  emptyTotals,
  speedFromEntry,
  readDaemonCandidates,
  rawJsonRequest,
};
