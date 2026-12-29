#!/usr/bin/env node
/**
 * Zero-quota, strictly read-only telemetry bridge for the Windows Composer HUD.
 *
 * Modes:
 *   --once                    Emit a single JSON snapshot and exit 0
 *   --watch [--interval 1200] Continuously watch active Antigravity session and emit
 *                             newline-delimited JSON whenever telemetry changes
 *   --appdata <dir>           Optional explicit Antigravity appData path (for testing)
 *   --conversation <uuid>     Optional pinned conversation ID
 *   --include-subagents       Include subagent sessions when auto-detecting active session
 */

import { collectLiveHudTelemetry } from '../sidecars/xray/lib/telemetry.mjs';

function parseArgs(argv) {
  const opts = {
    once: false,
    watch: false,
    interval: 1200,
    appdata: '',
    conversation: '',
    includeSubagents: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') opts.once = true;
    else if (a === '--watch') opts.watch = true;
    else if (a === '--include-subagents') opts.includeSubagents = true;
    else if (a === '--interval' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) opts.interval = Math.max(500, Math.min(10000, Math.round(n)));
    } else if (a === '--appdata' && argv[i + 1]) {
      opts.appdata = argv[++i];
    } else if (a === '--conversation' && argv[i + 1]) {
      opts.conversation = argv[++i];
    }
  }
  if (!opts.once && !opts.watch) opts.once = true;
  return opts;
}

function safeWriteLine(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

function signatureOf(snap) {
  if (!snap || !snap.found) return 'NOT_FOUND';
  return [
    snap.conversationId,
    snap.activity,
    snap.latestTokPerSec,
    snap.avgTokPerSec,
    snap.ttftSec,
    snap.lastCacheHitRatio,
    snap.sessionCacheHitRatio,
    snap.contextPercent,
    snap.usedTokens,
    snap.plannerTurns,
    snap.stepCount,
    snap.updatedAt,
  ].join('|');
}

const opts = parseArgs(process.argv.slice(2));

process.stdout.on('error', () => {
  process.exit(0);
});

const readNow = () =>
  collectLiveHudTelemetry({
    explicitAppData: opts.appdata,
    conversationId: opts.conversation,
    includeSubagents: opts.includeSubagents,
  });

if (opts.once) {
  safeWriteLine(readNow());
  process.exit(0);
}

let lastSig = '';
let ticksSinceEmit = 0;

function tick() {
  try {
    const snap = readNow();
    const sig = signatureOf(snap);
    ticksSinceEmit += 1;
    if (sig !== lastSig || ticksSinceEmit >= 12) {
      lastSig = sig;
      ticksSinceEmit = 0;
      if (!safeWriteLine(snap)) process.exit(0);
    }
  } catch (err) {
    safeWriteLine({ found: false, error: err?.message || 'telemetry_error' });
  }
}

tick();
const timer = setInterval(tick, opts.interval);

function shutdown() {
  clearInterval(timer);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
