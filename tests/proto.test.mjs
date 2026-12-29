import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  clearDbMetaCache,
  decodeTrajectoryMetadataBlob,
  extractStepMetaFromGenMetadataBlob,
  loadConversationDbMeta,
  selectStepContexts,
} from '../sidecars/xray/lib/proto.mjs';

function encodeVarint(n) {
  let v = BigInt(n >>> 0);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeLenField(fieldNum, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function buildGenMetadataBlob({
  stepIndex = 7,
  model = 'gemini-4-neon-xhigh',
  modelLabel = 'Gemini 4 Neon (XHigh)',
  inputTokens = 1000,
  outputTokens = 200,
  cacheReadTokens = 800,
  thinkingTokens = 50,
  responseTokens = 180,
  usedTokens = 32000,
  maxTokens = 512000,
  groups = [],
} = {}) {
  const child = (label, tokens) =>
    encodeLenField(5, Buffer.concat([encodeLenField(1, label), encodeVarintField(3, tokens)]));
  const group = (label, tokens, children = []) =>
    encodeLenField(
      1,
      Buffer.concat([
        encodeLenField(1, label),
        encodeVarintField(4, tokens),
        ...children.map((c) => child(c.label, c.tokens)),
      ])
    );

  const breakdown = Buffer.concat(groups.map((g) => group(g.label, g.tokens, g.children)));
  const cwm = Buffer.concat([
    encodeVarintField(1, usedTokens),
    encodeVarintField(2, maxTokens),
    encodeLenField(3, breakdown),
  ]);
  const usage = Buffer.concat([
    encodeVarintField(2, inputTokens),
    encodeVarintField(3, outputTokens),
    encodeVarintField(5, cacheReadTokens),
    encodeLenField(7, `resp-${stepIndex}`),
    encodeVarintField(9, thinkingTokens),
    encodeVarintField(10, responseTokens),
  ]);
  const meta = Buffer.concat([
    encodeLenField(4, usage),
    encodeLenField(9, encodeLenField(10, cwm)),
    encodeLenField(11, encodeVarintField(1, 2)),
    encodeLenField(12, encodeVarintField(1, 5)),
    encodeLenField(19, model),
    encodeLenField(21, modelLabel),
  ]);
  return Buffer.concat([encodeLenField(1, meta), encodeVarintField(2, stepIndex)]);
}

function buildTrajectoryBlob({ subagentType, subagentRole, parentCascadeId, rootCascadeId }) {
  const parts = [];
  if (subagentType || subagentRole) {
    parts.push(
      encodeLenField(
        4,
        Buffer.concat([
          subagentType ? encodeLenField(1, subagentType) : Buffer.alloc(0),
          subagentRole ? encodeLenField(2, subagentRole) : Buffer.alloc(0),
        ])
      )
    );
  }
  if (parentCascadeId) parts.push(encodeLenField(5, parentCascadeId));
  if (rootCascadeId) parts.push(encodeLenField(6, rootCascadeId));
  return Buffer.concat(parts);
}

test('extractStepMetaFromGenMetadataBlob decodes official usage and context_window_metadata', () => {
  const blob = buildGenMetadataBlob({
    stepIndex: 7,
    groups: [
      { label: 'System Prompt', tokens: 3000, children: [{ label: 'identity', tokens: 99 }] },
      {
        label: 'Chat Messages',
        tokens: 9000,
        children: [
          { label: '7: USER_INPUT', tokens: 4000 },
          { label: '8: PLANNER_RESPONSE', tokens: 5000 },
        ],
      },
    ],
  });

  const entries = extractStepMetaFromGenMetadataBlob(blob);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stepIndex, 7);
  assert.deepEqual(entries[0].usage, {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 800,
    thinkingTokens: 50,
    responseTokens: 180,
  });
  assert.equal(entries[0].context.usedTokens, 32000);
  assert.equal(entries[0].context.maxTokens, 512000);
  assert.equal(entries[0].context.groupTokens, 12000);
  assert.equal(entries[0].context.groups.length, 2);
  assert.equal(entries[0].context.groups[0].label, 'System Prompt');
  assert.deepEqual(entries[0].context.groups[0].children, [{ label: 'identity', tokens: 99 }]);
  // Children sorted descending by tokens
  assert.deepEqual(
    entries[0].context.groups[1].children.map((c) => c.label),
    ['8: PLANNER_RESPONSE', '7: USER_INPUT']
  );
});

test('decodeTrajectoryMetadataBlob decodes parent and root lineage', () => {
  const blob = buildTrajectoryBlob({
    subagentType: 'research',
    subagentRole: 'Code Explorer',
    parentCascadeId: '11111111-1111-1111-1111-111111111111',
    rootCascadeId: '00000000-0000-0000-0000-000000000000',
  });
  const decoded = decodeTrajectoryMetadataBlob(blob);
  assert.deepEqual(decoded, {
    subagentType: 'research',
    subagentRole: 'Code Explorer',
    parentCascadeId: '11111111-1111-1111-1111-111111111111',
    rootCascadeId: '00000000-0000-0000-0000-000000000000',
  });
});

test('loadConversationDbMeta enforces WAL safety and read-only SHA-256 invariance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-proto-'));
  let writer = null;
  try {
    clearDbMetaCache();
    const walDbPath = path.join(dir, 'wal-active.db');
    writer = new DatabaseSync(walDbPath);
    writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (data BLOB);');
    writer
      .prepare('INSERT INTO gen_metadata (data) VALUES (?)')
      .run(buildGenMetadataBlob({ stepIndex: 1, model: 'gemini-4-hydrogen', modelLabel: 'Gemini 4 Hydrogen (High)' }));
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    writer
      .prepare('INSERT INTO gen_metadata (data) VALUES (?)')
      .run(buildGenMetadataBlob({ stepIndex: 2, model: 'claude-sonnet-5-5', modelLabel: 'Claude Sonnet 5.5' }));

    const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(walDbPath)).digest('hex');
    const meta = loadConversationDbMeta(walDbPath);
    assert.equal(meta.readMode, 'mode_ro_wal');
    assert.equal(meta.stepMetaMap.get(2)?.modelLabel, 'Claude Sonnet 5.5');
    const hashAfter = crypto.createHash('sha256').update(fs.readFileSync(walDbPath)).digest('hex');
    assert.equal(hashAfter, hashBefore, 'Read-only access must never mutate .db bytes');

    writer.close();
    writer = null;

    // Orphan WAL without -shm must be skipped safely without creating -shm
    const noShmPath = path.join(dir, 'no-shm.db');
    fs.copyFileSync(walDbPath, noShmPath);
    fs.writeFileSync(`${noShmPath}-wal`, Buffer.alloc(1024, 0xaa));
    const skipped = loadConversationDbMeta(noShmPath);
    assert.equal(skipped.readMode, 'skipped');
    assert.equal(skipped.skippedReason, 'wal_without_shm');
    assert.equal(fs.existsSync(`${noShmPath}-shm`), false, 'Must never create -shm file');

    // Corrupt DB fails gracefully
    const corruptPath = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corruptPath, Buffer.from('not-sqlite'));
    const bad = loadConversationDbMeta(corruptPath);
    assert.equal(bad.stepMetaMap.size, 0);
  } finally {
    try {
      writer?.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectStepContexts trims children for older steps while keeping group totals', () => {
  const map = new Map();
  for (let i = 1; i <= 50; i++) {
    map.set(i, {
      stepIndex: i,
      context: {
        usedTokens: 1000 + i,
        maxTokens: 256000,
        groupTokens: 500,
        groups: [{ label: 'Tools', tokens: 500, children: [{ label: 'read_file', tokens: 500 }] }],
      },
    });
  }
  const selected = selectStepContexts(map, { childSteps: 20 });
  assert.equal(selected.length, 50);
  assert.equal(selected[29].groups[0].children.length, 0);
  assert.equal(selected[29].groups[0].tokens, 500);
  assert.equal(selected[30].groups[0].children.length, 1);
});
