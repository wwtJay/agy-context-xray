/**
 * Real-time token throughput (tok/s), TTFT, and prompt cache telemetry engine.
 *
 * Shared by:
 * 1. `analyzer.mjs` (Single-Session X-Ray & Browser step-by-step speed/cache trends)
 * 2. `main.mjs` (`/api/telemetry` lightweight endpoint)
 * 3. `hud/telemetry-bridge.mjs` (Windows zero-intrusion floating composer HUD)
 *
 * Strictly read-only, mtime-cached, zero LLM calls, zero host modifications.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  formatModelLabel,
  loadConversationDbMeta,
  normalizeModelSlug,
  resolveConversationDbPath,
  resolveModelContextLimit,
  statOf,
} from './proto.mjs';
import { readCached, safeReaddir } from './customizations.mjs';

const ID_RE = /^[0-9a-f-]{8,}$/i;
const liveSessionCache = new Map(); // cacheKey -> { sig, payload }

export function clearTelemetryCache() {
  liveSessionCache.clear();
}

function parseIsoMs(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function extractTitleShort(content) {
  if (!content || typeof content !== 'string') return '';
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const raw = m ? m[1] : content;
  return raw.replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function isMachineNextStep(nextStep) {
  if (!nextStep || typeof nextStep !== 'object') return false;
  return (
    nextStep.type === 'GENERIC' ||
    nextStep.type === 'CHECKPOINT' ||
    nextStep.type === 'PLANNER_RESPONSE'
  );
}

/**
 * Compute per-turn output throughput (tok/s) and generation duration.
 *
 * Priority:
 * 1. Authoritative host DB `gen_metadata` streamSec & ttftSec (millisecond precision)
 * 2. Forward machine-step timestamp delta (`nextStep.created_at - step.created_at`,
 *    ignoring human `USER_INPUT` wait pauses and 1s ISO quantization spikes)
 * 3. Tail transcript mtime delta for the final completed step
 */
export function computeTurnSpeed({
  outputTokens = 0,
  ttftSec = 0,
  streamSec = 0,
  forwardSec = 0,
  tailSec = 0,
} = {}) {
  const out = Math.max(0, Number(outputTokens) || 0);
  const dbTtft = Math.max(0, Number(ttftSec) || 0);
  const dbStream = Math.max(0, Number(streamSec) || 0);

  if (out <= 0) {
    return {
      tokPerSec: 0,
      genSec: 0,
      ttftSec: Number(dbTtft.toFixed(2)),
      speedSource: 'none',
    };
  }

  // 1. Authoritative host DB stream duration (includes sub-second nanos)
  if (dbStream >= 0.08 && dbStream <= 600) {
    const tps = Math.max(1, Math.min(9999, Math.round(out / dbStream)));
    return {
      tokPerSec: tps,
      genSec: Number(dbStream.toFixed(2)),
      ttftSec: Number(dbTtft.toFixed(2)),
      speedSource: 'host_db',
    };
  }

  // 2. Forward wall-clock machine-step delta (require >= 2.0s to avoid 1-second ISO rounding spikes)
  const useForward = forwardSec >= 2.0 && forwardSec <= 180;
  const useTail = !useForward && tailSec >= 2.0 && tailSec <= 120;
  const wallSec = useForward ? forwardSec : useTail ? tailSec : 0;

  if (wallSec > 0) {
    const estTtft =
      dbTtft > 0 && dbTtft < wallSec * 0.88 ? dbTtft : Math.min(4.0, wallSec * 0.32);
    const genSec = Math.max(0.5, wallSec - estTtft);
    const tps = Math.max(1, Math.min(1200, Math.round(out / genSec)));
    return {
      tokPerSec: tps,
      genSec: Number(genSec.toFixed(2)),
      ttftSec: Number((dbTtft > 0 ? dbTtft : 0).toFixed(2)),
      speedSource: useForward ? 'step_delta' : 'tail_mtime',
    };
  }

  return {
    tokPerSec: 0,
    genSec: 0,
    ttftSec: Number(dbTtft.toFixed(2)),
    speedSource: 'none',
  };
}

/**
 * Aggregate session-level speed summary from per-turn entries.
 */
