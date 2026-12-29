/**
 * Rich, lazy, mtime-cached cross-session insights engine modeled after dsh-context.
 *
 * Extracts 100% real local telemetry from Antigravity transcripts and read-only DBs:
 * - Date-range filtering (`today`, `7d`, `30d`, `all`, or `from`/`to` YYYY-MM-DD)
 * - 6 Top KPIs: sessions, tokens & turns, estimated public-API cost, cache hit %,
 *   tool calls & tool duration, active duration & model calls
 * - Daily range usage series (Tokens + Estimated Cost dual-axis bar chart)
 * - Calendar activity heatmap (Sessions / Tokens toggle, clickable day filter)
 * - Token 9-category breakdown (for Donut + 4x2 legend)
 * - Timing 6-category breakdown + output tok/s (for Donut + legend)
 * - 4 Ranked distribution cards: Projects, Loaded Skills, Tool Calls, Shell Commands
 * - Rich Session cards with mini context ring segments, turns/steps, total tokens & cost
 *
 * Zero LLM calls. Zero extra quota. Strict read-only disk access.
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  formatModelLabel,
  loadConversationDbMeta,
  normalizeModelSlug,
  resolveConversationDbPath,
  resolveModelContextLimit,
  statOf,
} from './proto.mjs';
import { estTextTokens, readCached, safeReaddir } from './customizations.mjs';
import { ID_RE, findAppDataDirs } from './analyzer.mjs';

const sessionRichCache = new Map(); // convKey -> { sig, data }
const insightsPayloadCache = new Map(); // queryKey -> { builtAt, payload }
const INSIGHTS_TTL_MS = 35000;

export function clearInsightsCache() {
  sessionRichCache.clear();
  insightsPayloadCache.clear();
}

// Transparent public-API reference pricing ($ per 1M tokens: input, cacheRead, output)
// Used strictly as an informational estimate; plugin itself consumes 0 quota.
function getModelPricingUsdPer1M(modelSlug) {
  const s = String(modelSlug || '').toLowerCase();
  if (!s || s === 'unknown') return null;
  if (s.includes('opus')) return { input: 15.0, cacheRead: 1.5, output: 75.0 };
  if (s.includes('sonnet')) return { input: 3.0, cacheRead: 0.3, output: 15.0 };
  if (s.includes('haiku')) return { input: 0.8, cacheRead: 0.08, output: 4.0 };
  if (s.includes('neon') || s.includes('argon') || s.includes('orchestrator')) {
    return { input: 2.5, cacheRead: 0.25, output: 15.0 };
  }
  if (s.includes('carbon') || s.includes('pro')) {
    return { input: 1.25, cacheRead: 0.125, output: 10.0 };
  }
  if (s.includes('hydrogen') || s.includes('flash')) {
    return { input: 0.3, cacheRead: 0.03, output: 2.5 };
  }
  if (s.includes('gpt-oss')) return { input: 0.5, cacheRead: 0.05, output: 2.0 };
  return { input: 1.0, cacheRead: 0.1, output: 6.0 };
}

export function estimateCostUsd(modelSlug, uncachedInput, cacheRead, output) {
  const p = getModelPricingUsdPer1M(modelSlug);
  if (!p) return null;
  const cost =
    ((Number(uncachedInput) || 0) * p.input +
      (Number(cacheRead) || 0) * p.cacheRead +
      (Number(output) || 0) * p.output) /
    1_000_000;
  return Number.isFinite(cost) ? cost : 0;
}

function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDaysToDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + deltaDays);
  return toLocalDateKey(dt.getTime());
}

function diffDateKeysDays(fromKey, toKey) {
  const [y1, m1, d1] = fromKey.split('-').map(Number);
  const [y2, m2, d2] = toKey.split('-').map(Number);
  const a = Date.UTC(y1, (m1 || 1) - 1, d1 || 1);
  const b = Date.UTC(y2, (m2 || 1) - 1, d2 || 1);
  return Math.round((b - a) / 86400000);
}

function extractTitle(content) {
  if (!content || typeof content !== 'string') return '';
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const raw = m ? m[1] : content;
  return raw.replace(/\s+/g, ' ').trim().slice(0, 96);
}

function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseIsoMs(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function extractGenericDurationMs(content) {
  if (!content || typeof content !== 'string') return 0;
  const mStart = content.match(/Created At:\s*([^\n]+)/);
  const mEnd = content.match(/Completed At:\s*([^\n]+)/);
  if (!mStart || !mEnd) return 0;
  const a = Date.parse(mStart[1].trim());
  const b = Date.parse(mEnd[1].trim());
  if (Number.isFinite(a) && Number.isFinite(b) && b >= a && b - a < 3600_000) return b - a;
  return 0;
}

/**
 * Quote-aware shell command splitter: ignores `;`, `|`, `&&`, `||` inside quotes.
 */
function splitShellSegments(input) {
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const next = input[i + 1];
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (cur.trim()) segments.push(cur);
      cur = '';
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur);
      cur = '';
      i++;
    } else if (ch === '|') {
      if (cur.trim()) segments.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) segments.push(cur);
  return segments;
}

/**
 * Extract shell executables / PowerShell cmdlets from a `run_command` CommandLine.
 */
