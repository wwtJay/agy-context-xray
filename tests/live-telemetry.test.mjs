import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GeneratorMetadataLedger,
  LiveTelemetryClient,
  buildProviderCandidates,
  isValidConversationId,
  normalizeGeneratorEntry,
  normalizeLoopbackOrigin,
  parseDurationSec,
  sidecarEnvProvider,
  __testables,
} from '../sidecars/xray/lib/live-telemetry.mjs';

function row({
  input = '0',
  cache = '0',
  cacheWrite,
  output = '0',
  ttft,
  stream,
  model = 'Gemini Neon',
  retryInfos,
} = {}) {
  const usage = { inputTokens: input, outputTokens: output, cacheReadTokens: cache };
  if (cacheWrite !== undefined) usage.cacheCreationInputTokens = cacheWrite;
  const chatModel = { model: 'MODEL_PLACEHOLDER_M535', responseModel: model, usage };
  if (ttft !== undefined) chatModel.timeToFirstToken = ttft;
  if (stream !== undefined) chatModel.streamingDuration = stream;
  if (retryInfos) chatModel.retryInfos = retryInfos;
  return { chatModel, executionId: 'exec-1' };
}

test('parseDurationSec understands protobuf JSON durations, plain numbers and invalid values', () => {
  assert.equal(parseDurationSec('2.980313600s'), 2.9803136);
  assert.equal(parseDurationSec('12s'), 12);
  assert.equal(parseDurationSec('150ms'), 0.15);
  assert.equal(parseDurationSec('1m2.5s'), 62.5);
  assert.equal(parseDurationSec(4.25), 4.25);
  assert.equal(parseDurationSec({ seconds: '2', nanos: 500000000 }), 2.5);
  assert.equal(parseDurationSec(''), null);
  assert.equal(parseDurationSec('garbage'), null);
  assert.equal(parseDurationSec(-1), null);
});

test('normalizeGeneratorEntry computes exact streaming speed and cache denominators from string fields', () => {
  const entry = normalizeGeneratorEntry(row({
    input: '62978',
    cache: '18908',
    output: '518',
    ttft: '9.810414800s',
    stream: '3.375695100s',
    model: 'gemini-4-neon',
  }));
  assert.equal(entry.uncachedInput, 62978);
  assert.equal(entry.cacheReadTokens, 18908);
  assert.equal(entry.totalInput, 81886);
  assert.equal(entry.outputTokens, 518);
  assert.equal(entry.ttftSec, 9.8104148);
  assert.equal(entry.streamingSec, 3.3756951);
  assert.equal(Number(entry.tps.toFixed(2)), 153.45);
  assert.equal(entry.speedKind, 'streaming');
  assert.equal(entry.model, 'gemini-4-neon');
});

test('normalizeGeneratorEntry includes cache writes in uncached input and tolerates missing timing', () => {
  const withWrite = normalizeGeneratorEntry(row({
    input: '1000',
    cacheWrite: '3000',
    cache: '6000',
    output: '500',
    ttft: '0.8s',
    stream: '1.2s',
  }));
  assert.equal(withWrite.uncachedInput, 4000);
  assert.equal(withWrite.totalInput, 10000);
  assert.equal(withWrite.cacheReadTokens, 6000);
  assert.equal(Number(withWrite.tps.toFixed(2)), 416.67);

  const active = normalizeGeneratorEntry(row({ input: '500', cache: '1500', output: '20' }));
  assert.equal(active.tps, null);
  assert.equal(active.ttftSec, null);
  assert.equal(active.streamingSec, null);
  assert.equal(active.totalInput, 2000);
});

test('normalizeGeneratorEntry uses the latest retry usage when present', () => {
  const entry = normalizeGeneratorEntry(row({
    input: '1',
    cache: '0',
    output: '1',
    retryInfos: [
      { error: 'temporary' },
      { usage: { inputTokens: '2000', cacheReadTokens: '8000', outputTokens: '400' } },
    ],
    ttft: '1s',
    stream: '2s',
  }));
  assert.equal(entry.totalInput, 10000);
  assert.equal(entry.cacheReadTokens, 8000);
  assert.equal(entry.outputTokens, 400);
  assert.equal(entry.tps, 200);
});

