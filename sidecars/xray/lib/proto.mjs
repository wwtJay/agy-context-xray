/**
 * Read-only protobuf decoder and WAL-safe SQLite metadata reader for Antigravity
 * conversation databases (`conversations/<uuid>.db`).
 *
 * Guarantees:
 * - Strictly read-only (`{ readOnly: true }`), never writes or checkpoints WAL.
 * - Skips DBs that have a non-empty `-wal` without a `-shm` file so SQLite never
 *   attempts to create `-shm` or touch disk.
 * - Caches decoded metadata by `(dbMtime, dbSize, walMtime, walSize)` signature.
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_CONTEXT_LIMIT = 1048576; // 1M tokens

export const MODEL_IDS = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1016: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1047: 'gemini-3-flash-preview',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1084: 'gemini-3-flash-preview',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1400: 'claude-opus-5-5-low',
  1401: 'claude-opus-5-5-medium',
  1402: 'claude-opus-5-5-high',
  1403: 'claude-sonnet-5-5-low',
  1404: 'claude-sonnet-5-5-medium',
  1405: 'claude-sonnet-5-5-high',
  1417: 'gemini-4-argon-high',
  1418: 'gemini-4-argon-medium',
  1419: 'gemini-4-argon-low',
  1427: 'gemini-4-carbon-high',
  1437: 'gemini-4-carbon-medium',
  1438: 'gemini-4-carbon-low',
  1525: 'gemini-4-hydrogen-high',
  1526: 'gemini-4-hydrogen-medium',
  1527: 'gemini-4-hydrogen-low',
  1528: 'gemini-4-hydrogen-xhigh',
  1667: 'gemini-pro-orchestrator',
  1669: 'gemini-flash-worker-agy',
  1681: 'gemini-pro-orchestrator-argon',
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function statOf(filePath) {
  try {
    const s = statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, isFile: s.isFile(), isDir: s.isDirectory() };
  } catch {
    return { mtime: 0, size: -1, isFile: false, isDir: false };
  }
}

/**
 * Decode raw protobuf bytes into Map<fieldNumber, Array<number | bigint | Uint8Array>>.
 */
export function decodeProtoFields(bytes) {
  const result = new Map();
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return result;
  let offset = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= bytes.length) throw new Error('Truncated varint');
      const byte = bytes[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error('Malformed varint');
  };

  while (offset < bytes.length) {
    let tag;
    try {
      tag = readVarint();
    } catch {
      break;
    }
    if (typeof tag !== 'number') break;
    const fieldNumber = Math.floor(tag / 8);
    const wire = tag % 8;
    if (fieldNumber <= 0) break;

    if (wire === 0) {
      let v;
      try {
        v = readVarint();
      } catch {
        break;
      }
      let arr = result.get(fieldNumber);
      if (!arr) {
        arr = [];
        result.set(fieldNumber, arr);
      }
      arr.push(v);
    } else if (wire === 1 || wire === 5 || wire === 2) {
      let length;
      if (wire === 2) {
        try {
          length = readVarint();
        } catch {
          break;
        }
      } else {
        length = wire === 1 ? 8 : 4;
      }
      if (typeof length !== 'number' || length < 0 || length > bytes.length - offset) break;
      const slice = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire === 2) {
        let arr = result.get(fieldNumber);
        if (!arr) {
          arr = [];
          result.set(fieldNumber, arr);
        }
        arr.push(slice);
      }
    } else {
      break;
    }
  }
  return result;
}

export function protoNum(map, key, fallback = 0) {
  const arr = map.get(key);
  if (!arr || !arr.length) return fallback;
  const v = arr[0];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function protoNums(map, key) {
  const arr = map.get(key);
  if (!arr) return [];
  return arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
}

export function protoBytes(map, key) {
  const arr = map.get(key);
  if (!arr || !arr.length) return undefined;
  return arr[0] instanceof Uint8Array ? arr[0] : undefined;
}

export function protoAllBytes(map, key) {
  const arr = map.get(key);
  if (!arr) return [];
  return arr.filter((v) => v instanceof Uint8Array);
}

export function protoNested(map, key) {
  const b = protoBytes(map, key);
  if (!b) return new Map();
  try {
    return decodeProtoFields(b);
  } catch {
    return new Map();
  }
}

export function protoText(map, key) {
  const b = protoBytes(map, key);
  if (!b) return '';
  try {
    return utf8Decoder.decode(b).trim();
  } catch {
    return '';
  }
}

export function normalizeModelSlug(rawName) {
  if (!rawName || typeof rawName !== 'string') return '';
  let s = rawName
    .trim()
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, '-$1')
    .replace(/\s+/g, '-');
  if (s.startsWith('claude-')) {
    s = s
      .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1')
      .replaceAll('.', '-');
  }
  return s;
}

