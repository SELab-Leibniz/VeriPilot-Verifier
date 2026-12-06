import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveClaudeLaunchPlan } from '../claude-executable.mjs';
import { withAgentOutputEnvironment } from '../agent-output.mjs';
import { independentReviewerEnvironment, resolveReviewerSession, reviewerFailureDetail } from '../runtime-v2/reviewer.mjs';
import { sha256 } from '../runtime-v2/utils.mjs';
import { validateJsonSchema } from '../json-schema-validator.mjs';

const serverName = 'rc_private';
const prefix = 'mcp__' + serverName + '__';
const streamBoundary = 'cli.stream_tool_result.v1';
const configBridge = fileURLToPath(new URL('../review-task/cli-mcp-bridge.mjs', import.meta.url));
const transportError = (code, message) => Object.assign(new Error(message), { code, reviewerRuntimeFailure: true });
const cliModelAliases = new Set(['default', 'best', 'sonnet', 'opus', 'haiku', 'fable', 'opusplan']);
const withoutContextSuffix = model => model.replace(/\[1m\]$/iu, '');

function checkSelectedModel(requested, reported) {
  if (!requested || typeof reported !== 'string') return;
  const expected = withoutContextSuffix(requested);
  if (cliModelAliases.has(expected) || withoutContextSuffix(reported) === expected) return;
  throw transportError('REVIEWER_MODEL_MISMATCH', `Claude Code selected ${reported} for the requested reviewer model ${requested}.`);
}

function selectModel(reviewer, configuredModel, env) {
  const roleModel = reviewer.model?.startsWith('claude-code/') ? reviewer.model.slice('claude-code/'.length)
    : reviewer.model && !reviewer.model.includes('/') ? reviewer.model : null;
  let cliModel = roleModel || configuredModel || undefined;
  let providerEnvironment;
  if (reviewer.session === 'independent') {
    const session = resolveReviewerSession({ reviewer, env });
    cliModel = reviewer.provider?.model;
    if (!session.envOverrides || !cliModel)
      throw new Error('Independent Claude Code reviewers require provider.baseUrl, provider.model and a populated apiKeyEnv.');
    providerEnvironment = session.envOverrides;
  }
  return {
    model: cliModel ?? env.ANTHROPIC_MODEL ?? 'configured',
    agentOptions: { cliModel, providerEnvironment },
    agentCacheIdentity: sha256({
      endpoint: providerEnvironment?.ANTHROPIC_BASE_URL ?? env.ANTHROPIC_BASE_URL,
      profile: env.CLAUDE_CONFIG_DIR,
      executable: env.RUNTIME_CORRECTOR_CLAUDE_EXECUTABLE || env.CLAUDE_CODE_EXECUTABLE,
    }),
  };
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    return new Promise(resolve => {
      execFile(executable, ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, error => {
        if (error) child.kill();
        resolve();
      });
    });
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
}

async function readFrames(stdout, consume) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const checkFrame = frame => {
    if (Buffer.byteLength(frame) > 4 * 1024 * 1024)
      throw transportError('REVIEWER_OUTPUT_LIMIT', 'A Claude Code stream frame is too large.');
  };
  for await (const chunk of stdout) {
    pending += decoder.write(chunk);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      checkFrame(line);
      if (line.trim()) await consume(JSON.parse(line));
    }
    checkFrame(pending);
  }
  pending += decoder.end();
  checkFrame(pending);
  if (pending.trim()) await consume(JSON.parse(pending));
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || !content.every(block => block?.type === 'text' && typeof block.text === 'string')) return null;
  return content.map(block => block.text).join('');
}

