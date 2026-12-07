import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createOpenClawReviewerFactory } from './helpers/legacy-openclaw-reviewer.mjs';
import { bindTaskTools, registerTaskTools, TASK_TOOL_NAMES } from '../lib/openclaw/task-tools.mjs';
import { ensureTask, taskDirectory } from '../lib/runtime-v2/task-store.mjs';
import { sha256 } from '../lib/runtime-v2/utils.mjs';
import { IMPL_REVIEW_SCHEMA } from '../lib/runtime-v2/impl-review.mjs';
import { isInternalExecution } from '../lib/openclaw/internal-context.mjs';
import { withNativeEvidenceToolBudget, withNativeTaskToolPolicy } from '../lib/openclaw/native-config.mjs';
import { createOpenClawReviewerFactory as createProductionFactory } from '../lib/openclaw/reviewer.mjs';

test('native evidence uses the host automatic result ceiling without changing the business profile', () => {
  const config = { agents: {
    defaults: { contextLimits: { toolResultMaxChars: 1400, contextWindowTokens: 128000 } },
    list: [
      { id: 'main', contextLimits: { toolResultMaxChars: 1000, contextWindowTokens: 204800 } },
      { id: 'other', contextLimits: { toolResultMaxChars: 1200 } },
    ],
  } };
  const privateConfig = withNativeEvidenceToolBudget(config, 'main');
  assert.deepEqual(privateConfig.agents.defaults.contextLimits, { contextWindowTokens: 128000 });
  assert.deepEqual(privateConfig.agents.list[0].contextLimits, { contextWindowTokens: 204800 });
  assert.equal(privateConfig.agents.list[1].contextLimits.toolResultMaxChars, 1200);
  assert.equal(config.agents.defaults.contextLimits.toolResultMaxChars, 1400);
  assert.equal(config.agents.list[0].contextLimits.toolResultMaxChars, 1000);

  const adequate = { agents: { defaults: { contextLimits: { toolResultMaxChars: 64000 } } } };
  assert.equal(withNativeEvidenceToolBudget(adequate, 'main'), adequate);
});

test('production native Stop rejects every retired model scope before launching or copying files', async t => {
  const f = await fixture(t); let calls = 0;
  const factory = createProductionFactory(f.api, { runEmbeddedAgent: async () => { calls++; throw new Error('Retired scope reached a model'); } });
  assert.equal(factory.supportsStopGroups, false);
  for (const scope of [{ kind: 'classification' }, { kind: 'stop-group' }, { kind: 'metric' }, { kind: 'file-quality' }, { findingsOnly: true }])
    await assert.rejects(factory({ ...f.input, role: 'stop-reviewer', request: { ...f.input.request, reviewScope: scope } }), { code: 'STOP_TASK_SCOPE_UNSUPPORTED' });
  assert.equal(calls, 0);
  await assert.rejects(fs.access(path.join(taskDirectory(f.root, f.input.taskId), 'review-task-runs')), { code: 'ENOENT' });
});

