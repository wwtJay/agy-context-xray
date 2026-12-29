/**
 * Context X-Ray frontend — dsh-context obsidian Bento Dashboard + Deep Session X-Ray.
 *
 * - Zero external dependencies (pure Vanilla JS + SVG)
 * - Zero LLM calls / Zero quota overhead
 * - Automatic dark/light host theme sync (defaults to obsidian dark matching dsh-context)
 * - Full-screen Sidebar opens directly into the 4-row `上下文洞察` Bento Dashboard;
 *   narrow Aux Pane opens into live single-session X-Ray with one-click toggle to Dashboard.
 */
(() => {
  'use strict';

  const POLL_MS = 2200;
  const HIDDEN_POLL_MS = 8000;
  const $ = (id) => document.getElementById(id);

  const JEWEL_PALETTE = [
    '#3b82f6', '#22c55e', '#f59e0b', '#a855f7',
    '#ec4899', '#14b8a6', '#06b6d4', '#ef4444', '#6366f1',
  ];

  const I18N = {
    'zh-CN': {
      'app.title': '上下文洞察',
      'mode.dashboard': '全局洞察',
      'mode.session': '会话透视',
      'btn.settings': '诊断设置',
      'btn.backDash': '洞察总览',
      'btn.reset': '恢复默认',
      'range.today': '今天',
      'range.7d': '近 7 天',
      'range.30d': '近 30 天',
      'range.all': '全部',
      'zero.pill': '0 额度 · 只读',
      'kpi.sessions': '全部会话',
      'kpi.tokens': 'Token 消耗',
      'kpi.cost': '预估费用',
      'kpi.cache': '缓存命中',
      'kpi.tools': '工具调用',
      'kpi.active': '活跃时长',
      'kpi.free': '剩余可用',
      'kpi.speed': '输出速度',
      'kpi.ttft': '首字延迟',
      'kpi.lastCache': '最新缓存',
      'kpi.sessCache': '会话累计缓存',
      'kpi.compaction': '压缩释放',
      'card.rangeUsage': '范围用量',
      'card.activity': '活跃度',
      'card.tokenStats': 'Token 统计',
      'card.timingStats': '耗时统计',
      'card.projects': '项目分布',
      'card.skills': '技能加载',
      'card.tools': '工具调用',
      'card.commands': '命令执行',
      'card.sessions': '会话',
      'leg.token': 'Token',
      'leg.cost': '费用（公开 API 费率估算）',
      'hm.filterHint': '按日期筛选',
      'hm.sessions': '会话',
      'hm.tokens': 'Token 消耗',
      'hm.less': '少',
      'hm.more': '多',
      'sess.all': '全部会话（含子代理）',
      'sess.main': '仅主会话',
      'sess.sub': '仅子代理',
      'sort.recent': '最近更新',
      'sort.tokens': 'Token 总用量',
      'sort.context': '当前上下文',
      'stab.xray': '上下文透视',
      'stab.browser': '浏览器 & Diff',
      'stab.audit': '配置审计',
      'stab.agents': '多代理与泳道',
      'stab.diag': '健康诊断',
      'viz.donut': '环形',
      'viz.bar': '堆叠条',
      'viz.treemap': '树图',
      'viz.grid': '网格',
      'ov.breakdown': '上下文分组构成（点击展开子项）',
      'br.timeline': '上下文演进时间线',
      'metric.prompt': '总占用',
      'metric.uncached': '新增输入',
      'metric.output': '输出/思考',
      'metric.speed': '速度 tok/s',
      'metric.cache': '缓存命中 %',
      'br.zoomHint': '滚轮以光标为中心缩放 · 虚线标记压缩里程碑 · 点击节点查看分组 Diff',
      'br.steps': '逐轮请求列表',
      'br.detail': '步骤详情与分组 Diff',
      'br.hotspots': '高耗工具调用（膨胀热点 Top 25）',
      'au.activePrefix': '常驻前缀开销',
      'au.deferredSaved': '渐进披露已节省',
      'au.mcpTotal': 'MCP 服务器 / 工具',
      'au.skillsRules': 'Skills / Rules',
      'filter.all': '全部',
      'filter.active': '仅已加载',
      'filter.deferred': '仅延迟',
      'ag.topology': '多 Agent 协作拓扑',
      'ag.trace': '按步骤执行泳道 (Execution Trace)',
      'lane.all': '全部',
      'lane.planner': '模型',
      'lane.tool': '工具',
      'lane.subagent': '子代理',
      'lane.compaction': '压缩',
      'lane.error': '异常',
      'dg.health': '上下文健康评分',
      'dg.zeroNote': '全部诊断均由本地规则引擎实时计算，零 LLM 请求、零额外 Prompt 注入、零额度消耗。',
      'dg.thresholds': '预警阈值（仅存本地）',
      'dg.thWarn': '预警占用 (%)',
      'dg.thCrit': '严重占用 (%)',
      'dg.thCache': '低缓存预警 (%)',
      'dg.thHeavy': '大工具输出 (tok)',
      'dg.findings': '诊断报告与优化建议',
      'empty.title': '暂无会话记录',
      'empty.desc': '发送一条消息或从上方选择历史会话即可透视。',
      'source.db': 'DB 真值',
      'source.est': 'Transcript 估算',
      'session.auto': '跟随当前会话 (Auto)',
      'grade.healthy': '健康',
      'grade.attention': '需关注',
      'grade.critical': '预警',
      'noData': '暂无数据',
      'noSubagents': '当前会话尚未派生子代理 (Subagent)。',
      'noFindings': '当前会话状态健康，未触发任何告警规则。',
      'search.sess': '搜索标题 / 目录 / 模型...',
      'search.audit': '搜索 MCP / Skill / Rule...',
      'search.child': '筛选子项...',
      'allTime': '全部时间',
      'curBadge': '当前',
      'subBadge': '子代理',
      'turnsLabel': '轮次',
      'totalTokLabel': 'Token 总用量',
      'estCostLabel': '预估费用',
      'cacheHitLabel': '缓存命中',
      'tokUsageCenter': 'Token 用量',
      'activeCenter': '活跃时长',
      'ctxCenter': '当前上下文',
      'speedPrefix': '输出速度',
      'weekdays': ['星期一', '星期三', '星期五'],
      'dp.todayBtn': '今',
      'dp.apply': '应用',
      'dp.pickEnd': '再选结束日期，或直接应用单日',
      'dp.daysUnit': '天',
      'dp.selectedPrefix': '已选',
      'dp.weekdaysShort': ['一', '二', '三', '四', '五', '六', '日'],
      'dp.presets': [
        { key: 'today', label: '今天' },
        { key: 'yesterday', label: '昨天' },
        { key: '7d', label: '近 7 天' },
        { key: '14d', label: '近 14 天' },
        { key: '30d', label: '近 30 天' },
        { key: '90d', label: '近 90 天' },
        { key: 'month', label: '本月' },
        { key: 'prevMonth', label: '上月' },
        { key: 'all', label: '全部' },
      ],
    },
    en: {
      'app.title': 'Context Insights',
      'mode.dashboard': 'Overview',
      'mode.session': 'Session X-Ray',
      'btn.settings': 'Diagnostics',
      'btn.backDash': 'All Insights',
      'btn.reset': 'Reset',
      'range.today': 'Today',
      'range.7d': '7D',
      'range.30d': '30D',
      'range.all': 'All',
      'zero.pill': '0 Quota · Read-Only',
      'kpi.sessions': 'Sessions',
      'kpi.tokens': 'Tokens Used',
      'kpi.cost': 'Est. Cost',
      'kpi.cache': 'Cache Hit',
      'kpi.tools': 'Tool Calls',
      'kpi.active': 'Active Time',
      'kpi.free': 'Free Headroom',
      'kpi.speed': 'Output Speed',
      'kpi.ttft': 'TTFT',
      'kpi.lastCache': 'Last Cache',
      'kpi.sessCache': 'Session Cache',
      'kpi.compaction': 'Compacted',
      'card.rangeUsage': 'Range Usage',
      'card.activity': 'Activity',
      'card.tokenStats': 'Token Breakdown',
      'card.timingStats': 'Timing Breakdown',
      'card.projects': 'Projects',
      'card.skills': 'Skills Loaded',
      'card.tools': 'Tool Calls',
      'card.commands': 'Commands Run',
      'card.sessions': 'Sessions',
      'leg.token': 'Tokens',
      'leg.cost': 'Est. Cost (Public API rates)',
      'hm.filterHint': 'Click day to filter',
      'hm.sessions': 'Sessions',
      'hm.tokens': 'Tokens',
      'hm.less': 'Less',
      'hm.more': 'More',
      'sess.all': 'All Sessions',
      'sess.main': 'Main Only',
      'sess.sub': 'Subagents Only',
      'sort.recent': 'Recent',
      'sort.tokens': 'Total Tokens',
      'sort.context': 'Context Size',
      'stab.xray': 'X-Ray',
      'stab.browser': 'Browser & Diff',
      'stab.audit': 'Audit',
      'stab.agents': 'Agents & Trace',
      'stab.diag': 'Diagnostics',
      'viz.donut': 'Donut',
      'viz.bar': 'Bar',
      'viz.treemap': 'Treemap',
      'viz.grid': 'Grid',
      'ov.breakdown': 'Context Groups (click to drill down)',
      'br.timeline': 'Context Evolution Timeline',
      'metric.prompt': 'Total Prompt',
      'metric.uncached': 'Uncached Δ',
      'metric.output': 'Output/Think',
      'metric.speed': 'Speed tok/s',
      'metric.cache': 'Cache Hit %',
      'br.zoomHint': 'Scroll wheel zooms around cursor · Dashed lines mark compactions · Click step for Diff',
      'br.steps': 'Turn-by-Turn Requests',
      'br.detail': 'Step Detail & Group Diff',
      'br.hotspots': 'Heavy Tool Outputs (Top 25)',
      'au.activePrefix': 'Active Prefix',
      'au.deferredSaved': 'Deferred Saved',
      'au.mcpTotal': 'MCP Servers / Tools',
      'au.skillsRules': 'Skills / Rules',
      'filter.all': 'All',
      'filter.active': 'Loaded',
      'filter.deferred': 'Deferred',
      'ag.topology': 'Multi-Agent Topology',
      'ag.trace': 'Execution Trace Swimlanes',
      'lane.all': 'All',
      'lane.planner': 'Planner',
      'lane.tool': 'Tools',
      'lane.subagent': 'Subagents',
      'lane.compaction': 'Compact',
      'lane.error': 'Errors',
      'dg.health': 'Context Health Score',
      'dg.zeroNote': 'Computed locally via deterministic rules: 0 LLM calls, 0 injected tokens, 0 quota.',
      'dg.thresholds': 'Alert Thresholds (Local Only)',
      'dg.thWarn': 'Warn (%)',
      'dg.thCrit': 'Critical (%)',
      'dg.thCache': 'Low Cache (%)',
      'dg.thHeavy': 'Heavy Tool (tok)',
      'dg.findings': 'Findings & Recommendations',
      'empty.title': 'No sessions found',
      'empty.desc': 'Send a message or pick a conversation above to inspect.',
      'source.db': 'Host DB',
      'source.est': 'Transcript Est.',
      'session.auto': 'Auto-Follow Active Session',
      'grade.healthy': 'Healthy',
      'grade.attention': 'Attention',
      'grade.critical': 'Critical',
      'noData': 'No data',
      'noSubagents': 'No subagents spawned in this session.',
      'noFindings': 'Context looks healthy — no alerts triggered.',
      'search.sess': 'Search title / workspace / model...',
      'search.audit': 'Filter MCP / Skill / Rule...',
      'search.child': 'Filter items...',
      'allTime': 'All time',
      'curBadge': 'Active',
      'subBadge': 'Subagent',
      'turnsLabel': 'Turns',
      'totalTokLabel': 'Total Tokens',
      'estCostLabel': 'Est. Cost',
      'cacheHitLabel': 'Cache Hit',
      'tokUsageCenter': 'Tokens',
      'activeCenter': 'Active',
      'ctxCenter': 'Context',
      'speedPrefix': 'Output speed',
      'weekdays': ['Mon', 'Wed', 'Fri'],
      'dp.todayBtn': 'Now',
      'dp.apply': 'Apply',
      'dp.pickEnd': 'Pick end date or apply single day',
      'dp.daysUnit': 'd',
      'dp.selectedPrefix': 'Selected',
      'dp.weekdaysShort': ['M', 'T', 'W', 'T', 'F', 'S', 'S'],
      'dp.presets': [
        { key: 'today', label: 'Today' },
        { key: 'yesterday', label: 'Yesterday' },
        { key: '7d', label: '7D' },
        { key: '14d', label: '14D' },
        { key: '30d', label: '30D' },
        { key: '90d', label: '90D' },
        { key: 'month', label: 'This Month' },
        { key: 'prevMonth', label: 'Last Month' },
        { key: 'all', label: 'All' },
      ],
    },
  };

  const DEFAULT_TH = { warnPct: 70, critPct: 85, lowCachePct: 40, heavyToolTokens: 8000 };

  function loadThresholds() {
    try {
      const raw = JSON.parse(localStorage.getItem('xray_thresholds') || '{}');
      return {
        warnPct: Number(raw.warnPct) || DEFAULT_TH.warnPct,
        critPct: Number(raw.critPct) || DEFAULT_TH.critPct,
        lowCachePct: Number(raw.lowCachePct) || DEFAULT_TH.lowCachePct,
        heavyToolTokens: Number(raw.heavyToolTokens) || DEFAULT_TH.heavyToolTokens,
      };
    } catch {
      return { ...DEFAULT_TH };
    }
  }

  const viewModeAttr = document.body.dataset.viewMode || 'full';
  const urlConvId = new URLSearchParams(location.search).get('conversationId') || '';

  const state = {
    lang: localStorage.getItem('xray_lang') === 'en' ? 'en' : 'zh-CN',
    mode: urlConvId ? 'session' : viewModeAttr === 'aux' ? 'session' : 'dashboard',
    stab: 'xray',
    viz: localStorage.getItem('xray_viz') || 'donut',
    range: '30d',
    selectedDay: '',
    customFrom: '',
    customTo: '',
    hmMetric: 'tokens',
    sessSearch: '',
    sessType: 'all',
    sessSort: 'recent',
    wsFilter: '',
    metric: 'prompt',
    zoom: 1,
    auditFilter: 'all',
    auditQuery: '',
    laneFilter: 'all',
    selectedConvId: urlConvId,
    selectedStepIndex: null,
    expandedGroups: new Set(),
    openAuditAccs: new Set(['rules', 'skills']),
    childQueries: new Map(),
    hoverKey: null,
    etag: '',
    snap: null,
    insights: null,
    sessions: [],
    workspaces: [],
    thresholds: loadThresholds(),
    timer: null,
    lastConvIdRendered: '',
  };

  const t = (key) => I18N[state.lang]?.[key] ?? I18N['zh-CN'][key] ?? key;

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function fmtTok(n) {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(1)}B`;
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
    return String(Math.round(v));
  }

  function fmtCount(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
    return String(Math.round(v));
  }

  function fmtCost(usd) {
    const v = Number(usd) || 0;
    if (v <= 0) return '$0.00';
    if (v < 0.01) return `$${v.toFixed(3)}`;
    return `$${v.toFixed(2)}`;
  }

  function fmtDelta(n) {
    const v = Math.round(Number(n) || 0);
    if (v > 0) return `+${fmtTok(v)}`;
    if (v < 0) return fmtTok(v);
    return '0';
  }

  function fmtLimit(n) {
    const v = Number(n) || 0;
    if (v === 1048576 || v === 1000000) return '1M';
    if (v === 2097152 || v === 2000000) return '2M';
    if (v === 512000 || v === 524288) return '512k';
    if (v === 256000 || v === 262144) return '256k';
    if (v === 200000) return '200k';
    if (v === 131072 || v === 128000) return '128k';
    return fmtTok(v);
  }

  function fmtDur(ms) {
    const v = Math.max(0, Number(ms) || 0);
    if (v <= 0) return '0s';
    if (v < 1000) return `${Math.round(v)}ms`;
    const totalSec = v / 1000;
    if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = Math.round(totalSec % 60);
    if (mins < 60) return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return remM > 0 ? `${hrs}h${remM}m` : `${hrs}h`;
  }

  function fmtRelativeAge(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    if (diffMin < 1) return state.lang === 'en' ? 'just now' : '刚刚';
    if (diffMin < 60) return state.lang === 'en' ? `${diffMin}m ago` : `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return state.lang === 'en' ? `${diffHr}h ago` : `${diffHr} 小时前`;
    const diffDays = Math.floor(diffHr / 24);
    if (diffDays < 30) return state.lang === 'en' ? `${diffDays}d ago` : `${diffDays} 天前`;
    const diffMonths = Math.floor(diffDays / 30);
    return state.lang === 'en' ? `${diffMonths}mo ago` : `${diffMonths} 个月前`;
  }

  function fmtDateOnly(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function fmtTimeShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  // ---------- Host Theme Sync (respects Antigravity light/dark; obsidian dark default) ----------
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, transparent)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();

    let theme = 'dark';
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    const alpha = nums.length >= 4 ? nums[3] : 1;
    if (nums.length >= 3 && alpha > 0) {
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.722 * b;
      theme = lum > 0.62 ? 'light' : 'dark';
    }
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });

  // ---------- Tooltip Helpers ----------
  const tipEl = $('chart-tip');
  function showTip(e, html) {
    tipEl.innerHTML = html;
    tipEl.classList.remove('hidden');
    const pad = 12;
    const x = Math.min(window.innerWidth - tipEl.offsetWidth - pad, e.clientX + 14);
    const y = Math.min(window.innerHeight - tipEl.offsetHeight - pad, e.clientY + 14);
    tipEl.style.left = `${Math.max(pad, x)}px`;
    tipEl.style.top = `${Math.max(pad, y)}px`;
  }
  function hideTip() {
    tipEl.classList.add('hidden');
  }

  // ---------- Sidecar Host API ----------
  const apiFetch = (url) => {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(url, { method: 'GET' });
  };

  function openFile(path) {
    const uri = state.snap?.allowedFiles?.[path];
    if (!uri) return;
    window.sidecar?.ui?.toggleAuxPane?.({ tabType: 'fileView', uri });
  }

  function openConversationInHost(convId) {
    if (!convId) return;
    window.sidecar?.ui?.toggleConversation?.(convId);
  }

  // ---------- Reusable Multicolor SVG Donut Renderer ----------
  function buildDonutSvg(segments, size, strokeWidth, centerVal, centerLbl, groupId) {
    const r = (size - strokeWidth) / 2;
    const cx = size / 2;
    const circ = 2 * Math.PI * r;
    const total = segments.reduce((a, s) => a + Math.max(0, s.value), 0);

    let offset = 0;
    const arcs =
      total > 0
        ? segments
            .filter((s) => s.value > 0)
            .map((s) => {
              const frac = s.value / total;
              const len = Math.max(0.8, frac * circ);
              const gap = segments.length > 1 ? Math.min(1.5, len * 0.2) : 0;
              const dash = `${Math.max(0.5, len - gap).toFixed(2)} ${(circ - Math.max(0.5, len - gap)).toFixed(2)}`;
              const html = `<circle class="donut-seg" data-dgroup="${esc(groupId)}" data-dkey="${esc(s.key)}" cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" stroke="${s.color}" stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(2)}" />`;
              offset += len;
              return html;
            })
            .join('')
        : `<circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" fill="none" stroke="var(--xr-track)" stroke-width="${strokeWidth}" />`;

    return `
      <div class="donut-svg-wrap" style="width:${size}px;height:${size}px">
        <svg class="donut-svg" viewBox="0 0 ${size} ${size}">
          <circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" fill="none" stroke="var(--xr-track)" stroke-width="${strokeWidth}" />
          ${arcs}
        </svg>
        <div class="donut-center">
          <div class="donut-center-val num">${esc(centerVal)}</div>
          <div class="donut-center-lbl">${esc(centerLbl)}</div>
        </div>
      </div>
    `;
  }

  function buildMiniRingSvg(segments, usedPct, usedTokText) {
    const size = 60;
    const sw = 5.5;
    const r = (size - sw) / 2;
    const cx = size / 2;
    const circ = 2 * Math.PI * r;
    const fillFrac = Math.min(1, Math.max(0, (Number(usedPct) || 0) / 100));
    const segTotal = segments.reduce((a, s) => a + Math.max(0, s.value), 0);

    let offset = 0;
    let arcs = '';
    if (fillFrac > 0 && segTotal > 0) {
      const activeArcLen = fillFrac * circ;
      arcs = segments
        .filter((s) => s.value > 0)
        .map((s) => {
          const len = Math.max(1.2, (s.value / segTotal) * activeArcLen);
          const dash = `${len.toFixed(2)} ${(circ - len).toFixed(2)}`;
          const out = `<circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" fill="none" stroke="${s.color}" stroke-width="${sw}" stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(2)}" />`;
          offset += len;
          return out;
        })
        .join('');
    } else if (fillFrac > 0) {
      const len = fillFrac * circ;
      arcs = `<circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" fill="none" stroke="var(--c-blue)" stroke-width="${sw}" stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" />`;
    }

    return `
      <div class="mini-ring-wrap">
        <svg class="mini-ring-svg" viewBox="0 0 ${size} ${size}">
          <circle cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" fill="none" stroke="var(--xr-track)" stroke-width="${sw}" />
          ${arcs}
        </svg>
        <div class="mini-ring-center">
          <span class="mini-ring-tok num">${esc(usedTokText)}</span>
          <span class="mini-ring-pct num">${Number(usedPct || 0).toFixed(1)}%</span>
        </div>
      </div>
    `;
  }

  function renderDonutPanel(containerId, items, totalVal, centerVal, centerLbl, groupId) {
    const el = $(containerId);
    if (!el) return;
    const svg = buildDonutSvg(items, 104, 13, centerVal, centerLbl, groupId);
    const legend = items
      .map((it) => {
        const pct = totalVal > 0 ? (it.value / totalVal) * 100 : 0;
        const pctText = pct > 0 && pct < 0.1 ? '<0.1%' : `${pct.toFixed(1)}%`;
        return `
          <div class="dleg-item" data-dgroup="${esc(groupId)}" data-dkey="${esc(it.key)}">
            <div class="dleg-top">
              <span class="dleg-name"><span class="leg-sq" style="background:${it.color}"></span><span>${esc(it.label)}</span></span>
              <span class="dleg-pct num">${esc(pctText)}</span>
            </div>
            <div class="dleg-sub num">${esc(it.sub)}</div>
          </div>
        `;
      })
      .join('');
    el.innerHTML = `${svg}<div class="donut-legend-grid">${legend}</div>`;
  }

  // ---------- MODE A: GLOBAL INSIGHTS BENTO DASHBOARD ----------
  function renderRangeChart(data) {
    const wrap = $('range-chart');
    const days = data.rangeUsage?.days || [];
    if (!days.length) {
      wrap.innerHTML = `<div class="muted-sm" style="padding:46px 0;text-align:center">${esc(t('noData'))}</div>`;
      return;
    }

    const w = Math.max(300, wrap.clientWidth || 360);
    const h = 144;
    const padL = 46;
    const padR = 44;
    const padT = 10;
    const padB = 22;
    const plotW = Math.max(60, w - padL - padR);
    const plotH = h - padT - padB;

    const maxTok = Math.max(1000, data.rangeUsage?.maxTokens || 0);
    const maxCost = Math.max(0.01, data.rangeUsage?.maxCostUsd || 0);

    // 4 horizontal gridlines
    const grid = [0, 0.25, 0.5, 0.75, 1]
      .map((f) => {
        const y = (padT + plotH * (1 - f)).toFixed(1);
        const lLbl = f === 0 ? '0' : fmtTok(maxTok * f);
        const rLbl = f === 0 ? '0' : fmtCost(maxCost * f);
        return `
          <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--xr-grid)" stroke-dasharray="2 3" />
          <text x="${padL - 5}" y="${Number(y) + 3}" text-anchor="end" fill="var(--xr-axis)" font-size="9.5" font-family="var(--xr-mono)">${esc(lLbl)}</text>
          <text x="${w - padR + 5}" y="${Number(y) + 3}" text-anchor="start" fill="var(--xr-axis)" font-size="9.5" font-family="var(--xr-mono)">${esc(rLbl)}</text>
        `;
      })
      .join('');

    const slotW = plotW / days.length;
    const barW = Math.max(2.5, Math.min(9, slotW * 0.34));
    const labelEvery = Math.max(1, Math.ceil(days.length / 6));

    const bars = days
      .map((d, i) => {
        const cx = padL + (i + 0.5) * slotW;
        const tokH = d.total > 0 ? Math.max(2.5, (d.total / maxTok) * plotH) : 0;
        const costH = d.costUsd > 0 ? Math.max(2.5, (d.costUsd / maxCost) * plotH) : 0;
        const x1 = (cx - barW - 0.5).toFixed(1);
        const x2 = (cx + 0.5).toFixed(1);
        const showLbl = i === 0 || i === days.length - 1 || i % labelEvery === 0;
        const xLbl = showLbl
          ? `<text x="${cx.toFixed(1)}" y="${h - 5}" text-anchor="middle" fill="var(--xr-axis)" font-size="9.5" font-family="var(--xr-mono)">${esc(d.date.slice(5))}</text>`
          : '';
        const dateHeading = d.endDate && d.endDate !== d.date ? `${d.date} ~ ${d.endDate}` : d.date;
        const tipData = esc(
          `<strong>${dateHeading}</strong><br/>Token: ${fmtTok(d.total)} (Cache ${fmtTok(d.cacheRead)})<br/>${state.lang === 'en' ? 'Est. Cost' : '预估费用'}: ${fmtCost(d.costUsd)}<br/>${state.lang === 'en' ? 'Turns' : '调用次数'}: ${d.steps}`
        );
        const pickAttr =
          d.endDate && d.endDate !== d.date
            ? `data-pick-range="${esc(d.date)}|${esc(d.endDate)}"`
            : `data-pick-day="${esc(d.date)}"`;
        return `
          ${xLbl}
          <rect class="bar-hit" x="${(padL + i * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" rx="2" fill="transparent" data-tip="${tipData}" ${pickAttr} style="cursor:pointer" />
          ${tokH > 0 ? `<rect x="${x1}" y="${(padT + plotH - tokH).toFixed(1)}" width="${barW.toFixed(1)}" height="${tokH.toFixed(1)}" rx="1.5" fill="var(--c-blue)" style="pointer-events:none" />` : ''}
          ${costH > 0 ? `<rect x="${x2}" y="${(padT + plotH - costH).toFixed(1)}" width="${barW.toFixed(1)}" height="${costH.toFixed(1)}" rx="1.5" fill="var(--c-green)" style="pointer-events:none" />` : ''}
        `;
      })
      .join('');

    wrap.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${grid}${bars}</svg>`;
  }

  function renderCalendarHeatmap(data) {
    const wrap = $('cal-heatmap');
    const allDays = data.heatmap?.days || [];
    if (!allDays.length) {
      wrap.innerHTML = `<div class="muted-sm">${esc(t('noData'))}</div>`;
      return;
    }

    // Show crisp 10-week (70-day) calendar aligned to Monday rows (matching dsh-context card!)
    const recent = allDays.slice(-70);
    // Align start to Monday (weekday === 1)
    const firstDow = (recent[0].weekday + 6) % 7; // Mon=0 .. Sun=6
    const padded = [...Array(firstDow).fill(null), ...recent];
    const weeks = Math.ceil(padded.length / 7);

    const maxVal =
      state.hmMetric === 'sessions'
        ? Math.max(1, data.heatmap?.maxDaySessions || 1)
        : Math.max(1, data.heatmap?.maxDayTokens || 1);

    // Month labels per column
    const months = [];
    let lastMonth = -1;
    for (let col = 0; col < weeks; col++) {
      const sample = padded[col * 7] || padded.slice(col * 7, col * 7 + 7).find(Boolean);
      const m = sample ? sample.month : -1;
      if (m > 0 && m !== lastMonth) {
        months.push(state.lang === 'en' ? ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m - 1] : `${m}月`);
        lastMonth = m;
      } else {
        months.push('');
      }
    }

    const wd = t('weekdays');
    const cellsHtml = padded
      .map((d) => {
        if (!d) return `<span class="hm-sq" style="opacity:0;pointer-events:none"></span>`;
        const val = state.hmMetric === 'sessions' ? d.sessions : d.total;
        let lv = 0;
        if (val > 0) {
          const ratio = val / maxVal;
          lv = ratio > 0.72 ? 4 : ratio > 0.4 ? 3 : ratio > 0.14 ? 2 : 1;
        }
        const isSel = state.selectedDay === d.date;
        const inCustom =
          Boolean(state.customFrom && state.customTo) &&
          d.date >= state.customFrom &&
          d.date <= state.customTo;
        const tip = esc(
          `<strong>${d.date}</strong><br/>Token: ${fmtTok(d.total)}<br/>${state.lang === 'en' ? 'Sessions' : '会话'}: ${d.sessions} · ${state.lang === 'en' ? 'Turns' : '调用'}: ${d.steps}`
        );
        return `<span class="hm-sq lv${lv}${isSel ? ' selected-day' : inCustom ? ' in-custom-range' : ''}" data-pick-day="${esc(d.date)}" data-tip="${tip}"></span>`;
      })
      .join('');

    wrap.innerHTML = `
      <div class="cal-grid-outer">
        <div class="cal-months">${months.map((m) => `<span>${esc(m)}</span>`).join('')}</div>
        <div class="cal-weekdays">
          <span>${esc(wd[0])}</span>
          <span></span>
          <span>${esc(wd[1])}</span>
          <span></span>
          <span>${esc(wd[2])}</span>
          <span></span>
          <span></span>
        </div>
        <div class="cal-cells">${cellsHtml}</div>
      </div>
    `;
  }

  function renderDistList(containerId, items, maxVal, formatVal, colors = JEWEL_PALETTE) {
    const el = $(containerId);
    if (!items || !items.length) {
      el.innerHTML = `<div class="muted-xs" style="padding:18px 0;text-align:center">${esc(t('noData'))}</div>`;
      return;
    }
    const denom = Math.max(1, maxVal);
    el.innerHTML = items
      .map((it, idx) => {
        const col = colors[idx % colors.length];
        const pct = Math.max(2, Math.min(100, (it.barVal / denom) * 100));
        return `
          <div class="dist-row">
            <div class="dist-row-top">
              <span class="dist-name" title="${esc(it.name)}"><span class="dist-dot" style="background:${col}"></span><span>${esc(it.name)}</span></span>
              <span class="dist-val num">${esc(formatVal(it))}</span>
            </div>
            <div class="dist-bar-bg"><div class="dist-bar-fill" style="width:${pct.toFixed(1)}%;background:${col}"></div></div>
          </div>
        `;
      })
      .join('');
  }

  function renderSessionCards(data) {
    const allSessions = data.sessions || [];
    const activeHostId = window.sidecar?.conversationId || '';

    // Workspace chips
    const wsCounts = new Map();
    for (const s of allSessions) {
      wsCounts.set(s.workspace, (wsCounts.get(s.workspace) || 0) + 1);
    }
    const wsChips = [
      { key: '', label: `${state.lang === 'en' ? 'All' : '全部'} ${allSessions.length}` },
      ...[...wsCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([ws, cnt]) => ({ key: ws, label: `${ws} ${cnt}` })),
    ];
    $('ws-filter-chips').innerHTML = wsChips
      .map(
        (c) =>
          `<button type="button" class="ws-chip${state.wsFilter === c.key ? ' on' : ''}" data-ws-chip="${esc(c.key)}">${esc(c.label)}</button>`
      )
      .join('');

    // Filter + Sort
    const q = state.sessSearch.trim().toLowerCase();
    let list = allSessions.filter((s) => {
      if (state.wsFilter && s.workspace !== state.wsFilter) return false;
      if (state.sessType === 'main' && s.isSubagent) return false;
      if (state.sessType === 'sub' && !s.isSubagent) return false;
      if (
        q &&
        !s.title.toLowerCase().includes(q) &&
        !s.workspace.toLowerCase().includes(q) &&
        !s.modelLabel.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    if (state.sessSort === 'tokens') {
      list = [...list].sort((a, b) => b.totalTokens - a.totalTokens);
    } else if (state.sessSort === 'context') {
      list = [...list].sort((a, b) => b.latestPromptTokens - a.latestPromptTokens);
    } else {
      list = [...list].sort((a, b) => b.lastActiveMs - a.lastActiveMs);
    }

    $('sess-count-badge').textContent = String(list.length);

    if (!list.length) {
      $('sess-cards-grid').innerHTML = `<div class="empty-box" style="grid-column:1/-1"><div class="muted-sm">${esc(t('noData'))}</div></div>`;
      return;
    }

    $('sess-cards-grid').innerHTML = list
      .map((s, idx) => {
        const isCurrent = activeHostId ? s.conversationId === activeHostId : idx === 0 && !s.isSubagent;
        const ring = buildMiniRingSvg(s.ringSegments || [], s.contextPercent, fmtTok(s.latestPromptTokens));
        const turnsText =
          state.lang === 'en'
            ? `${s.userTurns}T · ${s.stepCount} steps`
            : `${s.userTurns} 轮 ${s.stepCount} 步`;
        const cacheCls =
          s.cacheHitRatio >= 80 ? 'c-emerald' : s.cacheHitRatio >= 45 ? 'c-amber' : 'c-red';
        const speedText = s.outputTokPerSec > 0 ? `${s.outputTokPerSec} tok/s` : '-- tok/s';
        return `
          <button type="button" class="sess-card${isCurrent ? ' active-sess' : ''}" data-open-session="${esc(s.conversationId)}">
            <div class="sc-head">
              <span class="sc-title" title="${esc(s.title)}">${esc(s.title)}</span>
              <div class="sc-meta-right">
                <div class="sc-badges">
                  ${isCurrent ? `<span class="badge-cur">${esc(t('curBadge'))}</span>` : ''}
                  ${s.isSubagent ? `<span class="badge-sub">${esc(t('subBadge'))}</span>` : ''}
                  <span class="muted-xs">${esc(fmtRelativeAge(s.lastActiveAt))}</span>
                </div>
                <span class="muted-xs num">${esc(fmtDateOnly(s.lastActiveAt))}</span>
              </div>
            </div>
            <span class="sc-ws-pill">${esc(s.workspace)}</span>
            <div class="sc-body">
              ${ring}
              <div class="sc-kv">
                <div class="sc-kv-row"><span class="sc-kv-k">${esc(t('turnsLabel'))}</span><span class="sc-kv-v num">${esc(turnsText)}</span></div>
                <div class="sc-kv-row"><span class="sc-kv-k">${esc(t('totalTokLabel'))}</span><span class="sc-kv-v num">${fmtTok(s.totalTokens)}</span></div>
                <div class="sc-kv-row"><span class="sc-kv-k">${esc(t('estCostLabel'))}</span><span class="sc-kv-v num">${fmtCost(s.estimatedCostUsd)}</span></div>
              </div>
            </div>
            <div class="sc-tele-bar num">
              <span class="sc-tele-item"><span class="sc-tele-dot" style="background:var(--c-cyan)"></span><span class="${s.outputTokPerSec > 0 ? 'c-cyan' : ''}">${esc(speedText)}</span></span>
              <span class="sc-tele-item"><span class="sc-tele-dot" style="background:var(--c-emerald)"></span><span>${esc(t('cacheHitLabel'))}</span> <strong class="${cacheCls}">${Number(s.cacheHitRatio || 0).toFixed(1)}%</strong></span>
            </div>
          </button>
        `;
      })
      .join('');
  }

  function renderDashboard(data) {
    if (!data) return;
    const s = data.summary || {};

    // Top date badge & custom picker button state
    const hasCustom = Boolean(state.selectedDay || (state.customFrom && state.customTo));
    $('range-badge').textContent = state.selectedDay
      ? `${state.selectedDay}`
      : `${data.range?.from || '--'} → ${data.range?.to || '--'}`;
    $('btn-date-picker').classList.toggle('has-custom', hasCustom);
    $('btn-clear-day').classList.toggle('hidden', !hasCustom);
    document.querySelectorAll('[data-range]').forEach((b) => {
      b.classList.toggle('on', !hasCustom && b.dataset.range === state.range);
    });
    document.querySelectorAll('[data-hm]').forEach((b) => {
      b.classList.toggle('on', b.dataset.hm === state.hmMetric);
    });
    document.querySelectorAll('[data-sort]').forEach((b) => {
      b.classList.toggle('on', b.dataset.sort === state.sessSort);
    });

    // Row 1: 6 KPIs
    $('dk-sessions').textContent = fmtCount(s.sessionCount || 0);
    $('dk-sessions-sub').textContent =
      state.lang === 'en'
        ? `${s.subagentSessions || 0} subagents`
        : `含子代理 ${s.subagentSessions || 0} 个`;

    $('dk-tokens').textContent = fmtTok(s.totalTokens || 0);
    $('dk-tokens-sub').textContent =
      state.lang === 'en' ? `Turns ${s.totalUserTurns || 0}` : `轮次 ${s.totalUserTurns || 0}`;

    $('dk-cost').textContent = fmtCost(s.estimatedCostUsd || 0);
    $('dk-cost-sub').textContent =
      state.lang === 'en'
        ? `Priced ${s.pricedSessions || 0}/${s.sessionCount || 0}`
        : `已计价 ${s.pricedSessions || 0}/${s.sessionCount || 0} 个会话`;

    $('dk-cache').textContent = `${Number(s.avgCacheHitRatio || 0).toFixed(2)}%`;
    $('dk-cache-sub').textContent =
      state.lang === 'en'
        ? `Across ${s.cachedSessions || 0} sessions`
        : `含 ${s.cachedSessions || 0} 个会话`;

    $('dk-tools').textContent = fmtCount(s.totalToolCalls || 0);
    $('dk-tools-sub').textContent =
      state.lang === 'en'
        ? `Exec ${fmtDur(s.toolExecMs)}`
        : `工具执行 ${fmtDur(s.toolExecMs)}`;

    $('dk-active').textContent = fmtDur(s.totalActiveMs);
    $('dk-active-sub').textContent =
      state.lang === 'en'
        ? `Model calls ${fmtCount(s.modelCalls || 0)}`
        : `模型调用 ${fmtCount(s.modelCalls || 0)}`;

    // Row 1 middle & right
    renderRangeChart(data);
    renderCalendarHeatmap(data);

    // Row 2 Left: Token Breakdown Donut
    const tc = data.tokenBreakdown?.categories || {};
    const tokItems = [
      { key: 'systemPrompt', color: '#14b8a6', label: state.lang === 'en' ? 'System prompt' : '系统提示词', value: tc.systemPrompt || 0, sub: `≈${fmtTok(tc.systemPrompt || 0)}` },
      { key: 'toolDefs', color: '#f59e0b', label: state.lang === 'en' ? 'Tool defs' : '工具定义', value: tc.toolDefs || 0, sub: `≈${fmtTok(tc.toolDefs || 0)}` },
      { key: 'userMessages', color: '#22c55e', label: state.lang === 'en' ? 'User msgs' : '用户消息', value: tc.userMessages || 0, sub: `≈${fmtTok(tc.userMessages || 0)}` },
      { key: 'injections', color: '#ef4444', label: state.lang === 'en' ? 'Injections' : '注入内容', value: tc.injections || 0, sub: `≈${fmtTok(tc.injections || 0)}` },
      { key: 'skillInjections', color: '#06b6d4', label: state.lang === 'en' ? 'Skills' : '技能注入', value: tc.skillInjections || 0, sub: `≈${fmtTok(tc.skillInjections || 0)}` },
      { key: 'toolCalls', color: '#3b82f6', label: state.lang === 'en' ? 'Tool calls' : '工具调用', value: tc.toolCalls || 0, sub: `≈${fmtTok(tc.toolCalls || 0)}` },
      { key: 'thinking', color: '#a855f7', label: state.lang === 'en' ? 'Thinking' : '模型思考', value: tc.thinking || 0, sub: `≈${fmtTok(tc.thinking || 0)}` },
      { key: 'replies', color: '#ec4899', label: state.lang === 'en' ? 'Replies' : '模型回复', value: tc.replies || 0, sub: `≈${fmtTok(tc.replies || 0)}` },
      ...(tc.unattributed > 0
        ? [{ key: 'unattributed', color: '#64748b', label: state.lang === 'en' ? 'Other' : '未归属', value: tc.unattributed, sub: `≈${fmtTok(tc.unattributed)}` }]
        : []),
    ];
    renderDonutPanel(
      'dash-token-donut',
      tokItems,
      data.tokenBreakdown?.total || 0,
      fmtTok(data.tokenBreakdown?.total || 0),
      t('tokUsageCenter'),
      'dash-tok'
    );

    // Row 2 Right: Timing Breakdown Donut
    const tm = data.timingBreakdown || {};
    $('dash-speed').textContent = `${t('speedPrefix')} ${tm.outputTokPerSec || 0} tok/s`;
    const timeItems = [
      { key: 'wait', color: '#6366f1', label: state.lang === 'en' ? 'Model wait' : '模型等待', value: tm.modelWaitMs || 0, sub: `${fmtDur(tm.modelWaitMs)} · ${fmtCount(tm.modelCalls || 0)}${state.lang === 'en' ? 'x' : '次'}` },
      { key: 'think', color: '#a855f7', label: state.lang === 'en' ? 'Thinking' : '模型思考', value: tm.modelThinkMs || 0, sub: fmtDur(tm.modelThinkMs) },
      { key: 'reply', color: '#ec4899', label: state.lang === 'en' ? 'Reply gen' : '模型回复', value: tm.modelReplyMs || 0, sub: fmtDur(tm.modelReplyMs) },
      { key: 'targs', color: '#f59e0b', label: state.lang === 'en' ? 'Tool args' : '工具参数', value: tm.toolArgsMs || 0, sub: fmtDur(tm.toolArgsMs) },
      { key: 'texec', color: '#10b981', label: state.lang === 'en' ? 'Tool exec' : '工具执行', value: tm.toolExecMs || 0, sub: `${fmtDur(tm.toolExecMs)} · ${fmtCount(tm.toolCalls || 0)}${state.lang === 'en' ? 'x' : '次'}` },
      { key: 'other', color: '#64748b', label: state.lang === 'en' ? 'Overhead' : '其他开销', value: tm.otherMs || 0, sub: fmtDur(tm.otherMs) },
    ];
    renderDonutPanel(
      'dash-timing-donut',
      timeItems,
      tm.totalMs || 0,
      fmtDur(tm.totalMs || 0),
      t('activeCenter'),
      'dash-time'
    );

    // Row 3: 4 Distribution Cards
    const dist = data.distributions || {};
    const projs = dist.projects || [];
    $('dist-projects-meta').textContent =
      state.lang === 'en'
        ? `${t('allTime')} · ${projs.length} · ${fmtTok(dist.totalProjectTokens || 0)}`
        : `${t('allTime')}  ${projs.length} 个项目 · ${fmtTok(dist.totalProjectTokens || 0)}`;
    renderDistList(
      'dist-projects-list',
      projs.map((p) => ({ name: p.name, barVal: p.tokens, sessions: p.sessions, tokens: p.tokens })),
      projs[0]?.tokens || 1,
      (p) => `×${p.sessions} · ${fmtTok(p.tokens)}`,
      ['#a855f7', '#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#14b8a6']
    );

    const sk = dist.skills || [];
    $('dist-skills-meta').textContent =
      state.lang === 'en'
        ? `${t('allTime')} · ${dist.uniqueSkills || 0} · ${dist.totalSkillLoads || 0}x`
        : `${t('allTime')}  ${dist.uniqueSkills || 0} 个技能 · ${dist.totalSkillLoads || 0} 次加载`;
    renderDistList(
      'dist-skills-list',
      sk.map((x) => ({ name: x.name, barVal: x.count, count: x.count })),
      sk[0]?.count || 1,
      (x) => `×${x.count}`,
      ['#22c55e', '#14b8a6', '#3b82f6', '#ec4899', '#a855f7', '#f59e0b']
    );

    const tl = dist.tools || [];
    $('dist-tools-meta').textContent =
      state.lang === 'en'
        ? `${t('allTime')} · ${dist.uniqueTools || 0} · ${fmtCount(dist.totalToolCalls || 0)}`
        : `${t('allTime')}  ${dist.uniqueTools || 0} 个工具 · ${fmtCount(dist.totalToolCalls || 0)} 次调用`;
    renderDistList(
      'dist-tools-list',
      tl.map((x) => ({ name: x.name, barVal: x.count, count: x.count })),
      tl[0]?.count || 1,
      (x) => `×${fmtCount(x.count)}`,
      ['#f59e0b', '#ea580c', '#22c55e', '#10b981', '#06b6d4', '#3b82f6', '#a855f7', '#ec4899']
    );

    const cm = dist.commands || [];
    $('dist-commands-meta').textContent =
      state.lang === 'en'
        ? `${t('allTime')} · ${dist.uniqueCommands || 0} · ${fmtCount(dist.totalCommandRuns || 0)}`
        : `${t('allTime')}  ${dist.uniqueCommands || 0} 个程序 · ${fmtCount(dist.totalCommandRuns || 0)} 次执行`;
    renderDistList(
      'dist-commands-list',
      cm.map((x) => ({ name: x.name, barVal: x.count, count: x.count })),
      cm[0]?.count || 1,
      (x) => `×${fmtCount(x.count)}`,
      ['#f59e0b', '#eab308', '#a855f7', '#10b981', '#3b82f6', '#06b6d4', '#ec4899', '#ef4444']
    );

    // Row 4: Session Cards
    renderSessionCards(data);
  }

  // ---------- MODE B: SINGLE-SESSION DEEP X-RAY ----------
  function applyHoverKey(key) {
    state.hoverKey = key;
    document.querySelectorAll('#sview-xray .bar-seg, #sview-xray .tm-rect, #sview-xray .grid-cell[data-cat], #sview-xray .donut-seg').forEach((el) => {
      const k = el.dataset.cat || el.dataset.dkey;
      if (!key) {
        el.classList.remove('dim', 'hot');
      } else if (k === key) {
        el.classList.remove('dim');
        el.classList.add('hot');
      } else {
        el.classList.remove('hot');
        el.classList.add('dim');
      }
    });
    document.querySelectorAll('#sview-xray .group-item[data-cat], #sview-xray .dleg-item').forEach((el) => {
      const k = el.dataset.cat || el.dataset.dkey;
      el.classList.toggle('hot', Boolean(key && k === key));
      el.classList.toggle('dim', Boolean(key && k !== key && el.classList.contains('dleg-item')));
    });
  }

  function renderSessionXray(snap) {
    const limit = snap.contextLimit || 256000;
    const used = snap.usedTokens || 0;
    const pct = snap.usedPercent || 0;
    const groups = snap.breakdown?.groups || [];
    const th = snap.diagnostics?.thresholds || state.thresholds;

    const pctEl = $('ov-pct');
    pctEl.textContent = `${pct}%`;
    pctEl.classList.toggle('crit', pct >= th.critPct);
    pctEl.classList.toggle('warn', pct >= th.warnPct && pct < th.critPct);
    $('ov-ratio').textContent = `${fmtTok(used)} / ${fmtLimit(limit)}`;

    // Diagnostics alert bar
    const banner = $('diag-banner');
    const topAlert = (snap.diagnostics?.findings || []).find((f) => f.severity === 'critical' || f.severity === 'warn');
    if (topAlert) {
      banner.className = `alert-bar${topAlert.severity === 'critical' ? ' critical' : ''}`;
      banner.innerHTML = `<span><strong>${esc(state.lang === 'en' ? topAlert.titleEn : topAlert.titleZh)}</strong> · <span class="muted-sm">${esc(state.lang === 'en' ? topAlert.actionEn : topAlert.actionZh)}</span></span><span class="num">${esc(topAlert.metric || '')}</span>`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    const spd = snap.speed || {};
    const shownSpeed = spd.displayTokPerSec || spd.latestTokPerSec || spd.avgTokPerSec || 0;
    const speedEl = $('kpi-speed');
    speedEl.textContent = shownSpeed > 0 ? `${shownSpeed} tok/s` : '--';
    speedEl.className = `num${shownSpeed > 0 ? ' c-cyan' : ''}`;
    $('kpi-speed-sub').textContent =
      spd.avgTokPerSec > 0
        ? state.lang === 'en'
          ? `avg ${spd.avgTokPerSec} · peak ${spd.peakTokPerSec}`
          : `均 ${spd.avgTokPerSec} · 峰 ${spd.peakTokPerSec}`
        : state.lang === 'en'
          ? 'awaiting reply'
          : '等待响应';

    const ttftVal = spd.latestTtftSec || spd.avgTtftSec || 0;
    $('kpi-ttft').textContent = ttftVal > 0 ? `${ttftVal.toFixed(2)}s` : '--';
    $('kpi-ttft-sub').textContent =
      spd.avgTtftSec > 0
        ? state.lang === 'en'
          ? `avg ${spd.avgTtftSec.toFixed(2)}s`
          : `均值 ${spd.avgTtftSec.toFixed(2)}s`
        : state.lang === 'en'
          ? 'DB timing'
          : '需 DB 耗时';

    const cache = snap.cache || {};
    const cacheColorCls = (r) => (r >= 80 ? ' c-emerald' : r >= 45 ? ' c-amber' : ' c-red');
    const lastCacheEl = $('kpi-last-cache');
    lastCacheEl.textContent = cache.lastPromptTokens > 0 ? `${cache.cacheHitRatio}%` : '--';
    lastCacheEl.className = `num${cache.lastPromptTokens > 0 ? cacheColorCls(cache.cacheHitRatio) : ''}`;
    $('kpi-last-cache-sub').textContent =
      cache.lastPromptTokens > 0 ? `${fmtTok(cache.cachedTokens)} / ${fmtTok(cache.lastPromptTokens)}` : '--';

    const sessCacheEl = $('kpi-sess-cache');
    sessCacheEl.textContent = cache.cumulativeInputTokens > 0 ? `${cache.sessionCacheHitRatio}%` : '--';
    sessCacheEl.className = `num${cache.cumulativeInputTokens > 0 ? cacheColorCls(cache.sessionCacheHitRatio) : ''}`;
    $('kpi-sess-cache-sub').textContent =
      cache.cumulativeInputTokens > 0 ? `${fmtTok(cache.cumulativeCachedTokens)} hit` : '--';

    $('kpi-free').textContent = fmtTok(snap.freeTokens);
    $('kpi-free-sub').textContent = `${(100 - pct).toFixed(1)}% free`;

    const cpCount = snap.compaction?.count || 0;
    $('kpi-compaction').textContent = cpCount > 0 ? `${cpCount}x` : '0';
    $('kpi-compaction-sub').textContent = cpCount > 0 ? `-${fmtTok(snap.compaction.totalSavedTokens)}` : '--';

    document.querySelectorAll('[data-viz]').forEach((b) => b.classList.toggle('on', b.dataset.viz === state.viz));
    $('viz-donut').classList.toggle('hidden', state.viz !== 'donut');
    $('viz-bar').classList.toggle('hidden', state.viz !== 'bar');
    $('viz-treemap').classList.toggle('hidden', state.viz !== 'treemap');
    $('viz-grid').classList.toggle('hidden', state.viz !== 'grid');

    // 1. Donut view
    const donutItems = groups.map((g) => ({
      key: g.key,
      color: g.colorVar,
      label: state.lang === 'en' ? g.labelEn : g.labelZh,
      value: g.tokens,
      sub: `≈${fmtTok(g.tokens)}`,
    }));
    renderDonutPanel('viz-donut', donutItems, Math.max(used, 1), fmtTok(used), `${pct}%`, 'sess-tok');

    // 2. Stacked Bar
    const denom = Math.max(limit, used, 1);
    $('viz-bar').innerHTML = groups
      .map((g) => {
        const w = Math.max(0.6, (g.tokens / denom) * 100);
        const lbl = state.lang === 'en' ? g.labelEn : g.labelZh;
        return `<div class="bar-seg" data-cat="${esc(g.key)}" style="width:${w.toFixed(3)}%;background:${g.colorVar}" title="${esc(lbl)}: ${fmtTok(g.tokens)} (${g.pctOfLimit}%)"></div>`;
      })
      .join('');

    // 3. Squarified Treemap
    const rects = snap.treemapRects || [];
    $('viz-treemap').innerHTML = rects
      .map((r) => {
        const lbl = state.lang === 'en' ? r.labelEn : r.labelZh;
        const showText = r.w >= 12 && r.h >= 18;
        const showVal = r.w >= 10 && r.h >= 28;
        return `<div class="tm-rect" data-cat="${esc(r.key)}" data-toggle-group="${esc(r.key)}" style="left:${r.x.toFixed(2)}%;top:${r.y.toFixed(2)}%;width:${r.w.toFixed(2)}%;height:${r.h.toFixed(2)}%;background:${r.colorVar}" title="${esc(lbl)}: ${fmtTok(r.tokens)} (${r.pctOfLimit}%)">${showText ? `<span class="tm-name">${esc(lbl)}</span>` : ''}${showVal ? `<span class="tm-val">${fmtTok(r.tokens)}</span>` : ''}</div>`;
      })
      .join('');

    // 4. 10x10 Grid
    const cells = [];
    for (const g of groups) {
      const cnt = Math.max(g.tokens > 0 ? 1 : 0, Math.round((g.tokens / denom) * 100));
      const lbl = state.lang === 'en' ? g.labelEn : g.labelZh;
      for (let i = 0; i < cnt && cells.length < 100; i++) {
        cells.push(`<span class="grid-cell" data-cat="${esc(g.key)}" style="background:${g.colorVar}" title="${esc(lbl)}: ${fmtTok(g.tokens)}"></span>`);
      }
    }
    while (cells.length < 100) cells.push(`<span class="grid-cell free" title="${esc(t('kpi.free'))}: ${fmtTok(snap.freeTokens)}"></span>`);
    $('viz-grid').innerHTML = cells.join('');

    // 8-group breakdown + child drilldown
    $('ov-breakdown-sub').textContent = `${groups.length} groups · ${fmtTok(snap.breakdown?.groupTotal || used)}`;
    $('ov-groups').innerHTML = groups
      .map((g) => {
        const lbl = state.lang === 'en' ? g.labelEn : g.labelZh;
        const expanded = state.expandedGroups.has(g.key);
        const hasChildren = g.children && g.children.length > 0;
        let childrenHtml = '';
        if (expanded && hasChildren) {
          const q = (state.childQueries.get(g.key) || '').toLowerCase();
          const filtered = q ? g.children.filter((c) => c.label.toLowerCase().includes(q)) : g.children;
          const searchBox =
            g.children.length > 6
              ? `<input class="dark-input" style="height:24px;margin-bottom:4px" type="search" data-child-search="${esc(g.key)}" value="${esc(state.childQueries.get(g.key) || '')}" placeholder="${esc(t('search.child'))}" />`
              : '';
          const rows = filtered
            .slice(0, 80)
            .map(
              (c) =>
                `<div class="child-row"><span class="child-lbl" title="${esc(c.label)}">${esc(c.label)}</span><span class="num muted-xs">${fmtTok(c.tokens)} (${c.pctOfGroup}%)</span></div>`
            )
            .join('');
          childrenHtml = `<div class="group-children">${searchBox}${rows || `<span class="muted-xs">${esc(t('noData'))}</span>`}</div>`;
        }
        return `
          <div class="group-item" data-cat="${esc(g.key)}">
            <button type="button" class="group-row" data-toggle-group="${esc(g.key)}">
              <span class="leg-sq" style="background:${g.colorVar}"></span>
              <span class="g-name">${esc(lbl)}</span>
              ${hasChildren ? `<span class="g-count">${g.children.length}${expanded ? ' ▾' : ' ▸'}</span>` : '<span></span>'}
              <span class="g-tok num">${fmtTok(g.tokens)}</span>
              <span class="g-pct num">${g.pctOfLimit.toFixed(1)}%</span>
            </button>
            ${childrenHtml}
          </div>
        `;
      })
      .join('');
  }

  function getMetricVal(step) {
    if (state.metric === 'uncached') return step.uncachedTokens || 0;
    if (state.metric === 'output') return (step.outputTokens || 0) + (step.thinkingTokens || 0);
    if (state.metric === 'speed') return step.tokPerSec || 0;
    if (state.metric === 'cache') return step.cacheHitRatio || 0;
    return step.promptTokens || 0;
  }

  function formatMetricAxis(val) {
    if (state.metric === 'speed') return `${Math.round(val)}`;
    if (state.metric === 'cache') return `${Math.round(val)}%`;
    return fmtTok(val);
  }

  function formatMetricTooltip(step, val) {
    if (state.metric === 'speed') {
      return `Step #${step.stepIndex} · ${val > 0 ? `${val} tok/s` : '--'} (Out ${fmtTok(step.outputTokens)})`;
    }
    if (state.metric === 'cache') {
      return `Step #${step.stepIndex} · Cache ${val}% (${fmtTok(step.cachedTokens)} / ${fmtTok(step.promptTokens)})`;
    }
    return `Step #${step.stepIndex} · ${fmtTok(val)} (${fmtDelta(step.deltaTokens)})`;
  }

  function renderTimeline(snap) {
    const steps = snap.details?.stepBrowser || [];
    const canvas = $('timeline-canvas');
    if (!steps.length) {
      canvas.innerHTML = `<div class="muted-sm" style="padding:36px;text-align:center">${esc(t('noData'))}</div>`;
      return;
    }
    const scrollWrap = $('timeline-scroll');
    const baseW = Math.max(scrollWrap.clientWidth || 320, 320);
    const width = Math.max(baseW, Math.round(Math.max(baseW, steps.length * 26) * state.zoom));
    const height = 164;
    const padL = 46;
    const padR = 16;
    const padT = 18;
    const padB = 24;
    const plotW = Math.max(40, width - padL - padR);
    const plotH = height - padT - padB;
    const vals = steps.map(getMetricVal);
    const maxVal = state.metric === 'cache' ? 100 : Math.max(...vals, state.metric === 'speed' ? 50 : 100);
    const xOf = (i) => (steps.length === 1 ? padL + plotW / 2 : padL + (i / (steps.length - 1)) * plotW);
    const yOf = (v) => padT + plotH - (Math.max(0, v) / maxVal) * plotH;
    const pts = steps.map((s, i) => `${xOf(i).toFixed(1)},${yOf(vals[i]).toFixed(1)}`);
    const areaPts = `${xOf(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${pts.join(' ')} ${xOf(steps.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)}`;
    const strokeColor =
      state.metric === 'uncached'
        ? 'var(--c-amber)'
        : state.metric === 'output'
          ? 'var(--c-purple)'
          : state.metric === 'speed'
            ? 'var(--c-cyan)'
            : state.metric === 'cache'
              ? 'var(--c-emerald)'
              : 'var(--c-blue)';

    const grid = [0, 0.5, 1]
      .map((f) => {
        const y = (padT + plotH * (1 - f)).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="var(--xr-grid)" stroke-dasharray="2 3"/><text x="${padL - 5}" y="${Number(y) + 3}" text-anchor="end" fill="var(--xr-axis)" font-size="10" font-family="var(--xr-mono)">${esc(formatMetricAxis(maxVal * f))}</text>`;
      })
      .join('');

    const cpLines = steps
      .map((s, i) =>
        s.compacted
          ? `<line x1="${xOf(i).toFixed(1)}" y1="${padT}" x2="${xOf(i).toFixed(1)}" y2="${padT + plotH}" stroke="var(--c-amber)" stroke-width="1.5" stroke-dasharray="4 3"/><text x="${(xOf(i) + 3).toFixed(1)}" y="${padT + 10}" fill="var(--c-amber)" font-size="9.5" font-weight="600">✂ ${esc(fmtDelta(s.deltaTokens))}</text>`
          : ''
      )
      .join('');

    const nodes = steps
      .map((s, i) => {
        const cx = xOf(i).toFixed(1);
        const cy = yOf(vals[i]).toFixed(1);
        const sel = s.stepIndex === state.selectedStepIndex;
        const fill = s.compacted ? 'var(--c-amber)' : sel ? '#ffffff' : strokeColor;
        const r = sel ? 5.5 : steps.length > 60 ? 2.8 : 3.8;
        const xLbl = i === 0 || i === steps.length - 1 || i % Math.max(1, Math.ceil(steps.length / 8)) === 0
          ? `<text x="${cx}" y="${height - 6}" text-anchor="middle" fill="var(--xr-axis)" font-size="9.5" font-family="var(--xr-mono)">#${s.stepIndex}</text>`
          : '';
        return `${xLbl}<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${strokeColor}" stroke-width="${sel ? 2 : 1.2}" data-select-step="${s.stepIndex}" style="cursor:pointer"><title>${esc(formatMetricTooltip(s, vals[i]))}</title></circle>`;
      })
      .join('');

    canvas.style.width = `${width}px`;
    canvas.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${grid}${cpLines}<polygon points="${areaPts}" fill="${strokeColor}" fill-opacity="0.14"/><polyline points="${pts.join(' ')}" fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${nodes}</svg>`;
  }

  function renderSessionBrowser(snap) {
    const steps = snap.details?.stepBrowser || [];
    if (steps.length && (state.selectedStepIndex == null || !steps.some((s) => s.stepIndex === state.selectedStepIndex))) {
      state.selectedStepIndex = steps[steps.length - 1].stepIndex;
    }
    document.querySelectorAll('[data-metric]').forEach((b) => b.classList.toggle('on', b.dataset.metric === state.metric));
    $('zoom-reset').textContent = `${state.zoom.toFixed(1).replace(/\.0$/, '')}x`;
    renderTimeline(snap);

    $('br-step-count').textContent = `${steps.length} steps`;
    $('br-step-list').innerHTML = [...steps]
      .reverse()
      .map((s) => {
        const sel = s.stepIndex === state.selectedStepIndex;
        const deltaCls = s.deltaTokens > 0 ? 'delta-up' : s.deltaTokens < 0 ? 'delta-down' : '';
        return `
          <button type="button" class="step-row${sel ? ' selected' : ''}" data-select-step="${s.stepIndex}">
            <div class="step-row-top">
              <span class="num"><strong>#${s.stepIndex}</strong> <span class="muted-xs">${esc(fmtTimeShort(s.createdAt))}</span></span>
              <span class="num"><strong>${fmtTok(s.promptTokens)}</strong> <span class="${deltaCls}">(${fmtDelta(s.deltaTokens)})</span></span>
            </div>
            <div class="step-row-meta">
              <span>${esc(s.modelLabel || '')}</span>
              ${s.tokPerSec > 0 ? `<span class="tag tag-speed num">${s.tokPerSec} tok/s</span>` : ''}
              <span class="tag ${s.cacheHitRatio >= 80 ? 'tag-loaded' : s.cacheHitRatio >= 45 ? 'tag-warn' : 'tag-crit'} num">Cache ${s.cacheHitRatio}%</span>
              <span>Out ${fmtTok(s.outputTokens)}</span>
              ${s.ttftSec > 0 ? `<span class="num">TTFT ${s.ttftSec.toFixed(1)}s</span>` : ''}
              ${s.toolCalls.length ? `<span>· ${s.toolCalls.length} tools</span>` : ''}
              ${s.compacted ? `<span class="tag tag-warn">Compacted</span>` : ''}
            </div>
          </button>
        `;
      })
      .join('') || `<div class="muted-sm">${esc(t('noData'))}</div>`;

    const sel = steps.find((s) => s.stepIndex === state.selectedStepIndex) || steps[steps.length - 1];
    if (!sel) {
      $('br-detail-badge').textContent = '--';
      $('br-detail-body').innerHTML = `<div class="muted-sm">${esc(t('noData'))}</div>`;
    } else {
      $('br-detail-badge').textContent = `Step #${sel.stepIndex}`;
      const diffHtml = sel.groupDiffs?.length
        ? `<table class="diff-table"><thead><tr><th>Group</th><th class="num">Tokens</th><th class="num">Δ vs Prev</th></tr></thead><tbody>${sel.groupDiffs
            .map((d) => `<tr><td>${esc(d.label)}</td><td class="num">${fmtTok(d.tokens)}</td><td class="num ${d.delta > 0 ? 'delta-up' : d.delta < 0 ? 'delta-down' : ''}">${fmtDelta(d.delta)}</td></tr>`)
            .join('')}</tbody></table>`
        : `<div class="muted-xs">${state.lang === 'en' ? 'Per-group DB diff appears when host DB breakdown is available for this step.' : '当该步骤存在本机 DB 分组真值时，此处展示各分组较上一步的精确 Diff。'}</div>`;
      const tcHtml = sel.toolCalls?.length
        ? sel.toolCalls
            .map((tc) => {
              const hasFile = tc.targetPath && snap.allowedFiles?.[tc.targetPath];
              return `<div class="audit-row">${hasFile ? `<button type="button" class="link-btn" data-open-file="${esc(tc.targetPath)}">${esc(tc.label)}</button>` : `<span>${esc(tc.label)}</span>`}<span class="tag">${esc(tc.name)}</span></div>`;
            })
            .join('')
        : `<div class="muted-xs">${state.lang === 'en' ? 'No tool calls in this step.' : '本步无工具调用。'}</div>`;
      $('br-detail-body').innerHTML = `
        <div class="mini-kpi-row">
          <div class="mini-kpi"><span class="muted-xs">Prompt</span><strong class="num">${fmtTok(sel.promptTokens)}</strong></div>
          <div class="mini-kpi"><span class="muted-xs">Cache (${sel.cacheHitRatio}%)</span><strong class="num ${sel.cacheHitRatio >= 80 ? 'c-emerald' : sel.cacheHitRatio >= 45 ? 'c-amber' : 'c-red'}">${fmtTok(sel.cachedTokens)} / ${fmtTok(sel.uncachedTokens)}</strong></div>
          <div class="mini-kpi"><span class="muted-xs">Speed / TTFT</span><strong class="num c-cyan">${sel.tokPerSec > 0 ? `${sel.tokPerSec} tok/s` : '--'}${sel.ttftSec > 0 ? ` · ${sel.ttftSec.toFixed(1)}s` : ''}</strong></div>
          <div class="mini-kpi"><span class="muted-xs">Out / Δ Prev</span><strong class="num">${fmtTok(sel.outputTokens)} <span class="${sel.deltaTokens > 0 ? 'delta-up' : sel.deltaTokens < 0 ? 'delta-down' : ''}">(${fmtDelta(sel.deltaTokens)})</span></strong></div>
        </div>
        <div><div class="card-title" style="margin-bottom:5px">${state.lang === 'en' ? 'Group Diff' : '分组 Token Diff'}</div>${diffHtml}</div>
        <div><div class="card-title" style="margin-bottom:4px">${state.lang === 'en' ? 'Tool Calls' : '触发的工具调用'}</div>${tcHtml}</div>
      `;
    }

    const hotspots = snap.details?.heavyToolCalls || [];
    $('br-hotspots-count').textContent = `${snap.details?.totalToolCalls || hotspots.length} total`;
    const maxHot = hotspots[0]?.tokens || 1;
    $('br-hotspots-list').innerHTML = hotspots.length
      ? hotspots
          .map((h, idx) => {
            const pct = Math.max(4, Math.round((h.tokens / maxHot) * 100));
            const canOpen = h.path && snap.allowedFiles?.[h.path];
            return `
              <div class="hotspot-row">
                <span class="tag num">#${idx + 1} · S${h.stepIndex}</span>
                <div style="min-width:0">
                  <div class="hotspot-lbl">${canOpen ? `<button type="button" class="link-btn" data-open-file="${esc(h.path)}" title="${esc(h.path)}">${esc(h.label)}</button>` : `<span title="${esc(h.label)}">${esc(h.label)}</span>`}</div>
                  <div class="hotspot-bar" style="width:${pct}%"></div>
                </div>
                <strong class="num">${fmtTok(h.tokens)}</strong>
              </div>
            `;
          })
          .join('')
      : `<div class="muted-sm">${esc(t('noData'))}</div>`;
  }

  function renderSessionAudit(snap) {
    const cats = snap.categories || {};
    const d = snap.details || {};
    const activePrefix =
      (cats.systemPrompt || 0) + (cats.systemTools || 0) + (cats.mcpTools || 0) +
      (cats.mcpInstructions || 0) + (cats.rulesFiles || 0) + (cats.skills || 0) + (cats.customAgents || 0);
    $('au-active-tok').textContent = fmtTok(activePrefix);
    $('au-deferred-tok').textContent = `-${fmtTok(cats.totalDeferredSaved || 0)}`;
    $('au-mcp-count').textContent = `${(d.mcpServers || []).length} / ${d.totalMcpTools || 0}`;
    $('au-sr-count').textContent = `${(d.skills || []).length} / ${(d.rules || []).length}`;

    document.querySelectorAll('[data-audit-filter]').forEach((b) => b.classList.toggle('on', b.dataset.auditFilter === state.auditFilter));
    const q = state.auditQuery.trim().toLowerCase();
    const okF = (loaded) => state.auditFilter === 'all' || (state.auditFilter === 'active' && loaded) || (state.auditFilter === 'deferred' && !loaded);

    const rules = (d.rules || []).filter((r) => (!q || r.label.toLowerCase().includes(q) || r.scope.toLowerCase().includes(q)) && okF(r.loaded));
    const skills = (d.skills || []).filter((s) => (!q || s.name.toLowerCase().includes(q) || s.scope.toLowerCase().includes(q)) && okF(s.loaded));
    const mcpServers = (d.mcpServers || []).filter((srv) => {
      if (q && !srv.name.toLowerCase().includes(q) && !srv.tools.some((x) => x.name.toLowerCase().includes(q))) return false;
      if (state.auditFilter === 'active') return !srv.disabled && (srv.loadedTokens > 0 || srv.manifestTokens > 0);
      if (state.auditFilter === 'deferred') return !srv.disabled && srv.deferredTokens > 0;
      return true;
    });
    const artifacts = (d.artifacts || []).filter((a) => !q || a.name.toLowerCase().includes(q));

    const rulesHtml = `
      <details class="acc" data-acc-key="rules"${state.openAuditAccs.has('rules') ? ' open' : ''}>
        <summary><span>Rules &amp; Memory (${rules.length})</span><span class="muted-xs num">active ${fmtTok(cats.rulesFiles || 0)} · deferred ${fmtTok(cats.rulesDeferred || 0)}</span></summary>
        <div class="acc-body">${rules.map((r) => `<div class="audit-row"><div class="audit-left"><span class="tag ${r.loaded ? 'tag-loaded' : 'tag-deferred'}">${esc(r.trigger)}</span><span class="tag">${esc(r.scope)}</span>${snap.allowedFiles?.[r.path] ? `<button type="button" class="link-btn" data-open-file="${esc(r.path)}">${esc(r.label)}</button>` : `<span>${esc(r.label)}</span>`}</div><span class="num">${fmtTok(r.tokens)}</span></div>`).join('') || `<span class="muted-xs">${esc(t('noData'))}</span>`}</div>
      </details>`;

    const skillsHtml = `
      <details class="acc" data-acc-key="skills"${state.openAuditAccs.has('skills') ? ' open' : ''}>
        <summary><span>Skills (${skills.length})</span><span class="muted-xs num">index ${fmtTok(cats.skills || 0)} · deferred ${fmtTok(cats.skillsDeferred || 0)}</span></summary>
        <div class="acc-body">${skills.map((s) => `<div class="audit-row"><div class="audit-left"><span class="tag ${s.loaded ? 'tag-loaded' : 'tag-deferred'}">${s.loaded ? 'Loaded' : 'Deferred'}</span><span class="tag">${esc(s.scope)}</span>${snap.allowedFiles?.[s.path] ? `<button type="button" class="link-btn" data-open-file="${esc(s.path)}">${esc(s.name)}</button>` : `<span>${esc(s.name)}</span>`}</div><span class="num muted-xs">idx ${fmtTok(s.indexTokens)} / body ${fmtTok(s.bodyTokens)}</span></div>`).join('') || `<span class="muted-xs">${esc(t('noData'))}</span>`}</div>
      </details>`;

    const mcpHtml = mcpServers
      .map((srv) => {
        const key = `mcp:${srv.name}`;
        const tools = (srv.tools || []).filter((tl) => (!q || tl.name.toLowerCase().includes(q) || srv.name.toLowerCase().includes(q)) && okF(tl.loaded));
        return `
          <details class="acc" data-acc-key="${esc(key)}"${state.openAuditAccs.has(key) ? ' open' : ''}>
            <summary><span>${esc(srv.name)} <span class="muted-xs">(${srv.toolCount} tools · ${esc(srv.source)})</span></span><span class="muted-xs num">manifest ${fmtTok(srv.manifestTokens)} · deferred ${fmtTok(srv.deferredTokens)}</span></summary>
            <div class="acc-body">${tools.slice(0, 40).map((tl) => `<div class="audit-row"><div class="audit-left"><span class="tag ${tl.loaded ? 'tag-loaded' : 'tag-deferred'}">${tl.loaded ? 'Loaded' : 'Deferred'}</span>${tl.tokens >= 800 ? `<span class="tag tag-warn">Large</span>` : ''}${snap.allowedFiles?.[tl.path] ? `<button type="button" class="link-btn" data-open-file="${esc(tl.path)}">${esc(tl.name)}</button>` : `<span>${esc(tl.name)}</span>`}</div><span class="num muted-xs">${fmtTok(tl.tokens)}</span></div>`).join('') || `<span class="muted-xs">${esc(t('noData'))}</span>`}</div>
          </details>`;
      })
      .join('');

    const artHtml = `
      <details class="acc" data-acc-key="artifacts"${state.openAuditAccs.has('artifacts') ? ' open' : ''}>
        <summary><span>Artifacts (${artifacts.length})</span><span class="muted-xs num">${fmtTok(artifacts.reduce((a, x) => a + x.tokens, 0))}</span></summary>
        <div class="acc-body">${artifacts.map((a) => `<div class="audit-row"><div class="audit-left">${snap.allowedFiles?.[a.path] ? `<button type="button" class="link-btn" data-open-file="${esc(a.path)}">${esc(a.name)}</button>` : `<span>${esc(a.name)}</span>`}</div><span class="num muted-xs">${fmtTok(a.tokens)}</span></div>`).join('') || `<span class="muted-xs">${esc(t('noData'))}</span>`}</div>
      </details>`;

    $('audit-sections').innerHTML = `${rulesHtml}${skillsHtml}${mcpHtml}${artHtml}`;
  }

  function renderSessionAgents(snap) {
    const subs = snap.details?.spawnedSubagents || [];
    $('ag-sub-count').textContent = `${subs.length} subagents`;
    const parentBtn = snap.details?.trajectoryMeta?.parentCascadeId
      ? `<button type="button" class="chip-btn" data-open-session="${esc(snap.details.trajectoryMeta.parentCascadeId)}">↑ Parent</button>`
      : '';
    const subHtml = subs.length
      ? `<div class="topo-children">${subs
          .map((s) => {
            const st = s.stats;
            return `
              <div class="topo-child">
                <div class="topo-child-hd">
                  <div><span class="tag">${esc(s.typeName)}</span> <strong>${esc(s.role || s.typeName)}</strong> <span class="muted-xs num">· Step #${s.parentStepIndex}</span></div>
                  <div class="topo-actions">
                    ${s.conversationId ? `<button type="button" class="chip-btn" data-open-session="${esc(s.conversationId)}">${state.lang === 'en' ? 'Inspect' : '在此透视'}</button>` : ''}
                    ${s.conversationId && window.sidecar?.ui?.toggleConversation ? `<button type="button" class="chip-btn" data-open-conv="${esc(s.conversationId)}">${state.lang === 'en' ? 'Open Chat' : '打开对话'}</button>` : ''}
                  </div>
                </div>
                <div class="step-row-meta">
                  <span class="tag ${st?.status === 'DONE' ? 'tag-loaded' : 'tag-warn'}">${esc(st?.status || 'UNKNOWN')}</span>
                  <span>${esc(st?.modelLabel || s.model || '')}</span>
                  ${st ? `<span class="num">${st.steps} steps · Prompt ${fmtTok(st.promptTokens)} · Out ${fmtTok(st.outputTokens)} · Cache ${st.cacheHitRatio}%</span>` : ''}
                </div>
              </div>`;
          })
          .join('')}</div>`
      : `<div class="muted-xs">${esc(t('noSubagents'))}</div>`;

    $('ag-topology').innerHTML = `
      <div class="topo-root">
        <div><span class="tag tag-loaded">ROOT</span> <strong>${esc(snap.title || snap.conversationId.slice(0, 8))}</strong> <span class="muted-xs num">· ${esc(snap.model?.label || '')} · ${fmtTok(snap.usedTokens)} / ${fmtLimit(snap.contextLimit)}</span></div>
        <div>${parentBtn}</div>
      </div>
      ${subHtml}
    `;

    document.querySelectorAll('[data-lane]').forEach((b) => b.classList.toggle('on', b.dataset.lane === state.laneFilter));
    const trace = (snap.details?.executionTrace || []).filter((item) =>
      state.laneFilter === 'all' ? true : state.laneFilter === 'error' ? item.isError : item.lane === state.laneFilter
    );
    $('ag-trace-list').innerHTML = [...trace]
      .reverse()
      .map(
        (item) => `
          <div class="trace-row${item.isError ? ' err' : ''}">
            <span class="num muted-xs">#${item.stepIndex}</span>
            <span class="lane-pill lane-${esc(item.lane)}">${esc(item.lane.toUpperCase())}</span>
            <div class="trace-main">
              <div class="trace-lbl" title="${esc(item.label)}">${esc(item.label)}${item.isError ? ' <span class="tag tag-crit">ERR</span>' : ''}</div>
              ${item.preview ? `<div class="trace-prev" title="${esc(item.preview)}">${esc(item.preview)}</div>` : ''}
            </div>
            <div class="num muted-xs" style="white-space:nowrap">${fmtTok(item.tokens)}${item.durationMs > 0 ? ` · ${fmtDur(item.durationMs)}` : ''}</div>
          </div>`
      )
      .join('') || `<div class="muted-sm">${esc(t('noData'))}</div>`;
  }

  function renderSessionDiagnostics(snap) {
    const dg = snap.diagnostics || { score: 100, grade: 'healthy', findings: [] };
    const score = dg.score ?? 100;
    const arc = $('diag-ring-arc');
    arc.setAttribute('stroke-dashoffset', String((219.9 * (1 - score / 100)).toFixed(1)));
    arc.style.stroke = dg.grade === 'critical' ? 'var(--c-red)' : dg.grade === 'attention' ? 'var(--c-amber)' : 'var(--c-green)';
    $('diag-score').textContent = String(score);
    $('diag-grade').textContent = t(`grade.${dg.grade || 'healthy'}`);

    const syncInp = (id, val) => {
      const el = $(id);
      if (el && document.activeElement !== el) el.value = String(val);
    };
    syncInp('th-warn', state.thresholds.warnPct);
    syncInp('th-crit', state.thresholds.critPct);
    syncInp('th-cache', state.thresholds.lowCachePct);
    syncInp('th-heavy', state.thresholds.heavyToolTokens);

    const findings = dg.findings || [];
    $('dg-count').textContent = String(findings.length);
    $('dg-findings').innerHTML = findings.length
      ? findings
          .map((f) => {
            const cls = f.severity === 'critical' ? 'tag-crit' : f.severity === 'warn' ? 'tag-warn' : f.severity === 'good' ? 'tag-loaded' : 'tag-deferred';
            return `
              <div class="finding-card sev-${esc(f.severity)}">
                <div class="finding-hd">
                  <span class="finding-title">${esc(state.lang === 'en' ? f.titleEn : f.titleZh)}</span>
                  <span class="tag ${cls} num">${esc(f.metric || f.severity.toUpperCase())}</span>
                </div>
                <div class="muted-sm">${esc(state.lang === 'en' ? f.detailEn : f.detailZh)}</div>
                <div class="finding-action">→ ${esc(state.lang === 'en' ? f.actionEn : f.actionZh)}</div>
              </div>`;
          })
          .join('')
      : `<div class="muted-sm">${esc(t('noFindings'))}</div>`;
  }

  function renderSessionAll(snap) {
    state.snap = snap;
    if (!snap || !snap.found) {
      $('sess-body').classList.add('hidden');
      $('sess-empty').classList.remove('hidden');
      return;
    }
    $('sess-empty').classList.add('hidden');
    $('sess-body').classList.remove('hidden');

    if (state.lastConvIdRendered !== snap.conversationId) {
      state.lastConvIdRendered = snap.conversationId;
      state.selectedStepIndex = null;
    }

    const isDb = snap.dataSource?.breakdown === 'host_db';
    const srcPill = $('source-pill');
    srcPill.textContent = isDb ? t('source.db') : t('source.est');
    srcPill.className = `chip-pill ${isDb ? 'chip-blue-fill' : ''}`;
    $('model-pill').textContent = snap.model?.label || '--';

    const stepBadge = $('badge-steps');
    stepBadge.textContent = String(snap.plannerTurnCount || 0);
    stepBadge.classList.toggle('hidden', !(snap.plannerTurnCount > 0));

    const subCount = snap.details?.spawnedSubagents?.length || 0;
    const agBadge = $('badge-agents');
    agBadge.textContent = String(subCount);
    agBadge.classList.toggle('hidden', subCount === 0);

    const warnFindings = (snap.diagnostics?.findings || []).filter((f) => f.severity === 'critical' || f.severity === 'warn');
    const hasCrit = warnFindings.some((f) => f.severity === 'critical');
    const dgBadge = $('badge-diag');
    dgBadge.textContent = String(warnFindings.length);
    dgBadge.className = `mini-badge${hasCrit ? ' crit' : warnFindings.length ? ' warn' : ' hidden'}`;

    const topDot = $('top-diag-dot');
    topDot.className = `status-dot${hasCrit ? ' crit' : warnFindings.length ? '' : ' hidden'}`;

    renderSessionXray(snap);
    renderSessionBrowser(snap);
    renderSessionAudit(snap);
    renderSessionAgents(snap);
    renderSessionDiagnostics(snap);
  }

  // ---------- Mode & Subtab Switching ----------
  function applyMode() {
    const isDash = state.mode === 'dashboard';
    $('mode-dashboard').classList.toggle('hidden', !isDash);
    $('mode-session').classList.toggle('hidden', isDash);
    $('dash-date-controls').classList.toggle('hidden', !isDash);
    document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));
    if (isDash) {
      fetchInsights(false);
    } else {
      pollSession(true);
    }
  }

  function switchSubTab(next) {
    state.stab = next;
    document.querySelectorAll('.sub-tab[data-stab]').forEach((b) => b.classList.toggle('on', b.dataset.stab === next));
    document.querySelectorAll('.sview').forEach((v) => v.classList.toggle('hidden', v.id !== `sview-${next}`));
    if (next === 'browser' && state.snap) renderTimeline(state.snap);
  }

  function openSessionDrilldown(convId, targetSubTab = 'xray') {
    state.selectedConvId = convId || '';
    state.etag = '';
    state.selectedStepIndex = null;
    state.mode = 'session';
    state.stab = targetSubTab;
    syncSessionSelectValue();
    switchSubTab(targetSubTab);
    applyMode();
  }

  function syncSessionSelectValue() {
    const sel = $('session-select');
    if (!sel) return;
    if (state.selectedConvId && !Array.from(sel.options).some((o) => o.value === state.selectedConvId)) {
      const opt = document.createElement('option');
      opt.value = state.selectedConvId;
      opt.textContent = `${state.selectedConvId.slice(0, 8)}...`;
      sel.appendChild(opt);
    }
    sel.value = state.selectedConvId || '';
  }

  function applyI18n() {
    document.documentElement.lang = state.lang;
    $('btn-lang').textContent = state.lang === 'zh-CN' ? 'EN' : '中';
    $('zero-quota-pill').textContent = t('zero.pill');
    $('sess-search').placeholder = t('search.sess');
    $('audit-search').placeholder = t('search.audit');
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    const sel = $('session-select');
    if (sel?.options?.length) sel.options[0].textContent = t('session.auto');
  }

  // ---------- Networking & Polling ----------
  async function fetchInsights(force = false) {
    const qs = new URLSearchParams();
    if (state.selectedDay) {
      qs.set('date', state.selectedDay);
    } else if (state.customFrom && state.customTo) {
      qs.set('from', state.customFrom);
      qs.set('to', state.customTo);
    } else {
      qs.set('range', state.range);
    }
    if (force) qs.set('force', '1');
    try {
      const res = await apiFetch(`/api/insights?${qs.toString()}`);
      if (!res.ok) return;
      state.insights = await res.json();
      renderDashboard(state.insights);
      populateSessionDropdown(state.insights.sessions || []);
    } catch {}
  }

  // ---------- Interactive Date Range Picker Popover ----------
  const dpState = {
    open: false,
    viewYear: new Date().getFullYear(),
    viewMonth: new Date().getMonth(), // 0-11
    draftFrom: '',
    draftTo: '',
    pickingEnd: false,
    hoverDate: '',
  };

  function toYmd(dateObj) {
    return `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
  }

  function diffYmdDays(a, b) {
    if (!a || !b) return 0;
    const [y1, m1, d1] = a.split('-').map(Number);
    const [y2, m2, d2] = b.split('-').map(Number);
    return Math.abs(Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000)) + 1;
  }

  function getActiveDateSet() {
    const set = new Set();
    for (const d of state.insights?.heatmap?.days || []) {
      if (d.steps > 0 || d.total > 0) set.add(d.date);
    }
    return set;
  }

  function positionDatePopover() {
    const pop = $('date-popover');
    const btn = $('btn-date-picker');
    if (!pop || !btn || pop.classList.contains('hidden')) return;
    const r = btn.getBoundingClientRect();
    const pw = pop.offsetWidth || 316;
    const ph = pop.offsetHeight || 360;
    const left = Math.max(10, Math.min(window.innerWidth - pw - 10, r.right - pw));
    const top = r.bottom + 6 + ph <= window.innerHeight - 10 ? r.bottom + 6 : Math.max(10, r.top - ph - 6);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function updateDpHint() {
    const hint = $('dp-hint');
    if (!hint) return;
    if (dpState.pickingEnd && dpState.draftFrom) {
      hint.textContent = t('dp.pickEnd');
    } else if (dpState.draftFrom && dpState.draftTo) {
      const days = diffYmdDays(dpState.draftFrom, dpState.draftTo);
      hint.textContent = `${t('dp.selectedPrefix')} ${days} ${t('dp.daysUnit')}`;
    } else {
      hint.textContent = '';
    }
  }

  function syncDpRangeClasses() {
    const a = dpState.draftFrom;
    const b = dpState.pickingEnd && dpState.hoverDate ? dpState.hoverDate : dpState.draftTo;
    const lo = a && b ? (a <= b ? a : b) : a;
    const hi = a && b ? (a <= b ? b : a) : a;
    document.querySelectorAll('#dp-days .dp-day[data-dp-date]').forEach((el) => {
      const d = el.dataset.dpDate;
      el.classList.toggle('range-start', Boolean(lo && d === lo));
      el.classList.toggle('range-end', Boolean(hi && d === hi));
      el.classList.toggle('in-range', Boolean(lo && hi && d > lo && d < hi));
    });
  }

  function renderDatePopover() {
    const presets = t('dp.presets') || [];
    const activePresetKey =
      !state.selectedDay && !state.customFrom ? state.range : '';
    $('dp-presets').innerHTML = presets
      .map(
        (p) =>
          `<button type="button" class="dp-preset${activePresetKey === p.key ? ' on' : ''}" data-dp-preset="${esc(p.key)}">${esc(p.label)}</button>`
      )
      .join('');

    const monthTitle =
      state.lang === 'en'
        ? new Date(dpState.viewYear, dpState.viewMonth, 1).toLocaleDateString('en-US', { year: 'numeric', month: 'short' })
        : `${dpState.viewYear}年 ${dpState.viewMonth + 1}月`;
    $('dp-month-label').textContent = monthTitle;

    const wds = t('dp.weekdaysShort') || ['一', '二', '三', '四', '五', '六', '日'];
    $('dp-weekdays').innerHTML = wds.map((w) => `<span>${esc(w)}</span>`).join('');

    const firstOfMonth = new Date(dpState.viewYear, dpState.viewMonth, 1);
    const startOffset = (firstOfMonth.getDay() + 6) % 7; // Monday = 0
    const gridStart = new Date(dpState.viewYear, dpState.viewMonth, 1 - startOffset);
    const todayKey = toYmd(new Date());
    const activeDates = getActiveDateSet();

    const cells = [];
    for (let i = 0; i < 42; i++) {
      const dt = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const ymd = toYmd(dt);
      const isOutside = dt.getMonth() !== dpState.viewMonth;
      const isToday = ymd === todayKey;
      const isFuture = ymd > todayKey;
      const hasData = activeDates.has(ymd);
      const cls = [
        'dp-day',
        isOutside ? 'outside' : '',
        isToday ? 'today' : '',
        isFuture ? 'future' : '',
      ]
        .filter(Boolean)
        .join(' ');
      cells.push(
        `<button type="button" class="${cls}" data-dp-date="${ymd}" title="${ymd}"><span>${dt.getDate()}</span>${hasData ? '<span class="dp-day-dot"></span>' : ''}</button>`
      );
    }
    $('dp-days').innerHTML = cells.join('');

    $('dp-from').value = dpState.draftFrom || '';
    $('dp-to').value = dpState.draftTo || '';
    syncDpRangeClasses();
    updateDpHint();
    positionDatePopover();
  }

  function openDatePopover() {
    dpState.open = true;
    const curFrom = state.selectedDay || state.customFrom || state.insights?.range?.from || toYmd(new Date());
    const curTo = state.selectedDay || state.customTo || state.insights?.range?.to || curFrom;
    dpState.draftFrom = curFrom;
    dpState.draftTo = curTo;
    dpState.pickingEnd = false;
    dpState.hoverDate = '';
    const anchorParts = (curTo || toYmd(new Date())).split('-').map(Number);
    if (anchorParts.length === 3 && anchorParts[0] >= 2000) {
      dpState.viewYear = anchorParts[0];
      dpState.viewMonth = anchorParts[1] - 1;
    } else {
      const now = new Date();
      dpState.viewYear = now.getFullYear();
      dpState.viewMonth = now.getMonth();
    }
    $('date-popover').classList.remove('hidden');
    $('btn-date-picker').classList.add('open');
    $('btn-date-picker').setAttribute('aria-expanded', 'true');
    renderDatePopover();
  }

  function closeDatePopover() {
    if (!dpState.open) return;
    dpState.open = false;
    dpState.pickingEnd = false;
    dpState.hoverDate = '';
    $('date-popover').classList.add('hidden');
    $('btn-date-picker').classList.remove('open');
    $('btn-date-picker').setAttribute('aria-expanded', 'false');
  }

  function applyCustomDateRange(fromKey, toKey) {
    if (!fromKey && !toKey) return;
    const a = fromKey || toKey;
    const b = toKey || fromKey;
    const lo = a <= b ? a : b;
    const hi = a <= b ? b : a;
    if (lo === hi) {
      state.selectedDay = lo;
      state.customFrom = '';
      state.customTo = '';
    } else {
      state.selectedDay = '';
      state.customFrom = lo;
      state.customTo = hi;
      state.range = 'custom';
    }
    closeDatePopover();
    fetchInsights(false);
  }

  function applyPresetKey(key) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (key === 'prevMonth') {
      const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = new Date(today.getFullYear(), today.getMonth(), 0);
      applyCustomDateRange(toYmd(start), toYmd(end));
      return;
    }
    if (key === 'yesterday') {
      const y = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
      applyCustomDateRange(toYmd(y), toYmd(y));
      return;
    }
    if (key === '14d' || key === '90d' || key === 'month') {
      let start;
      if (key === '14d') start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 13);
      else if (key === '90d') start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 89);
      else start = new Date(today.getFullYear(), today.getMonth(), 1);
      applyCustomDateRange(toYmd(start), toYmd(today));
      return;
    }
    state.selectedDay = '';
    state.customFrom = '';
    state.customTo = '';
    state.range = key;
    closeDatePopover();
    fetchInsights(false);
  }

  function populateSessionDropdown(sessions) {
    const sel = $('session-select');
    if (!sel) return;
    const cur = state.selectedConvId;
    sel.innerHTML =
      `<option value="">${esc(t('session.auto'))}</option>` +
      sessions
        .slice(0, 40)
        .map((s) => `<option value="${esc(s.conversationId)}">${s.isSubagent ? '[SUB] ' : ''}${esc(s.title)} (${fmtTok(s.latestPromptTokens || s.totalTokens)})</option>`)
        .join('');
    state.selectedConvId = cur;
    syncSessionSelectValue();
  }

  async function pollSession(force = false) {
    const conv = state.selectedConvId || window.sidecar?.conversationId || '';
    const qs = new URLSearchParams();
    if (conv) qs.set('conversationId', conv);
    if (state.workspaces.length) qs.set('workspaces', state.workspaces.join('|'));
    if (!force && state.etag) qs.set('etag', state.etag);
    qs.set('warnPct', String(state.thresholds.warnPct));
    qs.set('critPct', String(state.thresholds.critPct));
    qs.set('lowCachePct', String(state.thresholds.lowCachePct));
    qs.set('heavyToolTokens', String(state.thresholds.heavyToolTokens));

    try {
      const res = await apiFetch(`/api/context?${qs.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.unchanged) return;
      state.etag = data.etag || '';
      renderSessionAll(data);
    } catch {}
  }

  function schedulePoll() {
    clearTimeout(state.timer);
    const delay = document.hidden ? HIDDEN_POLL_MS : POLL_MS;
    state.timer = setTimeout(async () => {
      await pollSession(false);
      if (state.mode === 'dashboard') {
        await fetchInsights(false);
      }
      schedulePoll();
    }, delay);
  }

  // ---------- Event Wiring ----------
  $('btn-lang').addEventListener('click', () => {
    state.lang = state.lang === 'zh-CN' ? 'en' : 'zh-CN';
    localStorage.setItem('xray_lang', state.lang);
    applyI18n();
    if (state.insights) renderDashboard(state.insights);
    if (state.snap) renderSessionAll(state.snap);
    if (dpState.open) renderDatePopover();
  });

  $('btn-refresh').addEventListener('click', async () => {
    const btn = $('btn-refresh');
    btn.classList.add('spinning');
    state.etag = '';
    await Promise.all([pollSession(true), fetchInsights(true)]);
    setTimeout(() => btn.classList.remove('spinning'), 360);
  });

  $('btn-open-diag').addEventListener('click', () => {
    openSessionDrilldown(state.selectedConvId || window.sidecar?.conversationId || '', 'diagnostics');
  });

  $('btn-back-dash').addEventListener('click', () => {
    state.mode = 'dashboard';
    applyMode();
  });

  $('btn-clear-day').addEventListener('click', () => {
    state.selectedDay = '';
    state.customFrom = '';
    state.customTo = '';
    if (state.range === 'custom') state.range = '30d';
    closeDatePopover();
    fetchInsights(false);
  });

  $('btn-date-picker').addEventListener('click', (e) => {
    e.stopPropagation();
    if (dpState.open) closeDatePopover();
    else openDatePopover();
  });

  $('dp-prev-month').addEventListener('click', () => {
    dpState.viewMonth -= 1;
    if (dpState.viewMonth < 0) {
      dpState.viewMonth = 11;
      dpState.viewYear -= 1;
    }
    renderDatePopover();
  });

  $('dp-next-month').addEventListener('click', () => {
    dpState.viewMonth += 1;
    if (dpState.viewMonth > 11) {
      dpState.viewMonth = 0;
      dpState.viewYear += 1;
    }
    renderDatePopover();
  });

  $('dp-jump-today').addEventListener('click', () => {
    const now = new Date();
    dpState.viewYear = now.getFullYear();
    dpState.viewMonth = now.getMonth();
    renderDatePopover();
  });

  $('dp-from').addEventListener('change', (e) => {
    const v = e.target.value;
    if (!v) return;
    dpState.draftFrom = v;
    if (!dpState.draftTo || dpState.draftTo < v) dpState.draftTo = v;
    dpState.pickingEnd = false;
    const [y, m] = v.split('-').map(Number);
    if (y >= 2000 && m >= 1 && m <= 12) {
      dpState.viewYear = y;
      dpState.viewMonth = m - 1;
    }
    renderDatePopover();
  });

  $('dp-to').addEventListener('change', (e) => {
    const v = e.target.value;
    if (!v) return;
    dpState.draftTo = v;
    if (!dpState.draftFrom || dpState.draftFrom > v) dpState.draftFrom = v;
    dpState.pickingEnd = false;
    const [y, m] = v.split('-').map(Number);
    if (y >= 2000 && m >= 1 && m <= 12) {
      dpState.viewYear = y;
      dpState.viewMonth = m - 1;
    }
    renderDatePopover();
  });

  $('dp-reset').addEventListener('click', () => {
    state.selectedDay = '';
    state.customFrom = '';
    state.customTo = '';
    state.range = '30d';
    closeDatePopover();
    fetchInsights(false);
  });

  $('dp-apply').addEventListener('click', () => {
    const fromVal = $('dp-from').value || dpState.draftFrom;
    const toVal = $('dp-to').value || dpState.draftTo || fromVal;
    if (fromVal) applyCustomDateRange(fromVal, toVal);
    else closeDatePopover();
  });

  $('dp-days').addEventListener('mouseover', (e) => {
    if (!dpState.pickingEnd) return;
    const dayBtn = e.target.closest('[data-dp-date]');
    if (!dayBtn) return;
    if (dpState.hoverDate !== dayBtn.dataset.dpDate) {
      dpState.hoverDate = dayBtn.dataset.dpDate;
      syncDpRangeClasses();
    }
  });

  $('dp-days').addEventListener('dblclick', (e) => {
    const dayBtn = e.target.closest('[data-dp-date]');
    if (!dayBtn) return;
    applyCustomDateRange(dayBtn.dataset.dpDate, dayBtn.dataset.dpDate);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dpState.open) closeDatePopover();
  });

  $('session-select').addEventListener('change', (e) => {
    state.selectedConvId = e.target.value || '';
    state.etag = '';
    state.selectedStepIndex = null;
    pollSession(true);
  });

  $('sess-search').addEventListener('input', (e) => {
    state.sessSearch = e.target.value || '';
    if (state.insights) renderSessionCards(state.insights);
  });

  $('sess-type-filter').addEventListener('change', (e) => {
    state.sessType = e.target.value || 'all';
    if (state.insights) renderSessionCards(state.insights);
  });

  $('audit-search').addEventListener('input', (e) => {
    state.auditQuery = e.target.value || '';
    if (state.snap) renderSessionAudit(state.snap);
  });

  $('audit-sections').addEventListener(
    'toggle',
    (e) => {
      const el = e.target;
      if (el?.matches?.('details[data-acc-key]')) {
        if (el.open) state.openAuditAccs.add(el.dataset.accKey);
        else state.openAuditAccs.delete(el.dataset.accKey);
      }
    },
    true
  );

  $('diag-banner').addEventListener('click', () => switchSubTab('diagnostics'));

  // Wheel-zoom timeline
  const tlScroll = $('timeline-scroll');
  tlScroll.addEventListener(
    'wheel',
    (e) => {
      if (!state.snap?.details?.stepBrowser?.length) return;
      e.preventDefault();
      const rect = tlScroll.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const prevRatio = (tlScroll.scrollLeft + cursorX) / Math.max(1, tlScroll.scrollWidth);
      const nextZoom = Math.max(1, Math.min(8, state.zoom * Math.exp(-e.deltaY * 0.0015)));
      if (Math.abs(nextZoom - state.zoom) < 0.01) return;
      state.zoom = nextZoom;
      $('zoom-reset').textContent = `${state.zoom.toFixed(1).replace(/\.0$/, '')}x`;
      renderTimeline(state.snap);
      tlScroll.scrollLeft = Math.max(0, prevRatio * tlScroll.scrollWidth - cursorX);
    },
    { passive: false }
  );

  let dragStart = null;
  tlScroll.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-select-step]')) return;
    dragStart = { x: e.clientX, left: tlScroll.scrollLeft };
  });
  window.addEventListener('pointermove', (e) => {
    if (!dragStart) return;
    tlScroll.scrollLeft = dragStart.left - (e.clientX - dragStart.x);
  });
  window.addEventListener('pointerup', () => {
    dragStart = null;
  });

  $('zoom-in').addEventListener('click', () => {
    state.zoom = Math.min(8, state.zoom * 1.4);
    $('zoom-reset').textContent = `${state.zoom.toFixed(1).replace(/\.0$/, '')}x`;
    if (state.snap) renderTimeline(state.snap);
  });
  $('zoom-out').addEventListener('click', () => {
    state.zoom = Math.max(1, state.zoom / 1.4);
    $('zoom-reset').textContent = `${state.zoom.toFixed(1).replace(/\.0$/, '')}x`;
    if (state.snap) renderTimeline(state.snap);
  });
  $('zoom-reset').addEventListener('click', () => {
    state.zoom = 1;
    $('zoom-reset').textContent = '1x';
    if (state.snap) renderTimeline(state.snap);
    tlScroll.scrollLeft = 0;
  });

  // Diagnostics threshold updates
  const onThChange = () => {
    const warn = Math.max(30, Math.min(95, Number($('th-warn').value) || DEFAULT_TH.warnPct));
    const crit = Math.max(warn + 5, Math.min(99, Number($('th-crit').value) || DEFAULT_TH.critPct));
    const cache = Math.max(5, Math.min(95, Number($('th-cache').value) || DEFAULT_TH.lowCachePct));
    const heavy = Math.max(1000, Math.min(100000, Number($('th-heavy').value) || DEFAULT_TH.heavyToolTokens));
    state.thresholds = { warnPct: warn, critPct: crit, lowCachePct: cache, heavyToolTokens: heavy };
    try { localStorage.setItem('xray_thresholds', JSON.stringify(state.thresholds)); } catch {}
    state.etag = '';
    pollSession(true);
  };
  for (const id of ['th-warn', 'th-crit', 'th-cache', 'th-heavy']) $(id).addEventListener('change', onThChange);
  $('dg-reset-th').addEventListener('click', () => {
    state.thresholds = { ...DEFAULT_TH };
    try { localStorage.removeItem('xray_thresholds'); } catch {}
    state.etag = '';
    pollSession(true);
  });

  // Delegated clicks
  document.addEventListener('click', (e) => {
    if (dpState.open) {
      const dpPreset = e.target.closest('[data-dp-preset]');
      if (dpPreset) {
        applyPresetKey(dpPreset.dataset.dpPreset);
        return;
      }
      const dpDay = e.target.closest('[data-dp-date]');
      if (dpDay) {
        const clicked = dpDay.dataset.dpDate;
        if (!dpState.pickingEnd) {
          dpState.draftFrom = clicked;
          dpState.draftTo = clicked;
          dpState.pickingEnd = true;
          dpState.hoverDate = clicked;
        } else {
          const lo = dpState.draftFrom <= clicked ? dpState.draftFrom : clicked;
          const hi = dpState.draftFrom <= clicked ? clicked : dpState.draftFrom;
          dpState.draftFrom = lo;
          dpState.draftTo = hi;
          dpState.pickingEnd = false;
          dpState.hoverDate = '';
        }
        $('dp-from').value = dpState.draftFrom;
        $('dp-to').value = dpState.draftTo;
        syncDpRangeClasses();
        updateDpHint();
        return;
      }
      if (!e.target.closest('#date-popover') && !e.target.closest('#btn-date-picker')) {
        closeDatePopover();
      }
    }
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn) {
      closeDatePopover();
      state.mode = modeBtn.dataset.mode;
      applyMode();
      return;
    }
    const rangeBtn = e.target.closest('[data-range]');
    if (rangeBtn) {
      state.range = rangeBtn.dataset.range;
      state.selectedDay = '';
      state.customFrom = '';
      state.customTo = '';
      closeDatePopover();
      fetchInsights(false);
      return;
    }
    const hmBtn = e.target.closest('[data-hm]');
    if (hmBtn) {
      state.hmMetric = hmBtn.dataset.hm;
      if (state.insights) renderDashboard(state.insights);
      return;
    }
    const pickRange = e.target.closest('[data-pick-range]');
    if (pickRange) {
      const [f, tEnd] = pickRange.dataset.pickRange.split('|');
      hideTip();
      applyCustomDateRange(f, tEnd);
      return;
    }
    const pickDay = e.target.closest('[data-pick-day]');
    if (pickDay) {
      const d = pickDay.dataset.pickDay;
      state.selectedDay = state.selectedDay === d ? '' : d;
      state.customFrom = '';
      state.customTo = '';
      hideTip();
      fetchInsights(false);
      return;
    }
    const sortBtn = e.target.closest('[data-sort]');
    if (sortBtn) {
      state.sessSort = sortBtn.dataset.sort;
      if (state.insights) renderDashboard(state.insights);
      return;
    }
    const wsBtn = e.target.closest('[data-ws-chip]');
    if (wsBtn) {
      state.wsFilter = wsBtn.dataset.wsChip;
      if (state.insights) renderSessionCards(state.insights);
      return;
    }
    const openSess = e.target.closest('[data-open-session]');
    if (openSess) {
      e.stopPropagation();
      openSessionDrilldown(openSess.dataset.openSession, 'xray');
      return;
    }
    const stabBtn = e.target.closest('[data-stab]');
    if (stabBtn) {
      switchSubTab(stabBtn.dataset.stab);
      return;
    }
    const vizBtn = e.target.closest('[data-viz]');
    if (vizBtn) {
      state.viz = vizBtn.dataset.viz;
      localStorage.setItem('xray_viz', state.viz);
      if (state.snap) renderSessionXray(state.snap);
      return;
    }
    const metricBtn = e.target.closest('[data-metric]');
    if (metricBtn) {
      state.metric = metricBtn.dataset.metric;
      if (state.snap) renderSessionBrowser(state.snap);
      return;
    }
    const auBtn = e.target.closest('[data-audit-filter]');
    if (auBtn) {
      state.auditFilter = auBtn.dataset.auditFilter;
      if (state.snap) renderSessionAudit(state.snap);
      return;
    }
    const laneBtn = e.target.closest('[data-lane]');
    if (laneBtn) {
      state.laneFilter = laneBtn.dataset.lane;
      if (state.snap) renderSessionAgents(state.snap);
      return;
    }
    const toggleGrp = e.target.closest('[data-toggle-group]');
    if (toggleGrp) {
      const k = toggleGrp.dataset.toggleGroup;
      if (state.expandedGroups.has(k)) state.expandedGroups.delete(k);
      else state.expandedGroups.add(k);
      if (state.snap) renderSessionXray(state.snap);
      return;
    }
    const stepEl = e.target.closest('[data-select-step]');
    if (stepEl) {
      state.selectedStepIndex = Number(stepEl.dataset.selectStep);
      if (state.snap) renderSessionBrowser(state.snap);
      return;
    }
    const fileBtn = e.target.closest('[data-open-file]');
    if (fileBtn) {
      e.stopPropagation();
      openFile(fileBtn.dataset.openFile);
      return;
    }
    const openConv = e.target.closest('[data-open-conv]');
    if (openConv) {
      e.stopPropagation();
      openConversationInHost(openConv.dataset.openConv);
    }
  });

  // Child search input inside expanded groups
  document.addEventListener('input', (e) => {
    const cs = e.target.closest('[data-child-search]');
    if (cs) {
      state.childQueries.set(cs.dataset.childSearch, cs.value);
      if (state.snap) {
        const pos = cs.selectionStart;
        const key = cs.dataset.childSearch;
        renderSessionXray(state.snap);
        const restored = document.querySelector(`[data-child-search="${CSS.escape(key)}"]`);
        if (restored) {
          restored.focus();
          if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
        }
      }
    }
  });

  // Hover sync for Donuts + X-Ray visuals + Chart tooltips
  document.addEventListener('mousemove', (e) => {
    const tipTarget = e.target.closest('[data-tip]');
    if (tipTarget) {
      showTip(e, tipTarget.dataset.tip);
    } else {
      hideTip();
    }
  });

  document.addEventListener('mouseover', (e) => {
    // Dashboard donut hover highlighting
    const dEl = e.target.closest('[data-dgroup]');
    if (dEl) {
      const grp = dEl.dataset.dgroup;
      const key = dEl.dataset.dkey;
      if (grp === 'sess-tok') {
        if (key !== state.hoverKey) applyHoverKey(key);
      } else {
        document.querySelectorAll(`[data-dgroup="${CSS.escape(grp)}"]`).forEach((node) => {
          node.classList.toggle('hot', node.dataset.dkey === key);
          node.classList.toggle('dim', node.dataset.dkey !== key);
        });
      }
      return;
    }
    const catEl = e.target.closest('#sview-xray [data-cat]');
    const next = catEl ? catEl.dataset.cat : null;
    if (next !== state.hoverKey) applyHoverKey(next);
  });

  document.addEventListener('mouseout', (e) => {
    const dEl = e.target.closest('[data-dgroup]');
    if (dEl && !dEl.contains(e.relatedTarget)) {
      const grp = dEl.dataset.dgroup;
      if (grp === 'sess-tok') {
        applyHoverKey(null);
      } else {
        document.querySelectorAll(`[data-dgroup="${CSS.escape(grp)}"]`).forEach((node) => {
          node.classList.remove('hot', 'dim');
        });
      }
    }
  });

  document.addEventListener('mouseleave', () => {
    hideTip();
    applyHoverKey(null);
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (dpState.open) positionDatePopover();
      if (state.mode === 'dashboard' && state.insights) renderRangeChart(state.insights);
      if (state.mode === 'session' && state.stab === 'browser' && state.snap) renderTimeline(state.snap);
    }, 100);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollSession(false);
    schedulePoll();
  });

  if (window.sidecar?.onWorkspaceChange) {
    window.sidecar.onWorkspaceChange((uris) => {
      state.workspaces = Array.isArray(uris) ? uris : [];
      state.etag = '';
      pollSession(true);
    });
  }

  // Boot
  (async () => {
    applyI18n();
    if (window.sidecar?.getWorkspaceUris) {
      try {
        state.workspaces = await window.sidecar.getWorkspaceUris();
      } catch {}
    }
    applyMode();
    await Promise.all([fetchInsights(false), pollSession(true)]);
    schedulePoll();
  })();
})();