export function isConcreteModelSlug(model) {
  return (
    (model === 'gemini-pro-orchestrator' ||
      model === 'gemini-pro-orchestrator-argon' ||
      model === 'gemini-flash-worker-agy' ||
      /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model)) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model) &&
    !/^gemini-4-argon-[bf]$/.test(model) &&
    !/^gemini-3\.8-flash-n$/.test(model)
  );
}

export function formatModelLabel(slug) {
  const id = normalizeModelSlug(slug);
  if (!id) return 'Default model';
  if (id === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)';
  if (id === 'gemini-pro-orchestrator-argon') return 'Orchestrator (Neon)';
  if (id === 'gemini-flash-worker-agy') return 'Gemini Flash Worker';
  const effortMatch = id.match(/^(.*?)-(extra-low|low|medium|high|xhigh|tiered)$/);
  const base = effortMatch ? effortMatch[1] : id;
  const effort = effortMatch ? effortMatch[2].replace('-', ' ') : '';
  const claudeMatch = base.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/);
  let label;
  if (claudeMatch) {
    const tier = claudeMatch[1].replace(/^./, (c) => c.toUpperCase());
    const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    label = `Claude ${tier} ${ver}`;
  } else if (base.startsWith('gpt-oss-')) {
    label = base.replace(/^gpt-oss-/, 'GPT-OSS ').toUpperCase();
  } else {
    label = base
      .split('-')
      .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join(' ');
  }
  if (!effort) return label;
  const effTitle = effort === 'xhigh' ? 'XHigh' : effort.replace(/\b\w/g, (c) => c.toUpperCase());
  return `${label} (${effTitle})`;
}

export function resolveModelContextLimit(rawModel, agyMaxTokenLimit = 0, dbContextMax = 0) {
  const modelId = normalizeModelSlug(rawModel);
  let modelMaxTokens = DEFAULT_CONTEXT_LIMIT;

  if (modelId) {
    if (/^gpt-oss-120b/.test(modelId)) {
      modelMaxTokens = 131072;
    } else if (
      /^claude-(?:sonnet|opus|haiku)-4-5(?:$|-)/.test(modelId) ||
      /^claude-(?:sonnet|opus)-4(?:$|-2)/.test(modelId)
    ) {
      modelMaxTokens = 200000;
    } else if (
      /^claude-(?:opus|sonnet|haiku)-5(?:$|-)/.test(modelId) ||
      /^claude-(?:opus|sonnet)-4-(?:6|7|8)(?:$|-)/.test(modelId)
    ) {
      modelMaxTokens = 1000000;
    } else if (/^gemini-3\.1-flash-image/.test(modelId)) {
      modelMaxTokens = 131072;
    } else if (/^gemini-3-pro-image/.test(modelId)) {
      modelMaxTokens = 65536;
    } else if (/^gemini-2\.5-flash-image/.test(modelId)) {
      modelMaxTokens = 32768;
    } else {
      modelMaxTokens = DEFAULT_CONTEXT_LIMIT;
    }
  }

  const agyDefault = modelId.includes('orchestrator')
    ? 512000
    : Math.min(modelMaxTokens, 256000);

  let contextLimit = agyDefault;
  let limitSource = 'antigravity-default';
  if (dbContextMax > 0) {
    contextLimit = dbContextMax;
    limitSource = 'host_db';
  } else if (agyMaxTokenLimit > 0) {
    contextLimit = agyMaxTokenLimit;
    limitSource = 'executor_metadata';
  }

  return {
    modelId: modelId || '',
    modelLabel: formatModelLabel(modelId),
    contextLimit,
    modelMaxTokens,
    limitSource,
  };
}

/**
 * Decode official `context_window_metadata.breakdown` groups and children.
 * Caps groups at 20 and children per group at 120 to bound memory.
 */