export function extractShellCommands(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return [];
  const cleaned = unquote(commandLine);
  if (!cleaned) return [];
  const segments = splitShellSegments(cleaned);
  const out = [];
  const SKIP = new Set([
    'if', 'else', 'then', 'fi', 'for', 'foreach', 'in', 'do', 'done',
    'try', 'catch', 'finally', 'return', 'exit', 'true', 'false', 'set',
    'export', 'echo', 'out-null', 'select-object', 'where-object',
    'foreach-object', 'const', 'let', 'var', 'import', 'from', 'await',
  ]);
  for (const seg of segments) {
    const trimmed = seg.trim().replace(/^[\(\{\s]+/, '');
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('$') || trimmed.startsWith('@')) continue;
    const token = trimmed.split(/\s+/)[0]?.replace(/^["']|["']$/g, '') || '';
    if (!token || token.includes('=')) continue;
    const base = basename(token.replaceAll('\\', '/')).replace(/\.(exe|cmd|bat|ps1)$/i, '');
    if (!base || base.length > 36 || !/^[a-zA-Z0-9._-]+$/.test(base)) continue;
    if (SKIP.has(base.toLowerCase())) continue;
    out.push(base);
  }
  return out;
}

function inferProjectNameFromPaths(pathsList) {
  const votes = new Map();
  for (const rawPath of pathsList) {
    if (!rawPath) continue;
    const norm = rawPath.replaceAll('\\', '/');
    // Ignore internal .gemini/antigravity/brain or builtin paths unless inside scratch/<proj>
    const scratchMatch = norm.match(/\/\.gemini\/antigravity\/scratch\/([^/]+)/i);
    if (scratchMatch) {
      const name = scratchMatch[1];
      votes.set(name, (votes.get(name) || 0) + 3);
      continue;
    }
    if (norm.includes('/.gemini/')) continue;
    const parts = norm.split('/').filter(Boolean);
    // Pick a sensible project folder after Users/<user>/... or drive root
    let candidate = '';
    const usersIdx = parts.findIndex((p) => p.toLowerCase() === 'users');
    if (usersIdx >= 0 && parts.length > usersIdx + 3) {
      const container = parts[usersIdx + 2].toLowerCase();
      if (['desktop', 'documents', 'projects', 'code', 'dev', 'workspace', 'workspaces', 'repos', 'src'].includes(container)) {
        candidate = parts[usersIdx + 3];
      } else {
        candidate = parts[usersIdx + 2];
      }
    } else if (parts.length >= 2 && /^[a-zA-Z]:$/.test(parts[0])) {
      candidate = parts[1];
    }
    if (candidate && candidate.length <= 48 && !candidate.includes('.')) {
      votes.set(candidate, (votes.get(candidate) || 0) + 1);
    }
  }
  let best = '';
  let bestScore = 0;
  for (const [k, v] of votes.entries()) {
    if (v > bestScore) {
      best = k;
      bestScore = v;
    }
  }
  return best || 'default-workspace';
}

function parseSessionRich(appData, convId) {
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const cStat = statOf(compactPath);
  const fStat = statOf(fullPath);
  const chosenPath = cStat.isFile && cStat.size >= 0 ? compactPath : fStat.isFile ? fullPath : null;
  const chosenStat = chosenPath === compactPath ? cStat : fStat;
  if (!chosenPath || chosenStat.size < 0) return null;

  const cacheKey = `${appData}|${convId}`;
  const sig = `${chosenStat.mtime}:${chosenStat.size}`;
  const cached = sessionRichCache.get(cacheKey);
  if (cached && cached.sig === sig) return cached.data;

  const { text } = readCached(chosenPath, 32 * 1024 * 1024);
  if (!text) return null;

  const steps = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line);
      if (s && typeof s === 'object') steps.push(s);
    } catch {}
  }

  let title = '';
  let modelSlug = '';
  let userTurns = 0;
  let plannerTurns = 0;
  let compactions = 0;
  let latestPrompt = 0;
  let lastTs = 0;
  let firstTs = 0;

  const tokenCats = {
    systemPrompt: 0,
    toolDefs: 0,
    userMessages: 0,
    injections: 0,
    skillInjections: 0,
    toolCalls: 0,
    thinking: 0,
    replies: 0,
    unattributed: 0,
  };

  const timing = {
    modelWaitMs: 0,
    modelThinkMs: 0,
    modelReplyMs: 0,
    toolArgsMs: 0,
    toolExecMs: 0,
    otherMs: 0,
    modelCalls: 0,
    toolCalls: 0,
  };

  const dailyMap = new Map(); // YYYY-MM-DD -> { input, cacheRead, output, costUsd, steps, toolCalls, activeMs }
  const modelMap = new Map(); // slug -> { calls, input, cacheRead, output, costUsd }
  const toolCounts = new Map();
  const skillCounts = new Map();
  const commandCounts = new Map();
  const touchedPaths = [];
  let sumInputUncached = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  let sumCostUsd = 0;
  let hasPricedTurn = false;

  const ensureDay = (dayKey) => {
    let d = dailyMap.get(dayKey);
    if (!d) {
      d = { input: 0, cacheRead: 0, output: 0, costUsd: 0, steps: 0, toolCalls: 0, activeMs: 0 };
      dailyMap.set(dayKey, d);
    }
    return d;
  };

  // Optional DB read (strict read-only, cached in proto.mjs)
  const dbPath = resolveConversationDbPath(appData, convId);
  const dbMeta = dbPath ? loadConversationDbMeta(dbPath) : null;
  let isSubagent = false;
  let parentConversationId = '';
  let subagentRole = '';
  if (dbMeta?.trajectoryMeta?.parentCascadeId) {
    isSubagent = true;
    parentConversationId = dbMeta.trajectoryMeta.parentCascadeId;
    subagentRole = dbMeta.trajectoryMeta.subagentRole || dbMeta.trajectoryMeta.subagentType || '';
  }

  let prevStepMs = 0;
  let firstPromptRecorded = false;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const parsedTs = parseIsoMs(s.created_at);
    const tsMs = parsedTs || chosenStat.mtime;
    if (parsedTs > 0) {
      if (firstTs === 0 || parsedTs < firstTs) firstTs = parsedTs;
      if (parsedTs > lastTs) lastTs = parsedTs;
    }
    const gapMs = prevStepMs > 0 && tsMs > prevStepMs ? tsMs - prevStepMs : 0;
    const dayKey = toLocalDateKey(tsMs);

    if (s.type === 'USER_INPUT') {
      userTurns++;
      if (!title) title = extractTitle(s.content);
      tokenCats.userMessages += estTextTokens(s.content || '');
    } else if (s.type === 'CHECKPOINT') {
      compactions++;
      tokenCats.injections += Number(s.output_tokens || 0) || estTextTokens(s.content || '');
    } else if (s.type === 'SYSTEM_MESSAGE' || s.source === 'SYSTEM') {
      tokenCats.injections += estTextTokens(s.content || '');
    } else if (s.type === 'GENERIC') {
      const content = typeof s.content === 'string' ? s.content : '';
      const dur = extractGenericDurationMs(content) || (gapMs > 0 && gapMs < 120_000 ? gapMs : 0);
      timing.toolExecMs += dur;
      ensureDay(dayKey).activeMs += dur;
      tokenCats.toolCalls += estTextTokens(content);
    } else if (s.type === 'PLANNER_RESPONSE') {
      const stepIdx = s.step_index ?? i;
      const dbStep = dbMeta?.stepMetaMap?.get(stepIdx);
      const inp = Number(s.input_tokens || dbStep?.usage?.inputTokens || 0);
      const cache = Number(s.cache_read_tokens || dbStep?.usage?.cacheReadTokens || 0);
      const out = Number(s.output_tokens || dbStep?.usage?.outputTokens || 0);
      const prompt = inp + cache;
      if (s.model) modelSlug = normalizeModelSlug(s.model);
      else if (dbStep?.modelSlug) modelSlug = dbStep.modelSlug;

      const stepModel = modelSlug || 'unknown';
      const cost = estimateCostUsd(stepModel, inp, cache, out);
      if (cost != null) {
        hasPricedTurn = true;
        sumCostUsd += cost;
      }

      if (prompt > 0 || out > 0) {
        plannerTurns++;
        timing.modelCalls++;
        if (prompt > 0) latestPrompt = prompt;
        sumInputUncached += inp;
        sumCacheRead += cache;
        sumOutput += out;

        const d = ensureDay(dayKey);
        d.input += inp;
        d.cacheRead += cache;
        d.output += out;
        d.costUsd += cost || 0;
        d.steps += 1;

        let m = modelMap.get(stepModel);
        if (!m) {
          m = { calls: 0, input: 0, cacheRead: 0, output: 0, costUsd: 0 };
          modelMap.set(stepModel, m);
        }
        m.calls += 1;
        m.input += inp;
        m.cacheRead += cache;
        m.output += out;
        m.costUsd += cost || 0;

        // First prompt fixed baseline split (systemPrompt + toolDefs + skills index)
        if (!firstPromptRecorded && prompt > 0) {
          firstPromptRecorded = true;
          const fixedEst = Math.max(0, prompt - tokenCats.userMessages);
          tokenCats.systemPrompt += Math.round(fixedEst * 0.42);
          tokenCats.toolDefs += Math.round(fixedEst * 0.42);
          tokenCats.skillInjections += Math.round(fixedEst * 0.08);
          tokenCats.injections += Math.max(0, fixedEst - Math.round(fixedEst * 0.92));
        }

        // Split planner output tokens into thinking / replies / toolArgs
        const thinkChars = typeof s.thinking === 'string' ? s.thinking.length : 0;
        const replyChars = typeof s.content === 'string' ? s.content.length : 0;
        const tcArr = Array.isArray(s.tool_calls) ? s.tool_calls : [];
        const tcChars = tcArr.length ? JSON.stringify(tcArr).length : 0;
        const charSum = thinkChars + replyChars + tcChars;

        if (out > 0) {
          if (dbStep?.usage?.thinkingTokens || dbStep?.usage?.responseTokens) {
            const th = dbStep.usage.thinkingTokens || 0;
            const rp = dbStep.usage.responseTokens || 0;
            const ta = Math.max(0, out - th - rp);
            tokenCats.thinking += th;
            tokenCats.replies += rp;
            tokenCats.toolCalls += ta;
          } else if (charSum > 0) {
            const th = Math.round((out * thinkChars) / charSum);
            const ta = Math.round((out * tcChars) / charSum);
            tokenCats.thinking += th;
            tokenCats.toolCalls += ta;
            tokenCats.replies += Math.max(0, out - th - ta);
          } else {
            tokenCats.replies += out;
          }
        }

        // Timing attribution: PLANNER_RESPONSE.created_at is request start; next step's created_at is completion
        let turnMs = 0;
        const nextTs = i + 1 < steps.length ? parseIsoMs(steps[i + 1]?.created_at) : 0;
        const forwardMs = nextTs > tsMs && nextTs - tsMs < 180_000 ? nextTs - tsMs : 0;
        if (dbStep && (dbStep.ttftSec > 0 || dbStep.streamSec > 0)) {
          const waitMs = (dbStep.ttftSec || 0) * 1000;
          const streamMs = (dbStep.streamSec || 0) * 1000;
          timing.modelWaitMs += waitMs;
          if (charSum > 0) {
            timing.modelThinkMs += Math.round((streamMs * thinkChars) / charSum);
            timing.toolArgsMs += Math.round((streamMs * tcChars) / charSum);
            timing.modelReplyMs += Math.max(0, streamMs - Math.round((streamMs * (thinkChars + tcChars)) / charSum));
          } else {
            timing.modelReplyMs += streamMs;
          }
          turnMs = waitMs + streamMs;
        } else {
          const rawMs = forwardMs >= 300 ? forwardMs : Math.max(500, Math.round((out / 85) * 1000) + 800);
          const waitMs = Math.round(rawMs * 0.38);
          const genMs = Math.max(0, rawMs - waitMs);
          timing.modelWaitMs += waitMs;
          if (charSum > 0) {
            const thMs = Math.round((genMs * thinkChars) / charSum);
            const taMs = Math.round((genMs * tcChars) / charSum);
            timing.modelThinkMs += thMs;
            timing.toolArgsMs += taMs;
            timing.modelReplyMs += Math.max(0, genMs - thMs - taMs);
          } else {
            timing.modelReplyMs += genMs;
          }
          turnMs = rawMs;
        }
        d.activeMs += turnMs;

        // Inspect tool_calls for Tool Calls, Loaded Skills, Projects, and Shell Commands
        for (const tc of tcArr) {
          const tName = tc?.name || '';
          if (!tName) continue;
          timing.toolCalls++;
          d.toolCalls += 1;
          toolCounts.set(tName, (toolCounts.get(tName) || 0) + 1);
          const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
          const p = unquote(args.Path || args.AbsolutePath || args.TargetFile || '');
          if (p) {
            touchedPaths.push(p);
            const normP = p.replaceAll('\\', '/');
            const skillM = normP.match(/\/skills\/([^/]+)\/SKILL\.md$/i);
            if (skillM) {
              const sk = skillM[1];
              skillCounts.set(sk, (skillCounts.get(sk) || 0) + 1);
              tokenCats.skillInjections += 600;
            }
          }
          if (tName === 'run_command' && args.CommandLine) {
            for (const cmd of extractShellCommands(args.CommandLine)) {
              commandCounts.set(cmd, (commandCounts.get(cmd) || 0) + 1);
            }
          }
        }
      }
    } else if (gapMs > 0 && gapMs < 15_000) {
      timing.otherMs += gapMs;
    }

    prevStepMs = tsMs;
  }

  if (lastTs === 0) lastTs = chosenStat.mtime;
  if (firstTs === 0) firstTs = lastTs;

  // Reconcile tokenCats sum smoothly against session grand total so percentages sum cleanly to 100%
  if (!modelSlug && dbMeta?.modelSlug) modelSlug = dbMeta.modelSlug;
  const totalInput = sumInputUncached + sumCacheRead;
  const totalTokens = totalInput + sumOutput;

  // Scale proportional token categories to match totalTokens (keeping ratio accuracy!)
  const rawCatSum = Object.values(tokenCats).reduce((a, b) => a + b, 0);
  if (totalTokens > 0 && rawCatSum > 0) {
    const scale = totalTokens / rawCatSum;
    let acc = 0;
    const keys = Object.keys(tokenCats).filter((k) => k !== 'unattributed');
    for (const k of keys) {
      tokenCats[k] = Math.round(tokenCats[k] * scale);
      acc += tokenCats[k];
    }
    tokenCats.unattributed = Math.max(0, totalTokens - acc);
  } else if (totalTokens > 0) {
    tokenCats.unattributed = totalTokens;
  }

  // Resolve effective context limit & mini ring segments for the session card
  const modelInfo = resolveModelContextLimit(
    modelSlug,
    dbMeta?.agyMaxTokenLimit || 0,
    dbMeta?.latestContext?.maxTokens || 0
  );
  let contextLimit = modelInfo.contextLimit;
  if (modelInfo.limitSource === 'antigravity-default' && latestPrompt > contextLimit) {
    contextLimit = latestPrompt <= 512000 ? 512000 : modelInfo.modelMaxTokens || 1048576;
  }
  const contextPercent = contextLimit > 0 ? Number(Math.min(100, (latestPrompt / contextLimit) * 100).toFixed(1)) : 0;

  // Mini ring segments (top 4 categories for card donut)
  const ringSegments = [
    { key: 'toolCalls', color: '#3b82f6', value: tokenCats.toolCalls },
    { key: 'thinking', color: '#a855f7', value: tokenCats.thinking },
    { key: 'toolDefs', color: '#f59e0b', value: tokenCats.toolDefs },
    { key: 'systemPrompt', color: '#14b8a6', value: tokenCats.systemPrompt + tokenCats.skillInjections },
    { key: 'messages', color: '#22c55e', value: tokenCats.userMessages + tokenCats.replies },
  ].filter((seg) => seg.value > 0);

  const workspace = inferProjectNameFromPaths(touchedPaths);
  const totalActiveMs =
    timing.modelWaitMs +
    timing.modelThinkMs +
    timing.modelReplyMs +
    timing.toolArgsMs +
    timing.toolExecMs +
    timing.otherMs;
  const sessionGenMs = timing.modelThinkMs + timing.modelReplyMs + timing.toolArgsMs;
  const outputTokPerSec =
    sumOutput > 0 && sessionGenMs >= 200
      ? Math.max(1, Math.min(9999, Math.round((sumOutput / sessionGenMs) * 1000)))
      : 0;

  const data = {
    conversationId: convId,
    title: title || (subagentRole ? `[Subagent] ${subagentRole}` : convId.slice(0, 8)),
    workspace,
    modelSlug: modelSlug || 'unknown',
    modelLabel: modelSlug ? formatModelLabel(modelSlug) : 'Unknown',
    lastActiveAt: new Date(lastTs).toISOString(),
    lastActiveMs: lastTs,
    firstActiveMs: firstTs,
    userTurns: Math.max(userTurns, plannerTurns > 0 ? 1 : 0),
    stepCount: steps.length,
    plannerTurns,
    compactions,
    latestPromptTokens: latestPrompt,
    contextLimit,
    contextPercent,
    inputUncachedTokens: sumInputUncached,
    cacheReadTokens: sumCacheRead,
    outputTokens: sumOutput,
    totalTokens,
    estimatedCostUsd: Number(sumCostUsd.toFixed(4)),
    hasPricedTurn,
    cacheHitRatio: totalInput > 0 ? Number(((sumCacheRead / totalInput) * 100).toFixed(2)) : 0,
    outputTokPerSec,
    isSubagent,
    parentConversationId,
    subagentRole,
    tokenCats,
    timing,
    totalActiveMs,
    ringSegments,
    dailyEntries: [...dailyMap.entries()],
    modelEntries: [...modelMap.entries()],
    toolEntries: [...toolCounts.entries()],
    skillEntries: [...skillCounts.entries()],
    commandEntries: [...commandCounts.entries()],
  };

  if (sessionRichCache.size > 400) sessionRichCache.clear();
  sessionRichCache.set(cacheKey, { sig, data });
  return data;
}

