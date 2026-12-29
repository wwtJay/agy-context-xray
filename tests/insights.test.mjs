import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearInsightsCache,
  collectCrossSessionInsights,
  estimateCostUsd,
  extractShellCommands,
} from '../sidecars/xray/lib/insights.mjs';

test('extractShellCommands parses PowerShell and Unix command pipelines cleanly', () => {
  const cmds = extractShellCommands('Set-Location C:\\proj; node --test && python script.py | Select-String foo');
  assert.deepEqual(cmds, ['Set-Location', 'node', 'python', 'Select-String']);
});

test('estimateCostUsd calculates reference public API cost', () => {
  const c = estimateCostUsd('gemini-4-neon-xhigh', 1_000_000, 1_000_000, 100_000);
  // 2.5 + 0.25 + 1.5 = 4.25
  assert.ok(Math.abs(c - 4.25) < 0.001);
});

test('collectCrossSessionInsights produces rich dsh-context dashboard payload with distributions, timing, and range filtering', () => {
  clearInsightsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-ins-'));
  try {
    const appData = path.join(root, 'antigravity');
    const c1 = '11111111-1111-1111-1111-111111111111';
    const c2 = '22222222-2222-2222-2222-222222222222';
    const d1 = path.join(appData, 'brain', c1, '.system_generated', 'logs');
    const d2 = path.join(appData, 'brain', c2, '.system_generated', 'logs');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });

    fs.writeFileSync(
      path.join(d1, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nRefactor auth\n</USER_REQUEST>', created_at: '2026-12-28T10:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 500,
          thinking: 'Analyzing code',
          tool_calls: [
            { name: 'read_file', args: { Path: '"C:\\Users\\Jay\\.gemini\\config\\skills\\my-skill\\SKILL.md"' } },
            { name: 'run_command', args: { CommandLine: '"node --test && pwsh -v"' } },
            { name: 'edit_file', args: { Path: '"C:\\Users\\Jay\\.gemini\\antigravity\\scratch\\cool-app\\index.js"' } },
          ],
          created_at: '2026-12-28T10:00:05Z',
        }),
        JSON.stringify({
          type: 'GENERIC',
          content: 'Created At: 2026-12-28T18:00:05+08:00\nCompleted At: 2026-12-28T18:00:08+08:00\nok',
          created_at: '2026-12-28T10:00:05Z',
        }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(d2, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Fix css', created_at: '2026-12-29T05:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-hydrogen-high',
          input_tokens: 4000,
          cache_read_tokens: 0,
          output_tokens: 200,
          created_at: '2026-12-29T05:00:03Z',
        }),
      ].join('\n') + '\n'
    );

    const res = collectCrossSessionInsights({
      explicitAppData: appData,
      force: true,
      range: '30d',
      nowMs: Date.parse('2026-12-29T08:00:00Z'),
    });

    assert.equal(res.scannedSessions, 2);
    assert.equal(res.heatmap.days.length, 364);
    assert.equal(res.rangeUsage.days.length, 30);
    assert.equal(res.summary.totalTokens, 14700);
    assert.equal(res.summary.totalToolCalls, 3);
    assert.equal(res.summary.toolExecMs, 3000);
    assert.ok(res.summary.estimatedCostUsd > 0);
    // Weighted cache: 9000 / (1000 + 9000 + 4000) = 64.29%
    assert.equal(res.summary.avgCacheHitRatio, 64.29);

    // Token breakdown reconciles to total
    const catSum = Object.values(res.tokenBreakdown.categories).reduce((a, b) => a + b, 0);
    assert.equal(catSum, res.summary.totalTokens);

    // Distributions extracted accurately
    assert.equal(res.distributions.projects[0].name, 'cool-app');
    assert.deepEqual(res.distributions.skills, [{ name: 'my-skill', count: 1 }]);
    assert.equal(res.distributions.uniqueTools, 3);
    assert.ok(res.distributions.commands.some((c) => c.name === 'node'));
    assert.ok(res.distributions.commands.some((c) => c.name === 'pwsh'));

    // Single-day filter works
    const dayOnly = collectCrossSessionInsights({
      explicitAppData: appData,
      force: true,
      date: '2026-12-29',
      nowMs: Date.parse('2026-12-29T08:00:00Z'),
    });
    assert.equal(dayOnly.scannedSessions, 1);
    assert.equal(dayOnly.summary.totalTokens, 4200);

    // Custom from..to date range works (and auto-orders reversed inputs)
    const customSpan = collectCrossSessionInsights({
      explicitAppData: appData,
      force: true,
      from: '2026-12-28',
      to: '2026-12-28',
      nowMs: Date.parse('2026-12-29T08:00:00Z'),
    });
    assert.equal(customSpan.range.key, 'day');
    assert.equal(customSpan.range.from, '2026-12-28');
    assert.equal(customSpan.scannedSessions, 1);
    assert.equal(customSpan.summary.totalTokens, 10500);

    // Long custom range (> 62 days) buckets cleanly to cover the full requested span
    const longRange = collectCrossSessionInsights({
      explicitAppData: appData,
      force: true,
      from: '2026-09-01',
      to: '2026-12-29',
      nowMs: Date.parse('2026-12-29T08:00:00Z'),
    });
    assert.equal(longRange.range.key, 'custom');
    assert.equal(longRange.range.from, '2026-09-01');
    assert.equal(longRange.range.to, '2026-12-29');
    assert.ok(longRange.range.bucketDays > 1);
    assert.equal(longRange.rangeUsage.days[0].date, '2026-09-01');
    assert.equal(longRange.rangeUsage.days[longRange.rangeUsage.days.length - 1].endDate, '2026-12-29');
    assert.equal(longRange.summary.totalTokens, 14700);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('collectCrossSessionInsights slices multi-day session KPIs to selected day range', () => {
  clearInsightsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-ins-multi-'));
  try {
    const appData = path.join(root, 'antigravity');
    const c1 = '33333333-3333-3333-3333-333333333333';
    const d1 = path.join(appData, 'brain', c1, '.system_generated', 'logs');
    fs.mkdirSync(d1, { recursive: true });

    fs.writeFileSync(
      path.join(d1, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Day 1 work', created_at: '2026-12-20T06:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 2000,
          cache_read_tokens: 8000,
          output_tokens: 1000,
          created_at: '2026-12-20T06:00:05Z',
        }),
        JSON.stringify({ type: 'USER_INPUT', content: 'Day 2 work', created_at: '2026-12-29T06:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 500,
          cache_read_tokens: 2500,
          output_tokens: 200,
          created_at: '2026-12-29T06:00:05Z',
        }),
      ].join('\n') + '\n'
    );

    const day2 = collectCrossSessionInsights({
      explicitAppData: appData,
      force: true,
      from: '2026-12-29',
      to: '2026-12-29',
      nowMs: Date.parse('2026-12-29T08:00:00Z'),
    });
    assert.equal(day2.scannedSessions, 1);
    assert.equal(day2.summary.totalTokens, 3200);
    assert.equal(day2.summary.totalTurns, 1);
    const catSum = Object.values(day2.tokenBreakdown.categories).reduce((a, b) => a + b, 0);
    assert.equal(catSum, 3200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