export function decodeContextBreakdownGroups(breakdownBytes, { maxGroups = 20, maxChildren = 120 } = {}) {
  if (!(breakdownBytes instanceof Uint8Array) || breakdownBytes.length === 0) return [];
  let root;
  try {
    root = decodeProtoFields(breakdownBytes);
  } catch {
    return [];
  }
  const groupBlobs = protoAllBytes(root, 1);
  const groups = [];
  for (let i = 0; i < groupBlobs.length && groups.length < maxGroups; i++) {
    let gMap;
    try {
      gMap = decodeProtoFields(groupBlobs[i]);
    } catch {
      continue;
    }
    const label = protoText(gMap, 1);
    const tokens = Math.max(0, Math.round(protoNum(gMap, 4, 0)));
    const childBlobs = protoAllBytes(gMap, 5);
    const children = [];
    for (let j = 0; j < childBlobs.length && children.length < maxChildren; j++) {
      let cMap;
      try {
        cMap = decodeProtoFields(childBlobs[j]);
      } catch {
        continue;
      }
      const cLabel = protoText(cMap, 1);
      const cTokens = Math.max(0, Math.round(protoNum(cMap, 3, 0)));
      if (!cLabel && !cTokens) continue;
      children.push({ label: cLabel, tokens: cTokens });
    }
    children.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
    if (!label && !tokens && children.length === 0) continue;
    groups.push({ label: label || 'Other', tokens, children });
  }
  return groups;
}

/**
 * Decode a single `gen_metadata.data` BLOB into structured step metadata.
 *
 * Verified schema:
 * - root.1: chat_model
 *   - chat_model.2: stepIndex (optional/repeated)
 *   - chat_model.4: usage { 1: modelId, 2: input, 3: output, 5: cacheRead, 7: responseId, 9: thinking, 10: response }
 *   - chat_model.9: start { 10: context_window_metadata { 1: usedTokens, 2: maxTokens, 3: breakdown } }
 *   - chat_model.11: ttft { 1: sec }
 *   - chat_model.12: stream { 1: sec }
 *   - chat_model.19: rawModel
 *   - chat_model.21: modelLabel
 * - root.2: stepIndex (varint)
 */
export function extractStepMetaFromGenMetadataBlob(blob) {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return [];
  let root;
  try {
    root = decodeProtoFields(blob);
  } catch {
    return [];
  }
  const chatModelBytes = protoBytes(root, 1);
  if (!chatModelBytes) return [];
  let cm;
  try {
    cm = decodeProtoFields(chatModelBytes);
  } catch {
    return [];
  }

  const rootStepIndices = protoNums(root, 2);
  const cmStepIndices = protoNums(cm, 2);
  const stepIndices = rootStepIndices.length ? rootStepIndices : cmStepIndices;
  const effectiveSteps = stepIndices.length ? stepIndices : [-1];

  const usageMap = protoNested(cm, 4);
  const usageModelId = protoNum(usageMap, 1, 0);
  const inputTokens = protoNum(usageMap, 2, 0);
  const outputTokens = protoNum(usageMap, 3, 0);
  const cacheReadTokens = protoNum(usageMap, 5, 0);
  const responseId = protoText(usageMap, 7);
  const thinkingTokens = protoNum(usageMap, 9, 0);
  const responseTokens = protoNum(usageMap, 10, 0);

  const hasUsage =
    inputTokens > 0 ||
    outputTokens > 0 ||
    cacheReadTokens > 0 ||
    thinkingTokens > 0 ||
    responseTokens > 0;

  const usage = hasUsage
    ? { inputTokens, outputTokens, cacheReadTokens, thinkingTokens, responseTokens }
    : null;

  const startMap = protoNested(cm, 9);
  const cwmBytes = protoBytes(startMap, 10);
  let context = null;
  if (cwmBytes) {
    try {
      const cwm = decodeProtoFields(cwmBytes);
      const usedTokens = Math.max(0, Math.round(protoNum(cwm, 1, 0)));
      const maxTokens = Math.max(0, Math.round(protoNum(cwm, 2, 0)));
      const groups = decodeContextBreakdownGroups(protoBytes(cwm, 3));
      const groupTokens = groups.reduce((acc, g) => acc + g.tokens, 0);
      if (usedTokens > 0 || maxTokens > 0 || groups.length > 0) {
        context = { usedTokens, maxTokens, groupTokens, groups };
      }
    } catch {
      // ignore malformed context_window_metadata
    }
  }

  const decodeDurationSec = (m) => {
    const sec = protoNum(m, 1, 0);
    const nanos = protoNum(m, 2, 0);
    if (sec <= 0 && nanos <= 0) return 0;
    return Number((sec + nanos / 1e9).toFixed(3));
  };
  const ttftMap = protoNested(cm, 11);
  const streamMap = protoNested(cm, 12);
  const ttftSec = decodeDurationSec(ttftMap);
  const streamSec = decodeDurationSec(streamMap);

  const rawModel = protoText(cm, 19);
  const rawLabel = protoText(cm, 21);
  const candidates = [rawModel, rawLabel].map(normalizeModelSlug).filter(Boolean);
  let modelSlug = candidates.find(isConcreteModelSlug) || '';
  if (!modelSlug) {
    const modelId = protoNum(cm, 3, 0) || usageModelId;
    if (modelId > 0 && MODEL_IDS[modelId]) modelSlug = MODEL_IDS[modelId];
  }
  if (!modelSlug) {
    modelSlug = candidates.find((n) => n && !/^model[_-]/.test(n)) || '';
  }

  const modelLabel = rawLabel || (modelSlug ? formatModelLabel(modelSlug) : '');

  return effectiveSteps.map((stepIndex) => ({
    stepIndex,
    responseId: responseId || '',
    modelSlug,
    modelLabel,
    usage,
    context,
    ttftSec,
    streamSec,
  }));
}

