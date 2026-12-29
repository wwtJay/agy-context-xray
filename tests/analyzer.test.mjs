import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { analyzeConversation } from '../sidecars/xray/lib/analyzer.mjs';
import { clearDbMetaCache } from '../sidecars/xray/lib/proto.mjs';
import { createStandaloneServer } from '../sidecars/xray/main.mjs';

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

function buildGenBlob(stepIndex, used, max, groups) {
  const gBufs = groups.map((g) =>
    encodeLenField(
      1,
      Buffer.concat([
        encodeLenField(1, g.label),
        encodeVarintField(4, g.tokens),
        ...(g.children || []).map((c) =>
          encodeLenField(5, Buffer.concat([encodeLenField(1, c.label), encodeVarintField(3, c.tokens)]))
        ),
      ])
    )
  );
  const cwm = Buffer.concat([
    encodeVarintField(1, used),
    encodeVarintField(2, max),
    encodeLenField(3, Buffer.concat(gBufs)),
  ]);
  const meta = Buffer.concat([
    encodeLenField(9, encodeLenField(10, cwm)),
    encodeLenField(19, 'gemini-4-neon-xhigh'),
    encodeLenField(21, 'Gemini 4 Neon (XHigh)'),
  ]);
  return Buffer.concat([encodeLenField(1, meta), encodeVarintField(2, stepIndex)]);
}

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-e2e-'));
  const appData = path.join(root, 'antigravity');
  const configDir = path.join(root, 'config');
  const convId = '11111111-2222-3333-4444-555555555555';
  const subId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  const logDir = path.join(appData, 'brain', convId, '.system_generated', 'logs');
  const subLogDir = path.join(appData, 'brain', subId, '.system_generated', 'logs');
  const convDir = path.join(appData, 'conversations');
  const mcpDir = path.join(appData, 'mcp', 'github');
  const skillsDir = path.join(configDir, 'skills', 'demo-skill');
  const rulesDir = path.join(configDir, 'rules');

  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(subLogDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(mcpDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(rulesDir, { recursive: true });

  // Customizations: 1 rule, 1 skill, 1 MCP schema, 1 artifact
  fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), 'Always write clean unit tests.\n'.repeat(20));
  fs.writeFileSync(
    path.join(skillsDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill description\n---\nFull skill instructions body.\n'.repeat(10)
  );
  fs.writeFileSync(
    path.join(mcpDir, 'search_code.json'),
    JSON.stringify({ name: 'search_code', description: 'Search code across repos', schema: 'x'.repeat(3600) })
  );
  fs.writeFileSync(path.join(appData, 'brain', convId, 'plan.md'), '# Plan\nStep 1\nStep 2\n');

  // Main transcript with 3 planner steps, 1 heavy tool call, 1 compaction, 1 subagent spawn
  const bigOutput = 'log line payload data\n'.repeat(1800);
  const steps = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-29T06:00:00Z', content: '<USER_REQUEST>\nInspect context\n</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      created_at: '2026-12-29T06:00:02Z',
      input_tokens: 18000,
      cache_read_tokens: 0,
      output_tokens: 400,
      thinking: 'Planning tool calls',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-12-29T06:00:05Z',
      content: `Created At: 2026-12-29T14:00:05+08:00\nCompleted At: 2026-12-29T14:00:07+08:00\n${bigOutput}`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      created_at: '2026-12-29T06:00:08Z',
      input_tokens: 12000,
      cache_read_tokens: 18000,
      output_tokens: 350,
      thinking: 'Spawning research subagent',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Code Explorer"' } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      created_at: '2026-12-29T06:00:12Z',
      content: JSON.stringify({ conversationId: subId }),
    },
    {
      step_index: 5,
      type: 'CHECKPOINT',
      created_at: '2026-12-29T06:00:20Z',
      input_tokens: 32000,
      output_tokens: 1200,
      content: 'Summary of steps 0-4',
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      created_at: '2026-12-29T06:00:25Z',
      input_tokens: 4000,
      cache_read_tokens: 16000,
      output_tokens: 280,
      content: 'All done!',
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  // Subagent transcript
  fs.writeFileSync(
    path.join(subLogDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-hydrogen-high',
      created_at: '2026-12-29T06:00:10Z',
      input_tokens: 2000,
      cache_read_tokens: 8000,
      output_tokens: 300,
    }) + '\n'
  );

  // Main conversation DB with real gen_metadata breakdown across steps 1 and 6
  const db = new DatabaseSync(path.join(convDir, `${convId}.db`));
  db.exec('CREATE TABLE gen_metadata (data BLOB);');
  const ins = db.prepare('INSERT INTO gen_metadata (data) VALUES (?)');
  ins.run(
    buildGenBlob(1, 18000, 256000, [
      { label: 'System Prompt', tokens: 6000, children: [{ label: 'identity', tokens: 6000 }] },
      { label: 'Chat Messages', tokens: 12000, children: [{ label: '0: USER_INPUT', tokens: 12000 }] },
    ])
  );
  ins.run(
    buildGenBlob(6, 20000, 256000, [
      { label: 'System Prompt', tokens: 6000, children: [{ label: 'identity', tokens: 6000 }] },
      { label: 'Tools', tokens: 4000, children: [{ label: 'run_command', tokens: 4000 }] },
      { label: 'Chat Messages', tokens: 10000, children: [{ label: '5: CHECKPOINT', tokens: 10000 }] },
    ])
  );
  db.close();

  return { root, appData, configDir, convId, subId };
}

