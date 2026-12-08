import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createOpenClawRuntime } from '../lib/openclaw/runtime.mjs';
import { loadPublicToolArgumentsValidator } from '../lib/openclaw/compat-2026.7.1-2.mjs';
import { observeReviewTaskReceipt, registerTaskTools } from '../lib/openclaw/task-tools.mjs';
import { toolText } from '../lib/review-task/source-tools.mjs';
import { frameCheckFamilies, readStopFrame, readStopRepairFrame, validateChecks, validateProposal } from '../lib/runtime-v2/requirement-frame.mjs';
import { captureTaskStart, taskChanges, taskStartManifestPath } from '../lib/runtime-v2/task-changes.mjs';
import { ensureTask, findTask, withTaskState } from '../lib/runtime-v2/task-store.mjs';
import { atomicWriteJson, sha256 } from '../lib/runtime-v2/utils.mjs';
import { loadConfig } from '../lib/runtime-corrector.mjs';
import { correctionFixtureRuntime } from './support/openclaw-project-scope.mjs';

const pluginRoot = fileURLToPath(new URL('../', import.meta.url));
test('a proposal can repair an unproved prohibition on changing a named implementation', async () => {
  const evidence = [{ path: 'src/delivery.mjs', startLine: 1, endLine: 3 }];
  const facts = { statement: 'The public caller delegates to delivery.onReply.', contractCell: 'owner_signature', evidence, confidence: 0.9 };
  const originals = ['Keep the existing behavior in the standard configuration.'];
  const evaluate = value => validateProposal(value, 1, async () => 3, originals);
  const refusal = await evaluate({ guidance: [facts, {
    ...facts, statement: 'Do NOT change delivery.onReply itself; only change its caller.',
  }, {
    ...facts, statement: 'delivery.onReply is shared. Do not silently add request checks to it; keep them in the caller.',
  }], scenarios: [] });
  assert.deepEqual(refusal.candidates.map(row => row.id), ['P1-G1']);
  assert.equal(refusal.issues[0].pointer, '/guidance/1/statement');
  assert.equal(refusal.issues[1].pointer, '/guidance/2/statement');
  const accepted = await evaluate({ guidance: [facts], scenarios: [{
    kind: 'preservation', given: 'The standard configuration is active.', when: 'Call delivery.onReply with a valid reply.',
    then: 'The existing return value is preserved.', quote: originals[0], entryPoint: { path: evidence[0].path, symbol: 'delivery.onReply' },
    contractCell: 'compatibility_scope', evidence, confidence: 0.9,
  }] });
  assert.equal(accepted.issues.length, 0);
  assert.deepEqual(accepted.candidates.map(row => row.id), ['P1-G1', 'P1-S1']);
});
const userText = 'Preserve  empty\ninput behavior.';
const digest = data => createHash('sha256').update(data).digest('hex');
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
});
const guidance = (statement, confidence = 0.9, evidence = [{ path: 'app.js', startLine: 1, endLine: 1 }]) =>
  ({ statement, contractCell: 'values_defaults', evidence, confidence });
const scenario = (given, confidence = 0.9, quote = 'empty input') =>
  ({ kind: 'preservation', quote, given, when: 'called', then: 'use the default', confidence });
const ordinaryProposal = () => ({ guidance: [guidance('Use the existing default')], scenarios: [] });
const review = (item, decision = 'select') => ({ id: item.id, decision, reason: 'scripted' });
const selectAll = items => ({ reviews: items.map(item => review(item)), finish: true });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t, { repository = true, nativeHooks = false, enabled = true, proposers = 1, timeoutMs = 10000, pluginConfig = {},
  archive = true, shadowMode = false, inject = true, locale = 'en', workflowDocument = false, nativePromptBeforePersist = false,
  blocking, projectScopeTaskId, checks = false, stopPolicy = '', files = {}, propose = ordinaryProposal, check = () => ({ checks: [] }), select = selectAll, challenge = () => ({ guidance: [], scenarios: [] }), afterSubmission = async () => {},
  authenticSourceReceipts = false } = {}) {
  const projectRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rc-frame-test-')));
  const cfg = path.join(projectRoot, '.runtime-corrector', 'config.yaml');
  const config = () => fs.writeFile(cfg, `version: 2
artifacts: ${workflowDocument ? `
  - name: proposal
    stage: proposal
    patterns: [proposal.md]
    rules:
      enabled: false
    review:
      enabled: true` : '[]'}
locale: ${locale}
dynamicGroundTruth:
  enabled: false
artifactCorrection:
  originalRequirementsEnabled: ${archive}
stopCorrection:
  enabled: false
  waitMode: assessment
${stopPolicy}shadowMode: ${shadowMode}
requirementFrame:
  enabled: ${enabled}
${blocking === undefined ? '' : `  blocking: ${blocking}\n`}  inject: ${inject}
  checks: ${checks}
  proposers: ${proposers}
  timeoutMs: ${timeoutMs}
reviewers:
  defaults:
    model: fixture/scripted
`);
  await fs.mkdir(path.dirname(cfg));
  await config();
  await fs.writeFile(path.join(projectRoot, '.gitignore'), '.runtime-correction/\nhost-state/\nnative.jsonl\n');
  await fs.writeFile(path.join(projectRoot, 'app.js'), 'export const fallback = 1;\n');
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(projectRoot, file)), { recursive: true });
    await fs.writeFile(path.join(projectRoot, file), text);
  }
  if (repository) {
    git(projectRoot, 'init', '-q');
    git(projectRoot, 'config', 'core.autocrlf', 'false');
    git(projectRoot, 'add', '.');
    git(projectRoot, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'start');
  }
  const sessionId = 'business-session', sessionKey = 'agent:main:business';
  const dir = path.join(projectRoot, '.runtime-correction', 'requirement-frame', digest(sessionId).slice(0, 24));
  const transcript = path.join(projectRoot, 'native.jsonl');
  const messages = [{ type: 'session', id: sessionId }], calls = [], warnings = [], progress = [], business = [];
  const saveTranscript = () => fs.writeFile(transcript, messages.map(JSON.stringify).join('\n') + '\n');
  const validator = process.env.RC_OPENCLAW_HOST_ROOT ? await loadPublicToolArgumentsValidator() : null;
  let toolFactory, turn = 0;
  const api = {
    config: {}, pluginConfig,
    logger: { warn: text => warnings.push(text) }, registerTool: factory => { toolFactory = factory; },
    runtime: { version: '2026.7.1-2', state: { resolveStateDir: () => path.join(projectRoot, 'host-state') },
      agent: { resolveAgentWorkspaceDir: () => projectRoot,
        session: { resolveStorePath: () => path.join(projectRoot, 'sessions.json'), getSessionEntry: async () => ({ sessionId }),
          resolveSessionFilePath: () => transcript, runWithWorkAdmission: async ({ signal }, run) => run(signal) },
        async runEmbeddedAgent(params) {
          const tools = new Map((toolFactory(params) ?? []).map(tool => [tool.name, tool]));
          const kind = params.prompt.startsWith('[REQUIREMENT_FRAME_SELECTOR]') ? 'selection'
            : params.prompt.startsWith('[CORRECTION_CHECK_PROPOSAL]') ? 'check' : 'proposal';
          const invocation = { kind, params, names: [...tools.keys()], startedAt: performance.now() };
          calls.push(invocation);
          let sequence = 0;
          const call = async (name, args) => {
            const toolCallId = authenticSourceReceipts ? 'scripted-' + ++sequence : 'scripted';
            const result = await tools.get(name).execute(toolCallId, args, params.abortSignal);
            if (authenticSourceReceipts && name === 'source_read') observeReviewTaskReceipt({
              toolName: name, toolCallId, isSynthetic: false, isError: result.isError === true,
              message: { role: 'toolResult', toolCallId, content: result.content },
            }, params);
            return result;
          };
          const args = kind === 'proposal' ? await (params.prompt.startsWith('[REQUIREMENT_FRAME_COUNTEREXAMPLE]') ? challenge : propose)({ params, call, ordinal: Number(path.basename(params.cwd).slice(-1)) })
            : kind === 'check' ? await check({ params, call, family: path.basename(params.cwd).slice('check-'.length) })
              : await select(JSON.parse(params.prompt.split('Candidates:\n')[1].split('\n\n')[0]), params, call);
          const name = kind === 'selection' ? 'submit_frame_selection' : 'submit_frame_proposal';
          await call(name, validator ? validator.validateToolArguments(tools.get(name), { name, arguments: args }) : args);
          params.onAgentToolResult({ isError: false });
          await afterSubmission({ kind, params });
          invocation.finishedAt = performance.now();
          return { payloads: [], meta: {} };
        },
      },
    },
  };
  registerTaskTools(api);
  const sharedState = {};
  const runtime = correctionFixtureRuntime(createOpenClawRuntime, projectScopeTaskId)(api, {
    pluginRoot, nativeHooks, sharedState, stopStartCompatibility: async () => null,
    compatibility: async () => ({ emitAgentEvent: event => progress.push(event), markDiagnosticSessionProgress() {} }),
  });
  t.after(async () => {
    await runtime.dispose();
    await runtime.waitForBackgroundReviews();
    await fs.rm(projectRoot, { recursive: true, force: true });
  });
  const ctx = { agentId: 'main', sessionId, sessionKey, workspaceDir: projectRoot, trigger: 'user' };
  return { projectRoot, sessionId, dir, calls, warnings, progress, business, config, ctx, runtime,
    get pool() { return sharedState.reviewerAgentPool; },
    get state() { return sharedState.states.get(`main:${sessionId}`); },
    async recordInput(text, provenance) {
      const id = `u${++turn}`;
      messages.push({ type: 'message', id, parentId: turn === 1 ? null : `u${turn - 1}`,
        message: { role: 'user', content: text, ...(provenance ? { provenance } : {}) } });
      await saveTranscript();
    },
    async prompt(text = userText, overrides = {}, provenance) {
      const id = `u${++turn}`;
      const message = { type: 'message', id, parentId: turn === 1 ? null : `u${turn - 1}`,
        message: { role: 'user', content: text, idempotencyKey: `${overrides.runId ?? id}:user`, ...(provenance ? { provenance } : {}) } };
      const prompt = () => runtime.prompt({ prompt: text }, { ...ctx, runId: id, ...overrides });
      if (nativeHooks && nativePromptBeforePersist) {
        await saveTranscript();
        const result = await prompt();
        messages.push(message);
        await saveTranscript();
        return result;
      }
      messages.push(message);
      if (nativeHooks) await saveTranscript();
      return prompt();
    },
    async firstRequest(text = userText, { signal = new AbortController().signal, runId = `u${turn + 1}`, provenance } = {}) {
      await runtime.beforeDispatch({ sessionKey, runId, ctx: { SessionKey: sessionKey, AgentId: 'main',
        MessageSid: runId, RawBody: text, InputProvenance: provenance } }, { abortSignal: signal });
      // The MA agent hook carries the run identity. Cancellation belongs to chat.send.
      await runtime.beforeModelResolve({ prompt: `Host context\n${text}` }, { ...ctx, runId });
      if (signal.aborted) return;
      const result = await this.prompt(text, { runId }, provenance);
      const frame = JSON.parse(await fs.readFile(path.join(dir, 'frame.json'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return 'null';
        throw error;
      }));
      const request = { runId, text: [result?.prependContext, text].filter(Boolean).join('\n\n'), frame };
      business.push(request);
      return request;
    },
    toolResult(toolCallId, context = {}, result = { content: [{ type: 'text', text: 'original tool result' }], details: { kept: true } }) {
      return runtime.toolResult({ toolName: 'read', toolCallId, args: { path: 'app.js' }, result }, { ...ctx, runId: `u${turn}`, ...context });
    },
    async deliveries() {
      const text = await fs.readFile(path.join(dir, 'deliveries.jsonl'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return text.split('\n').filter(Boolean).map(JSON.parse);
    },
    async frame() {
      await runtime.waitForBackgroundReviews();
      const text = await fs.readFile(path.join(dir, 'frame.json'), 'utf8').catch(error => {
        throw new Error(`No frame after ${calls.length} model calls. Warnings: ${JSON.stringify(warnings)}`, { cause: error });
      });
      return JSON.parse(text);
    },
  };
}

async function blockingReuseFixture(t, options) {
  const taskId = 'admitted-implementation';
  const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true, projectScopeTaskId: taskId, ...options });
  const project = { projectRoot: f.projectRoot, taskId };
  await ensureTask({ ...project, sessionId: f.sessionId, explicitTaskId: taskId });
  assert.equal(await captureTaskStart(project), true);
  await f.recordInput('Confirmed requirement: preserve the default input.');
  return { f, project };
}

