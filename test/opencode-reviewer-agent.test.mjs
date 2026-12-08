import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createOpenCodeReviewerAgent } from '../lib/openclaw/opencode-reviewer-agent.mjs';
import { assertReviewerRunCompleted } from '../lib/openclaw/reviewer-policy.mjs';

const executable = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import readline from 'node:readline';
const configuration = JSON.parse(await fs.readFile('opencode.json', 'utf8'));
assert.equal(configuration.default_agent, 'rc-review');
assert.deepEqual(configuration.permissions.map(rule => [rule.action, rule.effect]),
  [['*', 'deny'], ['rc_private_read', 'allow'], ['rc_private_submit_proposal', 'allow']]);
assert.equal(configuration.providers['rc-reviewer'].models.review.modelID, 'fixture-model');
assert(!JSON.stringify(configuration).includes('fixture-credential'));
const sessionId = 'ses-fixture';
let bridge;
const send = record => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...record }) + '\n');
const update = value => send({ method: 'session/update', params: { sessionId, update: value } });
const selected = model => [{ id: 'model', currentValue: model }, { id: 'mode', currentValue: 'rc-review' }];
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new' || method === 'session/resume') {
    if (method === 'session/resume') assert.equal(params.sessionId, sessionId);
    assert.equal(params.cwd, process.cwd());
    assert.equal(params.mcpServers.length, 1);
    bridge = Object.fromEntries(params.mcpServers[0].env.map(x => [x.name, x.value]));
    send({ id, result: { sessionId, configOptions: selected('rc-reviewer/review') } });
  }
  if (method !== 'session/prompt') continue;
  const scenario = params.prompt[0].text;
  if (scenario === 'timeout') { await new Promise(() => setInterval(() => {}, 5000)); }
  if (scenario === 'mismatch') { update({ sessionUpdate: 'config_option_update', configOptions: selected('unexpected/model') }); continue; }
  if (scenario === 'overflow') {
    send({ id, error: { code: -32603, message: 'Maximum context length exceeded' } });
    continue;
  }
  function startTool(toolCallId, name, rawInput) {
    update({ sessionUpdate: 'tool_call', toolCallId, name: 'rc_private_' + name, status: 'pending', rawInput: {} });
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', rawInput });
  }
  function requestTool(name, rawInput) {
    return fetch(bridge.RC_STOP_BRIDGE_URL, { method: 'POST', headers: {
      authorization: 'Bearer ' + bridge.RC_STOP_BRIDGE_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'call', name, arguments: rawInput }) }).then(response => response.json());
  }
  function finishTool(toolCallId, result, altered = false) {
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: result.isError ? 'failed' : 'completed', content: [{ type: 'content', content: {
      type: 'text', text: altered ? 'different result' : result.content[0].text } }] });
  }
  async function useTool(toolCallId, name, rawInput, altered = false) {
    startTool(toolCallId, name, rawInput);
    const result = await requestTool(name, rawInput);
    finishTool(toolCallId, result, altered);
    return result.content[0].text;
  }
  if (scenario === 'read' || scenario === 'altered') {
    assert.equal(await useTool('call-1', 'read', { path: 'original.txt' }, scenario === 'altered'), 'Original requirement excerpt');
  }
  if (['parallel', 'parallel-altered', 'receipt-reuse', 'ambiguous-write'].includes(scenario)) {
    const write = scenario === 'ambiguous-write';
    const name = write ? 'submit_proposal' : 'read';
    const input = write ? { statement: 'Keep the original default.' } : { path: 'original.txt' };
    startTool('call-1', name, input);
    startTool('call-2', name, input);
    const pendingWrite = write ? requestTool(name, input) : null;
    const second = await requestTool(name, input);
    const blockedWrite = pendingWrite && await pendingWrite;
    assert.equal(Boolean(second.isError), write);
    finishTool('call-2', second);
    const first = blockedWrite || (scenario === 'receipt-reuse' ? second : await requestTool(name, input));
    assert.equal(Boolean(first.isError), write);
    finishTool('call-1', first, scenario === 'parallel-altered');
  }
  if (scenario === 'proposal') {
    const first = JSON.parse(await useTool('proposal-1', 'submit_proposal', { statement: 'Keep the original default.' }));
    assert.deepEqual(first, { accepted: false, repair: 'Attach an original source range.' });
    const repair = JSON.parse(await useTool('proposal-2', 'submit_proposal', { statement: 'Keep the original default.', reference: 'original.txt:1' }));
    assert.deepEqual(repair, { accepted: true });
  }
  update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: '{"accepted":true}' } });
  send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3 } } });
}`;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-opencode-test-'));
  const binary = path.join(root, 'fixture.mjs'), sessionFile = path.join(root, 'session.jsonl');
  t.after(async () => {
    const saved = await fs.readFile(sessionFile + '.opencode.json', 'utf8').then(JSON.parse, () => null);
    const temp = await fs.realpath(os.tmpdir());
    if (saved && path.dirname(saved.directory) === temp && path.basename(saved.directory).startsWith('rc-opencode-'))
      await fs.rm(saved.directory, { force: true, recursive: true });
    await fs.rm(root, { force: true, recursive: true });
  });
  await fs.writeFile(binary, executable);
  const agent = createOpenCodeReviewerAgent({ launch: async () => ({ executable: process.execPath, argsPrefix: [binary] }) });
  const reviewer = { model: 'studio/fixture-model' };
  const config = { models: { providers: { studio: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions',
    apiKey: '${RC_TEST_REVIEW_KEY}', models: [{ id: 'fixture-model', contextWindow: 16384 }] } } } };
  const env = { ...process.env, RC_TEST_REVIEW_KEY: 'fixture-credential' };
  const { agentOptions } = agent.selectModel(reviewer, undefined, env, { config });
  const observed = [], executed = [];
  const run = (prompt, extra) => agent.run({ sessionFile, sessionId: 'rc-fixture', runId: prompt, prompt,
    timeoutMs: 8000, extraSystemPrompt: 'Review the original requirement.', ...extra }, {
    env, reviewer, agentOptions, beforeReceiptAppend: receipt => observed.push(receipt),
    tools: [{ name: 'read', description: 'Read the original source', allowIdenticalCalls: true, parameters: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, execute(id, args) {
      assert(['call-1', 'call-2'].includes(id));
      assert.equal(args.path, 'original.txt');
      executed.push({ id, tool: 'read' });
      return { content: [{ type: 'text', text: 'Original requirement excerpt' }] };
    } }, { name: 'submit_proposal', description: 'Submit or repair a proposal', parameters: {
      type: 'object', properties: { statement: { type: 'string' }, reference: { type: 'string' } }, required: ['statement'],
    }, execute(id, args) {
      assert.equal(args.statement, 'Keep the original default.');
      executed.push({ id, tool: 'submit_proposal' });
      if (id === 'proposal-2') assert.equal(args.reference, 'original.txt:1');
      return { content: [{ type: 'text', text: JSON.stringify(args.reference
        ? { accepted: true } : { accepted: false, repair: 'Attach an original source range.' }) }] };
    } }],
  });
  return { run, agent, config, env, observed, executed, sessionFile };
}

test('OpenCode uses the MA provider and resumes the same backend session with genuine RC tool receipts', async t => {
  const { run, observed, sessionFile } = await fixture(t);
  const first = await run('read');
  assert.doesNotThrow(() => assertReviewerRunCompleted(first));
  assert.equal(first.meta.agentMeta.model, 'fixture-model');
  assert.equal(observed.length, 1);
  assert.equal(observed[0].receiptBoundary, 'cli.stream_tool_result.v1');
  assert.equal(observed[0].hostToolCallId, 'call-1');
  const resumed = await run('resume');
  assert.doesNotThrow(() => assertReviewerRunCompleted(resumed));
  const transcript = (await fs.readFile(sessionFile, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(transcript.filter(row => row.type === 'session').length, 1);
  assert.equal(transcript.filter(row => row.message?.role === 'toolResult').length, 1);
  assert.equal(transcript.at(-1).runId, 'resume');
});

test('OpenCode rejects altered tool receipts and substitutions of the selected model', async t => {
  const { run, observed, agent, config, env } = await fixture(t);
  await assert.rejects(run('altered'), { code: 'REVIEWER_RECEIPT_MISMATCH' });
  assert.deepEqual(observed, []);
  await assert.rejects(run('mismatch'), { code: 'REVIEWER_MODEL_MISMATCH' });
  assert.throws(() => agent.selectModel({ model: 'studio/other' }, undefined, env, { config }), { code: 'REVIEWER_MODEL_UNAVAILABLE' });
});

test('OpenCode preserves two identical reads with reversed receipt order', async t => {
  const { run, observed, executed } = await fixture(t);
  const result = await run('parallel');
  assert.doesNotThrow(() => assertReviewerRunCompleted(result));
  assert.deepEqual(executed.map(({ id }) => id).sort(), ['call-1', 'call-2']);
  assert.deepEqual(observed.map(row => row.hostToolCallId), ['call-2', 'call-1']);
});

test('altered and reused receipts are rejected and ambiguous writes never execute', async t => {
  const { run, observed, executed } = await fixture(t);
  await assert.rejects(run('parallel-altered'), { code: 'REVIEWER_RECEIPT_MISMATCH' });
  assert.deepEqual(observed.map(row => row.hostToolCallId), ['call-2']);
  observed.length = 0;
  executed.length = 0;
  await assert.rejects(run('receipt-reuse'), { code: 'REVIEWER_RECEIPT_MISMATCH' });
  assert.deepEqual(observed.map(row => row.hostToolCallId), ['call-2']);
  assert.deepEqual(executed.map(row => row.id), ['call-1']);
  observed.length = 0;
  executed.length = 0;
  const result = await run('ambiguous-write');
  assert.doesNotThrow(() => assertReviewerRunCompleted(result));
  assert.deepEqual(executed, []);
  assert.deepEqual(observed, []);
});

test('OpenCode delivers a proposal rejection and its accepted repair in one private session', async t => {
  const { run, observed } = await fixture(t);
  const result = await run('proposal');
  assert.doesNotThrow(() => assertReviewerRunCompleted(result));
  assert.deepEqual(observed.map(({ hostToolCallId, message }) => ({ id: hostToolCallId, accepted: JSON.parse(message.content[0].text).accepted })),
    [{ id: 'proposal-1', accepted: false }, { id: 'proposal-2', accepted: true }]);
});

test('OpenCode reports context exhaustion and settles timed-out or cancelled children', async t => {
  const { run } = await fixture(t);
  const overflow = await run('overflow');
  assert.throws(() => assertReviewerRunCompleted(overflow), { hostContextOverflow: true });
  await assert.rejects(run('timeout', { timeoutMs: 350 }), { code: 'REVIEWER_DEADLINE' });
  const controller = new AbortController();
  const running = run('timeout', { abortSignal: controller.signal });
  await delay(300);
  controller.abort(new Error('Fixture cancellation'));
  await assert.rejects(running, /Fixture cancellation/u);
  const resumed = await run('resume');
  assert.doesNotThrow(() => assertReviewerRunCompleted(resumed));
});
