import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveMaxOutputTokens } from '../agent-output.mjs';
import { resolveReviewerSession, reviewerFailureDetail } from '../runtime-v2/reviewer.mjs';
import { atomicWriteJson, sha256 } from '../runtime-v2/utils.mjs';
import { killTree, readFrames, reservePrivateCall, serverName, startPrivateToolServer, streamBoundary,
  textContent, transportError, verifyPrivateToolReceipt } from './headless-agent-transport.mjs';
import { createAcpxSession, resolveAcpxCli } from './opencode-acpx-session.mjs';

const engine = 'OpenCode';
const agentName = 'rc-review';
const providerName = 'rc-reviewer';
const modelRef = providerName + '/review';
const keyName = 'RC_OPENCODE_REVIEW_KEY';
const toolPrefix = serverName + '_';
const contextOverflow = /context[ _-](?:window|length|limit|overflow)|prompt (?:is )?too (?:long|large)|too many (?:input )?tokens/iu;
const fault = transportError;

async function resolveExecutable(env) {
  const explicit = env.RUNTIME_CORRECTOR_OPENCODE_EXECUTABLE;
  const executable = explicit || (process.platform === 'win32' && env.APPDATA
    ? path.join(env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe') : 'opencode');
  if (process.platform === 'win32') {
    if (!path.isAbsolute(executable) || !/\.exe$/iu.test(executable))
      throw fault('REVIEWER_LAUNCH_FAILED', 'Configure a native OpenCode executable using RUNTIME_CORRECTOR_OPENCODE_EXECUTABLE.');
    if (!await fs.stat(executable).then(file => file.isFile(), () => false))
      throw fault('REVIEWER_LAUNCH_FAILED', 'The configured OpenCode executable was not found.');
  }
  return executable;
}

function selectModel(reviewer, configuredModel, env, { config, reviewerModel } = {}) {
  let model, baseUrl, apiKey, api, contextWindow, packageOptions;
  if (reviewer.session === 'independent') {
    const { envOverrides } = resolveReviewerSession({ reviewer, env });
    model = reviewer.provider?.model;
    baseUrl = envOverrides?.ANTHROPIC_BASE_URL;
    apiKey = envOverrides?.ANTHROPIC_AUTH_TOKEN;
    api = 'anthropic-messages';
  } else {
    const ref = reviewer.model?.replace(/^opencode\//u, '') || configuredModel || reviewerModel;
    const sep = typeof ref === 'string' ? ref.indexOf('/') : -1;
    const provider = sep > 0 ? config?.models?.providers?.[ref.slice(0, sep)] : null;
    const spec = provider?.models?.find(item => item.id === ref.slice(sep + 1));
    if (!spec) throw fault('REVIEWER_MODEL_UNAVAILABLE', `OpenCode requires a configured MA provider/model for private review (${ref || 'none selected'}).`);
    model = spec.id;
    baseUrl = provider.baseUrl;
    contextWindow = spec.contextWindow;
    api = spec.api ?? provider.api;
    apiKey = provider.apiKey;
    const fromEnv = typeof apiKey === 'string' && /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(apiKey);
    if (fromEnv) apiKey = env[fromEnv[1]];
    if (apiKey?.source === 'env') apiKey = env[apiKey.id];
    if (spec.compat?.maxTokensField) packageOptions = { maxTokensField: spec.compat.maxTokensField };
  }
  if (!model || !/^https?:\/\//iu.test(baseUrl ?? '') || typeof apiKey !== 'string' || !apiKey.trim())
    throw fault('REVIEWER_PROVIDER_UNAVAILABLE', 'OpenCode could not resolve the selected review endpoint, model and credential.');
  if (!['openai-completions', 'anthropic-messages'].includes(api))
    throw fault('REVIEWER_PROVIDER_UNAVAILABLE', `OpenCode private review does not support the selected MA API (${api ?? 'unspecified'}).`);
  return { model, agentOptions: { model, baseUrl, apiKey, api, contextWindow, packageOptions },
    agentCacheIdentity: sha256({ model, baseUrl, api, executable: env.RUNTIME_CORRECTOR_OPENCODE_EXECUTABLE }) };
}

function createAcp(executable, args, options, signal, receive) {
  const child = spawn(executable, args, { ...options, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let next = 0, stderr = '', stopping, failure;
  const rejectAll = error => {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
  };
  const stop = () => { stopping ??= Promise.resolve(killTree(child)); };
  const cancel = () => { rejectAll(signal.reason); stop(); };
  const closed = new Promise(resolve => {
    child.once('error', error => rejectAll(fault('REVIEWER_LAUNCH_FAILED', `Cannot start OpenCode: ${error.code ?? error.name}.`)));
    child.once('close', code => {
      rejectAll(fault('REVIEWER_STREAM_INVALID', `OpenCode closed before replying (${code ?? 'signal'}).`));
      resolve();
    });
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk.slice(0, Math.max(0, 8000 - stderr.length)); });
  child.stdin.on('error', error => { rejectAll(error); stop(); });
  const send = value => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const frames = readFrames(child.stdout, async frame => {
    if (frame.method && frame.id !== undefined) {
      if (frame.method === 'session/request_permission') {
        const reject = frame.params?.options?.find(item => item.kind === 'reject_once');
        send({ id: frame.id, result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } });
      } else send({ id: frame.id, error: { code: -32601, message: 'Unavailable during RC private review.' } });
    } else if (frame.method === 'session/update') await receive(frame.params);
    else if (pending.has(frame.id)) {
      const waiter = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.error) waiter.reject(Object.assign(new Error(frame.error.message), { acpError: frame.error }));
      else waiter.resolve(frame.result);
    }
  }, engine).catch(error => { rejectAll(error); stop(); });
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  return {
    call(method, params) {
      signal.throwIfAborted();
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const id = ++next;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
    },
    get stderr() { return stderr; },
    async close() {
      signal.removeEventListener('abort', cancel);
      child.stdin.end();
      stop();
      await Promise.all([stopping, closed, frames]);
    },
  };
}

function createDirectSession({ executable, args, cwd, env, signal, receive }) {
  const acp = createAcp(executable, args, { cwd, env }, signal, receive);
  return {
    async open(sessionId, mcpServers) {
      const initialized = await acp.call('initialize', { protocolVersion: 1, clientInfo: { name: 'runtime-corrector', version: '1' },
        clientCapabilities: { session: { compaction: {} } } });
      if (initialized?.protocolVersion !== 1) throw fault('REVIEWER_LAUNCH_FAILED', 'OpenCode did not negotiate ACP protocol 1.');
      return acp.call(sessionId ? 'session/resume' : 'session/new', { ...(sessionId ? { sessionId } : {}), cwd, mcpServers });
    },
    setOption: (sessionId, configId, value) => acp.call('session/set_config_option', { sessionId, configId, value }),
    prompt: (sessionId, text) => acp.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    get stderr() { return acp.stderr; },
    close: acp.close,
  };
}

function createTranscript(params, context, transport) {
  const calls = new Map(), tools = new Map(context.tools.map(tool => [tool.name, tool]));
  let activeSession, prompting = false, turnStarted = false, batch = 0, text = '', finalMessageId;
  const append = data => fs.appendFile(params.sessionFile, JSON.stringify(data) + '\n', { mode: 0o600 });
  const recordMessage = message => append({ type: 'message', runId: params.runId, message });
  const turn = async () => {
    if (!turnStarted) {
      turnStarted = true;
      await params.onAssistantMessageStart?.();
      context.onActivity?.('model.call.completed');
    }
  };
  return {
    reserve: (name, args, signal, allowIdenticalCalls) => reservePrivateCall(calls, name, args, signal, engine, allowIdenticalCalls),
    async start(id, resumed) {
      activeSession = id;
      if (!resumed) await append({ type: 'session', id: params.sessionId, backendSessionId: id, reviewAgent: 'opencode',
        model: context.agentOptions.model, ...(transport === 'acpx' ? { transport } : {}) });
      prompting = true;
    },
    async consume({ sessionId, update } = {}) {
      if (!prompting || !update) return;
      if (sessionId !== activeSession || update._meta?.['opencode/child-session'])
        throw fault('REVIEWER_SESSION_CHANGED', 'OpenCode emitted activity from outside the private review session.');
      if (update.sessionUpdate === 'config_option_update') {
        assertSelection(update.configOptions, 'model', modelRef);
      } else if (update.sessionUpdate === 'compaction_update' && update.status === 'completed') {
        await context.onCompaction?.(update);
      } else if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        await turn();
        finalMessageId = update.messageId;
        text += update.content.text;
        if (Buffer.byteLength(text) > 1024 * 1024)
          throw fault('REVIEWER_OUTPUT_LIMIT', 'The OpenCode reviewer response exceeds 1 MiB.');
      } else if (update.sessionUpdate === 'tool_call') {
        await turn();
        const name = update.name?.startsWith(toolPrefix) && update.name.slice(toolPrefix.length);
        if (!tools.has(name) || typeof update.toolCallId !== 'string' || calls.has(update.toolCallId))
          throw fault('REVIEWER_STREAM_INVALID', 'OpenCode emitted a foreign or duplicate private tool call.');
        if ([...calls.values()].every(call => call.observed)) batch++;
        calls.set(update.toolCallId, { id: update.toolCallId, name, batch });
        text = '';
      } else if (update.sessionUpdate === 'tool_call_update') {
        const call = calls.get(update.toolCallId);
        if (!call) throw fault('REVIEWER_TOOL_CALL_UNBOUND', 'OpenCode emitted a result for an unknown private tool call.');
        if (update.status === 'in_progress' && update.rawInput && call.args === undefined) {
          await recordMessage({ role: 'assistant', content: [{ type: 'toolCall', id: call.id, name: call.name, arguments: update.rawInput }] });
          call.args = update.rawInput;
        } else if (['completed', 'failed'].includes(update.status) && !call.observed) {
          const isError = update.status === 'failed', output = textContent(update.content?.map(item => item.content));
          const result = verifyPrivateToolReceipt(calls, call, output, isError, engine, tools.get(call.name)?.allowIdenticalCalls);
          if (result) {
            const message = { role: 'toolResult', toolName: call.name, toolCallId: call.id, content: [{ type: 'text', text: output }], isError };
            const event = { toolName: call.name, toolCallId: call.id, hostToolCallId: call.id, args: call.args,
              isSynthetic: false, isError, receiptBoundary: streamBoundary, message };
            await context.beforeReceiptAppend?.(event);
            await recordMessage(message);
            await context.afterReceiptAppend?.(event, result);
            context.onActivity?.('tool.execution.completed');
          }
          if ([...calls.values()].every(item => item.observed)) turnStarted = false;
        }
      }
    },
    async finish() {
      if (text) await recordMessage({ role: 'assistant', id: finalMessageId, content: [{ type: 'text', text }] });
      return text;
    },
  };
}

function assertSelection(options, id, value) {
  const selected = options?.find(item => item.id === id)?.currentValue;
  if (selected !== value) throw fault(id === 'model' ? 'REVIEWER_MODEL_MISMATCH' : 'REVIEWER_BACKEND_CONFIGURATION',
    `OpenCode reported ${selected ?? 'no selection'} for the private review ${id}; expected ${value}.`);
}

function assertReviewerSelection(options, extra) {
  assertSelection(options, 'model', modelRef);
  assertSelection(options, 'mode', agentName);
  if (extra) assertSelection(options, extra.id, extra.value);
}

async function openStorage(params, identity) {
  const file = params.sessionFile + '.opencode.json';
  const temp = await fs.realpath(os.tmpdir());
  const saved = await fs.readFile(file, 'utf8').then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (saved) {
    const directory = await fs.realpath(saved.directory).catch(() => null);
    if (!directory || path.dirname(directory) !== temp || !path.basename(directory).startsWith('rc-opencode-') || saved.identity !== identity)
      throw fault('REVIEWER_SESSION_CHANGED', 'The saved OpenCode reviewer session no longer has its original binding.');
    return { file, directory, sessionId: saved.sessionId };
  }
  const directory = await fs.mkdtemp(path.join(temp, 'rc-opencode-'));
  await atomicWriteJson(file, { directory, identity });
  return { file, directory };
}

export function createOpenCodeReviewerAgent({ transport = 'direct',
  launch = async env => ({ executable: await resolveExecutable(env), argsPrefix: [] }) } = {}) {
  const activeSessions = new Set();
  return { backend: 'opencode', selectModel(reviewer, model, env, selection) {
    const selected = selectModel(reviewer, model, env, selection);
    if (transport === 'acpx') selected.agentCacheIdentity = sha256({ direct: selected.agentCacheIdentity, transport,
      acpxCli: env.RUNTIME_CORRECTOR_ACPX_CLI });
    return selected;
  },
    async run(params, context) {
      const { env, reviewer, tools, agentOptions } = context;
      const { model, baseUrl, apiKey, api, contextWindow, packageOptions } = agentOptions;
      const timeout = AbortSignal.timeout(params.timeoutMs);
      const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, timeout]) : timeout;
      signal.throwIfAborted();
      if (activeSessions.has(params.sessionId)) throw fault('REVIEWER_BUSY', 'OpenCode reviewer is already running.');
      activeSessions.add(params.sessionId);
      let bridge, connection, promptStarted = false, childEnv;
      try {
        const acpxCli = transport === 'acpx' ? await resolveAcpxCli(env) : undefined;
        const { executable, argsPrefix } = await launch(env);
        await fs.mkdir(path.dirname(params.sessionFile), { recursive: true });
        const identity = sha256({ session: params.sessionId, model, baseUrl, api, executable, ...(acpxCli ? { acpxCli } : {}) });
        const { file, directory, sessionId } = await openStorage(params, identity);
        const cwd = path.join(directory, 'review');
        const profile = path.join(directory, 'home');
        await fs.mkdir(cwd, { recursive: true });
        const output = resolveMaxOutputTokens(reviewer.maxOutputTokens);
        const effort = reviewer.effort === 'max' ? 'high' : reviewer.effort;
        const packageName = '@opencode/ai/providers/' + (api === 'anthropic-messages' ? 'anthropic' : 'openai-compatible');
        const config = { model: modelRef, small_model: modelRef, default_agent: agentName, autoupdate: false,
          agents: { [agentName]: { mode: 'primary', system: params.extraSystemPrompt, model: modelRef } },
          providers: { [providerName]: { package: packageName, env: [keyName], settings: { ...packageOptions, baseURL: baseUrl,
            apiKey: '{env:' + keyName + '}' }, models: { review: { modelID: model, limit: { context: contextWindow ?? 128000, output } } } } },
          permissions: [{ action: '*', resource: '*', effect: 'deny' }, ...tools.map(tool => ({ action: toolPrefix + tool.name, resource: '*', effect: 'allow' }))] };
        await fs.writeFile(path.join(cwd, 'opencode.json'), JSON.stringify(config), { mode: 0o600 });
        childEnv = { ...env, USERPROFILE: profile, XDG_CONFIG_HOME: path.join(profile, 'config'), XDG_DATA_HOME: path.join(profile, 'data'),
          XDG_STATE_HOME: path.join(profile, 'state'), XDG_CACHE_HOME: path.join(profile, 'cache'), OPENCODE_DISABLE_AUTOUPDATE: '1',
          OPENCODE_DISABLE_MODELS_FETCH: '1', [keyName]: apiKey };
        for (const key of ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR', 'OPENCODE_TEST_HOME', 'OPENCODE_SERVER_URL']) delete childEnv[key];
        const transcript = createTranscript(params, context, transport);
        bridge = await startPrivateToolServer(tools, transcript.reserve, context, signal);
        const mcp = bridge.config.mcpServers[serverName];
        const mcpServers = [{ name: serverName, command: mcp.command, args: mcp.args,
          env: Object.entries(mcp.env).map(([name, value]) => ({ name, value })) }];
        const options = { executable, args: [...argsPrefix, 'acp'], cwd, env: childEnv, signal, receive: transcript.consume };
        connection = acpxCli
          ? createAcpxSession({ ...options, cli: acpxCli, directory, modelRef, timeoutMs: params.timeoutMs, assertReviewerSelection })
          : createDirectSession(options);
        const session = await connection.open(sessionId, mcpServers);
        const id = sessionId ?? session?.sessionId;
        if (!id || session?.sessionId && id !== session.sessionId) throw fault('REVIEWER_SESSION_CHANGED', 'OpenCode returned an unexpected review session.');
        assertReviewerSelection(session.configOptions);
        if (effort && effort !== 'off') {
          const setting = session.configOptions.find(option => option.id === 'effort');
          if (setting?.options?.some(item => item.value === effort)) {
            const updated = await connection.setOption(id, 'effort', effort);
            assertSelection(updated?.configOptions, 'effort', effort);
          }
        }
        await atomicWriteJson(file, { directory, identity, sessionId: id });
        await transcript.start(id, Boolean(sessionId));
        promptStarted = true;
        const reply = await connection.prompt(id, params.prompt);
        const text = await transcript.finish();
        const stopReason = reply?.stopReason;
        const usage = reply?.usage;
        if (!['end_turn', 'max_tokens', 'cancelled'].includes(stopReason))
          throw fault('REVIEWER_STREAM_INVALID', `OpenCode returned an unexpected stop reason (${stopReason ?? 'missing'}).`);
        return { payloads: stopReason === 'end_turn' && text ? [{ text }] : [], meta: {
          stopReason, ...(stopReason === 'cancelled' ? { aborted: true } : {}),
          agentMeta: { model, ...(usage ? { usage: { input: usage.inputTokens, output: usage.outputTokens } } : {}) } } };
      } catch (error) {
        if (timeout.aborted && !params.abortSignal?.aborted) throw fault('REVIEWER_DEADLINE', 'OpenCode review deadline exhausted.');
        signal.throwIfAborted();
        if (error.reviewerRuntimeFailure) throw error;
        const message = reviewerFailureDetail({ stderr: connection?.stderr, stdout: error.message }, childEnv ?? env);
        if (!promptStarted) throw fault('REVIEWER_LAUNCH_FAILED', message || 'Could not initialize the OpenCode private review.');
        return { payloads: [], meta: { error: { message: message || 'OpenCode did not finish the private review.',
          ...(contextOverflow.test(JSON.stringify(error.acpError ?? {}) + '\n' + message) ? { kind: 'context_overflow' } : {}) } } };
      } finally {
        try { await connection?.close(); }
        finally {
          try { await bridge?.close(); }
          finally { activeSessions.delete(params.sessionId); }
        }
      }
    },
  };
}
