/**
 * Official 8-group context breakdown normalization, child drill-down preparation,
 * and area-conserving Squarified Treemap layout (pure functions, zero deps).
 */

export const OFFICIAL_GROUPS = [
  { key: 'system', match: 'system prompt', colorVar: 'var(--c-sys-prompt)', labelZh: '系统提示', labelEn: 'System prompt' },
  { key: 'tools', match: 'tools', colorVar: 'var(--c-sys-tools)', labelZh: '内置工具定义', labelEn: 'System tools' },
  { key: 'mcp', match: 'mcp tools', colorVar: 'var(--c-mcp)', labelZh: 'MCP 工具', labelEn: 'MCP tools' },
  { key: 'skills', match: 'skills', colorVar: 'var(--c-skills)', labelZh: '技能 (Skills)', labelEn: 'Skills' },
  { key: 'rules', match: 'rules', colorVar: 'var(--c-rules)', labelZh: '规则 (Rules)', labelEn: 'Rules' },
  { key: 'plugins', match: 'plugins', colorVar: 'var(--c-plugins)', labelZh: '插件', labelEn: 'Plugins' },
  { key: 'subagents', match: 'subagents', colorVar: 'var(--c-agents)', labelZh: '子代理', labelEn: 'Subagents' },
  { key: 'messages', match: 'chat messages', colorVar: 'var(--c-messages)', labelZh: '对话消息', labelEn: 'Chat messages' },
  { key: 'tool_outputs', match: 'tool outputs', colorVar: 'var(--c-tools)', labelZh: '工具调用与输出', labelEn: 'Tool calls' },
  { key: 'agent_replies', match: 'agent responses', colorVar: 'var(--c-agent)', labelZh: '助手回复与思考', labelEn: 'Agent responses' },
  { key: 'checkpoint', match: 'checkpoint buffer', colorVar: 'var(--c-compact)', labelZh: '压缩摘要缓冲', labelEn: 'Checkpoint buffer' },
  { key: 'other', match: '', colorVar: 'var(--c-other)', labelZh: '其它', labelEn: 'Other' },
];

export function groupMetaOf(rawLabel) {
  const raw = String(rawLabel || '').trim();
  const low = raw.toLowerCase();
  for (const g of OFFICIAL_GROUPS) {
    if (g.match && g.match === low) return g;
  }
  const fallback = OFFICIAL_GROUPS[OFFICIAL_GROUPS.length - 1];
  if (!low || low === 'other') return fallback;
  return {
    key: `other:${low}`,
    colorVar: fallback.colorVar,
    labelZh: raw,
    labelEn: raw,
  };
}

/**
 * Normalize raw DB `context_window_metadata` groups into display-ready breakdown items.
 */
export function normalizeDbBreakdown(dbContext, contextLimit) {
  if (!dbContext || !Array.isArray(dbContext.groups) || dbContext.groups.length === 0) {
    return null;
  }
  const maxTokens = Math.max(1, Number(dbContext.maxTokens) || Number(contextLimit) || 256000);
  const byKey = new Map();

  for (const rawGroup of dbContext.groups) {
    const tokens = Math.max(0, Math.round(Number(rawGroup?.tokens) || 0));
    const meta = groupMetaOf(rawGroup?.label);
    const children = Array.isArray(rawGroup?.children) ? rawGroup.children : [];
    const existing = byKey.get(meta.key);
    if (existing) {
      existing.tokens += tokens;
      existing.children.push(...children);
    } else {
      byKey.set(meta.key, {
        key: meta.key,
        rawLabel: String(rawGroup?.label || meta.labelEn),
        labelZh: meta.labelZh,
        labelEn: meta.labelEn,
        colorVar: meta.colorVar,
        tokens,
        children: [...children],
      });
    }
  }

  const groups = [];
  for (const g of byKey.values()) {
    if (g.tokens <= 0 && g.children.length === 0) continue;
    const normChildren = g.children
      .map((c) => ({
        label: String(c?.label || '').trim() || 'item',
        tokens: Math.max(0, Math.round(Number(c?.tokens) || 0)),
      }))
      .filter((c) => c.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label))
      .slice(0, 120)
      .map((c) => ({
        ...c,
        pctOfGroup: g.tokens > 0 ? Number(((c.tokens / g.tokens) * 100).toFixed(1)) : 0,
      }));
    groups.push({
      key: g.key,
      rawLabel: g.rawLabel,
      labelZh: g.labelZh,
      labelEn: g.labelEn,
      colorVar: g.colorVar,
      tokens: g.tokens,
      pctOfLimit: Number(((g.tokens / maxTokens) * 100).toFixed(2)),
      children: normChildren,
    });
  }

  groups.sort((a, b) => b.tokens - a.tokens);
  const groupTotal = groups.reduce((acc, g) => acc + g.tokens, 0);
  const usedTokens = Math.max(Number(dbContext.usedTokens) || 0, groupTotal);

  return {
    source: 'host_db',
    usedTokens,
    maxTokens,
    groupTotal,
    groups,
  };
}

