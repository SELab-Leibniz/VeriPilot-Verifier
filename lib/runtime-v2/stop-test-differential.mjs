import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isPathInside, isSameFile } from '../path-utils.mjs';
import { familyIdForFinding, recordStopFollowUps } from './deviations.mjs';
import { projectWorkspaceDigest, runConfiguredProjectCommand } from './regression-evidence.mjs';
import { compareRepositoryWitness } from './test-differential.mjs';
import { atomicWriteJson, readJson, sha256 } from './utils.mjs';

const commitId = /^[a-f0-9]{40}$/u;
const digestId = /^[a-f0-9]{64}$/u;
const testRoot = file => /^((?:[^/]+\/)*?src\/test)\//u.exec(file)?.[1];
const validTestFile = file => typeof file === 'string' && Boolean(testRoot(file))
  && file.split('/').every(part => part && !['.', '..'].includes(part)) && !/[\\:\0]/u.test(file);
const unverified = (reason, details = {}) => ({ report: { status: 'UNVERIFIED', reason, ...details }, findings: [] });
const deviationKey = id => `test-differential-${sha256(id).slice(0, 24)}`;

async function registeredControl(registration, projectRoot, sourceDigest) {
  if (!registration || !path.isAbsolute(registration)) return null;
  const file = await fs.realpath(registration);
  if (isPathInside(projectRoot, file)) return null;
  const bytes = await fs.readFile(file);
  const control = JSON.parse(bytes);
  if (control.version !== 1 || control.runner !== 'arkts-hypium' || !digestId.test(sourceDigest ?? '') || control.sourceDigest !== sourceDigest
    || typeof control.projectRoot !== 'string' || !await isSameFile(projectRoot, control.projectRoot)
    || !commitId.test(control.witnessCommit ?? '') || !digestId.test(control.baselineSha256 ?? '')
    || !Array.isArray(control.cases) || !control.cases.length || control.cases.some(item =>
      typeof item?.id !== 'string' || !item.id.trim() || !validTestFile(item.testPath)
      || typeof item.expectation !== 'string' || !item.expectation.trim())
    || new Set(control.cases.map(item => item.id)).size !== control.cases.length) return null;
  return { ...control, file, digest: sha256(bytes) };
}

function validTrial(trial) {
  return typeof trial?.complete === 'boolean' && Array.isArray(trial.cases) && trial.cases.every(row =>
    typeof row?.id === 'string' && ['PASS', 'FAIL', 'ERROR', 'IGNORED'].includes(row.status)
    && (!Object.hasOwn(row, 'failureAssertionId') || digestId.test(row.failureAssertionId)))
    && new Set(trial.cases.map(row => row.id)).size === trial.cases.length;
}

function testFinding(row, witnessCommit) {
  const effect = row.current === 'PASS' ? '当前通过' : '当前已省略或跳过';
  return { deviationKey: deviationKey(row.id), severity: 'error',
    expectedConstraint: row.expectation,
    reason: `用例「${row.id}」原版能检出「${row.expectation}」的偏差，${effect}，请恢复原有断言或用例并交回 Stop 复验。`,
    actualEvidence: [`${row.testPath} · 原版 FAIL / 当前 ${row.current} · 固定对照 ${witnessCommit}`,
      '恢复原有行为对应的断言或用例注册，运行项目的公开测试。下一次 Stop 会用同一份对照复验。'] };
}

