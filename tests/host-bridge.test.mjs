import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_VERSION,
  __bridgeTestables,
  bridgePaths,
  buildUpdateExpression,
  clearBridgeDisabledFlag,
  extractConversationIdFromUrl,
  pickMainPageTargets,
  readDevToolsActivePort,
  readBridgeStatus,
} from '../sidecars/xray/lib/host-bridge.mjs';

const CID = 'dc866b09-d352-44a6-8747-e8755f683cb2';

test('extractConversationIdFromUrl recognizes only loopback conversation routes', () => {
  assert.equal(extractConversationIdFromUrl(`http://127.0.0.1:63897/c/${CID}?project=outside-of-project`), CID);
  assert.equal(extractConversationIdFromUrl(`http://localhost:1234/c/${CID}/`), CID);
  assert.equal(extractConversationIdFromUrl('http://127.0.0.1:63897/'), null);
  assert.equal(extractConversationIdFromUrl('http://127.0.0.1:63897/c/not-a-uuid'), null);
  assert.equal(extractConversationIdFromUrl('not a url'), null);
  assert.equal(extractConversationIdFromUrl(''), null);
});

test('pickMainPageTargets selects Antigravity loopback pages and rejects iframes, data URLs and remote pages', () => {
  const targets = [
    { id: 'main', type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:63897/', webSocketDebuggerUrl: 'ws://127.0.0.1:63895/devtools/page/main' },
    { id: 'conv', type: 'page', title: 'Some title', url: `http://127.0.0.1:63897/c/${CID}?project=x`, webSocketDebuggerUrl: 'ws://127.0.0.1:63895/devtools/page/conv' },
    { id: 'sidecar', type: 'iframe', title: 'plugin://agy-context-xray', url: `plugin://agy-context-xray--xray-1/full?token=x`, webSocketDebuggerUrl: 'ws://127.0.0.1:63895/devtools/page/frame' },
    { id: 'loading', type: 'page', title: 'Antigravity', url: 'data:text/html,<html></html>', webSocketDebuggerUrl: 'ws://127.0.0.1:63895/devtools/page/data' },
    { id: 'remote', type: 'page', title: 'Antigravity docs', url: 'https://example.com/', webSocketDebuggerUrl: 'wss://example.com/devtools/page/x' },
    { id: 'other', type: 'page', title: 'Some local web app', url: 'http://127.0.0.1:3000/', webSocketDebuggerUrl: 'ws://127.0.0.1:63895/devtools/page/other' },
    { id: 'nosocket', type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:63897/' },
  ];
  assert.deepEqual(pickMainPageTargets(targets).map((t) => t.id), ['main', 'conv']);
  assert.deepEqual(pickMainPageTargets(null), []);
  assert.deepEqual(pickMainPageTargets({}), []);
});

test('CDP WebSocket URL validation accepts only the matching loopback debug port', () => {
  const validate = __bridgeTestables.validateCdpWsUrl;
  assert.equal(validate('ws://127.0.0.1:63895/devtools/page/ABC_-123', 63895), 'ws://127.0.0.1:63895/devtools/page/ABC_-123');
  assert.equal(validate('ws://localhost:63895/devtools/page/ABC', 63895), 'ws://localhost:63895/devtools/page/ABC');
  assert.equal(validate('ws://127.0.0.1:63895/devtools/page/ABC', 63896), null, 'wrong port');
  assert.equal(validate('wss://example.com:63895/devtools/page/ABC', 63895), null, 'non-loopback host');
  assert.equal(validate('ws://127.0.0.1:63895/devtools/browser/ABC', 63895), null, 'browser endpoint is not a page target');
  assert.equal(validate('http://127.0.0.1:63895/devtools/page/ABC', 63895), null, 'http is not a websocket URL');
  assert.equal(validate('', 63895), null);
});

test('readDevToolsActivePort parses port line and validates range', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xray-port-'));
  try {
    assert.equal(readDevToolsActivePort(dir), null);
    writeFileSync(join(dir, 'DevToolsActivePort'), '63895\n/devtools/browser/abc\n', 'utf8');
    assert.deepEqual(readDevToolsActivePort(dir), {
      port: 63895,
      browserPath: '/devtools/browser/abc',
      file: join(dir, 'DevToolsActivePort'),
    });
    writeFileSync(join(dir, 'DevToolsActivePort'), 'not-a-port\n', 'utf8');
    assert.equal(readDevToolsActivePort(dir), null);
    writeFileSync(join(dir, 'DevToolsActivePort'), '70000\n', 'utf8');
    assert.equal(readDevToolsActivePort(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildUpdateExpression invokes the injected API with the exact payload and reports runtime errors', () => {
  const seen = [];
  const payload = {
    conversationId: CID,
    speed: { tps: 153.45, outputTokens: 518, streamingSeconds: 3.38, note: 'line\u2028sep' },
    cache: { hitPct: 93.96, totalInputTokens: 37102148 },
  };
  const fakeWindow = {
    __XRAY_COMPOSER_BAR__: {
      version: BRIDGE_VERSION,
      update(p) { seen.push(p); return CID; },
    },
  };
  const result = new Function('window', `return ${buildUpdateExpression(payload)}`)(fakeWindow);
  assert.deepEqual(result, { missing: false, cid: CID });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], payload);
  assert.equal(seen[0].speed.note, 'line\u2028sep');

  const oldApi = { __XRAY_COMPOSER_BAR__: { version: '0.0.1', update() {} } };
  assert.deepEqual(new Function('window', `return ${buildUpdateExpression(payload)}`)(oldApi), { missing: true });

  const throwing = { __XRAY_COMPOSER_BAR__: { version: BRIDGE_VERSION, update() { throw new Error('boom'); } } };
  const failed = new Function('window', `return ${buildUpdateExpression(payload)}`)(throwing);
  assert.equal(failed.missing, false);
  assert.match(failed.error, /boom/);
  assert.equal(new Function('window', `return ${buildUpdateExpression(null)}`)({}) .missing, true);
});

test('bridge lock is exclusive, respects the disabled flag and reports owner status safely', () => {
  const root = mkdtempSync(join(tmpdir(), 'xray-bridge-'));
  try {
    const paths = bridgePaths(root);
    mkdirSync(paths.dir, { recursive: true });
    const acquire = __bridgeTestables.tryAcquireBridgeLock;
    const release = __bridgeTestables.releaseBridgeLock;

    const first = acquire({ kind: 'daemon' }, paths, Date.now());
    assert.equal(first.acquired, true);
    assert.equal(first.lock.pid, process.pid);
    assert.equal(first.lock.kind, 'daemon');

    // Same process may reacquire/overwrite its own lock.
    const own = acquire({ kind: 'sidecar' }, paths, Date.now());
    assert.equal(own.acquired, true);

    // Another live process owns the lock: second bridge must stay inactive.
    writeFileSync(paths.lock, JSON.stringify({ pid: process.ppid, kind: 'daemon', startedAt: new Date().toISOString() }), 'utf8');
    const busy = acquire({ kind: 'sidecar' }, paths, Date.now());
    assert.equal(busy.acquired, false);
    assert.equal(busy.reason, 'already-running');
    assert.equal(busy.owner.pid, process.ppid);

    // Status never leaks tokens and only exposes the matching owner snapshot.
    writeFileSync(paths.status, JSON.stringify({ pid: process.ppid, phase: 'injected', metrics: { cache: { hitPct: 94 } } }), 'utf8');
    let status = readBridgeStatus({ stateDir: root });
    assert.equal(status.running, true);
    assert.equal(status.lock.pid, process.ppid);
    assert.equal(status.status.phase, 'injected');

    // A stale lock is ignored and its status snapshot is not trusted.
    writeFileSync(paths.lock, JSON.stringify({ pid: 99999999, kind: 'daemon' }), 'utf8');
    status = readBridgeStatus({ stateDir: root });
    assert.equal(status.running, false);
    assert.equal(status.status, null);

    // Disabled flag blocks acquisition unless explicitly ignored, and clear removes it.
    writeFileSync(paths.disabled, 'disabled', 'utf8');
    const blocked = acquire({ kind: 'sidecar' }, paths, Date.now());
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.reason, 'disabled');
    const forced = acquire({ kind: 'attach', ignoreDisabled: true }, paths, Date.now());
    assert.equal(forced.acquired, true);
    clearBridgeDisabledFlag({ stateDir: root });
    assert.equal(readBridgeStatus({ stateDir: root }).disabled, false);

    release(paths);
    assert.equal(readBridgeStatus({ stateDir: root }).running, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