test('an exact blocking redispatch reuses one prepared brief and gives each MA run its own prompt delivery', async t => {
  const confirmedChange = 'Confirmed requirement: preserve the exported fallback entry.';
  const generated = [];
  const { f, project } = await blockingReuseFixture(t, { propose({ params }) {
    const statement = params.prompt.includes(confirmedChange) ? 'Check the exported fallback entry' : 'Use the existing default';
    if (!params.prompt.startsWith('[REQUIREMENT_FRAME_COUNTEREXAMPLE]')) generated.push(statement);
    return { guidance: [guidance(statement)], scenarios: [] };
  } });
  const request = 'Implement the confirmed task.\r\nKeep unchanged behavior.';
  const first = await f.firstRequest(request, { runId: 'coding-1' });
  assert.ok(first.frame.blockingReuse);
  await f.recordInput('Advance the internal workflow phase.', { kind: 'internal_system' });
  const repeat = await f.firstRequest(request, { runId: 'coding-2' });
  assert.equal(repeat.frame.runId, first.runId);
  assert.equal(repeat.text, first.text);
  assert.match(repeat.text, /Use the existing default/u);
  assert.deepEqual(generated, ['Use the existing default']);

  await f.recordInput(confirmedChange);
  await withTaskState(project, state => {
    state.groundTruth.version++;
    state.groundTruth.digest = sha256(confirmedChange);
  });
  const revised = await f.firstRequest(request, { runId: 'coding-3' });
  assert.equal(revised.frame.runId, revised.runId);
  assert.notEqual(revised.frame.blockingReuse.key, first.frame.blockingReuse.key);
  assert.match(revised.text, /Check the exported fallback entry/u);
  assert.equal(revised.text.endsWith(request), true);
  assert.deepEqual(generated, ['Use the existing default', 'Check the exported fallback entry']);

  const delivered = await f.deliveries();
  assert.deepEqual(delivered.map(({ runId }) => runId), ['coding-1', 'coding-2', 'coding-3']);
  assert.equal(delivered[0].text, delivered[1].text);
  for (const [index, delivery] of delivered.entries()) {
    assert.equal([delivery.text, request].join('\n\n'), f.business[index].text);
  }
});

test('blocking preparation regenerates for changed bytes, unusable frames and an unverified task start', async t => {
  const { f, project } = await blockingReuseFixture(t);
  const file = path.join(f.dir, 'frame.json');
  const request = 'Implement the confirmed task.\r\nKeep unchanged behavior.';
  const first = await f.firstRequest(request, { runId: 'first' });
  const differentBytes = request.replace('\r\n', '\n');
  const different = await f.firstRequest(differentBytes, { runId: 'different-bytes' });
  assert.equal(different.frame.runId, different.runId);
  assert.notEqual(different.frame.blockingReuse.key, first.frame.blockingReuse.key);

  await fs.writeFile(file, '{broken json');
  const repaired = await f.firstRequest(differentBytes, { runId: 'after-corruption' });
  assert.equal(repaired.frame.runId, repaired.runId);
  assert.equal(repaired.text, different.text);

  const { blockingReuse, ...unpublished } = repaired.frame;
  unpublished.selectionCoverage.publishable = false;
  await atomicWriteJson(file, { ...unpublished, blockingReuse: { ...blockingReuse, frameDigest: sha256(unpublished) } });
  const republished = await f.firstRequest(differentBytes, { runId: 'after-unpublishable' });
  assert.equal(republished.frame.runId, republished.runId);
  assert.equal(republished.text, different.text);

  await fs.unlink(taskStartManifestPath(project.projectRoot, project.taskId));
  const unverifiedStart = await f.firstRequest(differentBytes, { runId: 'without-start-manifest' });
  assert.equal(unverifiedStart.frame.runId, unverifiedStart.runId);
  assert.equal(unverifiedStart.frame.blockingReuse, undefined);
  assert.equal(unverifiedStart.text, different.text);
  assert.equal(f.calls.filter(call => call.kind === 'selection').length, 5);
  assert.deepEqual((await f.deliveries()).map(({ runId }) => runId),
    ['first', 'different-bytes', 'after-corruption', 'after-unpublishable', 'without-start-manifest']);
});

test('1. explicitly converges all candidates before sorting and renumbering', async t => {
  const f = await fixture(t, { proposers: 3, propose: ({ ordinal }) => ({
    guidance: Array.from({ length: 6 }, (_, i) => guidance(`P${ordinal} G${i}`, i === 0 ? 1 : 0.9)),
    scenarios: Array.from({ length: 6 }, (_, i) => scenario(`P${ordinal} S${i}`, i === 0 ? 1 : 0.9)),
  }), select: items => {
    const ranked = type => items.filter(x => x.type === type).sort((a,b) => Number(!/0$/.test(a.statement ?? a.given))-Number(!/0$/.test(b.statement ?? b.given)));
    const kept = new Set([...ranked('guidance').slice(0,10), ...ranked('scenario').slice(0,6)].map(x => x.id));
    return { reviews: items.map(x => kept.has(x.id) ? review(x) : { ...review(x, 'covered'), coveredBy: items.find(y => kept.has(y.id) && y.type === x.type).id }) };
  } });
  await f.prompt();
  const result = await f.frame();
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.counts, { proposed: 36, valid: 36, selected: 16 });
  assert.deepEqual(result.guidance.map(item => [item.id, item.statement]),
    [['G1', 'P1 G0'], ['G2', 'P2 G0'], ['G3', 'P3 G0'], ['G4', 'P1 G1'], ['G5', 'P1 G2'],
      ['G6', 'P1 G3'], ['G7', 'P1 G4'], ['G8', 'P1 G5'], ['G9', 'P2 G1'], ['G10', 'P2 G2']]);
  assert.deepEqual(result.scenarios.map(item => [item.id, item.given]),
    [['S1', 'P1 S0'], ['S2', 'P2 S0'], ['S3', 'P3 S0'], ['S4', 'P1 S1'], ['S5', 'P1 S2'], ['S6', 'P1 S3']]);
  assert.equal(new Set(f.calls.map(({ params }) => params.sessionId)).size, 5);
  for (const { kind, params, names } of f.calls) {
    assert.notEqual(params.sessionId, f.sessionId);
    assert.equal(params.model, 'scripted');
    assert.equal(params.config.agents.list.find(agent => agent.id === 'main').workspace, params.cwd);
    assert.deepEqual(params.toolsAllow, names);
    assert.deepEqual(names, ['source_read', 'source_grep', 'source_find', 'source_ls', 'semantic_graph',
      kind === 'proposal' ? 'submit_frame_proposal' : 'submit_frame_selection']);
  }
  assert.equal((await fs.readdir(path.join(f.dir, 'raw'))).length, 5);
});

test('the Gateway Agent limit bounds concurrent proposers without reducing the proposal count', { timeout: 15000 }, async t => {
  let release, twoStarted, running = 0, peak = 0;
  const ready = new Promise(resolve => { twoStarted = resolve; });
  const batch = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, { proposers: 3, timeoutMs: 14000, pluginConfig: { agentConcurrency: 2 },
    async propose({ ordinal }) {
      peak = Math.max(peak, ++running);
      if (running === 2) twoStarted();
      try {
        await batch;
        return { guidance: [guidance(`Preserve original behavior ${ordinal}`)], scenarios: [] };
      } finally { running--; }
    },
  });
  await f.prompt();
  await ready;
  await delay(75);
  assert.equal(f.calls.length, 2);
  release();
  const frame = await f.frame();
  assert.equal(peak, 2);
  assert.equal(frame.status, 'ready');
  assert.equal(frame.proposalReview.completed, 3);
  assert.equal(frame.proposalReview.total, 3);
  assert.equal(frame.guidance.length, 3);
});

test('code proposers acquire their slots before document checks start', { timeout: 15000 }, async t => {
  const proposalBlocked = deferred(), allowDelayedProposal = deferred(), threeProposals = deferred(), checkStarted = deferred();
  const release = Array.from({ length: 3 }, deferred);
  let started = 0, checkDirectories = 0;
  const f = await fixture(t, {
    proposers: 3, checks: true, timeoutMs: 14000, pluginConfig: { agentConcurrency: 3 },
    files: { 'AGENTS.md': 'Always run the tests before finishing.\n' },
    async propose({ ordinal }) {
      if (++started === 3) threeProposals.resolve();
      await release[ordinal - 1].promise;
      return ordinaryProposal();
    },
    check() {
      checkStarted.resolve();
      return { checks: [] };
    },
  });
  const mkdir = fs.mkdir;
  t.mock.method(fs, 'mkdir', async (directory, ...args) => {
    const name = path.basename(directory);
    if (path.basename(path.dirname(directory)).startsWith('rc-frame-')) {
      if (name === 'proposal-2') {
        proposalBlocked.resolve();
        await allowDelayedProposal.promise;
      }
      if (name.startsWith('check-')) checkDirectories++;
    }
    return mkdir(directory, ...args);
  });
  try {
    await f.prompt();
    await proposalBlocked.promise;
    assert.equal(checkDirectories, 0);
    allowDelayedProposal.resolve();
    await threeProposals.promise;
    assert.deepEqual(f.calls.map(call => call.kind), ['proposal', 'proposal', 'proposal']);
    release[0].resolve();
    await checkStarted.promise;
    assert.equal(f.calls[3].kind, 'check');
  } finally {
    allowDelayedProposal.resolve();
    for (const proposal of release) proposal.resolve();
  }
  assert.equal((await f.frame()).proposalReview.completed, 5);
});