export async function runStopTestDifferential({ projectRoot, config, changes, sourceDigest, registration,
  regressionCheck, deadlineAt = Infinity, signal, stateDirectory, excluded = [] }) {
  if (config?.testDifferential?.enabled !== true) return null;
  try {
    const ledger = path.join(stateDirectory, 'pending.json');
    const saved = await readJson(ledger);
    const pending = saved?.sourceDigest === sourceDigest && saved.ids?.length ? saved : null;
    const changedTests = changes?.changes.filter(({ path: file }) => validTestFile(file)).map(change => change.path);
    if (!pending && changedTests?.length === 0) return null;
    if (!pending && !changedTests) return unverified('TASK_TEST_CHANGES_UNVERIFIED');

    const root = await fs.realpath(projectRoot);
    const control = await registeredControl(registration, root, sourceDigest).catch(() => null);
    if (!control) return unverified('TEST_CONTROL_UNAVAILABLE');
    if (pending && pending.controlDigest !== control.digest) return unverified('TEST_CONTROL_CHANGED');
    const cases = control.cases.filter(item => pending?.ids.includes(item.id)
      || changedTests?.some(file => testRoot(file) === testRoot(item.testPath)));
    if (!cases.length) return null;
    if (!config.enabled || !config.command || !config.baselineFile) return unverified('REGRESSION_COMMAND_UNAVAILABLE');
    const baselineFile = path.resolve(root, config.baselineFile);
    const baselineBytes = await fs.readFile(baselineFile).catch(() => null);
    if (!baselineBytes || sha256(baselineBytes) !== control.baselineSha256) return unverified('TEST_BASELINE_UNAVAILABLE');
    const baseline = JSON.parse(baselineBytes);
    if (!baseline.completeRuntime || !commitId.test(baseline.baseCommit ?? '') || changes?.startHead !== baseline.baseCommit
      || cases.some(item => baseline.statuses?.[item.id] !== 'PASS')) return unverified('TEST_BASELINE_UNVERIFIED');

    const now = Date.now();
    const deadline = now + Math.min(config.timeoutMs - (regressionCheck?.durationMs ?? 0), Math.floor((deadlineAt - now) / 2));
    if (deadline - Date.now() < 1000) return unverified('TEST_DIFFERENTIAL_BUDGET_EXHAUSTED');
    const workspaceKey = await projectWorkspaceDigest(root, excluded, signal);
    if (!workspaceKey) return unverified('TEST_INPUTS_UNVERIFIED');
    await fs.mkdir(stateDirectory, { recursive: true });
    const runDirectory = await fs.mkdtemp(path.join(stateDirectory, 'trial-'));
    const requestFile = path.join(runDirectory, 'request.json'), receiptFile = path.join(runDirectory, 'receipt.json');
    const request = { version: 1, runner: control.runner, requestId: randomUUID(), projectRoot: root,
      baselineFile, baselineCommit: baseline.baseCommit, baselineSha256: control.baselineSha256, witnessCommit: control.witnessCommit,
      cases: cases.map(({ id, testPath }) => ({ id, testPath })), receiptFile, deadlineAt: deadline };
    await fs.writeFile(requestFile, JSON.stringify(request), { flag: 'wx' });
    const remaining = deadline - Date.now();
    if (remaining < 1000) return unverified('TEST_DIFFERENTIAL_BUDGET_EXHAUSTED');
    const execution = await runConfiguredProjectCommand([...config.command, `--test-differential=${requestFile}`], {
      cwd: path.resolve(root, config.cwd), timeoutMs: remaining, maxOutputBytes: config.maxOutputBytes, signal });
    if (execution.timedOut) return unverified('TEST_DIFFERENTIAL_TIMEOUT', { receiptFile });
    if (execution.exitCode !== 0) return unverified('TEST_DIFFERENTIAL_COMMAND_UNAVAILABLE', { receiptFile, execution });

    const result = await readJson(receiptFile);
    if (result?.requestId !== request.requestId || result.baselineSha256 !== control.baselineSha256
      || result.witnessCommit !== control.witnessCommit || !validTrial(result.original) || !validTrial(result.current))
      return unverified('TEST_DIFFERENTIAL_RECEIPT_UNVERIFIED', { receiptFile });
    const fingerprints = Object.fromEntries(await Promise.all([...new Set([baselineFile, control.file, receiptFile,
      ...[...(changedTests ?? []), ...cases.map(item => item.testPath)].map(file => path.join(root, file))])].map(async file =>
      [file, await fs.readFile(file).then(sha256, error => { if (error.code === 'ENOENT') return 'missing'; throw error; })])));
    if (await projectWorkspaceDigest(root, excluded, signal) !== workspaceKey
      || fingerprints[baselineFile] !== control.baselineSha256 || fingerprints[control.file] !== control.digest)
      return unverified('TEST_DIFFERENTIAL_INPUT_CHANGED', { receiptFile });

    const comparisons = compareRepositoryWitness({ ids: cases.map(item => item.id), original: result.original, current: result.current,
      testInputsUnchanged: result.testInputsUnchanged === true });
    const rows = cases.map((item, index) => ({ ...item, ...comparisons[index] }));
    const findings = rows.filter(row => row.status === 'DEGRADED').map(row => testFinding(row, control.witnessCommit));
    const ids = rows.filter(row => row.status === 'DEGRADED' || pending?.ids.includes(row.id)).map(row => row.id);
    if (findings.length) await atomicWriteJson(ledger, { sourceDigest, controlDigest: control.digest, ids });
    const retained = rows.filter(row => row.status === 'RETAINED' && pending?.ids.includes(row.id)).map(row => row.id);
    const status = findings.length ? 'DEGRADED' : rows.some(row => row.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'RETAINED';
    return { report: { status, rows, receiptFile, baselineCommit: baseline.baseCommit, witnessCommit: control.witnessCommit,
      recheckedIds: pending?.ids ?? [] }, findings, reviewEvidence: { fingerprints },
      ...(retained.length ? { retention: { ledger, sourceDigest, controlDigest: control.digest, ids: retained } } : {}) };
  } catch (error) {
    return unverified(signal?.aborted ? 'TEST_DIFFERENTIAL_INTERRUPTED' : 'TEST_DIFFERENTIAL_UNAVAILABLE', { error: error.code ?? error.message });
  }
}

// Retire the pending comparison together with the published Stop finding.
// An interrupted or stale review keeps the original recheck available.
export async function settleTestDifferential({ projectRoot, task, evaluationId, comparison }) {
  const retention = comparison.retention;
  const saved = await readJson(retention.ledger);
  if (!task || saved?.sourceDigest !== retention.sourceDigest || saved.controlDigest !== retention.controlDigest) return;
  const retained = new Set(retention.ids.filter(id => saved.ids.includes(id)));
  if (!retained.size) return;
  const followUps = [...retained].flatMap(id => {
    const familyId = familyIdForFinding({ taskId: task.taskId, finding: { deviationKey: deviationKey(id) } });
    const latest = task.deviations?.[familyId]?.observations.at(-1);
    return latest ? [{ familyId, observationId: latest.observationId, judgement: 'PASS',
      reason: '续修后的用例在同一份对照上重新抓到了原来的错误。', evidence: [comparison.report.receiptFile] }] : [];
  });
  await recordStopFollowUps({ projectRoot, taskId: task.taskId, evaluationId, followUps });
  await atomicWriteJson(retention.ledger, { ...saved, ids: saved.ids.filter(id => !retained.has(id)) });
}
