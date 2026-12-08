import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { validateJsonSchema } from '../json-schema-validator.mjs';

export const serverName = 'rc_private';
export const streamBoundary = 'cli.stream_tool_result.v1';
const configBridge = fileURLToPath(new URL('../review-task/cli-mcp-bridge.mjs', import.meta.url));
export const transportError = (code, message) => Object.assign(new Error(message), { code, reviewerRuntimeFailure: true });

export async function reservePrivateCall(calls, name, args, signal, engine, allowIdenticalCalls = false) {
  // The MCP request ID belongs to its own connection. An immutable read can
  // use an equivalent slot in the current batch, even if its own receipt
  // arrived first. Mutating tools still require a unique unreserved call.
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const matching = [...calls.values()].filter(call => call.name === name && isDeepStrictEqual(call.args, args));
    const open = matching.findLast(call => !call.observed);
    const matches = matching.filter(call => !call.reserved && (allowIdenticalCalls
      ? open && call.batch === open.batch && (!call.observed || call.verifiedReceipt) : !call.observed));
    if (matches.length === 1 || allowIdenticalCalls && matches.length > 1) {
      matches[0].reserved = true;
      return matches[0];
    }
    if (matches.length > 1) break;
    await delay(10, undefined, { signal });
  }
  throw transportError('REVIEWER_TOOL_CALL_UNBOUND', engine + ' did not expose a unique matching private tool call.');
}

export function killTree(child) {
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

export async function readFrames(stdout, consume, engine) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const checkFrame = frame => {
    if (Buffer.byteLength(frame) > 4 * 1024 * 1024)
      throw transportError('REVIEWER_OUTPUT_LIMIT', engine + ' returned an oversized stream frame.');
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

export function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || !content.every(block => block?.type === 'text' && typeof block.text === 'string')) return null;
  return content.map(block => block.text).join('');
}

export function verifyPrivateToolReceipt(calls, call, text, isError, engine, allowIdenticalCalls = false) {
  if (call.observed) return null;
  call.observed = true;
  const matches = result => result && isError === Boolean(result.isError) && text !== null && text === textContent(result.content);
  let owner = !call.receiptConsumed && matches(call.response) ? call : null;
  if (!owner && allowIdenticalCalls) {
    // ACP can complete the second read before its provisionally paired MCP
    // execution returns. Use a still-unclaimed, byte-identical receipt from
    // the same batch instead of assigning two acknowledgements to one result.
    const equivalent = [...calls.values()].filter(other => other.batch === call.batch
      && other.name === call.name && other.response && isDeepStrictEqual(other.args, call.args));
    if (equivalent.every(other => matches(other.response))) owner = equivalent.find(other => !other.receiptConsumed);
  }
  if (owner) {
    owner.receiptConsumed = true;
    call.verifiedReceipt = true;
    return owner.response;
  }
  if (isError) return null;
  throw transportError('REVIEWER_RECEIPT_MISMATCH', engine + ' changed a successful private tool result.');
}

export async function startPrivateToolServer(tools, reserve, context, signal) {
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
      call = await reserve(name, args, signal, tool.allowIdenticalCalls === true);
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