function createTranscript({ sessionId, sessionFile, runId }, onTurn, context) {
  // This is an RC-owned projection of the CLI's genuine call/result stream.
  // In particular, executing an MCP request does not acknowledge its result.
  const calls = new Map(), messages = new Set();
  let initialized = false, final, stopReason;
  const append = record => fs.appendFile(sessionFile, JSON.stringify(record) + '\n', { mode: 0o600 });
  const recordMessage = message => append({ type: 'message', runId, message });
  return {
    get final() { return final; },
    get initialized() { return initialized; },
    get stopReason() { return stopReason; },
    async reserve(name, args, signal) {
      // stdout and MCP use different pipes. Wait for the exact current
      // assistant call, and reject identical concurrent calls as ambiguous.
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        const matches = [...calls.values()].filter(call => !call.reserved && call.name === name && isDeepStrictEqual(call.args, args));
        if (matches.length === 1) {
          matches[0].reserved = true;
          return matches[0];
        }
        if (matches.length > 1) break;
        await delay(10, undefined, { signal });
      }
      throw transportError('REVIEWER_TOOL_CALL_UNBOUND', 'Claude Code did not expose a unique matching private tool call.');
    },
    async consume(frame, resumed) {
      if (frame.parent_tool_use_id) return;
      if (frame.session_id !== sessionId) {
        if (frame.type === 'result' || frame.type === 'system' && frame.subtype === 'init')
          throw transportError('REVIEWER_SESSION_CHANGED', 'Claude Code returned a different private review session.');
        return;
      }
      if (frame.type === 'system' && frame.subtype === 'init') {
        if (initialized) throw transportError('REVIEWER_STREAM_INVALID', 'Claude Code initialized the review twice.');
        checkSelectedModel(context.agentOptions?.cliModel, frame.model);
        if (!resumed) await append({ type: 'session', id: sessionId, reviewAgent: 'claude-code', model: frame.model ?? null });
        initialized = true;
      }
      if (!initialized) return;
      if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
        await context.onCompaction?.(frame.compact_metadata);
      } else if (frame.type === 'assistant') {
        const message = frame.message;
        if (!Array.isArray(message?.content)) return;
        if (!messages.has(message.id)) {
          messages.add(message.id);
          await onTurn?.();
        }
        stopReason = message.stop_reason ?? stopReason;
        const blocks = message.content.map(block => {
          if (block.type !== 'tool_use') return block;
          if (!block.name?.startsWith(prefix) || typeof block.id !== 'string' || calls.has(block.id))
            throw transportError('REVIEWER_STREAM_INVALID', 'Claude Code emitted a foreign or duplicate private tool call.');
          return { type: 'toolCall', id: block.id, name: block.name.slice(prefix.length), arguments: block.input };
        });
        await recordMessage({ role: 'assistant', id: message.id, model: message.model, content: blocks, stopReason: message.stop_reason });
        for (const block of blocks) if (block.type === 'toolCall') {
          calls.set(block.id, { id: block.id, name: block.name, args: block.arguments });
        }
        context.onActivity?.('model.call.completed');
      } else if (frame.type === 'user' && Array.isArray(frame.message?.content)) {
        for (const block of frame.message.content) {
          if (block.type !== 'tool_result') continue;
          const call = calls.get(block.tool_use_id);
          if (!call?.response || call.observed) continue;
          const isError = block.is_error === true, text = textContent(block.content);
          if (isError !== Boolean(call.response.isError) || text === null || text !== textContent(call.response.content)) {
            if (!isError) throw transportError('REVIEWER_RECEIPT_MISMATCH', 'Claude Code changed a successful private tool result.');
            continue;
          }
          call.observed = true;
          const message = { role: 'toolResult', toolName: call.name, toolCallId: call.id, content: [{ type: 'text', text }], isError };
          const event = { toolName: call.name, toolCallId: call.id, hostToolCallId: call.id, args: call.args,
            isSynthetic: false, isError, receiptBoundary: streamBoundary, message };
          await context.beforeReceiptAppend?.(event);
          await recordMessage(message);
          await context.afterReceiptAppend?.(event, call.response);
          context.onActivity?.('tool.execution.completed');
        }
      } else if (frame.type === 'result') final = frame;
    },
  };
}

async function toolServer(tools, transcript, context, signal) {
  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from('Bearer ' + token);
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const catalog = tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters }));
  const server = http.createServer(async (request, response) => {
    const own = Buffer.from(request.headers.authorization ?? '');
    if (request.method !== 'POST' || own.length !== authorization.length || !timingSafeEqual(own, authorization)) {
      response.writeHead(403).end();
      return;
    }
    const send = value => {
      if (!response.destroyed) response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    let call;
    try {
      signal.throwIfAborted();
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error('Private tool request is too large.');
        chunks.push(chunk);
      }
      const { method, name, arguments: args } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (method === 'list') return send({ tools: catalog });
      const tool = method === 'call' ? byName.get(name) : null;
      if (!tool) throw new Error('Unknown private review tool.');
      call = await transcript.reserve(name, args, signal);
      const decision = await context.beforeTool?.(name, args);
      if (decision?.block) throw new Error(decision.blockReason);
      signal.throwIfAborted();
      const [issue] = validateJsonSchema(args, tool.parameters);
      if (issue) throw new Error(`${issue.pointer}: ${issue.message}`);
      call.response = await tool.execute(call.id, args, signal);
      signal.throwIfAborted();
      const text = textContent(call.response?.content);
      if (text === null) throw new Error('A private review tool must return text.');
      send({ content: [{ type: 'text', text }], isError: call.response.isError === true });
    } catch (error) {
      const result = { content: [{ type: 'text', text: String(error?.message ?? error).slice(0, 2000) }], isError: true };
      if (call) call.response = result;
      send(result);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    config: { mcpServers: { [serverName]: { command: process.execPath, args: [configBridge],
      env: { RC_STOP_BRIDGE_URL: 'http://127.0.0.1:' + server.address().port + '/', RC_STOP_BRIDGE_TOKEN: token } } } },
    async close() { await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }); },
  };
}

