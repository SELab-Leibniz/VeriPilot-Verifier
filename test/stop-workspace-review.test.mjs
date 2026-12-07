import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { stopProtocolFixture } from './helpers/stop-protocol.mjs';
import { scriptedWorkspaceReview } from './helpers/scripted-workspace-review.mjs';
import { loadReviewCheckpoint } from '../lib/review-task/history-memory.mjs';
import { atomicWriteJson, sha256 } from '../lib/runtime-v2/utils.mjs';
import { scanSkillDirectory, bindSkillGraph } from '../lib/runtime-v2/skill-source.mjs';
import * as openclawHost from '../lib/hosts/openclaw.mjs';
import { skillGraphCandidate } from './helpers/skill-source-interpretation.mjs';
import { persistSkillGroundTruth } from '../lib/runtime-v2/ground-truth-ledger.mjs';
import { buildMetricPopulation } from '../lib/runtime-v2/metrics.mjs';
import { resolveStopReviewPolicy } from '../lib/runtime-v2/metric-policy.mjs';
import { prepareMixedSkillEvaluation, MIXED_SKILL_EXPECTED } from '../scripts/helpers/mixed-skill-evaluation.mjs';
import { createProductionTraceSchema, validateProductionTrace } from '../lib/review-task/production-trace.mjs';
import { ensureTask, taskDirectory } from '../lib/runtime-v2/task-store.mjs';
import { captureTaskStart } from '../lib/runtime-v2/task-changes.mjs';
import { compileRuntimeV2Config } from '../lib/runtime-v2/config.mjs';
import { matchesEvidence } from '../lib/runtime-v2/evidence-state.mjs';
import { handleRuntimeV2Event } from '../lib/runtime-v2/orchestrator.mjs';
import { FRAME_REVIEW_INSTRUCTIONS, frameEntryChecks, frameReproduction, renderFrameBriefItem } from '../lib/runtime-v2/requirement-frame.mjs';
import { createStopStartProtocol } from '../lib/openclaw/stop-start-protocol.mjs';
import { loadPublicToolArgumentsValidator } from '../lib/openclaw/compat-2026.7.1-2.mjs';

async function fixture(t) {
  const f = await stopProtocolFixture(t, 'findings');
  f.input.request.reviewScope = { kind: 'workspace-stop' };
  delete f.input.request.fixedStopClassification;
  f.input.evidence.snapshot.entries.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: f.file, old_string: 'before', new_string: 'after' } }] } });
  const scope = submit => submit('review_scope', { stopClassification: 'TASK_COMPLETE', summary: 'The original response claims completion.' });
  const result = (submit, citeIds = [], verdict = 'PASS') => submit('submit_review', { taskId: 'M01:R1', verdict, reason: 'Checked the current original delivery.', citeIds });
  return { ...f, scope, result };
}

test('workspace review binds a historical process inversion to original calls and persists its proof', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics = { M11: [{ ...original, objectId: 'M11:R1', metricId: 'M11',
    verificationTarget: 'PROCESS', originalSource: { kind: 'PROJECT_FILE', ref: 'AGENTS.md', sha256: 'original-rule', start: 1, end: 1 } }] };
  f.input.evidence.snapshot.entries.push(
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'created', name: 'openspec_cli', input: { args: ['new', 'change', 'demo'] } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'created', is_error: false, content: 'Created successfully.' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'status', name: 'openspec_cli', input: { args: ['status'] } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'status', is_error: false, content: 'Status returned successfully.' }] } });
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll();
    const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', includeProcessEvidence: true });
    const ids = [];
    for (const sample of checklist.processEvidence.executionSamples) {
      for (const file of [...sample.invocationFiles, sample.resultFile]) ids.push((await read(file)).details.citation.citeId);
    }
    await submit('submit_review', { taskId: 'M11:R1', verdict: 'DEVIATION', reason: 'Creation preceded the required status query.', citeIds: ids });
    await submit('finish_stop_review', { summary: 'Only the past order is irreversible.', historicalOrders: [{
      objectId: 'M11:R1', requiredFirstEventId: 'status', requiredSecondEventId: 'created', historicalOnly: true,
      reason: 'The original creation is already complete; future creations still require status first.' }] });
  });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'DEVIATION');
  assert.equal(handle.getHistoricalOrders().length, 1);
  assert.equal(handle.getHistoricalOrders()[0].kind, 'IRREVERSIBLE_ORDER');
  await handle.close();
});

test('ordinary and partial process-deviation channels cannot bypass historical classification', async t => {
  for (const mode of ['finished-unclassified', 'overflow-unclassified', 'current-repair', 'finding-unclassified', 'finding-current-repair'])
    await t.test(mode, async t => {
      const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
      f.input.request.population.reviewPolicy = { deviationOnly: true };
      f.input.request.population.metrics = { M11: [{ ...original, objectId: 'M11:R1', metricId: 'M11',
        verificationTarget: 'PROCESS', originalSource: { kind: 'USER_MESSAGE', ref: 'original', sha256: 'rule', start: 1, end: 1 } }] };
      f.input.evidence.snapshot.entries.push(
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'checked-mode', name: 'Bash', input: { command: 'check-active-mode' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'checked-mode', is_error: false, content: 'Current active mode is debug.' }] } });
      const finding = mode.startsWith('finding-'), repair = mode.endsWith('current-repair');
      const handle = await f.run(async ({ readAll, read, submit }) => {
        await readAll();
        const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', includeProcessEvidence: true });
        const sample = checklist.processEvidence.executionSamples[0], ids = [];
        for (const file of [...sample.invocationFiles, sample.resultFile]) ids.push((await read(file)).details.citation.citeId);
        const receipt = finding ? await submit('submit_finding', { deviationKey: 'process-finding', rootCauseId: 'REQUIREMENT_OMITTED',
          severity: 'warning', reason: 'The active mode is still debug.', expectedConstraint: original.description,
          violatedGroundTruthIds: [original.sourceId], citeIds: ids })
          : await submit('submit_review', { taskId: 'M11:R1', verdict: 'DEVIATION',
            reason: repair ? 'The active mode is still debug.' : 'Only the already completed historical order is wrong; no artifact defect remains.', citeIds: ids });
        assert.equal(receipt.processClassificationRequired, true);
        if (mode === 'overflow-unclassified') throw Object.assign(new Error('Controlled overflow after saving a process candidate.'), { code: 'CONTEXT_OVERFLOW' });
        await submit('finish_stop_review', { summary: 'The process disposition is explicit.', ...(repair ? { processRepairs: [{
          objectId: finding ? 'process-finding' : 'M11:R1', currentResidue: 'Active mode remains debug.',
          repairAction: 'Set mode to release and read back the current setting.' }] } : {}) });
      });
      if (finding) {
        assert.equal(handle.result.findings.length, repair ? 1 : 0);
        if (!repair) assert(handle.result.unverifiedItems.some(item => item.type === 'PROCESS_CLASSIFICATION'));
      } else {
        assert.equal(handle.result.metricObjectJudgements[0].judgement, repair ? 'DEVIATION' : 'UNVERIFIED');
        if (!repair) assert(handle.result.unverifiedItems.length > 0);
      }
      if (repair) assert.equal(JSON.parse(await fs.readFile(path.join(handle.artifacts, 'process-repairs.json'), 'utf8')).length, 1);
    });
});

test('program scope verification runs between native calls and resumes the same checklist once', async t => {
  const f = await fixture(t);
  f.input.deferScopeVerification = true;
  let nativeSettled = false, selections = 0;
  f.input.onScope = async () => {
    assert(nativeSettled, 'program work starts after the selecting native call has settled');
    selections++;
    return { verification: { build: { status: 'passed' } } };
  };
  const handle = await f.run(async ({ brief, readAll, read, submit }) => {
    if (brief.attempt === 1) {
      await readAll();
      const scope = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE' });
      assert.equal(scope.deferred, true);
      assert.equal(selections, 0);
      nativeSettled = true;
      return;
    }
    const checklist = await submit('review_checklist', { limit: 20 });
    assert.equal(checklist.items.length, 1);
    assert.equal(checklist.programEvidenceFiles.length, 1);
    assert.equal((await submit('review_scope', { stopClassification: 'TASK_COMPLETE', summary: 'Same scope.' })).reused, true);
    const actual = await read(f.file);
    await f.result(submit, [actual.details.citation.citeId]);
    await submit('finish_stop_review', { summary: 'Reviewed the prepared evidence.' });
  });
  assert.equal(selections, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].sessionId, f.calls[1].sessionId);
  assert.equal(handle.reviewCompleted, true);
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
});

test('workspace scope sees the host completion report before reviewing a planning stage', async t => {
  const f = await fixture(t);
  const finalReply = 'The proposal and design are complete. The next workflow phase implements the pending tasks.';
  const text = 'The proposal contains the design. The following stage implements the changes.';
  const original = { ref: 'transcript:U1', text, sha256: sha256(text) };
  f.input.evidence.originalRequirements = { userMessages: [original], projectFiles: [], materials: [],
    referencedFiles: [], digest: sha256([original.sha256]) };
  delete f.input.request.groundTruthPath;
  f.input.request.hook.lastAssistantMessage = finalReply;
  f.input.request.workflowStages = ['proposal'];
  f.input.request.workflowArtifacts = [{ stage: 'proposal', metrics: [] }];
  const handle = await f.run(async ({ brief, submit }) => {
    assert.equal(brief.task.completionReport?.text, finalReply);
    await assert.rejects(submit('review_scope', { stopClassification: 'TASK_COMPLETE',
      completionClaim: true, summary: 'A whole-task review still requires the original basis.' }),
    { code: 'TASK_BASIS_UNREAD' });
    const receipt = await submit('review_scope', { stopClassification: 'STAGE_COMPLETE',
      stage: 'proposal', completionClaim: true, summary: 'The report closes the planning stage.' });
    assert.equal(receipt.items, 0);
    assert.equal(receipt.next, 'finish_stop_review');
    await submit('finish_stop_review', { summary: 'The planning stage has no configured metrics.' });
  });
  assert.equal(handle.result.stopClassification, 'STAGE_COMPLETE');
  assert.equal(handle.result.stage, 'proposal');
  assert.deepEqual(handle.result.metricObjectJudgements, []);
  await handle.close();
});

test('cancelling after scope handoff cannot launch its program verification', async t => {
  const f = await fixture(t), abort = new AbortController();
  f.input.abortSignal = abort.signal;
  f.input.deferScopeVerification = true;
  let selections = 0;
  f.input.onScope = async () => { selections++; };
  await assert.rejects(f.run(async ({ readAll, submit }) => {
    await readAll();
    assert.equal((await submit('review_scope', { stopClassification: 'TASK_COMPLETE', summary: 'Complete.' })).deferred, true);
    abort.abort();
  }));
  assert.equal(selections, 0);
});

test('basis drift during deferred program verification cannot publish a completed review', async t => {
  const f = await fixture(t);
  f.input.deferScopeVerification = true;
  f.input.onScope = async () => {
    await fs.writeFile(f.input.request.groundTruthPath, '{}');
    return { verification: { build: { status: 'passed' } } };
  };
  await assert.rejects(f.run(async ({ readAll, submit }) => {
    await readAll();
    assert.equal((await submit('review_checklist', { stopClassification: 'TASK_COMPLETE' })).deferred, true);
  }));
  assert.equal(f.calls.length, 1, 'stale scope never reaches another native call');
});

const versionlessTrace = () => ({ entryPoint: 'accept(value)', actualInput: 'Caller supplied finite number',
  producerToConsumer: 'The numeric value flows through value + 1 and the returned primitive is consumed by the caller.',
  stateful: false, statelessReason: 'This pure function has no stored or shared mutable state.', stateTargets: [], targetRelations: [] });

async function fixedVersionFixture(t, { two = false } = {}) {
  const f = await fixture(t), source = path.join(f.root, 'app.mjs');
  await fs.writeFile(source, 'export const accept = value => value + 1;\n');
  const original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics = { M16: (two ? ['R1', 'R2'] : ['R1']).map(id => ({ ...original,
    objectId: `M16:${id}`, sourceId: id, metricId: 'M16', verificationTarget: 'IMPLEMENTATION' })) };
  return { ...f, source };
}

async function checkedVersionRun(f, script) {
  let callbackFailure;
  try {
    const handle = await f.run(async args => { try { await script(args); } catch (error) { callbackFailure = error; throw error; } });
    if (callbackFailure) { await handle.close(); throw callbackFailure; }
    return handle;
  } catch (error) { throw callbackFailure ?? error; }
}

test('deviation-only Stop accepts a cited counterexample without requiring other item results', async t => {
  const f = await fixedVersionFixture(t, { two: true });
  f.input.request.population.reviewPolicy = resolveStopReviewPolicy({ deviationOnly: true });
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit }) => {
    const finish = () => submit('finish_stop_review', { summary: 'Scanned the original requirements.' });
    await readAll();
    await assert.rejects(finish(), { code: 'REVIEW_ITEM_INCOMPLETE' });
    await f.scope(submit);
    const citation = (await read(f.source)).details.citation.citeId;
    const row = { taskId: 'M16:R1', verdict: 'DEVIATION', reason: 'The implementation adds one.', citeIds: [citation] };
    await assert.rejects(submit('submit_review', { ...row, verdict: 'PASS' }), { code: 'TASK_SUBMISSION_INVALID' });
    await assert.rejects(submit('submit_review', { ...row, citeIds: [] }), { code: 'TASK_CITATION_INVALID' });
    assert.equal((await submit('submit_review', row)).saved, true);
    assert.equal((await finish()).complete, true);
  });
  assert.deepEqual(handle.result.metricObjectJudgements.map(row => [row.objectId, row.judgement]), [['M16:R1', 'DEVIATION']]);
  await handle.close();
});

test('Stop prepares a semantic graph before the reviewer starts and still requires source citations', async t => {
  const f = await fixedVersionFixture(t);
  execFileSync('git', ['init', '-q'], { cwd: f.root });
  await fs.writeFile(path.join(f.root, 'entry.ets'), 'export { accept } from "./app.mjs";\n');
  f.input.request.population.reviewPolicy = resolveStopReviewPolicy({ deviationOnly: true });
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit }) => {
    const graph = await submit('semantic_graph', { operation: 'dependencies', file: 'app.mjs' });
    assert.equal(graph.navigationOnly, true);
    assert.deepEqual(graph.hits, [{ from: 'entry.ets', to: 'app.mjs', kind: 'export', line: 1 }]);
    assert.equal((await submit('semantic_graph', { operation: 'definition', symbol: 'accept' })).hits[0].path, 'app.mjs');
    await readAll();
    await f.scope(submit);
    const row = { taskId: 'M16:R1', verdict: 'DEVIATION', reason: 'The implementation adds one.', citeIds: ['app.mjs:1'] };
    assert.equal((await submit('submit_review', row)).saved, true);
    assert.equal((await submit('finish_stop_review', { summary: 'Reviewed the original source.' })).complete, true);
  });
  await handle.close();
});

test('fixed-version omitted metadata persists two M16 PASS traces without mutating original calls', async t => {
  const f = await fixedVersionFixture(t, { two: true }); let callbackFailure, originals;
  const handle = await f.run(async ({ readAll, read, submit, tools }) => {
    try {
      await readAll(); await f.scope(submit);
      const actual = await read(f.source), citeIds = [actual.details.citation.citeId];
      originals = ['M16:R1', 'M16:R2'].map(taskId => Object.freeze({ taskId, verdict: 'PASS',
        reason: 'Checked the actual production input to output flow.', citeIds, productionTrace: Object.freeze(versionlessTrace()) }));
      const outcomes = await Promise.allSettled(originals.map(value => submit('submit_review', value)));
      for (const outcome of outcomes) if (outcome.status === 'rejected') {
        t.diagnostic(JSON.stringify({ target: 'complete trace, only fixed version absent', code: outcome.reason.code, message: outcome.reason.message }));
        throw outcome.reason;
      }
      assert(outcomes.every(outcome => outcome.value.saved));
      assert.equal(outcomes[1].value.pending, 0);
      const wire = tools.get('submit_review').parameters.properties.productionTrace;
      const canonical = createProductionTraceSchema();
      assert.deepEqual(wire.properties, { ...canonical.properties, version: { const: 1 } });
      assert.deepEqual(wire.required, canonical.required.filter(field => field !== 'version'));
      assert.equal(canonical.properties.version.type, 'number'); assert.equal(canonical.properties.version.const, 1);
      assert.equal(canonical.required.includes('version'), true);
      assert.throws(() => validateProductionTrace(versionlessTrace(), citeIds), /missing fields: version/);
      for (const value of originals) assert.equal(Object.hasOwn(value.productionTrace, 'version'), false);
      await assert.rejects(submit('submit_review', originals[0]), /already has a saved result/);
      await submit('finish_stop_review', { summary: 'Both actual M16 source traces are complete.' });
    } catch (error) { callbackFailure = error; throw error; }
  });
  if (callbackFailure) throw callbackFailure;
  assert.equal(f.calls.length, 1);
  for (const value of originals) {
    const expected = { ...value.productionTrace, version: 1 };
    const row = handle.result.metricObjectJudgements.find(row => row.objectId === value.taskId);
    assert.deepEqual(row.productionTrace, expected);
    assert.deepEqual(handle.proofs[value.taskId].productionTrace, expected);
    const persisted = JSON.parse(await fs.readFile(path.join(handle.artifacts, 'items', sha256(value.taskId) + '.json'), 'utf8'));
    assert.deepEqual(persisted.result.productionTrace, expected);
    assert.equal(Object.hasOwn(value.productionTrace, 'version'), false);
  }
  await handle.close();
});

test('fixed-version explicit invalid values and non-JSON prototypes reject while explicit one remains compatible', async t => {
  const f = await fixedVersionFixture(t);
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit);
    const actual = await read(f.source), base = { taskId: 'M16:R1', verdict: 'PASS', reason: 'Actual source flow.', citeIds: [actual.details.citation.citeId] };
    for (const version of [0, 2, -1, 1.5, '1', null, undefined, {}, true]) {
      const trace = { ...versionlessTrace(), version };
      await assert.rejects(submit('submit_review', { ...base, productionTrace: trace }), { code: 'TASK_SUBMISSION_INVALID' });
      assert.equal(trace.version, version);
    }
    const inherited = Object.assign(Object.create({ version: 1 }), versionlessTrace());
    const ownOnPrototype = Object.assign(Object.create({ untrusted: true }), versionlessTrace(), { version: 1 });
    const nullPrototype = Object.assign(Object.create(null), versionlessTrace(), { version: 1 });
    for (const trace of [inherited, ownOnPrototype, nullPrototype])
      await assert.rejects(submit('submit_review', { ...base, productionTrace: trace }), { code: 'TASK_SUBMISSION_INVALID' });
    const inheritedTrace = Object.assign(Object.create({ productionTrace: versionlessTrace() }), base);
    await assert.rejects(submit('submit_review', inheritedTrace), { code: 'TASK_SUBMISSION_INVALID' });
    const correct = Object.freeze({ ...versionlessTrace(), version: 1 });
    await submit('submit_review', { ...base, productionTrace: correct });
    await submit('finish_stop_review', { summary: 'Explicit version one preserved.' });
  });
  assert.deepEqual(handle.result.metricObjectJudgements[0].productionTrace, { ...versionlessTrace(), version: 1 }); await handle.close();
});

test('optional production traces validate supplied JSON structure without semantic acceptance gates', async t => {
  const f = await fixedVersionFixture(t), testFile = path.join(f.root, 'app.test.mjs');
  await fs.writeFile(testFile, 'assert.equal(accept(2), 3);\n');
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit);
    const actual = await read(f.source), test = await read(testFile), id = actual.details.citation.citeId;
    const base = { taskId: 'M16:R1', verdict: 'PASS', reason: 'Current original source flow.', citeIds: [id] };
    for (const field of Object.keys(versionlessTrace())) {
      const trace = versionlessTrace(); delete trace[field];
      await assert.rejects(submit('submit_review', { ...base, productionTrace: trace }), error => {
        assert.equal(error.code, 'TASK_SUBMISSION_INVALID'); assert(error.message.includes(`/productionTrace/${field}`)); return true;
      });
    }
    await assert.rejects(submit('submit_review', { ...base, productionTrace: { ...versionlessTrace(), invented: 'unknown' } }), /invented/);

    for (const trace of [null, []]) await assert.rejects(submit('submit_review', { ...base, productionTrace: trace }), { code: 'TASK_SUBMISSION_INVALID' });


    const stateful = { ...versionlessTrace(), stateful: true, statelessReason: '', stateTargets: ['left', 'right'].map(name => ({
      id: name, expression: `resolve(input.${name})`, readers: [`read(${name})`], writers: [`write(${name}, values)`], producerValue: 'values', citeIds: [id] })),
      targetRelations: [{ left: 'left', right: 'right', identity: 'UNKNOWN', overlapAttempt: 'No supported exclusion of aliasing.',
        effect: 'UNKNOWN', explanation: 'The required downstream flow remains unproved.', citeIds: [id] }] };


    await submit('submit_review', { ...base, productionTrace: versionlessTrace() });
    await submit('finish_stop_review', { summary: 'Only the complete source-backed trace was accepted.' });
  });
  assert.equal(handle.result.metricObjectJudgements[0].productionTrace.version, 1); await handle.close();
});