/**
 * Fallback breakdown built from transcript accounting buckets when DB `context_window_metadata` is absent.
 */
export function normalizeTranscriptBreakdown(buckets, contextLimit, details = {}) {
  const maxTokens = Math.max(1, Number(contextLimit) || 256000);
  const raw = [
    { key: 'messages', tokens: buckets.userMessages || 0, children: [] },
    {
      key: 'agent_replies',
      tokens: (buckets.agentReplies || 0) + (buckets.agentThinking || 0),
      children: [
        { label: 'Replies / 回复文本', tokens: buckets.agentReplies || 0 },
        { label: 'Thinking / 思维链', tokens: buckets.agentThinking || 0 },
      ].filter((c) => c.tokens > 0),
    },
    {
      key: 'tool_outputs',
      tokens: (buckets.toolCallArgs || 0) + (buckets.toolCallOutputs || 0),
      children: (details.heavyToolCalls || []).slice(0, 20).map((t) => ({
        label: `Step ${t.stepIndex}: ${t.label}`,
        tokens: t.tokens,
      })),
    },
    { key: 'system', tokens: (buckets.systemPrompt || 0) + (buckets.systemMessages || 0), children: [] },
    { key: 'tools', tokens: buckets.systemTools || 0, children: [] },
    {
      key: 'mcp',
      tokens: (buckets.mcpTools || 0) + (buckets.mcpInstructions || 0),
      children: (details.mcpServers || [])
        .filter((s) => !s.disabled && (s.manifestTokens + s.instructionsTokens) > 0)
        .map((s) => ({
          label: `${s.name} (${s.toolCount} tools)`,
          tokens: s.manifestTokens + s.instructionsTokens,
        })),
    },
    {
      key: 'rules',
      tokens: buckets.rulesFiles || 0,
      children: (details.rules || [])
        .filter((r) => r.loaded)
        .map((r) => ({ label: `${r.label} [${r.scope}]`, tokens: r.tokens })),
    },
    {
      key: 'skills',
      tokens: buckets.skillsIndex || 0,
      children: (details.skills || [])
        .map((s) => ({ label: `${s.name} (${s.loaded ? 'loaded' : 'index'})`, tokens: s.indexTokens }))
        .filter((c) => c.tokens > 0),
    },
    {
      key: 'subagents',
      tokens: buckets.customAgents || 0,
      children: (details.customAgents || []).map((a) => ({ label: a.name, tokens: a.tokens })),
    },
    { key: 'checkpoint', tokens: buckets.checkpointBuffer || 0, children: [] },
  ];

  const groups = [];
  for (const item of raw) {
    const tokens = Math.max(0, Math.round(item.tokens));
    if (tokens <= 0) continue;
    const meta = OFFICIAL_GROUPS.find((g) => g.key === item.key) || OFFICIAL_GROUPS[OFFICIAL_GROUPS.length - 1];
    const children = item.children
      .filter((c) => c.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 60)
      .map((c) => ({
        label: c.label,
        tokens: Math.round(c.tokens),
        pctOfGroup: tokens > 0 ? Number(((c.tokens / tokens) * 100).toFixed(1)) : 0,
      }));
    groups.push({
      key: meta.key,
      rawLabel: meta.labelEn,
      labelZh: meta.labelZh,
      labelEn: meta.labelEn,
      colorVar: meta.colorVar,
      tokens,
      pctOfLimit: Number(((tokens / maxTokens) * 100).toFixed(2)),
      children,
    });
  }

  groups.sort((a, b) => b.tokens - a.tokens);
  const groupTotal = groups.reduce((acc, g) => acc + g.tokens, 0);
  return {
    source: 'transcript_estimate',
    usedTokens: groupTotal,
    maxTokens,
    groupTotal,
    groups,
  };
}