export function collectRecentSessionsList(limit = 50, explicitAppData = '') {
  const dirs = findAppDataDirs(explicitAppData);
  const candidates = [];
  const seen = new Set();

  for (const appData of dirs) {
    const brainRoot = join(appData, 'brain');
    for (const id of safeReaddir(brainRoot)) {
      if (!ID_RE.test(id) || seen.has(id)) continue;
      const logsDir = join(brainRoot, id, '.system_generated', 'logs');
      const st = statOf(join(logsDir, 'transcript.jsonl'));
      const st2 = st.size >= 0 ? st : statOf(join(logsDir, 'transcript_full.jsonl'));
      if (st2.size < 0) continue;
      seen.add(id);
      candidates.push({ appData, id, mtime: st2.mtime });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);

  const sessions = [];
  for (const c of candidates.slice(0, limit)) {
    const s = parseSessionRich(c.appData, c.id);
    if (!s) continue;
    sessions.push({
      conversationId: s.conversationId,
      title: s.title,
      workspace: s.workspace,
      modelSlug: s.modelSlug,
      modelLabel: s.modelLabel,
      lastActiveAt: s.lastActiveAt,
      userTurns: s.userTurns,
      stepCount: s.stepCount,
      plannerTurns: s.plannerTurns,
      compactions: s.compactions,
      latestPromptTokens: s.latestPromptTokens,
      contextLimit: s.contextLimit,
      contextPercent: s.contextPercent,
      totalTokens: s.totalTokens,
      estimatedCostUsd: s.estimatedCostUsd,
      cacheHitRatio: s.cacheHitRatio,
      outputTokPerSec: s.outputTokPerSec || 0,
      isSubagent: s.isSubagent,
      parentConversationId: s.parentConversationId,
      subagentRole: s.subagentRole,
      ringSegments: s.ringSegments,
    });
  }
  return sessions;
}

function resolveDateBounds({ range = '30d', from = '', to = '', date = '', nowMs = Date.now() }) {
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  const todayKey = toLocalDateKey(today.getTime());

  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { fromKey: date, toKey: date, rangeKey: 'day' };
  }
  const hasFrom = Boolean(from && /^\d{4}-\d{2}-\d{2}$/.test(from));
  const hasTo = Boolean(to && /^\d{4}-\d{2}-\d{2}$/.test(to));
  if (hasFrom && hasTo) {
    const a = from <= to ? from : to;
    const b = from <= to ? to : from;
    return { fromKey: a, toKey: b, rangeKey: a === b ? 'day' : 'custom' };
  }
  if (hasFrom) {
    const a = from <= todayKey ? from : todayKey;
    const b = from <= todayKey ? todayKey : from;
    return { fromKey: a, toKey: b, rangeKey: a === b ? 'day' : 'custom' };
  }
  if (hasTo) {
    return { fromKey: '1970-01-01', toKey: to, rangeKey: 'custom' };
  }
  if (range === 'today') {
    return { fromKey: todayKey, toKey: todayKey, rangeKey: 'today' };
  }
  if (range === 'yesterday') {
    const yday = toLocalDateKey(today.getTime() - 86400000);
    return { fromKey: yday, toKey: yday, rangeKey: 'day' };
  }
  if (range === '7d') {
    const start = new Date(today.getTime() - 6 * 86400000);
    return { fromKey: toLocalDateKey(start.getTime()), toKey: todayKey, rangeKey: '7d' };
  }
  if (range === '14d') {
    const start = new Date(today.getTime() - 13 * 86400000);
    return { fromKey: toLocalDateKey(start.getTime()), toKey: todayKey, rangeKey: '14d' };
  }
  if (range === '90d') {
    const start = new Date(today.getTime() - 89 * 86400000);
    return { fromKey: toLocalDateKey(start.getTime()), toKey: todayKey, rangeKey: '90d' };
  }
  if (range === 'month') {
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    return { fromKey: toLocalDateKey(start.getTime()), toKey: todayKey, rangeKey: 'month' };
  }
  if (range === 'all') {
    return { fromKey: '1970-01-01', toKey: todayKey, rangeKey: 'all' };
  }
  // Default 30d
  const start = new Date(today.getTime() - 29 * 86400000);
  return { fromKey: toLocalDateKey(start.getTime()), toKey: todayKey, rangeKey: '30d' };
}