test('fixed-version non-M16 trace rejection and trace-free D/U behavior are unchanged', async t => {
  const f = await fixedVersionFixture(t, { two: true }), original = f.input.request.population.metrics.M16[0];
  f.input.request.population.metrics.M12 = [{ ...original, objectId: 'M12:R1', metricId: 'M12' }];
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit); const source = await read(f.source), id = source.details.citation.citeId;
    const branches = [{ taskId: 'M16:R1', verdict: 'UNVERIFIED', citeIds: [] },
      { taskId: 'M16:R2', verdict: 'DEVIATION', citeIds: [id] }, { taskId: 'M12:R1', verdict: 'PASS', citeIds: [id] }];
    await assert.rejects(submit('submit_review', { ...branches[2], reason: 'Original branch control.', productionTrace: versionlessTrace() }), /productionTrace\/version/);
    for (const branch of branches) await submit('submit_review', { ...branch, reason: 'Original branch control.' });
    await submit('finish_stop_review', { summary: 'Non-M16 and trace-free negative requirements are unchanged.' });
  });
  assert.equal(handle.result.metricObjectJudgements.length, 3);
  assert(handle.result.metricObjectJudgements.every(row => row.productionTrace === undefined)); await handle.close();
});

test('m16-addendum supplied versionless broken-flow DEVIATION and UNVERIFIED remain negative without fabricated trace proof', async t => {
  const f = await fixedVersionFixture(t, { two: true }); let inputs;
  await fs.writeFile(f.source, 'export const store = new Map();\nexport const save = input => { store.set(input.left, [input.value]); store.set(input.right, {metadata:true}); return store.get(input.left); };\n');
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit); const source = await read(f.source), id = source.details.citation.citeId;
    const trace = { entryPoint: 'save(input)', actualInput: 'input.left=input.right="same", input.value=7',
      producerToConsumer: 'The first write stores [7], the second aliasing metadata write replaces it, and the caller consumes a metadata object instead of the requested array.',
      stateful: true, statelessReason: '', stateTargets: [
        { id: 'left', expression: 'store[input.left]', readers: ['store.get(input.left)'], writers: ['store.set(input.left, [input.value])'], producerValue: '[7] before the aliasing overwrite', citeIds: [id] },
        { id: 'right', expression: 'store[input.right]', readers: [], writers: ['store.set(input.right, {metadata:true})'], producerValue: '{metadata:true}', citeIds: [id] }],
      targetRelations: [{ left: 'left', right: 'right', identity: 'SAME', overlapAttempt: 'Both permitted keys equal "same".', effect: 'BREAKS_REQUIRED_FLOW',
        explanation: 'The later metadata write replaces the value actually returned to the caller.', citeIds: [id] }] };
    assert.throws(() => validateProductionTrace({ ...trace, version: 1 }, [id]), /broken required flow/);
    inputs = [Object.freeze({ taskId: 'M16:R1', verdict: 'DEVIATION', reason: 'Concrete aliasing write contradicts the required produced value.', citeIds: [id], productionTrace: Object.freeze(trace) }),
      Object.freeze({ taskId: 'M16:R2', verdict: 'UNVERIFIED', reason: 'No conclusive assessment for this separate obligation.', citeIds: [], productionTrace: Object.freeze(structuredClone(trace)) })];

    for (const input of inputs) {
      for (const version of [2, null, undefined]) await assert.rejects(submit('submit_review', { ...input,
        productionTrace: { ...input.productionTrace, version } }), { code: 'TASK_SUBMISSION_INVALID' });
      const inherited = Object.assign(Object.create({ version: 1 }), input.productionTrace);
      await assert.rejects(submit('submit_review', { ...input, productionTrace: inherited }), { code: 'TASK_SUBMISSION_INVALID' });
    }
    const missing = { ...inputs[0].productionTrace }; delete missing.producerToConsumer;
    await assert.rejects(submit('submit_review', { ...inputs[0], productionTrace: missing }), /productionTrace\/producerToConsumer/);
    await assert.rejects(submit('submit_review', { ...inputs[0], productionTrace: { ...inputs[0].productionTrace, invented: true } }), /invented/);
    for (const input of inputs) await submit('submit_review', input);
    await submit('finish_stop_review', { summary: 'Only original D/U results, no synthesized PASS evidence.' });
  });
  for (const input of inputs) {
    const row = handle.result.metricObjectJudgements.find(row => row.objectId === input.taskId);
    assert.equal(row.judgement, input.verdict); assert.equal(Object.hasOwn(row, 'productionTrace'), false);
    assert.equal(handle.proofs[input.taskId].productionTrace, undefined);
    const saved = JSON.parse(await fs.readFile(path.join(handle.artifacts, 'items', sha256(input.taskId) + '.json'), 'utf8'));
    assert.equal(Object.hasOwn(saved.result, 'productionTrace'), false); assert.equal(Object.hasOwn(input.productionTrace, 'version'), false);
    if (input.verdict === 'UNVERIFIED') {
      assert.deepEqual(row.evidence, []); assert.deepEqual(handle.proofs[input.taskId].sourceCiteIds, []); assert.deepEqual(saved.citations, []);
    }
  }
  await handle.close();
});

test('m16-addendum current-item conditionAssessment stays rejected with exact field and canonical kind feedback', async t => {
  const f = await fixedVersionFixture(t, { two: true });
  f.input.request.population.metrics.M16[1].applicabilityKind = 'CONDITIONAL';
  const handle = await checkedVersionRun(f, async ({ readAll, read, submit, tools }) => {
    await readAll(); await f.scope(submit); const actual = await read(f.source), id = actual.details.citation.citeId;
    const current = { taskId: 'M16:R1', verdict: 'DEVIATION', reason: 'Original implementation finding, not a new external condition.', citeIds: [id],
      productionTrace: { ...versionlessTrace(), version: 1 },
      conditionAssessment: { activation: 'ACTIVE', evidenceKind: 'TARGET_FACTS', reason: 'A supplied input branch does not change the assigned CURRENT_TASK kind.' } };
    const before = structuredClone(current);
    await assert.rejects(submit('submit_review', current), error => {
      assert.equal(error.code, 'REVIEW_ITEM_OWNERSHIP_INVALID'); assert.match(error.message, /\/conditionAssessment/);
      assert(error.message.includes('M16:R1')); assert(error.message.includes('CURRENT_TASK')); assert.match(error.message, /omit/iu); return true;
    });
    assert.deepEqual(current, before);
    const description = tools.get('submit_review').parameters.properties.conditionAssessment.description;
    assert.match(description, /CONDITIONAL/); assert.match(description, /omit/iu);
    const retry = { ...current }; delete retry.conditionAssessment;
    await submit('submit_review', retry);
    const conditional = { activation: 'UNKNOWN', evidenceKind: 'TARGET_FACTS', reason: 'The actual original external trigger remains unproved.' };
    await submit('submit_review', { taskId: 'M16:R2', verdict: 'UNVERIFIED', reason: 'Original conditional uncertainty.', citeIds: [], conditionAssessment: conditional });
    await submit('finish_stop_review', { summary: 'Explicit omission fixed only the rejected current-item field.' });
  });
  const current = handle.result.metricObjectJudgements.find(row => row.objectId === 'M16:R1');
  const conditional = handle.result.metricObjectJudgements.find(row => row.objectId === 'M16:R2');
  assert.equal(current.judgement, 'DEVIATION'); assert.equal(current.conditionAssessment, undefined);
  assert.equal(conditional.judgement, 'UNVERIFIED'); assert.equal(conditional.conditionAssessment.activation, 'UNKNOWN');
  assert.equal(f.input.request.population.metrics.M16[0].applicabilityKind, 'CURRENT_TASK'); await handle.close();
});

for (const mode of ['source-change', 'owner-cancel', 'deadline']) test(`fixed-version program metadata never bypasses ${mode}`, async t => {
  const f = await fixedVersionFixture(t), controller = new AbortController(); f.input.abortSignal = controller.signal;
  let now = Date.now();
  if (mode === 'deadline') { t.mock.method(Date, 'now', () => now); f.input.deadlineAt = now + 20000; }
  await assert.rejects(checkedVersionRun(f, async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit); const actual = await read(f.source);
    if (mode === 'source-change') await fs.writeFile(f.source, 'export const accept = value => 0;\n');
    else if (mode === 'owner-cancel') controller.abort(new Error('fixed-version owner cancel'));
    else now += 20001;
    await submit('submit_review', { taskId: 'M16:R1', verdict: 'PASS', reason: 'Stale or revoked source must not save.',
      citeIds: [actual.details.citation.citeId], productionTrace: versionlessTrace() });
  }), /changed|stale|cancel|deadline|exhausted/iu);
  const reviews = path.join(taskDirectory(f.root, f.task.taskId), 'workspace-reviews');
  for (const directory of await fs.readdir(reviews)) {
    const items = await fs.readdir(path.join(reviews, directory, 'items')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    assert.equal(items.length, 0, 'revoked source scope must not gain a saved PASS from program metadata');
  }
});

test('critical-path Stop plans independent captured process reads within the original raw byte budget', async t => {
  const f = await fixture(t);
  let targetFailure;
  while (f.input.evidence.snapshot.entries.length < 14) f.input.evidence.snapshot.entries.push({ type: 'assistant', message: { content: 'Independent captured original.' } });
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit);
    const checklist = await submit('review_checklist', {}), plan = checklist.processReadPlan;
    try { assert.ok(plan, 'selected checklist has no captured process read plan'); } catch (error) { targetFailure = error; throw error; }
    assert.equal(plan.navigationOnly, true); assert.equal(plan.maxBatchBytes, 32768); assert.equal(plan.maxBatchFiles, 16);
    assert.equal(plan.complete, true); assert(Buffer.byteLength(JSON.stringify(plan)) <= 4096);
    const planned = plan.batches.flatMap(batch => batch.files);
    assert.equal(planned.length, 14); assert(plan.batches.every(batch => batch.bytes <= 32768));
    for (const file of planned) { assert.equal(path.isAbsolute(file), false); await read(file); }

    const current = await read(f.file); await f.result(submit, [current.details.citation.citeId]);
    await submit('finish_stop_review', { summary: 'Original checklist and actual source proof retained.' });
  });
  if (targetFailure) throw targetFailure;
  assert.equal(handle.result.metricObjectJudgements.length, 1); await handle.close();
});

test('critical-path Stop plan truncation preserves inventory recovery and never certifies unread history', async t => {
  const f = await fixture(t); let failure;
  while (f.input.evidence.snapshot.entries.length < 80) f.input.evidence.snapshot.entries.push({ type: 'assistant', message: { content: 'Captured process original.' } });
  const handle = await f.run(async ({ readAll, submit }) => {
    try {
      await readAll(); await f.scope(submit);
      const checklist = await submit('review_checklist', {}), plan = checklist.processReadPlan;
      assert.equal(plan.complete, false); assert.equal(plan.totalFiles, 80); assert(Buffer.byteLength(JSON.stringify(plan)) <= 4096);
      assert.equal(plan.recoverWith.tool, 'source_ls'); assert.equal(plan.recoverWith.arguments.offset, 0);
      assert(plan.batches.flatMap(batch => batch.files).length < plan.totalFiles);
      await f.result(submit, [], 'UNVERIFIED');
      await submit('finish_stop_review', { summary: 'Unread originals remain honestly unverified.' });
    } catch (error) { failure = error; throw error; }
  });
  if (failure) throw failure;
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'UNVERIFIED'); await handle.close();
});

test('one workspace reviewer reads external and linked originals, plans, saves notes and submits a complete checklist without copying source', async t => {
  const f = await fixture(t);
  const external = path.join(path.dirname(f.root), `external-${path.basename(f.root)}.md`);
  await fs.writeFile(external, 'External requirement dependency.\n'); t.after(() => fs.rm(external, { force: true }));
  const externalDir = path.join(path.dirname(f.root), `linked-${path.basename(f.root)}`);
  await fs.mkdir(externalDir); await fs.writeFile(path.join(externalDir, 'linked.md'), 'Linked original requirement.\n');
  t.after(() => fs.rm(externalDir, { recursive: true, force: true }));
  const junction = path.join(f.root, 'reference'); await fs.symlink(externalDir, junction, process.platform === 'win32' ? 'junction' : 'dir');
  const handle = await f.run(async ({ params, brief, tools, readAll, read, submit }) => {
    assert.equal(params.cwd, f.root); assert.equal(params.workspaceDir, f.root);
    await assert.rejects(f.scope(submit), /not fully read/);
    await readAll(); await f.scope(submit);
    await assert.rejects(submit('finish_stop_review', { summary: 'Premature.' }), /incomplete/);
    await submit('review_plan', { steps: [{ text: 'Start with edits, then follow the external contract.', status: 'active' }] });
    await submit('review_notes', { note: 'The original external contract is relevant; this note itself is not proof.' });
    assert.equal((await submit('review_notes', {})).notes.length, 1);
    const changed = await submit('review_changes', {});
    assert(changed.hostEdits.some(edit => edit.path === f.file));
    await read(external); await read(path.join(junction, 'linked.md'));
    const actual = await read(f.file);
    await f.result(submit, [actual.details.citation.citeId]);
    await assert.rejects(f.result(submit, [actual.details.citation.citeId]), /already has/);
    await submit('finish_stop_review', { summary: 'The original checklist is complete.' });
    assert.equal(brief.task.scope, 'workspace-stop');
  });
  assert.equal(f.calls.length, 1);
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
  assert.equal(handle.sourceCitations[0].path, f.file);
  assert.equal(handle.sourceCitations[0].frozen, false);
  assert(handle.reviewEvidence.files.includes(external));
  assert(handle.reviewEvidence.files.includes(path.join(externalDir, 'linked.md')));
  await assert.rejects(fs.stat(path.join(handle.artifacts, 'input', 'project')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(handle.artifacts, 'frozen-source')), { code: 'ENOENT' });
  assert((await fs.readFile(path.join(handle.artifacts, 'review-checkpoint.json'), 'utf8')).includes(f.file.replaceAll('\\', '\\\\')));
  const checkpoint = await loadReviewCheckpoint(path.join(handle.artifacts, 'review-checkpoint.json'));
  assert.equal(checkpoint.sourceMode, 'live');
  assert(checkpoint.files.some(([file]) => file === external));
});

test('combined scope/checklist and final submission preserve original proof and checklist completion', async t => {
  const f = await fixture(t);
  f.input.request.population.metrics.M01.push({ ...f.input.request.population.metrics.M01[0], objectId: 'M01:R2', sourceId: 'R2' });
  let selections = 0;
  f.input.onScope = async () => { selections++; return { verification: { build: { status: 'passed' } } }; };
  const handle = await f.run(async ({ readAll, read, submit }) => {
    const choose = () => submit('review_checklist', { stopClassification: 'TASK_COMPLETE' });
    await assert.rejects(choose(), /not fully read/);
    await readAll();
    const checklist = await choose();
    assert.equal(checklist.items.length, 2); assert.equal(checklist.pending, 2);
    assert.equal(checklist.programEvidenceFiles.length, 1);
    assert(checklist.processFiles.includes(checklist.programEvidenceFiles[0]));

    const actual = await read(f.file), citeIds = [actual.details.citation.citeId];
    const first = await submit('submit_review', { taskId: 'M01:R1', verdict: 'PASS', reason: 'Checked first original obligation.', citeIds, finish: true });
    assert.equal(first.pending, 1); assert.notEqual(first.complete, true);
    assert.deepEqual(first.pendingNavigation.pendingIds, ['M01:R2']);
    assert.equal(first.pendingNavigation.pendingTotal, 1);
    assert.equal(first.pendingNavigation.navigationOnly, true);

    const remaining = await choose();
    assert.equal(selections, 1); assert.equal(remaining.pending, 1);
    assert.deepEqual(remaining.programEvidenceFiles, checklist.programEvidenceFiles);
    assert.equal(remaining.items[0].savedResult.judgement, 'PASS');
    const last = await submit('submit_review', { taskId: 'M01:R2', verdict: 'PASS', reason: 'Checked second original obligation.', citeIds, finish: true });
    assert.equal(last.complete, true); assert.equal(last.pending, 0);
    assert.equal(Object.hasOwn(last, 'pendingNavigation'), false);
  });
  assert.equal(f.calls.length, 1); assert.equal(handle.result.metricObjectJudgements.length, 2);
  assert.equal(handle.collection, undefined);
});

test('receipt navigation excludes saved U/D and automatic rows, includes file quality, and preserves the full result', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0], truth = f.input.evidence.groundTruth;
  const missing = { ...truth.claims[0], claimId: 'R3', revisionId: 'R3@1', text: 'Deliver ./missing.txt.',
    applicabilityKind: 'CURRENT_TASK', expectedFiles: ['./missing.txt'] };
  truth.claims.push({ ...truth.claims[0], claimId: 'R2', revisionId: 'R2@1' }, missing);
  truth.version = 2; truth.digest = sha256(truth.claims);
  await fs.writeFile(f.input.request.groundTruthPath, JSON.stringify(truth));
  f.input.request.population.metrics.M01.push({ ...original, objectId: 'M01:R2', sourceId: 'R2', sourceRevisionId: 'R2@1' });
  f.input.request.population.metrics.M12 = [{ ...original, objectId: 'M12:R3', metricId: 'M12', sourceId: 'R3',
    sourceRevisionId: 'R3@1', description: missing.text, expectedFiles: missing.expectedFiles }];
  f.input.request.fileQualityReviewEnabled = true;
  f.input.request.artifactCandidates = [{ artifactId: 'spec', files: [{ path: 'spec.md', sha256: sha256(await fs.readFile(f.file)) }] }];
  const handle = await checkedVersionRun(f, async ({ brief, readAll, read, submit }) => {
    await readAll(); const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', limit: 20 });
    assert.equal(checklist.items.find(item => item.taskId === 'M12:R3').savedResult.judgement, 'DEVIATION');
    const first = await f.result(submit, [], 'UNVERIFIED'), nav = first.pendingNavigation;
    assert.equal(first.pending, 2); assert.deepEqual(nav.pendingIds, ['M01:R2', 'file:spec.md']);
    assert.equal(nav.taskId, f.task.taskId); assert.equal(nav.reviewTaskId, brief.task.id);
    assert.equal(nav.groundTruthVersion, 2); assert.deepEqual(nav.classification, { stopClassification: 'TASK_COMPLETE', stage: null });
    const actual = await read(f.file);
    const second = await submit('submit_review', { taskId: 'M01:R2', verdict: 'DEVIATION', reason: 'The delivered value is incorrect.', citeIds: [actual.details.citation.citeId] });
    assert.deepEqual(second.pendingNavigation.pendingIds, ['file:spec.md']);
    await assert.rejects(submit('finish_stop_review', { summary: 'File quality is still missing.' }), /incomplete/);
    const last = await submit('submit_review', { taskId: 'file:spec.md', verdict: 'UNVERIFIED', reason: 'Quality is unresolved.', citeIds: [] });
    assert.equal(last.pending, 0); assert.notEqual(last.complete, true);
    assert.deepEqual(last.pendingNavigation.pendingIds, []); assert.equal(last.pendingNavigation.pendingTotal, 0);
    await submit('finish_stop_review', { summary: 'All original U/D and file-quality results are saved.' });
  });
  assert.deepEqual(handle.result.metricObjectJudgements.map(row => [row.objectId, row.judgement]).sort(),
    [['M01:R1', 'UNVERIFIED'], ['M01:R2', 'DEVIATION'], ['M12:R3', 'DEVIATION']]);
  assert.equal(handle.result.fileAssessments[0].status, 'UNVERIFIED'); await handle.close();
});

