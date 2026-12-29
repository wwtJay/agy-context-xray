#!/usr/bin/env node
/**
 * Context X-Ray native composer-bar bridge CLI.
 *
 *   node composer-bridge-cli.mjs attach   start detached bridge (idempotent)
 *   node composer-bridge-cli.mjs detach   remove bars + stop helper
 *   node composer-bridge-cli.mjs status   bridge status + live DOM probe
 *   node composer-bridge-cli.mjs run      foreground bridge (used by attach)
 */

import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_VERSION,
  bridgePaths,
  clearBridgeDisabledFlag,
  probeComposerBars,
  readBridgeStatus,
  removeInjectedBars,
  resolveAntigravityAppDataDir,
  resolveStateDir,
  startComposerBridge,
  writeBridgeDisabledFlag,
} from './lib/host-bridge.mjs';

const SELF = fileURLToPath(import.meta.url);
const HERE = dirname(SELF);
const argv = process.argv.slice(2);
const command = argv[0] || 'status';

function argValue(name, fallback = '') {
  const idx = argv.indexOf(name);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
}

const stateDir = resolveStateDir(argValue('--state-dir', process.env.XRAY_BRIDGE_STATE_DIR || ''));
const appDataDir = resolveAntigravityAppDataDir(argValue('--appdata', ''));
const paths = bridgePaths(stateDir);

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function removeFile(file) {
  try { rmSync(file, { force: true }); } catch {}
}

async function waitForPidExit(pid, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(80);
  }
  return !pidAlive(pid);
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function briefStatus() {
  const snapshot = readBridgeStatus({ stateDir });
  return {
    ok: snapshot.ok,
    running: snapshot.running,
    disabled: snapshot.disabled,
    version: BRIDGE_VERSION,
    lock: snapshot.lock,
    status: snapshot.status,
  };
}

async function commandRun() {
  const explicitlyEnabled = argv.includes('--force-enable');
  if (explicitlyEnabled) clearBridgeDisabledFlag({ stateDir });
  const kind = argValue('--kind', 'daemon');
  const hostConversationId = argValue('--conversation', process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  const pollMs = Number(argValue('--poll-ms', '650')) || 650;
  const hostGoneMs = kind === 'daemon'
    ? Math.max(5000, Number(argValue('--host-gone-ms', '120000')) || 120000)
    : 0;
  const controller = startComposerBridge({
    kind,
    stateDir,
    appDataDir,
    hostConversationId,
    pollMs,
    hostGoneMs,
    log: process.env.XRAY_BRIDGE_DEBUG === '1' ? (msg) => console.error(`[composer-bridge] ${msg}`) : null,
  });
  if (!controller.active) {
    output({
      ok: true,
      active: false,
      reason: controller.reason || 'inactive',
      owner: controller.owner || null,
      version: BRIDGE_VERSION,
    });
    return;
  }
  await controller.ready;
  if (process.env.XRAY_BRIDGE_DEBUG === '1') {
    console.error(`[composer-bridge] ready pid=${process.pid} phase=${controller.phase}`);
  }
  await new Promise((resolveSignal) => {
    const onSignal = (signal) => resolveSignal(signal);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }).then(async (signal) => {
    await controller.stop(`signal:${signal}`);
    process.exit(0);
  });
}

async function commandAttach() {
  clearBridgeDisabledFlag({ stateDir });
  const existing = readBridgeStatus({ stateDir });
  if (existing.running && existing.lock && pidAlive(existing.lock.pid)) {
    output({ ok: true, active: true, alreadyRunning: true, ...briefStatus() });
    return;
  }
  if (existing.lock && !pidAlive(existing.lock.pid)) {
    removeFile(paths.lock);
    removeFile(paths.status);
  }
  const child = spawn(process.execPath, [SELF, 'run', '--kind', 'daemon', '--state-dir', stateDir, '--appdata', appDataDir], {
    cwd: HERE,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const snapshot = readBridgeStatus({ stateDir });
    if (
      snapshot.running
      && snapshot.lock
      && Number(snapshot.lock.pid) === Number(child.pid)
      && snapshot.status
      && Number(snapshot.status.pid) === Number(child.pid)
      && (snapshot.status.phase === 'injected' || snapshot.status.phase === 'waiting-host')
    ) {
      output({
        ok: snapshot.status.phase === 'injected',
        active: true,
        alreadyRunning: false,
        ...briefStatus(),
      });
      return;
    }
    await sleep(120);
  }
  const timedOut = briefStatus();
  output({ ok: false, active: false, error: 'bridge did not become ready in time', ...timedOut });
  process.exitCode = 1;
}

async function commandDetach() {
  const snapshot = readBridgeStatus({ stateDir });
  writeBridgeDisabledFlag({ stateDir });
  let killed = false;
  let killedPid = null;
  const lock = snapshot.lock;
  if (lock && lock.kind === 'daemon' && Number(lock.pid) !== process.pid && pidAlive(lock.pid)) {
    killedPid = Number(lock.pid);
    try {
      process.kill(killedPid, 'SIGTERM');
      killed = true;
    } catch {}
    if (killed) {
      const exited = await waitForPidExit(killedPid, 2500);
      if (!exited) {
        try { process.kill(killedPid, 'SIGKILL'); } catch {}
        await waitForPidExit(killedPid, 500);
      }
    }
  }
  const removed = await removeInjectedBars({ appDataDir, stateDir });
  if (!lock || lock.kind !== 'sidecar' || !pidAlive(lock.pid)) {
    removeFile(paths.lock);
    removeFile(paths.status);
  }
  output({
    ok: true,
    detached: true,
    killedDaemon: killed,
    killedPid,
    removed,
    disabledFlag: paths.disabled,
    note: lock && lock.kind === 'sidecar' && pidAlive(lock.pid)
      ? 'The sidecar-owned bridge will stop on its next tick because the disabled flag is set.'
      : undefined,
  });
}

async function commandStatus() {
  const base = readBridgeStatus({ stateDir });
  let probe = null;
  try {
    probe = await probeComposerBars({ appDataDir });
  } catch (err) {
    probe = { ok: false, error: err?.message || String(err), targets: [] };
  }
  output({
    ...base,
    paths: { stateDir, appDataDir },
    probe,
  });
}

async function main() {
  if (command === 'run') return await commandRun();
  if (command === 'attach') return await commandAttach();
  if (command === 'detach') return await commandDetach();
  if (command === 'status' || command === 'probe') return await commandStatus();
  process.stderr.write(`Unknown command: ${command}\nUsage: composer-bridge-cli.mjs <attach|detach|status|run>\n`);
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exitCode = 1;
});