test('2. drops unsupported ranges, quotes, fields and guidance over 4000 characters before selection', async t => {
  const f = await fixture(t, { propose: () => ({
    guidance: [
      guidance('mixed', 0.9, [{ path: 'app.js', startLine: 1, endLine: 1 }, { path: 'missing', startLine: 1, endLine: 1 }]),
      guidance('missing', 0.9, [{ path: 'missing', startLine: 1, endLine: 1 }]),
      guidance('out of range', 0.9, [{ path: 'app.js', startLine: 1, endLine: 3 }]),
      { ...guidance('bad cell'), contractCell: 'wrong' },
      guidance('x'.repeat(4001)),
    ],
    scenarios: [scenario('good'), scenario('made up', 0.9, 'absent'), { ...scenario('bad kind'), kind: 'wrong' }],
  }), select: items => {
    assert.deepEqual(items.map(({ id, type }) => [id, type]), [['P1-G1', 'guidance'], ['P1-S1', 'scenario']]);
    assert(items.every(item => !Object.hasOwn(item, 'confidence')));
    return selectAll(items);
  } });
  await f.prompt();
  const result = await f.frame();
  assert.deepEqual(result.counts, { proposed: 8, valid: 2, selected: 2 });
  assert.deepEqual(result.guidance[0].evidence, [{ path: 'app.js', startLine: 1, endLine: 1 }]);
  assert.equal(result.scenarios[0].quote, 'empty input');
});

test('3. incomplete selection is repaired and explicitly selected low confidence is retained', async t => {
  let calls = 0;
  const f = await fixture(t, {
    propose: () => ({ guidance: [guidance('keep', .75), guidance('low', .1), guidance('reject'), guidance('omitted')], scenarios: [] }),
    select: items => ({ reviews: (++calls === 1 ? items.slice(0,3) : items).map(x => review(x, x.statement === 'reject' ? 'reject' : 'select')), finish: true }),
  });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(calls, 2);
  assert.deepEqual(frame.guidance.map(x => x.statement), ['omitted','keep','low']);
  assert.equal(frame.selectionCoverage.complete, true);
  assert.equal(frame.selectionCoverage.dispositions.length, 4);
  assert(frame.selectionCoverage.dispositions.filter(x => x.decision === 'select').every(x => x.frameId));
});

test('the proposer can repair invalid items in the same session before selection', async t => {
  let first;
  const f = await fixture(t, { async propose({ call }) {
    const { when, ...missingOperation } = scenario('retained scenario');
    const fixed = { ...missingOperation, when };
    const siblings = Array.from({ length: 6 }, (_, index) => scenario('alternative setup ' + index));
    first = JSON.parse(toolText(await call('submit_frame_proposal', {
      guidance: [guidance('preserve the caller default')], scenarios: [missingOperation, ...siblings],
    })));
    return { guidance: [guidance('preserve the caller default')], scenarios: [fixed, ...siblings.slice(0, 5)] };
  } });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(first.accepted, false);
  assert(first.issues.some(issue => issue.pointer === '/scenarios'));
  assert(first.issues.some(issue => issue.pointer === '/scenarios/0/when'));
  assert(first.kept.includes('P1-G1'));
  assert.equal(frame.proposalReview.completed, 1);
  assert.equal(frame.status, 'ready');
  assert.equal(frame.scenarios.length, 6);
  assert(frame.scenarios.some(item => item.given === 'retained scenario' && item.when === 'called'));
  const receipts = (await fs.readFile(path.join(f.dir, 'proposal-receipts.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    .filter(receipt => receipt.proposal.endsWith('-proposal-1.json'));
  assert.deepEqual(receipts.map(receipt => [receipt.attempt, receipt.accepted]), [[1, false], [2, true]]);
});

test('blocking selection repairs a receipt failure using verified pages and accepted decisions', async t => {
  const f = await fixture(t, { blocking: true, nativeHooks: true, authenticSourceReceipts: true,
    propose: () => ({ guidance: [guidance('Keep the existing default'), guidance('Keep the original entry')], scenarios: [] }),
    async select(items, params, call) {
      if (path.basename(params.cwd) === 'selection') {
        await call('source_read', { path: 'app.js', offset: 1 });
        await call('submit_frame_selection', { reviews: [review(items[0])], finish: false });
        throw Object.assign(new Error('A later receipt could not be matched'), { code: 'REVIEWER_RECEIPT_MISMATCH' });
      }
      assert.match(params.prompt, /Verified task-start pages already read/u);
      assert.match(params.prompt, /export const fallback = 1/u);
      assert.match(params.prompt, /"unresolved":\["P1-G2"\]/u);
      return { reviews: [review(items[0], 'reject'), review(items[1])], finish: true };
    },
  });
  const request = await f.firstRequest();
  assert.match(request.text, /Keep the existing default/u);
  assert.match(request.text, /Keep the original entry/u);
  assert.equal(request.frame.status, 'ready');
  assert.deepEqual(request.frame.selectionFailures, [{ attempt: 1, code: 'REVIEWER_RECEIPT_MISMATCH' }]);
  const reads = JSON.parse(await fs.readFile(path.join(f.dir, 'selection-source-receipts.json'), 'utf8'));
  assert.deepEqual(reads.map(({ args }) => args), [{ path: 'app.js', offset: 1 }]);
  await f.runtime.waitForBackgroundReviews();
  assert.equal((await f.deliveries())[0].channel, 'run_start');
});

test('blocking selection delivers only accepted findings when recovery still has gaps', async t => {
  const f = await fixture(t, { blocking: true, nativeHooks: true,
    propose: () => ({ guidance: [guidance('Verified default'), guidance('Still missing evidence')], scenarios: [] }),
    async select(items, params, call) {
      if (path.basename(params.cwd) === 'selection')
        await call('submit_frame_selection', { reviews: [review(items[0])], finish: false });
      throw Object.assign(new Error('A receipt could not be matched'), { code: 'REVIEWER_RECEIPT_MISMATCH' });
    },
  });
  const request = await f.firstRequest();
  assert.equal(request.frame.status, 'partial');
  assert.equal(request.frame.reason, 'SELECTION_INCOMPLETE');
  assert.deepEqual(request.frame.selectionCoverage.dispositions.map(item => item.decision), ['select', 'pending']);
  assert.match(request.text, /Verified default/u);
  assert.doesNotMatch(request.text, /Still missing evidence/u);
  await f.runtime.waitForBackgroundReviews();
  assert.equal((await f.deliveries())[0].channel, 'run_start');
});

test('4. no Git HEAD records NO_GIT_HEAD without model calls', async t => {
  const f = await fixture(t, { repository: false });
  await f.prompt();
  const result = await f.frame();
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'NO_GIT_HEAD');
  assert.equal(f.calls.length, 0);
});

test('5. export leaves Git status and index intact and removes its temporary directory', async t => {
  const f = await fixture(t);
  const index = path.join(f.projectRoot, '.git', 'index');
  await fs.writeFile(path.join(f.projectRoot, 'app.js'), 'staged contents\n');
  git(f.projectRoot, 'add', 'app.js');
  await fs.writeFile(path.join(f.projectRoot, 'app.js'), 'unstaged contents\n');
  const status = git(f.projectRoot, 'status', '--porcelain');
  const before = digest(await fs.readFile(index));
  await f.prompt();
  assert.equal((await f.frame()).status, 'ready');
  assert.equal(git(f.projectRoot, 'status', '--porcelain'), status);
  assert.equal(digest(await fs.readFile(index)), before);
  for (const { params } of f.calls) await assert.rejects(fs.stat(path.dirname(params.cwd)), { code: 'ENOENT' });
});

test('6. source and semantic graph tools see only committed files and bytes', async t => {
  const f = await fixture(t, { propose: async ({ call, params }) => {
    assert(!params.prompt.includes('candidate bytes'));
    assert.match(params.prompt, /semantic_graph/u);
    const listing = JSON.parse(toolText(await call('source_ls', {})));
    assert(!listing.hits.includes('untracked.js'));
    await assert.rejects(call('source_read', { path: 'untracked.js' }), { code: 'ENOENT' });
    assert.match(toolText(await call('source_read', { path: 'app.js' })), /fallback = 1/u);
    const query = async args => JSON.parse(toolText(await call('semantic_graph', args)));
    assert.deepEqual((await query({ operation: 'definition', symbol: 'fallback' })).hits,
      [{ path: 'app.js', symbol: 'fallback', kind: 'const', line: 2 }]);
    assert.deepEqual((await query({ operation: 'dependencies', file: 'app.js' })).hits,
      [{ from: 'app.js', to: 'start.ets', kind: 'import', line: 1 }]);
    assert.deepEqual((await query({ operation: 'definition', symbol: 'candidate' })).hits, []);
    assert.equal((await query({ operation: 'dependencies', file: 'untracked.js' })).indexed, false);
    return ordinaryProposal();
  }, select: async (items, params, call) => {
    assert.match(params.prompt, /verify the decisive source lines/u);
    assert.match(toolText(await call('source_read', { path: 'app.js' })), /fallback = 1/u);
    const query = JSON.parse(toolText(await call('semantic_graph', { operation: 'definition', symbol: 'candidate' })));
    assert.deepEqual(query.hits, []);
    await assert.rejects(call('source_read', { path: 'untracked.js' }), { code: 'ENOENT' });
    return selectAll(items);
  } });
  await fs.writeFile(path.join(f.projectRoot, 'start.ets'), 'export const base = 1;\n');
  await fs.writeFile(path.join(f.projectRoot, 'app.js'), 'import "./start.ets";\nexport const fallback = 1;\n');
  git(f.projectRoot, 'add', 'app.js', 'start.ets');
  git(f.projectRoot, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'frozen graph input');
  await fs.writeFile(path.join(f.projectRoot, 'untracked.js'), 'export const candidate = 2;\n');
  await fs.writeFile(path.join(f.projectRoot, 'app.js'), 'export { candidate } from "./untracked.js";\n');
  await f.prompt();
  assert.equal((await f.frame()).status, 'ready');
});

test('a snapshot without supported graph files still uses the original proposal tools', async t => {
  const f = await fixture(t, { propose: async ({ call, params }) => {
    assert.doesNotMatch(params.prompt, /semantic_graph/u);
    assert.match(toolText(await call('source_read', { path: 'app.py' })), /fallback = 1/u);
    return { guidance: [guidance('Keep the Python fallback', 0.9, [{ path: 'app.py', startLine: 1, endLine: 1 }])], scenarios: [] };
  } });
  git(f.projectRoot, 'mv', 'app.js', 'app.py');
  await fs.writeFile(path.join(f.projectRoot, 'app.py'), 'fallback = 1\n');
  git(f.projectRoot, 'add', 'app.py');
  git(f.projectRoot, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'Python snapshot');
  await f.prompt();
  assert.equal((await f.frame()).status, 'ready');
  assert(!f.calls.some(({ names }) => names.includes('semantic_graph')));
});

test('7. model failure or timeout leaves prompt output unchanged', async t => {
  const disabled = await fixture(t, { enabled: false });
  const expected = await disabled.prompt();
  for (const reason of ['MODEL_FAILED', 'TIMEOUT']) await t.test(reason, async sub => {
    const f = await fixture(sub, { timeoutMs: 3000, propose: async ({ params }) => {
      if (reason === 'MODEL_FAILED') throw new Error('scripted model failure');
      await delay(10000, undefined, { signal: params.abortSignal });
    } });
    assert.deepEqual(await f.prompt(), expected);
    const result = await f.frame();
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, reason);
    assert.equal(f.calls.length, 1);
    await assert.rejects(fs.stat(path.dirname(f.calls[0].params.cwd)), { code: 'ENOENT' });
  });
});

test('8. new native user turns reuse a ready frame for the task-start HEAD', async t => {
  const f = await fixture(t, { nativeHooks: true });
  const task = await ensureTask({ projectRoot: f.projectRoot, sessionId: f.sessionId });
  const head = git(f.projectRoot, 'rev-parse', 'HEAD').trim();
  assert.equal(await captureTaskStart({ projectRoot: f.projectRoot, taskId: task.taskId }), true);
  await fs.writeFile(path.join(f.projectRoot, 'app.js'), 'new head\n');
  git(f.projectRoot, 'add', 'app.js');
  git(f.projectRoot, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'second head');
  await f.prompt();
  const first = await f.frame();
  assert.equal(first.status, 'ready', JSON.stringify(f.warnings));
  assert.equal(first.startHead, head);
  await f.prompt('A new real user turn.');
  assert.deepEqual(await f.frame(), first);
  assert.equal(f.calls.length, 3);
});

test('Stop retains a task-bound frame when the current change scan is unavailable', async t => {
  const f = await fixture(t, { nativeHooks: true });
  const task = await ensureTask({ projectRoot: f.projectRoot, sessionId: f.sessionId });
  const project = { projectRoot: f.projectRoot, taskId: task.taskId };
  assert.equal(await captureTaskStart(project), true);
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.status, 'ready');
  assert.equal(frame.taskId, task.taskId);
  const changes = await taskChanges({ ...project, deadlineAt: 0 });
  assert.equal(changes, null);
  const request = { ...project, sessionId: f.sessionId, startHead: changes?.startHead, review: true };
  assert.deepEqual((await readStopFrame(request)).basis.guidance, frame.guidance);
  assert.deepEqual(await readStopFrame({ ...request, taskId: 'no-start-profile' }), { reason: 'START_HEAD_UNAVAILABLE' });

  const file = path.join(f.dir, 'frame.json');
  await fs.writeFile(file, JSON.stringify({ ...frame, taskId: 'another-task' }));
  assert.deepEqual(await readStopFrame(request), { reason: 'FRAME_SCOPE_MISMATCH' });
  await fs.writeFile(file, JSON.stringify({ ...frame, startHead: '0'.repeat(40) }));
  assert.deepEqual(await readStopFrame(request), { reason: 'START_HEAD_MISMATCH' });
});