async function fixture(t) {
  const parent = path.resolve('.runtime-correction/native-runtime-tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'run-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const task = await ensureTask({ projectRoot: root, sessionId: 'native-fixture' });
  await fs.writeFile(path.join(root, 'app.js'), 'export const accept = value => value;\n');
  const claim = { claimId: 'R1', revisionId: 'R1@1', category: 'requirements', text: 'Return the original value.',
    status: 'ACTIVE', severity: 'HARD', authority: 'USER_EXPLICIT', verificationTarget: 'IMPLEMENTATION' };
  const truth = { version: 1, claims: [claim], digest: sha256([claim]) }, groundTruthPath = path.join(taskDirectory(root, task.taskId), 'ground-truth/current.json');
  await fs.mkdir(path.dirname(groundTruthPath), { recursive: true }); await fs.writeFile(groundTruthPath, JSON.stringify(truth));
  const object = { objectId: 'M12:R1', sourceId: 'R1', sourceRevisionId: 'R1@1', metricId: 'M12', authority: 'USER_EXPLICIT',
    hard: true, description: claim.text, applicability: 'CURRENT_TASK', verificationTarget: 'IMPLEMENTATION' };
  const population = { metrics: { M12: [object] } };
  const input = { projectRoot: root, taskId: task.taskId, role: 'implementation-reviewer', schema: IMPL_REVIEW_SCHEMA,
    reviewer: { timeoutMs: 3000 }, request: { population, groundTruthPath, reviewScope: { kind: 'metric-object', boundedBasis: true, objectIds: [object.objectId], sourceIds: ['R1'] },
      sourceManifest: [{ path: 'app.js', sha256: sha256(await fs.readFile(path.join(root, 'app.js'))) }] }, evidence: { groundTruth: truth, population, snapshot: { entries: [] } } };
  let factory; const hooks = new Map();
  const api = { rootDir: path.resolve('.'), config: { agents: { defaults: { model: { primary: 'host/catalog' } } } },
    runtime: { version: '2026.7.1-2', agent: {} }, registerTool: fn => { factory = fn; }, on: (name, fn) => hooks.set(name, fn) };
  registerTaskTools(api);
  return { root, input, api, hooks, tools: ctx => factory(ctx) };
}
async function scripted(params, f) {
  assert.equal(params.config.agents.defaults.models['host/catalog'].params.maxTokens, f.input.reviewer.maxOutputTokens ?? 32768);
  assert.equal(isInternalExecution(), true);
  assert.deepEqual(params.toolsAllow, ['source_read', 'source_grep', 'source_find', 'source_ls', 'review_history', 'submit_review']);
  assert.equal(params.customTools, undefined);
  assert.deepEqual(params.config.tools.allow, params.toolsAllow);
  assert(params.toolsAllow.every(name => params.config.agents.list.find(agent => agent.id === params.agentId).tools.alsoAllow.includes(name)));
  assert.equal(f.tools({ sessionId: 'business', sessionKey: 'agent:main:business' }), null);
  assert.equal(f.tools({ sessionId: 'business', sessionKey: params.sessionKey }), null);
  const tools = new Map(f.tools(params).map(tool => [tool.name, tool]));
  const brief = JSON.parse(params.prompt); let citation;
  for (const file of [...brief.task.basisFiles, ...brief.task.targetFiles]) {
    params.onAssistantMessageStart(); const toolCallId = crypto.randomUUID();
    const result = await tools.get('source_read').execute(toolCallId, { path: file });
    params.onAgentToolResult({ toolName: 'source_read', result, isError: false });
    const returned = f.hooks.get('tool_result_persist')({ toolName: 'source_read', toolCallId, isSynthetic: false,
      message: { role: 'toolResult', toolName: 'source_read', toolCallId, content: result.content, isError: false } }, params);
    assert.equal(returned, undefined, 'Synchronous receipt hook never rewrites the host result');
    if (brief.task.targetFiles.includes(file)) citation = result.details.citation.citeId;
  }
  params.onAssistantMessageStart(); const result = await tools.get('submit_review').execute('submit', { taskId: brief.task.id,
    verdict: 'PASS', reason: 'The original value flows directly to the return statement.', citeIds: [citation] });
  params.onAgentToolResult({ toolName: 'submit_review', result, isError: false });
  assert.equal(params.abortSignal.aborted, true, 'Only the finished child execution is stopped after its receipt');
  return { payloads: [], meta: { aborted: true } };
}

test('private task policy grants the selected agent through its profile without changing host config or denies', () => {
  const source = { tools: { profile: 'coding', alsoAllow: ['global-extra'], deny: ['exec'] }, agents: { list: [
    { id: 'main', name: 'Business', tools: { alsoAllow: ['business-extra'], deny: ['source_read'] } },
    { id: 'other', tools: { alsoAllow: ['other-extra'] } },
  ] } };
  const before = structuredClone(source);
  const result = withNativeTaskToolPolicy(source, 'main', TASK_TOOL_NAMES);
  assert.deepEqual(source, before);
  assert.equal(result.tools.profile, 'coding');
  assert.deepEqual(result.tools.allow, TASK_TOOL_NAMES);
  assert.deepEqual(result.tools.deny, ['exec']);
  assert.deepEqual(result.agents.list[0], { id: 'main', name: 'Business', tools: {
    alsoAllow: ['business-extra', ...TASK_TOOL_NAMES], deny: ['source_read'],
  } });
  assert.deepEqual(result.agents.list[1], before.agents.list[1]);
  const inherited = withNativeTaskToolPolicy({ tools: source.tools }, 'reviewer', TASK_TOOL_NAMES);
  assert.deepEqual(inherited.agents.list[0].tools.alsoAllow, ['global-extra', ...TASK_TOOL_NAMES]);
  assert.deepEqual(withNativeTaskToolPolicy(result, 'main', TASK_TOOL_NAMES), result);
});
test('task factory delegates authentication/catalog and lifecycle to the host with exact registered tools', async t => {
  const f = await fixture(t); let params;
  f.input.reviewer.maxOutputTokens = 49152;
  const factory = createOpenClawReviewerFactory(f.api, { stopReviewEngine: 'task', runEmbeddedAgent: async p => { params = p; return scripted(p, f); } });
  const result = await factory(f.input); assert.equal(result.result.metricObjectJudgements[0].judgement, 'PASS');
  assert.equal(f.tools(params), null); await result.close();
  const old = factory.reviewCacheIdentity(); assert.equal(old, createOpenClawReviewerFactory(f.api, {}).reviewCacheIdentity());
});
for (const mode of ['parent-cancel', 'deadline']) test(`native ${mode} closes tools and rejects late results`, async t => {
  const f = await fixture(t), parent = new AbortController(); let params, held;
  const factory = createOpenClawReviewerFactory(f.api, { stopReviewEngine: 'task', runEmbeddedAgent: async p => {
    params = p; held = f.tools(p); if (mode === 'parent-cancel') setTimeout(() => parent.abort(new Error('parent cancelled')), 10);
    await new Promise(resolve => setTimeout(resolve, mode === 'deadline' ? 1100 : 100));
    await assert.rejects(held[0].execute('late', { path: 'app.js' }), /expired|abort|cancel|deadline/i);
    p.onAgentToolResult({ toolName: 'source_read', result: { content: [{ type: 'text', text: 'invented late proof' }] }, isError: false });
    return { payloads: [{ text: 'late PASS' }] };
  } });
  await assert.rejects(factory({ ...f.input, abortSignal: parent.signal, ...(mode === 'deadline' ? { deadlineAt: Date.now() + 900 } : {}) }));
  assert(params.abortSignal.aborted); assert.equal(f.tools(params), null); await new Promise(resolve => setTimeout(resolve, mode === 'deadline' ? 1200 : 150));
});
test('task tool registry binds session incarnation and denies sandboxed or stale definitions', async () => {
  let factory; const hooks = new Map(); registerTaskTools({ registerTool: fn => { factory = fn; }, on: (name, fn) => hooks.set(name, fn) });
  const ctx = { sessionId: 'private', sessionKey: 'agent:main:runtime-corrector:private' };
  const release = bindTaskTools({ ...ctx, active() {}, checkpoint() {}, tools: [{ name: 'source_read', execute: () => ({ content: [] }) }] });
  const tool = factory(ctx)[0]; assert.equal(factory({ ...ctx, sandboxed: true }), null);
  release(); await assert.rejects(tool.execute('stale', {}), /expired/); assert.equal(factory(ctx), null);
});
test('native protocol repairs reuse the private session with a fresh run identity and shared deadline', async t => {
  const f = await fixture(t), calls = [];
  const deadlineAt = Date.now() + 3000;
  const factory = createOpenClawReviewerFactory(f.api, { stopReviewEngine: 'task', deadlineAt, runEmbeddedAgent: async params => {
    calls.push({ ...params, dispatchedAt: Date.now() });
    if (calls.length === 1) return { payloads: [{ text: 'No submission yet.' }] };
    return scripted({ ...params, prompt: calls[0].prompt }, f);
  } });
  const handle = await factory(f.input); assert.equal(handle.result.metricObjectJudgements[0].judgement, 'PASS');
  assert.equal(calls.length, 2); assert.equal(calls[0].sessionId, calls[1].sessionId); assert.notEqual(calls[0].runId, calls[1].runId);
  assert(calls[1].timeoutMs < calls[0].timeoutMs);
  assert(calls.every(call => call.timeoutMs <= deadlineAt - call.dispatchedAt + 1));
  await handle.close();
});

test('receipt hooks accept only the bound incarnation and reject synthetic or late callbacks', () => {
  const hooks = new Map(); registerTaskTools({ registerTool() {}, on: (name, callback) => hooks.set(name, callback) });
  const ctx = { sessionId: 'receipt-private', sessionKey: 'agent:main:runtime-corrector:receipt-private' };
  let received = 0;
  const release = bindTaskTools({ ...ctx, tools: [], active() {}, checkpoint() {}, observeReceipt() { received++; } });
  const event = { toolName: 'source_read', toolCallId: 'actual-read', isSynthetic: false };
  const hook = hooks.get('tool_result_persist');
  hook(event, { ...ctx, sessionKey: 'agent:main:business' });
  hook(event, { ...ctx, sessionId: 'different-incarnation' });
  hook({ ...event, isSynthetic: true }, ctx); assert.equal(received, 0);
  assert.equal(hook(event, { sessionKey: ctx.sessionKey }), undefined); assert.equal(received, 1);
  release(); hook(event, ctx); assert.equal(received, 1);
});