test('analyzeConversation combines host DB breakdown, step diffs, compactions, subagents, audit, and diagnostics', async () => {
  clearDbMetaCache();
  const fx = setupFixture();
  try {
    const snap = await analyzeConversation(fx.appData, fx.convId, {
      configDir: fx.configDir,
      skipLs: true,
    });
    assert.equal(snap.found, true);
    assert.equal(snap.dataSource.breakdown, 'host_db');
    assert.equal(snap.dataSource.zeroQuotaGuaranteed, true);
    assert.equal(snap.usedTokens, 20000);
    assert.equal(snap.contextLimit, 256000);
    assert.equal(snap.compaction.count, 1);
    assert.equal(snap.compaction.totalSavedTokens, 12000);

    // Per-step browser & group diff + speed telemetry
    assert.equal(snap.details.stepBrowser.length, 3);
    assert.ok(snap.speed.latestTokPerSec > 0);
    assert.ok(snap.speed.avgTokPerSec > 0);
    const step1 = snap.details.stepBrowser[0];
    assert.ok(step1.tokPerSec > 0);
    const step6 = snap.details.stepBrowser[2];
    assert.equal(step6.stepIndex, 6);
    assert.equal(step6.compacted, true);
    assert.equal(step6.deltaTokens, -10000);
    assert.ok(step6.groupDiffs.some((d) => d.label === 'Tools' && d.delta === 4000));
    assert.ok(step6.groupDiffs.some((d) => d.label === 'Chat Messages' && d.delta === -2000));

    // Subagent discovery
    assert.equal(snap.details.spawnedSubagents.length, 1);
    assert.equal(snap.details.spawnedSubagents[0].conversationId, fx.subId);
    assert.equal(snap.details.spawnedSubagents[0].stats.promptTokens, 10000);

    // Customizations & MCP audit
    assert.equal(snap.details.mcpServers.length, 1);
    assert.equal(snap.details.rules.length, 1);
    assert.equal(snap.details.skills.length, 1);
    assert.equal(snap.details.artifacts.length, 1);

    // Execution trace swimlanes
    assert.ok(snap.details.executionTrace.some((e) => e.lane === 'compaction'));
    assert.ok(snap.details.executionTrace.some((e) => e.lane === 'subagent'));

    // Diagnostics zero-LLM
    assert.equal(snap.diagnostics.zeroLlmCalls, true);
    assert.ok(snap.diagnostics.score >= 0 && snap.diagnostics.score <= 100);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('standalone HTTP server serves dual pages, ETag short-circuiting, sessions, and insights', async () => {
  clearDbMetaCache();
  const fx = setupFixture();
  const server = createStandaloneServer({ explicitAppData: fx.appData });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.zeroQuota, true);

    const auxHtml = await (await fetch(`${base}/`)).text();
    assert.match(auxHtml, /data-view-mode="aux"/);
    const fullHtml = await (await fetch(`${base}/full`)).text();
    assert.match(fullHtml, /data-view-mode="full"/);

    const first = await (await fetch(`${base}/api/context?conversationId=${fx.convId}`)).json();
    assert.equal(first.found, true);
    assert.ok(first.etag);

    const second = await (
      await fetch(`${base}/api/context?conversationId=${fx.convId}&etag=${encodeURIComponent(first.etag)}`)
    ).json();
    assert.equal(second.unchanged, true);

    const sess = await (await fetch(`${base}/api/sessions`)).json();
    assert.ok(sess.sessions.length >= 2);

    const ins = await (await fetch(`${base}/api/insights?force=1`)).json();
    assert.equal(ins.heatmap.days.length, 364);
    assert.ok(ins.models.length >= 1);

    const tele = await (await fetch(`${base}/api/telemetry?conversationId=${fx.convId}`)).json();
    assert.equal(tele.found, true);
    assert.equal(tele.conversationId, fx.convId);
    assert.ok(tele.latestTokPerSec > 0);
    assert.equal(tele.lastCacheHitRatio, 80);
  } finally {
    server.close();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