export function summarizeSessionSpeed(stepEntries = [], { latestStepStatus = 'DONE', lastMtime = 0, nowMs = Date.now() } = {}) {
  let latestTokPerSec = 0;
  let latestStepIndex = null;
  let latestSource = 'none';
  let latestOutputTokens = 0;
  let latestTtftSec = 0;
  let latestGenSec = 0;
  let peakTokPerSec = 0;
  let sumTimedOut = 0;
  let sumTimedGenSec = 0;
  let timedTurns = 0;
  let sumTtft = 0;
  let ttftTurns = 0;
  const timedList = [];

  for (const s of stepEntries) {
    if (s.ttftSec > 0) {
      sumTtft += s.ttftSec;
      ttftTurns += 1;
      latestTtftSec = s.ttftSec;
    }
    if (s.tokPerSec > 0 && s.genSec > 0) {
      timedTurns += 1;
      latestTokPerSec = s.tokPerSec;
      latestStepIndex = s.stepIndex;
      latestSource = s.speedSource || 'step_delta';
      latestOutputTokens = s.outputTokens || 0;
      latestGenSec = s.genSec;
      if (s.tokPerSec > peakTokPerSec) peakTokPerSec = s.tokPerSec;
      sumTimedOut += s.outputTokens || 0;
      sumTimedGenSec += s.genSec;
      timedList.push(s);
    }
  }

  const avgTokPerSec =
    sumTimedGenSec > 0 && sumTimedOut > 0
      ? Math.max(1, Math.min(9999, Math.round(sumTimedOut / sumTimedGenSec)))
      : 0;

  // Rolling weighted average of the last 5 timed turns for steady HUD readout in transcript fallback mode
  const recentWindow = timedList.slice(-5);
  const recentOut = recentWindow.reduce((a, x) => a + (x.outputTokens || 0), 0);
  const recentGen = recentWindow.reduce((a, x) => a + (x.genSec || 0), 0);
  const recentTokPerSec =
    recentGen > 0 && recentOut > 0
      ? Math.max(1, Math.min(9999, Math.round(recentOut / recentGen)))
      : latestTokPerSec;

  const displayTokPerSec =
    latestSource === 'host_db' ? latestTokPerSec : recentTokPerSec || avgTokPerSec;

  const avgTtftSec = ttftTurns > 0 ? Number((sumTtft / ttftTurns).toFixed(2)) : 0;

  const statusUpper = String(latestStepStatus || '').toUpperCase();
  const ageMs = lastMtime > 0 ? Math.max(0, nowMs - lastMtime) : Infinity;
  let activity = 'idle';
  if (statusUpper === 'RUNNING' || statusUpper === 'PENDING' || statusUpper === 'GENERATING' || statusUpper === 'IN_PROGRESS') {
    activity = 'streaming';
  } else if (ageMs < 18_000) {
    activity = 'active';
  }

  return {
    latestTokPerSec,
    recentTokPerSec,
    displayTokPerSec,
    latestStepIndex,
    latestSource,
    latestOutputTokens,
    latestGenSec,
    latestTtftSec: Number((latestTtftSec || 0).toFixed(2)),
    avgTokPerSec,
    peakTokPerSec,
    avgTtftSec,
    timedTurns,
    activity,
  };
}

/**
 * Resolve Antigravity appData roots (same convention as analyzer.mjs, without circular import).
 */
