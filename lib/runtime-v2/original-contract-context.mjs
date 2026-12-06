import fs from 'node:fs/promises';
import path from 'node:path';
import { scanSemanticSource, isTestSource } from '../semantic-graph-syntax.mjs';
import { sha256 } from './utils.mjs';

export const ORIGINAL_CONTEXT_VERSION = 7;
const MAX_CONTEXT_BYTES = 24 * 1024;
const MAX_INPUT_CASES = 10;
const MAX_DEPENDENCY_CASES = 6;
const SETUP_HOOKS = new Set(['beforeEach', 'beforeAll', 'setup']);
const INPUT_BOUNDARY_NAME = /\b(?:missing|absent|empty|null|undefined|malformed|invalid|incomplete|uninitialized)\b|缺失|缺少|未提供|空值|无效|不完整/u;
const numbered = (lines, start, end) => lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n');
const entryKey = entry => `${entry.path}\0${entry.symbol}`;
const namedTokens = text => new Set(text.match(/[\p{L}_$][\p{L}\d_$]*(?:\.[\p{L}_$][\p{L}\d_$]*)*/gu));

function capturedTestExcerpt(test, range, context) {
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.end < range.start) return null;
  const covering = context?.excerpts?.find(item => item.path === test.path && item.sha256 === test.sha256
    && item.start <= range.start && item.end >= range.end);
  if (!covering) return null;
  return covering.text.split('\n').slice(range.start - covering.start, range.end - covering.start + 1).join('\n');
}

