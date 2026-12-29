import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  clearTelemetryCache,
  collectLiveHudTelemetry,
  computeTurnSpeed,
  summarizeSessionSpeed,
} from '../sidecars/xray/lib/telemetry.mjs';
import { clearDbMetaCache } from '../sidecars/xray/lib/proto.mjs';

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

function buildTimedGenBlob(stepIndex, ttftSec, streamSec, ttftNanos = 0, streamNanos = 0) {
  const ttftFields = [];
  if (ttftSec > 0) ttftFields.push(encodeVarintField(1, ttftSec));
  if (ttftNanos > 0) ttftFields.push(encodeVarintField(2, ttftNanos));
  const streamFields = [];
  if (streamSec > 0) streamFields.push(encodeVarintField(1, streamSec));
  if (streamNanos > 0) streamFields.push(encodeVarintField(2, streamNanos));
  const meta = Buffer.concat([
    encodeLenField(11, Buffer.concat(ttftFields)),
    encodeLenField(12, Buffer.concat(streamFields)),
    encodeLenField(19, 'gemini-4-neon-xhigh'),
    encodeLenField(21, 'Gemini 4 Neon (XHigh)'),
  ]);
  return Buffer.concat([encodeLenField(1, meta), encodeVarintField(2, stepIndex)]);
}

function buildTrajectorySubagentBlob(parentId) {
  return encodeLenField(5, parentId);
}

test('computeTurnSpeed prioritizes host DB streamSec, falls back cleanly to step delta and tail mtime', () => {
  const dbRes = computeTurnSpeed({ outputTokens: 600, ttftSec: 1.5, streamSec: 2.0, forwardSec: 9.0 });
  assert.equal(dbRes.tokPerSec, 300);
  assert.equal(dbRes.genSec, 2);
  assert.equal(dbRes.ttftSec, 1.5);
  assert.equal(dbRes.speedSource, 'host_db');

  const deltaRes = computeTurnSpeed({ outputTokens: 340, forwardSec: 5.0 });
  // estTtft = min(4.0, 5*0.32=1.6), genSec = 3.4 -> 100 tok/s
  assert.equal(deltaRes.tokPerSec, 100);
  assert.equal(deltaRes.speedSource, 'step_delta');

  const tailRes = computeTurnSpeed({ outputTokens: 204, tailSec: 3.0 });
  // estTtft = 0.96, genSec = 2.04 -> 100 tok/s
  assert.equal(tailRes.tokPerSec, 100);
  assert.equal(tailRes.speedSource, 'tail_mtime');

  const emptyRes = computeTurnSpeed({ outputTokens: 0, streamSec: 2.0 });
  assert.equal(emptyRes.tokPerSec, 0);
  assert.equal(emptyRes.speedSource, 'none');
});

test('summarizeSessionSpeed computes weighted avg, peak, latest speed, TTFT, and streaming activity', () => {
  const sum = summarizeSessionSpeed(
    [
      { stepIndex: 1, outputTokens: 200, tokPerSec: 100, genSec: 2.0, ttftSec: 1.0, speedSource: 'host_db' },
      { stepIndex: 3, outputTokens: 900, tokPerSec: 300, genSec: 3.0, ttftSec: 2.0, speedSource: 'host_db' },
    ],
    { latestStepStatus: 'RUNNING', lastMtime: Date.now() }
  );
  assert.equal(sum.latestTokPerSec, 300);
  assert.equal(sum.peakTokPerSec, 300);
  // Weighted: (200 + 900) / (2 + 3) = 220 tok/s
  assert.equal(sum.avgTokPerSec, 220);
  assert.equal(sum.avgTtftSec, 1.5);
  assert.equal(sum.latestTtftSec, 2);
  assert.equal(sum.timedTurns, 2);
  assert.equal(sum.activity, 'streaming');
});

test('collectLiveHudTelemetry skips newer subagent in favor of active main session and feeds telemetry-bridge CLI', () => {
  clearTelemetryCache();
  clearDbMetaCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-hud-'));
  try {
    const appData = path.join(root, 'antigravity');
    const mainId = '11111111-aaaa-bbbb-cccc-111111111111';
    const subId = '22222222-aaaa-bbbb-cccc-222222222222';
    const mainLog = path.join(appData, 'brain', mainId, '.system_generated', 'logs');
    const subLog = path.join(appData, 'brain', subId, '.system_generated', 'logs');
    const convDir = path.join(appData, 'conversations');
    fs.mkdirSync(mainLog, { recursive: true });
    fs.mkdirSync(subLog, { recursive: true });
    fs.mkdirSync(convDir, { recursive: true });

    const mainTranscript = path.join(mainLog, 'transcript.jsonl');
    fs.writeFileSync(
      mainTranscript,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-29T08:00:00Z', content: '<USER_REQUEST>Build HUD</USER_REQUEST>' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          created_at: '2026-12-29T08:00:02Z',
          input_tokens: 4000,
          cache_read_tokens: 96000,
          output_tokens: 600,
        }),
      ].join('\n') + '\n'
    );

    // Main DB has exact DB streamSec=2.5s (2s + 500ms nanos), ttftSec=1.2s -> 600 / 2.5 = 240 tok/s
    const mainDb = new DatabaseSync(path.join(convDir, `${mainId}.db`));
    mainDb.exec('CREATE TABLE gen_metadata (data BLOB);');
    mainDb.prepare('INSERT INTO gen_metadata (data) VALUES (?)').run(buildTimedGenBlob(1, 1, 2, 200_000_000, 500_000_000));
    mainDb.close();

    // Newer subagent session (must be skipped by default when auto-detecting active main chat)
    const subTranscript = path.join(subLog, 'transcript.jsonl');
    fs.writeFileSync(
      subTranscript,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        created_at: '2026-12-29T08:01:00Z',
        input_tokens: 5000,
        cache_read_tokens: 5000,
        output_tokens: 100,
      }) + '\n'
    );
    const subDb = new DatabaseSync(path.join(convDir, `${subId}.db`));
    subDb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);');
    subDb.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(buildTrajectorySubagentBlob(mainId));
    subDb.close();

    // Make subagent mtime newer than main
    const now = Date.now() / 1000;
    fs.utimesSync(mainTranscript, now - 5, now - 5);
    fs.utimesSync(subTranscript, now, now);

    const live = collectLiveHudTelemetry({ explicitAppData: appData });
    assert.equal(live.found, true);
    assert.equal(live.conversationId, mainId);
    assert.equal(live.isSubagent, false);
    assert.equal(live.latestTokPerSec, 240);
    assert.equal(live.displayTokPerSec, 240);
    assert.equal(live.speedSource, 'host_db');
    assert.equal(live.ttftSec, 1.2);
    assert.equal(live.lastCacheHitRatio, 96);
    assert.equal(live.promptTokens, 100000);

    // End-to-end CLI bridge check
    const bridgePath = path.resolve(import.meta.dirname, '..', 'hud', 'telemetry-bridge.mjs');
    const rawOut = execFileSync(process.execPath, [bridgePath, '--once', '--appdata', appData], { encoding: 'utf8' });
    const parsed = JSON.parse(rawOut.trim());
    assert.equal(parsed.found, true);
    assert.equal(parsed.conversationId, mainId);
    assert.equal(parsed.latestTokPerSec, 240);
    assert.equal(parsed.lastCacheHitRatio, 96);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