/**
 * Bruls / Huizing / van Wijk Squarified Treemap layout in normalized [0..100] x [0..100] coordinates.
 * Guarantees exact area conservation: sum(rect.w * rect.h) === width * height.
 */
export function computeSquarifiedTreemap(items, width = 100, height = 100) {
  const valid = (Array.isArray(items) ? items : [])
    .map((it) => ({ ...it, value: Math.max(0, Number(it?.value ?? it?.tokens ?? 0)) }))
    .filter((it) => it.value > 0)
    .sort((a, b) => b.value - a.value);

  if (valid.length === 0 || width <= 0 || height <= 0) return [];

  const totalValue = valid.reduce((acc, it) => acc + it.value, 0);
  const totalArea = width * height;
  const scaled = valid.map((it) => ({ ...it, area: (it.value / totalValue) * totalArea }));

  const rects = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;

  const worstAspect = (row, shortSide) => {
    if (!row.length || shortSide <= 0) return Infinity;
    const sum = row.reduce((a, r) => a + r.area, 0);
    if (sum <= 0) return Infinity;
    let maxA = 0;
    let minA = Infinity;
    for (const r of row) {
      if (r.area > maxA) maxA = r.area;
      if (r.area < minA) minA = r.area;
    }
    const s2 = shortSide * shortSide;
    const sum2 = sum * sum;
    return Math.max((s2 * maxA) / sum2, sum2 / (s2 * Math.max(minA, 1e-9)));
  };

  const layRow = (row) => {
    const sum = row.reduce((a, r) => a + r.area, 0);
    if (sum <= 0) return;
    if (w >= h) {
      // Lay out vertical strip on the left
      const stripW = h > 0 ? sum / h : 0;
      let curY = y;
      for (let i = 0; i < row.length; i++) {
        const item = row[i];
        const rh = i === row.length - 1 ? Math.max(0, y + h - curY) : (stripW > 0 ? item.area / stripW : 0);
        rects.push({ ...item, x, y: curY, w: stripW, h: rh });
        curY += rh;
      }
      x += stripW;
      w = Math.max(0, w - stripW);
    } else {
      // Lay out horizontal strip on the top
      const stripH = w > 0 ? sum / w : 0;
      let curX = x;
      for (let i = 0; i < row.length; i++) {
        const item = row[i];
        const rw = i === row.length - 1 ? Math.max(0, x + w - curX) : (stripH > 0 ? item.area / stripH : 0);
        rects.push({ ...item, x: curX, y, w: rw, h: stripH });
        curX += rw;
      }
      y += stripH;
      h = Math.max(0, h - stripH);
    }
  };

  let row = [];
  for (const item of scaled) {
    const shortSide = Math.min(w, h);
    if (row.length === 0) {
      row.push(item);
      continue;
    }
    const curWorst = worstAspect(row, shortSide);
    const nextWorst = worstAspect([...row, item], shortSide);
    if (nextWorst <= curWorst) {
      row.push(item);
    } else {
      layRow(row);
      row = [item];
    }
  }
  if (row.length) layRow(row);
  return rects;
}
