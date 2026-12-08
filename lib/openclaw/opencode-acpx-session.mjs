import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { killTree, readFrames, transportError as fault } from './headless-agent-transport.mjs';

const engine = 'OpenCode via ACPX';
const sessionName = 'rc-private';
const bundleCli = ['claw-plugin', 'acpx', 'node_modules', 'acpx', 'dist', 'cli.js'];
const isFile = file => fs.stat(file).then(stat => stat.isFile(), () => false);

export async function resolveAcpxCli(env) {
  if (process.platform !== 'win32')
    throw fault('REVIEWER_BACKEND_CONFIGURATION', 'The MatrixAssistant ACPX transport requires Windows.');
  const explicit = env.RUNTIME_CORRECTOR_ACPX_CLI;
  if (explicit !== undefined) {
    if (path.isAbsolute(explicit) && await isFile(explicit)) return fs.realpath(explicit);
    throw fault('REVIEWER_LAUNCH_FAILED', 'RUNTIME_CORRECTOR_ACPX_CLI must point to the absolute path of the bundled ACPX CLI script.');
  }
  const checked = new Set();
  for (const start of [process.resourcesPath, env.MATRIX_OPENCLAW_DIR, process.argv[1]]) {
    if (!start || !path.isAbsolute(start)) continue;
    for (let root = start; !checked.has(root); root = path.dirname(root)) {
      checked.add(root);
      const file = path.join(root, ...bundleCli);
      if (await isFile(file)) return fs.realpath(file);
    }
  }
  throw fault('REVIEWER_LAUNCH_FAILED', 'MatrixAssistant ACPX was not found. Set RUNTIME_CORRECTOR_ACPX_CLI to the bundled dist/cli.js.');
}

