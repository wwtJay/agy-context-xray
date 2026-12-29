/**
 * Read-only Customization & MCP Schema auditor for Antigravity Desktop.
 *
 * Inspects:
 * - Workspace / Global / Plugin Rules (`AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md`)
 * - Progressive-disclosure Skills (`SKILL.md` index vs loaded body vs deferred body)
 * - MCP Servers & lazy/loaded JSON tool schemas (`<appData>/mcp/<server>/*.json`)
 * - Custom & Built-in Subagent declarations
 * - Brain Artifacts for the active conversation
 *
 * Zero writes, zero external calls, never modifies `config.json`.
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { statOf } from './proto.mjs';

const IS_WIN = process.platform === 'win32';

export function pathKey(p) {
  return IS_WIN ? String(p).toLowerCase() : String(p);
}

export function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function safeReaddirWithTypes(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

const fileCache = new Map();

export function readCached(filePath, maxBytes = Infinity) {
  const s = statOf(filePath);
  if (s.size < 0 || !s.isFile) return { text: null, ...s };
  if (s.size > maxBytes) return { text: null, tooLarge: true, ...s };
  const key = `${s.mtime}:${s.size}`;
  const hit = fileCache.get(filePath);
  if (hit && hit.key === key) return { text: hit.text, ...s };
  let text = null;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return { text: null, ...s };
  }
  if (fileCache.size > 600) fileCache.clear();
  fileCache.set(filePath, { key, text });
  return { text, ...s };
}

function readJsonSafe(filePath) {
  const { text } = readCached(filePath, 2 * 1024 * 1024);
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Density-aware token estimator (used for deferred files & proportional splits).
 */
export function estTextTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  const len = text.length;
  if (len === 0) return 0;
  const sample = len > 2000 ? text.slice(0, 2000) : text;
  let punct = 0;
  let cjk = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) {
      cjk++;
    } else if (
      c === 123 || c === 125 || c === 91 || c === 93 ||
      c === 58 || c === 34 || c === 60 || c === 62 || c === 92
    ) {
      punct++;
    }
  }
  const cjkRatio = cjk / sample.length;
  if (cjkRatio > 0.25) {
    // CJK text averages ~1.6-2.0 chars per token
    const charsPerTok = 3.6 - Math.min(1.8, cjkRatio * 2.0);
    return Math.max(1, Math.ceil(len / charsPerTok));
  }
  const density = punct / sample.length;
  const charsPerToken = density > 0.08 ? 3.45 : 3.85;
  return Math.max(1, Math.ceil(len / charsPerToken));
}

export function parseYamlFrontmatter(text) {
  if (!text || !text.startsWith('---')) return { meta: {}, body: text || '' };
  const endIdx = text.indexOf('\n---', 3);
  if (endIdx < 0) return { meta: {}, body: text };
  const rawMeta = text.slice(3, endIdx).trim();
  const body = text.slice(endIdx + 4).trimStart();
  const meta = {};
  const lines = rawMeta.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (val === '>-' || val === '>' || val === '|-' || val === '|') {
      const parts = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i++;
        parts.push(lines[i].trim());
      }
      val = parts.join(' ');
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body };
}

export function uriToPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      try {
        const decoded = decodeURIComponent(uri.slice(7));
        if (IS_WIN) {
          const winPath = decoded.replace(/^\/([a-zA-Z]:[\\/])/, '$1').replaceAll('/', '\\');
          return isAbsolute(winPath) ? winPath : null;
        }
        return isAbsolute(decoded) ? decoded : null;
      } catch {
        return null;
      }
    }
  }
  return isAbsolute(uri) ? uri : null;
}

const BUILTIN_SUBAGENTS = [
  { name: 'self', description: 'Subagent inheriting full parent config and tools.' },
  { name: 'research', description: 'Read-only codebase and web research subagent.' },
  { name: 'browser', description: 'Built-in webview browser automation subagent.' },
  { name: 'image-generator', description: 'Image generation and editing subagent.' },
];

const LS_PLUGINS_TTL_MS = 12000;
let lsPluginsCache = { key: '', fetchedAt: 0, plugins: null };

