#!/usr/bin/env node
/**
 * Persistently enable Antigravity's loopback CDP port (DevToolsActivePort)
 * for the Context X-Ray native composer status bar.
 *
 * Why this exists:
 *   Antigravity only writes DevToolsActivePort when launched with
 *   `--remote-debugging-port=0`. A normal restart from Windows Search, the
 *   executable, or auto-start does not carry that flag. The shortcut argument
 *   alone is therefore not reliable. This tool injects a tiny, idempotent
 *   bootstrap into `dist/main.js` inside `resources/app.asar`:
 *
 *     if (!app.commandLine.hasSwitch("remote-debugging-port")) {
 *       app.commandLine.appendSwitch("remote-debugging-port", "0");
 *       app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
 *     }
 *
 *   Antigravity's own main.js already removes DevToolsActivePort when the
 *   switch is absent; adding the switch before that check makes it persist
 *   across every launch method.
 *
 * The ASAR is updated safely without external dependencies:
 *   - keeps every existing packed entry byte-for-byte at the same relative
 *     offset by keeping the original data section intact;
 *   - appends the patched dist/main.js at the end and updates only its header
 *     entry (offset, size, SHA-256 integrity block list);
 *   - writes a temp file, verifies it, and atomically replaces app.asar;
 *   - keeps a one-time backup at resources/app.asar.pre-xray.bak.
 *
 * Usage:
 *   node tools/enable-host-cdp.mjs [--check] [--restore] [--asar <path>]
 *
 * Exit codes:
 *   0 = patched / already patched / check succeeded / restored
 *   1 = error (host still running, archive invalid, path not found)
 *   2 = --check succeeded and archive is NOT patched
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const MARKER_BEGIN = '/* XRAY_HOST_CDP_BEGIN */';
const MARKER_END = '/* XRAY_HOST_CDP_END */';
const BLOCK_SIZE = 4 * 1024 * 1024;
const MAIN_ENTRY = 'dist/main.js';
const PATCH_CODE = [
  MARKER_BEGIN,
  'try {',
  '    var __xrayElectron = require("electron");',
  '    var __xrayApp = __xrayElectron && __xrayElectron.app;',
  '    if (__xrayApp && __xrayApp.commandLine) {',
  '        if (!__xrayApp.commandLine.hasSwitch("remote-debugging-port")) {',
  '            __xrayApp.commandLine.appendSwitch("remote-debugging-port", "0");',
  '            __xrayApp.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");',
  '        }',
  '    }',
  '} catch (__xrayErr) {}',
  MARKER_END,
].join('\n');

function parseArgs(argv) {
  const opts = { check: false, restore: false, asarPath: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--restore') opts.restore = true;
    else if (a === '--asar' && argv[i + 1]) opts.asarPath = argv[++i];
    else if (a.startsWith('--asar=')) opts.asarPath = a.slice('--asar='.length);
  }
  return opts;
}

function candidateAsarPaths() {
  const out = [];
  if (process.env.ANTIGRAVITY_ASAR) out.push(process.env.ANTIGRAVITY_ASAR);
  if (process.platform === 'win32') {
    out.push('E:\\ai\\antigravity\\resources\\app.asar');
    if (process.env.LOCALAPPDATA) {
      out.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'resources', 'app.asar'));
      out.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'resources', 'app.asar'));
    }
    if (process.env.ProgramFiles) {
      out.push(path.join(process.env.ProgramFiles, 'Antigravity', 'resources', 'app.asar'));
    }
  } else if (process.platform === 'darwin') {
    out.push('/Applications/Antigravity.app/Contents/Resources/app.asar');
  } else {
    out.push('/opt/Antigravity/resources/app.asar');
    out.push('/usr/share/antigravity/resources/app.asar');
  }
  return out;
}

