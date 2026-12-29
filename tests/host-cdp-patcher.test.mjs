import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '..', 'tools', 'enable-host-cdp.mjs');
const BLOCK_SIZE = 4 * 1024 * 1024;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function integrity(buf) {
  const blocks = [];
  for (let i = 0; i < buf.length; i += BLOCK_SIZE) blocks.push(sha256(buf.subarray(i, i + BLOCK_SIZE)));
  if (!blocks.length) blocks.push(sha256(Buffer.alloc(0)));
  return { algorithm: 'SHA256', hash: sha256(buf), blockSize: BLOCK_SIZE, blocks };
}

function buildAsar(files) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content);
    const parts = rel.split('/');
    let dir = header;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!dir.files[parts[i]]) dir.files[parts[i]] = { files: {} };
      dir = dir.files[parts[i]];
    }
    dir.files[parts.at(-1)] = { size: buf.length, offset: String(offset), integrity: integrity(buf) };
    chunks.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const padding = (4 - (json.length % 4)) % 4;
  const aligned = json.length + padding;
  const pre = Buffer.alloc(16);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(8 + aligned, 4);
  pre.writeUInt32LE(4 + aligned, 8);
  pre.writeUInt32LE(json.length, 12);
  return Buffer.concat([pre, json, Buffer.alloc(padding), ...chunks]);
}

function readAsarFile(buf, rel) {
  const jsonSize = buf.readUInt32LE(12);
  const headerTotal = buf.readUInt32LE(4);
  const header = JSON.parse(buf.subarray(16, 16 + jsonSize).toString('utf8'));
  const padding = (4 - (jsonSize % 4)) % 4;
  const base = Math.max(16 + jsonSize + padding, 8 + headerTotal);
  let node = header;
  for (const part of rel.split('/')) node = node.files[part];
  return {
    node,
    data: buf.subarray(base + Number(node.offset), base + Number(node.offset) + node.size),
    base,
  };
}

test('enable-host-cdp patches app.asar idempotently, preserves other entries and restores from backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-asar-tool-'));
  try {
    const asar = path.join(dir, 'app.asar');
    const originalMain = '"use strict";\nconst electron = require("electron");\nmodule.exports = { ok: true };\n';
    const other = 'module.exports = "untouched";\n';
    fs.writeFileSync(asar, buildAsar({
      'package.json': JSON.stringify({ name: 'antigravity', main: 'dist/main.js' }),
      'dist/main.js': originalMain,
      'dist/other.js': other,
    }));

    const before = readAsarFile(fs.readFileSync(asar), 'dist/other.js');
    let run = spawnSync(process.execPath, [TOOL, '--asar', asar], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const patchResult = JSON.parse(run.stdout);
    assert.equal(patchResult.patched, true);
    assert.ok(patchResult.addedBytes > 100);

    const patched = fs.readFileSync(asar);
    const main = readAsarFile(patched, 'dist/main.js');
    const mainText = main.data.toString('utf8');
    assert.match(mainText, /^"use strict";\n\/\* XRAY_HOST_CDP_BEGIN \*\//);
    assert.match(mainText, /appendSwitch\("remote-debugging-port", "0"\)/);
    assert.match(mainText, /appendSwitch\("remote-debugging-address", "127\.0\.0\.1"\)/);
    assert.match(mainText, /const electron = require\("electron"\);/);
    assert.equal(main.node.integrity.hash, sha256(main.data), 'patched header integrity must match new main.js');
    const otherAfter = readAsarFile(patched, 'dist/other.js');
    assert.deepEqual(otherAfter.data, before.data, 'other packed entries must stay byte-identical');
    assert.equal(otherAfter.node.offset, before.node.offset, 'untouched entry offsets must remain relative to data section');
    assert.equal(fs.readFileSync(path.join(dir, 'app.asar.pre-xray.bak')).length > 0, true);

    // Idempotence: second run reports alreadyPatched and does not grow the archive.
    const sizeAfterFirst = patched.length;
    run = spawnSync(process.execPath, [TOOL, '--asar', asar], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).alreadyPatched, true);
    assert.equal(fs.readFileSync(asar).length, sizeAfterFirst);

    // --check exits 0 when patched.
    run = spawnSync(process.execPath, [TOOL, '--check', '--asar', asar], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).patched, true);

    // Restore + --check returns to the original main.js and exits 2 (not patched).
    run = spawnSync(process.execPath, [TOOL, '--restore', '--asar', asar], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readAsarFile(fs.readFileSync(asar), 'dist/main.js').data.toString('utf8'), originalMain);
    run = spawnSync(process.execPath, [TOOL, '--check', '--asar', asar], { encoding: 'utf8' });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(JSON.parse(run.stdout).patched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('enable-host-cdp reports a clear error when app.asar is missing', () => {
  const missing = path.join(os.tmpdir(), `xray-missing-${process.pid}-${Date.now()}`, 'app.asar');
  const run = spawnSync(process.execPath, [TOOL, '--asar', missing], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /not found/i);
});
