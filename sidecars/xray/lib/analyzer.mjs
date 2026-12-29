/**
 * Core read-only Conversation X-Ray analyzer.
 *
 * Combines:
 * 1. Official Antigravity SQLite DB (`conversations/<uuid>.db` -> `gen_metadata`,
 *    `executor_metadata`, `trajectory_metadata_blob`) in strict read-only WAL-safe mode.
 * 2. On-disk transcripts (`transcript_full.jsonl` / `transcript.jsonl`) for exact
 *    chronological turns, tool calls, compaction milestones, subagents, and trace swimlanes.
 * 3. Local customization audit (`Rules`, `Skills`, `MCP Schemas`, `Custom Agents`, `Artifacts`).
 *
 * Zero LLM calls. Zero prompt overhead. Zero host writes.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  formatModelLabel,
  loadConversationDbMeta,
  normalizeModelSlug,
  resolveConversationDbPath,
  resolveModelContextLimit,
  selectStepContexts,
  statOf,
} from './proto.mjs';
import {
  computeSquarifiedTreemap,
  normalizeDbBreakdown,
  normalizeTranscriptBreakdown,
} from './breakdown.mjs';
import {
  buildAllowedRoots,
  canonicalAllowedFile,
  estTextTokens,
  readCached,
  safeReaddir,
  safeRealpath,
  scanBrainArtifacts,
  scanCustomizations,
} from './customizations.mjs';
import { runHealthDiagnostics } from './diagnostics.mjs';
import { computeTurnSpeed, isMachineNextStep, summarizeSessionSpeed } from './telemetry.mjs';

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const UUID_FIND_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function findAppDataDirs(explicitAppData = '') {
  if (explicitAppData && existsSync(join(explicitAppData, 'brain'))) {
    return [explicitAppData];
  }
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((c) => existsSync(join(c, 'brain')));
}

export function resolveConversationAppData(convId, explicitAppData = '') {
  if (!convId || !ID_RE.test(convId)) return null;
  for (const appData of findAppDataDirs(explicitAppData)) {
    if (existsSync(join(appData, 'brain', convId))) return appData;
  }
  return null;
}

export function listRecentConversations(limit = 30, explicitAppData = '') {
  const seen = new Set();
  const list = [];
  for (const appData of findAppDataDirs(explicitAppData)) {
    const brainRoot = join(appData, 'brain');
    for (const id of safeReaddir(brainRoot)) {
      if (!ID_RE.test(id) || seen.has(id)) continue;
      const logsDir = join(brainRoot, id, '.system_generated', 'logs');
      const fullStat = statOf(join(logsDir, 'transcript_full.jsonl'));
      const compactStat = fullStat.size >= 0 ? fullStat : statOf(join(logsDir, 'transcript.jsonl'));
      if (compactStat.size < 0) continue;
      seen.add(id);
      list.push({ id, appData, mtime: compactStat.mtime, size: compactStat.size });
    }
  }
  list.sort((a, b) => b.mtime - a.mtime);
  return list.slice(0, limit);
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

function estStepTokens(step) {
  if (!step || typeof step !== 'object') return 0;
  let tok = 0;
  if (typeof step.content === 'string' && step.content) tok += estTextTokens(step.content);
  if (Array.isArray(step.media)) tok += step.media.length * 258;
  return tok + 6;
}

export function parseTranscriptSteps(rawText) {
  const steps = [];
  if (!rawText) return steps;
  for (const line of rawText.split('\n')) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line);
      if (s && typeof s === 'object') steps.push(s);
    } catch {
      // skip torn trailing JSONL line while streaming
    }
  }
  return steps;
}

function splitPlannerOutput(step, totalOut) {
  if (!totalOut || totalOut <= 0) return { replies: 0, thinking: 0, toolArgs: 0 };
  const replyChars = typeof step.content === 'string' ? step.content.length : 0;
  const thinkChars = typeof step.thinking === 'string' ? step.thinking.length : 0;
  const tcChars =
    Array.isArray(step.tool_calls) && step.tool_calls.length ? JSON.stringify(step.tool_calls).length : 0;
  const sum = replyChars + thinkChars + tcChars;
  if (sum <= 0) return { replies: totalOut, thinking: 0, toolArgs: 0 };
  const thinking = Math.round((totalOut * thinkChars) / sum);
  const toolArgs = Math.round((totalOut * tcChars) / sum);
  const replies = Math.max(0, totalOut - thinking - toolArgs);
  return { replies, thinking, toolArgs };
}

function describeToolCallShort(tc) {
  const name = tc?.name || '';
  if (!name) return { label: 'tool', targetPath: null };
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const pathVal = unquote(args.Path || args.AbsolutePath || args.TargetFile || '');
  if (pathVal) return { label: `${name} (${basename(pathVal)})`, targetPath: pathVal };
  const summary = unquote(args.toolSummary || args.toolAction || '');
  if (summary) return { label: `${name}: ${summary}`, targetPath: null };
  if (name === 'run_command' && args.CommandLine) {
    const cmd = unquote(args.CommandLine).replace(/\s+/g, ' ').slice(0, 56);
    return { label: `run_command: ${cmd}`, targetPath: null };
  }
  if (name === 'invoke_subagent' && args.TypeName) {
    const role = unquote(args.Role || '');
    return { label: `subagent: ${unquote(args.TypeName)}${role ? ` (${role})` : ''}`, targetPath: null };
  }
  if (name === 'call_mcp_tool' && args.ServerName && args.ToolName) {
    return { label: `mcp: ${unquote(args.ServerName)}/${unquote(args.ToolName)}`, targetPath: null };
  }
  return { label: name, targetPath: null };
}

function reconcileActiveBuckets(buckets, targetTotal) {
  const keys = Object.keys(buckets);
  for (const k of keys) buckets[k] = Math.max(0, Math.round(buckets[k]));
  const current = keys.reduce((acc, k) => acc + buckets[k], 0);
  const diff = targetTotal - current;
  if (diff === 0) return buckets;

  if (diff > 0) {
    buckets.systemPrompt += diff;
    return buckets;
  }
  let remaining = -diff;
  const order = [
    'agentThinking',
    'toolCallOutputs',
    'agentReplies',
    'systemPrompt',
    'userMessages',
    'toolCallArgs',
    'systemTools',
    'systemMessages',
    'checkpointBuffer',
  ];
  for (const k of order) {
    if (remaining <= 0) break;
    const take = Math.min(buckets[k], remaining);
    buckets[k] -= take;
    remaining -= take;
  }
  return buckets;
}

function summarizeSubagent(appData, convId) {
  const logDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const tPath = existsSync(join(logDir, 'transcript_full.jsonl'))
    ? join(logDir, 'transcript_full.jsonl')
    : join(logDir, 'transcript.jsonl');
  const { text, mtime } = readCached(tPath, 16 * 1024 * 1024);
  const dbPath = resolveConversationDbPath(appData, convId);
  const dbMeta = dbPath ? loadConversationDbMeta(dbPath) : null;

  let steps = 0;
  let lastPrompt = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalOut = 0;
  let status = 'DONE';
  let model = dbMeta?.modelSlug || '';
  let lastAt = null;

  if (text) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line);
        steps++;
        if (s.status) status = s.status;
        if (s.created_at) lastAt = s.created_at;
        if (s.type === 'PLANNER_RESPONSE') {
          if (s.model) model = s.model;
          const inp = s.input_tokens || 0;
          const cache = s.cache_read_tokens || 0;
          const p = inp + cache;
          if (p > 0) {
            lastPrompt = p;
            totalInput += p;
            totalCached += cache;
          }
          totalOut += s.output_tokens || 0;
        }
      } catch {
        // skip torn line
      }
    }
  }

  if (!text && !dbMeta?.trajectoryMeta) return null;
  return {
    steps,
    promptTokens: lastPrompt,
    totalInputTokens: totalInput,
    totalCachedTokens: totalCached,
    outputTokens: totalOut,
    cacheHitRatio: totalInput > 0 ? Number(((totalCached / totalInput) * 100).toFixed(1)) : 0,
    status,
    modelSlug: normalizeModelSlug(model),
    modelLabel: model ? formatModelLabel(model) : '',
    mtime,
    lastAt,
    trajectoryMeta: dbMeta?.trajectoryMeta || null,
  };
}

function extractUserPreview(content) {
  if (!content || typeof content !== 'string') return '';
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const raw = m ? m[1] : content;
  return raw.replace(/\s+/g, ' ').trim().slice(0, 140);
}

function parseIsoMs(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function extractDurationFromGenericContent(content) {
  if (!content || typeof content !== 'string') return 0;
  const mStart = content.match(/Created At:\s*([^\n]+)/);
  const mEnd = content.match(/Completed At:\s*([^\n]+)/);
  if (!mStart || !mEnd) return 0;
  const a = Date.parse(mStart[1].trim());
  const b = Date.parse(mEnd[1].trim());
  if (Number.isFinite(a) && Number.isFinite(b) && b >= a) return b - a;
  return 0;
}

function computeGroupDiffs(curGroups, prevGroups) {
  if (!Array.isArray(curGroups) || curGroups.length === 0) return [];
  const prevMap = new Map();
  if (Array.isArray(prevGroups)) {
    for (const g of prevGroups) prevMap.set(g.label, g.tokens || 0);
  }
  const seen = new Set();
  const diffs = [];
  for (const g of curGroups) {
    seen.add(g.label);
    const prev = prevMap.get(g.label) || 0;
    const cur = g.tokens || 0;
    diffs.push({ label: g.label, tokens: cur, delta: cur - prev });
  }
  if (Array.isArray(prevGroups)) {
    for (const g of prevGroups) {
      if (seen.has(g.label)) continue;
      diffs.push({ label: g.label, tokens: 0, delta: -(g.tokens || 0) });
    }
  }
  diffs.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || b.tokens - a.tokens);
  return diffs;
}

/**
 * Full read-only conversation analysis returning all data for the 6 Context X-Ray tabs.
 */