function resolveAppDataRoots(explicitAppData = '') {
  if (explicitAppData && existsSync(join(explicitAppData, 'brain'))) {
    return [explicitAppData];
  }
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    let cur = dataDir;
    for (let guard = 0; guard < 12; guard++) {
      const idx = Math.max(cur.lastIndexOf('/'), cur.lastIndexOf('\\'));
      if (idx <= 0) break;
      const base = cur.slice(idx + 1);
      const parent = cur.slice(0, idx);
      if (base === 'sidecar_data') {
        return existsSync(join(parent, 'brain')) ? [parent] : [];
      }
      cur = parent;
    }
    return [];
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return [];
  const root = join(home, '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((c) => existsSync(join(c, 'brain')));
}

/**
 * Lightweight, mtime-cached telemetry extraction for a single conversation (used by HUD & `/api/telemetry`).
 * Skips heavy customization/MCP/artifact scans so it runs in a few milliseconds.
 */
function inspectConversationTelemetry(appData, convId, nowMs = Date.now()) {
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const cStat = statOf(compactPath);
  const fStat = statOf(fullPath);

  // Pick whichever transcript is newest (transcript.jsonl is much smaller & fast; full is fallback)
  let chosenPath = '';
  let chosenStat = null;
  if (cStat.isFile && fStat.isFile) {
    if (fStat.mtime > cStat.mtime + 2500) {
      chosenPath = fullPath;
      chosenStat = fStat;
    } else {
      chosenPath = compactPath;
      chosenStat = cStat;
    }
  } else if (cStat.isFile) {
    chosenPath = compactPath;
    chosenStat = cStat;
  } else if (fStat.isFile) {
    chosenPath = fullPath;
    chosenStat = fStat;
  } else {
    return null;
  }

  const dbPath = resolveConversationDbPath(appData, convId);
  const dbStat = dbPath ? statOf(dbPath) : { mtime: 0, size: -1 };
  const cacheKey = `${appData}|${convId}`;
  const sig = `${chosenPath}:${chosenStat.mtime}:${chosenStat.size}:${dbStat.mtime}:${dbStat.size}`;
  const cached = liveSessionCache.get(cacheKey);

  if (cached && cached.sig === sig) {
    const ageSec = Math.max(0, Math.round((nowMs - chosenStat.mtime) / 1000));
    const activity =
      cached.rawStatus === 'RUNNING' || cached.rawStatus === 'PENDING' || cached.rawStatus === 'GENERATING'
        ? 'streaming'
        : ageSec < 18
          ? 'active'
          : 'idle';
    return {
      ...cached.payload,
      activity,
      ageSec,
    };
  }

  const { text } = readCached(chosenPath, 32 * 1024 * 1024);
  if (!text) return null;

  const steps = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line);
      if (s && typeof s === 'object') steps.push(s);
    } catch {
      // skip torn line while Antigravity streams
    }
  }

  const dbMeta = dbPath ? loadConversationDbMeta(dbPath) : null;
  const isSubagent = Boolean(dbMeta?.trajectoryMeta?.parentCascadeId);

  let title = '';
  let modelSlug = dbMeta?.modelSlug || '';
  let modelLabel = dbMeta?.modelLabel || '';
  let cumulativeInput = 0;
  let cumulativeCached = 0;
  let cumulativeOutput = 0;
  let lastPrompt = 0;
  let lastCached = 0;
  let lastUncached = 0;
  let lastOutput = 0;
  let lastStepStatus = steps.length ? steps[steps.length - 1].status || 'DONE' : 'DONE';
  const plannerTurns = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'USER_INPUT' && !title) {
      title = extractTitleShort(s.content);
    }
    if (s.type !== 'PLANNER_RESPONSE') continue;

    const stepIdx = s.step_index ?? i;
    const dbStep = dbMeta?.stepMetaMap?.get(stepIdx);
    const inp = Number(s.input_tokens || dbStep?.usage?.inputTokens || 0);
    const cache = Number(s.cache_read_tokens || dbStep?.usage?.cacheReadTokens || 0);
    const out = Number(s.output_tokens || dbStep?.usage?.outputTokens || 0);
    const prompt = inp + cache;

    if (s.model) modelSlug = normalizeModelSlug(s.model);
    else if (dbStep?.modelSlug) modelSlug = dbStep.modelSlug;
    if (dbStep?.modelLabel) modelLabel = dbStep.modelLabel;

    if (prompt > 0 || out > 0) {
      const curMs = parseIsoMs(s.created_at);
      const nextStep = i + 1 < steps.length ? steps[i + 1] : null;
      const nextMs = isMachineNextStep(nextStep) ? parseIsoMs(nextStep.created_at) : 0;
      const forwardSec = curMs > 0 && nextMs > curMs ? (nextMs - curMs) / 1000 : 0;
      const tailSec =
        i === steps.length - 1 && curMs > 0 && chosenStat.mtime > curMs
          ? (chosenStat.mtime - curMs) / 1000
          : 0;

      const spd = computeTurnSpeed({
        outputTokens: out,
        ttftSec: dbStep?.ttftSec || 0,
        streamSec: dbStep?.streamSec || 0,
        forwardSec,
        tailSec,
      });

      cumulativeInput += prompt;
      cumulativeCached += cache;
      cumulativeOutput += out;
      if (prompt > 0) {
        lastPrompt = prompt;
        lastCached = cache;
        lastUncached = inp;
      }
      lastOutput = out;

      plannerTurns.push({
        stepIndex: stepIdx,
        outputTokens: out,
        tokPerSec: spd.tokPerSec,
        genSec: spd.genSec,
        ttftSec: spd.ttftSec,
        speedSource: spd.speedSource,
        cacheHitRatio: prompt > 0 ? Number(((cache / prompt) * 100).toFixed(1)) : 0,
      });
    }
  }

  const speed = summarizeSessionSpeed(plannerTurns, {
    latestStepStatus: lastStepStatus,
    lastMtime: chosenStat.mtime,
    nowMs,
  });

  const modelInfo = resolveModelContextLimit(
    modelSlug,
    dbMeta?.agyMaxTokenLimit || 0,
    dbMeta?.latestContext?.maxTokens || 0
  );
  const usedTokens = dbMeta?.latestContext?.usedTokens || lastPrompt;
  let contextLimit = dbMeta?.latestContext?.maxTokens || modelInfo.contextLimit;
  if (modelInfo.limitSource === 'antigravity-default' && usedTokens > contextLimit) {
    contextLimit = usedTokens <= 512000 ? 512000 : modelInfo.modelMaxTokens || 1048576;
  }
  const contextPercent =
    contextLimit > 0 ? Number(Math.min(100, (usedTokens / contextLimit) * 100).toFixed(1)) : 0;

  const lastCacheHitRatio = lastPrompt > 0 ? Number(((lastCached / lastPrompt) * 100).toFixed(1)) : 0;
  const sessionCacheHitRatio =
    cumulativeInput > 0 ? Number(((cumulativeCached / cumulativeInput) * 100).toFixed(1)) : 0;

  const payload = {
    found: true,
    conversationId: convId,
    isSubagent,
    title: title || convId.slice(0, 8),
    modelId: modelInfo.modelId,
    modelLabel: modelLabel || modelInfo.modelLabel || 'Unknown',
    activity: speed.activity,
    latestTokPerSec: speed.latestTokPerSec,
    recentTokPerSec: speed.recentTokPerSec,
    displayTokPerSec: speed.displayTokPerSec,
    avgTokPerSec: speed.avgTokPerSec,
    peakTokPerSec: speed.peakTokPerSec,
    speedSource: speed.latestSource,
    ttftSec: speed.latestTtftSec || speed.avgTtftSec,
    avgTtftSec: speed.avgTtftSec,
    timedTurns: speed.timedTurns,
    lastCacheHitRatio,
    sessionCacheHitRatio,
    cachedTokens: lastCached,
    uncachedTokens: lastUncached,
    promptTokens: lastPrompt,
    usedTokens,
    contextLimit,
    contextPercent,
    lastOutputTokens: lastOutput,
    cumulativeOutputTokens: cumulativeOutput,
    plannerTurns: plannerTurns.length,
    stepCount: steps.length,
    updatedAt: new Date(chosenStat.mtime).toISOString(),
    ageSec: Math.max(0, Math.round((nowMs - chosenStat.mtime) / 1000)),
  };

  if (liveSessionCache.size > 64) liveSessionCache.clear();
  liveSessionCache.set(cacheKey, { sig, rawStatus: String(lastStepStatus || '').toUpperCase(), payload });
  return payload;
}