test('GeneratorMetadataLedger aggregates session weighted cache hit rate and latest speed', () => {
  const ledger = new GeneratorMetadataLedger();
  const entries = [
    row({ input: '1000', cacheWrite: '3000', cache: '6000', output: '500', ttft: '0.8s', stream: '1.2s' }),
    row({ input: '2000', cache: '8000', output: '1000', ttft: '1.0s', stream: '2.0s' }),
  ];
  const applied = ledger.applyPage('conv-a', entries, 0, { now: 1000 });
  assert.equal(applied.reset, false);
  assert.equal(applied.count, 2);
  const metrics = ledger.getMetrics('conv-a', { now: 1200 });
  assert.equal(metrics.cache.uncachedInputTokens, 6000);
  assert.equal(metrics.cache.cacheReadTokens, 14000);
  assert.equal(metrics.cache.totalInputTokens, 20000);
  assert.equal(metrics.cache.hitPct, 70);
  assert.equal(metrics.cache.calls, 2);
  assert.equal(metrics.speed.tps, 500);
  assert.equal(metrics.speed.source, 'streaming');
  assert.equal(metrics.speed.outputTokens, 1000);
  assert.deepEqual(metrics.latest, {
    model: 'Gemini Neon',
    outputTokens: 1000,
    ttftSec: 1,
    streamingSec: 2,
  });
});

test('GeneratorMetadataLedger incremental tail handles final updates, active entries and live estimates', () => {
  const ledger = new GeneratorMetadataLedger();
  const cid = 'conv-b';
  ledger.applyPage(cid, [
    row({ input: '100', cache: '900', output: '300', ttft: '0.5s', stream: '1.0s' }),
    row({ input: '50', cache: '950', output: '100', ttft: '0.2s', stream: '1.0s' }),
  ], 0, { now: 1000 });

  let metrics = ledger.getMetrics(cid, { now: 1000 });
  assert.equal(metrics.cache.hitPct, 92.5);
  assert.equal(metrics.cache.calls, 2);
  assert.equal(metrics.speed.tps, 100);

  // The previous last entry is re-read in place while its output is revised.
  const updatedSecond = row({ input: '50', cache: '950', output: '200', ttft: '0.2s', stream: '1.0s' });
  let res = ledger.applyPage(cid, [updatedSecond], 1, { now: 1500 });
  assert.equal(res.reset, false);
  assert.equal(res.count, 2);
  metrics = ledger.getMetrics(cid, { now: 1500 });
  assert.equal(metrics.cache.calls, 2);
  assert.equal(metrics.cache.hitPct, 92.5, 'replacing the last entry must subtract its old contribution');
  assert.equal(metrics.speed.tps, 200);

  // A new generation appears without timing/output increments: last valid speed remains.
  const activeA = row({ input: '10', cache: '0', output: '20' });
  res = ledger.applyPage(cid, [updatedSecond, activeA], 1, { now: 2000 });
  assert.equal(res.reset, false);
  assert.equal(res.count, 3);
  metrics = ledger.getMetrics(cid, { now: 2000 });
  assert.equal(metrics.cache.calls, 3);
  assert.equal(metrics.cache.uncachedInputTokens, 160);
  assert.equal(metrics.cache.cacheReadTokens, 1850);
  assert.equal(metrics.speed.tps, 200);
  assert.equal(metrics.speed.source, 'last');

  // Partial token growth without published timing produces a smoothed live estimate.
  const activeB = row({ input: '10', cache: '0', output: '60' });
  res = ledger.applyPage(cid, [activeB], 2, { now: 2500 });
  assert.equal(res.reset, false);
  metrics = ledger.getMetrics(cid, { now: 2500 });
  assert.equal(metrics.speed.source, 'live');
  assert.equal(metrics.speed.tps, 80);
  assert.equal(metrics.cache.calls, 3);
  assert.equal(metrics.cache.uncachedInputTokens, 160);
  assert.equal(metrics.cache.cacheReadTokens, 1850);

  // Final metadata replaces the estimate with exact outputTokens / streamingDuration.
  const finalA = row({ input: '10', cache: '0', output: '300', ttft: '0.3s', stream: '1.0s' });
  res = ledger.applyPage(cid, [finalA], 2, { now: 3000 });
  assert.equal(res.reset, false);
  metrics = ledger.getMetrics(cid, { now: 3000 });
  assert.equal(metrics.speed.tps, 300);
  assert.equal(metrics.speed.source, 'streaming');
  assert.equal(metrics.cache.calls, 3);
  assert.equal(metrics.cache.uncachedInputTokens, 160);
  assert.equal(metrics.cache.cacheReadTokens, 1850);
});

test('GeneratorMetadataLedger requests a full resync when the tail cannot be reconciled', () => {
  const ledger = new GeneratorMetadataLedger();
  assert.equal(ledger.applyPage('conv-c', [], 4, { now: 1000 }).reset, true);
  ledger.applyPage('conv-c', [row({ input: '10', cache: '0', output: '5' })], 0, { now: 1000 });
  assert.equal(ledger.applyPage('conv-c', [], 1, { now: 1200 }).reset, true);
  assert.equal(ledger.applyPage('conv-c', [row()], 7, { now: 1300 }).reset, true);
});