test('Stop and repair retain original entries from an earlier delivered brief of the same task', { timeout: 25000 }, async t => {
  const current = { path: 'app.js', symbol: 'current' };
  const original = { path: 'legacy.ts', symbol: 'Legacy.accepts' };
  const named = { path: 'legacy.ts', symbol: 'Legacy.lookup' };
  const testSource = "import { Legacy } from '../legacy';\nit('original lookup', () => {\n  const result = Legacy.lookup();\n  expect(result).assertEqual(1);\n});\n";
  const evidence = file => [{ path: file, startLine: 1, endLine: 1 }];
  const check = entryPoint => ({ ...scenario('an original input'), entryPoint, evidence: evidence(entryPoint.path),
    contractCell: 'compatibility_scope' });
  const sameEntryWithDifferentInput = { ...check(current), kind: 'requirement', given: 'an empty original input' };
  let secondTurn = false;
  const f = await fixture(t, { blocking: true, nativeHooks: true,
    files: { 'app.js': 'export function current() { return true }\n',
      'legacy.ts': 'export class Legacy {\n  static accepts() { return true }\n  static lookup() { return 1 }\n}\n',
      'test/legacy.test.ts': testSource },
    propose: () => secondTurn ? { guidance: [], scenarios: [sameEntryWithDifferentInput] } : {
      guidance: [guidance('Legacy.lookup owns the original lookup', .9, [{ path: 'legacy.ts', startLine: 3, endLine: 3 }])],
      scenarios: [check(original), check(current)],
    },
  });
  const project = { projectRoot: f.projectRoot, sessionId: f.sessionId };
  const task = await ensureTask(project);
  assert.equal(await captureTaskStart({ ...project, taskId: task.taskId }), true);
  const first = await f.firstRequest();
  assert.match(first.text, /Legacy\.accepts/u);
  assert.match(first.text, /Legacy\.lookup/u);
  secondTurn = true;
  const second = await f.firstRequest('Now apply the correction.');
  assert.doesNotMatch(second.text, /Legacy/u);
  const [delivered] = await f.deliveries();
  assert.equal(delivered.taskId, task.taskId);
  assert.deepEqual(delivered.originalEntries.map(item => item.entryPoint), [original, current, named]);
  const foreignEntries = [{ ...delivered.originalEntries[0], entryPoint: { ...original, symbol: 'Other.entry' } }];
  await fs.appendFile(path.join(f.dir, 'deliveries.jsonl'), [
    delivered,
    { ...delivered, taskId: 'different-task', originalEntries: foreignEntries },
    { ...delivered, startHead: '0'.repeat(40), originalEntries: foreignEntries },
    { runId: 'legacy-format', startHead: delivered.startHead, text: delivered.text },
  ].map(row => JSON.stringify(row) + '\n').join('') + '{');

  const stop = await readStopFrame({ ...project, taskId: task.taskId, startHead: first.frame.startHead, review: true });
  assert.equal(stop.preparation.carriedEntries, 3);
  assert.deepEqual(stop.basis.scenarios.map(item => [item.id, item.entryPoint]), [
    ['S1', current], ['S2', original], ['S3', current], ['E1', named],
  ]);
  assert.deepEqual(stop.basis.scenarios.filter(item => item.entryPoint.symbol === current.symbol).map(item => item.given),
    [sameEntryWithDifferentInput.given, check(current).given]);
  const frozen = stop.basis.originalContext.sources.find(source => source.path === 'test/legacy.test.ts');
  assert.equal(await fs.readFile(frozen.sourceFile, 'utf8'), testSource);
  const repair = await readStopRepairFrame({ ...project, task });
  assert.deepEqual([...repair.scenarios, ...repair.entryChecks].map(item => [item.id, item.entryPoint]),
    stop.basis.scenarios.map(item => [item.id, item.entryPoint]));
});


test('Stop and repair keep the first brief bound to an active scope before task state exists', { timeout: 25000 }, async t => {
  const taskId = 'host-admitted-before-task-state';
  const source = 'legacy.ts';
  const testFile = 'test/legacy.test.ts';
  const entryPoint = { path: source, symbol: 'Legacy.lookup' };
  let later = false;
  const f = await fixture(t, {
    blocking: true, nativeHooks: true, projectScopeTaskId: taskId,
    files: {
      [source]: 'export class Legacy {\n  static lookup() { return 1 }\n}\n',
      [testFile]: "import { Legacy } from '../legacy';\nit('lookup', () => {\n  const result = Legacy.lookup();\n  expect(result).assertEqual(1);\n});\n",
    },
    propose: () => later ? ordinaryProposal() : {
      guidance: [guidance('Legacy.lookup owns the original lookup', .9, [{ path: source, startLine: 2, endLine: 2 }])],
      scenarios: [],
    },
  });
  const project = { projectRoot: f.projectRoot, sessionId: f.sessionId };
  assert.equal(await findTask({ ...project, explicitTaskId: taskId }), null);
  const first = await f.firstRequest();
  assert.match(first.text, /Legacy\.lookup/u);
  assert.equal(first.frame.taskId, taskId);
  assert.equal(await findTask({ ...project, explicitTaskId: taskId }), null);

  const task = await ensureTask({ ...project, explicitTaskId: taskId });
  assert.equal(await captureTaskStart({ ...project, taskId }), true);
  later = true;
  await f.firstRequest('Now apply the correction.');
  const [receipt] = await f.deliveries();
  assert.equal(receipt.taskId, taskId);
  assert(receipt.originalEntries.some(item => item.reviewOrigin === 'ORIGINAL_DIRECT_CALL' && item.entryPoint.symbol === entryPoint.symbol));
  const final = await readStopFrame({ ...project, taskId, review: true });
  const entry = final.basis.scenarios.find(item => item.entryPoint?.symbol === entryPoint.symbol);
  assert.equal(entry?.reviewOrigin, 'ORIGINAL_DIRECT_CALL');
  assert.deepEqual(entry.entryPoint, entryPoint);
  const original = final.basis.originalContext.sources.find(item => item.path === testFile);
  assert.equal(await fs.readFile(original.sourceFile, 'utf8'), await fs.readFile(path.join(f.projectRoot, testFile), 'utf8'));
  const repair = await readStopRepairFrame({ ...project, task });
  assert(repair.entryChecks.some(item => item.id === entry.id && item.entryPoint.symbol === entryPoint.symbol));
});

test('9. disabled never creates the requirement-frame directory', async t => {
  const f = await fixture(t, { enabled: false });
  await f.prompt();
  await f.runtime.waitForBackgroundReviews();
  await assert.rejects(fs.stat(path.dirname(f.dir)), { code: 'ENOENT' });
  assert.equal(f.calls.length, 0);
});

for (const agentConcurrency of [1, 2]) for (const inject of [true, false]) {
  test(`MA first business request waits for frame publication (pool ${agentConcurrency}, inject ${inject})`, { timeout: 20000 }, async t => {
    const firstProposal = deferred(), releaseProposals = deferred(), selecting = deferred(), releaseSelection = deferred();
    let active = 0, peak = 0;
    const f = await fixture(t, { blocking: true, inject, nativeHooks: true, nativePromptBeforePersist: true,
      proposers: 2, timeoutMs: 16000, pluginConfig: { agentConcurrency },
      async propose({ params, ordinal }) {
        active++;
        peak = Math.max(peak, active);
        if (active === agentConcurrency) firstProposal.resolve();
        try {
          await releaseProposals.promise;
          assert(params.prompt.includes(`U1: ${userText}`));
          assert(!params.prompt.includes('Host context'));
          return { guidance: [guidance(`Current turn hint ${ordinal}`)], scenarios: [] };
        } finally { active--; }
      },
      async select(items) {
        selecting.resolve();
        await releaseSelection.promise;
        return selectAll(items);
      },
    });
    t.after(() => { releaseProposals.resolve(); releaseSelection.resolve(); });
    const sending = f.firstRequest();
    await firstProposal.promise;
    assert.equal(f.business.length, 0);
    assert.equal(f.progress[0]?.data.partialResult.views[0].text, 'Preparing the requirement brief');
    releaseProposals.resolve();
    await selecting.promise;
    assert.equal(f.business.length, 0);
    await assert.rejects(fs.stat(path.join(f.dir, 'frame.json')), { code: 'ENOENT' });
    releaseSelection.resolve();
    const request = await sending;
    assert.equal(request.frame?.runId, request.runId);
    assert.equal(request.frame?.status, 'ready');
    assert.equal(request.text.includes('Current turn hint 1'), inject);
    assert.equal(peak, agentConcurrency);
    assert.equal(f.calls.filter(call => call.params.cwd.endsWith('counterexamples')).length, 1);
    assert.equal(f.calls.filter(call => call.kind === 'selection').length, 1);
    assert.equal(await f.toolResult('after-first-model-request'), undefined);
    assert.deepEqual((await f.deliveries()).map(({ channel, runId }) => ({ channel, runId })),
      inject ? [{ channel: 'run_start', runId: request.runId }] : []);
  });
}