async function fetchLsPlugins(workspaceUris) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;
  const key = workspaceUris.join('|');
  const now = Date.now();
  if (lsPluginsCache.plugins && lsPluginsCache.key === key && now - lsPluginsCache.fetchedAt < LS_PLUGINS_TTL_MS) {
    return lsPluginsCache.plugins;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`http://${addr}/exa.language_server_pb.LanguageServerService/GetAllPlugins`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrf,
      },
      body: JSON.stringify(workspaceUris.length ? { workspaceUris } : {}),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (Array.isArray(data?.plugins)) {
      lsPluginsCache = { key, fetchedAt: now, plugins: data.plugins };
      return data.plugins;
    }
  } catch {
    // Fallback cleanly to disk discovery
  }
  return null;
}

function collectEnabledPlugins(appData, configDir, workspaceDirs, lsPlugins) {
  const byName = new Map();

  if (Array.isArray(lsPlugins)) {
    for (const p of lsPlugins) {
      if (!p || p.disabled) continue;
      const pPath = uriToPath(p.path);
      if (!pPath || !existsSync(pPath)) continue;
      const name = p.name || basename(pPath);
      if (!byName.has(name)) {
        byName.set(name, { name, dir: basename(pPath), path: pPath, isBuiltin: Boolean(p.isBuiltin) });
      }
    }
    return [...byName.values()];
  }

  // Disk-only discovery (never touches config.json directly)
  const roots = [
    ...workspaceDirs.map((w) => ({ dir: join(w, '.agents', 'plugins'), isBuiltin: false })),
    { dir: join(configDir, 'plugins'), isBuiltin: false },
    { dir: join(appData, 'builtin', 'plugins'), isBuiltin: true },
  ];

  for (const root of roots) {
    for (const entry of safeReaddirWithTypes(root.dir)) {
      if (!entry.isDirectory()) continue;
      const pPath = join(root.dir, entry.name);
      const manifest =
        readJsonSafe(join(pPath, 'plugin.json')) ||
        readJsonSafe(join(pPath, '.antigravity-plugin', 'plugin.json')) ||
        readJsonSafe(join(pPath, '.gemini-plugin', 'plugin.json'));
      if (!manifest || manifest.disabled) continue;
      const name = manifest.name || entry.name;
      if (!byName.has(name)) {
        byName.set(name, { name, dir: entry.name, path: pPath, isBuiltin: root.isBuiltin });
      }
    }
  }
  return [...byName.values()];
}

function findMarkdownFiles(dir, recursive = false) {
  const out = [];
  for (const entry of safeReaddirWithTypes(dir)) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    } else if (recursive && entry.isDirectory()) {
      out.push(...findMarkdownFiles(full, true));
    }
  }
  return out;
}

const custCache = new Map();
const CUST_TTL_MS = 4000;