/**
 * Fast live telemetry snapshot for the active Antigravity conversation.
 * Prefers the most recently active non-subagent conversation unless `conversationId` is specified.
 */
export function collectLiveHudTelemetry({
  explicitAppData = '',
  conversationId = '',
  includeSubagents = false,
  nowMs = Date.now(),
} = {}) {
  const dirs = resolveAppDataRoots(explicitAppData);
  if (!dirs.length) {
    return { found: false, reason: 'no_appdata' };
  }

  if (conversationId && ID_RE.test(conversationId)) {
    for (const appData of dirs) {
      if (existsSync(join(appData, 'brain', conversationId))) {
        const res = inspectConversationTelemetry(appData, conversationId, nowMs);
        if (res) return res;
      }
    }
    return { found: false, conversationId };
  }

  const candidates = [];
  const seen = new Set();
  for (const appData of dirs) {
    const brainRoot = join(appData, 'brain');
    for (const id of safeReaddir(brainRoot)) {
      if (!ID_RE.test(id) || seen.has(id)) continue;
      const logsDir = join(brainRoot, id, '.system_generated', 'logs');
      const stC = statOf(join(logsDir, 'transcript.jsonl'));
      const stF = statOf(join(logsDir, 'transcript_full.jsonl'));
      const mtime = Math.max(stC.isFile ? stC.mtime : 0, stF.isFile ? stF.mtime : 0);
      if (mtime <= 0) continue;
      seen.add(id);
      candidates.push({ appData, id, mtime });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);

  let fallbackSubagent = null;
  for (const c of candidates.slice(0, 16)) {
    const info = inspectConversationTelemetry(c.appData, c.id, nowMs);
    if (!info) continue;
    if (!includeSubagents && info.isSubagent) {
      if (!fallbackSubagent) fallbackSubagent = info;
      continue;
    }
    return info;
  }

  return fallbackSubagent || { found: false, reason: 'no_sessions' };
}