for (const [blocking, agentConcurrency] of [[undefined, 1], [false, 2]]) {
  test(`asynchronous MA starts its business request with RC still preparing (pool ${agentConcurrency})`, { timeout: 15000 }, async t => {
    const entered = deferred(), release = deferred();
    const f = await fixture(t, { blocking, pluginConfig: { agentConcurrency }, nativeHooks: true, async propose() {
      entered.resolve();
      await release.promise;
      return ordinaryProposal();
    } });
    t.after(release.resolve);
    const first = await f.firstRequest();
    await entered.promise;
    assert.equal(first.text, userText);
    assert.equal(first.frame, null);
    assert.equal(f.progress.length, 0);
    release.resolve();
    assert.equal((await f.frame()).status, 'ready');
  });
}

test('a new MA user request gets a fresh brief, and an RC repair skips preparation', { timeout: 20000 }, async t => {
  const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true, propose: ({ params }) => {
    const statement = params.prompt.includes('U2: Add the second requirement.') ? 'Second turn hint' : 'First turn hint';
    return { guidance: [guidance(statement)], scenarios: [] };
  } });
  const first = await f.firstRequest();
  assert.match(first.text, /First turn hint/u);
  const runId = `rc-stop-${'a'.repeat(64)}`;
  const repair = await f.firstRequest('Continue the original correction', { runId, provenance: { kind: 'internal_system' } });
  assert.equal(repair.text, 'Continue the original correction');
  assert.equal(repair.frame.runId, first.runId);
  assert.equal(f.calls.length, 3);
  const second = await f.firstRequest('Add the second requirement.');
  assert.match(second.text, /Second turn hint/u);
  assert.doesNotMatch(second.text, /First turn hint/u);
  assert.equal(second.frame.userMessageCount, 2);
  assert.equal(f.calls.length, 6);
});

for (const fail of ['empty', 'model']) {
  test(`MA resumes its original input after ${fail} preparation`, { timeout: 15000 }, async t => {
    const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true, propose() {
      if (fail === 'model') throw new Error('scripted model failure');
      return { guidance: [], scenarios: [] };
    } });
    const request = await f.firstRequest();
    assert.equal(request.text, userText);
    assert.equal(request.frame.reason, fail === 'empty' ? 'NO_VALID_ITEM' : 'MODEL_FAILED');
    assert.match(f.progress.at(-1)?.data.meta, fail === 'empty' ? /no publishable brief/u : /generation failed/u);
    assert.deepEqual(await f.deliveries(), []);
  });
}

test('waiting for an RC slot consumes the MA preparation budget', { timeout: 15000 }, async t => {
  const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true,
    timeoutMs: 2500, pluginConfig: { agentConcurrency: 1 } });
  const locked = deferred(), release = deferred();
  const occupant = f.pool.run(() => { locked.resolve(); return release.promise; }, { deadlineAt: Date.now() + 12000 });
  t.after(release.resolve);
  await locked.promise;
  const request = await f.firstRequest();
  assert.equal(request.text, userText);
  assert.match(f.progress.at(-1)?.data.meta, /preparation timed out/u);
  release.resolve();
  await occupant;
  await f.runtime.waitForBackgroundReviews();
  assert.equal(f.calls.length, 0);
});

test('blocking MA honors the serial cooldown across the private frame runs', { timeout: 15000 }, async t => {
  const agentCooldownMs = 80;
  const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true, proposers: 2,
    pluginConfig: { agentConcurrency: 1, agentCooldownMs } });
  const request = await f.firstRequest();
  assert.equal(request.frame?.status, 'ready');
  assert.match(request.text, /Use the existing default/u);
  assert.equal(f.calls.length, 4);
  for (let index = 1; index < f.calls.length; index++) {
    const interval = f.calls[index].startedAt - f.calls[index - 1].finishedAt;
    assert(interval >= agentCooldownMs, 'private frame runs were only ' + interval + ' ms apart');
  }
  assert.deepEqual((await f.deliveries()).map(({ channel, runId }) => ({ channel, runId })),
    [{ channel: 'run_start', runId: request.runId }]);
});

test('serial cooldown consumes the blocking MA preparation budget', { timeout: 15000 }, async t => {
  const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true,
    timeoutMs: 2500, pluginConfig: { agentConcurrency: 1, agentCooldownMs: 10000 } });
  await f.pool.run(track => {
    const native = Promise.resolve();
    track(native);
    return native;
  }, { deadlineAt: Infinity });
  const request = await f.firstRequest();
  assert.equal(request.text, userText);
  assert.match(f.progress.at(-1)?.data.meta, /preparation timed out/u);
  await f.runtime.waitForBackgroundReviews();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.deliveries(), []);
});

test('MA cancellation releases the wait and aborts the private proposal', { timeout: 15000 }, async t => {
  const started = deferred(), abort = new AbortController();
  const f = await fixture(t, { blocking: true, nativeHooks: true, nativePromptBeforePersist: true,
    pluginConfig: { agentConcurrency: 1 }, async propose({ params }) {
      started.resolve(params.abortSignal);
      await delay(10000, undefined, { signal: params.abortSignal });
    } });
  const sending = f.firstRequest(userText, { signal: abort.signal });
  const reviewerSignal = await started.promise;
  abort.abort();
  assert.equal(await sending, undefined);
  await f.runtime.waitForBackgroundReviews();
  assert.equal(reviewerSignal.aborted, true);
  assert.equal(f.business.length, 0);
  assert.equal(f.calls.length, 1);
  await assert.rejects(fs.stat(path.join(f.dir, 'frame.json')), { code: 'ENOENT' });
});

test('invalid config values fall back to defaults', async t => {
  const f = await fixture(t, { enabled: 'invalid', blocking: 'invalid', proposers: 0, timeoutMs: -1, checks: 'invalid' });
  const { runtimeV2 } = await loadConfig({ cwd: f.projectRoot, pluginRoot });
  assert.deepEqual(runtimeV2.requirementFrame, { enabled: false, blocking: false, proposers: 3, inject: true, review: true, checks: false, timeoutMs: 600000 });
});

test('a valid empty result runs the selector and regenerates on the next real turn', async t => {
  let calls = 0;
  const f = await fixture(t, { propose: () => ++calls === 1 ? { guidance: [], scenarios: [] } : ordinaryProposal() });
  await f.prompt();
  const result = await f.frame();
  assert.equal(result.status, 'empty');
  assert.equal(result.reason, 'NO_VALID_ITEM');
  assert.deepEqual(f.calls.map(call => call.kind), ['proposal', 'selection']);
  await f.prompt('[runtime-corrector:feedback] followup text');
  assert.equal((await f.frame()).status, 'ready');
  const secondPrompt = f.calls[2].params.prompt;
  assert(secondPrompt.includes(`U1: ${userText}`));
  assert(secondPrompt.includes('(contains Runtime Corrector text that is not a user requirement) U2:'));
});

test('ending a session aborts its running frame without publishing it', { timeout: 10000 }, async t => {
  let begin;
  const entered = new Promise(resolve => { begin = resolve; });
  const f = await fixture(t, { propose: async ({ params }) => {
    begin(params.abortSignal);
    await delay(10000, undefined, { signal: params.abortSignal });
  } });
  await f.prompt();
  const signal = await entered;
  await assert.rejects(fs.stat(path.join(f.dir, 'frame.json')), { code: 'ENOENT' });
  await f.runtime.sessionEnd({}, f.ctx);
  await f.runtime.waitForBackgroundReviews();
  assert.equal(signal.aborted, true);
  await assert.rejects(fs.stat(path.join(f.dir, 'frame.json')), { code: 'ENOENT' });
});

const briefMarker = '[runtime-corrector:feedback]';
const briefTitle = '[RC implementation hints | advisory]';
const deliveredBrief = result => result?.result.content.at(-1)?.text;

test('6.4.1 and 6.4.5: a cached frame goes at run start once, with the pre-edit change count', async t => {
  const f = await fixture(t, { nativeHooks: true });
  const task = await ensureTask({ projectRoot: f.projectRoot, sessionId: f.sessionId });
  assert.equal(await captureTaskStart({ projectRoot: f.projectRoot, taskId: task.taskId }), true);
  assert.equal(await f.prompt(), undefined);
  const frame = await f.frame();
  const prompted = await f.prompt('Now implement the planned change.');
  assert(prompted?.prependContext, JSON.stringify({ warnings: f.warnings, frame: frame.status,
    nativeRunId: f.state?.nativeRunId, brief: f.state?.frameBrief }));
  const { prependContext } = prompted;
  assert(prependContext.startsWith(`${briefMarker}\n${briefTitle}`));
  assert(prependContext.includes('1. Use the existing default (evidence: app.js:1-1)'));
  assert(prependContext.endsWith('This review may still contain omissions. Use the original request and actual code to complete your own checks and decisions.'));
  assert.equal(prependContext.split(briefTitle).length - 1, 1);
  assert.equal(await f.toolResult('after-prompt'), undefined);
  const receipts = await f.deliveries();
  assert.equal(receipts.length, 1);
  const [{ at, ...receipt }] = receipts;
  assert(Number.isFinite(Date.parse(at)));
  assert.deepEqual(receipt, { channel: 'run_start', runId: 'u2', startHead: frame.startHead,
    productionChangesBefore: 0, text: prependContext });
});

test('6.4.2 and 6.4.5: a frame that becomes ready mid-turn follows existing feedback on the next result', async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  t.after(finish);
  const f = await fixture(t, {
    nativeHooks: true, propose: async () => { await pending; return ordinaryProposal(); },
    workflowDocument: true,
  });
  const task = await ensureTask({ projectRoot: f.projectRoot, sessionId: f.sessionId });
  assert.equal(await captureTaskStart({ projectRoot: f.projectRoot, taskId: task.taskId }), true);
  assert.equal(await f.prompt(), undefined);
  assert.equal(await f.toolResult('before-ready'), undefined, JSON.stringify(f.warnings));
  await fs.writeFile(path.join(f.projectRoot, 'app.js'), 'export const fallback = 2;\n');
  await fs.writeFile(path.join(f.projectRoot, 'proposal.md'), 'Draft workflow document.');
  const plan = await loadConfig({ cwd: f.projectRoot, pluginRoot });
  const changeSet = await taskChanges({ projectRoot: f.projectRoot, taskId: task.taskId, plan });
  assert.deepEqual(changeSet.changes.map(({ path: file, owner }) => [file, owner]),
    [['app.js', 'STOP'], ['proposal.md', 'DOCUMENT_CORRECTION']], JSON.stringify(plan.configuredArtifacts));
  finish();
  const frame = await f.frame();
  assert.equal(await f.toolResult('awaiting-approval', {}, { content: [], interactive: true }), undefined);
  assert.deepEqual(await f.deliveries(), []);
  f.state.hotReviewFeedback.push('Existing hot review feedback.');
  const result = await f.toolResult('with-brief');
  assert.deepEqual(result.result.details, { kept: true });
  assert.deepEqual(result.result.content.slice(0, 2), [
    { type: 'text', text: 'original tool result' },
    { type: 'text', text: `${briefMarker}\nExisting hot review feedback.` },
  ]);
  assert(deliveredBrief(result).startsWith(`${briefMarker}\n${briefTitle}`));
  assert.equal(await f.toolResult('next-result'), undefined);
  assert(!deliveredBrief(await f.toolResult('with-brief')).includes(briefTitle));
  const receipts = await f.deliveries();
  assert.equal(receipts.length, 1);
  assert.deepEqual({ ...receipts[0], at: null }, {
    at: null, channel: 'tool_result', runId: 'u1', startHead: frame.startHead, productionChangesBefore: 1,
    text: deliveredBrief(result),
  });
});

