import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recordDeviationFindings } from '../lib/runtime-v2/deviations.mjs';
import { normalizeRegressionCheck } from '../lib/runtime-v2/stop-correction-config.mjs';
import { compareRepositoryWitness } from '../lib/runtime-v2/test-differential.mjs';
import { runStopTestDifferential, settleTestDifferential } from '../lib/runtime-v2/stop-test-differential.mjs';
import { ensureTask, findTask } from '../lib/runtime-v2/task-store.mjs';
import { sha256 } from '../lib/runtime-v2/utils.mjs';

const id = 'entry::Repository::does not insert twice';
const suite = (status, failureAssertionId) => ({ complete: true, cases: status ? [{ id, status, failureAssertionId }] : [] });
const check = (current, options) => compareRepositoryWitness({ ids: [id], original: suite('FAIL', 'original'), current, ...options })[0];

test('the differential is opt-in and the project config accepts only a boolean switch', () => {
  assert.equal(normalizeRegressionCheck().testDifferential, undefined);
  assert.deepEqual(normalizeRegressionCheck({ testDifferential: {} }).testDifferential, { enabled: false });
  assert.deepEqual(normalizeRegressionCheck({ testDifferential: { enabled: true } }).testDifferential, { enabled: true });
  for (const invalid of [null, [], { enabled: 'true' }, { witness: 'project cannot register the control' }])
    assert.throws(() => normalizeRegressionCheck({ testDifferential: invalid }), /regressionCheck.testDifferential/u);
});

test('a complete original failure can reveal a passing, omitted or ignored current test', () => {
  assert.equal(check(suite('PASS')).status, 'DEGRADED');
  for (const current of [suite(), suite('IGNORED')]) assert.deepEqual(check(current), { id, status: 'DEGRADED', original: 'FAIL', current: 'NOT_RUN' });
  assert.equal(check({ complete: false, cases: [], reason: 'COMPILE_FAILED' }).reason, 'COMPILE_FAILED');
  assert.equal(check(suite('PASS'), { original: suite('PASS') }).reason, 'ORIGINAL_TEST_DID_NOT_REPRODUCE');
});

test('renamed tests and unrelated failures stay unverified, while the same located assertion or identical tests can close a finding', () => {
  const renamed = { complete: true, cases: [{ id: 'entry::Repository::does not duplicate entries', status: 'FAIL' }] };
  assert.equal(check(renamed).reason, 'CURRENT_TEST_ID_UNALIGNED');
  assert.equal(check(suite('FAIL', 'new')).reason, 'FAILURE_ASSERTION_CHANGED');
  assert.equal(check(suite('ERROR')).reason, 'CURRENT_TEST_RESULT_UNVERIFIED');
  assert.equal(check(suite('FAIL')).reason, 'FAILURE_ASSERTION_UNVERIFIED');
  assert.equal(check(suite('FAIL'), { testInputsUnchanged: true }).status, 'RETAINED');
  assert.equal(check(suite('FAIL', 'original')).status, 'RETAINED');
});