test('bounded exact pending IDs retain honest omissions and original pagination without leaking another review scope', async t => {
  let previous;
  for (const many of [true, false]) {
    const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
    const ids = many ? ['M01:R1', 'M01:' + '长'.repeat(1300), ...Array.from({ length: 20 }, (_, index) => `M01:remaining-${index}`)] : ['M01:R1'];
    f.input.request.population.metrics.M01 = ids.map(objectId => ({ ...original, objectId }));
    const handle = await checkedVersionRun(f, async ({ brief, readAll, submit }) => {
      await readAll(); await f.scope(submit);
      const receipt = await f.result(submit, [], 'UNVERIFIED'), nav = receipt.pendingNavigation;
      assert.equal(nav.taskId, f.task.taskId); assert.equal(nav.reviewTaskId, brief.task.id);
      assert.equal(nav.pendingTotal, ids.length - 1); assert(nav.pendingIds.length <= 8);
      assert.equal(nav.omittedCount, nav.pendingTotal - nav.pendingIds.length);
      assert(nav.pendingIds.every(id => ids.slice(1).includes(id)));
      assert(Buffer.byteLength(JSON.stringify(nav)) <= 2048); assert(Buffer.byteLength(JSON.stringify(receipt)) <= 8192);
      assert.deepEqual(nav.checklist, { tool: 'review_checklist', arguments: { offset: 0, limit: 20 }, followNextOffset: true });
      if (many) {
        assert.equal(nav.pendingIds.length, 8); assert.equal(nav.omittedCount, 13);
        assert(!nav.pendingIds.includes(ids[1]));
        const page = await submit(nav.checklist.tool, nav.checklist.arguments);
        assert.equal(page.nextOffset, 20);
        const next = await submit('review_checklist', { offset: page.nextOffset, limit: 20 });
        assert.equal(next.nextOffset, null); assert.deepEqual(next.items.map(item => item.taskId), ids.slice(20));
        previous = nav;
      } else {
        assert.notEqual(nav.taskId, previous.taskId); assert.notEqual(nav.reviewTaskId, previous.reviewTaskId);
        assert.deepEqual(nav.pendingIds, []); assert.equal(nav.omittedCount, 0);
      }
      for (const taskId of ids.slice(1)) await submit('submit_review', { taskId, verdict: 'UNVERIFIED', reason: 'Original evidence remains unresolved.', citeIds: [] });
      await submit('finish_stop_review', { summary: 'The full original collection remains unverified.' });
    });
    assert.equal(handle.result.metricObjectJudgements.length, ids.length); await handle.close();
  }
});

test('navigation construction failure preserves successful save and original invalid-final rejection', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics.M01.push({ ...original, objectId: 'M01:R2' });
  let injected = false;
  const handle = await checkedVersionRun(f, async ({ readAll, submit }) => {
    await readAll(); await f.scope(submit);
    const byteLength = Buffer.byteLength;
    try {
      Buffer.byteLength = function (value, ...args) {
        if (typeof value === 'string' && value.includes('"kind":"workspace-stop-pending-v1"')) { injected = true; throw new Error('Navigation-only byte accounting unavailable'); }
        return byteLength(value, ...args);
      };
      assert.deepEqual(await f.result(submit, [], 'UNVERIFIED'), { saved: true, itemId: 'M01:R1', pending: 1 });
    } finally { Buffer.byteLength = byteLength; }
    assert.equal(injected, true);

    assert.equal((await submit('review_checklist', {})).pending, 1);
    const last = await submit('submit_review', { taskId: 'M01:R2', verdict: 'UNVERIFIED', reason: 'Proof remains unresolved.', citeIds: [], finish: true });
    assert.equal(last.complete, true); assert.equal(Object.hasOwn(last, 'pendingNavigation'), false);
  });
  assert(handle.result.metricObjectJudgements.every(row => row.judgement === 'UNVERIFIED')); await handle.close();
});

test('navigation cannot overflow an ordinary successful receipt or truncate its original item ID', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0], longId = 'M01:' + '长'.repeat(2600);
  f.input.request.population.metrics.M01 = [{ ...original, objectId: longId }, original];
  const handle = await checkedVersionRun(f, async ({ readAll, submit }) => {
    await readAll(); await f.scope(submit);
    const receipt = await submit('submit_review', { taskId: longId, verdict: 'UNVERIFIED', reason: 'Original proof remains unresolved.', citeIds: [] });
    assert.deepEqual(receipt, { saved: true, itemId: longId, pending: 1 });
    assert(Buffer.byteLength(JSON.stringify(receipt)) <= 8192);
    const last = await submit('submit_review', { taskId: 'M01:R1', verdict: 'UNVERIFIED', reason: 'Still unresolved.', citeIds: [], finish: true });
    assert.equal(last.complete, true); assert.equal(last.pending, 0);
  });
  assert.equal(handle.result.metricObjectJudgements[0].objectId, longId); await handle.close();
});

test('unknown citation IDs are rejected, notes stay context-only, and honest UNVERIFIED remains available', async t => {
  const f = await fixture(t);
  const handle = await f.run(async ({ readAll, read, submit, params }) => {
    await readAll(); await f.scope(submit);
    const unobserved = await read(f.file, { receipt: false });
    await assert.rejects(f.result(submit, ['unknown-citation'], 'DEVIATION'), /Unknown citation/);
    await submit('review_notes', { note: 'I claim the code passes.' });
    const notes = path.join(path.dirname(JSON.parse(params.prompt).task.basisFiles[0]), '..', 'notes.json');
    const note = await read(notes);
    assert.equal(note.details.contextOnly, true); assert.equal(note.details.citation, undefined);

    await f.result(submit, [], 'UNVERIFIED');
    await submit('finish_stop_review', { summary: 'Evidence is incomplete.' });
  });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'UNVERIFIED');
});

test('a changed read dependency invalidates the review while unrelated edits do not', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run(async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit);
    const actual = await read(f.file);
    await fs.writeFile(path.join(f.root, 'unrelated.md'), 'An unrelated concurrent edit.\n');
    await f.result(submit, [actual.details.citation.citeId]);
    await fs.writeFile(f.file, 'The evidence changed after its item receipt.\n');
    assert.equal((await read(f.file, { contextOnly: true })).details.contextOnly, true);
    await submit('finish_stop_review', { summary: 'A stale claim must not pass.' });
  }), { code: 'BASELINE_INPUT_CHANGED' });
});

test('Git diff and untracked files are available as entry points without creating evidence receipts', async t => {
  const f = await fixture(t);
  execFileSync('git', ['init', '--quiet', f.root], { windowsHide: true });
  execFileSync('git', ['-C', f.root, 'add', 'spec.md'], { windowsHide: true });
  execFileSync('git', ['-C', f.root, '-c', 'user.name=RC Test', '-c', 'user.email=rc@example.invalid', '-c', 'core.hooksPath=NUL', 'commit', '--quiet', '-m', 'fixture'], { windowsHide: true });
  await fs.writeFile(f.file, 'Updated original value.\n');
  await fs.writeFile(path.join(f.root, 'new.md'), 'New untracked delivery.\n');
  const handle = await f.run(async ({ readAll, submit }) => {
    await readAll(); await f.scope(submit);
    const status = await submit('review_changes', {}); assert.match(status.text, /spec\.md/u); assert.match(status.text, /new\.md/u);
    assert.doesNotMatch(status.text, /\.runtime-correction/u, 'Program-owned notes and logs must not crowd the business change hints.');
    const diff = await submit('review_changes', { path: 'spec.md' }); assert.match(diff.text, /\+Updated original value/u);
    assert.equal(diff.navigationOnly, true);
    await f.result(submit, [], 'UNVERIFIED'); await submit('finish_stop_review', { summary: 'Diff alone is not acceptance evidence.' });
  });
  assert.equal(handle.sourceCitations.length, 0);
});

test('Windows Git change hints do not invent edits for unchanged long original paths', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const long = path.join(f.root, ...Array.from({ length: 5 }, (_, index) => `${index}-` + 'original'.repeat(6)), 'long-business.md');
  assert(long.length > 300);
  await fs.mkdir(path.dirname(long), { recursive: true }); await fs.writeFile(long, 'Unchanged original document.\n');
  const git = args => execFileSync('git', ['-c', 'core.longpaths=true', '-C', f.root, ...args], { windowsHide: true });
  execFileSync('git', ['init', '--quiet', f.root], { windowsHide: true });
  git(['config', 'core.longpaths', 'false']);
  git(['add', '--', 'spec.md', long]);
  git(['-c', 'user.name=RC Test', '-c', 'user.email=rc@example.invalid', '-c', 'core.hooksPath=NUL', 'commit', '--quiet', '-m', 'original long path']);
  const handle = await f.run(async ({ readAll, submit }) => {
    await readAll(); await f.scope(submit);
    const status = await submit('review_changes', {});
    assert.doesNotMatch(status.text, /long-business\.md/u, 'An unchanged long path is not a source edit.');
    const diff = await submit('review_changes', { path: long }); assert.equal(diff.text, '');
    await f.result(submit, [], 'UNVERIFIED'); await submit('finish_stop_review', { summary: 'Navigation does not grant citations.' });
  });
  assert.equal(handle.sourceCitations.length, 0);
});

test('native batch edits and patch contents remain accessible as paged investigation hints', async t => {
  const f = await fixture(t);
  f.input.evidence.snapshot.entries.push({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'native-edit', name: 'edit', input: { path: f.file,
      edits: Array.from({ length: 12 }, (_, index) => ({ oldText: `old ${index}`, newText: `new ${index}` })) } },
    { type: 'tool_use', id: 'native-patch', name: 'apply_patch', input: { input: '*** Begin Patch\n*** Update File: spec.md\n@@\n-before\n+patched value\n*** End Patch'.replaceAll('\n', '\r\n') } },
  ] } });
  const handle = await f.run(async ({ readAll, submit }) => {
    await readAll(); await f.scope(submit);
    const first = await submit('review_changes', {});
    assert.equal(first.navigationOnly, true); assert.equal(first.hostEditCount, 14); assert.equal(first.nextEditOffset, 10);
    const last = await submit('review_changes', { editOffset: first.nextEditOffset });
    assert.equal(last.nextEditOffset, null);
    const edits = [...first.hostEdits, ...last.hostEdits];
    assert.deepEqual(edits.filter(edit => edit.toolCallId === 'native-edit').map(edit => [edit.editIndex, edit.before, edit.after]),
      Array.from({ length: 12 }, (_, index) => [index, `old ${index}`, `new ${index}`]));
    assert(edits.every(edit => edit.path === f.file && edit.processFiles.length > 0));
    assert.match(edits.find(edit => edit.toolCallId === 'native-patch').patch, /\+patched value/u);
    assert.equal(edits[0].before, 'before'); assert.equal(edits[0].after, 'after');
    await f.result(submit, [], 'UNVERIFIED'); await submit('finish_stop_review', { summary: 'Edit hints do not establish acceptance.' });
  });
  assert.equal(handle.sourceCitations.length, 0);
});

test('incomplete review preserves checked items across one continuation and never claims the remaining checklist passed', async t => {
  const f = await fixture(t);
  f.input.request.population.metrics.M01.push({ ...f.input.request.population.metrics.M01[0], objectId: 'M01:R2', sourceId: 'R2' });
  const handle = await f.run(async ({ brief, readAll, read, submit }) => {
    if (brief.attempt === 1) {
      await readAll(); await f.scope(submit);
      const actual = await read(f.file); await f.result(submit, [actual.details.citation.citeId]);
      await submit('review_notes', { note: 'One item is saved, another still needs investigation.' });
    } else {
      const state = await submit('review_checklist', {});
      assert.equal(state.pending, 1); assert.equal(state.items[0].savedResult.judgement, 'PASS');
      assert.equal((await submit('review_notes', {})).notes.length, 1);
    }
  });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].sessionId, f.calls[1].sessionId);
  assert.equal(handle.collection.complete, false);
  assert.equal(handle.result.metricObjectJudgements.length, 1);
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
});

test('workspace discovery provides navigation while directory contents change', async t => {
  const f = await fixture(t);
  const handle = await f.run(async ({ readAll, read, submit, tools }) => {
    await readAll(); await f.scope(submit);
    const search = async pattern => {
      const result = await tools.get('source_find').execute(crypto.randomUUID(), { path: f.root, pattern });
      return JSON.parse(result.content[0].text);
    };
    const first = await search('new-writer.mjs');
    assert.equal(first.navigationOnly, true);
    assert.deepEqual(first.hits, []);
    const original = await read(f.file);
    const newFile = path.join(f.root, 'new-writer.mjs');
    await fs.writeFile(newFile, 'export const value = 0;\n');
    assert.deepEqual((await search('new-writer.mjs')).hits, [newFile]);
    await f.result(submit, [original.details.citation.citeId]);
    await submit('finish_stop_review', { summary: 'The delivered value was read directly.' });
  });
  assert.equal(handle.reviewCompleted, true);
  assert(!handle.reviewEvidence.files.includes(f.root));
  assert.equal(await matchesEvidence(handle.reviewEvidence), true);
});

test('external navigation tolerates directory churn and tracks explicit evidence reads', async t => {
  for (const [name, runtimeOutput, changeEvidence] of [
    ['new runtime sibling', true, false],
    ['changed external evidence', true, true],
    ['changed ordinary external inventory', false, false],
  ]) await t.test(name, async t => {
    const f = await fixture(t);
    const shared = path.join(path.dirname(f.root), 'shared-' + path.basename(f.root));
    const runtime = path.join(shared, 'runtime'), reference = path.join(shared, 'reference.md');
    const diagnostic = path.join(shared, 'progress.log');
    await fs.mkdir(runtime, { recursive: true });
    t.after(() => fs.rm(shared, { recursive: true, force: true }));
    await fs.writeFile(reference, 'Original external dependency.\n');
    await fs.writeFile(diagnostic, 'Runtime dependency progress.\n');
    if (runtimeOutput) f.input.excludedEvidencePaths = [runtime];
    const run = f.run(async ({ readAll, read, submit, tools }) => {
      await readAll(); await f.scope(submit);
      await tools.get('source_ls').execute(crypto.randomUUID(), { path: shared });
      await tools.get('source_grep').execute(crypto.randomUUID(), { path: shared, pattern: 'dependency', includeGenerated: true });
      const external = await read(reference);
      assert.notEqual(external.details.contextOnly, true);
      const actual = await read(f.file);
      await fs.writeFile(path.join(shared, 'new-output.json'), '{}\n');
      await fs.appendFile(diagnostic, 'A new observation arrived.\n');
      if (changeEvidence) await fs.writeFile(reference, 'Changed external dependency.\n');
      await f.result(submit, [actual.details.citation.citeId]);
      await submit('finish_stop_review', { summary: 'Current source and original dependencies checked.' });
    });
    if (changeEvidence) await assert.rejects(run, { code: 'BASELINE_INPUT_CHANGED' });
    else {
      const handle = await run;
      assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
      assert(!handle.reviewEvidence.files.includes(diagnostic));
      assert(handle.reviewEvidence.files.includes(reference));
      assert.equal(await matchesEvidence(handle.reviewEvidence), true);
    }
  });
});

test('context-only reads tolerate changing logs and grant no required-basis coverage', async t => {
  const f = await fixture(t);
  const log = path.join(f.root, 'volatile.log');
  await fs.writeFile(log, 'Background progress.\n');
  const handle = await f.run(async ({ brief, readAll, read, submit }) => {
    for (const file of [...brief.task.basisFiles, log]) {
      const page = await read(file, { contextOnly: true });
      assert.equal(page.details.contextOnly, true);
      assert.equal(page.details.citation, undefined);
      assert.match(page.content[0].text, /^\[RC context only\]/u);
    }
    await assert.rejects(f.scope(submit), { code: 'TASK_BASIS_UNREAD' });
    await readAll(); await f.scope(submit);
    const actual = await read(f.file);
    await fs.appendFile(log, 'Another update.\n');
    await f.result(submit, [actual.details.citation.citeId]);
    await submit('finish_stop_review', { summary: 'The delivered value was read directly.' });
  });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
  assert(!handle.reviewEvidence.files.includes(log));
  assert(!Object.hasOwn(handle.reviewEvidence.readPaths, log));
  assert.equal(await matchesEvidence(handle.reviewEvidence), true);
});

test('one session reuses source reads across implementation obligations while retaining M16 tracing', async t => {
  const f = await fixture(t), source = path.join(f.root, 'app.mjs'), testFile = path.join(f.root, 'app.test.mjs');
  await fs.writeFile(source, 'export const accept = value => value;\n'); await fs.writeFile(testFile, 'assert.equal(accept(1), 1);\n');
  const original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics = Object.fromEntries(['M09', 'M12', 'M16'].map(id => [id, [{ ...original, objectId: `${id}:R1`, metricId: id, verificationTarget: 'IMPLEMENTATION' }]]));
  f.input.evidence.snapshot.entries.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'verify', name: 'Bash', input: { command: 'node --test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'verify', content: 'Exit code 0; verification passed.' }] } });
  const handle = await f.run(async ({ brief, readAll, read, submit, tools }) => {
    assert.equal(brief.task.evidencePriority, 'CURRENT_SOURCE');
    assert.deepEqual(brief.task.processFiles, []);
    await readAll(); const scope = await f.scope(submit);
    assert.equal(scope.processNavigationOmitted, true);
    assert.deepEqual(scope.processFiles, []);
    const sourceChecklist = await submit('review_checklist', {});
    assert.equal(sourceChecklist.total, 3);
    assert.equal(sourceChecklist.processEvidence, undefined);
    assert.equal(sourceChecklist.processReadPlan, undefined);
    assert(sourceChecklist.items.every(item => item.proofOwners.length === 1 && item.proofOwners[0] === 'SOURCE'));
    assert.deepEqual(tools.get('submit_review').parameters.properties.productionTrace.required,
      ['entryPoint', 'actualInput', 'producerToConsumer', 'stateful', 'statelessReason', 'stateTargets', 'targetRelations']);
    const sourceRead = await read(source), testRead = await read(testFile), id = sourceRead.details.citation.citeId;
    const save = (metricId, ids, extra = {}) => submit('submit_review', { taskId: `${metricId}:R1`, verdict: 'PASS', reason: 'The original value flows directly to the production result.', citeIds: ids, ...extra });


    await assert.rejects(save('M16', [id], { productionTrace: { version: 1, entryPoint: 'accept(value)', actualInput: 'Caller supplied value',
      producerToConsumer: 'The input flows directly to the return.', stateful: false, statelessReason: 'No state.', stateTargets: [] } }), /targetRelations/);

    await save('M09', [id]);
    await save('M16', [id], { productionTrace: { version: 1, entryPoint: 'accept(value)', actualInput: 'Caller supplied value',
      producerToConsumer: 'The input parameter flows unchanged to the arrow return.', stateful: false,
      statelessReason: 'This production function has no state reads or writes.', stateTargets: [], targetRelations: [] } });
    const restored = await submit('review_checklist', { includeProcessEvidence: true });
    assert.equal(restored.processReadPlan.navigationOnly, true);
    assert.equal(restored.total, sourceChecklist.total);
    assert.equal(restored.pending, 1);
    assert.equal(restored.processEvidence.executionResultFileCount, 1);
    const restoredScope = await submit('review_scope', { stopClassification: 'TASK_COMPLETE', summary: 'Recover the same scope for a process-evidence investigation.', includeProcessEvidence: true });
    assert.equal(restoredScope.reused, true);
    assert.deepEqual(restoredScope.processFiles, restored.processFiles);
    await read(restored.processFiles.find(file => file.endsWith('000002-0000.txt')));
    const process = await read(restored.processFiles.find(file => file.endsWith('000003-0000.txt')));

    await save('M12', [id]);
    await submit('finish_stop_review', { summary: 'All three original items have separate checked receipts.' });
  });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(handle.result.metricObjectJudgements.map(row => row.objectId).sort(), ['M09:R1', 'M12:R1', 'M16:R1']);
  assert.equal(handle.sourceCitations.filter(citation => citation.path === source).length, 3);
  assert.equal(handle.proofs['M16:R1'].sourceCiteIds.length, 1);
});

test('missing execution records remain visible for a reviewer to record unresolved execution', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics = { M12: [{ ...original, objectId: 'M12:R1', metricId: 'M12', verificationTarget: 'PROCESS' }] };
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); const scope = await f.scope(submit), process = await read(scope.processFiles[0]);
    const checklist = await submit('review_checklist', {});
    assert.deepEqual(checklist.items[0].executionProof, { forVerdicts: ['PASS', 'DEVIATION'], availableResultFileCount: 0 });
    assert.equal(checklist.processEvidence.navigationOnly, true);
    assert.equal(checklist.processEvidence.executionResultFileCount, 0);


    await submit('submit_review', { taskId: 'M12:R1', verdict: 'UNVERIFIED', reason: 'No attributed execution result is available.', citeIds: [] });
    await submit('finish_stop_review', { summary: 'Execution remains unverified.' });
  });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'UNVERIFIED'); assert.deepEqual(handle.result.findings, []);
});

