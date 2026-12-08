import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadStopOriginalRequirements } from '../lib/runtime-v2/production-stop.mjs';
import { runWorkspaceStopReview } from '../lib/runtime-v2/stop-workspace-review.mjs';
import { ensureTask } from '../lib/runtime-v2/task-store.mjs';

const scope = { stopClassification: 'TASK_COMPLETE', completionClaim: true };

async function review(t, run, { deviationOnly = false } = {}) {
  const temporary = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temporary, 'rc-stop-checklist-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }));
  const source = path.join(root, 'compare.mjs');
  await fs.writeFile(source, 'export const compare = value => value;\n');
  const { taskId } = await ensureTask({ projectRoot: root, sessionId: 'stop-checklist-navigation' });
  const requirement = '# SDD\nReturn value plus one.\nKeep the exported compare entry.';
  const snapshot = { entries: [
    { type: 'user', uuid: 'request', message: { content: requirement } },
    ...Array.from({ length: 78 }, (_, i) => ({ type: 'assistant', message: { content: `History entry ${i + 1}` } })),
  ] };
  const originalRequirements = await loadStopOriginalRequirements({ projectRoot: root, snapshot });
  const signal = new AbortController().signal;
  let attempts = 0, scriptError;
  const result = await runWorkspaceStopReview({ projectRoot: root, taskId,
    request: { population: { metrics: {}, reviewPolicy: { deviationOnly, metrics: {} } },
      hook: { lastAssistantMessage: 'Task complete. '.repeat(300) } },
    evidence: { originalRequirements, snapshot, groundTruth: { version: 0, claims: [] } },
  }, { session: { signal, deadlineAt: Date.now() + 30000, active() {}, async run(worker) {
    const { task, instruction } = JSON.parse(worker.prompt);
    const tools = new Map(worker.tools.map(tool => [tool.name, tool]));
    let nextId = 0;
    async function call(name, args) {
      const toolCallId = `${attempts}-${++nextId}`;
      const result = await tools.get(name).execute(toolCallId, args);
      const event = { toolCallId, toolName: name, isError: false, isSynthetic: false,
        message: { role: 'toolResult', toolCallId, toolName: name, isError: false, content: result.content } };
      worker.observeReceipt(event);
      worker.observeResult(event);
      return result;
    }
    const submit = async (name, args) => JSON.parse((await call(name, args)).content.map(block => block.text).join(''));
    const read = file => call('source_read', { path: file, numbered: true, offset: 1 });
    const readBasis = async () => {
      let original;
      for (const file of task.basisFiles) {
        let offset = 1, result;
        do {
          result = await call('source_read', { path: file, numbered: true, offset });
          offset = result.details.page.nextOffset;
        } while (offset !== null);
        if (path.basename(file).startsWith('user-original-')) original = result.details.citation.citeId;
      }
      return original;
    };
    const scan = async (from, to) => {
      for (let i = from; i <= to; i++) await read(path.join(task.processDirectory, `${String(i).padStart(6, '0')}-0000.txt`));
    };
    try { await run({ attempt: ++attempts, isComplete: worker.isComplete, task, source, read, readBasis, scan, submit, instruction }); }
    catch (error) { scriptError = error; throw error; }
  } } });
  if (scriptError) throw scriptError;
  return result;
}

const item = (citeId, text, lineStart) => ({ metricId: 'M16', text, verificationTarget: 'IMPLEMENTATION',
  citeId, lineStart, lineEnd: lineStart });

