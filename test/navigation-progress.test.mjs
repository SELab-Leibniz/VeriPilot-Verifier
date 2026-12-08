import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { observeNavigationProgress } from '../lib/review-task/source-tools.mjs';
import { runProtocolTask } from '../lib/review-task/protocol-task.mjs';
import { createOpenClawReviewerFactory } from '../lib/openclaw/reviewer.mjs';
import { reviewTaskTools } from '../lib/openclaw/task-tools.mjs';

function harness() {
  const name = 'source_grep';
  const progress = observeNavigationProgress({ repeatLimit: 2 });
  const text = value => [{ type: 'text', text: value }];
  const [tool] = progress.wrap([{ name, async execute(_id, { value }) { return { content: text(value) }; } }]);
  async function send(id, input, overrides = {}) {
    const result = await tool.execute(id, input);
    progress.observe({ toolName: name, toolCallId: id, isError: false, isSynthetic: false,
      message: { role: 'toolResult', toolCallId: id, content: result.content }, ...overrides });
  }
  return { progress, send };
}

test('identical authentic navigation results pause a reviewer without forgetting prior evidence', async () => {
  const { progress, send } = harness();
  const lookup = { path: 'src', pattern: 'dispatch', value: '{"hits":[]}' };
  await send('one', lookup);
  await send('two', lookup);
  assert.equal(progress.stalled, false);
  await send('three', lookup);
  assert.equal(progress.stalled, true);
  progress.continue();
  await send('four', lookup);
  await send('different', { ...lookup, pattern: 'keepDefault' });
  assert.equal(progress.stalled, false);
  await send('five', lookup);
  await send('six', lookup);
  assert.equal(progress.stalled, true);
});

test('synthetic, altered or unsuccessful receipts cannot trigger a navigation pause', async () => {
  const { progress, send } = harness();
  const lookup = { path: 'src', pattern: 'dispatch', value: '{"hits":[]}' };
  await send('one', lookup);
  await send('synthetic', lookup, { isSynthetic: true });
  await send('wrong-result', lookup, { message: { role: 'toolResult', toolCallId: 'wrong-result', content: [{ type: 'text', text: 'changed' }] } });
  await send('failed', lookup, { isError: true });
  await send('two', lookup);
  assert.equal(progress.stalled, false);
});

test('a fresh citation handle on the same page is not new source evidence', async () => {
  const progress = observeNavigationProgress({ repeatLimit: 2 });
  const [tool] = progress.wrap([{ name: 'source_read', async execute(id) {
    return { content: [{ type: 'text', text: `[citeId="${id}" | range foo#L1]\nsource` }] };
  } }]);
  for (const id of ['C1', 'C2', 'C3']) {
    const result = await tool.execute(id, { path: 'foo', limit: 10 });
    progress.observe({ toolName: tool.name, toolCallId: id, isError: false, isSynthetic: false,
      message: { role: 'toolResult', toolCallId: id, content: result.content } });
  }
  assert.equal(progress.stalled, true);
});

test('an embedded callback never counts different lookups with an ambiguous identical result', async () => {
  const progress = observeNavigationProgress({ repeatLimit: 1 });
  const [tool] = progress.wrap([{ name: 'source_grep', execute: () => ({ content: [{ type: 'text', text: '{"hits":[]}' }] }) }]);
  const first = { path: 'settings.txt', pattern: 'alpha' }, second = { ...first, pattern: 'beta' };
  const report = result => progress.observe({ toolName: 'source_grep', isError: false, result });
  report(await tool.execute('first', first));
  const result = await tool.execute('repeat', first);
  await tool.execute('different', second);
  report(result);
  report(result);
  assert.equal(progress.stalled, false);
  report(await tool.execute('confirmed', first));
  assert.equal(progress.stalled, true);
});