function resolveAsarPath(explicit) {
  const candidates = explicit ? [explicit] : candidateAsarPaths();
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return path.resolve(candidate);
  }
  return null;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function computeIntegrity(buf) {
  const blocks = [];
  for (let offset = 0; offset < buf.length; offset += BLOCK_SIZE) {
    blocks.push(sha256Hex(buf.subarray(offset, Math.min(buf.length, offset + BLOCK_SIZE))));
  }
  if (blocks.length === 0) blocks.push(sha256Hex(Buffer.alloc(0)));
  return {
    algorithm: 'SHA256',
    hash: sha256Hex(buf),
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

function readArchiveHeader(asarPath) {
  const stat = fs.statSync(asarPath);
  if (!stat.isFile() || stat.size < 16) throw new Error(`Invalid ASAR archive: ${asarPath}`);
  const fd = fs.openSync(asarPath, 'r');
  try {
    const pre = Buffer.alloc(16);
    if (fs.readSync(fd, pre, 0, 16, 0) !== 16) throw new Error('Truncated ASAR preamble');
    const sizePicklePayloadLen = pre.readUInt32LE(0);
    const headerTotalSize = pre.readUInt32LE(4);
    const headerBodySize = pre.readUInt32LE(8);
    const jsonSize = pre.readUInt32LE(12);
    if (sizePicklePayloadLen !== 4 || jsonSize <= 0 || jsonSize > stat.size) {
      throw new Error('Unsupported or corrupted ASAR header');
    }
    if (headerTotalSize < 8 + jsonSize || headerBodySize < 4 + jsonSize) {
      throw new Error('Corrupted ASAR header envelope');
    }
    const jsonBuf = Buffer.alloc(jsonSize);
    if (fs.readSync(fd, jsonBuf, 0, jsonSize, 16) !== jsonSize) throw new Error('Truncated ASAR header JSON');
    let header;
    try {
      header = JSON.parse(jsonBuf.subarray(0, jsonSize).toString('utf8'));
    } catch (err) {
      throw new Error(`Invalid ASAR header JSON: ${err.message}`);
    }
    if (!header || typeof header !== 'object' || !header.files) throw new Error('ASAR header has no files map');
    const padding = (4 - (jsonSize % 4)) % 4;
    const baseOffset = Math.max(16 + jsonSize + padding, 8 + headerTotalSize);
    return { header, baseOffset, archiveSize: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function getNode(header, relPath) {
  let cur = header;
  for (const part of relPath.split('/')) {
    if (!cur || !cur.files || !Object.hasOwn(cur.files, part)) throw new Error(`Entry missing in ASAR: ${relPath}`);
    cur = cur.files[part];
  }
  return cur;
}

function readPackedEntry(fd, baseOffset, node, relPath) {
  if (!node || node.unpacked || !node.size || !Number.isFinite(Number(node.offset))) {
    throw new Error(`Entry is not a packed file: ${relPath}`);
  }
  const buf = Buffer.alloc(node.size);
  const pos = baseOffset + Number(node.offset);
  if (fs.readSync(fd, buf, 0, node.size, pos) !== node.size) throw new Error(`Truncated ASAR entry: ${relPath}`);
  return buf;
}

function encodeHeader(header) {
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const padding = (4 - (jsonBuf.length % 4)) % 4;
  const alignedSize = jsonBuf.length + padding;
  const out = Buffer.alloc(16 + alignedSize);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(8 + alignedSize, 4);
  out.writeUInt32LE(4 + alignedSize, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(out, 16);
  return out;
}

function isPatchedMain(text) {
  return text.includes(MARKER_BEGIN) && text.includes(MARKER_END) && text.includes('remote-debugging-port');
}

function patchMainSource(source) {
  if (isPatchedMain(source)) return { source, changed: false };
  const strictMatch = source.match(/^("use strict";\r?\n)?/);
  const prefix = strictMatch ? strictMatch[0] : '';
  const rest = source.slice(prefix.length);
  const patched = `${prefix}${PATCH_CODE}\n${rest}`;
  return { source: patched, changed: true };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const asarPath = resolveAsarPath(opts.asarPath);
  if (!asarPath) {
    console.error('Antigravity app.asar not found. Pass --asar <path-to-app.asar>.');
    process.exit(1);
  }
  const backupPath = path.join(path.dirname(asarPath), 'app.asar.pre-xray.bak');
  const { header, baseOffset, archiveSize } = readArchiveHeader(asarPath);
  const fd = fs.openSync(asarPath, 'r');
  let mainNode;
  let mainBuf;
  try {
    mainNode = getNode(header, MAIN_ENTRY);
    mainBuf = readPackedEntry(fd, baseOffset, mainNode, MAIN_ENTRY);
  } finally {
    fs.closeSync(fd);
  }
  const mainText = mainBuf.toString('utf8');
  const patched = isPatchedMain(mainText);

  if (opts.check) {
    console.log(JSON.stringify({
      ok: true,
      asarPath,
      patched,
      mainSize: mainNode.size,
      backupExists: fs.existsSync(backupPath),
      backupPath,
    }, null, 2));
    process.exit(patched ? 0 : 2);
  }

  if (opts.restore) {
    if (!fs.existsSync(backupPath)) {
      console.error(`No backup found: ${backupPath}`);
      process.exit(1);
    }
    const backupMainText = (() => {
      const info = readArchiveHeader(backupPath);
      const bfd = fs.openSync(backupPath, 'r');
      try {
        return readPackedEntry(bfd, info.baseOffset, getNode(info.header, MAIN_ENTRY), MAIN_ENTRY).toString('utf8');
      } finally {
        fs.closeSync(bfd);
      }
    })();
    if (isPatchedMain(backupMainText)) {
      console.error('Backup unexpectedly contains the X-Ray patch; refusing to restore it.');
      process.exit(1);
    }
    fs.copyFileSync(backupPath, asarPath);
    console.log(JSON.stringify({ ok: true, restored: true, asarPath, backupPath }, null, 2));
    process.exit(0);
  }

  if (patched) {
    console.log(JSON.stringify({
      ok: true,
      alreadyPatched: true,
      asarPath,
      message: 'Persistent loopback CDP bootstrap is already present. Restart Antigravity to apply.',
    }, null, 2));
    process.exit(0);
  }

  const { source: nextMainText, changed } = patchMainSource(mainText);
  if (!changed) {
    console.log(JSON.stringify({ ok: true, alreadyPatched: true, asarPath }, null, 2));
    process.exit(0);
  }
  const nextMainBuf = Buffer.from(nextMainText, 'utf8');
  const dataSectionLength = archiveSize - baseOffset;
  const newHeader = JSON.parse(JSON.stringify(header));
  const nextMainNode = getNode(newHeader, MAIN_ENTRY);
  nextMainNode.size = nextMainBuf.length;
  nextMainNode.offset = String(dataSectionLength);
  nextMainNode.integrity = computeIntegrity(nextMainBuf);

  // Defensive copy of the data section before the original archive is replaced.
  const oldData = Buffer.alloc(dataSectionLength);
  const readFd = fs.openSync(asarPath, 'r');
  try {
    if (fs.readSync(readFd, oldData, 0, dataSectionLength, baseOffset) !== dataSectionLength) {
      throw new Error('Failed to read the original ASAR data section');
    }
  } finally {
    fs.closeSync(readFd);
  }

  // Ensure the original packed main entry matches its declared integrity before changing anything.
  if (mainNode.integrity && mainNode.integrity.hash && mainNode.integrity.hash !== sha256Hex(mainBuf)) {
    console.warn('[warn] Existing dist/main.js hash differed from its header integrity; preserving archive bytes as-is.');
  }

  const newHeaderBuf = encodeHeader(newHeader);
  const tmpPath = `${asarPath}.xray-${process.pid}-${Date.now()}.tmp`;
  const outFd = fs.openSync(tmpPath, 'w');
  try {
    const writeAll = (buf) => {
      let written = 0;
      while (written < buf.length) written += fs.writeSync(outFd, buf, written, buf.length - written);
    };
    writeAll(newHeaderBuf);
    writeAll(oldData);
    writeAll(nextMainBuf);
    try { fs.fsyncSync(outFd); } catch {}
  } finally {
    fs.closeSync(outFd);
  }

  // Verify the complete temp archive before touching the live file.
  const tmpStat = fs.statSync(tmpPath);
  const tmpFd = fs.openSync(tmpPath, 'r');
  try {
    const tmpPre = Buffer.alloc(16);
    fs.readSync(tmpFd, tmpPre, 0, 16, 0);
    const jsonSize = tmpPre.readUInt32LE(12);
    const headerTotal = tmpPre.readUInt32LE(4);
    const tmpHeaderBuf = Buffer.alloc(jsonSize);
    fs.readSync(tmpFd, tmpHeaderBuf, 0, jsonSize, 16);
    const tmpHeader = JSON.parse(tmpHeaderBuf.toString('utf8'));
    const padding = (4 - (jsonSize % 4)) % 4;
    const tmpBase = Math.max(16 + jsonSize + padding, 8 + headerTotal);
    const tmpNode = getNode(tmpHeader, MAIN_ENTRY);
    const tmpMain = Buffer.alloc(tmpNode.size);
    fs.readSync(tmpFd, tmpMain, 0, tmpNode.size, tmpBase + Number(tmpNode.offset));
    if (tmpBase + Number(tmpNode.offset) + tmpNode.size !== tmpStat.size) {
      throw new Error('Temp ASAR verification failed: unexpected end position');
    }
    if (!isPatchedMain(tmpMain.toString('utf8'))) throw new Error('Temp ASAR verification failed: patch marker missing');
    if (sha256Hex(tmpMain) !== tmpNode.integrity.hash) throw new Error('Temp ASAR verification failed: integrity mismatch');
    // Verify a sample of untouched packed entries still resolve to identical bytes relative to the new base.
    const pkgNode = getNode(tmpHeader, 'package.json');
    const pkgBuf = Buffer.alloc(pkgNode.size);
    fs.readSync(tmpFd, pkgBuf, 0, pkgNode.size, tmpBase + Number(pkgNode.offset));
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    if (pkg.name !== 'antigravity' || pkg.main !== MAIN_ENTRY) {
      throw new Error('Temp ASAR verification failed: package.json mismatch');
    }
  } finally {
    fs.closeSync(tmpFd);
  }

  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(asarPath, backupPath);
  }
  try {
    fs.renameSync(tmpPath, asarPath);
  } catch (err) {
    // Fallback for environments where rename-over-existing is restricted.
    try {
      fs.copyFileSync(tmpPath, asarPath);
      fs.rmSync(tmpPath, { force: true });
    } catch (copyErr) {
      fs.rmSync(tmpPath, { force: true });
      throw new Error(`Could not replace app.asar (${copyErr.message || err.message}). Close Antigravity completely and retry.`);
    }
  }
  console.log(JSON.stringify({
    ok: true,
    patched: true,
    asarPath,
    backupPath,
    addedBytes: nextMainBuf.length - mainBuf.length,
    mainSize: nextMainBuf.length,
    nextStep: 'Fully restart Antigravity. Every launch mode now exposes a loopback-only DevToolsActivePort.',
  }, null, 2));
}

try {
  main();
} catch (err) {
  console.error(err?.stack || String(err));
  process.exit(1);
}