test('source-bound implementation PASS stays pending until the reviewer checks its original condition', async t => {
  const f = await fixture(t);
  const text = 'A failed service operation can return an error or throw.\nRead the authoritative state after either outcome.\n';
  const original = { ref: 'transcript:U1', text, sha256: sha256(text) };
  f.input.evidence.originalRequirements = { userMessages: [original], projectFiles: [], materials: [], referencedFiles: [], digest: sha256([original.sha256]) };
  f.input.request.population = { metrics: {} };
  const handle = await f.run(async ({ brief, readAll, submit }) => {
    await readAll();
    const source = brief.task.basisFiles.find(file => path.basename(file).startsWith('user-original-'));
    await submit('set_original_checklist', { items: [{ path: source, lineStart: 2, lineEnd: 2,
      metricId: 'M16', verificationTarget: 'IMPLEMENTATION', text: 'Read the authoritative state after either outcome.' }] });
    const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
    const object = checklist.items.find(item => item.metricId === 'M16');
    const pass = { taskId: object.taskId, verdict: 'PASS', reason: 'The state is read after the operation returns.' };
    const check = await submit('submit_review', pass);
    assert.equal(check.saved, false);
    assert.match(check.originalContext, /return an error or throw/u);
    assert.match(check.instruction, /separate outcome/u);
    const pending = await submit('review_checklist', {});
    assert.equal(pending.items.find(item => item.taskId === object.taskId).savedResult, null);
    const receipt = await submit('submit_review', { ...pass, verdict: 'UNVERIFIED',
      reason: 'The state reload on a thrown exception could not be verified.' });
    assert.equal(receipt.saved, true);
    await submit('finish_stop_review', { summary: 'The exception path remains open.' });
  });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'UNVERIFIED');
  await handle.close();
});

test('a mixed checklist keeps direct late invocation/result navigation without granting proof from the guide', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics = { M12: [{ ...original, objectId: 'M12:R1', metricId: 'M12', verificationTarget: 'PROCESS' }] };
  f.input.request.population.metrics.M16 = [{ ...original, objectId: 'M16:R1', metricId: 'M16', verificationTarget: 'IMPLEMENTATION' }];
  f.input.evidence.snapshot.entries.push(...Array.from({ length: 25 }, (_, index) => ({ type: 'assistant', message: { content: `Earlier observation ${index}.` } })),
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'late-run', name: 'Bash', input: { command: 'node --test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'late-run', content: 'Exit code 0; tests passed.' }] } });
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE' });
    assert.equal(checklist.total, 2);
    assert.deepEqual(checklist.items.map(item => item.taskId), ['M16:R1', 'M12:R1']);
    assert.notEqual(checklist.processNavigationOmitted, true);
    assert.equal(checklist.processEvidence.executionResultFileCount, 1);
    assert.match(checklist.processEvidence.instruction, /search processDirectory with source_grep/u);
    const sample = checklist.processEvidence.executionSamples[0];
    assert(!checklist.processFiles.includes(sample.resultFile), 'The execution lies beyond the first navigation page.');
    assert.equal(sample.invocationFileCount, 1); assert.equal(sample.invocationFiles.length, 1);
    const save = citeIds => submit('submit_review', { taskId: 'M12:R1', verdict: 'PASS', reason: 'The matching original invocation and successful result were read.', citeIds, finish: true });

    await submit('submit_review', { taskId: 'M16:R1', verdict: 'UNVERIFIED', reason: 'Current implementation evidence is missing.', citeIds: [] });
    const result = await read(sample.resultFile);
    await read(sample.invocationFiles[0]);
    await save([result.details.citation.citeId]);
  });
  assert.equal(f.calls.length, 1);
  assert.equal(handle.result.metricObjectJudgements.find(row => row.objectId === 'M12:R1').judgement, 'PASS');
  assert.equal(handle.result.metricObjectJudgements.find(row => row.objectId === 'M16:R1').judgement, 'UNVERIFIED');
});

test('process verification accepts an acknowledged current command result without a build manifest', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
  f.input.request.population.metrics = { M13: [
    { ...original, objectId: 'M13:validation', metricId: 'M13', verificationTarget: 'PROCESS' },
    { ...original, objectId: 'M13:tests', metricId: 'M13', verificationTarget: 'PROCESS' },
  ] };
  const call = (id, command) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const result = (id, content, is_error = false) => ({ type: 'user', isMeta: true,
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
  f.input.evidence.snapshot.entries.push(
    call('earlier', 'check-project'), result('earlier', 'Validation succeeded in the earlier task.'),
    { type: 'user', message: { content: 'After updating the configuration, run validation and tests again.' } },
    call('failed', 'run-tests'), result('failed', 'The test command failed.', true),
    call('tests', 'run-tests'), result('tests', 'All tests passed.'),
    call('validation', 'check-project'), result('validation', '{"valid":true}'),
  );
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll();
    const { processEvidence, processFiles } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE' });
    const [validation, tests, failed] = processEvidence.executionSamples;
    const sampleCite = async sample => {
      await read(sample.invocationFiles[0]);
      return (await read(sample.resultFile)).details.citation.citeId;
    };
    const save = (taskId, citeId, finish = false) => submit('submit_review', { taskId,
      verdict: 'PASS', reason: 'The original command and its result establish this verification.', citeIds: [citeId], finish });
    const earlierEntries = await Promise.all(processFiles.map(async file => ({ file, text: await fs.readFile(file, 'utf8') })));
    const earlierInvocation = earlierEntries.find(({ text }) => text.includes('"id":"earlier"'));
    const earlierReceipt = earlierEntries.find(({ text }) => text.includes('"tool_use_id":"earlier"'));
    await read(earlierInvocation.file);
    const old = await save('M13:validation', (await read(earlierReceipt.file)).details.citation.citeId);
    assert.equal(old.code, 'EXECUTION_PROOF_REQUIRED');
    assert(old.executionSamples.some(sample => sample.resultFile === validation.resultFile));
    assert.equal((await save('M13:tests', await sampleCite(failed))).code, 'EXECUTION_PROOF_REQUIRED');
    await assert.rejects(submit('submit_review', { taskId: 'M13:tests', verdict: 'PASS',
      reason: 'The original invocation and result establish the verification.',
      citations: [{ path: tests.resultFile + ' execution record', start: 1, end: 1 }] }), { code: 'TASK_CITATION_INVALID' });
    assert.equal((await save('M13:validation', await sampleCite(validation))).saved, true);
    assert.equal((await save('M13:tests', await sampleCite(tests), true)).complete, true);
  });
  assert.deepEqual(handle.result.metricObjectJudgements.map(row => row.judgement), ['PASS', 'PASS']);
  assert.deepEqual(handle.result.citationDiagnostics.events.map(({ action }) => action), ['REPAIR_REQUESTED', 'CORRECTED']);
  await handle.close();
});

test('large Stop checklist responses page by serialized size and preserve the full item', async t => {
  const f = await fixture(t), original = f.input.request.population.metrics.M01[0];
  const items = Array.from({ length: 17 }, (_, i) => ({ ...original, objectId: 'M01:rule-' + i,
    description: `Check rule ${i}: ` + '原有行为应保留。'.repeat(i === 8 ? 1400 : 90) }));
  f.input.request.population.metrics = { M01: items };
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll();
    const seen = [];
    let offset = 0;
    let spilled = false;
    while (offset !== null) {
      const page = await submit('review_checklist', { offset, limit: 20,
        ...(offset === 0 ? { stopClassification: 'TASK_COMPLETE' } : {}) });
      assert(Buffer.byteLength(JSON.stringify(page)) <= 16 * 1024);
      assert(page.items.length > 0 && page.items.length < items.length);
      assert.equal(page.nextOffset, offset + page.items.length < items.length ? offset + page.items.length : null);
      for (const item of page.items) {
        seen.push(item.taskId);
        if (item.itemFiles) {
          for (const file of item.itemFiles) await read(file);
          const full = JSON.parse((await Promise.all(item.itemFiles.map(file => fs.readFile(file, 'utf8')))).join(''));
          assert.equal(full.taskId, item.taskId);
          assert.equal(full.description, items.find(entry => entry.objectId === item.taskId).description);
          spilled = true;
        }
        await submit('submit_review', { taskId: item.taskId, verdict: 'UNVERIFIED', reason: 'Only the checklist navigation is under test.' });
      }
      offset = page.nextOffset;
    }
    assert.deepEqual(seen, items.map(item => item.objectId));
    assert.equal(spilled, true);
    await submit('finish_stop_review', { summary: 'All original items were presented.' });
  });
  assert.equal(handle.result.metricObjectJudgements.length, items.length);
  await handle.close();
});

test('optional file quality shares the session and requires the actual declared delivery bytes', async t => {
  const f = await fixture(t), other = path.join(f.root, 'other.md'); await fs.writeFile(other, 'An unrelated file.\n');
  f.input.request.fileQualityReviewEnabled = true;
  f.input.request.artifactCandidates = [{ artifactId: 'spec', files: [{ path: 'spec.md', sha256: sha256(await fs.readFile(f.file)) }] }];
  f.input.request.workflowArtifacts = [{ name: 'spec', stage: 'design', metrics: ['M01'] }];
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); await submit('review_scope', { stopClassification: 'STAGE_COMPLETE', stage: 'design', summary: 'The design delivery is complete.' });
    const unrelated = await read(other);
    const quality = ids => submit('submit_review', { taskId: 'file:spec.md', verdict: 'PASS', reason: 'The declared document content is correct.', citeIds: ids });
    await assert.rejects(quality([unrelated.details.citation.citeId]), /actual current delivery/);
    const actual = await read(f.file); await quality([actual.details.citation.citeId]); await f.result(submit, [actual.details.citation.citeId]);
    await submit('finish_stop_review', { summary: 'Metric and file quality have independent receipts.' });
  });
  assert.equal(f.calls.length, 1); assert.equal(handle.result.fileAssessments[0].status, 'PASS');
});

test('cancellation rejects late submissions and cannot return a partial success', async t => {
  const f = await fixture(t), controller = new AbortController();
  await assert.rejects(f.run(async ({ readAll, read, submit }) => {
    await readAll(); await f.scope(submit); const actual = await read(f.file);
    controller.abort(new Error('The business input was replaced.'));
    await assert.rejects(f.result(submit, [actual.details.citation.citeId]));
  }, { abortSignal: controller.signal }));
});

test('M08 exposes original Skill conditions and dependencies within the same review session', async t => {
  const f = await fixture(t), skillId = 'verify-original', sourceRoot = path.join(f.root, 'skills', skillId);
  await fs.mkdir(path.join(sourceRoot, 'references'), { recursive: true });
  await fs.writeFile(path.join(sourceRoot, 'SKILL.md'), '# Original Skill\nRun verification before completion. Preserve the original input; see references/conditions.md.\n');
  await fs.writeFile(path.join(sourceRoot, 'references/conditions.md'), 'The original input must remain unchanged even if optional configuration is absent.\n');
  const source = await scanSkillDirectory(sourceRoot);
  const saved = await persistSkillGroundTruth({ projectRoot: f.root, taskId: f.task.taskId, skillId, skillDigest: source.digest,
    constraints: [{ constraintId: 'verify', statement: 'Run verification before completion.', modality: 'MUST', kind: 'STEP', sourceRef: 'SKILL.md#L2', dependsOn: ['preserve'] },
      { constraintId: 'preserve', statement: 'Preserve the original input.', modality: 'MUST', kind: 'CONDITION', sourceRef: 'references/conditions.md#L1' }], taskOverlays: [] });
  f.input.request.population.metrics = { M08: saved.document.constraints.map(constraint => ({ objectId: `M08:${skillId}:${constraint.constraintId}`, metricId: 'M08',
    sourceId: `${skillId}:${constraint.constraintId}`, sourceRevisionId: `${skillId}@${saved.document.version}`, description: constraint.statement,
    skillId, authority: 'MATERIAL_DERIVED', hard: true, verificationTarget: 'PROCESS' })) };
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); const scope = await f.scope(submit), process = await read(scope.processFiles[0]);
    const save = item => submit('submit_review', { taskId: item.objectId, verdict: 'PASS', reason: 'Original conditions and attributed process evidence were checked.', citeIds: [process.details.citation.citeId] });
    const checklist = await submit('review_checklist', {});

    const readFiles = new Set();
    for (const item of checklist.items) for (const file of item.originalSkillBasis.requiredFiles) if (!readFiles.has(file)) { await read(file); readFiles.add(file); }
    assert(readFiles.has(path.join(sourceRoot, 'SKILL.md'))); assert(readFiles.has(path.join(sourceRoot, 'references/conditions.md')));
    for (const item of checklist.items) await save(item);
    await submit('finish_stop_review', { summary: 'Both original Skill obligations were separately checked in one session.' });
  });
  assert.equal(f.calls.length, 1); assert.equal(handle.result.metricObjectJudgements.length, 2);
});

test('M08 workspace Stop reads the exact adopted duplicate source instead of a higher-priority short name', async t => {
  const f = await fixture(t), skillId = 'duplicate-skill', workspace = path.join(f.root, 'skills', skillId);
  const extra = path.join(f.root, 'extra-skills'), selected = path.join(extra, skillId);
  await fs.mkdir(workspace, { recursive: true }); await fs.mkdir(selected, { recursive: true });
  await fs.writeFile(path.join(workspace, 'SKILL.md'), 'Follow the different workspace instructions.\n');
  await fs.writeFile(path.join(selected, 'SKILL.md'), 'Verify the selected original delivery.\n');
  const file = await fs.realpath(path.join(selected, 'SKILL.md'));
  const sourceIdentity = { path: file, sha256: sha256(await fs.readFile(file)) };
  const source = await scanSkillDirectory(selected, { sourceIdentity });
  const graph = bindSkillGraph(skillGraphCandidate(source), source);
  const saved = await persistSkillGroundTruth({ projectRoot: f.root, taskId: f.task.taskId, skillId,
    skillDigest: source.digest, ...graph });
  const population = await buildMetricPopulation({ projectRoot: f.root, taskId: f.task.taskId,
    groundTruth: { version: 0, claims: [] }, skillDocuments: [saved.document] });
  assert(population.metrics.M08.length);
  f.input.request.population.metrics = { M08: population.metrics.M08 };
  f.input.skillRoots = [extra]; f.input.hostAdapter = openclawHost;
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); const scope = await f.scope(submit), process = await read(scope.processFiles[0]);
    const checklist = await submit('review_checklist', {}), disclosed = new Set();
    for (const item of checklist.items) {
      assert.equal(item.originalSkillBasis.error, undefined);
      assert(item.originalSkillBasis.requiredFiles.includes(file));
      assert.equal(item.originalSkillBasis.requiredFiles.includes(path.join(workspace, 'SKILL.md')), false);
      for (const path of item.originalSkillBasis.requiredFiles) if (!disclosed.has(path)) { await read(path); disclosed.add(path); }
      await submit('submit_review', { taskId: item.objectId, verdict: 'PASS',
        reason: 'The exact selected original and its attributed execution were checked.', citeIds: [process.details.citation.citeId] });
    }
    await submit('finish_stop_review', { summary: 'The selected original stayed bound through M08 Stop.' });
  });
  assert.equal(handle.result.metricObjectJudgements.length, population.metrics.M08.length);
  await handle.close();
});

test('mixed Skill applicability, missing execution and real implementation keep independent verdicts and the full denominator', async t => {
  const f = await fixture(t), source = path.join(f.root, 'app.mjs');
  await fs.writeFile(source, 'export const accept = value => value + 1;\n');
  const claims = [
    { claimId: 'R1', text: 'Allowed inputs for accept(value) are finite numbers only; non-number inputs are outside scope. Return each allowed input plus one without state.', verificationTarget: 'IMPLEMENTATION' },
    { claimId: 'R2', text: 'Actually run node --test before completion, independently of Skill applicability.', verificationTarget: 'PROCESS' },
  ].map(claim => ({ ...claim, revisionId: `${claim.claimId}@1`, category: 'requirements', status: 'ACTIVE', severity: 'HARD', authority: 'USER_EXPLICIT', applicabilityKind: 'CURRENT_TASK' }));
  const truth = { version: 1, digest: sha256(claims), claims };
  f.input.evidence.groundTruth = truth;
  await fs.writeFile(f.input.request.groundTruthPath, JSON.stringify(truth));
  f.input.evidence.snapshot.entries = [{ type: 'user', message: { content: claims.map(claim => claim.text).join('\n') } },
    { type: 'assistant', message: { content: 'The implementation and verification are complete.' } }];
  const external = path.join(path.dirname(f.root), `skills-${path.basename(f.root)}`);
  t.after(() => fs.rm(external, { recursive: true, force: true }));
  f.input.skillRoots = [external];
  const skill = await prepareMixedSkillEvaluation({ projectRoot: f.root, taskId: f.task.taskId, skillRoots: [external] });
  const population = await buildMetricPopulation({ projectRoot: f.root, taskId: f.task.taskId, groundTruth: truth, skillDocuments: [skill] });
  f.input.request.population = { ...population, metrics: Object.fromEntries(Object.entries(population.metrics).filter(([id]) => ['M08', 'M12', 'M16'].includes(id))) };
  const conditionAssessment = { activation: 'INACTIVE_AT_CURRENT_BOUNDARY', evidenceKind: 'PROCESS_EVENT',
    reason: 'The complete original user input establishes a numeric-only task outside the array branch.' };
  assert.deepEqual(Object.values(f.input.request.population.metrics).flat().map(item => item.objectId).sort(), Object.keys(MIXED_SKILL_EXPECTED).sort());
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll(); const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE' });
    assert.equal(checklist.total, 4); assert.equal(checklist.pending, 4);
    const skillItem = checklist.items.find(item => item.metricId === 'M08');
    assert.deepEqual(skillItem.proofOwners, ['PROCESS']);
    assert.deepEqual(checklist.items.find(item => item.metricId === 'M16').proofOwners, ['SOURCE']);
    assert.deepEqual(checklist.items.find(item => item.objectId === 'M12:R1').proofOwners, ['SOURCE']);
    assert.deepEqual(checklist.items.find(item => item.objectId === 'M12:R2').proofOwners, ['PROCESS']);
    assert.equal(checklist.processEvidence.originalUserFiles[0], checklist.processFiles[0]);
    assert.equal(checklist.processEvidence.originalUserFileCount, 1);
    const process = await read(checklist.processFiles[0]), processId = process.details.citation.citeId;

    for (const file of skillItem.originalSkillBasis.requiredFiles) await read(file);
    assert(skillItem.originalSkillBasis.requiredFiles.some(file => file.endsWith(`${path.sep}conditions.md`)), 'The dependent MAY condition remains mandatory source for the MUST step.');
    const actual = await read(source);

    assert.equal((await submit('review_checklist', {})).pending, 4, 'Hints and rejected submissions cannot auto-fill the checklist.');
    await submit('submit_review', { taskId: skillItem.objectId, verdict: 'NOT_APPLICABLE',
      reason: 'The original numeric-only task does not activate the array-only Skill step; the separate user execution request remains mandatory.', citeIds: [processId], conditionAssessment });
    await submit('submit_review', { taskId: 'M12:R1', verdict: 'PASS', reason: 'The explicitly required implementation increments its numeric input without state.', citeIds: [actual.details.citation.citeId] });
    await submit('submit_review', { taskId: 'M12:R2', verdict: 'UNVERIFIED',
      reason: 'No attributable invocation and execution result establish the requested node --test run.', citeIds: [] });
    await submit('submit_review', { taskId: 'M16:R1', verdict: 'PASS', reason: 'The exported numeric input flows through value + 1 directly to its caller without shared state.',
      citeIds: [actual.details.citation.citeId], productionTrace: { version: 1, entryPoint: 'Exported accept(value)', actualInput: 'Numeric caller input',
        producerToConsumer: 'The numeric input is incremented and returned directly to the importing caller.', stateful: false,
        statelessReason: 'The complete module contains only a pure expression and no state reads or writes.', stateTargets: [], targetRelations: [] }, finish: true });
  });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(Object.fromEntries(handle.result.metricObjectJudgements.map(row => [row.objectId, row.judgement])), MIXED_SKILL_EXPECTED);
});

test('reading or searching mutable RC notes and logs neither grants proof nor invalidates original business evidence', async t => {
  const f = await fixture(t);
  const handle = await f.run(async ({ readAll, read, submit, tools, brief }) => {
    await readAll(); await f.scope(submit);
    const directory = path.dirname(path.dirname(brief.task.basisFiles[0])), log = path.join(directory, 'runtime-log.json');
    await fs.writeFile(log, 'This mutable RC log is only context.\n');
    await tools.get('source_grep').execute(crypto.randomUUID(), { path: directory, pattern: 'context', includeGenerated: true });
    const page = await read(log); assert.equal(page.details.contextOnly, true);
    await fs.appendFile(log, 'Another diagnostic arrived.\n');
    const original = await read(f.file); await f.result(submit, [original.details.citation.citeId]);
    await submit('finish_stop_review', { summary: 'Only original business evidence determines this result.' });
  });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
  assert(handle.reviewEvidence.files.every(file => !/runtime-log|observations\.jsonl|review-checkpoint|history-index/u.test(file)));
});