/**
 * Decode `trajectory_metadata_blob.data` for parent-child subagent lineage.
 */
export function decodeTrajectoryMetadataBlob(blob) {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return null;
  let root;
  try {
    root = decodeProtoFields(blob);
  } catch {
    return null;
  }
  const sub = protoNested(root, 4);
  const subagentType = protoText(sub, 1);
  const subagentRole = protoText(sub, 2);
  const parentCascadeId = protoText(root, 5);
  const rootCascadeId = protoText(root, 6);
  if (!subagentType && !subagentRole && !parentCascadeId && !rootCascadeId) return null;
  return {
    subagentType: subagentType || '',
    subagentRole: subagentRole || '',
    parentCascadeId: parentCascadeId || '',
    rootCascadeId: rootCascadeId || '',
  };
}

/**
 * Keep full child breakdowns only for the latest `childSteps` steps to bound payload size,
 * while preserving top-level group totals for older steps.
 */
export function selectStepContexts(stepMetaMap, { maxSteps = 200, childSteps = 40 } = {}) {
  if (!(stepMetaMap instanceof Map) || stepMetaMap.size === 0) return [];
  const entries = [];
  for (const [stepIndex, meta] of stepMetaMap.entries()) {
    if (!meta?.context) continue;
    entries.push({ stepIndex: Number(stepIndex), context: meta.context });
  }
  entries.sort((a, b) => a.stepIndex - b.stepIndex);
  const sliced = entries.length > maxSteps ? entries.slice(-maxSteps) : entries;
  const childCutoff = Math.max(0, sliced.length - childSteps);
  return sliced.map((entry, idx) => {
    const keepChildren = idx >= childCutoff;
    return {
      stepIndex: entry.stepIndex,
      usedTokens: entry.context.usedTokens,
      maxTokens: entry.context.maxTokens,
      groupTokens: entry.context.groupTokens,
      groups: entry.context.groups.map((g) => ({
        label: g.label,
        tokens: g.tokens,
        children: keepChildren ? g.children : [],
      })),
    };
  });
}

const dbMetaCache = new Map(); // dbPath -> { sig, result }

export function clearDbMetaCache() {
  dbMetaCache.clear();
}

/**
 * Safely inspect `conversations/<uuid>.db` in strict read-only mode.
 * Returns `{ readMode, skippedReason, stepMetaMap, latestContext, agyMaxTokenLimit, modelSlug, modelLabel, trajectoryMeta }`.
 */