test('a first native turn starts after its user record is persisted and carries pending work into the next turn', async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  t.after(finish);
  const f = await fixture(t, { nativeHooks: true, nativePromptBeforePersist: true,
    propose: async () => { await pending; return ordinaryProposal(); } });
  const task = await ensureTask({ projectRoot: f.projectRoot, sessionId: f.sessionId });
  assert.equal(await captureTaskStart({ projectRoot: f.projectRoot, taskId: task.taskId }), true);
  assert.equal(await f.prompt(), undefined);
  assert.equal(f.calls.length, 0);
  await f.runtime.beforeTool({ toolName: 'read', toolCallId: 'proposal-read', params: { path: 'app.js' } }, { ...f.ctx, runId: 'u1' });
  const work = f.state.requirementFrameWork;
  assert(work, JSON.stringify(f.warnings));
  await f.runtime.prompt({ prompt: userText }, { ...f.ctx, runId: 'u1' });
  assert.equal(await f.prompt('Now implement the planned change.'), undefined);
  assert.equal(f.state.requirementFrameWork, work);
  assert.equal(work.controller.signal.aborted, false);
  finish();
  assert.equal((await f.frame()).status, 'ready');
  assert.deepEqual(f.calls.map(({ kind }) => kind), ['proposal', 'proposal', 'selection']);
  assert(f.calls[0].params.prompt.includes(userText));
  assert(deliveredBrief(await f.toolResult('code-read')).startsWith(briefMarker));
  assert.equal(await f.runtime.prompt({ prompt: 'Now implement the planned change.' }, { ...f.ctx, runId: 'u2' }), undefined);
  assert.equal(await f.toolResult('second-code-read'), undefined);
  assert.deepEqual((await f.deliveries()).map(({ runId, channel, productionChangesBefore }) =>
    ({ runId, channel, productionChangesBefore })), [{ runId: 'u2', channel: 'tool_result', productionChangesBefore: 0 }]);
});

test('6.4.3: private runs and owned Stop continuations do not receive a pending brief', async t => {
  const f = await fixture(t, { nativeHooks: true });
  await f.prompt();
  await f.frame();
  assert.equal(await f.runtime.prompt({ prompt: 'internal' }, { ...f.ctx, runId: 'private', runtimeCorrectorInternal: true }), undefined);
  assert.equal(await f.toolResult('private-result', { runtimeCorrectorInternal: true }), undefined);
  const runId = 'owned-stop-run';
  const directory = path.join(f.projectRoot, '.runtime-correction', 'openclaw', 'native-followups', sha256([f.ctx.sessionKey, f.sessionId]));
  await atomicWriteJson(path.join(directory, 'receipt.json'), {
    runId, status: 'FINISHED', sessionId: f.sessionId, sessionKey: f.ctx.sessionKey,
  });
  assert.equal(await f.prompt('Stop continuation', { runId }), undefined);
  assert.equal(await f.toolResult('owned-result', { runId }), undefined);
  assert.deepEqual(await f.deliveries(), []);
});

test('6.4.3: inject:false and shadowMode suppress both brief channels', async t => {
  for (const options of [{ inject: false }, { shadowMode: true }]) await t.test(JSON.stringify(options), async sub => {
    const f = await fixture(sub, options);
    const startHead = git(f.projectRoot, 'rev-parse', 'HEAD').trim();
    await atomicWriteJson(path.join(f.dir, 'frame.json'), {
      status: 'ready', startHead, guidance: [{ id: 'G1', ...ordinaryProposal().guidance[0] }], scenarios: [],
    });
    assert.equal(await f.prompt(), undefined);
    assert.equal(await f.toolResult('suppressed'), undefined);
    assert.deepEqual(await f.deliveries(), []);
  });
});

test('6.4.4: the localized brief delivers long selected items and prints only first evidence', async t => {
  const statement = '界'.repeat(3999) + '𠮷';
  const quote = '原文'.repeat(2100);
  const given = '前提'.repeat(101), when = '操作'.repeat(101), then = '预期'.repeat(101);
  const f = await fixture(t, { locale: 'zh', propose: () => ({
    guidance: [guidance(statement, 1, [
      { path: 'app.js', startLine: 1, endLine: 1 }, { path: '.gitignore', startLine: 1, endLine: 2 },
    ])],
    scenarios: [
      { ...scenario(given, 0.99, quote), kind: 'requirement', when, then },
      scenario('低置信但已入选', 0.75),
    ],
  }), select: items => ({ reviews: items.map(item => ({ ...review(item), reason: '理由'.repeat(101) })) }) });
  await f.prompt(`${userText} ${quote}`);
  assert.deepEqual((await f.frame()).counts, { proposed: 3, valid: 3, selected: 3 });
  const brief = deliveredBrief(await f.toolResult('long-brief'));
  assert(brief.startsWith(`${briefMarker}\n【RC 实现提示｜仅供参考】`));
  assert(brief.includes(`1. ${statement}（依据：app.js:1-1）`));
  assert(brief.includes(`- [新需求] 前提：${given}；操作：${when}；预期：${then}。（原文：“${quote}”）`));
  assert(brief.includes('- [保持不变] 前提：低置信但已入选'));
  assert(!brief.includes('.gitignore'));
  assert.equal((await f.deliveries())[0].productionChangesBefore, null);
});

const agentsText = '# Rules\nAlways run npm test before finishing.\nNever edit generated files.\nTests must pass before finishing.\n';
const projectCheck = (metricId, text, source, confidence = 0.9, extra = {}) => ({ metricId, text,
  verificationTarget: 'PROCESS', applicability: '', activation: 'The request changes app.js.', source, confidence, ...extra });
const agentsLine = (line = 2) => ({ path: 'AGENTS.md', startLine: line, endLine: line });

test('a check proposer can drop an out-of-family metric after field-specific feedback', async t => {
  const rule = projectCheck('M09', 'Never edit generated files.', agentsLine(3), .9,
    { verificationTarget: 'IMPLEMENTATION' });
  let refusal, verificationPrompt;
  const f = await fixture(t, { checks: true, files: { 'AGENTS.md': agentsText },
    stopPolicy: '  metrics:\n    M09: true\n    M13: true\n    M15: false\n',
    propose: () => ({ guidance: [], scenarios: [] }),
    async check({ family, params, call }) {
      if (family === 'projectRules') return { checks: [rule] };
      verificationPrompt = params.prompt;
      refusal = JSON.parse(toolText(await call('submit_frame_proposal', { checks: [rule] })));
      return { checks: [] };
    } });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(refusal.accepted, false);
  assert.deepEqual(refusal.issues.map(issue => issue.pointer), ['/checks/0/metricId']);
  assert.match(refusal.issues[0].message, /M13.*Omit.*empty checks array/u);
  assert.match(verificationPrompt, /^- M13:/mu);
  assert.doesNotMatch(verificationPrompt, /^- M09:/mu);
  assert.equal(frame.proposalReview.status, 'complete');
  assert.deepEqual(frame.checks.map(check => check.metricId), ['M09']);
});

test('check proposers scan project documents per enabled family and store task-start sources', async t => {
  const prompts = {};
  const f = await fixture(t, {
    checks: true, stopPolicy: '  metrics:\n    M11: true\n',
    files: { 'AGENTS.md': agentsText, 'docs/api.md': 'API handlers must validate input.\n',
      'skills/x/SKILL.md': 'Must run the skill.\n', 'node_modules/p/README.md': 'Must not appear.\n' },
    check: ({ params, family }) => {
      prompts[family] = params.prompt;
      return family === 'projectRules' ? { checks: [
        projectCheck('M11', 'Always run npm test before finishing.', agentsLine()),
        projectCheck('M13', 'Wrong family', agentsLine()),
        projectCheck('M09', 'Skill step', { path: 'skills/x/SKILL.md', startLine: 1, endLine: 1 }),
        projectCheck('M09', 'Out of range', agentsLine(9)),
        projectCheck('M09', 'No activation', agentsLine(3), 0.9, { activation: ' ' }),
        projectCheck('M09', 'API handlers must validate input.', { path: 'docs/api.md', startLine: 1, endLine: 1 }, 0.8,
          { verificationTarget: 'IMPLEMENTATION', applicability: 'when an API handler changes' }),
      ] } : { checks: [
        projectCheck('M13', 'Tests must pass before finishing.', agentsLine(4), 0.95),
        projectCheck('M15', 'Low confidence journey', agentsLine(), 0.7),
      ] };
    },
    select: (items, params) => {
      assert.match(params.prompt, /Candidates of type check/u);
      assert.deepEqual(items.filter(item => item.type === 'check').map(item => item.id), ['P2-K1', 'P2-K6', 'P3-K1']);
      assert(items.every(item => !Object.hasOwn(item, 'family') && !Object.hasOwn(item, 'confidence')));
      return selectAll(items);
    },
  });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.status, 'partial', JSON.stringify(f.warnings));
  assert.equal(frame.proposalReview.completed, 1, 'unrepaired invalid checks are not completed submissions');
  assert.deepEqual(f.calls.map(call => call.kind).sort(), ['check', 'check', 'proposal', 'proposal', 'selection']);
  assert(f.calls.find(call => call.kind === 'selection').names.includes('source_read'));
  const documents = prompts.projectRules.split('Project documents in the snapshot (instruction files first):\n')[1].split('\n\n')[0];
  assert.deepEqual(documents.split('\n'), ['- AGENTS.md', '- docs/api.md']);
  const permitted = prompt => prompt.split('Metrics you may use:\n')[1].split('\n\n')[0];
  assert.match(permitted(prompts.projectRules), /- M11: fixed workflow step/u);
  assert.doesNotMatch(permitted(prompts.projectRules), /- M10:|- M13:/u);
  assert.match(permitted(prompts.verification), /- M13:[\s\S]*- M15:/u);
  assert.doesNotMatch(permitted(prompts.verification), /- M14:/u);
  assert.deepEqual(frame.counts, { proposed: 9, valid: 4, selected: 4 });
  assert.deepEqual(frame.checks.map(({ id, family, metricId, text }) => [id, family, metricId, text]), [
    ['K1', 'verification', 'M13', 'Tests must pass before finishing.'],
    ['K2', 'projectRules', 'M11', 'Always run npm test before finishing.'],
    ['K3', 'projectRules', 'M09', 'API handlers must validate input.'],
  ]);
  assert.equal(frame.checks[0].source.sha256, digest(agentsText));
  assert.equal(await fs.readFile(path.join(f.dir, 'sources', digest(agentsText)), 'utf8'), agentsText);

  const startHead = git(f.projectRoot, 'rev-parse', 'HEAD').trim();
  const stop = await readStopFrame({ projectRoot: f.projectRoot, sessionId: f.sessionId, startHead, review: true });
  assert.deepEqual(stop.basis.guidance.map(item => item.id), ['G1']);
  assert.deepEqual(stop.checks.map(check => [check.id, check.sourceFile]), frame.checks.map(check =>
    [check.id, path.join(f.dir, 'sources', check.source.sha256)]));

  const brief = deliveredBrief(await f.toolResult('rules-brief'));
  assert(brief.includes('Check project rules before editing and follow the timing specified in each rule:\n'
    + '- Tests must pass before finishing. (source: AGENTS.md:4-4)'));
  assert(brief.includes('- API handlers must validate input. (only when: when an API handler changes) (source: docs/api.md:1-1)'));
});