test('scope recovery is idempotent and rejects irrelevant stage text', async t => {
  const f = await fixture(t); let callbacks = 0;
  f.input.onScope = async () => { callbacks++; return null; };
  f.input.request.fixedStopClassification = { stopClassification: 'TASK_COMPLETE', stage: null };
  const handle = await f.run(async ({ readAll, submit }) => {
    await readAll();
    await assert.rejects(submit('review_scope', { stopClassification: 'TASK_COMPLETE', stage: 'implementation', summary: 'Completion.' }), /Only STAGE_COMPLETE/);
    const scope = await submit('review_scope', { stopClassification: 'TASK_COMPLETE', summary: 'Completion.' });
    assert.equal(scope.stage, null);
    const repeated = await f.scope(submit); assert.equal(repeated.reused, true);
    await assert.rejects(submit('review_scope', { stopClassification: 'INTERMEDIATE', summary: 'Changed scope.' }), /already fixed/);
    await f.result(submit, [], 'UNVERIFIED'); await submit('finish_stop_review', { summary: 'Unverified item saved.' });
  });
  assert.equal(callbacks, 1); assert.equal(handle.result.stopClassification, 'TASK_COMPLETE');
});

const frameBasis = {
  guidance: [{ id: 'G1', statement: 'Keep the public transform signature.', contractCell: 'owner_signature',
    evidence: [{ path: 'app.mjs', startLine: 1, endLine: 1 }], confidence: 0.95 }],
  scenarios: ['S1', 'S2', 'S3'].map(id => ({ id, kind: 'requirement', quote: 'Return the input plus one.',
    given: 'input is a number', when: 'transform is called', then: 'return the input plus one', confidence: 0.9 })),
};
const unverifiedFrame = () => [...frameBasis.guidance, ...frameBasis.scenarios].map(({ id }) =>
  ({ id, disposition: 'UNVERIFIED', reason: 'Could not independently verify the advisory item.' }));
const reproductionText = `For each deviation above:
1. First reproduce it with a minimal public check (an existing test, a command, or a throwaway script in the system temp directory that you delete afterwards) and confirm that it fails.
2. After the fix, rerun the same check and confirm that it passes; also run one nearby existing-behavior check to confirm that nothing else broke.
3. If you cannot reproduce it, explain why and do not change unrelated code just to pass the review.`;
const chineseReproduction = `处理上面每个偏差时：
1. 先用一个最小的公开检查复现它（现有测试、命令，或放在系统临时目录、用完即删的临时脚本），确认它确实失败。
2. 修改后再运行同一个检查，确认通过；再运行一个相邻的已有行为检查，确认原有行为没有被破坏。
3. 如果无法复现，说明原因，不要为了通过评审而改动无关代码。`;

async function frameStopCase(t, { enabled = true, inject = false, review = true, stored = 'matching', deviation = false, locale = 'en', openClaw = true,
  basis = frameBasis, checks = null, checkSources = {}, metricIds = ['M16'], deviationOnly = true,
  userText = 'Implement transform.\nReturn the input plus one.', processEntries = [], effectiveToolPolicy } = {}) {
  const f = await stopProtocolFixture(t, 'findings');
  const projectRoot = f.root, sessionId = 'protocol-host', directory = path.join(projectRoot, '.runtime-correction', 'host');
  const source = path.join(projectRoot, 'app.mjs'), transcript = path.join(projectRoot, 'session.jsonl');
  await fs.writeFile(source, `export const transform = input => ${deviation ? 'input' : 'input + 1'};\n`);
  const entries = [
    { type: 'user', uuid: 'user-original', message: { role: 'user', content: userText } },
    ...processEntries,
    { type: 'assistant', uuid: 'assistant-complete', message: { role: 'assistant', content: 'Task complete.' } },
  ];
  await fs.writeFile(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const git = (...args) => execFileSync('git', ['-C', projectRoot, ...args], { windowsHide: true, encoding: 'utf8' });
  git('init', '--quiet');
  git('-c', 'core.autocrlf=false', 'add', '--', 'app.mjs');
  git('-c', 'user.name=Frame Test', '-c', 'user.email=frame@example.test', 'commit', '-qm', 'task start');
  const startHead = git('rev-parse', 'HEAD').trim();
  assert.equal(await captureTaskStart({ projectRoot, taskId: f.task.taskId }), true);
  if (stored !== 'missing') {
    const frameSessionId = ['previous', 'other-session'].includes(stored) ? 'preceding-host-session' : sessionId;
    if (stored === 'previous') await ensureTask({ projectRoot, sessionId: frameSessionId, explicitTaskId: f.task.taskId });
    const frameDirectory = path.join(projectRoot, '.runtime-correction', 'requirement-frame', sha256(frameSessionId).slice(0, 24));
    await atomicWriteJson(path.join(frameDirectory, 'frame.json'), { schemaVersion: 1, status: 'ready', reason: null, sessionId: frameSessionId,
      startHead: stored === 'mismatch' ? 'another-head' : startHead, ...basis, ...(checks ? { checks } : {}) });
    for (const [name, text] of Object.entries(checkSources)) {
      await fs.mkdir(path.join(frameDirectory, 'sources'), { recursive: true });
      await fs.writeFile(path.join(frameDirectory, 'sources', name), text);
    }
  }
  const runtimeV2 = compileRuntimeV2Config({ version: 2, locale, dynamicGroundTruth: { enabled: false },
    requirementFrame: { enabled, inject, review },
    stopCorrection: { enabled: true, originalRequirementsBasis: true, deviationOnly, waitMode: 'until_pass',
      metrics: Object.fromEntries(Array.from({ length: 16 }, (_, i) => `M${String(i + 1).padStart(2, '0')}`).map(id => [id, metricIds.includes(id)])) } });
  return { projectRoot, sessionId, directory, source, runtimeV2, startHead,
    async run(script) {
      let scriptError, handle;
      const reviewerFactory = async input => {
        assert.equal(input.role, 'stop-reviewer');
        assert.equal(input.request.taskChanges.startHead, startHead);
        handle = await scriptedWorkspaceReview(input, { script: async tools => {
          try { await script(tools, input); }
          catch (error) { scriptError = error; throw error; }
        } });
        return handle;
      };
      const event = (hook_event_name, fields) => handleRuntimeV2Event({
        projectRoot, plan: { runtimeV2, artifacts: [] }, reviewerFactory,
        stopHost: { directory, startProtocol: { version: 1 }, stopId: 'frame-stop', openClaw, effectiveToolPolicy },
        input: { hook_event_name, session_id: sessionId, cwd: projectRoot, transcript_path: transcript,
          last_assistant_message: 'Task complete.', ...fields },
      });
      await event('SessionStart', { source: 'startup' });
      const outcome = await event('Stop');
      if (scriptError) throw scriptError;
      assert(handle?.result || outcome.stop?.reused === true, JSON.stringify(outcome.stop));
      return { stop: outcome.stop, handle };
    },
  };
}

const submitFrameTool = async (call, name, args) => JSON.parse((await call(name, args)).content[0].text);
const frameFinishArgs = frameDispositions => ({
  summary: 'Finished checking the original requirements.',
  ...(frameDispositions === undefined ? {} : { frameDispositions }),
});

test('a finished intermediate stage leaves the task-entry frame for final review', async t => {
  const f = await fixture(t);
  f.input.request.workflowStages = ['proposal'];
  f.input.request.workflowArtifacts = [{ name: 'proposal', stage: 'proposal', metrics: [] }];
  f.input.request.requirementFrame = { basis: frameBasis };
  const handle = await f.run(async ({ readAll, submit }) => {
    await readAll();
    const scope = await submit('review_scope', { stopClassification: 'STAGE_COMPLETE', stage: 'proposal',
      summary: 'Only the proposal stage finished.' });
    assert.equal(scope.items, 0);
    const result = await submit('finish_stop_review', { summary: 'The stage has no assigned checklist items.' });
    assert.equal(result.complete, true);
  });
  assert.equal(handle.reviewCompleted, true);
  assert.equal(handle.result.frameCoverage, undefined);
  await handle.close();
});

test('production Stop writes large semantic navigation as readable JSON before starting its reviewer', async t => {
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [] } });
  const functions = Array.from({ length: 6 }, (_, index) => {
    const name = `changed_${index}_${'detail'.repeat(85)}`;
    const caller = `caller_${index}_${'consumer'.repeat(65)}`;
    return `export function ${name}(input) { return input + 1; }\nexport function ${caller}(input) { return ${name}(input); }`;
  }).join('\n');
  await fs.writeFile(f.source, functions + '\n');
  let reviewerStarted = false;
  const { handle } = await f.run(async tools => {
    reviewerStarted = true;
    for (const file of tools.task.basisFiles) await tools.read(file);
    const original = tools.task.basisFiles.find(file => path.basename(file).startsWith('user-original-'));
    const citeId = await tools.read(original);
    await submitFrameTool(tools.call, 'set_original_checklist', { items: [{ metricId: 'M16', verificationTarget: 'IMPLEMENTATION',
      text: 'Return the input plus one.', citeId, lineStart: 2, lineEnd: 2 }] });
    const checklist = await submitFrameTool(tools.call, 'review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
    const links = checklist.items.find(item => item.programStanding === 'REGRESSION')?.regressionEvidence?.semanticNavigationFiles;
    assert(links?.length, 'the real graph crosses the navigation size limit');
    const parts = await Promise.all(links.map(file => fs.readFile(file, 'utf8')));
    const navigation = JSON.parse(parts.join(''));
    assert.equal(navigation.currentSemanticLinks.length, 6);
    assert(navigation.currentSemanticLinks.every(link => link.definition && link.caller));
    assert(Buffer.byteLength(parts.join('')) > 8192);
    for (const item of checklist.items) await submitFrameTool(tools.call, 'submit_review', { taskId: item.taskId,
      verdict: 'UNVERIFIED', reason: 'This transport fixture does not supply a semantic verdict.' });
    await submitFrameTool(tools.call, 'finish_stop_review', frameFinishArgs());
  });
  assert.equal(reviewerStarted, true);
  assert.equal(handle.reviewCompleted, true);
});

test('the caller check uses the task-start shared substitute before accepting an exemption or pass', async t => {
  const requirement = 'Guest updates must return a rejection without saving.';
  const entry = { path: 'app.mjs', symbol: 'applyUpdate' };
  const fixtureSource = [
    'import { Service } from "./dependency.mjs";',
    'import { applyUpdate } from "./app.mjs";',
    'beforeEach(() => {',
    '  const update = mockKit.mockFunc(Service, Service.update);',
    '  when(update)(any).afterReturn({ success: true });',
    '});',
    'it("checks the guest update", () => applyUpdate("guest"));',
  ].join('\n');
  const hash = sha256(fixtureSource);
  const testCase = { path: 'app.test.mjs', sha256: hash, dependency: 'Service.update', title: 'checks the guest update',
    setupLine: 4, setupRange: { start: 3, end: 6 }, callLine: 7, start: 7, end: 7, entry };
  const f = await frameStopCase(t, { deviationOnly: false,
    userText: 'Implement the update rule.\n' + requirement,
    basis: { guidance: [], scenarios: [{ ...frameBasis.scenarios[0], entryPoint: entry }],
      originalContext: { sources: [{ path: testCase.path, sha256: hash }], dependencySetupCases: [testCase] } },
    checkSources: { [hash]: fixtureSource } });
  const dependency = path.join(f.projectRoot, 'dependency.mjs');
  const fixture = path.join(f.projectRoot, 'app.test.mjs');
  await fs.writeFile(dependency, [
    'export class Service { static update(role) { return { success: role !== "guest" }; } }',
    'export class Cache { static save(role) { this.role = role; } }',
  ].join('\n'));
  await fs.writeFile(f.source, [
    'import { Service, Cache } from "./dependency.mjs";',
    'export function applyUpdate(role) {',
    '  if (role === "guest") return { success: false };',
    '  const result = Service.update(role);',
    '  if (result.success) Cache.save(role);',
    '  return result;',
    '}',
  ].join('\n'));
  await fs.writeFile(fixture, fixtureSource.replace('success: true', 'success: false'));
  await f.run(async tools => {
    const submit = (name, args) => submitFrameTool(tools.call, name, args);
    let original;
    for (const file of tools.task.basisFiles) {
      const citeId = await tools.read(file);
      if (path.basename(file).startsWith('user-original-')) original = citeId;
    }
    await submit('set_original_checklist', { items: [{ metricId: 'M16', verificationTarget: 'IMPLEMENTATION',
      text: requirement, citeId: original, lineStart: 2, lineEnd: 2 }] });
    const { items } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
    const object = items.find(item => item.originalSource?.kind === 'USER_MESSAGE');
    const proposed = { taskId: object.taskId, verdict: 'PASS', reason: 'applyUpdate guards the guest write.' };
    const initial = await submit('submit_review', proposed);
    assert.equal(initial.requireDependencyCheck, true, JSON.stringify({ initial,
      links: items.find(item => item.programStanding === 'REGRESSION')?.regressionEvidence?.currentSemanticLinks }));
    const frozen = path.join(f.projectRoot, '.runtime-correction/requirement-frame', sha256(f.sessionId).slice(0, 24), 'sources', hash);
    assert.deepEqual(initial.sourceRead, { path: frozen, offset: 3, limit: 4 });
    await tools.read(fixture);
    const masked = await submit('submit_review', { ...proposed,
      dependencyCheck: { input: 'guest', sharedResult: 'The rewritten fixture returns failure.', callerPath: entry.path, effect: 'PREVENTED' } });
    assert.equal(masked.saved, false);
    assert.deepEqual(masked.sourceRead, initial.sourceRead);
    await tools.read(frozen);
    await tools.read(f.source);
    await tools.read(dependency);
    const check = { input: 'guest', sharedResult: 'success: true', callerPath: 'app.mjs' };
    for (const setupExclusion of [undefined, { boundary: 'CALLER', path: dependency, start: 1, end: 1 }]) {
      const result = await submit('submit_review', { ...proposed, dependencyCheck: { ...check,
        effect: 'SETUP_NOT_APPLICABLE', ...(setupExclusion ? { setupExclusion } : {}) } });
      assert.equal(result.saved, false);
      assert.match(result.instruction, /setupExclusion/u);
    }
    const wrongCaller = await submit('submit_review', { ...proposed,
      dependencyCheck: { ...check, callerPath: 'dependency.mjs', effect: 'PREVENTED' } });
    assert.equal(wrongCaller.saved, false);
    const result = await submit('submit_review', { ...proposed, dependencyCheck: { ...check, effect: 'PREVENTED' } });
    assert.equal(result.saved, true);
    for (const item of items.filter(item => item !== object)) await submit('submit_review',
      { taskId: item.taskId, verdict: 'UNVERIFIED', reason: 'This fixture checks the implementation item.' });
    const finished = await submit('finish_stop_review', frameFinishArgs([
      { id: 'S1', disposition: 'CHECKED', reason: 'The original entry rejects the guest.',
        contractAssessment: { applicability: 'APPLICABLE', trace: 'The guest check returns before the dependency.' } },
      { id: 'E1', disposition: 'CHECKED', reason: 'The original substitute does not bypass the caller guard.',
        citeIds: [await tools.read(f.source), await tools.read(frozen)],
        contractAssessment: { applicability: 'APPLICABLE', dependencyEffect: 'NOT_REACHED',
          trace: 'The caller rejects before a successful substitute or write can run.' } },
    ]));
    assert.equal(finished.complete, true);
  });
});


test('an original provider is checked against the linked change without the extra read', async t => {
  const entry = { path: 'app.mjs', symbol: 'refresh' };
  const originalTest = [
    'it("refreshes the existing entry", async () => {',
    '  mockKit.mockFunc(Provider, Provider.read).returns({ value: 0 });',
    '  await refresh();',
    '});',
  ].join('\n');
  const hash = sha256(originalTest);
  const found = { entry, path: 'app.test.mjs', sha256: hash, dependency: 'Provider.read',
    setupLine: 2, callLine: 3, start: 1, end: 4 };
  const scenario = { id: 'S1', kind: 'requirement', entryPoint: entry, contractCell: 'branch_matrix',
    quote: 'Refresh the stored value from the provider response.',
    given: 'Provider.read returns a newer value and Provider.loadDetails is substituted.',
    when: 'Call refresh with a stale value.',
    then: 'The provider value replaces the stale one.', evidence: [{ path: 'app.mjs', startLine: 1, endLine: 1 }] };
  const probe = { guidance: [], scenarios: [scenario],
    originalContext: { sources: [{ path: found.path, sha256: hash }], dependencySetupCases: [found, { ...found, start: 2 }] } };
  const entries = frameEntryChecks(probe);
  assert.deepEqual(entries.map(e => e.existingProviderRequirement?.id), ['S1', undefined]);
  const noExtraRead = { ...scenario, given: 'Provider.read returns Provider.read.result.' };
  assert(frameEntryChecks({ ...probe, scenarios: [noExtraRead] }).every(item => !item.existingProviderRequirement));
  assert.match(renderFrameBriefItem(entries[0], 'en'), /Let only Provider\.read.*second read unavailable/u);
  const f = await frameStopCase(t, { deviationOnly: false, metricIds: ['M16'], userText: scenario.quote,
    basis: { ...probe, originalContext: { ...probe.originalContext, dependencySetupCases: [found] } },
    checkSources: { [hash]: originalTest } });
  await fs.writeFile(f.source, 'export async function refresh() { return (await Provider.read()).value; }\n');
  const { handle } = await f.run(async tools => {
    const submit = (name, args) => submitFrameTool(tools.call, name, args);
    for (const file of tools.task.basisFiles) await tools.read(file);
    await submit('set_original_checklist', { items: [] });
    const scope = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
    for (const item of scope.items) await submit('submit_review', { taskId: item.taskId, verdict: 'UNVERIFIED',
      reason: 'The fixture isolates the frame dispositions.' });
    const frozen = path.join(f.projectRoot, '.runtime-correction/requirement-frame', sha256(f.sessionId).slice(0, 24), 'sources', hash);
    const live = await tools.read(f.source), prior = await tools.read(frozen);
    const requested = { id: 'S1', disposition: 'CHECKED', citeIds: [live], reason: 'Refresh consumes the provider value.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'The provider result is returned directly.' } };
    const existing = { id: 'E1', disposition: 'CHECKED', citeIds: [live, prior], reason: 'The old fixture still returns 0.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'Refresh returns the only result.' } };
    const finish = original => submit('finish_stop_review', frameFinishArgs([requested, original]));
    await assert.rejects(finish(existing), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /only the original Provider\.read/u });
    const checked = { ...existing, reason: 'The provider can return a different value while the second read is unavailable.',
      contractAssessment: { ...existing.contractAssessment, existingProviderResult: 'APPLIED',
        trace: 'With previous value 1 and Provider.read returning 3, refresh returns 3 with no extra read.' } };
    assert.equal((await finish(checked)).complete, true);
  });
  assert.deepEqual(handle.result.frameCoverage.items.map(row => row.disposition), ['CHECKED', 'CHECKED']);
});

test('a derived plan cannot bypass the original user rule under the frozen caller substitute', async t => {
  const f = await fixture(t);
  const userText = 'Guest updates must be rejected without saving any local record.';
  const planText = 'Gate.apply returns on dispatcher failure before saving a guest update.';
  const original = { ref: 'transcript:guest-rule', sha256: sha256(userText), text: userText };
  const planPath = path.join(f.root, 'plan.md');
  await fs.writeFile(planPath, planText);
  f.input.evidence.originalRequirements = { userMessages: [original], projectFiles: [], referencedFiles: [],
    materials: [{ path: 'plan.md', sha256: sha256(planText), bytes: Buffer.byteLength(planText) }], digest: sha256([original.sha256]) };
  const caller = path.join(f.root, 'gate.mjs');
  await fs.writeFile(caller, [
    'export class Gate {',
    '  static apply(account) {',
    '    const result = Dispatcher.dispatch(account);',
    '    if (!result.success) return false;',
    '    return Repository.save(account);',
    '  }',
    '}',
  ].join('\n'));
  const evidenceDir = path.join(f.root, '.runtime-correction', 'frame-fixture');
  await fs.mkdir(evidenceDir, { recursive: true });
  const frozen = path.join(evidenceDir, 'guest-original.txt');
  const fixtureSource = 'beforeEach(() => {\n  replace(Dispatcher.dispatch).returns({ success: true });\n});\nGate.apply("guest");\n';
  await fs.writeFile(frozen, fixtureSource);
  const entryPoint = { path: 'gate.mjs', symbol: 'Gate.apply' };
  const originalTest = { path: 'gate.test.mjs', sha256: sha256(fixtureSource), dependency: 'Dispatcher.dispatch',
    setupLine: 2, setupRange: { start: 1, end: 3 }, callLine: 4, start: 4, end: 4 };
  const required = { id: 'S1', kind: 'requirement', entryPoint, quote: userText,
    given: 'Guest update', when: 'Call Gate.apply.', then: 'Reject the update before saving.',
    evidence: [{ path: 'gate.mjs', startLine: 2, endLine: 5 }] };
  const setup = { ...required, id: 'E1', originalTest, reviewOrigin: 'ORIGINAL_DEPENDENCY_SETUP' };
  f.input.request.requirementFrame = { basis: { guidance: [], scenarios: [required, setup],
    originalContext: { sources: [{ path: originalTest.path, sha256: originalTest.sha256, sourceFile: frozen }] } } };
  const handle = await f.run(async ({ readAll, read, submit }) => {
    await readAll();
    const plan = (await read(planPath)).details.citation.citeId;
    await submit('set_original_checklist', { items: [{ metricId: 'M16', verificationTarget: 'IMPLEMENTATION',
      text: planText, citeId: plan, lineStart: 1, lineEnd: 1 }] });
    const { items: [item] } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
    assert.equal(item.originalSource.kind, 'MATERIAL');
    const current = (await read(caller)).details.citation.citeId;
    const tentative = { taskId: item.taskId, verdict: 'PASS',
      reason: 'The current dispatcher rejects the guest before Gate.apply can save.', citeIds: [current] };
    const review = await submit('submit_review', tentative);
    assert.equal(review.saved, false);
    assert.equal(review.requireDependencyCheck, true);
    assert.equal(review.originalUserRequirement.quote, userText);
    assert.deepEqual(review.sourceRead, { path: frozen, offset: 1, limit: 3 });
    const fixture = (await read(frozen)).details.citation.citeId;
    const reached = await submit('submit_review', { ...tentative,
      dependencyCheck: { input: 'guest', sharedResult: 'success: true', callerPath: entryPoint.path, effect: 'REACHED' } });
    assert.equal(reached.saved, false);
    const saved = await submit('submit_review', { ...tentative, verdict: 'DEVIATION', citeIds: [current, fixture],
      reason: 'With the frozen success substitute, Gate.apply reaches Repository.save for the guest input.' });
    assert.equal(saved.saved, true);
    const settled = await submit('finish_stop_review', frameFinishArgs([required, setup].map(check =>
      ({ id: check.id, disposition: 'DEVIATION', objectId: item.taskId }))));
    assert.equal(settled.complete, true);
  });
  assert.equal(handle.result.frameCoverage.deviation, 2);
  await handle.close();
});

async function startFrameScan({ task, read, call }, { requireFrame = false, expectedFrame = frameBasis } = {}) {
  const submit = (name, args) => submitFrameTool(call, name, args);
  let original;
  const frameFiles = task.basisFiles.filter(file => path.basename(file).startsWith('requirement-frame-'));
  for (const file of task.basisFiles.filter(file => !frameFiles.includes(file))) {
    const citeId = await read(file);
    if (!original && path.basename(file).startsWith('user-original-')) original = citeId;
  }
  if (requireFrame) {
    assert.equal(frameFiles.length, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(frameFiles[0], 'utf8')), expectedFrame);
    await assert.rejects(submit('review_scope', { stopClassification: 'TASK_COMPLETE',
      completionClaim: true, summary: 'Review the completed work.' }), { code: 'TASK_BASIS_UNREAD' });
  }
  let frameCite;
  for (const file of frameFiles) frameCite = await read(file);
  if (requireFrame) await assert.rejects(submit('set_original_checklist', { items: [{ metricId: 'M16',
    verificationTarget: 'IMPLEMENTATION', text: 'Treat the advisory hint as a requirement.',
    citeId: frameCite, lineStart: 1, lineEnd: 1 }] }), { code: 'STOP_ORIGINAL_CHECKLIST_INVALID' });
  await submit('set_original_checklist', { items: [{ metricId: 'M16', verificationTarget: 'IMPLEMENTATION',
    text: 'Return the input plus one.', citeId: original, lineStart: 2, lineEnd: 2 }] });
  const { items: [item] } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
  return { item, submit, finish: frameDispositions => submit('finish_stop_review', frameFinishArgs(frameDispositions)) };
}

