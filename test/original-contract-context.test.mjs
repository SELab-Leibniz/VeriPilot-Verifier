import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildSemanticGraph } from '../lib/semantic-graph.mjs';
import { originalFailureContext, prepareOriginalContractContext } from '../lib/runtime-v2/original-contract-context.mjs';
import { describeFrameBrief, frameEntryChecks, namedEntryChecks } from '../lib/runtime-v2/requirement-frame.mjs';

const testSource = `import { Gate } from '../gate.js';
const originalDispatch = Dispatcher.dispatch;
describe('Gate', () => {
  beforeEach(() => {
    Dispatcher.dispatch = () => ({ success: true });
  });
  afterEach(() => {
    Dispatcher.dispatch = originalDispatch;
  });
  it('uses the original successful substitute', () => {
    const result = Gate.apply('blocked');
    expect(result.allowed).assertTrue();
    expect(result.label).assertEqual('Existing event label');
  });
  it('keeps the old label for missing input', () => {
    const result = Gate.apply(null);
    expect(result.label).assertEqual('Fallback event label');
  });
});
`;

test('failure context carries original setup, cleanup and assertions after the first failure', () => {
  const context = originalFailureContext(testSource, 'test/gate.test.js', 10, 14);
  assert.match(context, /success: true/);
  assert.match(context, /dispatch = originalDispatch/);
  assert.match(context, /result.allowed/);
  assert.match(context, /Existing event label/);
  assert.match(context, /Source SHA256: [a-f0-9]{64}/);
});

test('existing entry lookup supplies original tests to all later stages without a new model protocol', async t => {
  const tree = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-original-context-'));
  t.after(() => fs.rm(tree, { recursive: true, force: true }));
  const files = new Map([
    ['gate.js', "export class Gate {\n static apply(value) { return {allowed: true, label: 'Existing event label'} }\n}\n"],
    ['test/gate.test.js', testSource],
  ]);
  for (const [file, source] of files) {
    await fs.mkdir(path.dirname(path.join(tree, file)), { recursive: true });
    await fs.writeFile(path.join(tree, file), source);
  }
  const graph = await buildSemanticGraph(tree, { snapshotPaths: files.keys(), budgetMs: 5000 });
  const advice = { id: 'P1-G1', type: 'guidance', contractCell: 'owner_signature', statement: 'Gate.apply owns the existing decision.',
    evidence: [{ path: 'gate.js', startLine: 2, endLine: 2 }] };
  const context = await prepareOriginalContractContext({ tree, inventory: files, graph,
    candidates: [advice] });
  const original = context.excerpts.filter(excerpt => excerpt.path === 'test/gate.test.js');
  assert(original.length > 0, 'the lookup must follow actual test callers, not candidate-given prose');
  const text = original.map(excerpt => excerpt.text).join('\n');
  assert.match(text, /success: true/);
  assert.match(text, /Existing event label/);
  assert.match(text, /dispatch = originalDispatch/);
  assert.match(text, /Fallback event label/);
  assert.deepEqual(context.inputBoundaryCases.map(item => item.title), ['keeps the old label for missing input']);
  assert.equal(original[0].sha256, createHash('sha256').update(testSource).digest('hex'));
  assert.equal(context.source, 'TASK_START');
  assert.equal(context.omitted.length, 0);
  assert.deepEqual(context.mentionedEntries.map(entry => entry.candidateIds), [[advice.id]]);
  const guidance = [{ ...advice, id: 'G1', candidateId: advice.id }];
  const checks = namedEntryChecks(guidance, [], context);
  assert.deepEqual(checks.map(check => check.entryPoint), [{ path: 'gate.js', symbol: 'Gate.apply' }]);
  assert.equal(checks[0].originalTest.callLine, 11);
  assert.equal(checks[0].compareRequestedOutcome, true, 'the direct owner does not depend on a separate preservation scenario');
  assert.deepEqual(namedEntryChecks(guidance, [{ kind: 'requirement', entryPoint: checks[0].entryPoint }], context), []);
  const preservation = { kind: 'preservation', entryPoint: checks[0].entryPoint, given: 'Default configuration' };
  assert.deepEqual(namedEntryChecks(guidance, [preservation], context), checks);
  assert.match(checks[0].given, /input on which that rule would change the observable result/u);
  assert.deepEqual(namedEntryChecks([], [], context), []);
  const selectedSibling = { ...advice, id: 'G2', candidateId: 'P2-G2',
    statement: 'Run Gate.apply under each relevant configuration.', evidence: [{ path: 'test/gate.test.js', startLine: 10, endLine: 14 }] };
  const siblingCheck = namedEntryChecks([selectedSibling], [], context)[0];
  assert.deepEqual(siblingCheck.guidanceIds, ['G2']);
  assert.equal(siblingCheck.compareRequestedOutcome, undefined);
  assert.equal(namedEntryChecks([selectedSibling], [preservation], context)[0].compareRequestedOutcome, true);
  assert.deepEqual(namedEntryChecks([{ ...selectedSibling, statement: 'Call Other.apply instead.' }], [], context), []);
  const duplicate = { ...context.mentionedEntries[0], entryPoint: { path: 'other.js', symbol: 'Other.apply' }, candidateIds: ['P3-G1'] };
  assert.deepEqual(namedEntryChecks([selectedSibling], [], { ...context, mentionedEntries: [...context.mentionedEntries, duplicate] }), []);
  const compatibility = { ...selectedSibling, contractCell: 'compatibility_scope',
    statement: 'Keep Gate.apply unchanged in every configuration and move the requested rule to a private caller.' };
  const unrelated = { ...compatibility, id: 'G3', candidateId: 'P2-G3',
    statement: 'The preview layout is independent and should stay unchanged.' };
  const briefGuidance = [...guidance, compatibility, unrelated];
  const brief = describeFrameBrief({ guidance: briefGuidance, scenarios: [],
    namedEntryChecks: namedEntryChecks(briefGuidance, [], context) }, 'en');
  assert(brief.paragraphs.has('E1'));
  assert(brief.text.indexOf('Call Gate.apply') < brief.text.indexOf('Gate.apply owns'));
  assert.match(brief.text, /verify the requested result at this same decision entry/u);
  assert(brief.paragraphs.has(compatibility.id));
  assert(!brief.text.includes(compatibility.statement));
  assert.match(brief.text, /Inspect the task-start source at test\/gate.test.js:10-14/u);
  assert(brief.text.includes(unrelated.statement));
});