export async function scanCustomizations(appData, workspaceUris = [], readFileRealPaths = new Set(), opts = {}) {
  const configDir = opts.configDir || join(homedir(), '.gemini', 'config');
  const workspaceDirs = workspaceUris.map(uriToPath).filter((p) => p && existsSync(p));
  const lsPlugins = opts.skipLs ? null : await fetchLsPlugins(workspaceUris);

  const plugins = collectEnabledPlugins(appData, configDir, workspaceDirs, lsPlugins);
  const pluginKey = plugins.map((p) => `${p.name}:${p.path}`).join(',');
  const readPathKeys = IS_WIN
    ? new Set([...readFileRealPaths].map((p) => (typeof p === 'string' ? pathKey(p) : p)))
    : readFileRealPaths;
  const readKey = [...readPathKeys].sort().join(',');
  const cacheKey = `${appData}|${configDir}|${workspaceDirs.join(',')}|${pluginKey}|${readKey}`;

  const now = Date.now();
  const hit = custCache.get(cacheKey);
  if (hit && now - hit.builtAt < CUST_TTL_MS) return hit.data;

  // 1. Rules & Memory
  const ruleCandidates = [];
  for (const w of workspaceDirs) {
    for (const fname of ['GEMINI.md', 'AGENTS.md']) {
      const f = join(w, fname);
      if (existsSync(f)) ruleCandidates.push({ path: f, scope: 'Workspace', label: fname });
    }
    for (const f of findMarkdownFiles(join(w, '.agents', 'rules'), true)) {
      ruleCandidates.push({ path: f, scope: 'Workspace', label: basename(f) });
    }
  }
  for (const fname of ['GEMINI.md', 'AGENTS.md']) {
    const f = join(configDir, fname);
    if (existsSync(f)) ruleCandidates.push({ path: f, scope: 'Global', label: fname });
  }
  for (const f of findMarkdownFiles(join(configDir, 'rules'), true)) {
    ruleCandidates.push({ path: f, scope: 'Global', label: basename(f) });
  }
  for (const p of plugins) {
    for (const f of findMarkdownFiles(join(p.path, 'rules'), true)) {
      ruleCandidates.push({ path: f, scope: `Plugin:${p.name}`, label: `${p.name}/${basename(f)}` });
    }
  }

  const seenRuleReal = new Set();
  const rules = [];
  let activeRulesTokens = 0;
  let deferredRulesTokens = 0;

  for (const rc of ruleCandidates) {
    const real = safeRealpath(rc.path);
    if (!real) continue;
    const rk = pathKey(real);
    if (seenRuleReal.has(rk)) continue;
    seenRuleReal.add(rk);
    const { text, size } = readCached(real, 512 * 1024);
    if (text == null) continue;
    const { meta } = parseYamlFrontmatter(text);
    const trigger = meta.trigger || 'always_on';
    const loaded = trigger === 'always_on' || readPathKeys.has(rk);
    const tokens = estTextTokens(text);
    if (loaded) activeRulesTokens += tokens;
    else deferredRulesTokens += tokens;
    rules.push({ path: real, label: rc.label, scope: rc.scope, trigger, loaded, tokens, bytes: size });
  }
  rules.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.tokens - a.tokens);

  // 2. Skills (Progressive disclosure)
  const skillRoots = [
    ...workspaceDirs.map((w) => ({ dir: join(w, '.agents', 'skills'), scope: 'Workspace' })),
    { dir: join(configDir, 'skills'), scope: 'Global' },
    ...plugins.flatMap((p) => {
      const list = [{ dir: join(p.path, 'skills'), scope: `Plugin:${p.name}` }];
      if (existsSync(join(p.path, 'SKILL.md'))) {
        list.push({ directSkillDir: p.path, scope: `Plugin:${p.name}` });
      }
      return list;
    }),
    { dir: join(appData, 'builtin', 'skills'), scope: 'Builtin' },
  ];

  const seenSkillNames = new Set();
  const seenSkillPaths = new Set();
  const skills = [];
  let activeSkillsIndexTokens = 0;
  let loadedSkillsBodyTokens = 0;
  let deferredSkillsTokens = 0;

  const inspectSkillDir = (skillDir, scope) => {
    const skillFile = join(skillDir, 'SKILL.md');
    if (!existsSync(skillFile)) return;
    const real = safeRealpath(skillFile);
    if (!real) return;
    const rk = pathKey(real);
    if (seenSkillPaths.has(rk)) return;
    const { text, size } = readCached(real, 512 * 1024);
    if (text == null) return;
    const { meta, body } = parseYamlFrontmatter(text);
    const name = meta.name || basename(skillDir);
    if (seenSkillNames.has(name)) return;
    seenSkillNames.add(name);
    seenSkillPaths.add(rk);

    const desc = meta.description || '';
    const indexTokens = estTextTokens(`- ${name} (${skillFile}): ${desc}`);
    const bodyTokens = estTextTokens(body);
    const loaded = readPathKeys.has(rk);

    activeSkillsIndexTokens += indexTokens;
    if (loaded) loadedSkillsBodyTokens += bodyTokens;
    else deferredSkillsTokens += bodyTokens;

    skills.push({ name, path: real, scope, indexTokens, bodyTokens, loaded, bytes: size });
  };

  for (const sr of skillRoots) {
    if (sr.directSkillDir) {
      inspectSkillDir(sr.directSkillDir, sr.scope);
      continue;
    }
    for (const entry of safeReaddirWithTypes(sr.dir)) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      inspectSkillDir(join(sr.dir, entry.name), sr.scope);
    }
  }
  skills.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.bodyTokens - a.bodyTokens);

  // 3. Agents & Subagents
  const agentRoots = [
    ...workspaceDirs.map((w) => ({ dir: join(w, '.agents', 'agents'), scope: 'Workspace' })),
    { dir: join(configDir, 'agents'), scope: 'Global' },
    ...plugins.map((p) => ({ dir: join(p.path, 'agents'), scope: `Plugin:${p.name}` })),
  ];
  const customAgents = [];
  const seenAgentNames = new Set();
  let customAgentsTokens = 0;

  for (const ar of agentRoots) {
    for (const f of findMarkdownFiles(ar.dir, false)) {
      const real = safeRealpath(f);
      if (!real) continue;
      const { text, size } = readCached(real, 256 * 1024);
      if (text == null) continue;
      const { meta } = parseYamlFrontmatter(text);
      const name = meta.name || basename(f, '.md');
      if (seenAgentNames.has(name)) continue;
      seenAgentNames.add(name);
      const declTokens = estTextTokens(`- ${name}: ${meta.description || text.slice(0, 200)}`);
      customAgentsTokens += declTokens;
      customAgents.push({
        name,
        path: real,
        scope: ar.scope,
        tokens: declTokens,
        fullTokens: estTextTokens(text),
        bytes: size,
        builtin: false,
      });
    }
  }
  for (const ba of BUILTIN_SUBAGENTS) {
    if (seenAgentNames.has(ba.name)) continue;
    const declTokens = estTextTokens(`- ${ba.name}: ${ba.description}`) + 25;
    customAgentsTokens += declTokens;
    customAgents.push({
      name: ba.name,
      path: null,
      scope: 'Builtin',
      tokens: declTokens,
      fullTokens: declTokens,
      bytes: 0,
      builtin: true,
    });
  }

  // 4. MCP Servers & Lazy/Loaded Schemas
  const mcpConfigs = new Map();
  const ingestMcpConfig = (cfgPath, source, prefix = '') => {
    const cfg = readJsonSafe(cfgPath);
    const servers = cfg?.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : null;
    if (!servers) return;
    for (const [name, s] of Object.entries(servers)) {
      const fullName = prefix ? `${prefix}_${name}` : name;
      mcpConfigs.set(fullName, { disabled: Boolean(s?.disabled), source });
    }
  };
  ingestMcpConfig(join(configDir, 'mcp_config.json'), 'Global');
  for (const p of plugins) {
    ingestMcpConfig(join(p.path, 'mcp_config.json'), `Plugin:${p.name}`, p.name);
  }

  const mcpRoot = join(appData, 'mcp');
  const mcpServers = [];
  let mcpActiveManifestTokens = 0;
  let mcpInstructionsTokens = 0;
  let mcpDeferredTokens = 0;
  let mcpLoadedSchemaTokens = 0;
  let totalMcpTools = 0;

  for (const entry of safeReaddirWithTypes(mcpRoot)) {
    if (!entry.isDirectory()) continue;
    const serverName = entry.name;
    const serverDir = join(mcpRoot, serverName);
    const cfgEntry = mcpConfigs.get(serverName);
    const disabled = cfgEntry ? cfgEntry.disabled : false;

    const instPath = safeRealpath(join(serverDir, 'instructions.md'));
    let instTokens = 0;
    if (instPath) {
      const { text } = readCached(instPath, 256 * 1024);
      if (text) instTokens = estTextTokens(text);
    }

    const tools = [];
    let deferredTok = 0;
    let loadedTok = 0;

    for (const f of safeReaddirWithTypes(serverDir)) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const tPath = safeRealpath(join(serverDir, f.name));
      if (!tPath) continue;
      const { text, size } = readCached(tPath, 256 * 1024);
      if (text == null) continue;
      const tTok = estTextTokens(text);
      const tName = f.name.replace(/\.json$/, '');
      const loaded = readPathKeys.has(pathKey(tPath));
      if (loaded) loadedTok += tTok;
      else deferredTok += tTok;
      tools.push({ name: tName, path: tPath, tokens: tTok, loaded, bytes: size });
    }

    const manifestHeaderTok = tools.length
      ? estTextTokens(`# ${serverName}\nLazy:\n${tools.map((t) => t.name).join('\n')}`)
      : estTextTokens(`# ${serverName}`);
    if (!disabled) {
      mcpActiveManifestTokens += manifestHeaderTok;
      mcpInstructionsTokens += instTokens;
      mcpDeferredTokens += deferredTok;
      mcpLoadedSchemaTokens += loadedTok;
    }
    totalMcpTools += tools.length;
    tools.sort((a, b) => b.tokens - a.tokens);

    mcpServers.push({
      name: serverName,
      source: cfgEntry?.source || 'Discovered',
      disabled,
      toolCount: tools.length,
      manifestTokens: manifestHeaderTok,
      instructionsPath: instPath,
      instructionsTokens: instTokens,
      deferredTokens: deferredTok,
      loadedTokens: loadedTok,
      tools,
    });
  }

  for (const [name, info] of mcpConfigs.entries()) {
    if (mcpServers.some((s) => s.name === name)) continue;
    mcpServers.push({
      name,
      source: info.source,
      disabled: info.disabled,
      toolCount: 0,
      manifestTokens: info.disabled ? 0 : 12,
      instructionsPath: null,
      instructionsTokens: 0,
      deferredTokens: 0,
      loadedTokens: 0,
      tools: [],
    });
    if (!info.disabled) mcpActiveManifestTokens += 12;
  }

  mcpServers.sort((a, b) => Number(a.disabled) - Number(b.disabled) || b.deferredTokens - a.deferredTokens);

  const data = {
    rules,
    activeRulesTokens,
    deferredRulesTokens,
    skills,
    activeSkillsIndexTokens,
    loadedSkillsBodyTokens,
    deferredSkillsTokens,
    customAgents,
    customAgentsTokens,
    mcpServers,
    totalMcpTools,
    mcpActiveManifestTokens,
    mcpInstructionsTokens,
    mcpDeferredTokens,
    mcpLoadedSchemaTokens,
    plugins: plugins.map((p) => ({ name: p.name, dir: p.dir, path: p.path, isBuiltin: p.isBuiltin })),
  };

  if (custCache.size > 40) custCache.clear();
  custCache.set(cacheKey, { builtAt: now, data });
  return data;
}

