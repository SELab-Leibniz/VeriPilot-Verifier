import fs from 'node:fs/promises';
import path from 'node:path';
import { isPathInside } from '../path-utils.mjs';
import { createLiveSourceTools } from '../review-task/live-source-tools.mjs';
import { sourcePage, toolText } from '../review-task/source-tools.mjs';
import { STOP_CITATIONS_SCHEMA, STOP_CITE_IDS_SCHEMA } from '../runtime-v2/stop-citations.mjs';
import { documentReviewTool } from '../document-tools.mjs';
import { currentReviewerProgress, observeInternalTool } from './internal-context.mjs';
import { assertRequiredReviewerTools } from './native-config.mjs';
import { progressReviewTool, skillCareReviewTool } from './reviewer-progress.mjs';
import { observeReviewTaskReceipt, reviewTaskTools } from './task-tools.mjs';

const restricted = /^(?:\.git|\.aws|\.ssh|\.env(?:\..*)?|auth-profiles\.json|openclaw\.json|[^/]*(?:credentials|secret|api[-_]?key)[^/]*)$/iu;

async function workspaceTools({ projectRoot, cwd, requestDirectory, semanticReviewRequestPath }) {
  const root = await fs.realpath(projectRoot);
  const reviewRoot = path.join(root, '.runtime-correction');
  const semanticRequest = semanticReviewRequestPath && path.resolve(root, semanticReviewRequestPath);
  const sourceRoot = semanticRequest && path.join(path.dirname(semanticRequest), 'user-sources');
  const allowed = file => isPathInside(root, file) && !path.relative(root, file).split(path.sep).some(part => restricted.test(part))
    && (!isPathInside(reviewRoot, file) || isPathInside(requestDirectory, file)
      || file === semanticRequest || sourceRoot && isPathInside(sourceRoot, file));
  const navigation = createLiveSourceTools(cwd, {
    onPath(requested, file) {
      if (!allowed(requested) || !allowed(file)) throw Object.assign(new Error('Path is outside this private review.'), { code: 'EACCES' });
    },
    // Keep the existing read-proof format and cite the exact original bytes.
    async readPage({ args, file, signal }) {
      const handle = await fs.open(file, 'r');
      try {
        const maxBytes = 16 * 1024 * 1024;
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes || await fs.realpath(file) !== file)
          throw new Error('Only bounded UTF-8 files within this review are readable.');
        const bytes = Buffer.alloc(stat.size + 1);
        let size = 0;
        while (size < bytes.length) {
          const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
          signal?.throwIfAborted();
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs)
          throw new Error('File changed during private review read.');
        const page = sourcePage(bytes.subarray(0, size), args, { legacyPageFormat: true });
        const { start, end, totalLines, nextOffset } = page.details.page;
        const data = toolText(page), text = data.slice(0, data.lastIndexOf('\n[RC page '));
        const footer = nextOffset === null ? '' : '\n\n[Showing lines ' + start + '-' + end + ' of ' + totalLines
          + '. Use offset=' + nextOffset + ' to continue.]';
        return { content: [{ type: 'text', text: text + footer }] };
      } finally { await handle.close(); }
    },
  });
  const read = navigation.find(tool => tool.name === 'read');
  read.description = 'Read exact UTF-8 lines from a file in the current project or this review request. For more lines, use the offset in the result.';
  read.parameters = { type: 'object', additionalProperties: false, required: ['path'], properties: {
    path: { type: 'string' }, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 400 },
  } };
  return navigation.map(tool => tool === read ? tool : { ...tool,
    description: 'Navigate the current project by literal ' + (tool.name === 'grep' ? 'text' : 'path') + '. Results help find original files.',
    parameters: { ...tool.parameters, properties: { ...tool.parameters.properties,
      path: { type: 'string', description: 'File or directory within the current project.' } } },
  });
}

function adaptCitationArguments(tool) {
  // Headless tool calls can carry citation arrays as JSON text. Decode the two
  // Stop citation fields before the existing path, range and hash checks.
  const citationFields = Object.entries(tool.parameters?.properties ?? {})
    .filter(([, schema]) => schema === STOP_CITATIONS_SCHEMA || schema === STOP_CITE_IDS_SCHEMA)
    .map(([name]) => name);
  if (!citationFields.length) return tool;

  return { ...tool, execute(id, args, signal) {
    const decoded = { ...args };
    for (const field of citationFields) {
      if (typeof args[field] !== 'string') continue;
      try {
        const value = JSON.parse(args[field]);
        if (Array.isArray(value)) decoded[field] = value;
      } catch { /* Let the Stop tool report the malformed citation. */ }
    }
    return tool.execute(id, decoded, signal);
  } };
}

// Adapt the RC-owned tools to the private agent's invocation. The process
// adapter supplies authentic results and owns the CLI protocol and lifetime.
export async function runHeadlessReview(agent, params, { selection, reviewer, env, reviewPaths, inheritHostTools = false, onActivity, onCompaction }) {
  const ctx = { sessionId: params.sessionId, sessionKey: params.sessionKey, runId: params.runId, agentId: params.agentId };
  let tools = reviewTaskTools(ctx);
  if (!tools) {
    if (!reviewPaths) throw new Error('Private review tools did not bind to this invocation.');
    const candidates = await workspaceTools({ ...reviewPaths, cwd: params.cwd });
    const allowed = new Set(params.toolsAllow ?? candidates.map(tool => tool.name));
    // Respect explicit host denies even when the work is delegated to a CLI.
    const required = [...allowed].filter(name => name === 'read' || params.toolsAllow?.includes(name));
    assertRequiredReviewerTools(selection.config, params.agentId, required, selection);
    tools = candidates.filter(tool => allowed.has(tool.name) && (tool.name === 'read' || inheritHostTools)).filter(tool => {
      if (tool.name === 'read') return true;
      try { assertRequiredReviewerTools(selection.config, params.agentId, [tool.name], selection); return true; }
      catch (error) { if (error.code !== 'RC_REQUIRED_TOOLS_DENIED') throw error; return false; }
    });
    for (const tool of [progressReviewTool(ctx), skillCareReviewTool(ctx), documentReviewTool(ctx)].filter(Boolean)) {
      assertRequiredReviewerTools(selection.config, params.agentId, [tool.name], selection);
      tools.push(tool);
    }
  }
  return agent.run(params, {
    tools: tools.map(adaptCitationArguments), reviewer, env, agentOptions: selection.agentOptions, onActivity,
    beforeTool: observeInternalTool,
    beforeReceiptAppend(event) {
      const toolCtx = { ...ctx, toolName: event.toolName, toolCallId: event.toolCallId };
      observeReviewTaskReceipt(event, toolCtx);
      currentReviewerProgress(ctx)?.acceptSkillReceipt?.(event, toolCtx);
    },
    async afterReceiptAppend(event, output) {
      const result = { ...output, content: event.message.content };
      if (event.toolName === 'read') await observeInternalTool('read:result', { ...event, result });
      await params.onAgentToolResult?.({ ...event, result });
    },
    async onCompaction(event) {
      await onCompaction?.();
      await currentReviewerProgress(ctx)?.skillCare?.checkpoint('after_compaction');
      params.onAgentEvent?.({ stream: 'compaction', data: event });
    },
  });
}