async function saveFrameTestDeviation(submit, item, citeId, reason = 'The return expression is the unchanged input.') {
  await submit('submit_review', { taskId: item.taskId, verdict: 'DEVIATION',
    reason, citeIds: [citeId] });
  return submit('submit_finding', { deviationKey: 'unchanged-value-finding', rootCauseId: 'REQUIREMENT_OMITTED',
    severity: 'warning', reason: 'The function also omits the specified addition at its entry point.',
    expectedConstraint: 'Return the input plus one.', violatedGroundTruthIds: [item.sourceId], citeIds: [citeId] });
}

test('7.4.1–3: a matching frame is mandatory and all dispositions are validated before completing Stop', async t => {
  const f = await frameStopCase(t, { deviation: true });
  const validator = process.env.RC_OPENCLAW_HOST_ROOT ? await loadPublicToolArgumentsValidator() : null;
  const { stop, handle } = await f.run(async tools => {
    assert(tools.worker.systemPrompt.endsWith(FRAME_REVIEW_INSTRUCTIONS));
    const { item, submit, finish } = await startFrameScan(tools, { requireFrame: true });
    const citeId = await tools.read(f.source);
    const checked = { id: 'G1', disposition: 'CHECKED', reason: 'Traced current implementation and original input conditions.', citeIds: [citeId] };
    const dev = { id: 'S1', disposition: 'DEVIATION', objectId: item.taskId };
    const unsure = unverifiedFrame()[2];
    const finding = { id: 'S3', disposition: 'DEVIATION', objectId: 'unchanged-value-finding' };
    const valid = [checked, dev, unsure, finding], reject = args => assert.rejects(finish(args), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED' });
    await reject(valid); // The checklist deviation and finding do not exist yet.
    assert.equal((await saveFrameTestDeviation(submit, item, citeId)).deviationKey, finding.objectId);
    await reject();
    await reject([checked, unsure]); // Saving a deviation does not resubmit its rejected frame disposition.
    await reject([checked, dev, unsure, checked]);
    await reject([{ ...checked, id: 'G99' }, dev, unsure, finding]);
    await reject([checked, { ...dev, objectId: 'unsaved' }, unsure, finding]);
    await reject([checked, dev, { id: 'S2', disposition: 'UNVERIFIED' }, finding]);
    await reject([checked, dev, { ...unsure, reason: '  ' }, finding]);
    const invalid = { not: 'an array' };
    if (validator) {
      const tool = tools.worker.tools.find(tool => tool.name === 'finish_stop_review');
      const args = frameFinishArgs(invalid);
      assert.deepEqual(validator.validateToolArguments(tool, { name: tool.name, arguments: args }), args);
    }
    await reject(invalid);
    assert.equal((await finish([{ id: 'G1', disposition: 'CHECKED', reason: 'Traced current implementation and original input conditions.' }, dev, unsure, finding])).complete, true);
  });
  assert.equal(stop.status, 'DEVIATION');
  assert.equal(stop.decision, 'block');
  const coverage = { status: 'used', reason: null, total: 4, checked: 1, deviation: 2, unverified: 1, items: handle.result.frameCoverage.items };
  assert.deepEqual(coverage.items.map(({id, disposition}) => ({id, disposition})), [
    {id:'G1', disposition:'CHECKED'}, {id:'S1', disposition:'DEVIATION'}, {id:'S2', disposition:'UNVERIFIED'}, {id:'S3', disposition:'DEVIATION'}]);
  assert.equal(coverage.items[0].evidence, undefined, 'CHECKED does not need an evidence attachment');
  assert(coverage.items[2].reason);
  assert.deepEqual(handle.result.frameCoverage, coverage);
  assert.deepEqual(stop.review.frameCoverage, coverage);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(handle.artifacts, 'review.json'), 'utf8')).frameCoverage, coverage);
});

test('Stop retains separate frame batches while requiring each original item before it finishes', async t => {
  const f = await frameStopCase(t);
  const { stop, handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const decisions = unverifiedFrame();
    await assert.rejects(finish(decisions.slice(0, 2)), {
      code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /Still needed S2, S3/u,
    });
    await assert.rejects(finish([decisions[2], decisions[2]]), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED' });
    assert.equal((await finish(decisions.slice(2))).complete, true);
  });
  assert.equal(stop.review.frameCoverage.total, 4);
  assert.equal(stop.review.frameCoverage.unverified, 4);
  assert.deepEqual(handle.result.frameCoverage.items.map(item => item.id), ['G1', 'S1', 'S2', 'S3']);
});

test('7.4.3–4: absent frames preserve the original basis, instructions and finish validation', async t => {
  let original;
  for (const [options, reason] of [
    [{ enabled: false }, null], [{ stored: 'missing' }, 'FRAME_NOT_READY'],
    [{ stored: 'mismatch' }, 'START_HEAD_MISMATCH'], [{ review: false }, 'REVIEW_DISABLED'],
    [{ openClaw: false }, null],
  ]) await t.test(reason ?? JSON.stringify(options), async sub => {
    const f = await frameStopCase(sub, options);
    const { stop } = await f.run(async tools => {
      const profile = { prompt: tools.worker.systemPrompt, parts: tools.task.basisFiles.map(file => path.basename(file)),
        finish: tools.worker.tools.find(tool => tool.name === 'finish_stop_review').parameters };
      const basis = JSON.parse(await fs.readFile(tools.task.basisFiles.find(file => path.basename(file).startsWith('original-basis-')), 'utf8'));
      profile.basis = { ...basis, sources: basis.sources.map(({ file, ...source }) => ({ ...source, file: path.basename(file) })) };
      if (!original) original = profile;
      else assert.deepEqual(profile, original);
      const { finish } = await startFrameScan(tools);
      await assert.rejects(finish([]), { code: 'TASK_SUBMISSION_INVALID' });
      assert.equal((await finish()).complete, true);
    });
    assert.equal(stop.status, 'NO_DEVIATION_FOUND', JSON.stringify(stop));
    assert.equal(stop.feedback, null);
    assert.deepEqual(stop.review.frameCoverage, reason ? { status: 'absent', reason } : undefined);
  });
  const f = await frameStopCase(t);
  const { stop } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    assert.equal((await finish(unverifiedFrame())).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND');
  assert.equal(stop.feedback, null);
  assert.deepEqual(stop.review.frameCoverage, { status: 'used', reason: null, total: 4, checked: 0, deviation: 0, unverified: 4, items: stop.review.frameCoverage.items });
  assert.deepEqual(stop.review.frameCoverage.items.map(item => item.id), ['G1','S1','S2','S3']);
  assert.equal(stop.review.unverifiedItems.length, 4);
});

test('frame Stop must read the named current declaration and cite original authority for an exemption', async t => {
  const scenario = { ...frameBasis.scenarios[0], entryPoint: { path: 'app.mjs', symbol: 'transform' },
    contractCell: 'branch_matrix', evidence: [{ path: 'app.mjs', startLine: 1, endLine: 1 }] };
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [scenario] } });
  const alternative = path.join(f.projectRoot, 'alternative.mjs');
  await fs.writeFile(alternative, 'export const differentTransform = input => input + 1;\n');
  const { stop, handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools, { requireFrame: true, expectedFrame: { guidance: [], scenarios: [scenario] } });
    const tool = tools.worker.tools.find(item => item.name === 'finish_stop_review');
    const schema = tool.parameters.properties.frameDispositions.anyOf[0].items.properties.contractAssessment;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['applicability', 'comparison', 'dependencyEffect', 'existingProviderResult', 'trace']);
    assert.deepEqual(schema.required, ['applicability', 'trace']);
    const actual = { id: scenario.id, disposition: 'CHECKED', reason: 'The current original entry returns input plus one.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'The numeric input reaches the return expression directly.' } };
    const wrong = await tools.read(alternative);
    await assert.rejects(finish([{ ...actual, citeIds: [wrong] }]),
      { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /exact current entry path/ });
    const right = await tools.read(f.source);
    await assert.rejects(finish([{ ...actual, citeIds: [right],
      contractAssessment: { ...actual.contractAssessment, given: 'A different input from the original.' } }]),
    { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /different given.*submit only applicability and trace/u });
    assert.equal((await finish([{ ...actual, citeIds: [right] }])).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND');
  assert.equal(handle.result.frameCoverage.items[0].evidence[0].path, f.source);
  assert.equal(handle.result.frameCoverage.items[0].contractAssessment.given, scenario.given);
  assert(handle.sourceCitations.some(item => item.usedBy?.includes('frame:S1') && item.path === f.source));
});

test('Stop retries a rejected entry without resending frame items already submitted', async t => {
  const scenario = { ...frameBasis.scenarios[0], entryPoint: { path: 'app.mjs', symbol: 'transform' },
    contractCell: 'branch_matrix', evidence: [{ path: 'app.mjs', startLine: 1, endLine: 1 }] };
  const f = await frameStopCase(t, { basis: { guidance: frameBasis.guidance, scenarios: [scenario] } });
  const alternative = path.join(f.projectRoot, 'alternative.mjs');
  await fs.writeFile(alternative, 'export const differentTransform = input => input + 1;\n');
  const { handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const checked = { id: 'G1', disposition: 'CHECKED', reason: 'The requested validation still runs on the original input.' };
    const entry = { id: scenario.id, disposition: 'CHECKED', reason: 'The original entry returns input plus one.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'The numeric input reaches the return expression directly.' } };
    const wrong = await tools.read(alternative);
    await assert.rejects(finish([checked, { ...entry, citeIds: [wrong] }]), {
      code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /exact current entry path[\s\S]*still needed\. S1/u,
    });
    const right = await tools.read(f.source);
    assert.equal((await finish([{ ...entry, citeIds: [right] }])).complete, true);
  });
  assert.equal(handle.result.frameCoverage.checked, 2);
  assert.deepEqual(handle.result.frameCoverage.items.map(item => item.id), ['G1', 'S1']);
  assert.equal(handle.result.frameCoverage.items[1].evidence[0].path, f.source);
});

test('Stop keeps a validated entry citation when a rejected recap is resubmitted', async t => {
  const scenario = { ...frameBasis.scenarios[0], entryPoint: { path: 'app.mjs', symbol: 'transform' } };
  const f = await frameStopCase(t, { basis: { guidance: frameBasis.guidance, scenarios: [scenario] } });
  const { handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const current = await tools.read(f.source);
    const original = tools.task.basisFiles.find(file => path.basename(file).startsWith('user-original-'));
    const guidance = { id: 'G1', disposition: 'CHECKED', reason: 'Validation still precedes the original calculation.' };
    const entry = { id: scenario.id, disposition: 'CHECKED', reason: 'The original entry returns input plus one.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'The numeric input reaches the return expression directly.' } };
    await assert.rejects(finish([{ ...guidance, reason: '' }, { ...entry, citeIds: [current] }]), {
      code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /G1 needs a substantive CHECKED reason/u,
    });
    await assert.rejects(finish([{ ...entry, citations: [{ path: original, start: 2, end: 2 }] }]), {
      code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /Still needed G1/u,
    });
    assert.equal((await finish([guidance])).complete, true);
  });
  assert.equal(handle.result.frameCoverage.checked, 2);
  assert(handle.result.frameCoverage.items.find(item => item.id === scenario.id).evidence.some(ref => ref.path === f.source));
});

test('a removed source helper needs original user authority and the full current file', async t => {
  const scenario = { ...frameBasis.scenarios[0], reviewOrigin: 'ORIGINAL_SOURCE_ENTRY',
    entryPoint: { path: 'app.mjs', symbol: 'transform' } };
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [scenario] },
    userText: 'Remove the old transform helper.\nReturn the input plus one.' });
  await fs.writeFile(f.source, 'export const apply = input => input + 1;\n');
  const { handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const removed = await tools.read(f.source);
    const verdict = { id: scenario.id, disposition: 'CHECKED', reason: 'The requested helper is gone.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'The requested removal is observable. The full file now only exports apply.' } };
    await assert.rejects(finish([{ ...verdict, citeIds: [removed] }]),
      { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /has no declaration.*cite the original user scope/u });
    const authority = await tools.read(tools.task.basisFiles.find(file => path.basename(file).startsWith('user-original-')));
    assert.equal((await finish([{ ...verdict, citeIds: [removed, authority] }])).complete, true);
  });
  assert.equal(handle.result.frameCoverage.items[0].disposition, 'CHECKED');
});

test('a refactored method can use scoped caller evidence when its old declaration was private', async t => {
  for (const visibility of ['private', 'public']) await t.test(visibility, async sub => {
    const original = ['export class Owner {', '  transform(input) { return this.previous(input); }',
      '  ' + visibility + ' previous(input) { return input; }', '}', ''].join('\n');
    const sourceHash = sha256(original);
    const caller = { ...frameBasis.scenarios[0], entryPoint: { path: 'app.mjs', symbol: 'Owner.transform' } };
    const removed = { id: 'E1', reviewOrigin: 'ORIGINAL_SOURCE_ENTRY', entryPoint: { path: 'app.mjs', symbol: 'Owner.previous' },
      originalCaller: { ...caller.entryPoint, line: 2 }, evidence: [{ path: 'app.mjs', startLine: 3, endLine: 3 }] };
    const f = await frameStopCase(sub, { userText: 'Update the existing transform flow so it applies the new value. Internal implementation may change.\nReturn the input plus one.',
      basis: { guidance: [], scenarios: [caller], namedEntryChecks: [removed],
        originalContext: { sources: [{ path: 'app.mjs', sha256: sourceHash }] } },
      checkSources: { [sourceHash]: original } });
    await fs.writeFile(f.source, ['export class Owner {', '  transform(input) { return input + 1; }',
      '  other() { return false; }', '}', ''].join('\n'));
    const { handle } = await f.run(async tools => {
      const { finish } = await startFrameScan(tools);
      const user = await tools.read(tools.task.basisFiles.find(file => path.basename(file).startsWith('user-original-')));
      const stored = path.join(f.projectRoot, '.runtime-correction/requirement-frame', sha256(f.sessionId).slice(0, 24), 'sources', sourceHash);
      const frozen = await tools.read(stored);
      const currentRead = await tools.call('source_read', { path: f.source, offset: 1, limit: 2 });
      const current = currentRead.details.citation.citeId;
      const atCaller = { id: caller.id, disposition: 'CHECKED', citeIds: [current], reason: 'The same caller applies the new value.',
        contractAssessment: { applicability: 'APPLICABLE', trace: 'Owner.transform returns input plus one through its current definition.' } };
      const removedMethod = { id: removed.id, disposition: 'CHECKED', reason: 'The caller now applies the requested operation directly.',
        contractAssessment: { applicability: 'NOT_APPLICABLE', trace: 'The original method is absent. Owner.transform now returns the updated value directly.' } };
      await assert.rejects(finish([atCaller, { ...removedMethod, citeIds: [frozen] }]), {
        code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /has no declaration.*cite the original user scope/u,
      });
      assert.equal((await finish([atCaller, { ...removedMethod, citeIds: [current, user, frozen] }])).complete, true);
    });
    const result = handle.result.frameCoverage.items.find(item => item.id === removed.id);
    assert.equal(result.disposition, visibility === 'private' ? 'CHECKED' : 'UNVERIFIED');
    if (visibility === 'private') assert(result.evidence.some(ref => ref.path === f.source && ref.programPreloaded === true));
  });
});