test('LiveTelemetryClient refreshes incrementally through a mock RPC and resets on empty tail', async () => {
  const calls = [];
  const first = row({ input: '100', cache: '900', output: '100', ttft: '0.1s', stream: '1.0s' });
  const second = row({ input: '20', cache: '980', output: '200', ttft: '0.2s', stream: '1.0s' });
  const third = row({ input: '500', cache: '500', output: '300', ttft: '0.1s', stream: '0.5s' });
  let entries = [first, second];
  const rpc = async (_provider, method, body) => {
    calls.push({ method, body });
    return { generatorMetadata: entries.slice(body.generatorMetadataOffset) };
  };
  const client = new LiveTelemetryClient({
    providerCandidates: [{ origins: ['http://127.0.0.1:9'], token: 'mock', source: 'mock' }],
    rpc,
    now: () => 5000,
    fullResyncMs: 60000,
  });
  const ledgerId = 'c0de0000-0000-4000-8000-00000000000d';
  let metrics = await client.refresh(ledgerId);
  assert.equal(calls.at(-1).method, 'GetCascadeTrajectoryGeneratorMetadata');
  assert.equal(calls.at(-1).body.generatorMetadataOffset, 0);
  assert.equal(calls.at(-1).body.includeMessages, false);
  assert.equal(metrics.cache.hitPct, 94);
  assert.equal(metrics.cache.calls, 2);
  assert.equal(metrics.speed.tps, 200);

  entries = [first, second, third];
  metrics = await client.refresh(ledgerId);
  assert.equal(calls.at(-1).body.generatorMetadataOffset, 1, 'incremental tail starts at the previous last index');
  assert.equal(metrics.cache.calls, 3);
  assert.equal(metrics.cache.uncachedInputTokens, 620);
  assert.equal(metrics.cache.cacheReadTokens, 2380);
  assert.equal(metrics.cache.hitPct, 79.33);
  assert.equal(metrics.speed.tps, 600);

  // Simulate a reset/branch where the previous tail offset no longer exists.
  entries = [first];
  metrics = await client.refresh(ledgerId);
  assert.deepEqual(calls.slice(-2).map((c) => c.body.generatorMetadataOffset), [2, 0]);
  assert.equal(metrics.cache.calls, 1);
  assert.equal(metrics.cache.hitPct, 90);
  assert.equal(metrics.speed.tps, 100);

  assert.equal(await client.refresh('not a conversation id'), null);
});

test('loopback origin validation and provider candidate discovery reject non-local endpoints', () => {
  assert.equal(normalizeLoopbackOrigin('127.0.0.1:63791'), 'http://127.0.0.1:63791');
  assert.equal(normalizeLoopbackOrigin('http://localhost:1234/abc'), 'http://localhost:1234');
  assert.equal(normalizeLoopbackOrigin('https://[::1]:444'), 'https://[::1]:444');
  assert.equal(normalizeLoopbackOrigin('http://127.0.0.1.evil.example:63791'), null);
  assert.equal(normalizeLoopbackOrigin('https://example.com'), null);
  assert.equal(normalizeLoopbackOrigin('file:///etc/passwd'), null);

  const provider = sidecarEnvProvider({
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:63791',
    ANTIGRAVITY_CSRF_TOKEN: 'token-1',
  });
  assert.deepEqual(provider, {
    origins: ['http://127.0.0.1:63791', 'https://127.0.0.1:63791'],
    token: 'token-1',
    source: 'sidecar-env',
  });
  assert.equal(sidecarEnvProvider({ ANTIGRAVITY_LS_ADDRESS: 'https://evil.example', ANTIGRAVITY_CSRF_TOKEN: 'x' }), null);
  assert.equal(sidecarEnvProvider({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' }), null);

  const candidates = buildProviderCandidates({
    env: { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:5555', ANTIGRAVITY_CSRF_TOKEN: 'abc' },
    homeDir: 'Z:\\definitely-missing-home-dir',
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].source, 'sidecar-env');
  assert.equal(candidates[0].token, 'abc');
});

test('conversation id validation matches UUIDs and rejects junk', () => {
  assert.equal(isValidConversationId('675d6439-e032-4845-8e97-a3a9840f08f7'), true);
  assert.equal(isValidConversationId('dc866b09-d352-44a6-8747-e8755f683cb2'), true);
  assert.equal(isValidConversationId('short'), false);
  assert.equal(isValidConversationId('../../etc/passwd'), false);
  assert.equal(isValidConversationId(null), false);
});

test('telemetry internal helpers stay bounded and numeric', () => {
  assert.deepEqual(__testables.emptyTotals(), { uncachedInput: 0, cacheRead: 0, output: 0, calls: 0 });
  const totals = __testables.emptyTotals();
  const e = normalizeGeneratorEntry(row({ input: '10', cache: '30', output: '4', stream: '1s' }));
  __testables.addContribution(totals, e, 1);
  assert.deepEqual(totals, { uncachedInput: 10, cacheRead: 30, output: 4, calls: 1 });
  __testables.addContribution(totals, e, -1);
  assert.deepEqual(totals, { uncachedInput: 0, cacheRead: 0, output: 0, calls: 0 });
});
