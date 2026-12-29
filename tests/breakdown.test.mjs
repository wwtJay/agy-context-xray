import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSquarifiedTreemap,
  normalizeDbBreakdown,
  normalizeTranscriptBreakdown,
} from '../sidecars/xray/lib/breakdown.mjs';

test('normalizeDbBreakdown merges duplicate groups, sorts descending, and computes pctOfLimit', () => {
  const res = normalizeDbBreakdown(
    {
      usedTokens: 50000,
      maxTokens: 256000,
      groups: [
        { label: 'Skills', tokens: 4000, children: [{ label: 'a', tokens: 1000 }, { label: 'b', tokens: 3000 }] },
        { label: 'Chat Messages', tokens: 40000, children: [{ label: 'u1', tokens: 40000 }] },
        { label: 'Skills', tokens: 1000, children: [{ label: 'c', tokens: 1000 }] },
      ],
    },
    256000
  );

  assert.equal(res.source, 'host_db');
  assert.equal(res.groups.length, 2);
  assert.equal(res.groups[0].key, 'messages');
  assert.equal(res.groups[1].key, 'skills');
  assert.equal(res.groups[1].tokens, 5000);
  assert.equal(res.groups[1].children[0].label, 'b');
  assert.equal(res.groups[1].children[0].pctOfGroup, 60);
});

test('computeSquarifiedTreemap strictly conserves area and avoids degenerate boxes', () => {
  const items = [
    { key: 'a', tokens: 60000 },
    { key: 'b', tokens: 25000 },
    { key: 'c', tokens: 8000 },
    { key: 'd', tokens: 4000 },
    { key: 'e', tokens: 2000 },
    { key: 'f', tokens: 1000 },
  ];
  const rects = computeSquarifiedTreemap(items, 100, 100);
  assert.equal(rects.length, 6);
  let sumArea = 0;
  for (const r of rects) {
    assert.ok(r.w > 0 && r.h > 0, `Non-positive box for ${r.key}`);
    assert.ok(r.x >= -1e-6 && r.y >= -1e-6);
    assert.ok(r.x + r.w <= 100.01 && r.y + r.h <= 100.01);
    sumArea += r.w * r.h;
  }
  assert.ok(Math.abs(sumArea - 10000) < 0.05, `Expected total area 10000, got ${sumArea}`);
  assert.deepEqual(computeSquarifiedTreemap([], 100, 100), []);
});

test('normalizeTranscriptBreakdown produces clean fallback groups', () => {
  const fb = normalizeTranscriptBreakdown(
    {
      userMessages: 2000,
      agentReplies: 3000,
      agentThinking: 1500,
      toolCallArgs: 500,
      toolCallOutputs: 7000,
      systemPrompt: 4000,
      systemTools: 3000,
      mcpTools: 1000,
      mcpInstructions: 200,
      rulesFiles: 800,
      skillsIndex: 600,
      customAgents: 400,
      systemMessages: 0,
      checkpointBuffer: 0,
    },
    256000
  );
  assert.equal(fb.source, 'transcript_estimate');
  assert.equal(fb.groupTotal, 24000);
  assert.equal(fb.groups[0].key, 'tool_outputs');
  assert.equal(fb.groups[0].tokens, 7500);
});