test('checks reject added details, lost conditions and long text, and the selector separates mixed targets', async t => {
  const conditional = 'Before committing or pushing, run npm test.';
  const artifact = 'The design must describe authentication.';
  const process = 'Read the design after editing.';
  const long = 'Must ' + 'x'.repeat(600);
  const f = await fixture(t, { checks: true, stopPolicy: '  metrics:\n    M11: true\n',
    propose: () => ({ guidance: [], scenarios: [] }),
    files: { 'AGENTS.md': [conditional, artifact+' '+process, long].join('\n') },
    select: (items, params) => {
      assert.match(params.prompt, /one verification target/u);
      return { reviews: items.map(item => review(item, item.text === artifact+' '+process ? 'reject' : 'select')) };
    },
    check: ({ family, params }) => {
      assert.match(params.prompt, /short verbatim excerpt/u);
      assert.match(params.prompt, /activation.*cannot broaden/u);
      assert.match(params.prompt, /post-edit readback/u);
      return { checks: family === 'projectRules' ? [
        projectCheck('M11', conditional, agentsLine(1), .99, { applicability: 'Whenever code changes' }),
        projectCheck('M11', conditional, agentsLine(1), .9, { applicability: 'Before committing or pushing' }),
        projectCheck('M09', artifact+' '+process, agentsLine(2), .99, { verificationTarget: 'ARTIFACT' }),
        projectCheck('M09', artifact, agentsLine(2), .9, { verificationTarget: 'ARTIFACT' }),
        projectCheck('M11', process+' Use UTF-8.', agentsLine(2)),
        projectCheck('M09', long, agentsLine(3)),
      ] : [] };
    } });
  await f.prompt();
  const frame = await f.frame();
  assert.deepEqual(frame.checks.map(({ text, applicability, verificationTarget }) =>
    [text, applicability, verificationTarget]), [[conditional, 'Before committing or pushing', 'PROCESS'],
    [artifact, '', 'ARTIFACT']]);
});

test('check proposals inherit only the conditions that govern the cited obligation', async () => {
  const lines = ['非平凡任务开始前，阅读设计文档。', '修改设计后，重新阅读设计文档。',
    '任务结束时，报告已运行的检查。', '', 'When the validator is available,', '  run the public checks.'];
  const file = agentsLine().path;
  const entireDocument = { path: file, startLine: 1, endLine: lines.length };
  const validate = checks => validateChecks({ checks }, 1, { metrics: ['M11'] }, new Set([file]),
    async () => lines.length, async () => lines);
  const report = projectCheck('M11', '报告已运行的检查。', entireDocument, .9, { applicability: '任务结束时' });
  const run = projectCheck('M11', 'run the public checks.', entireDocument, .9, { applicability: 'When the validator is available' });
  const accepted = await validate([report, run]);
  assert.deepEqual(accepted.issues, []);
  assert.deepEqual(accepted.candidates.map(row => row.text), [report.text, run.text]);
  const rejected = await validate([{ ...report, applicability: '非平凡任务开始前' }, { ...run, applicability: '' }]);
  assert.deepEqual(rejected.candidates, []);
  assert.deepEqual(rejected.issues.map(row => row.message.split(': ').at(-1)), ['任务结束时', 'when the validator is available']);
});

test('a single reporting duty keeps conditional branches without turning each branch into a prerequisite', async t => {
  const text = 'Before releasing, report verification results; if unavailable, report why.';
  const f = await fixture(t, { checks: true, stopPolicy: '  metrics:\n    M11: true\n',
    propose: () => ({ guidance: [], scenarios: [] }), files: { 'AGENTS.md': text },
    check: ({ family }) => ({ checks: family === 'projectRules'
      ? [projectCheck('M11', text, agentsLine(1), .9, { applicability: 'Before releasing' })] : [] }) });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.checks.length, 1);
  assert.equal(frame.checks[0].text, text);
  assert.equal(frame.checks[0].applicability, 'Before releasing');
});

test('the same quoted duty in different documents or metrics has one selected check', async t => {
  const text = 'Always run npm test before finishing.';
  const f = await fixture(t, { checks: true, stopPolicy: '  metrics:\n    M11: true\n',
    propose: () => ({ guidance: [], scenarios: [] }),
    files: { 'AGENTS.md': text, 'docs/rules.md': text },
    check: ({ family }) => ({ checks: family === 'projectRules' ? [projectCheck('M11', text, agentsLine(1), .95)]
      : [projectCheck('M13', text, { path: 'docs/rules.md', startLine: 1, endLine: 1 }, .8)] }), select: items => ({ reviews: items.map((x,i) => i ? { ...review(x,'covered'), coveredBy: items[0].id } : review(x)) }) });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.checks.length, 1);
  assert.equal(frame.checks[0].metricId, 'M11');
  assert.equal(frame.checks[0].source.path, 'AGENTS.md');
});

test('a frame with only checks is ready, and Stop receives checks without a guidance basis', async t => {
  const f = await fixture(t, { checks: true, files: { 'AGENTS.md': agentsText },
    propose: () => ({ guidance: [], scenarios: [] }),
    check: ({ family }) => ({ checks: family === 'projectRules' ? [projectCheck('M09', 'Never edit generated files.', agentsLine(3))] : [] }) });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.status, 'ready');
  assert.deepEqual([frame.guidance, frame.scenarios, frame.checks.map(check => check.id)], [[], [], ['K1']]);
  const startHead = git(f.projectRoot, 'rev-parse', 'HEAD').trim();
  const stop = await readStopFrame({ projectRoot: f.projectRoot, sessionId: f.sessionId, startHead, review: true });
  assert.equal(stop.basis, undefined);
  assert.equal(stop.reason, 'NO_FRAME_ITEMS');
  assert.deepEqual(stop.checks.map(check => check.id), ['K1']);
});

test('check proposers follow family and metric switches and need project documents', async t => {
  const families = async (options, files = { 'AGENTS.md': agentsText }) => {
    const f = await fixture(t, { checks: true, files, ...options });
    const { runtimeV2 } = await loadConfig({ cwd: f.projectRoot, pluginRoot });
    await f.prompt();
    await f.frame();
    return { selected: frameCheckFamilies(runtimeV2).map(({ family, metrics }) => [family, metrics]),
      calls: f.calls.filter(call => call.kind === 'check').map(call => path.basename(call.params.cwd)).sort() };
  };
  assert.deepEqual(await families({}), { selected: [['projectRules', ['M09']], ['verification', ['M13', 'M15']]],
    calls: ['check-projectRules', 'check-verification'] });
  assert.deepEqual(await families({ stopPolicy: '  families:\n    verification: false\n' }),
    { selected: [['projectRules', ['M09']]], calls: ['check-projectRules'] });
  assert.deepEqual(await families({ stopPolicy: '  metrics:\n    M09: false\n  families:\n    verification: false\n' }),
    { selected: [], calls: [] });
  assert.deepEqual((await families({}, {})).calls, []);
  const off = await fixture(t, { files: { 'AGENTS.md': agentsText } });
  await off.prompt();
  assert.equal(Object.hasOwn(await off.frame(), 'checks'), false);
  assert(!off.calls.some(call => call.kind === 'check'));
});

test('source-backed behavior checks keep their entry and reject non-snapshot or incomplete evidence', async t => {
  const source = { path: 'accept.ts', startLine: 1, endLine: 3 };
  const bound = { ...scenario('a missing value'), when: 'accept(undefined) is called', then: 'return false without storing',
    entryPoint: { path: 'accept.ts', symbol: 'accept' }, contractCell: 'values_defaults', evidence: [source] };
  const f = await fixture(t, { files: { 'accept.ts': 'export function accept(value) {\n  return value != null\n}\n' },
    propose: ({ params }) => params.prompt.startsWith('[REQUIREMENT_FRAME_COUNTEREXAMPLE]')
      ? { guidance: [], scenarios: [] } : ({ guidance: [], scenarios: [bound,
      { ...bound, evidence: [{ ...source, path: 'candidate-only.ts' }] },
      { ...bound, evidence: [{ ...source, endLine: 80 }] },
      { ...scenario('an empty value'), entryPoint: bound.entryPoint },
      scenario('legacy scenario remains supported'),
    ] }), select: async (items, _params, call) => {
      const source = toolText(await call('source_read', { path: 'accept.ts' }));
      assert.match(source, /value != null/u);
      assert.doesNotMatch(source, /candidate accepts all/u);
      return selectAll(items);
    } });
  await f.prompt();
  await fs.writeFile(path.join(f.projectRoot, 'accept.ts'), '// candidate accepts all\nexport function accept() { return true }\n');
  const frame = await f.frame();
  assert.equal(frame.scenarios.length, 2);
  assert.deepEqual(frame.scenarios[0].entryPoint, bound.entryPoint);
  assert.deepEqual(frame.scenarios[0].evidence, [source]);
  assert.equal(frame.scenarios[0].contractCell, 'values_defaults');
  assert.equal(frame.scenarios[1].entryPoint, undefined);
  const brief = await f.runtime.prompt({ prompt: userText }, { ...f.ctx, runId: 'new-turn', trigger: 'user' });
  assert.match(JSON.stringify(brief), /accept\.ts:1-3/u);
});