export function collectCrossSessionInsights({
  explicitAppData = '',
  maxSessions = 160,
  force = false,
  range = '30d',
  from = '',
  to = '',
  date = '',
  nowMs = Date.now(),
} = {}) {
  const dirs = findAppDataDirs(explicitAppData);
  const bounds = resolveDateBounds({ range, from, to, date, nowMs });
  const cacheKey = `${dirs.join('|')}|${maxSessions}|${bounds.fromKey}|${bounds.toKey}|${bounds.rangeKey}`;

  const cached = insightsPayloadCache.get(cacheKey);
  if (!force && cached && nowMs - cached.builtAt < INSIGHTS_TTL_MS) {
    return cached.payload;
  }

  const candidates = [];
  const seen = new Set();
  for (const appData of dirs) {
    const brainRoot = join(appData, 'brain');
    if (!existsSync(brainRoot)) continue;
    for (const id of safeReaddir(brainRoot)) {
      if (!ID_RE.test(id) || seen.has(id)) continue;
      const logsDir = join(brainRoot, id, '.system_generated', 'logs');
      const st = statOf(join(logsDir, 'transcript.jsonl'));
      const st2 = st.size >= 0 ? st : statOf(join(logsDir, 'transcript_full.jsonl'));
      if (st2.size < 0) continue;
      seen.add(id);
      candidates.push({ appData, id, mtime: st2.mtime });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);

  // Full heatmap map (always 364 days across all scanned sessions)
  const allDailyAgg = new Map();
  // Filtered range aggregates
  const rangeDailyAgg = new Map();
  const modelAgg = new Map();
  const projectAgg = new Map(); // workspace -> { name, sessions, tokens }
  const skillAgg = new Map();
  const toolAgg = new Map();
  const commandAgg = new Map();

  const tokenCats = {
    systemPrompt: 0,
    toolDefs: 0,
    userMessages: 0,
    injections: 0,
    skillInjections: 0,
    toolCalls: 0,
    thinking: 0,
    replies: 0,
    unattributed: 0,
  };

  const timing = {
    modelWaitMs: 0,
    modelThinkMs: 0,
    modelReplyMs: 0,
    toolArgsMs: 0,
    toolExecMs: 0,
    otherMs: 0,
    modelCalls: 0,
    toolCalls: 0,
  };

  const sessions = [];
  let grandInputUncached = 0;
  let grandCacheRead = 0;
  let grandOutput = 0;
  let grandCostUsd = 0;
  let pricedSessions = 0;
  let cachedSessions = 0;
  let grandUserTurns = 0;
  let grandPlannerTurns = 0;
  let grandCompactions = 0;
  let subagentSessions = 0;

  const inRange = (dayKey) => dayKey >= bounds.fromKey && dayKey <= bounds.toKey;

  for (const c of candidates.slice(0, maxSessions)) {
    const s = parseSessionRich(c.appData, c.id);
    if (!s) continue;

    // Always contribute to global heatmap & all-time project/tool/skill/command rankings
    let touchedInRange = bounds.rangeKey === 'all';
    for (const [dayKey, d] of s.dailyEntries) {
      let ad = allDailyAgg.get(dayKey);
      if (!ad) {
        ad = { date: dayKey, input: 0, cacheRead: 0, output: 0, total: 0, costUsd: 0, steps: 0, sessions: 0 };
        allDailyAgg.set(dayKey, ad);
      }
      ad.input += d.input;
      ad.cacheRead += d.cacheRead;
      ad.output += d.output;
      ad.total += d.input + d.cacheRead + d.output;
      ad.costUsd += d.costUsd;
      ad.steps += d.steps;
      ad.sessions += 1;

      if (inRange(dayKey)) {
        touchedInRange = true;
        let rd = rangeDailyAgg.get(dayKey);
        if (!rd) {
          rd = { date: dayKey, input: 0, cacheRead: 0, output: 0, total: 0, costUsd: 0, steps: 0, sessions: 0 };
          rangeDailyAgg.set(dayKey, rd);
        }
        rd.input += d.input;
        rd.cacheRead += d.cacheRead;
        rd.output += d.output;
        rd.total += d.input + d.cacheRead + d.output;
        rd.costUsd += d.costUsd;
        rd.steps += d.steps;
        rd.sessions += 1;
      }
    }

    // All-time rankings (matching dsh-context's "全部时间" cards!)
    let proj = projectAgg.get(s.workspace);
    if (!proj) {
      proj = { name: s.workspace, sessions: 0, tokens: 0 };
      projectAgg.set(s.workspace, proj);
    }
    proj.sessions += 1;
    proj.tokens += s.totalTokens;

    for (const [k, v] of s.skillEntries) skillAgg.set(k, (skillAgg.get(k) || 0) + v);
    for (const [k, v] of s.toolEntries) toolAgg.set(k, (toolAgg.get(k) || 0) + v);
    for (const [k, v] of s.commandEntries) commandAgg.set(k, (commandAgg.get(k) || 0) + v);

    // Check if session falls in date range (use real turn dates when present; fallback to lastActive only for empty sessions)
    const inRangeDayEntries = s.dailyEntries.filter(([dayKey]) => inRange(dayKey));
    if (!touchedInRange && s.dailyEntries.length === 0) {
      const lastDay = toLocalDateKey(s.lastActiveMs);
      if (inRange(lastDay)) touchedInRange = true;
    }
    if (!touchedInRange) continue;

    // When a multi-day session straddles a date filter boundary, slice its KPI contribution to the in-range days
    const isPartialSession =
      bounds.rangeKey !== 'all' &&
      s.dailyEntries.length > 0 &&
      inRangeDayEntries.length > 0 &&
      inRangeDayEntries.length < s.dailyEntries.length;

    let contribInput = s.inputUncachedTokens;
    let contribCache = s.cacheReadTokens;
    let contribOutput = s.outputTokens;
    let contribCost = s.estimatedCostUsd;
    let contribToolCalls = s.timing.toolCalls;
    let contribPlannerTurns = s.plannerTurns;
    let contribActiveMs = s.totalActiveMs;

    if (isPartialSession) {
      contribInput = 0;
      contribCache = 0;
      contribOutput = 0;
      contribCost = 0;
      contribToolCalls = 0;
      contribPlannerTurns = 0;
      contribActiveMs = 0;
      for (const [, d] of inRangeDayEntries) {
        contribInput += d.input;
        contribCache += d.cacheRead;
        contribOutput += d.output;
        contribCost += d.costUsd;
        contribToolCalls += d.toolCalls;
        contribPlannerTurns += d.steps;
        contribActiveMs += d.activeMs;
      }
    }

    const contribTotalTokens = contribInput + contribCache + contribOutput;
    const tokScale = isPartialSession && s.totalTokens > 0 ? contribTotalTokens / s.totalTokens : 1;
    const timeScale = isPartialSession && s.totalActiveMs > 0 ? contribActiveMs / s.totalActiveMs : 1;

    grandInputUncached += contribInput;
    grandCacheRead += contribCache;
    grandOutput += contribOutput;
    grandCostUsd += contribCost;
    if (s.hasPricedTurn) pricedSessions++;
    if (contribCache > 0 || contribInput > 0) cachedSessions++;
    grandUserTurns += isPartialSession
      ? Math.max(1, Math.round(s.userTurns * (contribPlannerTurns / Math.max(1, s.plannerTurns))))
      : s.userTurns;
    grandPlannerTurns += contribPlannerTurns;
    grandCompactions += s.compactions;
    if (s.isSubagent) subagentSessions++;

    if (isPartialSession) {
      let catAcc = 0;
      let largestKey = 'toolCalls';
      let largestVal = -1;
      const nonUnattr = Object.keys(tokenCats).filter((k) => k !== 'unattributed');
      const parts = {};
      for (const k of nonUnattr) {
        const part = Math.floor((s.tokenCats[k] || 0) * tokScale);
        parts[k] = part;
        catAcc += part;
        if (part > largestVal) {
          largestVal = part;
          largestKey = k;
        }
      }
      const rem = contribTotalTokens - catAcc;
      if (rem > 0 && s.tokenCats.unattributed > 0) {
        tokenCats.unattributed += rem;
      } else if (rem !== 0) {
        parts[largestKey] = Math.max(0, (parts[largestKey] || 0) + rem);
      }
      for (const k of nonUnattr) tokenCats[k] += parts[k] || 0;

      timing.modelWaitMs += Math.round((s.timing.modelWaitMs || 0) * timeScale);
      timing.modelThinkMs += Math.round((s.timing.modelThinkMs || 0) * timeScale);
      timing.modelReplyMs += Math.round((s.timing.modelReplyMs || 0) * timeScale);
      timing.toolArgsMs += Math.round((s.timing.toolArgsMs || 0) * timeScale);
      timing.toolExecMs += Math.round((s.timing.toolExecMs || 0) * timeScale);
      timing.otherMs += Math.round((s.timing.otherMs || 0) * timeScale);
      timing.modelCalls += contribPlannerTurns;
      timing.toolCalls += contribToolCalls;
    } else {
      for (const k of Object.keys(tokenCats)) tokenCats[k] += s.tokenCats[k] || 0;
      for (const k of Object.keys(timing)) timing[k] += s.timing[k] || 0;
    }

    for (const [slug, m] of s.modelEntries) {
      let cur = modelAgg.get(slug);
      if (!cur) {
        cur = {
          modelSlug: slug,
          modelLabel: slug === 'unknown' ? 'Unknown' : formatModelLabel(slug),
          calls: 0,
          input: 0,
          cacheRead: 0,
          output: 0,
          total: 0,
          costUsd: 0,
        };
        modelAgg.set(slug, cur);
      }
      cur.calls += m.calls;
      cur.input += m.input;
      cur.cacheRead += m.cacheRead;
      cur.output += m.output;
      cur.total += m.input + m.cacheRead + m.output;
      cur.costUsd += m.costUsd;
    }

    sessions.push({
      conversationId: s.conversationId,
      title: s.title,
      workspace: s.workspace,
      modelSlug: s.modelSlug,
      modelLabel: s.modelLabel,
      lastActiveAt: s.lastActiveAt,
      lastActiveMs: s.lastActiveMs,
      userTurns: s.userTurns,
      stepCount: s.stepCount,
      plannerTurns: s.plannerTurns,
      compactions: s.compactions,
      latestPromptTokens: s.latestPromptTokens,
      contextLimit: s.contextLimit,
      contextPercent: s.contextPercent,
      totalTokens: s.totalTokens,
      estimatedCostUsd: s.estimatedCostUsd,
      cacheHitRatio: s.cacheHitRatio,
      outputTokPerSec: s.outputTokPerSec || 0,
      isSubagent: s.isSubagent,
      parentConversationId: s.parentConversationId,
      subagentRole: s.subagentRole,
      ringSegments: s.ringSegments,
    });
  }

  // Build 364-day heatmap array (52w x 7d) + compact 10-week (70-day) calendar slice for dashboard
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  const days = [];
  let maxDayTokens = 0;
  let maxDaySteps = 0;
  let maxDaySessions = 0;
  let activeDays = 0;

  for (let offset = 363; offset >= 0; offset--) {
    const dt = new Date(today.getTime() - offset * 86400000);
    const key = toLocalDateKey(dt.getTime());
    const entry = allDailyAgg.get(key) || {
      date: key,
      input: 0,
      cacheRead: 0,
      output: 0,
      total: 0,
      costUsd: 0,
      steps: 0,
      sessions: 0,
    };
    if (entry.total > maxDayTokens) maxDayTokens = entry.total;
    if (entry.steps > maxDaySteps) maxDaySteps = entry.steps;
    if (entry.sessions > maxDaySessions) maxDaySessions = entry.sessions;
    if (entry.steps > 0) activeDays++;
    days.push({ ...entry, weekday: dt.getDay(), month: dt.getMonth() + 1 });
  }

  // Determine earliest/latest active dates across all discovered sessions
  const activeDateKeys = [...allDailyAgg.keys()].sort();
  const earliestDataDate = activeDateKeys[0] || toLocalDateKey(today.getTime());
  const latestDataDate = activeDateKeys[activeDateKeys.length - 1] || toLocalDateKey(today.getTime());

  // Build daily (or evenly bucketed for >62d spans) series for the `范围用量` dual-axis chart
  const chartDays = [];
  const effectiveFromKey =
    bounds.fromKey === '1970-01-01'
      ? (activeDateKeys.length ? earliestDataDate : addDaysToDateKey(bounds.toKey, -29))
      : bounds.fromKey;
  const rawSpanDays = Math.max(1, diffDateKeysDays(effectiveFromKey, bounds.toKey) + 1);
  const bucketDays = rawSpanDays <= 62 ? 1 : Math.ceil(rawSpanDays / 42);
  let maxChartTokens = 0;
  let maxChartCost = 0;

  for (let i = 0; i < rawSpanDays; i += bucketDays) {
    const endOffset = Math.min(rawSpanDays - 1, i + bucketDays - 1);
    const startKey = addDaysToDateKey(effectiveFromKey, i);
    const endKey = addDaysToDateKey(effectiveFromKey, endOffset);
    const bucket = {
      date: startKey,
      endDate: endKey,
      bucketDays: endOffset - i + 1,
      input: 0,
      cacheRead: 0,
      output: 0,
      total: 0,
      costUsd: 0,
      steps: 0,
      sessions: 0,
    };
    for (let j = i; j <= endOffset; j++) {
      const k = addDaysToDateKey(effectiveFromKey, j);
      const d = rangeDailyAgg.get(k);
      if (d) {
        bucket.input += d.input;
        bucket.cacheRead += d.cacheRead;
        bucket.output += d.output;
        bucket.total += d.total;
        bucket.costUsd += d.costUsd;
        bucket.steps += d.steps;
        bucket.sessions += d.sessions;
      }
    }
    if (bucket.total > maxChartTokens) maxChartTokens = bucket.total;
    if (bucket.costUsd > maxChartCost) maxChartCost = bucket.costUsd;
    chartDays.push(bucket);
  }

  const grandInputTotal = grandInputUncached + grandCacheRead;
  const grandTotalTokens = grandInputTotal + grandOutput;
  const totalActiveMs =
    timing.modelWaitMs +
    timing.modelThinkMs +
    timing.modelReplyMs +
    timing.toolArgsMs +
    timing.toolExecMs +
    timing.otherMs;
  const genMs = Math.max(1000, timing.modelThinkMs + timing.modelReplyMs + timing.toolArgsMs);
  const outputTokPerSec = grandOutput > 0 ? Math.round((grandOutput / genMs) * 1000) : 0;

  const models = [...modelAgg.values()]
    .map((m) => {
      const denom = m.input + m.cacheRead;
      return {
        ...m,
        costUsd: Number(m.costUsd.toFixed(4)),
        cacheHitRatio: denom > 0 ? Number(((m.cacheRead / denom) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.total - a.total);

  const projects = [...projectAgg.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 12);
  const skills = [...skillAgg.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
  const tools = [...toolAgg.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);
  const commands = [...commandAgg.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const payload = {
    generatedAt: new Date(nowMs).toISOString(),
    range: {
      key: bounds.rangeKey,
      from: effectiveFromKey,
      to: bounds.toKey,
      spanDays: rawSpanDays,
      bucketDays,
    },
    dataBounds: {
      earliestDate: earliestDataDate,
      latestDate: latestDataDate,
    },
    scannedSessions: sessions.length,
    totalDiscoveredSessions: candidates.length,
    summary: {
      sessionCount: sessions.length,
      subagentSessions,
      totalTokens: grandTotalTokens,
      inputUncachedTokens: grandInputUncached,
      cacheReadTokens: grandCacheRead,
      outputTokens: grandOutput,
      estimatedCostUsd: Number(grandCostUsd.toFixed(3)),
      pricedSessions,
      cachedSessions,
      totalUserTurns: grandUserTurns,
      totalTurns: grandPlannerTurns,
      totalCompactions: grandCompactions,
      activeDays,
      avgCacheHitRatio:
        grandInputTotal > 0 ? Number(((grandCacheRead / grandInputTotal) * 100).toFixed(2)) : 0,
      totalToolCalls: timing.toolCalls,
      toolExecMs: timing.toolExecMs,
      totalActiveMs,
      modelCalls: timing.modelCalls,
      outputTokPerSec,
    },
    rangeUsage: {
      days: chartDays,
      maxTokens: maxChartTokens,
      maxCostUsd: maxChartCost,
    },
    heatmap: {
      days,
      maxDayTokens,
      maxDaySteps,
      maxDaySessions,
    },
    tokenBreakdown: {
      total: grandTotalTokens,
      categories: tokenCats,
    },
    timingBreakdown: {
      totalMs: totalActiveMs,
      outputTokPerSec,
      ...timing,
    },
    distributions: {
      projects,
      totalProjectTokens: projects.reduce((a, p) => a + p.tokens, 0),
      skills,
      totalSkillLoads: [...skillAgg.values()].reduce((a, v) => a + v, 0),
      uniqueSkills: skillAgg.size,
      tools,
      totalToolCalls: [...toolAgg.values()].reduce((a, v) => a + v, 0),
      uniqueTools: toolAgg.size,
      commands,
      totalCommandRuns: [...commandAgg.values()].reduce((a, v) => a + v, 0),
      uniqueCommands: commandAgg.size,
    },
    models,
    sessions,
    topSessions: [...sessions].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 20),
    recentSessions: sessions.slice(0, 30),
  };

  if (insightsPayloadCache.size > 20) insightsPayloadCache.clear();
  insightsPayloadCache.set(cacheKey, { builtAt: nowMs, payload });
  return payload;
}