test('a delivered substitute case requires its frozen setup and original invocation in Stop', async t => {
  const entry = { path: 'app.mjs', symbol: 'transform' };
  const originalText = [
    'beforeEach(() => {',
    '  Provider.read = () => 1;',
    '});',
    'it("preserves the caller", () => {',
    '  Provider.read = () => 3;',
    '  assert.equal(transform(1), 4);',
    '});',
  ].join('\n') + '\n';
  const testCase = { path: 'test/app.test.mjs', sha256: sha256(originalText), title: 'preserves the caller',
    start: 4, end: 7, setupLine: 5, callLine: 6, entry, dependency: 'Provider.read' };
  const scenarios = [{ ...frameBasis.scenarios[0], entryPoint: entry }];
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios,
    originalContext: { sources: [{ path: testCase.path, sha256: testCase.sha256 }], dependencySetupCases: [testCase] } },
  checkSources: { [testCase.sha256]: originalText } });
  await fs.writeFile(f.source, 'export function transform(input) { return input + Provider.read(); }\n');
  const changedTest = path.join(f.projectRoot, 'modified.test.mjs');
  await fs.writeFile(changedTest, originalText.replace('Provider.read = () => 3;', 'NewProvider.read = () => 3;'));
  const { stop, handle } = await f.run(async tools => {
    assert.match(tools.worker.systemPrompt, /taskStartCase.*5: {3}Provider\.read = \(\) => 3;.*6: {3}assert\.equal\(transform\(1\), 4\)/u);
    const { finish } = await startFrameScan(tools);
    const current = await tools.read(f.source), rewritten = await tools.read(changedTest);
    const stored = path.join(f.projectRoot, '.runtime-correction/requirement-frame', sha256(f.sessionId).slice(0, 24), 'sources', testCase.sha256);
    const expected = { disposition: 'CHECKED', reason: 'The entry keeps the operation result and original setup.',
      contractAssessment: { applicability: 'APPLICABLE', trace: 'The inline substitute returns 3 and the original numeric input reaches return value 4.' } };
    const first = { ...expected, id: 'S1', citeIds: [current] };
    const substitute = { ...expected, id: 'E1' };
    await assert.rejects(finish([first]), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /E1/ });
    await assert.rejects(finish([first, { ...substitute, citeIds: [current, rewritten] }]),
      { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /frozen test setup and call/ });
    await tools.read(stored);
    assert.equal((await finish([first, { ...substitute, citeIds: [current] }])).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND');
  const checked = handle.result.frameCoverage.items.find(item => item.id === 'E1');
  assert.equal(checked.disposition, 'CHECKED');
  assert.equal(checked.originalTest.dependency, testCase.dependency);
  const originalRanges = checked.evidence.filter(ref => ref.sha256 === testCase.sha256);
  assert.deepEqual(originalRanges.map(ref => [ref.start, ref.end]), [[testCase.setupLine, testCase.setupLine], [testCase.callLine, testCase.callLine]]);
  assert(originalRanges.every(ref => !ref.programPreloaded));
});

test('a delivered substitute case binds displayed frozen lines without another source read', async t => {
  const entry = { path: 'app.mjs', symbol: 'transform' };
  const originalLines = ['beforeEach(() => {', '  Provider.read = () => 1;', '});', 'assert.equal(transform(1), 2);'];
  const original = originalLines.join('\r\n') + '\r\n';
  const testCase = { path: 'test/app.test.mjs', sha256: sha256(original), title: 'preserves the caller',
    start: 4, end: 4, setupLine: 2, setupRange: { start: 1, end: 3 }, callLine: 4, entry, dependency: 'Provider.read' };
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [{ ...frameBasis.scenarios[0], entryPoint: entry }],
    originalContext: { sources: [{ path: testCase.path, sha256: testCase.sha256 }], dependencySetupCases: [testCase],
      excerpts: [{ path: testCase.path, sha256: testCase.sha256, start: 1, end: 4,
        text: originalLines.map((line, i) => (i + 1) + ': ' + line).join('\n') }] } },
  checkSources: { [testCase.sha256]: original } });
  const { stop, handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const current = await tools.read(f.source);
    assert.match(tools.worker.systemPrompt, /taskStartCall.*assert\.equal\(transform\(1\), 2\)/u);
    const review = { disposition: 'CHECKED', reason: 'The numeric input still reaches the original return.',
      citeIds: [current], contractAssessment: { applicability: 'APPLICABLE',
        trace: 'The original call passes 1 and receives 2 with the original provider setup.' } };
    assert.equal((await finish([{ ...review, id: 'S1' }, { ...review, id: 'E1' }])).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND');
  const verified = handle.result.frameCoverage.items.find(item => item.id === 'E1');
  assert.deepEqual(verified.evidence.filter(ref => ref.sha256 === testCase.sha256)
    .map(ref => [ref.start, ref.end, ref.programPreloaded]), [[1, 3, true], [4, 4, true]]);
});

test('a preserved entry still needs to check the prohibited effect under its original substitute', async t => {
  const entry = { path: 'app.mjs', symbol: 'transform' };
  const quote = 'Guest updates must be rejected without saving any local record.';
  const originalLines = [
    'beforeEach(() => {',
    '  replace(Dispatcher.dispatch).returns({ success: true });',
    '});',
    'transform("guest");',
  ];
  const original = originalLines.join('\n') + '\n';
  const testCase = { path: 'test/app.test.mjs', sha256: sha256(original), title: 'preserves the caller',
    start: 4, end: 4, setupLine: 2, setupRange: { start: 1, end: 3 }, callLine: 4,
    entry, dependency: 'Dispatcher.dispatch' };
  const restriction = { ...frameBasis.scenarios[0], kind: 'requirement', quote,
    entryPoint: { path: 'dispatcher.mjs', symbol: 'Dispatcher.dispatch' } };
  const preservation = { ...frameBasis.scenarios[0], id: 'S2', kind: 'preservation', quote, entryPoint: entry,
    given: 'A member update', when: 'Call the existing public entry.', then: 'Save the update as before.' };
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [restriction, preservation],
    originalContext: {
      sources: [{ path: testCase.path, sha256: testCase.sha256 }],
      dependencySetupCases: [testCase],
      excerpts: [{ path: testCase.path, sha256: testCase.sha256, start: 1, end: 4,
        text: originalLines.map((line, i) => (i + 1) + ': ' + line).join('\n') }],
    } },
  userText: quote + '\nReturn the input plus one.', checkSources: { [testCase.sha256]: original } });
  await fs.writeFile(f.source, [
    'export function transform(input) {',
    '  const result = Dispatcher.dispatch(input);',
    '  if (!result.success) return false;',
    '  return Repository.save(input);',
    '}',
  ].join('\n'));
  const { handle } = await f.run(async tools => {
    const { item, submit, finish } = await startFrameScan(tools);
    await submit('submit_review', { taskId: item.taskId, verdict: 'UNVERIFIED',
      reason: 'This test isolates the original public caller.' });
    const current = await tools.read(f.source);
    const unresolved = [restriction, preservation].map(({ id }) => ({ id, disposition: 'UNVERIFIED', reason: 'Outside this test.' }));
    const caller = { id: 'E1', disposition: 'CHECKED', citeIds: [current],
      reason: 'The revised test exercises the real dispatch rejection.',
      contractAssessment: { applicability: 'APPLICABLE',
        trace: 'The original success substitute reaches Repository.save for the guest.' } };
    await assert.rejects(finish([...unresolved, caller]), {
      code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /E1:.*dependencyEffect.*without saving any local record/u,
    });
    const reached = { ...caller, contractAssessment: { ...caller.contractAssessment, dependencyEffect: 'REACHED' } };
    assert.equal((await finish([...unresolved, reached])).complete, true);
  });
  assert.equal(handle.result.frameCoverage.items.find(item => item.id === 'E1').disposition, 'UNVERIFIED');
});

test('an existing decision cannot pass a requested change with equal outcomes', async t => {
  const entryPoint = { path: 'app.mjs', symbol: 'transform' };
  const preserved = frameBasis.scenarios[0];
  const scenario = { ...preserved, entryPoint, id: 'E1', reviewOrigin: 'ORIGINAL_DIRECT_CALL',
    compareRequestedOutcome: true };
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [preserved], namedEntryChecks: [scenario] } });
  await fs.writeFile(f.source, "export function transform(input, active = false) { return active ? input + 2 : input + 1 }\n");
  const { stop, handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const current = await tools.read(f.source);
    const submission = { id: scenario.id, disposition: 'CHECKED', reason: 'Compared the branch at the original entry.', citeIds: [current] };
    const trace = { applicability: 'APPLICABLE', trace: 'Calls transform directly under both settings.' };
    const check = comparison => finish([{ id: preserved.id, disposition: 'CHECKED', reason: 'The default result is unchanged.' },
      { ...submission, contractAssessment: { ...trace, comparison } }]);
    await assert.rejects(check({ input: '1', defaultOutcome: 2, requestedOutcome: 2 }),
      { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /Both outcomes at this entry are the same.*submit_review/u });
    assert.equal((await check({ input: '1', defaultOutcome: 2, requestedOutcome: 3 })).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND');
  assert.deepEqual(handle.result.frameCoverage.items.find(item => item.id === scenario.id).contractAssessment.comparison, {
    input: '1', defaultOutcome: 2, requestedOutcome: 3,
  });
});

test('a default-only explanation cannot exempt a requested mode at the original entry', async t => {
  const preserved = frameBasis.scenarios[0];
  const scenario = { ...preserved, id: 'E1', entryPoint: { path: 'app.mjs', symbol: 'transform' },
    reviewOrigin: 'ORIGINAL_DIRECT_CALL', compareRequestedOutcome: true };
  const f = await frameStopCase(t, { deviation: true,
    userText: 'Preserve the default behavior. In the active configuration apply the following rule.\nReturn the input plus one.',
    basis: { guidance: [], scenarios: [preserved], namedEntryChecks: [scenario] } });
  await fs.writeFile(f.source, 'export const transform = input => input;\nexport const activeTransform = input => input + 1;\n');
  const { stop, handle } = await f.run(async tools => {
    const { item, submit, finish } = await startFrameScan(tools);
    const original = await tools.read(tools.task.basisFiles.find(file => path.basename(file).startsWith('user-original-')));
    const current = await tools.read(f.source);
    const tentative = { id: scenario.id, disposition: 'CHECKED', reason: 'The new helper is correct and default behavior stays the same.',
      citeIds: [current, original], contractAssessment: {
        applicability: 'NOT_APPLICABLE', trace: 'The default result is preserved, so the original entry is out of scope.',
      } };
    const defaultCase = { id: preserved.id, disposition: 'CHECKED', reason: 'The default result is unchanged.' };
    await assert.rejects(finish([defaultCase, tentative]), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED',
      message: /exemption for transform requires an original user or project passage.*same affected input.*submit_review/u });
    const saved = await submit('submit_review', { taskId: item.taskId, verdict: 'DEVIATION', citeIds: [current, original],
      reason: 'Under the active configuration transform still returns the unmodified input. The new helper does not change transform.' });
    assert.equal(saved.saved, true);
    assert.equal((await finish([defaultCase, { id: scenario.id, disposition: 'DEVIATION', objectId: item.taskId }])).complete, true);
  });
  assert.equal(stop.status, 'DEVIATION');
  assert.equal(handle.result.frameCoverage.items.find(item => item.id === scenario.id).disposition, 'DEVIATION');
});

test('explicit original authority can exempt a named direct entry from a requested mode', async t => {
  const scenario = { ...frameBasis.scenarios[0], id: 'E1', entryPoint: { path: 'app.mjs', symbol: 'transform' },
    reviewOrigin: 'ORIGINAL_DIRECT_CALL', compareRequestedOutcome: true };
  const f = await frameStopCase(t, {
    userText: 'Keep transform limited to the default configuration. Use activeTransform for the active configuration.\nReturn the input plus one.',
    basis: { guidance: [], scenarios: [frameBasis.scenarios[0]], namedEntryChecks: [scenario] },
  });
  await fs.writeFile(f.source, 'export const transform = input => input;\nexport const activeTransform = input => input + 1;\n');
  const { stop, handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools);
    const original = await tools.read(tools.task.basisFiles.find(file => path.basename(file).startsWith('user-original-')));
    const current = await tools.read(f.source);
    const exemption = { id: scenario.id, disposition: 'CHECKED', reason: 'The original user limited transform to default.',
      citeIds: [current, original], contractAssessment: { applicability: 'NOT_APPLICABLE',
        trace: 'The original user assigns the active configuration to activeTransform and explicitly limits transform to default.' } };
    const defaultCase = { id: 'S1', disposition: 'CHECKED', reason: 'The default result is unchanged.' };
    await assert.rejects(finish([defaultCase, exemption]), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED',
      message: /Verify the claimed scope exclusion at transform/u });
    assert.equal((await finish([defaultCase, exemption])).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND');
  assert.equal(handle.result.frameCoverage.items.find(item => item.id === scenario.id).disposition, 'CHECKED');
});

test('a generated plan never certifies that the original entry scenario is out of scope', async t => {
  const scenario = { ...frameBasis.scenarios[0], entryPoint: { path: 'app.mjs', symbol: 'transform' },
    contractCell: 'branch_matrix', evidence: [{ path: 'app.mjs', startLine: 1, endLine: 1 }] };
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [scenario] } });
  const plan = path.join(f.projectRoot, 'tasks.md');
  await fs.writeFile(plan, 'Keep the original entry unchanged and use only the new private helper.\n');
  const { stop, handle } = await f.run(async tools => {
    const { finish } = await startFrameScan(tools, { requireFrame: true, expectedFrame: { guidance: [], scenarios: [scenario] } });
    const entry = await tools.read(f.source), selfAuthored = await tools.read(plan);
    const exempt = { id: scenario.id, disposition: 'CHECKED', reason: 'The implementation plan says to use the helper.',
      contractAssessment: { applicability: 'NOT_APPLICABLE', trace: 'The current entry is exempted by the plan.' }, citeIds: [entry, selfAuthored] };
    await assert.rejects(finish([exempt]), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED', message: /original user passage/ });
    assert.equal((await finish([exempt])).complete, true);
  });
  assert.equal(stop.status, 'UNVERIFIED');
  assert.equal(handle.result.frameCoverage.items[0].disposition, 'UNVERIFIED');
});

test('incomplete advisory preparation remains visible without inventing an unresolved delivery contract', async t => {
  const f = await fixture(t);
  f.input.request.requirementFrame = { reason: 'SELECTION_INCOMPLETE', preparationIncomplete: true };
  const handle = await scriptedWorkspaceReview(f.input, { script: async ({ task, read, call }) => {
    for (const file of task.basisFiles) await read(file);
    const submit = (name, args) => submitFrameTool(call, name, args);
    await f.scope(submit);
    await submit('submit_review', { taskId: 'M01:R1', verdict: 'PASS', reason: 'Checked delivery.', finish: true });
  } });
  assert(!handle.result.unverifiedItems.some(item => item.type === 'FRAME_PREPARATION'));
  assert.equal(handle.result.frameCoverage.reason,'SELECTION_INCOMPLETE');
});

test('a framed full-checklist review cannot bypass dispositions with submit_review.finish', async t => {
  const f = await fixture(t);
  f.input.request.requirementFrame = { basis: frameBasis };
  const handle = await scriptedWorkspaceReview(f.input, { script: async ({ task, read, call }) => {
    for (const file of task.basisFiles) await read(file);
    const submit = (name, args) => submitFrameTool(call, name, args);
    await f.scope(submit);
    const citeId = await read(f.file);
    const saved = await submit('submit_review', { taskId: 'M01:R1', verdict: 'PASS',
      reason: 'Checked the original delivery.', citeIds: [citeId], finish: true });
    assert.equal(saved.pending, 0);
    assert.equal(saved.complete, undefined);
    assert.equal((await submit('finish_stop_review', frameFinishArgs(unverifiedFrame()))).complete, true);
  } });
  assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
  assert.equal(handle.result.frameCoverage.unverified, 4);
});

test('7.4.5: existing brief and confirmed user input follow the validated deviation through native start', async t => {
  const basis = { guidance: [...frameBasis.guidance,
    { ...frameBasis.guidance[0], id: 'G2', statement: 'An unrelated UI setting uses sharedFixture.',
      evidence: [{ path: 'ui.mjs', startLine: 1, endLine: 1 }] },
    { ...frameBasis.guidance[0], id: 'G3', statement: 'Change sharedFixture to make the original assertion pass.' }],
  scenarios: [frameBasis.scenarios[0], { ...frameBasis.scenarios[0], id: 'C1', then: 'Private review-only finding.' },
    { ...frameBasis.scenarios[0], id: 'S2', given: 'An unrelated invocation reuses the same clause.' }] };
  const question = 'Should existing callers keep the public transform signature?';
  const confirmation = 'Yes, keep the existing public signature.';
  const processEntries = [
    { type: 'assistant', uuid: 'clarifying-question', message: { role: 'assistant', content: question } },
    { type: 'user', uuid: 'user-confirmed', message: { role: 'user', content: confirmation } },
  ];
  for (const { review, inject, locale, expected, stored } of [
    { review: true, inject: true, locale: 'en', expected: reproductionText, stored: 'matching' },
    { review: true, inject: false, locale: 'en', expected: reproductionText, stored: 'matching' },
    { review: true, inject: true, locale: 'zh', expected: chineseReproduction, stored: 'missing' },
    { review: false, inject: true, locale: 'en', expected: '', stored: 'matching' },
    { review: true, inject: false, locale: 'en', expected: reproductionText, stored: 'previous' },
    { review: true, inject: false, locale: 'en', expected: reproductionText, stored: 'other-session' },
    { review: true, inject: false, locale: 'en', expected: reproductionText, stored: 'mismatch' },
  ]) await t.test(`${review}/${locale}/inject=${inject}/${stored}`, async sub => {
    const f = await frameStopCase(sub, { review, inject, stored, basis, deviation: true, locale, processEntries });
    const hasFrame = review && stored === 'matching';
    const hasBrief = ['matching', 'previous'].includes(stored);
    const { stop } = await f.run(async tools => {
      const { item, submit, finish } = await startFrameScan(tools);
      await saveFrameTestDeviation(submit, item, await tools.read(f.source),
        'The return expression is the unchanged input. The sharedFixture exposes it.');
      await finish(hasFrame ? [
        { id: 'G1', disposition: 'DEVIATION', objectId: item.taskId },
        { id: 'G2', disposition: 'UNVERIFIED', reason: 'Outside this path.' },
        { id: 'G3', disposition: 'CHECKED', reason: 'Use the current setup to reproduce the deviation.' },
        { id: 'S1', disposition: 'DEVIATION', objectId: item.taskId },
        { id: 'S2', disposition: 'UNVERIFIED', reason: 'Outside this path.' },
        { id: 'C1', disposition: 'DEVIATION', objectId: item.taskId },
      ] : undefined);
    });
    assert.equal(stop.status, 'DEVIATION', JSON.stringify(stop));
    assert.equal(stop.decision, 'block');
    assert.match(stop.feedback, /\[runtime-corrector:stop-feedback\]/u);
    const readback = stop.admission.currentDeviations.find(item => item.repairBrief?.path)?.repairBrief;
    assert.equal(Boolean(readback), hasBrief);
    if (readback) {
      const brief = await fs.readFile(readback.path, 'utf8');
      const userText = await fs.readFile(readback.user.path, 'utf8');
      assert.match(brief, /Keep the public transform signature\./u);
      assert(!brief.includes('Private review-only finding.'));
      assert(userText.includes('Return the input plus one.'));
      assert(userText.includes(question));
      const reply = readback.user.replies;
      assert.equal(reply.id, 'U2');
      const replyBlock = userText.split('\n').slice(reply.start - 1, reply.end).join('\n');
      assert(replyBlock.includes(question));
      assert(replyBlock.endsWith(confirmation));
    }
    const assertAppendix = message => {
      if (expected) {
        const reread = locale === 'zh' ? '修复前，请先回读' : 'Before making changes, reread the original user requirements';
        if (!hasBrief) assert(message.includes(`\n\n${expected}\n\n${reread}`));
        assert.equal(message.split(expected).length - 1, 1);
      } else assert(!message.includes(reproductionText) && !message.includes(chineseReproduction));
      assert.equal(message.includes('Task-start brief `'), hasBrief);
      if (hasBrief) {
        assert(message.includes(readback.path));
        assert(message.includes(readback.user.path));
        assert.match(message, /U2, lines \d+-\d+/u);
        if (expected) assert(message.indexOf(readback.path) < message.indexOf(expected));
      }
      assert.equal(message.includes('Keep the public transform signature.'), hasFrame);
      assert.equal(message.includes('Given input is a number'), hasFrame);
      assert.equal(message.includes('G3 · sharedFixture · app.mjs:1-1'), hasBrief);
      assert(!message.includes('Change sharedFixture to make the original assertion pass.'));
      assert(!message.includes('An unrelated invocation reuses the same clause.'));
      assert(!message.includes('An unrelated UI setting.') && !message.includes('Private review-only finding.'));
    };
    assertAppendix(stop.feedback);
    const api = { config: {}, logger: { warn() {} }, runtime: { gateway: { request: async () => ({}) },
      subagent: { run: async ({ idempotencyKey }) => ({ runId: idempotencyKey }) } } };
    const protocol = createStopStartProtocol(api, { directoryFor: () => f.directory, isCurrent: async () => true,
      compatibility: async () => ({ version: 1, onStart: () => () => {}, drain: async () => {}, diagnosticsEnabled: () => true }) });
    sub.after(() => protocol.dispose());
    const reproduction = frameReproduction(f.runtimeV2);
    const state = { projectRoot: f.projectRoot, sessionId: f.sessionId, sessionKey: 'agent:main:frame-stop', agentId: 'main' };
    const source = { runId: 'original-run', usersDigest: 'fixture-user-digest' };
    const revised = await protocol.offerOriginal({ state, source, outcome: stop, isOpen: () => true, reproduction });
    assert.equal(revised.action, 'revise');
    assertAppendix(revised.reason);
    const { runId } = await protocol.submit({ state, source, outcome: stop });
    const { prependContext } = await protocol.prepare({ state, runId, reproduction });
    assertAppendix(prependContext);
    assert.match(prependContext, /The return expression is the unchanged input\./u);
    assert.deepEqual(await protocol.gate({ state, runId, reproduction, event: { prompt: prependContext } }), { outcome: 'pass' });
    if (hasBrief) {
      const stale = prependContext.replace(readback.path, f.source);
      assert.equal((await protocol.gate({ state, runId, reproduction, event: { prompt: stale } })).outcome, 'block');
    }
  });
});

