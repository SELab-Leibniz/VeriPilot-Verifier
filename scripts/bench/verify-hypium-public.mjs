#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runBoundedProcess } from './bounded-process.mjs';
import { parseHypiumSummary } from './hypium-results.mjs';

async function fileVersion(file) {
  const stat = await fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isFile()) return null;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function testLockAcquired(line) {
  const prefix = '[RC_ARKTS_LOCK] ';
  if (!line.startsWith(prefix)) return false;
  try {
    const event = JSON.parse(line.slice(prefix.length));
    return event.phase === 'test' && Number.isFinite(event.waitMs) && event.waitMs >= 0;
  } catch { return false; }
}

export async function verifyHypiumPublic({ report, command, args = [], cwd = process.cwd(), timeoutMs, lockWaitMs, signal, onOutput }) {
  const file = path.resolve(cwd, report);
  const previous = await fileVersion(file);
  const startAfter = lockWaitMs === undefined ? undefined : { timeoutMs: lockWaitMs, ready: testLockAcquired };
  const execution = await runBoundedProcess(command, args, { cwd, timeoutMs, signal, onOutput, startAfter });
  const current = await fileVersion(file);
  const fresh = Boolean(current && current !== previous);
  const contents = fresh ? await fs.readFile(file, 'utf8') : '';
  const stable = fresh && await fileVersion(file) === current;
  const summary = stable ? parseHypiumSummary(contents) : null;
  let status = 'INCOMPLETE', reason;
  if (execution.interrupted || !execution.outputComplete) reason = execution.reason;
  else if (execution.started === false) reason = 'missing-fresh-report';
  else if (!summary) reason = fresh ? 'invalid-or-unstable-report' : 'missing-fresh-report';
  else if (summary.failure || summary.error) status = 'FAIL';
  else if (execution.exitCode !== 0) reason = 'test-command-failed';
  else if (summary.ignored) reason = 'tests-ignored';
  else status = 'PASS';
  return { status, reason, summary, processExit: execution.exitCode, exitCode: { PASS: 0, FAIL: 1, INCOMPLETE: 2 }[status],
    ...(execution.started === false && reason === 'deadline' ? { waitingForBuildLock: true } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({ options: {
      report: { type: 'string' }, 'timeout-ms': { type: 'string' }, 'lock-wait-ms': { type: 'string' },
    }, allowPositionals: true });
    const [command, ...args] = positionals;
    if (!values.report || !command) throw new Error('Usage: verify-hypium-public.mjs --report <file> -- <test command> [args]');
    const controller = new AbortController();
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => controller.abort());
    const result = await verifyHypiumPublic({ report: values.report, command, args, signal: controller.signal,
      timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
      lockWaitMs: values['lock-wait-ms'] === undefined ? undefined : Number(values['lock-wait-ms']),
      onOutput: chunk => process.stdout.write(chunk) });
    console.log('\nRC_PUBLIC_HYPIUM ' + JSON.stringify(result));
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error('RC_PUBLIC_HYPIUM ' + JSON.stringify({ status: 'INCOMPLETE', reason: error.message }));
    process.exitCode = 2;
  }
}