test('unbound history counts only authentic receipts from the current checklist progress', async () => {
  let saved = 0, settleOldLookup;
  const progress = observeNavigationProgress({ repeatLimit: 2, unboundNavigation: {
    progress: () => saved, matches: () => true, continuation: 'Continue the checklist.',
  } });
  const [tool] = progress.wrap([{ name: 'source_read', async execute(_id, { page }) {
    if (page === 'old') await new Promise(resolve => { settleOldLookup = resolve; });
    return { content: [{ type: 'text', text: page }] };
  } }]);
  async function send(page, overrides = {}) {
    const result = await tool.execute(page, { page });
    progress.observe({ toolName: tool.name, toolCallId: page, isError: false, isSynthetic: false,
      message: { role: 'toolResult', toolCallId: page, content: result.content }, ...overrides });
  }
  const old = send('old');
  progress.continue();
  settleOldLookup();
  await old;
  await send('synthetic', { isSynthetic: true });
  await send('first-new');
  assert.equal(progress.stalled, false);
  saved++;
  await send('next-batch-one');
  assert.equal(progress.stalled, false);
  await send('next-batch-two');
  assert.equal(progress.stalled, true);
  assert.equal(progress.continuation, 'Continue the checklist.');
});

test('a stalled requirement reviewer gets one continuation in the original private session', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-navigation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const invocations = [];
  let submitted = false;
  const runEmbeddedAgent = async params => {
    invocations.push(params);
    const bound = reviewTaskTools(params);
    async function call(name, id) {
      const tool = bound.find(item => item.name === name);
      const result = await tool.execute(id, { path: 'src', pattern: 'dispatch' });
      params.onAgentToolResult({ toolName: name, result, isError: false });
    }
    if (invocations.length === 1) {
      for (let i = 0; i < 20 && !params.abortSignal.aborted; i++) await call('source_grep', `query-${i}`);
      assert.equal(params.abortSignal.aborted, true);
    } else {
      assert.match(params.prompt, /Reuse those reads and any saved submissions/u);
      await call('submit_frame_proposal', 'proposal');
    }
    return { payloads: [], meta: { aborted: params.abortSignal.aborted } };
  };
  const factory = createOpenClawReviewerFactory({ runtime: { version: '2026.7.1-2', agent: {} } }, {
    runEmbeddedAgent, reviewerModel: 'fixture/model',
  });
  await factory.requirementFrame({ projectRoot: root, taskId: 'navigation-fixture', reviewer: { timeoutMs: 15000 } }, {
    cwd: root, outputDir: root, prompt: 'Find the original behavior.', systemPrompt: '', active() {},
    onAssistantMessageStart() {}, isComplete: () => submitted,
    tools: [{ name: 'source_grep', execute: () => ({ content: [{ type: 'text', text: '{"hits":[]}' }] }) },
      { name: 'submit_frame_proposal', execute() { submitted = true; return { content: [{ type: 'text', text: 'saved' }] }; } }],
  });
  assert.equal(submitted, true);
  assert.equal(invocations.length, 2);
  assert.equal(invocations[1].sessionId, invocations[0].sessionId);
  assert.equal(invocations[1].sessionFile, invocations[0].sessionFile);
  assert.notEqual(invocations[1].runId, invocations[0].runId);
});

test('a Stop continuation keeps saved decisions and accepts the remaining result', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-stop-navigation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'settings.txt'), 'Use the existing default.\n');
  let attempts = 0;
  const result = await runProtocolTask({ task: { id: 'navigation-fixture', basisFiles: [] }, root, workspaceRoot: root, outputDir: root,
    deadlineAt: Date.now() + 15000,
    definition: { prompt: 'Verify both conditions.', tools: () => [{ name: 'save_verdict', description: 'Record a verified condition',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      submit({ id }, { state }) {
        state.receipts.push(id);
        if (id === 'second') { state.complete = true; state.result = [...state.receipts]; }
        return { saved: true };
      },
    }] },
    async nativeRun(worker) {
      const source = worker.tools.find(tool => tool.name === 'source_grep');
      const save = worker.tools.find(tool => tool.name === 'save_verdict');
      attempts++;
      if (attempts > 1) {
        assert.match(JSON.parse(worker.prompt).instruction, /saved submissions/u);
        await save.execute('saved-second', { id: 'second' });
        return;
      }
      await save.execute('saved-first', { id: 'first' });
      for (let i = 0; i < 20 && !worker.isComplete(); i++) {
        const id = `query-${i}`;
        const result = await source.execute(id, { path: 'settings.txt', pattern: 'unsupported input' });
        worker.observeResult({ toolName: source.name, toolCallId: id, isError: false, isSynthetic: false,
          message: { role: 'toolResult', toolCallId: id, content: result.content } });
      }
      assert.equal(worker.isComplete(), true);
    },
  });
  assert.equal(attempts, 2);
  assert.deepEqual(result.result, ['first', 'second']);
});