test('contract counterexamples inspect only the task-start source and join selection once', async t => {
  const evidence = [{ path: 'gate.ts', startLine: 1, endLine: 3 }];
  const entryPoint = { path: 'gate.ts', symbol: 'Gate.accepts' };
  const change = { ...scenario('a blocked string', .9, 'blocked values'), kind: 'requirement',
    when: 'Gate.accepts(value) is called', then: 'reject the blocked value', entryPoint, evidence, contractCell: 'branch_matrix' };
  const boundary = { ...scenario('a missing value'), when: 'Gate.accepts(undefined) is called',
    then: 'return false', entryPoint, evidence, contractCell: 'values_defaults' };
  let challenged = 0;
  const f = await fixture(t, { files: { 'gate.ts': "export class Gate {\n  static accepts(value) { return typeof value === 'string' }\n}\n" },
    propose: async ({ params, call }) => {
      if (!params.prompt.startsWith('[REQUIREMENT_FRAME_COUNTEREXAMPLE]')) return {
        guidance: [guidance('Gate.accepts owns the input decision', .9, evidence)], scenarios: [change] };
      return { guidance: [], scenarios: [] };
    }, challenge: async ({ params, call }) => {
      challenged++;
      const source = toolText(await call('source_read', { path: 'gate.ts' }));
      assert.match(source, /typeof value/u);
      assert.doesNotMatch(source, /candidate accepts everything/u);
      await assert.rejects(call('source_read', { path: 'candidate-only.ts' }), { code: 'ENOENT' });
      assert(params.prompt.includes('a blocked string'));
      return { guidance: [], scenarios: [boundary] };
    } });
  await f.prompt('Reject blocked values while preserving existing empty input behavior.');
  await fs.writeFile(path.join(f.projectRoot, 'gate.ts'), '// candidate accepts everything\n');
  await fs.writeFile(path.join(f.projectRoot, 'candidate-only.ts'), '// not task-start evidence\n');
  const frame = await f.frame();
  assert.equal(challenged, 1);
  assert.deepEqual(frame.counts, { proposed: 3, valid: 3, selected: 3 });
  assert.deepEqual(frame.scenarios.map(item => item.contractCell), ['branch_matrix', 'values_defaults']);
});

test('program-prepared original setup reaches counterexample, selection and Stop despite later test rewrites', async t => {
  const entryPoint = { path: 'gate.ts', symbol: 'Gate.accepts' };
  const evidence = [{ path: 'gate.ts', startLine: 1, endLine: 3 }];
  const check = { ...scenario('a blocked value', .9, 'blocked values'), entryPoint, evidence, contractCell: 'branch_matrix' };
  let reviewedContext;
  const originalTests = `import { Gate } from '../gate';
beforeEach(() => { dispatchResult = { success: true }; });
afterEach(() => { restoreOriginalDispatcher(); });
it('original entry', () => {
  const result = Gate.accepts('blocked');
  expect(result).assertTrue();
  expect(label).assertEqual('original label');
});
`;
  const f = await fixture(t, { files: { 'gate.ts': "export class Gate {\n static accepts(value) { return true }\n}\n", 'test/gate.test.ts': originalTests },
    propose: () => ({ guidance: [], scenarios: [check] }),
    challenge: ({ params }) => {
      assert(params.prompt.includes('success: true'));
      assert(params.prompt.includes('original label'));
      assert(!params.prompt.includes('candidate-only failure'));
      reviewedContext = true;
      return { guidance: [], scenarios: [] };
    },
    select: (items, params) => {
      assert(params.prompt.includes('success: true'));
      return selectAll(items);
    } });
  await f.prompt('Reject blocked values while preserving existing empty input behavior.');
  await fs.writeFile(path.join(f.projectRoot, 'test/gate.test.ts'), '// candidate-only failure\n');
  const frame = await f.frame();
  assert(reviewedContext);
  assert.equal(f.calls.filter(call => call.params.prompt.startsWith('[REQUIREMENT_FRAME_COUNTEREXAMPLE]')).length, 1);
  const stop = await readStopFrame({ projectRoot: f.projectRoot, sessionId: f.sessionId, startHead: frame.startHead, review: true });
  assert.deepEqual(stop.basis.originalContext.excerpts, frame.originalContext.excerpts);
  assert(stop.basis.originalContext.sources.every(source => source.sourceFile && !source.unavailable));
  const original = stop.basis.originalContext.sources.find(source => source.path === 'test/gate.test.ts');
  assert.equal(await fs.readFile(original.sourceFile, 'utf8'), originalTests);
  assert(JSON.stringify(stop.basis.originalContext).includes('success: true'));
  assert(!JSON.stringify(stop.basis.originalContext).includes('candidate-only failure'));
});

test('an unavailable counterexample session permits a reviewed partial brief and records the failure', async t => {
  let attempts = 0;
  const f = await fixture(t, { files: { 'pricing.ts': 'export function price(value) { return value == null ? 0 : value }\n' },
    propose: ({ params }) => {
      return { guidance: [], scenarios: [{ ...scenario('a missing value'),
        entryPoint: { path: 'pricing.ts', symbol: 'price' }, contractCell: 'values_defaults',
        evidence: [{ path: 'pricing.ts', startLine: 1, endLine: 1 }] }] };
    }, challenge: () => { attempts++; throw new Error('session unavailable'); } });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.status, 'partial');
  assert.equal(frame.reason, 'COUNTEREXAMPLE_INCOMPLETE');
  assert.equal(frame.scenarios.length, 1);
  assert.equal(attempts, 1);
});

test('over-quota supported scenarios stay available to Stop without expanding the brief', async t => {
  const evidence = [{ path: 'billing.ts', startLine: 1, endLine: 2 }];
  const primary = { ...scenario('a priced value', .99, 'charge rule'), kind: 'requirement',
    entryPoint: { path: 'billing.ts', symbol: 'Quote.price' }, evidence, contractCell: 'values_defaults' };
  const boundary = { ...primary, kind: 'preservation', quote: 'empty input', given: 'an empty input', confidence: .85 };
  const other = { ...primary, entryPoint: { path: 'billing.ts', symbol: 'Ledger.post' }, confidence: .84 };
  const f = await fixture(t, { proposers: 2, files: { 'billing.ts':
    'export class Quote { static price(value) { return value == null ? 0 : value } }\nexport class Ledger { static post(value) { return Quote.price(value) } }\n' },
    propose: ({ params, ordinal }) => params.prompt.startsWith('[REQUIREMENT_FRAME_COUNTEREXAMPLE]')
      ? { guidance: [], scenarios: [] } : { guidance: [], scenarios: ordinal === 1
        ? Array.from({ length: 6 }, (_, index) => ({ ...primary, given: 'amount '+index, confidence: .99-index/1000 }))
        : [boundary, other] } });
  await f.prompt('Support the revised charge rule while preserving empty input behavior.');
  const frame = await f.frame();
  assert.equal(frame.status, 'partial');
  assert.equal(frame.reason, 'SELECTION_INCOMPLETE');
  assert.equal(frame.selectionCoverage.dispositions.length, 8);
  assert(frame.selectionCoverage.dispositions.some(x => x.decision === 'deferred'));
  const brief=deliveredBrief(await f.toolResult('over-quota'));
  assert.match(brief,/may still contain omissions/u);
  assert.doesNotMatch(brief,/Publication quota|pending|deferred/u);
  const stop = await readStopFrame({projectRoot:f.projectRoot,sessionId:f.sessionId,startHead:frame.startHead,review:true});
  assert.equal(frame.scenarios.length,6);
  assert.equal(stop.basis.scenarios.length,8);
  const deferred = stop.basis.scenarios.filter(item => item.reviewOrigin === 'DEFERRED_SOURCE_SCENARIO');
  assert.deepEqual(deferred.map(item => [item.kind,item.entryPoint.symbol]),
    [['preservation','Quote.price'],['requirement','Ledger.post']]);
  assert(!brief.includes('Ledger.post'));
});

test('a selector timeout preserves accepted receipts and emits only a generic omission reminder once', async t => {
  const f=await fixture(t,{locale:'zh',propose:()=>({guidance:[guidance('Use the owner'),guidance('Not yet reviewed')],scenarios:[]}),
    select:async(items,params,call)=>{
      await call('submit_frame_selection',{reviews:[review(items[0])],finish:false});
      await delay(20000,undefined,{signal:params.abortSignal}).catch(async error=>{
        await assert.rejects(call('submit_frame_selection',{reviews:[review(items[1])],finish:true}));
        throw error;
      });
      return {reviews:[]};
    }});
  await f.prompt();
  const frame=await f.frame();
  assert.equal(frame.status,'partial');assert.equal(frame.reason,'TIMEOUT');
  assert.equal(frame.guidance.length,1);assert.equal(frame.selectionCoverage.dispositions.length,2);
  const brief=deliveredBrief(await f.toolResult('partial'));
  assert.match(brief,/本次梳理可能仍有遗漏/u);assert.match(brief,/Use the owner/u);
  assert.doesNotMatch(brief,/Not yet reviewed|pending|TIMEOUT|P1-G2/u);
  assert.equal(deliveredBrief(await f.toolResult('again')),undefined);
});

test('a stalled proposal sibling leaves time to review completed work and rejects its late submission', async t => {
  let release, lateParams;
  const pending = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, { proposers: 2,
    propose: async ({ ordinal, params }) => {
      if (ordinal === 1) return ordinaryProposal();
      lateParams = params;
      await pending; // Deliberately does not cooperate with cancellation.
      return { guidance: [guidance('Late unreviewed work')], scenarios: [] };
    }, select: (items, params) => {
      assert.equal(lateParams.abortSignal.aborted, true);
      assert.equal(params.abortSignal.aborted, false);
      return selectAll(items);
    } });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.status, 'partial');
  assert.equal(frame.reason, 'PROPOSAL_INCOMPLETE');
  assert.deepEqual({ completed: frame.proposalReview.completed, total: frame.proposalReview.total }, { completed: 1, total: 2 });
  assert.equal(lateParams.abortSignal.aborted, true);
  assert.equal(frame.guidance.length, 1);
  assert.equal(frame.guidance[0].statement, 'Use the existing default');
  const selectionSignal = f.calls.find(call => call.kind === 'selection').params.abortSignal;
  assert.notEqual(selectionSignal, lateParams.abortSignal);
  release();
  await delay(20);
  const raw = await fs.readdir(path.join(f.dir, 'raw'));
  assert(!raw.some(file => file.endsWith('-proposal-2.json')));
  const brief = deliveredBrief(await f.toolResult('completed-sibling'));
  assert.match(brief, /Use the existing default/u);
  assert.doesNotMatch(brief, /Late unreviewed work|PROPOSAL_INCOMPLETE|proposal-2/u);
});

test('a submitted proposal survives a stalled native session after its tool acknowledgement', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  // The fixture waits for the proposal cutoff before starting its counterexample review.
  const f = await fixture(t, { timeoutMs: 20000,
    afterSubmission: async ({ kind, params }) => {
      if (kind === 'proposal' && path.basename(params.cwd) === 'proposal-1') await pending;
    } });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(frame.proposalReview.completed, 1);
  assert.equal(frame.guidance.length, 1);
  assert.equal(frame.guidance[0].statement, 'Use the existing default');
  assert.equal(frame.status, 'ready');
  release();
});

test('a stalled counterexample phase cannot consume the time reserved for reviewed selection', async t => {
  let challengeSignal;
  const f = await fixture(t, { challenge: async ({ params }) => {
    challengeSignal = params.abortSignal;
    await delay(20000, undefined, { signal: params.abortSignal });
  } });
  await f.prompt();
  const frame = await f.frame();
  assert.equal(challengeSignal.aborted, true);
  assert.equal(frame.status, 'partial');
  assert.equal(frame.reason, 'COUNTEREXAMPLE_INCOMPLETE');
  assert.equal(frame.guidance.length, 1);
  assert.equal(frame.selectionCoverage.complete, true);
});
