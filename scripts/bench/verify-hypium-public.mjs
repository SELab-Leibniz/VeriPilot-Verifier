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

export async function verifyHypiumPublic({ report, command, args = [], cwd = process.cwd(), timeoutMs, signal, onOutput }) {
  const file = path.resolve(cwd, report);
  const previous = await fileVersion(file);
  const execution = await runBoundedProcess(command, args, { cwd, timeoutMs, signal, onOutput });
  const current = await fileVersion(file);
  const fresh = Boolean(current && current !== previous);
  const contents = fresh ? await fs.readFile(file, 'utf8') : '';
  const stable = fresh && await fileVersion(file) === current;
  const summary = stable ? parseHypiumSummary(contents) : null;
  let status = 'INCOMPLETE', reason;
  if (execution.interrupted || !execution.outputComplete) reason = execution.reason;
  else if (!summary) reason = fresh ? 'invalid-or-unstable-report' : 'missing-fresh-report';
  else if (summary.failure || summary.error) status = 'FAIL';
  else if (execution.exitCode !== 0) reason = 'test-command-failed';
  else if (summary.ignored) reason = 'tests-ignored';
  else status = 'PASS';
  return { status, reason, summary, processExit: execution.exitCode, exitCode: { PASS: 0, FAIL: 1, INCOMPLETE: 2 }[status] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({ options: {
      report: { type: 'string' }, 'timeout-ms': { type: 'string' },
    }, allowPositionals: true });
    const [command, ...args] = positionals;
    if (!values.report || !command) throw new Error('Usage: verify-hypium-public.mjs --report <file> -- <test command> [args]');
    const controller = new AbortController();
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => controller.abort());
    const result = await verifyHypiumPublic({ report: values.report, command, args, signal: controller.signal,
      timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
      onOutput: chunk => process.stdout.write(chunk) });
    console.log('\nRC_PUBLIC_HYPIUM ' + JSON.stringify(result));
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error('RC_PUBLIC_HYPIUM ' + JSON.stringify({ status: 'INCOMPLETE', reason: error.message }));
    process.exitCode = 2;
  }
}