export function originalSetupExcerpts(checks, context) {
  const ordered = checks.filter(item => item.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP')
    .sort((a, b) => Number(Boolean(b.originalTest.setupRange)) - Number(Boolean(a.originalTest.setupRange)));
  let remaining = 2400;
  const shown = new Set(), excerpts = new Map();
  for (const { id, originalTest } of ordered) {
    const { path, sha256, setupRange, setupLine, callLine } = originalTest;
    const key = JSON.stringify([path, sha256, setupRange ?? [setupLine, callLine]]);
    if (shown.has(key)) continue;
    const range = setupRange ?? { start: setupLine, end: Math.min(originalTest.end, (callLine ?? setupLine) + 3) };
    const text = capturedTestExcerpt(originalTest, range, context);
    const bytes = text ? Buffer.byteLength(text) : 0;
    if (!bytes || bytes > remaining) continue;
    remaining -= bytes;
    shown.add(key);
    excerpts.set(id, text);
  }
  return excerpts;
}

export function originalDependencyReviewExcerpts(checks, context) {
  let remaining = 4 * 1024;
  const excerpts = new Map();
  for (const { id, originalTest: test } of checks.filter(item => item.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP')) {
    if (!Number.isSafeInteger(test.callLine)) continue;
    const setup = test.setupRange ?? { start: test.setupLine, end: test.setupLine };
    const call = { start: test.callLine, end: Math.min(test.end ?? test.callLine, test.callLine + 2) };
    const setupText = capturedTestExcerpt(test, setup, context);
    const callText = capturedTestExcerpt(test, call, context);
    if (!setupText || !callText) continue;
    const bytes = Buffer.byteLength(JSON.stringify([setupText, callText]));
    if (bytes > remaining) continue;
    remaining -= bytes;
    excerpts.set(id, [{ ...setup, text: setupText }, { ...call, text: callText }]);
  }
  return excerpts;
}

export function originalInlineCaseExcerpt(test, bytes, maxBytes) {
  const { start, end, setupLine, callLine } = test;
  if (![start, end, setupLine, callLine].every(Number.isSafeInteger)
    || start < 1 || setupLine < start || callLine <= setupLine || end < callLine || sha256(bytes) !== test.sha256) return null;
  const lines = bytes.toString('utf8').split(/\r?\n/u);
  if (end > lines.length) return null;
  const text = numbered(lines, start, end);
  return Buffer.byteLength(text) <= maxBytes ? text : null;
}

function collectMentionedEntries(candidates, graph, inventory) {
  const entries = new Map(), outlines = new Map(), namedCalls = new Map();
  if (!graph?.query) return entries;
  const callable = declaration => ['function', 'method'].includes(declaration.kind)
    && inventory.has(declaration.path) && !isTestSource(declaration.path);
  const remember = (declaration, item) => {
    const entry = { path: declaration.path, symbol: declaration.qualified ?? declaration.symbol };
    const key = entryKey(entry);
    if (!entries.has(key)) entries.set(key, { entry, declarationLine: declaration.line, guidanceIds: new Set(), ownerGuidanceIds: new Set() });
    const match = entries.get(key);
    match.guidanceIds.add(item.id);
    if (item.contractCell === 'owner_signature') match.ownerGuidanceIds.add(item.id);
  };
  const callsTo = symbol => {
    if (namedCalls.has(symbol)) return namedCalls.get(symbol);
    const incoming = graph.query({ operation: 'incoming', symbol });
    const [declaration] = incoming.definitions ?? [];
    if (!declaration || incoming.ambiguous || !callable(declaration)) {
      namedCalls.set(symbol, null);
      return null;
    }
    const calls = [...incoming.hits ?? []];
    for (let offset = incoming.nextOffset; offset != null && offset < 72;) {
      const page = graph.query({ operation: 'incoming', symbol, offset });
      calls.push(...page.hits ?? []);
      offset = page.nextOffset;
    }
    const result = { declaration, calls: calls.filter(ref => ref.relation === 'call' && ref.target?.symbol === symbol
      && ref.target.path === declaration.path && ref.target.line === declaration.line) };
    namedCalls.set(symbol, result);
    return result;
  };
  for (const item of candidates) {
    if (item.type !== 'guidance' || !item.id) continue;
    const names = namedTokens(item.statement);
    const ranges = (item.evidence ?? []).filter(({ path: file }) => inventory.has(file) && !isTestSource(file));
    for (const { path: file, startLine, endLine } of ranges) {
      if (!outlines.has(file)) {
        const declarations = [];
        for (let offset = 0; ; ) {
          const page = graph.query({ operation: 'outline', file, offset });
          declarations.push(...page.hits ?? []);
          if (page.nextOffset == null) break;
          offset = page.nextOffset;
        }
        outlines.set(file, declarations);
      }
      for (const declaration of outlines.get(file)) {
        if (!callable(declaration) || ![declaration.symbol, declaration.qualified].some(name => names.has(name))) continue;
        const citesDeclaration = startLine <= declaration.line && declaration.line <= endLine;
        const citesNamedEntry = declaration.qualified && names.has(declaration.qualified)
          && declaration.line <= endLine && startLine <= declaration.endLine;
        if (citesDeclaration || citesNamedEntry) remember(declaration, item);
      }
    }
    for (const name of names) {
      if (!name.includes('.') || !ranges.length) continue;
      const target = callsTo(name);
      if (target?.calls.some(ref => ranges.some(range => range.path === ref.path && range.startLine <= ref.line && ref.line <= range.endLine)))
        remember(target.declaration, item);
    }
  }
  return entries;
}

/** Syntactic context, never a verdict about what a hook intercepts or authorizes. */
export function originalTestRanges(source, file, testLines = [], symbols = scanSemanticSource(source, file).symbols) {
  const lines = source.split(/\r?\n/u);
  const tests = symbols.filter(record => record.item.kind === 'test');
  const ranges = [];
  const first = tests[0]?.item.line;
  // Imports, fixture values, helper functions and the initial suite hooks are
  // often the decisive part that a case-only excerpt loses.
  if (first > 1) ranges.push({ start: 1, end: first - 1 });
  for (const record of symbols.filter(record => record.item.kind === 'test-hook'))
    ranges.push({ start: record.item.line, end: record.endLine });
  for (const line of testLines) {
    const record = tests.find(test => test.item.line <= line && test.endLine >= line);
    if (record) ranges.push({ start: record.item.line, end: record.endLine });
  }
  return mergeRanges(ranges, lines.length);
}

function mergeRanges(ranges, lineCount) {
  const result = [];
  for (const range of ranges.filter(range => range.start > 0 && range.end >= range.start)
    .map(range => ({ start: range.start, end: Math.min(range.end, lineCount) }))
    .sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = result.at(-1);
    if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else result.push({ ...range });
  }
  return result;
}

/** Bind already discovered original cases to their original setup, once per file. */
export function originalFailureContext(source, file, line, end, maxBytes = MAX_CONTEXT_BYTES) {
  const lines = source.split(/\r?\n/u);
  let context = `Task-start public test: ${file}\nSource SHA256: ${sha256(source)}\n`
    + 'Setup and assertions below are original source, not candidate test edits. A failed early assertion does not execute or retire the later assertions.\n'
    + numbered(lines, line, end);
  for (const range of originalTestRanges(source, file)) {
    const excerpt = '\n[Original setup / cleanup]\n' + numbered(lines, range.start, range.end);
    context += Buffer.byteLength(context + excerpt) <= maxBytes - 512 ? excerpt
      : `\n[Additional original setup at ${file}:${range.start}-${range.end}; read original source if needed.]`;
  }
  return context;
}

/**
 * Prepare existing source for the existing counterexample/selector/Stop calls.
 * The linked test is navigation and an input premise for later review.
 */
export async function prepareOriginalContractContext({ tree, inventory, graph, candidates, signal, sourceDirectory, maxBytes = MAX_CONTEXT_BYTES }) {
  const requested = new Map(), sources = new Map(), omitted = [], entries = new Map();
  const dependencySetupCases = new Map();
  const add = (file, start, end) => {
    if (!inventory.has(file)) return;
    if (!requested.has(file)) requested.set(file, []);
    requested.get(file).push({ start, end });
  };
  const source = async file => {
    if (!sources.has(file)) {
      const absolute = path.resolve(tree, file), relative = path.relative(tree, absolute);
      try {
        if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || relative === '..'
          || await fs.realpath(absolute) !== absolute) throw new Error('Original context must stay inside its immutable snapshot.');
        const bytes = await fs.readFile(absolute, { signal }), text = bytes.toString('utf8'), hash = sha256(bytes);
        if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) throw new Error('Original source encoding is unavailable.');
        if (sourceDirectory) {
          await fs.mkdir(sourceDirectory, { recursive: true });
          const saved = path.join(sourceDirectory, hash);
          await fs.writeFile(saved, bytes, { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
          if (sha256(await fs.readFile(saved)) !== hash) throw new Error('Original snapshot bytes changed.');
        }
        const testSource = isTestSource(file) ? scanSemanticSource(text, file) : null;
        sources.set(file, { hash, text, ...(testSource ? { symbols: testSource.symbols, uses: testSource.uses } : {}) });
      } catch {
        signal?.throwIfAborted();
        sources.set(file, { unavailable: true });
        omitted.push({ path: file, reason: 'Original source could not be read; no candidate source was substituted.' });
      }
    }
    return sources.get(file);
  };
  for (const item of candidates) {
    if (item.entryPoint) entries.set(entryKey(item.entryPoint), item.entryPoint);
    for (const range of item.evidence ?? []) add(range.path, range.startLine, range.endLine);
  }
  const mentions = collectMentionedEntries(candidates, graph, inventory);
  const mentionedEntries = [];
  for (const [key, { entry }] of mentions) entries.set(key, entry);
  const guidanceById = new Map(candidates.map(item => [item.id, item.statement]));
  const dependencyOwners = new Map([...mentions.values()].filter(item => item.ownerGuidanceIds.size)
    .map(({ entry, ownerGuidanceIds }) => [entry.symbol, namedTokens([...ownerGuidanceIds]
      .map(id => guidanceById.get(id)).join(' '))]));
  // Evidence can identify a public owner or configuration ingress without a
  // scenario. Carry those original lines too; do not silently narrow to the
  // selector's preferred implementation entry.
  for (const entry of entries.values()) {
    if (!inventory.has(entry.path) || !graph?.query) continue;
    const mention = mentions.get(entryKey(entry));
    let directTest, originalCaller;
    let firstTest = false;
    const entryDependencies = new Set(), entryCases = new Map();
    for (let offset = 0; offset < 72; offset += 12) {
      signal?.throwIfAborted();
      const context = graph.query({ operation: 'context', file: entry.path, symbol: entry.symbol, direction: 'incoming', depth: 1, offset });
      for (const definition of context.definitions ?? []) add(definition.path, definition.line, definition.endLine);
      const declaration = context.definitions?.length === 1 ? context.definitions[0] : null;
      if (offset === 0) for (const { caller, call } of context.testBoundaries ?? []) {
        if (caller.path === entry.path && [caller.qualified, caller.symbol].includes(entry.symbol) && call.target?.symbol)
          entryDependencies.add(call.target.symbol);
      }
      for (const ref of context.hits ?? []) {
        const originalCall = mention && ref.relation === 'call' && ref.target?.path === entry.path
          && ref.target.symbol === entry.symbol && ref.target.line === mention.declarationLine;
        if (originalCall && !originalCaller && !ref.testSource && !isTestSource(ref.path)
          && inventory.has(ref.path) && typeof ref.within === 'string')
          originalCaller = { path: ref.path, symbol: ref.within, line: ref.line };
        if (!ref.testSource || !inventory.has(ref.path) || !isTestSource(ref.path)) continue;
        const original = await source(ref.path);
        if (original.unavailable) continue;
        // All setup/cleanup stays visible. One complete original invocation
        // per entry keeps this bounded; other cases retain source navigation.
        for (const range of originalTestRanges(original.text, ref.path, firstTest ? [] : [ref.line], original.symbols))
          add(ref.path, range.start, range.end);
        const test = original.symbols.find(({ item, endLine }) => item.kind === 'test' && item.line <= ref.line && endLine >= ref.line);
        if (!test) continue;
        const location = { path: ref.path, title: test.item.symbol.slice(0, 180), start: test.item.line, end: test.endLine, sha256: original.hash };
        if (originalCall && !directTest) directTest = { ...location, callLine: ref.line };
        firstTest = true;
        const key = `${ref.path}:${test.item.line}`;
        if (ref.relation !== 'call' || ref.target?.path !== entry.path || ref.target.symbol !== entry.symbol
          || entryCases.has(key) || dependencySetupCases.has(key) || dependencySetupCases.size >= MAX_DEPENDENCY_CASES) continue;
        const argumentsInCase = original.uses.filter(use => use.origin === test && use.argumentTo);
        const localSetup = argumentsInCase.find(use => entryDependencies.has(use.label));
        // A suite's setup applies to descendant tests, never sibling suites.
        const hookSetup = localSetup ? null : original.uses.filter(({ origin, argumentTo, label }) =>
          argumentTo && origin?.item.kind === 'test-hook' && SETUP_HOOKS.has(origin.item.symbol)
          && entryDependencies.has(label) && dependencyOwners.has(label)
          && (origin.lexicalScope.length === 0 || test.lexicalScope.includes(origin.lexicalScope[0])))
          .sort((a, b) => b.origin.lexicalScope.length - a.origin.lexicalScope.length || b.line - a.line)[0];
        const setup = localSetup ?? hookSetup;
        if (!setup) continue;
        const hook = hookSetup && { start: hookSetup.origin.item.line, end: hookSetup.origin.endLine };
        const focusedInputs = hookSetup && dependencyOwners.get(hookSetup.label);
        // Keep a case whose original argument is named in the dependency guidance.
        const focused = Boolean(focusedInputs && argumentsInCase.some(({ label, argumentTo }) =>
          argumentTo.line === ref.line && label.includes('.') && focusedInputs.has(label)));
        entryCases.set(key, { setupCount: argumentsInCase.length, hook: Boolean(hook), focused,
          boundary: INPUT_BOUNDARY_NAME.test(location.title.toLowerCase()),
          location: { ...location, entry, callLine: ref.line, dependency: setup.label, setupLine: setup.line,
            ...(hook ? { setupRange: hook } : {}),
            ...(declaration ? { entryRange: { start: declaration.line, end: declaration.endLine } } : {}) } });
      }
      if (context.nextOffset == null) break;
      if (offset === 60) omitted.push({ path: entry.path, symbol: entry.symbol, reason: 'More incoming source navigation is available.' });
    }
    const rankedSetups = [...entryCases].sort(([, a], [, b]) => Number(a.hook) - Number(b.hook)
      || (a.hook ? Number(b.focused) - Number(a.focused) || Number(a.boundary) - Number(b.boundary) : a.setupCount - b.setupCount)
      || a.location.start - b.location.start);
    for (const [key, { location }] of rankedSetups.slice(0, Math.min(2, MAX_DEPENDENCY_CASES - dependencySetupCases.size)))
      dependencySetupCases.set(key, location);
    if (mention && (directTest || mention.ownerGuidanceIds.size) && !(await source(entry.path)).unavailable) {
      if (!directTest && originalCaller) add(originalCaller.path, originalCaller.line, originalCaller.line);
      mentionedEntries.push({ entryPoint: entry, declarationLine: mention.declarationLine, candidateIds: [...mention.guidanceIds],
        ...(directTest ? { originalTest: directTest } : originalCaller ? { originalCaller } : {}),
        ...(mention.ownerGuidanceIds.size ? { ownerGuidanceIds: [...mention.ownerGuidanceIds] } : {}) });
    }
  }
  // Account for frozen-source navigation before spending the excerpt budget.
  const ordered = [...requested].sort(([a], [b]) => Number(isTestSource(b)) - Number(isTestSource(a)));
  for (const [file] of ordered) await source(file);
  const inputBoundaryCases = [];
  for (const [file] of ordered) {
    const original = sources.get(file);
    const cases = (original.symbols ?? []).filter(({ item }) => item.kind === 'test' && INPUT_BOUNDARY_NAME.test(item.symbol.toLowerCase()));
    for (const { item, endLine } of cases.slice(0, 2)) {
      if (inputBoundaryCases.length >= MAX_INPUT_CASES) break;
      inputBoundaryCases.push({ path: file, title: item.symbol.slice(0, 180), start: item.line, end: endLine, sha256: original.hash });
    }
  }
  const context = { version: ORIGINAL_CONTEXT_VERSION, source: 'TASK_START',
    notice: 'Program-prepared original source, not new requirements or current verification. Keep the original entry, setup and dependency outcomes while judging which observations the user changes. Read further original source when these bounded excerpts are insufficient; do not replace a successful substitute with a failing one.',
    excerpts: [], omitted, ...(inputBoundaryCases.length ? { inputBoundaryCases } : {}),
    ...(dependencySetupCases.size ? { dependencySetupCases: [...dependencySetupCases.values()] } : {}),
    ...(mentionedEntries.length ? { mentionedEntries } : {}),
    sources: [...sources].filter(([, original]) => !original.unavailable)
      .map(([file, original]) => ({ path: file, sha256: original.hash })) };
  const excerptBudget = Math.max(0, maxBytes - Math.min(4096, Math.floor(maxBytes / 4)));
  function appendExcerpt(file, range, original) {
    if (context.excerpts.some(excerpt => excerpt.path === file && excerpt.start <= range.start && excerpt.end >= range.end)) return;
    context.excerpts.push({ path: file, sha256: original.hash, ...range,
      text: numbered(original.text.split(/\r?\n/u), range.start, range.end) });
    if (Buffer.byteLength(JSON.stringify(context)) <= excerptBudget) return;
    context.excerpts.pop();
    omitted.push({ path: file, ...range, reason: 'Context size limit; original source remains available.' });
  }
  // Keep late input-boundary cases visible even when setup and earlier positive examples are large.
  for (const { path: file, start, end } of inputBoundaryCases) appendExcerpt(file, { start, end }, sources.get(file));
  for (const { path: file, start, end, setupRange } of dependencySetupCases.values()) {
    const original = sources.get(file);
    if (setupRange) appendExcerpt(file, setupRange, original);
    appendExcerpt(file, { start, end }, original);
  }
  for (const { originalTest } of mentionedEntries) if (originalTest) {
    const { path: file, start, end } = originalTest;
    appendExcerpt(file, { start, end }, sources.get(file));
  }
  // Original substitutes must not lose their place to the much larger advice
  // evidence. Entire ranges are carried or explicitly left for source_read.
  for (const [file, ranges] of ordered) {
    signal?.throwIfAborted();
    const original = await source(file);
    if (original.unavailable) continue;
    const lines = original.text.split(/\r?\n/u);
    for (const range of mergeRanges(ranges, lines.length)) appendExcerpt(file, range, original);
  }
  return context;
}