export function loadConversationDbMeta(dbPath) {
  const empty = {
    readMode: 'missing',
    skippedReason: null,
    stepMetaMap: new Map(),
    latestContext: null,
    agyMaxTokenLimit: 0,
    modelSlug: '',
    modelLabel: '',
    trajectoryMeta: null,
  };
  if (!dbPath) return empty;
  const dbSt = statOf(dbPath);
  if (!dbSt.isFile || dbSt.size <= 0) return empty;

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const walSt = statOf(walPath);
  const shmSt = statOf(shmPath);

  // Critical safety guard: never open a WAL DB if `-shm` is absent, otherwise SQLite
  // tries to initialize shared-memory / recovery files next to Antigravity's DB.
  if (walSt.isFile && walSt.size > 0 && !shmSt.isFile) {
    return {
      ...empty,
      readMode: 'skipped',
      skippedReason: 'wal_without_shm',
    };
  }

  const sig = `${dbSt.mtime}:${dbSt.size}:${walSt.mtime}:${walSt.size}`;
  const cached = dbMetaCache.get(dbPath);
  if (cached && cached.sig === sig) return cached.result;

  const stepMetaMap = new Map();
  let latestContext = null;
  let agyMaxTokenLimit = 0;
  let trajectoryMeta = null;
  const foundModels = [];
  let readMode = walSt.isFile && walSt.size > 0 ? 'mode_ro_wal' : 'mode_ro';

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 150;');
    } catch {}

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );

    if (tables.has('gen_metadata')) {
      const rows = db.prepare('SELECT rowid, data FROM gen_metadata ORDER BY rowid ASC').all();
      for (const row of rows) {
        if (!(row?.data instanceof Uint8Array)) continue;
        const decoded = extractStepMetaFromGenMetadataBlob(row.data);
        for (const item of decoded) {
          if (item.modelSlug) foundModels.push({ slug: item.modelSlug, label: item.modelLabel });
          if (item.context) latestContext = item.context;
          if (item.stepIndex >= 0) {
            const prev = stepMetaMap.get(item.stepIndex);
            stepMetaMap.set(item.stepIndex, {
              ...prev,
              ...item,
              usage: item.usage || prev?.usage || null,
              context: item.context || prev?.context || null,
              ttftSec: item.ttftSec || prev?.ttftSec || 0,
              streamSec: item.streamSec || prev?.streamSec || 0,
              modelSlug: item.modelSlug || prev?.modelSlug || '',
              modelLabel: item.modelLabel || prev?.modelLabel || '',
            });
          }
        }
      }
    }

    if (tables.has('executor_metadata')) {
      const emRow = db.prepare('SELECT data FROM executor_metadata ORDER BY rowid DESC LIMIT 1').get();
      if (emRow?.data instanceof Uint8Array) {
        const root = decodeProtoFields(emRow.data);
        const cc = protoNested(root, 10);
        const cp = protoNested(cc, 2);
        const lim = protoNum(cp, 5, 0);
        if (lim > 0) agyMaxTokenLimit = lim;
      }
    }

    if (tables.has('trajectory_metadata_blob')) {
      const tmRow = db
        .prepare('SELECT data FROM trajectory_metadata_blob ORDER BY rowid DESC LIMIT 1')
        .get();
      if (tmRow?.data instanceof Uint8Array) {
        trajectoryMeta = decodeTrajectoryMetadataBlob(tmRow.data);
      }
    }
  } catch {
    readMode = 'error';
  } finally {
    try {
      db?.close();
    } catch {}
  }

  // Pick the most recent concrete non-worker model slug
  let chosen = null;
  for (let i = foundModels.length - 1; i >= 0; i--) {
    const m = foundModels[i];
    if (isConcreteModelSlug(m.slug) && m.slug !== 'gemini-flash-worker-agy') {
      chosen = m;
      break;
    }
  }
  if (!chosen) {
    for (let i = foundModels.length - 1; i >= 0; i--) {
      if (isConcreteModelSlug(foundModels[i].slug)) {
        chosen = foundModels[i];
        break;
      }
    }
  }
  if (!chosen && foundModels.length) {
    chosen = foundModels[foundModels.length - 1];
  }

  const result = {
    readMode,
    skippedReason: null,
    stepMetaMap,
    latestContext,
    agyMaxTokenLimit,
    modelSlug: chosen?.slug || '',
    modelLabel: chosen?.label || '',
    trajectoryMeta,
  };

  if (dbMetaCache.size > 150) dbMetaCache.clear();
  dbMetaCache.set(dbPath, { sig, result });
  return result;
}

export function resolveConversationDbPath(appData, convId) {
  if (!appData || !convId) return null;
  const p = join(appData, 'conversations', `${convId}.db`);
  return existsSync(p) ? p : null;
}