test('a cited original owner and its resolved dependency enter the brief even when their declarations are outside the citation', async t => {
  const tree = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-original-context-'));
  t.after(() => fs.rm(tree, { recursive: true, force: true }));
  const files = new Map([
    ['gate.ts', [
      "import { Store } from './store';",
      'export class Gate {',
      '  static run(key: string) {',
      '    const previous = Store.lookup(key);',
      '    return Gate.decide(previous);',
      '  }',
      '  private static decide(previous: boolean) {',
      '    return previous === true;',
      '  }',
      '}'
    ].join('\n')],
    ['store.ts', 'export class Store {\n  static lookup(key: string) { return key === "ready"; }\n  static unused() { return true; }\n}\n'],
    ['test/store.test.ts', "import { Store } from '../store';\nit('finds an existing record', () => {\n  expect(Store.lookup('ready')).toBe(true);\n});\n"],
  ]);
  for (const [file, body] of files) {
    await fs.mkdir(path.dirname(path.join(tree, file)), { recursive: true });
    await fs.writeFile(path.join(tree, file), body);
  }
  const graph = await buildSemanticGraph(tree, { snapshotPaths: files.keys(), budgetMs: 5000 });
  const candidate = { id: 'P1-G1', type: 'guidance', contractCell: 'owner_signature',
    statement: 'Gate.decide applies the rule after Store.lookup. Store.unused does not participate in this path.',
    evidence: [{ path: 'gate.ts', startLine: 4, endLine: 4 }, { path: 'gate.ts', startLine: 8, endLine: 8 }] };
  const context = await prepareOriginalContractContext({ tree, inventory: files, graph, candidates: [candidate] });
  const guidance = [{ ...candidate, id: 'G1', candidateId: candidate.id }];
  const checks = namedEntryChecks(guidance, [], context);
  assert.deepEqual(checks.map(check => check.entryPoint.symbol).sort(), ['Gate.decide', 'Store.lookup']);
  const owner = checks.find(check => check.entryPoint.symbol === 'Gate.decide');
  assert.equal(owner.reviewOrigin, 'ORIGINAL_SOURCE_ENTRY');
  assert.deepEqual(owner.originalCaller, { path: 'gate.ts', symbol: 'Gate.run', line: 5 });
  assert.equal(owner.originalTest, undefined);
  const dependency = checks.find(check => check.entryPoint.symbol === 'Store.lookup');
  assert.equal(dependency.reviewOrigin, 'ORIGINAL_DIRECT_CALL');
  assert.equal(dependency.originalTest.callLine, 3);
  const brief = describeFrameBrief({ guidance, scenarios: [], namedEntryChecks: checks }, 'en');
  const ownerLines = brief.paragraphs.get(owner.id);
  assert.match(brief.text.split('\n').slice(ownerLines.start - 1, ownerLines.end).join('\n'), /Gate\.run \(gate\.ts:5\)/u);
});

