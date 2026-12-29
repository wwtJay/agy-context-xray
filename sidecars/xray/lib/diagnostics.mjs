/**
 * Pure local, zero-LLM rule-based Context Health Diagnostics engine.
 *
 * Evaluates context utilization, prompt cache efficiency, bloat hotspots,
 * always-on rules overhead, MCP/Skills progressive disclosure savings, and
 * compaction frequency with configurable thresholds.
 */

export const DEFAULT_THRESHOLDS = Object.freeze({
  warnPct: 70,
  critPct: 85,
  lowCachePct: 40,
  heavyToolTokens: 8000,
  heavyRulesTokens: 4000,
  largeMcpSchemaTokens: 800,
});

function clampNum(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeThresholds(input = {}) {
  const warnPct = clampNum(input.warnPct, DEFAULT_THRESHOLDS.warnPct, 30, 95);
  const critPct = clampNum(input.critPct, DEFAULT_THRESHOLDS.critPct, warnPct + 5, 99);
  return {
    warnPct,
    critPct,
    lowCachePct: clampNum(input.lowCachePct, DEFAULT_THRESHOLDS.lowCachePct, 5, 95),
    heavyToolTokens: clampNum(input.heavyToolTokens, DEFAULT_THRESHOLDS.heavyToolTokens, 500, 100000),
    heavyRulesTokens: clampNum(input.heavyRulesTokens, DEFAULT_THRESHOLDS.heavyRulesTokens, 500, 50000),
    largeMcpSchemaTokens: clampNum(input.largeMcpSchemaTokens, DEFAULT_THRESHOLDS.largeMcpSchemaTokens, 100, 20000),
  };
}

function fmtK(n) {
  const v = Number(n) || 0;
  if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function runHealthDiagnostics(snap, rawThresholds = {}) {
  const th = normalizeThresholds(rawThresholds);
  const findings = [];
  let penalty = 0;

  const usedPct = Number(snap?.usedPercent || 0);
  const limit = Number(snap?.contextLimit || 256000);
  const usedTok = Number(snap?.usedTokens || 0);
  const cache = snap?.cache || {};
  const details = snap?.details || {};
  const cats = snap?.categories || {};

  // 1. Context window capacity
  if (usedPct >= th.critPct) {
    penalty += 38;
    findings.push({
      id: 'ctx_critical',
      severity: 'critical',
      category: 'capacity',
      metric: `${usedPct}%`,
      titleZh: `上下文窗口接近上限 (${usedPct}%)`,
      titleEn: `Context window near ceiling (${usedPct}%)`,
      detailZh: `当前已用 ${fmtK(usedTok)} / ${fmtK(limit)} tokens，已超过严重阈值 (${th.critPct}%)，即将触发自动压缩或导致指令遗忘。`,
      detailEn: `Using ${fmtK(usedTok)} / ${fmtK(limit)} tokens (above ${th.critPct}% critical threshold); automatic compaction or instruction drift is imminent.`,
      actionZh: '建议立即在对话中输入 /compact 手动压缩上下文，或开启新会话延续当前任务。',
      actionEn: 'Run /compact now to summarize history cleanly, or start a fresh conversation.',
    });
  } else if (usedPct >= th.warnPct) {
    penalty += 18;
    findings.push({
      id: 'ctx_warn',
      severity: 'warn',
      category: 'capacity',
      metric: `${usedPct}%`,
      titleZh: `上下文占用偏高 (${usedPct}%)`,
      titleEn: `Context utilization elevated (${usedPct}%)`,
      detailZh: `当前已用 ${fmtK(usedTok)} / ${fmtK(limit)} tokens，超过预警阈值 (${th.warnPct}%)。`,
      detailEn: `Using ${fmtK(usedTok)} / ${fmtK(limit)} tokens (above ${th.warnPct}% warning threshold).`,
      actionZh: '可在完成当前阶段后使用 /compact 整理历史，避免后续工具输出撑满窗口。',
      actionEn: 'Consider running /compact after the current milestone to preserve headroom.',
    });
  }

  // 2. Prompt Cache efficiency (only after at least 2 planner turns)
  if ((snap?.plannerTurnCount || 0) >= 2 && (cache.lastPromptTokens || 0) > 2000) {
    const lastHit = Number(cache.cacheHitRatio || 0);
    const sessHit = Number(cache.sessionCacheHitRatio || 0);
    if (lastHit < th.lowCachePct) {
      penalty += lastHit < th.lowCachePct / 2 ? 20 : 12;
      findings.push({
        id: 'cache_miss',
        severity: 'warn',
        category: 'cache',
        metric: `${lastHit}%`,
        titleZh: `最近一轮 Prompt Cache 命中率偏低 (${lastHit}%)`,
        titleEn: `Low last-turn Prompt Cache hit rate (${lastHit}%)`,
        detailZh: `最新请求仅命中 ${fmtK(cache.cachedTokens)} / ${fmtK(cache.lastPromptTokens)} tokens（会话累计 ${sessHit}%）。常见原因：刚切换模型、发生压缩、或修改了前置 Rules / 工具列表。`,
        detailEn: `Only ${fmtK(cache.cachedTokens)} / ${fmtK(cache.lastPromptTokens)} tokens cached on last turn (session avg ${sessHit}%). Often caused by model switching, compaction, or prefix changes.`,
        actionZh: '同一长任务内尽量固定模型并减少中途修改全局规则，以维持高缓存命中率与更快响应。',
        actionEn: 'Keep the same model and stable prefix rules within a long task for better cache reuse.',
      });
    } else if (lastHit >= 80) {
      findings.push({
        id: 'cache_excellent',
        severity: 'good',
        category: 'cache',
        metric: `${lastHit}%`,
        titleZh: `Prompt Cache 命中优秀 (${lastHit}%)`,
        titleEn: `Excellent Prompt Cache efficiency (${lastHit}%)`,
        detailZh: `最新一轮复用 ${fmtK(cache.cachedTokens)} tokens 缓存（会话累计命中 ${sessHit}%），前缀保持非常稳定。`,
        detailEn: `Reused ${fmtK(cache.cachedTokens)} cached tokens on the latest turn (${sessHit}% session average).`,
        actionZh: '无需调整，继续保持当前会话模式即可。',
        actionEn: 'No action needed; prompt prefix is highly cache-friendly.',
      });
    }
  }

  // 3. Heavy tool output bloat hotspots
  const heavyTools = (details.heavyToolCalls || []).filter((t) => (t.tokens || 0) >= th.heavyToolTokens);
  if (heavyTools.length > 0) {
    const top = heavyTools[0];
    const sumHeavy = heavyTools.reduce((a, t) => a + t.tokens, 0);
    penalty += Math.min(20, 8 + heavyTools.length * 4);
    findings.push({
      id: 'heavy_tools',
      severity: heavyTools.length >= 3 || top.tokens >= th.heavyToolTokens * 2 ? 'warn' : 'info',
      category: 'tools',
      metric: `${heavyTools.length} calls · ${fmtK(sumHeavy)}`,
      titleZh: `发现 ${heavyTools.length} 次高耗工具输出（最高 ${fmtK(top.tokens)}）`,
      titleEn: `${heavyTools.length} heavy tool outputs detected (peak ${fmtK(top.tokens)})`,
      detailZh: `最大膨胀源为 Step ${top.stepIndex} 的 ${top.label}（约 ${fmtK(top.tokens)} tokens），${heavyTools.length} 次大输出合计占 ${fmtK(sumHeavy)} tokens。`,
      detailEn: `Top hotspot: Step ${top.stepIndex} ${top.label} (~${fmtK(top.tokens)} tokens); ${heavyTools.length} heavy outputs total ${fmtK(sumHeavy)} tokens.`,
      actionZh: '读取大文件时尽量按行号分段阅读，或把海量日志搜索/筛选交给子代理（research subagent）隔离上下文。',
      actionEn: 'Read large files in line ranges or delegate bulky log/code searches to a subagent to isolate main context.',
    });
  }

  // 4. Always-on Rules overhead
  const activeRules = (details.rules || []).filter((r) => r.loaded);
  const activeRulesTok = activeRules.reduce((a, r) => a + (r.tokens || 0), 0);
  if (activeRulesTok >= th.heavyRulesTokens) {
    penalty += 10;
    findings.push({
      id: 'heavy_rules',
      severity: 'warn',
      category: 'customizations',
      metric: `${fmtK(activeRulesTok)}`,
      titleZh: `常驻 Rules 体积偏大 (${fmtK(activeRulesTok)} tokens)`,
      titleEn: `Heavy always-on Rules footprint (${fmtK(activeRulesTok)} tokens)`,
      detailZh: `当前有 ${activeRules.length} 个常驻规则文件每轮都会注入，固定占用 ${fmtK(activeRulesTok)} tokens。`,
      detailEn: `${activeRules.length} active rule files inject ${fmtK(activeRulesTok)} tokens into every request.`,
      actionZh: '可将非通用规范改为按需触发（trigger: model_decision）或下沉为 Skill，减少固定前缀开销。',
      actionEn: 'Convert specialized rules to model_decision triggers or Skills to keep the always-on prefix lean.',
    });
  }

  // 5. Large individual MCP schemas
  const largeSchemas = [];
  for (const srv of details.mcpServers || []) {
    if (srv.disabled) continue;
    for (const tool of srv.tools || []) {
      if (tool.tokens >= th.largeMcpSchemaTokens) {
        largeSchemas.push({ server: srv.name, tool: tool.name, tokens: tool.tokens, loaded: tool.loaded });
      }
    }
  }
  if (largeSchemas.length > 0) {
    largeSchemas.sort((a, b) => b.tokens - a.tokens);
    const loadedLarge = largeSchemas.filter((x) => x.loaded);
    findings.push({
      id: 'large_mcp_schemas',
      severity: loadedLarge.length > 0 ? 'info' : 'info',
      category: 'customizations',
      metric: `${largeSchemas.length} schemas`,
      titleZh: `检测到 ${largeSchemas.length} 个大体积 MCP 工具 Schema`,
      titleEn: `${largeSchemas.length} large MCP tool schemas found`,
      detailZh: `最大为 ${largeSchemas[0].server}/${largeSchemas[0].tool}（${fmtK(largeSchemas[0].tokens)} tokens），其中 ${loadedLarge.length} 个已在当前会话加载。`,
      detailEn: `Largest: ${largeSchemas[0].server}/${largeSchemas[0].tool} (${fmtK(largeSchemas[0].tokens)} tokens); ${loadedLarge.length} loaded in this session.`,
      actionZh: '可在「配置审计」页查看详情；暂不使用的 MCP Server 建议在插件管理中关闭。',
      actionEn: 'Inspect details in the Audit tab and disable unused MCP servers when not needed.',
    });
  }

  // 6. Progressive disclosure savings highlight
  const deferredSaved = Number(cats.totalDeferredSaved || 0);
  if (deferredSaved > 1000) {
    findings.push({
      id: 'progressive_savings',
      severity: 'good',
      category: 'savings',
      metric: `-${fmtK(deferredSaved)}`,
      titleZh: `渐进式披露已节省约 ${fmtK(deferredSaved)} tokens`,
      titleEn: `Progressive disclosure saved ~${fmtK(deferredSaved)} tokens`,
      detailZh: `延迟加载的 MCP Schema (${fmtK(cats.mcpDeferred || 0)}) + 未触发 Skills 正文 (${fmtK(cats.skillsDeferred || 0)}) + 按需 Rules (${fmtK(cats.rulesDeferred || 0)}) 未进入当前主窗口。`,
      detailEn: `Deferred MCP schemas (${fmtK(cats.mcpDeferred || 0)}), unloaded Skills (${fmtK(cats.skillsDeferred || 0)}), and on-demand Rules (${fmtK(cats.rulesDeferred || 0)}) stayed out of active context.`,
      actionZh: 'Antigravity 延迟加载机制工作正常。',
      actionEn: 'Antigravity lazy loading is working cleanly.',
    });
  }

  // 7. Compaction churn check
  const cpCount = snap?.compaction?.count || 0;
  if (cpCount >= 3) {
    penalty += 10;
    findings.push({
      id: 'compaction_churn',
      severity: 'info',
      category: 'compaction',
      metric: `${cpCount}x`,
      titleZh: `当前会话已压缩 ${cpCount} 次（累计释放 ${fmtK(snap.compaction.totalSavedTokens)}）`,
      titleEn: `Session compacted ${cpCount} times (${fmtK(snap.compaction.totalSavedTokens)} saved)`,
      detailZh: '多次压缩后早期细节会逐步衰减，长周期开发建议拆分阶段性新会话并借助 Artifact 文档交接。',
      detailEn: 'Repeated compactions gradually lose fine-grained history; split long phases into fresh sessions with Artifacts.',
      actionZh: '将关键结论沉淀为 Markdown 文档后再开新会话，准确度更高。',
      actionEn: 'Capture key decisions in an Artifact before starting a fresh session.',
    });
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const grade = score >= 80 ? 'healthy' : score >= 55 ? 'attention' : 'critical';

  return {
    score,
    grade,
    thresholds: th,
    zeroLlmCalls: true,
    findings,
  };
}