export function createClaudeReviewerAgent({ resolveLaunchPlan = resolveClaudeLaunchPlan } = {}) {
  const activeSessions = new Set();
  async function run(params, context) {
    const { sessionId, sessionFile, prompt, extraSystemPrompt, cwd, timeoutMs, abortSignal } = params;
    const { tools, reviewer, agentOptions = {}, env } = context;
    const { cliModel, providerEnvironment } = agentOptions;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
    signal.throwIfAborted();
    if (activeSessions.has(sessionId)) throw transportError('REVIEWER_BUSY', 'Claude Code reviewer is already running.');
    activeSessions.add(sessionId);
    let server, commandDirectory, configFile, promptFile;
    try {
      const launch = await resolveLaunchPlan(env);
      if (process.platform === 'win32' && /\.(?:cmd|bat|ps1)$/iu.test(launch.executable))
        throw transportError('REVIEWER_LAUNCH_FAILED', 'Configure a native Claude Code executable. Shell shims are unsupported.');
      const resumed = await fs.stat(sessionFile).then(stat => stat.size > 0, error => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      const transcript = createTranscript(params, params.onAssistantMessageStart, context);
      server = await toolServer(tools, transcript, context, signal);
      const directory = path.dirname(sessionFile);
      await fs.mkdir(directory, { recursive: true });
      // Keep the CLI's argument paths short even inside a deep Windows task
      // directory. The private transcript stays at the RC-owned path.
      commandDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-claude-'));
      configFile = path.join(commandDirectory, 'mcp.json');
      promptFile = path.join(commandDirectory, 'system.txt');
      await Promise.all([
        fs.writeFile(configFile, JSON.stringify(server.config), { mode: 0o600 }),
        fs.writeFile(promptFile, extraSystemPrompt, { mode: 0o600 }),
      ]);
      const args = [...launch.argsPrefix, '--print', '--output-format', 'stream-json', '--verbose',
        resumed ? '--resume' : '--session-id', sessionId, '--system-prompt-file', promptFile,
        '--setting-sources', providerEnvironment ? '' : 'user', '--settings', '{"disableAllHooks":true,"autoMemoryEnabled":false}',
        '--mcp-config', configFile, '--strict-mcp-config', '--disable-slash-commands',
        '--permission-mode', 'dontAsk', '--tools', ''];
      // Only this invocation's RC catalog is preauthorized. The bridge
      // independently checks the bound invocation, arguments and tool name.
      if (tools.length) args.push('--allowedTools', tools.map(tool => prefix + tool.name).join(','));
      if (cliModel) args.push('--model', cliModel);
      if (reviewer.effort && reviewer.effort !== 'off') args.push('--effort', reviewer.effort);
      if (reviewer.maxBudgetUsd != null) args.push('--max-budget-usd', String(reviewer.maxBudgetUsd));
      const childEnv = withAgentOutputEnvironment(env, reviewer.maxOutputTokens);
      delete childEnv.CLAUDECODE;
      if (providerEnvironment) independentReviewerEnvironment(childEnv, providerEnvironment);
      if (reviewer.effort === 'off') childEnv.MAX_THINKING_TOKENS = '0';
      signal.throwIfAborted();
      const child = spawn(launch.executable, args, { cwd, env: childEnv, windowsHide: true, detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'] });
      let stopping, stderr = '', fault;
      const stop = () => { stopping ??= Promise.resolve(killTree(child)); };
      const closed = new Promise(resolve => {
        child.once('error', error => { fault ??= transportError('REVIEWER_LAUNCH_FAILED', 'Cannot start Claude Code: ' + error.message); });
        child.once('close', resolve);
      });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', text => { stderr += text.slice(0, Math.max(0, 8000 - stderr.length)); });
      child.stdin.on('error', error => {
        if (error.code !== 'EPIPE') { fault ??= error; stop(); }
      });
      child.stdin.end(prompt, 'utf8');
      const frames = readFrames(child.stdout, frame => transcript.consume(frame, resumed)).catch(error => {
        fault ??= error; stop();
      });
      const [code] = await Promise.all([closed, frames]);
      signal.removeEventListener('abort', stop);
      await stopping;
      if (timeout.aborted && !abortSignal?.aborted) throw transportError('REVIEWER_DEADLINE', 'Claude Code review deadline exhausted.');
      signal.throwIfAborted();
      if (fault) throw fault;
      const result = transcript.final;
      const usage = result?.usage;
      const stdout = Array.isArray(result?.errors) ? result.errors.join('\n') : result?.result;
      const message = reviewerFailureDetail({ stderr, stdout }, childEnv);
      const error = code !== 0 || !result || !transcript.initialized || result.is_error
        ? { message: message || 'Claude Code did not return a successful result.',
          ...(/context (?:window|limit)|prompt is too long|context overflow:\s*prompt too large|maximum context length is \d+ tokens/iu
            .test(message + '\n' + (stdout ?? '')) ? { kind: 'context_overflow' } : {}) } : null;
      return { payloads: typeof result?.result === 'string' && !error ? [{ text: result.result }] : [],
        meta: { ...(error ? { error } : {}), stopReason: transcript.stopReason,
          ...(usage ? { agentMeta: { usage: { input: usage.input_tokens, output: usage.output_tokens,
            cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens } } } : {}) } };
    } finally {
      try {
        await server?.close();
        if (configFile) await fs.rm(configFile, { force: true });
        if (promptFile) await fs.rm(promptFile, { force: true });
        if (commandDirectory) await fs.rmdir(commandDirectory);
      } finally { activeSessions.delete(sessionId); }
    }
  }
  return { backend: 'claude-code', selectModel, run };
}