export async function analyzeConversation(appData, convId, options = {}) {
  const workspaceUris = Array.isArray(options.workspaceUris) ? options.workspaceUris : [];
  if (!appData || !convId || !ID_RE.test(convId)) {
    return { conversationId: convId || null, found: false };
  }

  const dbPath = resolveConversationDbPath(appData, convId);
  const dbMeta = dbPath ? loadConversationDbMeta(dbPath) : loadConversationDbMeta(null);

  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const fullStat = statOf(fullPath);
  const compactStat = statOf(compactPath);
  const hasFull = fullStat.isFile && fullStat.size >= 0;
  const hasCompact = compactStat.isFile && compactStat.size >= 0;
  const activeTranscriptPath = hasFull ? fullPath : compactPath;

  let steps = [];
  if (hasFull) {
    const fullFile = readCached(fullPath, 128 * 1024 * 1024);
    steps = parseTranscriptSteps(fullFile.text || '');
    if (hasCompact && compactStat.mtime > fullStat.mtime) {
      const compactFile = readCached(compactPath, 128 * 1024 * 1024);
      const compactSteps = parseTranscriptSteps(compactFile.text || '');
      if (compactSteps.length > steps.length) {
        steps = steps.concat(compactSteps.slice(steps.length));
      }
    }
  } else if (hasCompact) {
    const compactFile = readCached(compactPath, 128 * 1024 * 1024);
    steps = parseTranscriptSteps(compactFile.text || '');
  }

  if (!hasFull && !hasCompact && !existsSync(join(appData, 'brain', convId)) && !dbMeta.latestContext) {
    return { conversationId: convId, found: false };
  }

  // Model detection: DB -> transcript -> fallback
  let transcriptModel = '';
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === 'PLANNER_RESPONSE' && steps[i].model) {
      transcriptModel = steps[i].model;
      break;
    }
  }
  const rawModelSlug = dbMeta.modelSlug || transcriptModel || '';
  const modelInfo = resolveModelContextLimit(
    rawModelSlug,
    dbMeta.agyMaxTokenLimit,
    dbMeta.latestContext?.maxTokens || 0
  );
  const explicitLimit = Number(options.contextLimit);
  const contextLimit =
    Number.isFinite(explicitLimit) && explicitLimit > 0 ? explicitLimit : modelInfo.contextLimit;

  const transcriptMtime = Math.max(fullStat.mtime || 0, compactStat.mtime || 0);
  const transcriptSize = Math.max(0, fullStat.size) + Math.max(0, compactStat.size);

  // Scan steps for turns, checkpoints, compactions, and stepBrowser
  const plannerIndices = [];
  const checkpoints = [];
  const turnsHistory = [];
  const stepBrowser = [];
  let lastCompactionStepIdx = -1;
  let lastCheckpointSummaryTokens = 0;
  let sawExplicitCheckpointSinceLastPlanner = false;
  let lastPlannerIdxSoFar = -1;
  let prevDbGroupsForDiff = null;
  let firstUserPrompt = '';

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'USER_INPUT' && !firstUserPrompt) {
      firstUserPrompt = extractUserPreview(s.content);
    }

    if (s.type === 'CHECKPOINT') {
      const cpPrompt = (s.input_tokens || 0) + (s.cache_read_tokens || 0);
      let prevPlannerTotal = 0;
      if (lastPlannerIdxSoFar >= 0) {
        const ps = steps[lastPlannerIdxSoFar];
        prevPlannerTotal = (ps.input_tokens || 0) + (ps.cache_read_tokens || 0) + (ps.output_tokens || 0);
      }
      const beforeTokens = cpPrompt > 0 ? cpPrompt : prevPlannerTotal;
      const summaryTokens = s.output_tokens && s.output_tokens > 0 ? s.output_tokens : estStepTokens(s);

      let afterTokens = null;
      for (let look = i + 1; look < steps.length; look++) {
        const ns = steps[look];
        if (ns.type === 'CHECKPOINT') break;
        if (ns.type === 'PLANNER_RESPONSE') {
          const np = (ns.input_tokens || 0) + (ns.cache_read_tokens || 0);
          if (np > 0) {
            afterTokens = np;
            break;
          }
        }
      }

      checkpoints.push({
        stepIndex: s.step_index ?? i,
        kind: 'explicit',
        beforeTokens,
        afterTokens,
        savedTokens: afterTokens != null ? Math.max(0, beforeTokens - afterTokens) : 0,
        summaryTokens,
        createdAt: s.created_at || null,
      });
      lastCompactionStepIdx = i;
      lastCheckpointSummaryTokens = summaryTokens;
      sawExplicitCheckpointSinceLastPlanner = true;
    } else if (s.type === 'PLANNER_RESPONSE') {
      const stepIdx = s.step_index ?? i;
      const dbStep = dbMeta.stepMetaMap.get(stepIdx);
      const inp = s.input_tokens || dbStep?.usage?.inputTokens || 0;
      const cache = s.cache_read_tokens || dbStep?.usage?.cacheReadTokens || 0;
      const promptTokens = inp + cache;
      const outputTokens = s.output_tokens || dbStep?.usage?.outputTokens || 0;

      if (promptTokens > 0 || dbStep?.context) {
        const effectivePrompt = promptTokens > 0 ? promptTokens : (dbStep?.context?.usedTokens || 0);
        let implicitDrop = false;
        let prevPrompt = 0;
        if (plannerIndices.length > 0) {
          const prevS = steps[plannerIndices[plannerIndices.length - 1]];
          prevPrompt = (prevS.input_tokens || 0) + (prevS.cache_read_tokens || 0);
          const drop = prevPrompt - effectivePrompt;
          if (!sawExplicitCheckpointSinceLastPlanner && drop > Math.max(5000, prevPrompt * 0.12)) {
            implicitDrop = true;
            lastCompactionStepIdx = i - 1;
            lastCheckpointSummaryTokens = 0;
            checkpoints.push({
              stepIndex: stepIdx,
              kind: 'implicit',
              beforeTokens: prevPrompt,
              afterTokens: effectivePrompt,
              savedTokens: drop,
              summaryTokens: 0,
              createdAt: s.created_at || null,
            });
          }
        }

        const deltaTokens = plannerIndices.length > 0 ? effectivePrompt - prevPrompt : effectivePrompt;
        const compacted = sawExplicitCheckpointSinceLastPlanner || implicitDrop;
        const sp = splitPlannerOutput(s, outputTokens);
        const thinkingTokens = dbStep?.usage?.thinkingTokens || sp.thinking;
        const replyTokens = dbStep?.usage?.responseTokens || sp.replies;
        const cacheHitRatio = effectivePrompt > 0 ? Number(((cache / effectivePrompt) * 100).toFixed(1)) : 0;
        const toolCallsSummary = (Array.isArray(s.tool_calls) ? s.tool_calls : []).map((tc) => {
          const info = describeToolCallShort(tc);
          return { name: tc?.name || 'tool', label: info.label, targetPath: info.targetPath };
        });

        const dbGroups = dbStep?.context?.groups || null;
        const groupDiffs = dbGroups ? computeGroupDiffs(dbGroups, prevDbGroupsForDiff) : [];
        if (dbGroups) prevDbGroupsForDiff = dbGroups;

        const stepModelSlug = normalizeModelSlug(dbStep?.modelSlug || s.model || rawModelSlug);
        const curMs = parseIsoMs(s.created_at);
        const nextStep = i + 1 < steps.length ? steps[i + 1] : null;
        const nextMs = isMachineNextStep(nextStep) ? parseIsoMs(nextStep.created_at) : 0;
        const forwardSec = curMs > 0 && nextMs > curMs ? (nextMs - curMs) / 1000 : 0;
        const tailSec =
          i === steps.length - 1 && curMs > 0 && transcriptMtime > curMs
            ? (transcriptMtime - curMs) / 1000
            : 0;
        const turnSpeed = computeTurnSpeed({
          outputTokens,
          ttftSec: dbStep?.ttftSec || 0,
          streamSec: dbStep?.streamSec || 0,
          forwardSec,
          tailSec,
        });
        plannerIndices.push(i);
        lastPlannerIdxSoFar = i;

        const entry = {
          turnSeq: plannerIndices.length,
          stepIndex: stepIdx,
          createdAt: s.created_at || null,
          modelSlug: stepModelSlug,
          modelLabel: dbStep?.modelLabel || formatModelLabel(stepModelSlug),
          promptTokens: effectivePrompt,
          uncachedTokens: inp,
          cachedTokens: cache,
          outputTokens,
          thinkingTokens,
          replyTokens,
          toolArgTokens: sp.toolArgs,
          deltaTokens,
          cacheHitRatio,
          compacted,
          ttftSec: turnSpeed.ttftSec,
          streamSec: dbStep?.streamSec || 0,
          genSec: turnSpeed.genSec,
          tokPerSec: turnSpeed.tokPerSec,
          speedSource: turnSpeed.speedSource,
          toolCalls: toolCallsSummary,
          hasDbBreakdown: Boolean(dbGroups),
          dbGroups: dbGroups
            ? dbGroups.map((g) => ({
                label: g.label,
                tokens: g.tokens,
                childrenCount: g.children?.length || 0,
                topChildren: (g.children || []).slice(0, 12),
              }))
            : [],
          groupDiffs,
        };
        turnsHistory.push({
          turnSeq: entry.turnSeq,
          stepIndex: entry.stepIndex,
          promptTokens: entry.promptTokens,
          uncachedTokens: entry.uncachedTokens,
          cachedTokens: entry.cachedTokens,
          outputTokens: entry.outputTokens,
          thinkingTokens: entry.thinkingTokens,
          deltaTokens: entry.deltaTokens,
          cacheHitRatio: entry.cacheHitRatio,
          tokPerSec: entry.tokPerSec,
          ttftSec: entry.ttftSec,
          createdAt: entry.createdAt,
          compacted: entry.compacted,
        });
        stepBrowser.push(entry);
        sawExplicitCheckpointSinceLastPlanner = false;
      }
    }
  }

  // Active-window read_file paths (post-compaction) and spawned subagents
  const readFileRealPaths = new Set();
  const spawnedSubagents = [];
  const seenSubIds = new Set();

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type !== 'PLANNER_RESPONSE' || !Array.isArray(s.tool_calls)) continue;
    const inActiveWindow = i > lastCompactionStepIdx;
    for (let tIdx = 0; tIdx < s.tool_calls.length; tIdx++) {
      const tc = s.tool_calls[tIdx];
      const name = tc?.name || '';
      const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
      if (inActiveWindow && (name === 'read_file' || name === 'view_file')) {
        const p = unquote(args.Path || args.AbsolutePath || '');
        const real = p ? safeRealpath(p) : null;
        if (real) readFileRealPaths.add(real);
      }
      if (name === 'invoke_subagent') {
        const resultStep = steps[i + 1 + tIdx];
        const resultText = typeof resultStep?.content === 'string' ? resultStep.content : '';
        const matches = resultText.match(UUID_FIND_RE) || [];
        const subId = matches[0] || null;
        if (!subId || !seenSubIds.has(subId)) {
          if (subId) seenSubIds.add(subId);
          const stats = subId ? summarizeSubagent(appData, subId) : null;
          spawnedSubagents.push({
            typeName: unquote(args.TypeName || stats?.trajectoryMeta?.subagentType || 'subagent'),
            role: unquote(args.Role || stats?.trajectoryMeta?.subagentRole || ''),
            model: unquote(args.Model || 'inherit'),
            conversationId: subId,
            parentStepIndex: s.step_index ?? i,
            createdAt: s.created_at || null,
            stats,
          });
        }
      }
    }
  }

  const customizations = await scanCustomizations(appData, workspaceUris, readFileRealPaths, {
    configDir: options.configDir,
    skipLs: options.skipLs,
  });
  const artifacts = scanBrainArtifacts(appData, convId);

  // Transcript bucket accounting (always computed: powers Heavy Tool Calls + fallback breakdown)
  const firstPrompt = plannerIndices.length
    ? (steps[plannerIndices[0]].input_tokens || 0) + (steps[plannerIndices[0]].cache_read_tokens || 0)
    : 0;

  let preFirstUserEst = 0;
  let preFirstSysEst = 0;
  const preLimit = plannerIndices.length ? plannerIndices[0] : steps.length;
  for (let i = 0; i < preLimit; i++) {
    const st = steps[i];
    const tok = estStepTokens(st);
    if (st.type === 'USER_INPUT') preFirstUserEst += tok;
    else preFirstSysEst += tok;
  }

  const preStepsRaw = preFirstUserEst + preFirstSysEst;
  const preStepsClamped = firstPrompt > 0 ? Math.min(preStepsRaw, Math.floor(firstPrompt * 0.85)) : preStepsRaw;
  const preScale = preStepsRaw > 0 ? preStepsClamped / preStepsRaw : 1;
  const firstUserTokens = Math.round(preFirstUserEst * preScale);
  const firstSysMsgTokens = Math.max(0, preStepsClamped - firstUserTokens);
  const rawFixedBaseline = firstPrompt > 0 ? Math.max(0, firstPrompt - preStepsClamped) : 0;

  let rulesBase = customizations.activeRulesTokens;
  let skillsBase = customizations.activeSkillsIndexTokens;
  let mcpActiveBase = customizations.mcpActiveManifestTokens;
  let mcpInstBase = customizations.mcpInstructionsTokens;
  let agentsBase = customizations.customAgentsTokens;

  const rawCustomSum = rulesBase + skillsBase + mcpActiveBase + mcpInstBase + agentsBase;
  if (rawFixedBaseline > 0 && rawCustomSum > rawFixedBaseline * 0.78) {
    const f = (rawFixedBaseline * 0.78) / rawCustomSum;
    rulesBase = Math.round(rulesBase * f);
    skillsBase = Math.round(skillsBase * f);
    mcpActiveBase = Math.round(mcpActiveBase * f);
    mcpInstBase = Math.round(mcpInstBase * f);
    agentsBase = Math.round(agentsBase * f);
  }
  const scaledCustomSum = rulesBase + skillsBase + mcpActiveBase + mcpInstBase + agentsBase;

  let systemToolsBase = 0;
  let systemPromptBase = 0;
  if (rawFixedBaseline > 0) {
    const sysCore = Math.max(0, rawFixedBaseline - scaledCustomSum);
    systemToolsBase = Math.min(9500, Math.round(sysCore * 0.42));
    systemPromptBase = Math.max(0, sysCore - systemToolsBase);
  } else {
    systemToolsBase = 4800;
    systemPromptBase = 5200;
  }

  const buckets = {
    userMessages: 0,
    agentReplies: 0,
    agentThinking: 0,
    toolCallArgs: 0,
    toolCallOutputs: 0,
    mcpTools: mcpActiveBase,
    mcpInstructions: mcpInstBase,
    systemTools: systemToolsBase,
    systemPrompt: systemPromptBase,
    rulesFiles: rulesBase,
    skillsIndex: skillsBase,
    customAgents: agentsBase,
    systemMessages: 0,
    checkpointBuffer: 0,
  };

  const heavyToolCalls = [];
  let cumulativeInputTokens = 0;
  let cumulativeCachedTokens = 0;
  let cumulativeOutputTokens = 0;
  for (const idx of plannerIndices) {
    cumulativeInputTokens += (steps[idx].input_tokens || 0) + (steps[idx].cache_read_tokens || 0);
    cumulativeCachedTokens += steps[idx].cache_read_tokens || 0;
    cumulativeOutputTokens += steps[idx].output_tokens || 0;
  }

  const fixedKeys = [
    'rulesFiles',
    'skillsIndex',
    'mcpTools',
    'mcpInstructions',
    'customAgents',
    'systemTools',
    'systemPrompt',
  ];
  const fixedBaselineSum = fixedKeys.reduce((acc, k) => acc + buckets[k], 0);
  for (const cp of checkpoints) {
    if (cp.afterTokens == null) {
      cp.afterTokens = fixedBaselineSum + cp.summaryTokens;
      cp.savedTokens = Math.max(0, cp.beforeTokens - cp.afterTokens);
    }
  }

  const lastPlannerIdx = plannerIndices.length ? plannerIndices[plannerIndices.length - 1] : -1;
  const justCompactedPendingPlanner = lastCompactionStepIdx > lastPlannerIdx;

  function attributeRawStep(st, tok, heavyCtx) {
    if (st.type === 'USER_INPUT') {
      buckets.userMessages += tok;
    } else if (st.source === 'SYSTEM' || st.type === 'SYSTEM_MESSAGE' || st.type === 'CHECKPOINT') {
      buckets.systemMessages += tok;
    } else if (st.type === 'GENERIC') {
      buckets.toolCallOutputs += tok;
      if (heavyCtx && tok > 0) {
        const tc = heavyCtx.calls[heavyCtx.offset.value];
        heavyCtx.offset.value += 1;
        if (tc) {
          const info = describeToolCallShort(tc);
          const realTarget = info.targetPath ? safeRealpath(info.targetPath) : null;
          heavyToolCalls.push({
            stepIndex: heavyCtx.stepIndex,
            toolName: tc.name || 'tool',
            label: info.label,
            path: realTarget,
            tokens: tok,
            truncated: Array.isArray(st.truncated_fields) && st.truncated_fields.length > 0,
          });
        }
      }
    } else {
      buckets.systemMessages += tok;
    }
  }

  let latestCacheStats = null;

  if (justCompactedPendingPlanner) {
    buckets.checkpointBuffer = lastCheckpointSummaryTokens;
    for (let j = lastCompactionStepIdx + 1; j < steps.length; j++) {
      attributeRawStep(steps[j], estStepTokens(steps[j]), null);
    }
    const livePostCompact = Object.values(buckets).reduce((a, b) => a + b, 0);
    latestCacheStats = {
      lastPromptTokens: livePostCompact,
      sinceLastCacheTokens: livePostCompact,
      cachedTokens: 0,
      cacheHitRatio: 0,
      lastOutputTokens: 0,
    };
  } else if (plannerIndices.length === 0) {
    buckets.userMessages = preFirstUserEst;
    buckets.systemMessages = preFirstSysEst;
  } else {
    const anchorPos =
      lastCompactionStepIdx >= 0 ? plannerIndices.findIndex((pIdx) => pIdx > lastCompactionStepIdx) : 0;
    const safeAnchorPos = anchorPos >= 0 ? anchorPos : 0;
    const anchorStepIdx = plannerIndices[safeAnchorPos];
    const anchorPrompt =
      (steps[anchorStepIdx].input_tokens || 0) + (steps[anchorStepIdx].cache_read_tokens || 0);

    if (lastCompactionStepIdx < 0) {
      buckets.userMessages = firstUserTokens;
      buckets.systemMessages = firstSysMsgTokens;
    } else {
      if (fixedBaselineSum > anchorPrompt * 0.85) {
        const sc = (anchorPrompt * 0.85) / fixedBaselineSum;
        for (const k of fixedKeys) buckets[k] = Math.round(buckets[k] * sc);
      }
      const adjustedFixed = fixedKeys.reduce((acc, k) => acc + buckets[k], 0);
      const availablePostFixed = Math.max(0, anchorPrompt - adjustedFixed);
      const postCpSteps = [];
      let postCpEstSum = 0;
      for (let j = lastCompactionStepIdx + 1; j < anchorStepIdx; j++) {
        const est = estStepTokens(steps[j]);
        postCpSteps.push({ step: steps[j], est });
        postCpEstSum += est;
      }
      const cpBufWeight =
        lastCheckpointSummaryTokens > 0
          ? lastCheckpointSummaryTokens
          : Math.max(0, availablePostFixed - postCpEstSum);
      const totalWeight = cpBufWeight + postCpEstSum;
      let allocatedPostCp = 0;
      if (postCpSteps.length > 0 && availablePostFixed > 0) {
        for (const item of postCpSteps) {
          const rawTok =
            totalWeight <= availablePostFixed
              ? Math.round(item.est)
              : totalWeight > 0
                ? Math.round((availablePostFixed * item.est) / totalWeight)
                : 0;
          const tok = Math.min(rawTok, Math.max(0, availablePostFixed - allocatedPostCp));
          allocatedPostCp += tok;
          attributeRawStep(item.step, tok, null);
        }
      }
      buckets.checkpointBuffer = Math.max(0, availablePostFixed - allocatedPostCp);
    }

    for (let k = safeAnchorPos + 1; k < plannerIndices.length; k++) {
      const prevIdx = plannerIndices[k - 1];
      const curIdx = plannerIndices[k];
      const prevStep = steps[prevIdx];
      const curStep = steps[curIdx];
      const prevPrompt = (prevStep.input_tokens || 0) + (prevStep.cache_read_tokens || 0);
      const curPrompt = (curStep.input_tokens || 0) + (curStep.cache_read_tokens || 0);
      const delta = curPrompt - prevPrompt;
      const prevOut = prevStep.output_tokens || 0;

      const intervening = [];
      let estInterveningSum = 0;
      for (let j = prevIdx + 1; j < curIdx; j++) {
        const est = estStepTokens(steps[j]);
        intervening.push({ step: steps[j], est });
        estInterveningSum += est;
      }

      let actualPrevOut = 0;
      let actualIntervening = 0;
      if (delta >= prevOut) {
        actualPrevOut = prevOut;
        actualIntervening = delta - prevOut;
      } else if (delta >= 0) {
        actualIntervening = Math.min(delta, estInterveningSum);
        actualPrevOut = Math.max(0, delta - actualIntervening);
      } else {
        actualIntervening = estInterveningSum;
        let remPrune = estInterveningSum - delta;
        const takeThink = Math.min(buckets.agentThinking, remPrune);
        buckets.agentThinking -= takeThink;
        remPrune -= takeThink;
        if (remPrune > 0) {
          const takeReplies = Math.min(buckets.agentReplies, remPrune);
          buckets.agentReplies -= takeReplies;
        }
      }

      if (actualPrevOut > 0) {
        const sp = splitPlannerOutput(prevStep, actualPrevOut);
        buckets.agentReplies += sp.replies;
        buckets.agentThinking += sp.thinking;
        buckets.toolCallArgs += sp.toolArgs;
      }

      if (actualIntervening > 0 && intervening.length > 0) {
        const prevCalls = Array.isArray(prevStep.tool_calls) ? prevStep.tool_calls : [];
        const batchOffset = { value: 0 };
        let allocated = 0;
        for (let m = 0; m < intervening.length; m++) {
          const item = intervening[m];
          const tok =
            m === intervening.length - 1
              ? Math.max(0, actualIntervening - allocated)
              : estInterveningSum > 0
                ? Math.round((actualIntervening * item.est) / estInterveningSum)
                : Math.round(actualIntervening / intervening.length);
          allocated += tok;
          attributeRawStep(item.step, tok, {
            calls: prevCalls,
            offset: batchOffset,
            stepIndex: prevStep.step_index ?? prevIdx,
          });
        }
      }
    }

    const lastIdx = plannerIndices[plannerIndices.length - 1];
    const lastStep = steps[lastIdx];
    const lastPrompt = (lastStep.input_tokens || 0) + (lastStep.cache_read_tokens || 0);
    const lastOut = lastStep.output_tokens || 0;
    const spLast = splitPlannerOutput(lastStep, lastOut);
    buckets.agentReplies += spLast.replies;
    buckets.agentThinking += spLast.thinking;
    buckets.toolCallArgs += spLast.toolArgs;

    let trailingTokens = 0;
    const lastCalls = Array.isArray(lastStep.tool_calls) ? lastStep.tool_calls : [];
    const trailingOffset = { value: 0 };
    for (let j = lastIdx + 1; j < steps.length; j++) {
      const tok = estStepTokens(steps[j]);
      trailingTokens += tok;
      attributeRawStep(steps[j], tok, {
        calls: lastCalls,
        offset: trailingOffset,
        stepIndex: lastStep.step_index ?? lastIdx,
      });
    }

    reconcileActiveBuckets(buckets, lastPrompt + lastOut + trailingTokens);
  }

  heavyToolCalls.sort((a, b) => b.tokens - a.tokens);
  const totalToolCalls = heavyToolCalls.length;
  const topToolCalls = heavyToolCalls.slice(0, 25);

  // Build authoritative breakdown: DB gen_metadata first, smooth fallback to transcript buckets
  const dbBreakdown = normalizeDbBreakdown(dbMeta.latestContext, contextLimit);
  const transcriptBreakdown = normalizeTranscriptBreakdown(buckets, contextLimit, {
    heavyToolCalls: topToolCalls,
    mcpServers: customizations.mcpServers,
    rules: customizations.rules,
    skills: customizations.skills,
    customAgents: customizations.customAgents,
  });

  const primaryBreakdown = dbBreakdown || transcriptBreakdown;
  const usedTokens =
    dbBreakdown && dbBreakdown.usedTokens > 0
      ? dbBreakdown.usedTokens
      : Object.values(buckets).reduce((a, b) => a + b, 0);
  let effectiveLimit = dbBreakdown?.maxTokens || contextLimit;
  let effectiveLimitSource = dbBreakdown?.maxTokens ? 'host_db' : modelInfo.limitSource;
  // If using a heuristic default cap (DB unavailable) and real observed prompt already exceeds it,
  // step up toward the model's real window instead of falsely showing 100%.
  if (effectiveLimitSource === 'antigravity-default' && usedTokens > effectiveLimit) {
    const modelMax = modelInfo.modelMaxTokens || 1048576;
    if (usedTokens <= 512000 && modelMax >= 512000) {
      effectiveLimit = 512000;
    } else if (usedTokens <= modelMax) {
      effectiveLimit = modelMax;
    } else {
      effectiveLimit = Math.ceil(usedTokens / 65536) * 65536;
    }
    effectiveLimitSource = 'inferred-from-usage';
  }
  const freeTokens = Math.max(0, effectiveLimit - usedTokens);
  const usedPercent = effectiveLimit > 0 ? Math.min(100, (usedTokens / effectiveLimit) * 100) : 0;

  // Recompute pctOfLimit on breakdown groups if effectiveLimit stepped up
  if (effectiveLimit !== primaryBreakdown.maxTokens) {
    primaryBreakdown.maxTokens = effectiveLimit;
    for (const g of primaryBreakdown.groups) {
      g.pctOfLimit = Number(((g.tokens / effectiveLimit) * 100).toFixed(2));
    }
  }

  // Squarified treemap over primary breakdown groups + free space (optional)
  const treemapRects = computeSquarifiedTreemap(
    primaryBreakdown.groups.map((g) => ({
      key: g.key,
      labelZh: g.labelZh,
      labelEn: g.labelEn,
      colorVar: g.colorVar,
      tokens: g.tokens,
      pctOfLimit: g.pctOfLimit,
      childrenCount: g.children.length,
    })),
    100,
    100
  );

  // Execution Trace swimlanes (last 140 chronological steps)
  const traceSliceStart = Math.max(0, steps.length - 140);
  const executionTrace = [];
  let activeCallsQueue = [];
  let activeCallsCursor = 0;

  for (let i = traceSliceStart; i < steps.length; i++) {
    const st = steps[i];
    const stepIndex = st.step_index ?? i;
    const prevMs = i > 0 ? parseIsoMs(steps[i - 1]?.created_at) : 0;
    const curMs = parseIsoMs(st.created_at);
    let lane = 'system';
    let label = st.type || 'STEP';
    let tokens = estStepTokens(st);
    let durationMs = curMs > 0 && prevMs > 0 && curMs >= prevMs ? curMs - prevMs : 0;
    let isError = st.status === 'ERROR' || st.status === 'FAILED';
    let preview = '';

    if (st.type === 'USER_INPUT') {
      lane = 'user';
      label = 'USER_INPUT';
      preview = extractUserPreview(st.content);
      activeCallsQueue = [];
      activeCallsCursor = 0;
    } else if (st.type === 'CHECKPOINT') {
      lane = 'compaction';
      label = 'CHECKPOINT (Compaction)';
      tokens = st.output_tokens || tokens;
      preview = 'Context checkpoint / compaction boundary';
    } else if (st.type === 'PLANNER_RESPONSE') {
      lane = 'planner';
      const calls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
      activeCallsQueue = calls;
      activeCallsCursor = 0;
      const hasSub = calls.some((c) => c?.name === 'invoke_subagent');
      label = calls.length
        ? `PLANNER → ${calls.map((c) => c.name).slice(0, 3).join(', ')}${calls.length > 3 ? ` +${calls.length - 3}` : ''}`
        : 'PLANNER_RESPONSE';
      if (hasSub) lane = 'subagent';
      tokens = (st.output_tokens || 0) || tokens;
      preview = typeof st.thinking === 'string' && st.thinking
        ? st.thinking.replace(/\s+/g, ' ').slice(0, 120)
        : (typeof st.content === 'string' ? st.content.replace(/\s+/g, ' ').slice(0, 120) : '');
    } else if (st.type === 'GENERIC') {
      const matchedCall = activeCallsQueue[activeCallsCursor++];
      const info = matchedCall ? describeToolCallShort(matchedCall) : { label: 'TOOL_RESULT' };
      lane = matchedCall?.name === 'invoke_subagent' ? 'subagent' : 'tool';
      label = info.label;
      const parsedDur = extractDurationFromGenericContent(st.content);
      if (parsedDur > 0) durationMs = parsedDur;
      if (typeof st.content === 'string' && /\b(error|failed|exception|exited with code [1-9])/i.test(st.content.slice(0, 400))) {
        isError = true;
      }
      preview = typeof st.content === 'string' ? st.content.replace(/\s+/g, ' ').slice(0, 110) : '';
    }

    executionTrace.push({
      stepIndex,
      lane,
      type: st.type || 'STEP',
      label,
      tokens,
      durationMs,
      createdAt: st.created_at || null,
      status: st.status || 'DONE',
      isError,
      preview,
    });
  }

  // Latest cache metrics
  const latestPlanner = plannerIndices.length ? steps[plannerIndices[plannerIndices.length - 1]] : null;
  const lastInputUncached = latestCacheStats
    ? latestCacheStats.sinceLastCacheTokens
    : latestPlanner?.input_tokens || 0;
  const lastCacheRead = latestCacheStats
    ? latestCacheStats.cachedTokens
    : latestPlanner?.cache_read_tokens || 0;
  const lastPromptTotal = latestCacheStats
    ? latestCacheStats.lastPromptTokens
    : lastInputUncached + lastCacheRead;
  const cacheHitRatio = latestCacheStats
    ? latestCacheStats.cacheHitRatio
    : lastPromptTotal > 0
      ? lastCacheRead / lastPromptTotal
      : 0;
  const lastOutputTokens = latestCacheStats
    ? latestCacheStats.lastOutputTokens
    : latestPlanner?.output_tokens || 0;
  const sessionCacheHitRatio =
    cumulativeInputTokens > 0 ? Number(((cumulativeCachedTokens / cumulativeInputTokens) * 100).toFixed(1)) : 0;
  const speedSummary = summarizeSessionSpeed(stepBrowser, {
    latestStepStatus: steps.length ? steps[steps.length - 1].status || 'DONE' : 'DONE',
    lastMtime: transcriptMtime,
  });

  // Safe file:// allowlist for click-to-open in Antigravity Aux Pane
  const rawPaths = [
    ...customizations.rules.map((r) => r.path),
    ...customizations.skills.map((s) => s.path),
    ...customizations.customAgents.map((a) => a.path),
    ...customizations.mcpServers.flatMap((m) => [m.instructionsPath, ...m.tools.map((t) => t.path)]),
    ...artifacts.map((a) => a.path),
    ...topToolCalls.map((t) => t.path),
  ].filter(Boolean);

  const allowedRoots = buildAllowedRoots(appData, workspaceUris, rawPaths);
  const allowedFiles = {};
  for (const p of rawPaths) {
    if (!Object.hasOwn(allowedFiles, p)) {
      const uri = canonicalAllowedFile(p, allowedRoots);
      if (uri) allowedFiles[p] = uri;
    }
  }

  const snapshot = {
    conversationId: convId,
    found: true,
    exact: Boolean(dbBreakdown) || (plannerIndices.length > 0 && !justCompactedPendingPlanner),
    dataSource: {
      breakdown: primaryBreakdown.source, // 'host_db' | 'transcript_estimate'
      dbReadMode: dbMeta.readMode,
      dbSkippedReason: dbMeta.skippedReason,
      zeroQuotaGuaranteed: true,
    },
    title: firstUserPrompt || convId.slice(0, 8),
    model: {
      id: modelInfo.modelId,
      label: dbMeta.modelLabel || modelInfo.modelLabel,
    },
    contextLimit: effectiveLimit,
    modelMaxTokens: modelInfo.modelMaxTokens || effectiveLimit,
    limitSource: effectiveLimitSource,
    usedTokens,
    freeTokens,
    usedPercent: Number(usedPercent.toFixed(1)),
    stepCount: steps.length,
    plannerTurnCount: plannerIndices.length,
    lastStepAt: steps.length ? steps[steps.length - 1].created_at || null : null,
    cache: {
      lastPromptTokens: lastPromptTotal,
      sinceLastCacheTokens: lastInputUncached,
      cachedTokens: lastCacheRead,
      cacheHitRatio: Number((cacheHitRatio * 100).toFixed(1)),
      lastOutputTokens,
      cumulativeInputTokens,
      cumulativeCachedTokens,
      sessionCacheHitRatio,
      cumulativeOutputTokens,
    },
    speed: speedSummary,
    compaction: {
      count: checkpoints.length,
      totalSavedTokens: checkpoints.reduce((a, c) => a + c.savedTokens, 0),
      checkpoints,
    },
    breakdown: primaryBreakdown,
    treemapRects,
    dbStepContextsCount: selectStepContexts(dbMeta.stepMetaMap).length,
    categories: {
      messages: buckets.userMessages,
      agentResponses: buckets.agentReplies + buckets.agentThinking,
      agentReplies: buckets.agentReplies,
      agentThinking: buckets.agentThinking,
      toolCalls: buckets.toolCallArgs + buckets.toolCallOutputs,
      toolCallOutputs: buckets.toolCallOutputs,
      toolCallArgs: buckets.toolCallArgs,
      mcpTools: buckets.mcpTools,
      mcpInstructions: buckets.mcpInstructions,
      systemTools: buckets.systemTools,
      systemPrompt: buckets.systemPrompt,
      rulesFiles: buckets.rulesFiles,
      skills: buckets.skillsIndex,
      customAgents: buckets.customAgents,
      systemMessages: buckets.systemMessages,
      checkpointBuffer: buckets.checkpointBuffer,
      freeSpace: freeTokens,
      mcpDeferred: customizations.mcpDeferredTokens,
      mcpLoaded: customizations.mcpLoadedSchemaTokens,
      skillsDeferred: customizations.deferredSkillsTokens,
      skillsLoaded: customizations.loadedSkillsBodyTokens,
      rulesDeferred: customizations.deferredRulesTokens,
      totalDeferredSaved:
        customizations.mcpDeferredTokens +
        customizations.deferredSkillsTokens +
        customizations.deferredRulesTokens,
    },
    details: {
      totalToolCalls,
      heavyToolCalls: topToolCalls,
      mcpServers: customizations.mcpServers,
      totalMcpTools: customizations.totalMcpTools,
      rules: customizations.rules,
      skills: customizations.skills,
      customAgents: customizations.customAgents,
      spawnedSubagents,
      trajectoryMeta: dbMeta.trajectoryMeta,
      artifacts,
      turnsHistory,
      stepBrowser,
      executionTrace,
      plugins: customizations.plugins,
    },
    allowedFiles,
    transcriptStats: {
      path: activeTranscriptPath,
      mtime: transcriptMtime,
      size: transcriptSize,
    },
  };

  snapshot.diagnostics = runHealthDiagnostics(snapshot, options.thresholds);
  return snapshot;
}