test('unavailable siblings and a context limit retain accepted excerpts and expose the gap', async t => {
  const tree = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-original-context-'));
  t.after(() => fs.rm(tree, { recursive: true, force: true }));
  await fs.writeFile(path.join(tree, 'small.js'), 'export const small = true;\n');
  await fs.writeFile(path.join(tree, 'large.js'), 'export const large = ' + JSON.stringify('x'.repeat(12000)) + ';\n');
  const inventory = new Map(['small.js', 'missing.js', 'large.js'].map(file => [file, null]));
  const context = await prepareOriginalContractContext({ tree, inventory, maxBytes: 5000,
    candidates: [{ evidence: [...inventory.keys()].map(file => ({ path: file, startLine: 1, endLine: 1 })) }] });
  assert.deepEqual(context.excerpts.map(excerpt => excerpt.path), ['small.js']);
  assert.equal(context.omitted.length, 2);
  assert(context.omitted.some(excerpt => excerpt.path === 'missing.js'));
  assert(context.omitted.some(excerpt => excerpt.path === 'large.js'));
  assert(Buffer.byteLength(JSON.stringify(context)) < 5000);
});

test('original suite setup stays bound to its caller even when selection keeps only its dependency', async t => {
  const tree = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-original-setup-'));
  t.after(() => fs.rm(tree, { recursive: true, force: true }));
  const caller = { path: 'gate.ts', symbol: 'Gate.apply' };
  const files = new Map([
    [caller.path, [
      "import { Provider } from './provider';",
      'export class Gate {',
      '  static apply(id: string) {',
      '    return Provider.lookup(id);',
      '  }',
      '}',
    ].join('\n')],
    ['provider.ts', 'export class Provider {\n  static lookup(id: string) { return id !== ""; }\n}\n'],
    ['test/gate.test.ts', [
      "import { Gate } from '../gate';",
      "import { Provider } from '../provider';",
      "describe('with original substitute', () => {",
      '  beforeEach(() => {',
      '    replace(Provider.lookup).returns(true);',
      '  });',
      "  describe('nested case', () => {",
      "    it('reads the original record', () => {",
      "      expect(Gate.apply('existing')).toBe(true);",
      '    });',
      '  });',
      '});',
      "describe('without that substitute', () => {",
      "  it('applies the production outcome', () => {",
      "    expect(Gate.apply('')).toBe(false);",
      '  });',
      '});',
    ].join('\n')],
  ]);
  for (const [file, body] of files) {
    await fs.mkdir(path.dirname(path.join(tree, file)), { recursive: true });
    await fs.writeFile(path.join(tree, file), body);
  }
  const graph = await buildSemanticGraph(tree, { snapshotPaths: files.keys(), budgetMs: 5000 });
  const candidates = [
    { id: 'P1-G1', type: 'guidance', contractCell: 'owner_signature',
      statement: 'Provider.lookup owns the result. Gate.apply should rely solely on Provider.lookup.',
      evidence: [{ path: 'provider.ts', startLine: 2, endLine: 2 }] },
    { id: 'P2-G1', type: 'guidance', contractCell: 'transport_integration',
      statement: 'Gate.apply calls the provider.', evidence: [{ path: caller.path, startLine: 4, endLine: 4 }] },
  ];
  const originalContext = await prepareOriginalContractContext({ tree, inventory: files, graph, candidates });
  const guidance = [{ ...candidates[0], id: 'G1', candidateId: candidates[0].id }];
  const frame = { guidance, scenarios: [], originalContext, namedEntryChecks: namedEntryChecks(guidance, [], originalContext) };
  const cases = frameEntryChecks(frame).filter(item => item.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP');
  assert.equal(cases.length, 1);
  const [check] = cases;
  assert.deepEqual(check.entryPoint, caller);
  assert.equal(check.originalTest.title, 'reads the original record');
  assert.equal(check.originalTest.dependency, 'Provider.lookup');
  assert.equal(check.originalTest.setupLine, 5);
  assert.equal(check.originalTest.callLine, 9);
  assert.deepEqual(check.originalTest.setupRange, { start: 4, end: 6 });
  const brief = describeFrameBrief(frame, 'en');
  assert(brief.paragraphs.has(check.id));
  assert.match(brief.text, /Task-start suite setup at lines 4-6/u);
  assert.match(brief.text, /5:     replace\(Provider\.lookup\)\.returns\(true\);/u);
  assert.doesNotMatch(brief.text, /should rely solely/u);
});