export function scanBrainArtifacts(appData, convId) {
  const convDir = join(appData, 'brain', convId);
  const out = [];
  for (const entry of safeReaddirWithTypes(convDir)) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    if (!/\.(md|txt|json|html|svg)$/i.test(entry.name)) continue;
    const real = safeRealpath(join(convDir, entry.name));
    if (!real) continue;
    const { text, size, mtime } = readCached(real, 512 * 1024);
    out.push({
      name: entry.name,
      path: real,
      bytes: size,
      tokens: text != null ? estTextTokens(text) : Math.ceil(Math.max(0, size) / 3.8),
      mtime,
    });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

export function buildAllowedRoots(appData, workspaceUris, extraPaths = []) {
  const home = homedir();
  const candidates = [
    join(home, '.gemini'),
    join(home, '.agents'),
    appData,
    ...workspaceUris.map(uriToPath),
    ...extraPaths.map((p) => dirname(p)),
  ];
  const roots = new Set();
  for (const c of candidates) {
    if (!c) continue;
    const real = safeRealpath(c);
    if (real) roots.add(real.endsWith(sep) ? real : real + sep);
  }
  return [...roots];
}

export function canonicalAllowedFile(target, roots) {
  if (!target || typeof target !== 'string' || target.length > 4096 || !isAbsolute(target)) return null;
  if (IS_WIN ? /[%\0]/.test(target) : /[%\0\\]/.test(target)) return null;
  if (target.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) return null;
  const real = safeRealpath(target);
  if (!real) return null;
  const st = statOf(real);
  if (!st.isFile) return null;
  const realCmp = pathKey(real);
  const ok = roots.some((r) => {
    const rootCmp = pathKey(r);
    return realCmp.startsWith(rootCmp) || realCmp === rootCmp.slice(0, -1);
  });
  return ok ? pathToFileURL(real).href : null;
}
