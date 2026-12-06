import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyHypiumPublic } from '../scripts/bench/verify-hypium-public.mjs';

test('the MA public verifier uses a fresh consistent Hypium report and rejects exit-zero failures', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-hypium-gate-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const report = path.join(cwd, 'test_result.txt');
  const write = 'require("node:fs").writeFileSync(process.argv[1], process.argv[2]); process.exitCode=Number(process.argv[3]);';
  const verify = (text, exit = 0) => verifyHypiumPublic({ report, cwd, command: process.execPath,
    args: text ? ['-e', write, report, text, String(exit)] : ['-e', ''] });
  for (const [text, expected, code, processExit] of [
    ['Tests run: 8, Failure: 2, Error: 1, Pass: 5, Ignore: 0', 'FAIL', 1, 0],
    ['Tests run: 8, Failure: 0, Error: 0, Pass: 8, Ignore: 0', 'PASS', 0, 0],
    [null, 'INCOMPLETE', 2, 0],
    ['Tests run: 8, Failure: 0, Error: 0, Pass: 3, Ignore: 0', 'INCOMPLETE', 2, 0],
    ['Tests run: 8, Failure: 0, Error: 0, Pass: 7, Ignore: 1', 'INCOMPLETE', 2, 0],
    ['Tests run: 8, Failure: 0, Error: 0, Pass: 8, Ignore: 0', 'INCOMPLETE', 2, 4],
  ]) {
    const result = await verify(text, processExit);
    assert.equal(result.status, expected, JSON.stringify(result));
    assert.equal(result.exitCode, code);
    assert.equal(result.processExit, processExit);
  }
});

test('public Hypium gives a queued build its execution budget after the lock is granted', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-hypium-lock-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const report = path.join(cwd, 'test_result.txt');
  const program = [
    'const fs = require("node:fs");',
    'setTimeout(() => {',
    '  console.log("[RC_ARKTS_LOCK] " + JSON.stringify({ phase:"test", waitMs:650 }));',
    '  setTimeout(() => fs.writeFileSync(process.argv[1], "Tests run: 2, Failure: 0, Error: 0, Pass: 2, Ignore: 0"), Number(process.argv[2]));',
    '}, 650);',
  ].join('\n');
  const verify = (lockWaitMs, executionDelay = 0) => verifyHypiumPublic({ report, cwd, command: process.execPath,
    args: ['-e', program, report, String(executionDelay)], timeoutMs: 300, lockWaitMs });
  const old = await verify();
  assert.equal(old.status, 'INCOMPLETE');
  assert.equal(old.reason, 'deadline');
  const stillQueued = await verify(300);
  assert.equal(stillQueued.status, 'INCOMPLETE');
  assert.equal(stillQueued.waitingForBuildLock, true);
  const queuedThenRan = await verify(3000);
  assert.equal(queuedThenRan.status, 'PASS');
  assert.equal(queuedThenRan.summary.passed, 2);
  assert.equal(queuedThenRan.waitingForBuildLock, undefined);
  const overdue = await verify(3000, 900);
  assert.equal(overdue.status, 'INCOMPLETE');
  assert.equal(overdue.reason, 'deadline');
  assert.equal(overdue.waitingForBuildLock, undefined);
});