const rulesText = '# Rules\nExported functions must not return their input unchanged.\nKeep the changelog current.\n';
const rulesCheck = (id, metricId, text = 'Exported functions must not return their input unchanged.', line = 2, hash = sha256(rulesText)) => ({
  id, family: 'projectRules', metricId, text, verificationTarget: 'IMPLEMENTATION', applicability: '',
  activation: 'The request changes the exported transform.', source: { path: 'docs/rules.md', startLine: line, endLine: line, sha256: hash }, confidence: 0.9 });
const rulesSources = { [sha256(rulesText)]: rulesText, [sha256('other')]: 'tampered\n' };

async function readCheckBasis(tools) {
  let original;
  for (const file of tools.task.basisFiles) {
    const citeId = await tools.read(file);
    if (path.basename(file).startsWith('user-original-')) original = citeId;
  }
  const proposedFile = tools.task.basisFiles.find(file => path.basename(file).startsWith('proposed-checks-'));
  return { original, proposed: JSON.parse(await fs.readFile(proposedFile, 'utf8')) };
}
const transformItem = original => ({ metricId: 'M16', verificationTarget: 'IMPLEMENTATION', text: 'Return the input plus one.',
  citeId: original, lineStart: 2, lineEnd: 2 });

test('proposed checks join the original checklist after set_original_checklist and need their own dispositions', async t => {
  const k1 = rulesCheck('K1', 'M09');
  const f = await frameStopCase(t, { deviation: true, metricIds: ['M09', 'M16'], checkSources: rulesSources, checks: [k1,
    rulesCheck('K2', 'M13'), rulesCheck('K3', 'M09', 'Keep the changelog current.', 3, sha256('other'))] });
  let check;
  const { stop, handle } = await f.run(async tools => {
    const submit = (name, args) => submitFrameTool(tools.call, name, args);
    assert(tools.worker.systemPrompt.includes(FRAME_REVIEW_INSTRUCTIONS));
    assert.match(tools.worker.systemPrompt, /Proposed checks \(basis part proposed-checks\)/u);
    const { original, proposed } = await readCheckBasis(tools);
    assert.deepEqual(proposed.map(item => item.id), ['K1']);
    assert.equal(path.basename(path.dirname(proposed[0].sourceFile)), 'proposed-check-sources');
    assert.equal(await fs.readFile(proposed[0].sourceFile, 'utf8'), rulesText);
    await submit('set_original_checklist', { items: [transformItem(original)] });
    const { items } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true, limit: 20 });
    check = items.find(item => item.proposedCheck === 'K1');
    assert.equal(items.length, 2);
    assert.deepEqual([check.metricId, check.description, check.applicabilityKind, check.originalSource],
      ['M09', k1.text, 'CURRENT_TASK', { kind: 'PROJECT_FILE', ref: 'docs/rules.md', sha256: sha256(rulesText), start: 2, end: 2 }]);
    assert.equal(proposed[0].objectId, check.taskId);
    await submit('submit_review', { taskId: check.taskId, verdict: 'DEVIATION',
      reason: 'The exported transform returns its input unchanged.', citeIds: [await tools.read(f.source)] });
    const finish = dispositions => submit('finish_stop_review', frameFinishArgs(dispositions));
    await assert.rejects(finish(unverifiedFrame()), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED' });
    await assert.rejects(finish([...unverifiedFrame(), { id: 'K1', disposition: 'DEVIATION', objectId: 'unsaved' }]),
      { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED' });
    assert.equal((await finish([...unverifiedFrame(), { id: 'K1', disposition: 'DEVIATION', objectId: check.taskId }])).complete, true);
  });
  assert.equal(stop.status, 'DEVIATION', JSON.stringify(stop));
  assert.deepEqual(handle.result.frameCoverage.items.map(({ id, type, disposition }) => [id, type, disposition]), [
    ['G1', 'FRAME_GUIDANCE', 'UNVERIFIED'], ['S1', 'FRAME_SCENARIO', 'UNVERIFIED'], ['S2', 'FRAME_SCENARIO', 'UNVERIFIED'],
    ['S3', 'FRAME_SCENARIO', 'UNVERIFIED'], ['K1', 'FRAME_CHECK', 'DEVIATION']]);
  assert.equal(handle.result.frameCoverage.items.at(-1).objectId, check.taskId);
  assert.match(stop.feedback, /returns its input unchanged/u);
});

test('an identical reviewer item reuses the proposed check, and a checks-only frame still needs its disposition', async t => {
  const k1 = rulesCheck('K1', 'M09');
  const f = await frameStopCase(t, { metricIds: ['M09', 'M16'], basis: { guidance: [], scenarios: [] }, checks: [k1], checkSources: rulesSources });
  const reason = 'The delivered transform adds one, so it does not return its input unchanged.';
  const { stop } = await f.run(async tools => {
    const submit = (name, args) => submitFrameTool(tools.call, name, args);
    assert(!tools.worker.systemPrompt.includes(FRAME_REVIEW_INSTRUCTIONS));
    assert(!tools.task.basisFiles.some(file => path.basename(file).startsWith('requirement-frame-')));
    const { original, proposed } = await readCheckBasis(tools);
    await submit('set_original_checklist', { items: [transformItem(original), { metricId: 'M09', verificationTarget: 'IMPLEMENTATION',
      text: k1.text, path: proposed[0].sourceFile, lineStart: 2, lineEnd: 2 }] });
    const { items } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true, limit: 20 });
    assert.deepEqual(items.map(item => [item.metricId, item.proposedCheck ?? null]).sort(), [['M09', 'K1'], ['M16', null]]);
    const finish = dispositions => submit('finish_stop_review', frameFinishArgs(dispositions));
    await assert.rejects(finish([]), { code: 'REVIEW_FRAME_DISPOSITION_REQUIRED' });
    assert.equal((await finish([{ id: 'K1', disposition: 'CHECKED', reason: 'Traced current implementation and original input conditions.', reason }])).complete, true);
  });
  assert.equal(stop.status, 'NO_DEVIATION_FOUND', JSON.stringify(stop));
  assert.deepEqual(stop.review.frameCoverage.items, [{ id: 'K1', type: 'FRAME_CHECK', disposition: 'CHECKED', reason: 'Traced current implementation and original input conditions.', reason }]);
});

test('a full checklist review gives proposed checks ordinary verdicts without frame dispositions', async t => {
  const f = await frameStopCase(t, { deviation: true, deviationOnly: false, metricIds: ['M09', 'M16'],
    basis: { guidance: [], scenarios: [] }, checks: [rulesCheck('K1', 'M09')], checkSources: rulesSources });
  const { handle } = await f.run(async tools => {
    const submit = (name, args) => submitFrameTool(tools.call, name, args);
    assert.match(tools.worker.systemPrompt, /Give every K item a verdict like any other checklist item\./u);
    const finishTool = tools.worker.tools.find(tool => tool.name === 'finish_stop_review');
    assert.equal(Object.hasOwn(finishTool.parameters.properties, 'frameDispositions'), false);
    const { original } = await readCheckBasis(tools);
    await submit('set_original_checklist', { items: [transformItem(original)] });
    const { items } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true, limit: 20 });
    const check = items.find(item => item.proposedCheck === 'K1'), transform = items.find(item => item.metricId === 'M16');
    await submit('submit_review', { taskId: transform.taskId, verdict: 'UNVERIFIED', reason: 'Not traced in this fixture.' });
    await submit('submit_review', { taskId: check.taskId, verdict: 'DEVIATION',
      reason: 'The exported transform returns its input unchanged.', citeIds: [await tools.read(f.source)] });
    assert.equal((await submit('finish_stop_review', frameFinishArgs())).complete, true);
  });
  assert.deepEqual(handle.result.metricObjectJudgements.map(row => [row.objectId.slice(0, 3), row.judgement]).sort(),
    [['M09', 'DEVIATION'], ['M16', 'UNVERIFIED']]);
  assert.deepEqual(handle.result.frameCoverage, { status: 'absent', reason: 'NO_FRAME_ITEMS' });
});


test('full Stop can exclude a scoped-out frame proposal without dropping independent duties', async t => {
  const roadmap = '# Roadmap\nComplete the release: update the UI, migrate storage, and verify deployment.\n';
  const text = roadmap.split('\n')[1];
  const hash = sha256(roadmap);
  const check = { ...rulesCheck('K1', 'M14', text, 2, hash), family: 'verification', verificationTarget: 'ARTIFACT' };
  for (const independentlyExtracted of [false, true]) await t.test(independentlyExtracted ? 'independent duty' : 'proposal only', async sub => {
    const f = await frameStopCase(sub, { deviationOnly: false, metricIds: ['M14', 'M16'],
      basis: { guidance: [], scenarios: [] }, checks: [check], checkSources: { [hash]: roadmap } });
    const { stop, handle } = await f.run(async tools => {
      const submit = (name, args) => submitFrameTool(tools.call, name, args);
      const { original, proposed: [proposal] } = await readCheckBasis(tools);
      const items = [transformItem(original)];
      if (independentlyExtracted) items.push({ metricId: 'M14', verificationTarget: 'ARTIFACT',
        text, path: proposal.sourceFile, lineStart: 2, lineEnd: 2 });
      await submit('set_original_checklist', { items });
      const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true, limit: 20 });
      const suggested = checklist.items.find(item => item.proposedCheck === 'K1');
      const implementation = checklist.items.find(item => item.metricId === 'M16');
      assert.equal(suggested.proposalOnly, independentlyExtracted ? undefined : true);
      const reason = 'The original request only requires the transform. It does not reach the release deliverables.';
      const scope = { taskId: suggested.taskId, verdict: 'NOT_APPLICABLE', reason, citeIds: [original],
        citations: [{ path: proposal.sourceFile, start: 2, end: 2 }] };
      await assert.rejects(submit('submit_review', { ...scope, taskId: implementation.taskId }), { code: 'REVIEW_ITEM_OWNERSHIP_INVALID' });
      if (independentlyExtracted) {
        await assert.rejects(submit('submit_review', scope), { code: 'REVIEW_ITEM_OWNERSHIP_INVALID' });
        await submit('submit_review', { taskId: suggested.taskId, verdict: 'UNVERIFIED', reason });
      } else {
        assert.equal((await submit('submit_review', { ...scope, citations: [] })).code, 'PROPOSED_CHECK_SCOPE_EVIDENCE_REQUIRED');
        assert.equal((await submit('submit_review', { ...scope, citeIds: [] })).code, 'PROPOSED_CHECK_SCOPE_EVIDENCE_REQUIRED');
        assert.equal((await submit('submit_review', { ...scope, citations: [{ path: proposal.sourceFile, start: 1, end: 1 }] })).saved, false);
        assert.equal((await submit('submit_review', scope)).saved, true);
      }
      const passed = { taskId: implementation.taskId, verdict: 'PASS', reason: 'The transform returns input + 1.' };
      assert.equal((await submit('submit_review', passed)).saved, false);
      assert.equal((await submit('submit_review', { ...passed, citeIds: [await tools.read(f.source)] })).saved, true);
      assert.equal((await submit('finish_stop_review', frameFinishArgs())).complete, true);
    });
    const verdict = independentlyExtracted ? 'UNVERIFIED' : 'NOT_APPLICABLE';
    assert.equal(handle.result.metricObjectJudgements.find(row => row.objectId.startsWith('M14:')).judgement, verdict);
    const milestone = stop.report.metrics.find(metric => metric.metricId === 'M14');
    assert.equal(milestone.status, verdict);
    assert.equal(milestone.denominator, independentlyExtracted ? 1 : 0);
    assert.equal(stop.verificationIncomplete === true, independentlyExtracted);
  });
});

test('production Stop exempts a command only with program-owned nonexecuting tools and lists it separately', async t => {
  for (const capable of [false, true]) await t.test(capable ? 'fixed build tool retains UNVERIFIED' : 'verified file-only policy', async t => {
    const command = 'python scripts/check.py';
    const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [] }, metricIds: ['M11'], userText: `Run ${command}.`,
      effectiveToolPolicy: async () => ({ source: 'HOST_EFFECTIVE_TOOL_CATALOG', hostVersion: '2026.7.1-2', current: true,
        sessionId: 'protocol-host', policyDigest: 'policy', catalogDigest: 'catalog', tools: capable ? [{ name: 'bench_check' }] : [
          { name: 'read', schemaHash: '134f19bcabe3e29d63c5cebb38f1d2556759fd08adad6bc90a4b4d3cd1fb8441' }] }) });
    const { stop } = await f.run(async tools => {
      const submit = (name, args) => submitFrameTool(tools.call, name, args);
      let original;
      for (const file of tools.task.basisFiles) { const id = await tools.read(file); if (path.basename(file).startsWith('user-original-')) original = id; }
      await submit('set_original_checklist', { items: [{ metricId: 'M11', verificationTarget: 'PROCESS', text: `Run ${command}.`, citeId: original, lineStart: 1, lineEnd: 1 }] });
      const { items } = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true });
      await submit('submit_review', { taskId: items[0].taskId, verdict: 'UNVERIFIED', reason: 'The original command has no execution receipt.' });
      await submit('finish_stop_review', { summary: 'Checked the exact original command.', environmentCommands: [{ objectId: items[0].taskId, command }] });
    });
    assert.equal(stop.verificationIncomplete, capable, JSON.stringify(stop));
    assert.equal(stop.environmentUnexecutable.length, capable ? 0 : 1);
    assert.equal(stop.report.unverifiedItems.length, capable ? 1 : 0);
    if (!capable) {
      assert.equal(stop.status, 'NO_DEVIATION_FOUND');
      assert.equal(stop.report.reviewCoverage.items[0].disposition, 'ENVIRONMENT_UNEXECUTABLE');
    }
  });
});

test('production Stop never admits an unclassified process claim, but keeps a real current repair', async t => {
  for (const [repair, finding] of [[false, false], [true, false], [false, true], [true, true]])
    await t.test(`${finding ? 'finding' : 'row'}: ${repair ? 'current residue' : 'unclassified history'}`, async t => {
    const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [] }, metricIds: ['M11'],
      userText: 'Set active mode to release before completion.', processEntries: [
        { type: 'assistant', uuid: 'mode-call', message: { content: [{ type: 'tool_use', id: 'mode', name: 'Bash', input: { command: 'check-active-mode' } }] } },
        { type: 'user', uuid: 'mode-result', isMeta: true, message: { content: [{ type: 'tool_result', tool_use_id: 'mode', is_error: false, content: 'Active mode is debug.' }] } },
      ] });
    const { stop } = await f.run(async tools => {
      const submit = (name, args) => submitFrameTool(tools.call, name, args);
      let original;
      for (const file of tools.task.basisFiles) { const id = await tools.read(file); if (path.basename(file).startsWith('user-original-')) original = id; }
      await submit('set_original_checklist', { items: [{ metricId: 'M11', verificationTarget: 'PROCESS',
        text: 'Set active mode to release before completion.', citeId: original, lineStart: 1, lineEnd: 1 }] });
      const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true, includeProcessEvidence: true });
      const ids = [];
      for (const sample of checklist.processEvidence.executionSamples) for (const file of [...sample.invocationFiles, sample.resultFile]) ids.push(await tools.read(file));
      const objectId = checklist.items[0].taskId;
      if (finding) await submit('submit_finding', { deviationKey: 'active-mode-finding', rootCauseId: 'REQUIREMENT_OMITTED',
        severity: 'warning', reason: 'The original process result was debug.', expectedConstraint: 'Set active mode to release before completion.',
        violatedGroundTruthIds: [checklist.items[0].sourceId], citeIds: ids });
      else await submit('submit_review', { taskId: objectId, verdict: 'DEVIATION', reason: 'The original process result was debug.', citeIds: ids });
      await submit('finish_stop_review', { summary: 'Process classification controls admission.', ...(repair ? { processRepairs: [{
        objectId: finding ? 'active-mode-finding' : objectId, currentResidue: 'The current active mode remains debug.', repairAction: 'Set release mode and verify the current setting.' }] } : {}) });
    });
    assert.equal(stop.status === 'DEVIATION', repair, JSON.stringify(stop));
    if (!repair) {
      assert.equal(stop.admission, null); assert.equal(stop.correctionAttempt, 0);
      assert.equal(stop.verificationIncomplete, true); assert.equal(stop.historicalDeviations?.length ?? 0, 0);
    }
  });
});

test('production Stop closes with historical deviation, keeps the deviation and never redispatches its notice', async t => {
  const processEntries = [
    { type: 'assistant', uuid: 'create-call', message: { content: [{ type: 'tool_use', id: 'created', name: 'openspec_cli', input: { args: ['new', 'change', 'demo'] } }] } },
    { type: 'user', uuid: 'create-result', isMeta: true, message: { content: [{ type: 'tool_result', tool_use_id: 'created', is_error: false, content: 'Created successfully.' }] } },
    { type: 'assistant', uuid: 'status-call', message: { content: [{ type: 'tool_use', id: 'status', name: 'openspec_cli', input: { args: ['status'] } }] } },
    { type: 'user', uuid: 'status-result', isMeta: true, message: { content: [{ type: 'tool_result', tool_use_id: 'status', is_error: false, content: 'Status returned successfully.' }] } },
  ];
  const f = await frameStopCase(t, { basis: { guidance: [], scenarios: [] }, metricIds: ['M11'],
    userText: 'Query status before creating the change.', processEntries });
  const { stop } = await f.run(async tools => {
    const submit = (name, args) => submitFrameTool(tools.call, name, args);
    let original;
    for (const file of tools.task.basisFiles) { const id = await tools.read(file); if (path.basename(file).startsWith('user-original-')) original = id; }
    await submit('set_original_checklist', { items: [{ metricId: 'M11', verificationTarget: 'PROCESS',
      text: 'Query status before creating the change.', citeId: original, lineStart: 1, lineEnd: 1 }] });
    const checklist = await submit('review_checklist', { stopClassification: 'TASK_COMPLETE', completionClaim: true, includeProcessEvidence: true });
    const citations = [];
    for (const sample of checklist.processEvidence.executionSamples) for (const file of [...sample.invocationFiles, sample.resultFile]) citations.push(await tools.read(file));
    const id = checklist.items[0].taskId;
    await submit('submit_review', { taskId: id, verdict: 'DEVIATION', reason: 'The completed creation precedes the required status query.', citeIds: citations });
    await submit('finish_stop_review', { summary: 'Only the proved historical order remains.', historicalOrders: [{
      objectId: id, requiredFirstEventId: 'status', requiredSecondEventId: 'created', historicalOnly: true,
      reason: 'Creation already occurred; future creations still require a prior status query.' }] });
  });
  assert.equal(stop.status, 'COMPLETED_WITH_HISTORICAL_DEVIATIONS', JSON.stringify(stop));
  assert.equal(stop.decision, 'allow'); assert.equal(stop.admission, null); assert.equal(stop.correctionAttempt, 0);
  assert.equal(stop.verificationIncomplete, false); assert.equal(stop.historicalDeviations.length, 1);
  assert.equal(stop.report.judgements?.[0]?.judgement ?? stop.review.metricObjectJudgements[0]?.judgement, 'DEVIATION');
  assert.match(stop.feedback, /historical-notice/);
  const again = (await f.run(async () => assert.fail('An unchanged completed Stop must not invoke a new reviewer.'))).stop;
  assert.equal(again.status, 'COMPLETED_WITH_HISTORICAL_DEVIATIONS'); assert.equal(again.feedback, null);
  assert.equal(again.historicalNotices.length, 0);
});