export function createAcpxSession({ cli, executable, args, cwd, directory, env, modelRef, timeoutMs, signal, receive, assertReviewerSelection }) {
  // ACPX parses this command itself. Windows paths cannot contain double quotes.
  const agentCommand = [executable, ...args].map(value => '"' + value.replaceAll('\\', '/') + '"').join(' ');
  const mcpFile = path.join(directory, 'acpx-mcp.json');
  const flags = ['--agent', agentCommand, '--cwd', cwd, '--format', 'json', '--json-strict',
    '--deny-all', '--no-terminal', '--non-interactive-permissions', 'fail', '--auth-policy', 'skip',
    '--model', modelRef, '--timeout', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    '--ttl', '2', '--mcp-config', mcpFile];
  let cleanupRequired = false, secrets = [], selectedOption;
  const safe = value => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value ?? ''));

  async function command(args, { commandSignal = signal, input, onFrame, cancel } = {}) {
    commandSignal.throwIfAborted();
    const child = spawn(process.execPath, [cli, ...flags, ...args], {
      cwd, env, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    });
    let header, rpcError, stopping, launchError;
    const stop = () => stopping ??= Promise.resolve().then(async () => {
      await cancel?.().catch(() => {});
      await killTree(child);
    });
    const closed = new Promise(resolve => {
      child.once('error', error => { launchError = error; });
      child.once('close', resolve);
    });
    const frames = readFrames(child.stdout, async frame => {
      if (frame.jsonrpc !== '2.0') header = frame;
      if (frame.error) rpcError = frame.error;
      await onFrame?.(frame);
    }, engine).catch(async error => {
      await stop();
      if (error instanceof SyntaxError)
        throw fault('REVIEWER_STREAM_INVALID', 'ACPX emitted invalid JSON.');
      throw error;
    });
    commandSignal.addEventListener('abort', stop, { once: true });
    if (commandSignal.aborted) void stop();
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    try {
      const [code] = await Promise.all([closed, frames]);
      commandSignal.throwIfAborted();
      if (launchError) throw fault('REVIEWER_LAUNCH_FAILED', 'Cannot start ACPX (' + (launchError.code ?? launchError.name) + ').');
      if (code !== 0) {
        const message = safe(rpcError?.message ?? header?.message ?? header?.error?.message);
        throw Object.assign(new Error(message || 'ACPX ' + args[0] + ' exited with code ' + code + '.'),
          { acpError: safe(JSON.stringify(rpcError?.data ?? header?.error?.data ?? null)) });
      }
      return header;
    } finally {
      commandSignal.removeEventListener('abort', stop);
      await Promise.all([closed, stopping]);
    }
  }

  return {
    async open(sessionId, mcpServers) {
      secrets = mcpServers.flatMap(server => server.env.map(entry => entry.value)).filter(Boolean);
      await fs.mkdir(env.USERPROFILE, { recursive: true });
      cleanupRequired = true;
      await fs.writeFile(mcpFile, JSON.stringify({ mcpServers }), { mode: 0o600 });
      const opened = await command(['sessions', 'new', '--name', sessionName, ...(sessionId ? ['--resume-session', sessionId] : [])]);
      const record = await command(['sessions', 'show', sessionName]);
      if (!record?.acpSessionId || record.acpSessionId !== opened?.acpxSessionId ||
        (sessionId && sessionId !== record.acpSessionId))
        throw fault('REVIEWER_SESSION_CHANGED', 'ACPX returned an unexpected OpenCode session.');
      if (record.protocolVersion !== 1)
        throw fault('REVIEWER_LAUNCH_FAILED', 'ACPX did not negotiate ACP protocol 1 with OpenCode.');
      return { sessionId: record.acpSessionId, configOptions: record.acpx?.config_options };
    },
    async setOption(id, configId, value) {
      const updated = await command(['set', configId, value, '-s', sessionName]);
      if (updated?.acpxSessionId !== id)
        throw fault('REVIEWER_SESSION_CHANGED', 'ACPX changed OpenCode sessions while setting an option.');
      selectedOption = { id: configId, value };
      return updated;
    },
    async prompt(id, input) {
      let requestId, resumeId, result;
      await command(['prompt', '-s', sessionName, '--file', '-'], {
        input: JSON.stringify([{ type: 'text', text: input }]),
        cancel: () => command(['cancel', '-s', sessionName], { commandSignal: AbortSignal.timeout(2000) }),
        async onFrame(frame) {
          if (frame.method === 'session/new' ||
            (['session/prompt', 'session/load', 'session/resume'].includes(frame.method) && frame.params?.sessionId !== id))
            throw fault('REVIEWER_SESSION_CHANGED', 'ACPX changed OpenCode sessions during the private review.');
          if (frame.method === 'session/resume' || frame.method === 'session/load') resumeId = frame.id;
          if (resumeId !== undefined && frame.id === resumeId && frame.result) {
            if (frame.result.sessionId && frame.result.sessionId !== id)
              throw fault('REVIEWER_SESSION_CHANGED', 'ACPX resumed an unexpected OpenCode session.');
            if (frame.result.configOptions) assertReviewerSelection(frame.result.configOptions, selectedOption);
          }
          if (frame.method === 'session/prompt') {
            if (requestId !== undefined || frame.id === undefined)
              throw fault('REVIEWER_STREAM_INVALID', 'ACPX emitted an unexpected OpenCode prompt request.');
            requestId = frame.id;
          }
          // ACPX can replay previous turns while reopening the provider session.
          // Only events from the current prompt may bind the current MCP bridge.
          if (requestId === undefined || result) return;
          if (frame.method === 'session/update') await receive(frame.params);
          if (frame.id === requestId && frame.result?.stopReason) result = frame.result;
        },
      });
      if (!result) throw fault('REVIEWER_STREAM_INVALID', 'ACPX closed without a terminal reply for the OpenCode prompt.');
      return result;
    },
    async close() {
      if (!cleanupRequired) return;
      try { await command(['sessions', 'close', sessionName], { commandSignal: AbortSignal.timeout(3000) }); }
      catch { /* The private queue has a short idle TTL. */ }
      finally { await fs.rm(mcpFile, { force: true }); }
    },
  };
}