test('Stop invokes the registered runner only for applicable changes and rechecks a restored test with the same witness', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-test-diff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project'), testPath = 'entry/src/test/Repository.test.ets';
  const testFile = path.join(projectRoot, testPath);
  await fs.mkdir(path.dirname(testFile), { recursive: true });
  await fs.writeFile(testFile, 'original test');
  const git = (...args) => execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=RC tests', '-c', 'user.email=rc@example.invalid', 'commit', '-qm', 'original');
  const baseCommit = git('rev-parse', 'HEAD');
  const baselineFile = path.join(root, 'baseline.json'), registration = path.join(root, 'host.json');
  const baseline = JSON.stringify({ completeRuntime: true, baseCommit, statuses: { [id]: 'PASS' } });
  await fs.writeFile(baselineFile, baseline);
  const sourceDigest = sha256('original request'), witnessCommit = 'a'.repeat(40);
  const control = { version: 1, runner: 'arkts-hypium', projectRoot, sourceDigest, baselineSha256: sha256(baseline), witnessCommit,
    cases: [{ id, testPath, expectation: 'Writing the same entry twice does not insert twice' }] };
  await fs.writeFile(registration, JSON.stringify(control));
  const runner = path.join(root, 'runner.mjs'), visits = path.join(root, 'visits');
  await fs.writeFile(runner, `
import fs from 'node:fs/promises';
const request = JSON.parse(await fs.readFile(process.argv[2].split('=').slice(1).join('='), 'utf8'));
const bytes = await fs.readFile(${JSON.stringify(testFile)}, 'utf8');
const restored = bytes === 'original test';
const { id } = request.cases[0];
await fs.appendFile(${JSON.stringify(visits)}, request.witnessCommit + '\\n');
await fs.writeFile(request.receiptFile, JSON.stringify({ ...request, testInputsUnchanged: restored,
  original: { complete: true, cases: [{ id, status: 'FAIL' }] },
  current: { complete: true, cases: [{ id, status: restored ? 'FAIL' : 'PASS' }] } }));`);
  const config = normalizeRegressionCheck({ enabled: true, command: [process.execPath, runner], baselineFile, testDifferential: { enabled: true } });
  const options = { projectRoot, config, sourceDigest, registration, changes: { startHead: baseCommit, changes: [] }, stateDirectory: path.join(root, 'state') };
  assert.equal(await runStopTestDifferential(options), null);
  await fs.writeFile(testFile, 'weakened test');
  const changed = { ...options, changes: { startHead: baseCommit, changes: [{ path: testPath }] } };
  assert.equal((await runStopTestDifferential({ ...changed, registration: undefined })).report.reason, 'TEST_CONTROL_UNAVAILABLE');
  assert.equal(await runStopTestDifferential({ ...changed, config: { ...config, testDifferential: { enabled: false } } }), null);
  const first = await runStopTestDifferential(changed);
  assert.equal(first.report.status, 'DEGRADED');
  assert.equal(first.findings.length, 1);
  assert.match(first.findings[0].reason, /does not insert twice/u);
  const sessionId = 'test-differential-session';
  const { taskId } = await ensureTask({ projectRoot, sessionId });
  await recordDeviationFindings({ projectRoot, taskId, pipeline: 'STOP', findings: first.findings,
    evaluationId: 'stop-difference', groundTruthVersion: 1, delivered: true });

  await fs.writeFile(testFile, 'original test');
  await fs.writeFile(registration, JSON.stringify({ ...control, witnessCommit: 'b'.repeat(40) }));
  assert.equal((await runStopTestDifferential(options)).report.reason, 'TEST_CONTROL_CHANGED');
  await fs.writeFile(registration, JSON.stringify(control));
  const repaired = await runStopTestDifferential(options);
  assert.equal(repaired.report.status, 'RETAINED');
  assert.deepEqual(repaired.report.recheckedIds, [id]);
  assert.equal(repaired.findings.length, 0);
  const beforePublication = await findTask({ projectRoot, sessionId });
  assert.equal(Object.values(beforePublication.deviations)[0].status, 'OPEN');
  await settleTestDifferential({ projectRoot, task: beforePublication, evaluationId: 'stop-restored', comparison: repaired });
  const settled = await findTask({ projectRoot, sessionId });
  const [family] = Object.values(settled.deviations);
  assert.equal(family.status, 'FIXED');
  assert.equal(family.lastVerification.evaluationId, 'stop-restored');
  assert.deepEqual(family.lastVerification.evidence, [repaired.report.receiptFile]);
  assert.equal(await runStopTestDifferential(options), null);
  assert.deepEqual((await fs.readFile(visits, 'utf8')).trim().split('\n'), [witnessCommit, witnessCommit]);
});