test('Stop recovers from changing history pages after a missing checklist and keeps its proofs', async t => {
  let original, delivery;
  const result = await review(t, async ({ attempt, isComplete, task, source, read, readBasis, scan, submit, instruction }) => {
    if (attempt === 1) {
      await assert.rejects(submit('review_checklist', scope), { code: 'TASK_BASIS_UNREAD' });
      await scan(1, 13);
      assert.equal(isComplete(), false, 'unread basis does not arm the checklist guard');
      original = await readBasis();
      await scan(14, 26);
      assert.equal(isComplete(), false, 'reading the basis alone does not arm the checklist guard');
      await assert.rejects(submit('review_checklist', scope), { code: 'STOP_ORIGINAL_CHECKLIST_REQUIRED' });
      await scan(27, 37);
      const first = item(original, 'Return value plus one.', 2);
      assert.equal((await submit('append_original_checklist', { items: [first] })).added, 1);
      await scan(38, 48);
      assert.equal(isComplete(), false, 'a saved obligation starts a fresh navigation budget');
      assert.equal((await submit('append_original_checklist', { items: [first] })).added, 0);
      await read(task.completionReport.files[0]);
      await scan(0, 0);
      delivery = (await read(source)).details.citation.citeId;
      assert.equal(isComplete(), false, 'the completion report and source evidence remain available');
      await scan(49, 49);
      assert.equal(isComplete(), true, 'a duplicate checklist submission does not reset the budget');
      return;
    }
    assert.equal(attempt, 2);
    assert.match(instruction, /append_original_checklist.*seal_original_checklist.*review_checklist/u);
    const exportedEntry = { ...item(original, 'Keep the exported compare entry.', 3), metricId: 'M09' };
    const additions = await submit('append_original_checklist', { items: [exportedEntry] });
    assert.equal(additions.total, 2, 'recovery keeps both the already-read citation and the saved batch');
    assert.equal((await submit('seal_original_checklist', {})).saved, true);
    await scan(50, 62);
    assert.equal(isComplete(), false, 'the guard is inactive immediately after sealing, before selection');
    let offset = 0;
    do {
      const { items, nextOffset } = await submit('review_checklist', { ...scope, offset });
      for (const { taskId, description } of items) {
        const deviation = description === 'Return value plus one.';
        const saved = await submit('submit_review', { taskId, verdict: deviation ? 'DEVIATION' : 'PASS',
          reason: deviation ? 'compare returns the input without adding one.' : 'The compare entry is still exported.', citeIds: [delivery] });
        assert.equal(saved.saved, true);
      }
      offset = nextOffset;
    } while (offset !== null);
    await submit('finish_stop_review', { summary: 'Both requirements reviewed.' });
  });
  assert.equal(result.reviewCompleted, true, JSON.stringify({ collection: result.collection,
    unverified: result.result.unverifiedItems, coverage: result.result.sourceCoverage }));
  assert.deepEqual(result.result.metricObjectJudgements.map(row => row.judgement).sort(), ['DEVIATION', 'PASS']);
});

test('Stop grants only one recovery when no checklist work follows continued page changes', async t => {
  let attempts = 0;
  await assert.rejects(review(t, async ({ attempt, isComplete, readBasis, scan, submit }) => {
    attempts++;
    if (attempt === 1) {
      await readBasis();
      await assert.rejects(submit('review_checklist', scope), { code: 'STOP_ORIGINAL_CHECKLIST_REQUIRED' });
    }
    await scan(attempt === 1 ? 1 : 13, attempt === 1 ? 12 : 24);
    assert.equal(isComplete(), true);
  }), error => {
    assert.equal(error.code, 'REPEATED_SOURCE_NAVIGATION');
    assert.equal(error.protocolResult.receipts.length, 0);
    assert.equal(error.protocolResult.sourceCoverage.checklistSubmitted, false);
    assert.equal(error.protocolResult.sourceCoverage.complete, false);
    return true;
  });
  assert.equal(attempts, 2);
});

test('Stop can still submit an already-proved deviation directly from a saved batch', async t => {
  const result = await review(t, async ({ attempt, source, read, readBasis, scan, submit }) => {
    assert.equal(attempt, 1);
    const original = await readBasis();
    await assert.rejects(submit('review_checklist', scope), { code: 'STOP_ORIGINAL_CHECKLIST_REQUIRED' });
    await scan(1, 11);
    const { items: [saved] } = await submit('append_original_checklist', { items: [item(original, 'Return value plus one.', 2)] });
    const delivery = (await read(source)).details.citation.citeId;
    await submit('submit_review', { ...scope, taskId: saved.taskId, verdict: 'DEVIATION',
      reason: 'compare returns the input without adding one.', citeIds: [delivery] });
  }, { deviationOnly: true });
  assert.equal(result.result.metricObjectJudgements[0].judgement, 'DEVIATION');
});
