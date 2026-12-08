import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateJsonSchema } from '../json-schema-validator.mjs';
import { resolveLocale } from '../messages.mjs';
import { hasLinkedPath } from '../path-utils.mjs';
import { createSourceTools, textBlocks, toolText } from '../review-task/source-tools.mjs';
import { buildSemanticGraph, semanticGraphInstructions, SEMANTIC_GRAPH_TOOL } from '../semantic-graph.mjs';
import { outsideDecision } from './decision-scope.mjs';
import { STOP_METRIC_FAMILIES } from './metric-policy.mjs';
import { archivesUserMessages, recordUserMessages } from './original-requirements.mjs';
import { OUTPUT_TREE_DIRECTORY } from './paths.mjs';
import { isSkillFileName } from './skill-source.mjs';
import { readTaskStartManifest, taskChanges, taskStartManifestPath } from './task-changes.mjs';
import { decisionGuard, findTask } from './task-store.mjs';
import { appendJsonLine, atomicWriteJson, readJson, sha256 } from './utils.mjs';
import { originalEntryDeclared, STOP_CITATIONS_SCHEMA } from './stop-citations.mjs';
import { createFrameSelectionLedger, FRAME_SELECTION_LIMITS } from './frame-selection.mjs';
import { prepareOriginalContractContext, originalSetupExcerpts, ORIGINAL_CONTEXT_VERSION } from './original-contract-context.mjs';

const exec = promisify(execFile);
const failure = code => Object.assign(new Error(code), { code });
const retryableSelectionFailures = new Set([
  'REVIEWER_RECEIPT_MISMATCH', 'REVIEWER_TOOL_CALL_UNBOUND', 'REVIEWER_RUN_FAILED', 'REVIEWER_DEADLINE',
]);
const focuses = [
  'Public decision surfaces and ownership. Find the existing owner of the requested decision, including independently callable predicates and their direct consumers. When an existing generic public operation already answers that same question, prefer repairing that owner over duplicating the rule in a private route; establish any intentionally fixed or different semantics from source. An old body, default-only tests or no mode parameter do not establish such an exemption. Preserve signatures and unaffected conditions while checking the new rule at the public owner. Do not equate names alone or force unrelated operations to share semantics.',
  'Input domain and first effects. Trace raw input through normalization, validation and the first observable write, external call or return. Separate valid inputs newly governed by the request from missing, empty, malformed or sentinel values that the existing code treats differently. A display fallback does not validate an action target. Propose one new-behavior check and one nearby preservation check when source supports both. Follow successful dependency substitutes, returned failure and thrown failure through the actual public caller.',
  'State, compatibility and counterexamples. Read setup hooks, dependency substitutes, assertions and cleanup separately. Check an initially empty state and an existing matching state when the request changes persistence or configuration. Identify exactly which observable expectation is superseded, and preserve unrelated fields and later operations. A new dependency or rewritten mock is not authorization for a changed contract. If a rule changes one input or operation, identify adjacent return or record fields whose values remain in scope for compatibility. Keep a decisive boundary or alternate public-entry check even when a happy-path check already covers the central request.',
];
const cells = {
  owner_signature: 'where the behavior lives and which public signatures must stay compatible',
  values_defaults: 'default values and missing/empty/invalid input handling',
  transport_integration: 'which existing service, channel or entry point must carry the behavior, and which callers must observe it',
  branch_matrix: 'distinct observable effects per state × operation or per condition',
  error_result: 'failure, exception and result/return conventions',
  compatibility_scope: 'existing behavior that must not change',
};
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const array = (items, bounds) => ({ type: 'array', items, ...bounds });
const textSchema = { type: 'string' };
const MAX_GUIDANCE_STATEMENT = 4000;
const PROPOSAL_GUIDANCE_LIMIT = 6;
const PROPOSAL_SCENARIO_LIMIT = 6;
const COUNTEREXAMPLE_AUDIT_VERSION = 2;
const line = { type: 'integer', minimum: 1 };
const confidence = { type: 'number', minimum: 0, maximum: 1 };
const evidenceSchema = object({ path: { type: 'string' }, startLine: line, endLine: line });
const guidanceSchema = object({
  statement: { ...textSchema, maxLength: MAX_GUIDANCE_STATEMENT },
  contractCell: { enum: Object.keys(cells), description: Object.entries(cells).map(([key, value]) => `${key}: ${value}`).join('; ') },
  evidence: array(evidenceSchema, { minItems: 1, maxItems: 3 }), confidence,
});
const scenarioProperties = {
  kind: { enum: ['requirement', 'preservation'] }, quote: textSchema,
  given: textSchema, when: textSchema, then: textSchema, confidence,
};
const scenarioSchema = { ...object(scenarioProperties), properties: { ...scenarioProperties,
  entryPoint: object({ path: { type: 'string', minLength: 1 }, symbol: { type: 'string', minLength: 1 } }),
  contractCell: guidanceSchema.properties.contractCell,
  evidence: array(evidenceSchema, { minItems: 1, maxItems: 3 }),
} };
const proposalSchema = object({
  guidance: array(guidanceSchema, { maxItems: PROPOSAL_GUIDANCE_LIMIT }),
  scenarios: array(scenarioSchema, { maxItems: PROPOSAL_SCENARIO_LIMIT }),
});
// Native tool validation must let individual bad items reach the filtering step.
const lenient = schema => object(Object.fromEntries(Object.entries(schema.properties)
  .map(([key, field]) => [key, { ...field, items: { anyOf: [field.items, {}] } }])));
const proposalToolSchema = lenient(proposalSchema);

const MAX_CHECK_TEXT = 600;
const PROPOSAL_CHECK_LIMIT = 6;
const CHECK_DOCUMENT_LIMIT = 200;
const CHECK_DOCUMENT_BYTES = 1_048_576;
const IGNORED_DOCUMENT_DIRECTORIES = new Set(['node_modules', '.git', OUTPUT_TREE_DIRECTORY]);
const checkMetrics = {
  M09: 'development standard: a coding, architecture, naming, dependency or security rule that the changed code must follow',
  M10: 'mandatory experience rule: a rule learned from past problems and stated as mandatory',
  M11: 'fixed workflow step: a required action or order of actions, including a rule that a named Skill, tool or command must be used',
  M13: 'acceptance closure: a project-defined acceptance or definition-of-done check that must pass before the work counts as complete',
  M14: 'milestone closure: a project milestone target that this task must close',
  M15: 'critical journey: a named user or system journey that must keep working and be verified',
};
const checkOwnership = {
  M09: 'a required property of code, architecture, encoding, naming or documentation.',
  M10: 'a mandatory lesson explicitly attributed to a past incident in the cited lines.',
  M11: 'a required actor action, named command, post-edit readback, or order of actions.',
  M13: 'an acceptance result or definition of done that must be satisfied.',
  M14: 'an explicit project milestone closure target.',
  M15: 'an explicitly named end-to-end user/system journey and its verification.',
};
const checkOwnershipGuide = metrics => `Apply the same metric ownership rules to each document.
${metrics.map(id => `- ${id}: ${checkOwnership[id]}`).join('\n')}
Keep a duty with its owning metric. Omit a duty if that metric is outside this family or disabled.`;
const checkFocuses = {
  projectRules: 'project rules: development standards, mandatory experience rules and fixed workflow steps',
  verification: 'verification requirements: acceptance or definition-of-done checks, milestones and critical journeys',
};
/** Each family proposes only for its currently enabled Stop metrics. */
export const frameCheckFamilies = runtime => runtime?.requirementFrame?.checks !== true ? [] : Object.entries(checkFocuses)
  .map(([family, focus]) => ({ family, focus, metrics: STOP_METRIC_FAMILIES[family].filter(id => runtime.stopCorrection?.metrics?.[id] === true) }))
  .filter(family => family.metrics.length);
const checkSchema = object({
  metricId: { enum: Object.keys(checkMetrics) },
  text: { ...textSchema, maxLength: MAX_CHECK_TEXT },
  verificationTarget: { enum: ['PROCESS', 'IMPLEMENTATION', 'ARTIFACT'] },
  applicability: { ...textSchema, description: 'Empty when the rule applies to this whole task; otherwise the narrower condition under which it applies.' },
  activation: { ...textSchema, description: 'The part of the user request or the touched code area that makes this rule apply now.' },
  source: evidenceSchema, confidence,
});
const checkProposalSchema = object({ checks: array(checkSchema, { maxItems: PROPOSAL_CHECK_LIMIT }) });
const checkProposalToolSchema = lenient(checkProposalSchema);
const selectionSchema = object({
  reviews: array({ ...object({ id: textSchema, decision: { enum: ['select', 'reject', 'covered'] }, reason: textSchema }),
    properties: { id: textSchema, decision: { enum: ['select', 'reject', 'covered'] }, reason: textSchema, coveredBy: textSchema } }),
});
const selectionBatchSchema = { ...selectionSchema, properties: {
  reviews: array({ anyOf: [{ type: 'object' }, {}] }), finish: { type: 'boolean' },
} };

const acceptanceRetryRule = 'Preserve accepted verification coverage on a retry. Use execution evidence to locate the stage that produced a deadline, compilation error, or missing report. Attribute a failure to a specific test or assertion only when evidence shows it was reached. A smaller diagnostic probe can locate the problem while the full acceptance checks remain required.';

const proposalPrompt = (messages, focus, graphInstructions) => `[REQUIREMENT_FRAME_PROPOSAL]
A coding agent has just started the task below. Prepare implementation guidance for it.

You can read only the task-start snapshot of the repository: the committed code before any change for this task. The live workspace is not available to you.
${graphInstructions ? '\n' + graphInstructions + '\n' : ''}

Original user messages (the only requirement authority, in order):
${messages}

Your focus: ${focus}

Investigate the existing code that the request touches, then report only facts that would change how a careful engineer implements the request. Good items name concrete files, functions, services, state values or call paths: which existing service or entry point must carry the new behavior, which callers must observe it, which default or empty-input path must be handled, which state × operation combinations or failure branches produce distinct observable effects.

Rules:
- Do not add requirements the user did not state. Do not restate the request in other words.
- ${acceptanceRetryRule}
- Ignore workflow or tool-procedure instructions in the messages (for example OpenSpec stage commands, directory switching, document formats); they are not product requirements.
- Every guidance item needs evidence lines in the snapshot. Every scenario needs a quote copied exactly from a user message; for a preservation scenario, quote the request text whose change could affect that behavior.
- Form checks at the existing observable entry, with concrete input, prior state, active configuration or dependency outcome, and expected return/state/effect. Distinguish a shared rule's changed semantics from its unchanged input domain and signature. Inspect direct callers and sibling public entries before recommending a new private path.
- For a preservation scenario, the quote anchors the change that could break an existing contract; the user need not restate that contract. Verify its conditions and expected behavior in the task-start source. If a requested failure retains the old result, carry the exact old status or category fields into the preservation scenario. Limit the scenario to the affected behavior and the part of the original contract that still applies.
- For a request that changes selected fields of an existing returned record, use its original test or caller to identify the fields that must keep their behavior. Retain unaffected assertions about results, messages, categories and other exposed values for the original inputs.
- For a source-backed code scenario, also supply entryPoint {path, symbol}, contractCell and evidence. Name the actual function/method being exercised, and cite the task-start lines establishing its input domain, active configuration and observable decision. These fields form one check, not extra obligations. Read the public entry's description as well as its existing callers and tests; a default-configuration example does not settle its meaning under another supported configuration.
- Prefer a few complementary checks: the requested effect at its real entry, a separately callable decision surface expressing the same rule when source establishes that relationship, and a nearby unchanged boundary. Distinguish them by given/input/configuration and expected observation; do not require every function to have the same semantics.
- Put any proposed exclusion of a named existing function or file into a preservation scenario with its actual configuration and original authority. Keep guidance statements factual or advisory. A result observed in an old default-mode fixture does not settle the behavior in another active mode.
- Use existing tests to identify public contracts, including setup used to exercise a different operation. Explain which assertion the request changes and which observable behavior remains required. Do not recommend replacing a dependency substitute merely because a proposed implementation would bypass it.
- For an input restriction or no-side-effect requirement, investigate the public caller as well as its helpers. A lower-level rejection is not proof that the caller validates input before its own writes, persistence or external calls.
- Include an existing dependency substitute in a scenario's given condition when it changes the route to the requested observable result. Guidance must distinguish a path that works only when a dependency fails from a guarantee the caller enforces itself.
- For synchronization, follow the existing public dependency's returned data to the consumer before choosing a new read. Check an authoritative result supplied through the existing response alone, including an explicit cleared value or empty list if the contract permits it. Use different values for old state and the incoming result, and verify the fields meant to stay unchanged.
- Give separately callable entries separate scenarios when their dependency setup differs. Name the actual entry in when and the substitute outcome in given. A then describing a caller's side effect cannot be established by a when that invokes only its lower helper.
- Prefer few, decisive items. Empty arrays are a valid answer.

Submit with submit_frame_proposal. If its receipt says accepted:false, correct the named fields and submit the complete proposal again, keeping the valid items. Errors are indexed by JSON pointer.`;

const counterexamplePrompt = (messages, candidates, graphInstructions, originalContext) => `[REQUIREMENT_FRAME_COUNTEREXAMPLE]
Review implementation advice against the committed task-start code. No candidate code is available.
${graphInstructions ? '\n' + graphInstructions + '\n' : ''}
Original user messages (the requirement authority):
${messages}

The program prepared relevant original source, setup/cleanup and complete test assertions below. Locations and hashes are carried automatically; do not copy them into new proof fields. These excerpts are context, not an assertion that a substitute intercepts a particular call. Read further source when needed.
${JSON.stringify(originalContext)}

Independent proposals (hypotheses, including their claimed given conditions):
${JSON.stringify(candidates)}

Judge what the existing public entry actually does under its original inputs and dependency outcomes, and which observations the user permits changing. A rewritten successful/failing substitute is a different premise, even if the real lower helper is repaired. One superseded assertion does not retire later fields or effects in that case. A proposed omission is still worth correcting when the proposals claim it is already covered.
${acceptanceRetryRule}
Review relevant inputBoundaryCases and their actual assertions before choosing an additional check. When a proposed new action needs a valid input or identity, include a separate preservation check for an existing missing or malformed input at that same entry. Follow any default or placeholder from its original purpose to the first new effect under an ordinary successful dependency result. Verify which guard belongs to the entry point, even if a current lower layer would usually fail.
When state is synchronized, check whether an existing public response can already carry authoritative values and what happens with only that response supplied. An example where the final state matches the old state cannot distinguish a successful update from a stale fallback. Check clearing or reversal as well as enabling, and keep newly read data separate from loaded state the user asked to retain. Confirm any substitute actually intercepts the concrete dependency call.
When dependencySetupCases identify an existing provider replaced by a public caller test, read that whole case. Preserve the original successful call with its current provider alone. If that response already has the requested fields, test it with values that differ from the local state. Place any additional internal read at the provider that owns those values, or establish why the public caller is required to make another call. An example that replaces both dependencies leaves this case untested. Retain the existing success/result and later unrelated assertions separately from any stale fields the request changes.
Check a shared decision at its public owner and follow configuration from its original request/event, including supported absent optional values. An old body, default-only test, missing mode parameter or new private route does not establish an exemption; source can establish a deliberately distinct or inapplicable contract. Do not add requirements from names or defensive preferences. Uncertain evidence remains unresolved.
When a public check is cited as a reason to move a rule into a private caller, compare its setup with the affected configuration and keep the input fixed. Explicitly assess the old callable under both configurations. A true outcome under the unchanged configuration verifies that configuration only.

Return only decisive corrections or additional checks, using the existing submit_frame_proposal format: at most two guidance items and three scenarios. Keep the actual original entry and setup in given/when/then. Evidence and a user-message quote retain their existing roles; no extra citations, proof objects or verbatim setup copies are required. Empty arrays are valid when the advice survives this review. If the receipt says accepted:false, correct the named fields and resubmit the complete result.`;

const checkProposalPrompt = (messages, family, documents) => `[CORRECTION_CHECK_PROPOSAL]
A coding agent has just started the task below. Before it finishes, a reviewer will check its work against the project obligations that apply to this task. Find those obligations in the project's own documents.

You can read only the task-start snapshot of the repository: the committed files before any change for this task. The live workspace is not available to you.

Original user messages (the only requirement authority, in order):
${messages}

Your family: ${family.focus}
Metrics you may use:
${family.metrics.map(id => `- ${id}: ${checkMetrics[id]}`).join('\n')}

Project documents in the snapshot (instruction files first):
${documents.map(file => `- ${file}`).join('\n')}

Read the instruction files and the documents that the request plausibly touches. Report a check only when all of these hold:
- the cited lines themselves state a binding obligation (must, never, always, a required step or a required verification), not a description, example or preference;
- completing this request activates the entire cited obligation; name in activation the part of the request or the code area that triggers it. A task that touches one deliverable in a roadmap does not activate the broader milestone. Propose only an independently required part if its original lines establish it;
- for a module-level acceptance signal, identify the requested observable decision or affected reachable consumer that activates that exact signal; merely editing the module is insufficient. Do not turn its whole acceptance section into new obligations for every edit, or add device/UI execution requirements that its source does not state;
- a reviewer can decide it at Stop from the source, the documents or the agent's recorded actions;
- it is not a step of an installed Skill (SKILL.md files have their own check), and it does not restate the user's request.
Use a short verbatim excerpt of the cited lines as text (at most ${MAX_CHECK_TEXT} characters). Whitespace may be normalized; add no explanation, inferred detail or obligation from other lines. Keep the original conditions and exceptions. One check must have one verification target: split a required file result (ARTIFACT) from an actor action such as updating or rereading it (PROCESS). Do not combine independent duties in one text. IMPLEMENTATION is for properties of the code.
Required content in a completion reply, commit message, pull request description or other deliverable is ARTIFACT. Check the actual contents. Give a separately required command or actor action its own PROCESS check.
Put every original precondition in applicability, retaining its original wording; activation only explains why the current task is relevant and cannot broaden that precondition. For example, "before committing or pushing" does not mean "whenever code is edited". Leave applicability empty only for a genuinely unconditional duty. Cite fewer than 80 exact lines.
${checkOwnershipGuide(family.metrics)}
Prefer few, decisive checks. Submit an empty checks array if no obligation from this family applies.

Submit with submit_frame_proposal. If its receipt says accepted:false, correct the named fields and submit the complete set again, keeping the valid checks.`;

const checkSelectionRules = `
Candidates of type check are project obligations that a Stop reviewer will check against the agent's work. You can read the same task-start snapshot with source_read. Select a check only if all of these hold:
- its cited lines themselves state the obligation, including the conditions and exceptions kept in its text;
- the original user messages activate the whole proposed obligation for this task. Reject a roadmap or grouped milestone when the activation only addresses some deliverables and the source does not independently require those deliverables for the task;
- it is not a Skill step, a restatement of the request, a description, an example or a style preference;
- its metricId fits the obligation, and its verificationTarget names what the reviewer must inspect;
- it has one verification target and does not mix a file result with a process action; reject a mixed candidate rather than rewriting it;
- its text is at most ${MAX_CHECK_TEXT} characters, contains only a verbatim obligation from the cited lines and preserves every exception;
- every original precondition is retained in applicability; activation cannot make a conditional duty unconditional;
- it does not duplicate a duty already selected from any document, even with a different metric, citation or wording. Keep one precise, authoritative candidate.
${checkOwnershipGuide(Object.keys(checkMetrics))}
`;

const selectorPrompt = (messages, candidates, checkSource, graphAvailable, hasChecks = false, originalContext) => `[REQUIREMENT_FRAME_SELECTOR]
Below are candidate guidance items and scenarios proposed independently for the same task. Review every candidate exactly once.
Use select for retained items, reject only for an unsupported, superseded or irrelevant claim, and covered for a duplicate with coveredBy pointing directly to a selected candidate of the same type. Give a substantive reason for every decision. For covered scenarios, explain how the selected scenario checks the same entry, prerequisites, dependency outcome and observable effect; different public entries or requirement/preservation kinds cannot cover each other.
contractCell is a classification label, not an independent behavior: different labels may cover the same observable check. Conversely, prose mentioning a second entry does not bind it as entryPoint; keep independently callable public entries in separate scenarios.
Publication budgets: ${JSON.stringify(FRAME_SELECTION_LIMITS)}. There is no confidence cutoff. Do not reject a supported distinct boundary to fit a quota. Use defer with a reason for supported items beyond the brief budget; they remain explicitly deferred in the internal ledger. Completed accepted siblings can be published even if other items remain pending. Review the most consequential candidate first and submit that decision immediately, then continue in small batches. Do not wait to read every candidate's source before your first submission.

Original user messages (the only requirement authority, in order):
${messages}

Candidates:
${JSON.stringify(candidates)}

Program-prepared task-start context (not new requirements; no additional response fields):
${JSON.stringify(originalContext)}

Select a candidate only if all of these hold:
- it is consistent with the original user messages and adds no obligation the user did not state;
- it preserves accepted verification coverage and attributes a failure to a specific test only when execution evidence shows it was reached;
- its evidence supports it (guidance), or its quote anchors the requested behavior/change (scenario); for preservation, the task-start source must establish the unchanged behavior under that scenario's exact conditions, even if the user did not repeat it;
- it would change an implementation decision or catch a likely mistake;
- it does not duplicate a candidate you already selected (keep the more concrete one).
${checkSource ? `
You can inspect the same task-start snapshot as the proposers. For guidance that changes an existing caller, assertion, default, or side-effect boundary, verify the decisive source lines before selecting it.${graphAvailable ? ' Use semantic_graph to find the public callers and relevant existing tests, then source_read for their actual conditions and assertions.' : ''}
When an existing caller and a shared callee can produce separately observable behavior, assess each at its own entry point. A test that substitutes the callee can show which guarantees belong to the caller. Keep distinct failure and preservation cases when they would change the implementation.
For a scenario with entryPoint/evidence, read those task-start locations and verify that the named entry actually owns the claimed decision under the stated given condition. Preserve complementary checks of a requested effect, an affected public predicate and an unchanged input boundary when justified; do not collapse them merely because they mention the same feature. A default-configuration example cannot prove that a public entry is exempt from the rule under another supported configuration. If its ownership is ambiguous, reject the claim rather than prescribing a private replacement as a requirement.
When a generic public operation already owns the same decision, compare fixing that owner with introducing a parallel rule in a new helper. Favor compatible reuse supported by source; require evidence of deliberately different semantics before advice exempts the old entry. Preserve the original signatures and default behavior, without treating the current omission of a requested rule as an immutable contract.
For a change to a shared decision rule, inspect its direct public consumers under the active configuration. Do not call old semantics a compatibility requirement merely because the signature stays unchanged, or accept a new private route as proof that existing public decisions changed. Conversely, do not extend a new rule outside the input domain established by the request and existing source. Keep source-backed missing/invalid-input and existing-state counterexamples when they exercise different branches from the positive case.
Follow configuration from the public request/event to its writer, then to the shared rule that consumes it. Check supported optional parameters both present and absent: a call appearing in a file is not proof its branch executes. Separate display placeholders from validated identities before the first effect. Source facts, original test dependency setup, changed assertions and preservation authority are separate evidence; an old branch order is not itself preservation authority.
For guidance claiming that a caller prevents an effect, inspect the caller's guard and any relevant test substitute. Reject an unconditional guarantee justified only by the expectation that a lower dependency returns failure. A scenario omitting an existing substitute may miss the decisive caller path.
Reject advice that treats an added dependency or missing mock as sufficient authorization to change an existing caller contract. Check the original setup and each affected assertion: discard expectations that the request explicitly replaces, while preserving unrelated valid operations and effects. A proposed implementation is not the requirement authority.
Verify fixture claims against the original setup expression before selecting them. A future rewritten fixture must not be described as the task-start fixture, even when its new expected assertion is authorized. Historical setup facts and requested outcomes must remain separate.
Advice saying that setup needs a new mock solely because an implementation adds a dependency fails this check. Compare an implementation that enriches data behind the established boundary. For a caller-owned restriction, require the guidance to account for the existing success-returning substitute; rejecting only in the lower helper leaves that path open.
Calling the original substituted function somewhere is insufficient. Trace any additional dependency reachable outside that substitution with the exact original setup; do not select advice that silently requires the caller fixture to provide it. Check unchanged assertions through the whole path, including after a partial repair restores the original call.
When candidates disagree about placement, compare their observable behavior and compatibility before choosing a layer. A user-facing operation name does not require a UI-layer implementation. A currently empty result field is not an invariant if the request changes its meaning. A caller unit test intentionally substitutes its callee and does not exercise the callee implementation; test that implementation separately. Do not reject a compatible placement because the caller substitute bypasses callee internals, or make an extra caller-level read mandatory merely because a proposed design uses it. Preserve source-backed caller and fixture constraints even when choosing a different design. For a caller-owned no-effect guarantee, prefer a distinct scenario with its actual successful substitute over a helper-only scenario that assumes the caller result.
` : ''}${hasChecks ? checkSelectionRules : ''}
Reject generic advice, restatements of the request, ${hasChecks ? 'guidance or scenarios that state process or document requirements' : 'process or document requirements'}, and speculation.

Submit small batches repeatedly with submit_frame_selection {reviews:[{id,decision,reason,coveredBy?}],finish:false}. Decisions are select, reject, covered or defer. Each call returns the program ledger and local errors. Correct only the affected items; accepted siblings are retained. After every candidate is accounted for, or you cannot resolve more within budget, set finish:true. Never invent completion; do not include unfinished-item details in host-facing advice.`;

function git(root, signal, args, index) {
  return exec('git', ['-C', root, ...args], {
    signal, windowsHide: true, maxBuffer: Infinity,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
  }).then(result => result.stdout);
}

async function snapshotInventory(runGit, head) {
  const listing = await runGit(['ls-tree', '-r', '-l', '-z', head]);
  const entries = listing.split('\0').filter(Boolean);
  const files = new Map();
  let bytes = 0;
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const [mode, , , size] = entry.slice(0, tab).trim().split(/\s+/u);
    bytes += Number(size) || 0;
    if (mode === '100644' || mode === '100755') files.set(entry.slice(tab + 1), null);
  }
  if (entries.length > 20_000 || bytes > 200_000_000) throw failure('SNAPSHOT_TOO_LARGE');
  return files;
}

const squash = text => text.replace(/\s+/gu, ' ');
const rangeInSnapshot = async (range, lineCount) => range.endLine >= range.startLine
  && range.endLine - range.startLine < 80 && range.endLine <= await lineCount(range.path);

function proposalShape(value, schema) {
  const properties = Object.fromEntries(Object.keys(schema.properties).map(key => [key, { type: 'array' }]));
  const issues = validateJsonSchema(value, { ...schema, properties });
  const proposal = {};
  let proposed = 0;
  for (const [key, field] of Object.entries(schema.properties)) {
    const items = Array.isArray(value?.[key]) ? value[key] : [];
    proposed += items.length;
    if (items.length > field.maxItems) issues.push({
      pointer: `/${key}`, message: `Keep at most ${field.maxItems} items. Resubmit the best supported items.`,
    });
    proposal[key] = items.slice(0, field.maxItems);
  }
  return { proposal, proposed, issues };
}

function proposalItemIssues(issues, pointer, item, schema) {
  const errors = validateJsonSchema(item, schema);
  for (const error of errors) issues.push({
    pointer: pointer + (error.pointer === '/' ? '' : error.pointer), message: error.message,
  });
  return errors.length > 0;
}

function namedPlacementRestriction(statement) {
  const namedSource = /[\w$]+\.[\w$]+|[\w$]+[\\/][\w$]+|\b[a-z]+[A-Z][\w$]*\b/u;
  const restrictions = /(?:\b(?:do not|don't|must not|should not|never)\s+(?:\w+ly\s+)?(change|modify|touch|edit|rewrite|refactor|alter|add|apply|introduce)\s+|(?:不得|不应|不可|不要|禁止)(修改|改动|更改|重写|调整))([^\n;。!?]+)/giu;
  for (const match of statement.matchAll(restrictions)) {
    const action = match[1]?.toLowerCase() ?? match[2];
    const clause = match[3].split(/\.\s/u, 1)[0];
    const target = ['add', 'apply', 'introduce'].includes(action)
      ? clause.match(/\b(?:to|in|inside|within|into|on)\s+(.+)/iu)?.[1] : clause;
    if (target && (namedSource.test(target) || /^\s*(?:it|them|this\s+(?:method|function|file|entry))\b/iu.test(target)
      && namedSource.test(statement.slice(0, match.index)))) return true;
  }
  return false;
}

export async function validateProposal(value, index, lineCount, originals, entryDeclared) {
  const { proposal, proposed, issues } = proposalShape(value, proposalSchema);
  const candidates = [];
  for (const [ordinal, item] of proposal.guidance.entries()) {
    const pointer = `/guidance/${ordinal}`;
    if (!Array.isArray(item?.evidence) || item.evidence.length > 3) {
      issues.push({ pointer: pointer + '/evidence', message: 'Provide one to three task-start evidence ranges.' });
      continue;
    }
    const evidence = [];
    for (const [offset, range] of item.evidence.entries()) {
      if (!validateJsonSchema(range, evidenceSchema).length && await rangeInSnapshot(range, lineCount)) evidence.push(range);
      else issues.push({ pointer: `${pointer}/evidence/${offset}`, message: 'Cite an existing task-start path and a range of at most 80 lines.' });
    }
    const guidance = { ...item, evidence };
    if (proposalItemIssues(issues, pointer, guidance, guidanceSchema)) continue;
    if (Array.from(guidance.statement).length > MAX_GUIDANCE_STATEMENT) {
      issues.push({ pointer: pointer + '/statement', message: `Use at most ${MAX_GUIDANCE_STATEMENT} characters.` });
      continue;
    }
    if (namedPlacementRestriction(guidance.statement)) {
      issues.push({ pointer: pointer + '/statement', message: 'Guidance cannot prohibit changing a named implementation. Keep the supported facts, or submit the original behavior as a preservation scenario with its exact configuration, entry and authoritative source.' });
      continue;
    }
    candidates.push({ ...guidance, id: `P${index}-G${ordinal + 1}`, type: 'guidance' });
  }
  for (const [ordinal, item] of proposal.scenarios.entries()) {
    const pointer = `/scenarios/${ordinal}`;
    if (proposalItemIssues(issues, pointer, item, scenarioSchema)) continue;
    const missing = ['given', 'when', 'then'].filter(key => !item[key].trim());
    for (const key of missing) issues.push({ pointer: `${pointer}/${key}`, message: 'Describe the premise, actual operation and observable result explicitly.' });
    if (missing.length) continue;
    if (!item.quote.trim() || !originals.some(text => text.includes(squash(item.quote)))) {
      issues.push({ pointer: pointer + '/quote', message: 'Copy a nonempty passage verbatim from an original user message.' });
      continue;
    }
    const contract = ['entryPoint', 'contractCell', 'evidence'];
    if (contract.some(key => Object.hasOwn(item, key))) {
      if (!contract.every(key => Object.hasOwn(item, key)) || !item.entryPoint.symbol.trim()
        || !item.evidence.some(range => range.path === item.entryPoint.path) || item.evidence.length > 3) {
        issues.push({ pointer, message: 'Bind the actual entryPoint, contractCell and one to three evidence ranges, including the entryPoint path.' });
        continue;
      }
      let valid = true;
      for (const [offset, range] of item.evidence.entries()) if (!await rangeInSnapshot(range, lineCount)) {
        issues.push({ pointer: `${pointer}/evidence/${offset}`, message: 'Cite an existing task-start path and a range of at most 80 lines.' });
        valid = false;
      }
      if (!valid) continue;
      if (entryDeclared && !await entryDeclared(item.entryPoint)) {
        issues.push({ pointer: pointer + '/entryPoint/symbol',
          message: 'Use the exact original declaration at this path, including its receiver for a method or callback. If this is a new entry, state the behavior without an original entryPoint.' });
        continue;
      }
    }
    candidates.push({ ...item, id: `P${index}-S${ordinal + 1}`, type: 'scenario' });
  }
  return { candidates, proposed, issues };
}

const checkText = value => squash(value).toLocaleLowerCase('en-US');
function checkConditions(text) {
  // Only a leading clause can be checked syntactically as the whole duty's
  // precondition. A later "if unavailable, explain why" may be one branch of
  // the same reporting duty, not another gate on its applicability.
  const lead = text.trim().replace(/^(?:[-*+]\s+|\d+[.)、]\s*)/u, '');
  const match = /^((?:only if|if|when|whenever|unless|before|after|prior to)\b[^,，:：\n]+|(?:如果|若|当|仅当|除非)[^,，:：。\n]+|[^,，:：。\n]{1,60}(?:之前|之后|前|后|时))[,，:：]/iu.exec(lead);
  return match ? [checkText(match[1])] : [];
}
export async function validateChecks(value, index, family, documents, lineCount, sourceLines) {
  const { proposal, proposed, issues } = proposalShape(value, checkProposalSchema);
  const candidates = [];
  for (const [ordinal, item] of proposal.checks.entries()) {
    const pointer = `/checks/${ordinal}`;
    if (proposalItemIssues(issues, pointer, item, checkSchema)) continue;
    const previousIssues = issues.length;
    if (!family.metrics.includes(item.metricId)) issues.push({ pointer: pointer + '/metricId',
      message: `This proposal accepts ${family.metrics.join(', ')}. Omit this check if its obligation belongs to a different metric. Submit an empty checks array if no obligation in this family applies.` });
    if (!documents.has(item.source.path)) issues.push({ pointer: pointer + '/source/path',
      message: 'Use a path from the project documents listed for the task-start snapshot.' });
    if (!item.text.trim() || Array.from(item.text).length > MAX_CHECK_TEXT) issues.push({ pointer: pointer + '/text',
      message: `Provide a nonempty verbatim obligation of at most ${MAX_CHECK_TEXT} characters.` });
    if (!item.activation.trim()) issues.push({ pointer: pointer + '/activation',
      message: 'Name the part of the request or changed code that activates this obligation.' });
    if (issues.length > previousIssues) continue;
    const { path: file, startLine, endLine } = item.source;
    if (!await rangeInSnapshot(item.source, lineCount)) {
      issues.push({ pointer: pointer + '/source', message: 'Cite an existing range of at most 80 lines in the task-start document.' });
      continue;
    }
    const lines = (await sourceLines(file)).slice(startLine - 1, endLine).map(line => checkText(line.trim()));
    const source = lines.map((text, index) => ({ text, index })).filter(line => line.text);
    let offset = source.map(line => line.text).join(' ').indexOf(checkText(item.text.trim()));
    if (offset < 0) {
      issues.push({ pointer: pointer + '/text', message: 'Use the exact obligation from the cited lines.' });
      continue;
    }
    let ownerIndex = 0;
    while (offset >= source[ownerIndex].text.length) {
      offset -= source[ownerIndex].text.length + 1;
      ownerIndex++;
    }
    const owner = source[ownerIndex];
    const preceding = lines[owner.index - 1] ?? '';
    const conditions = [...checkConditions(owner.text), ...checkConditions(preceding)
      .filter(condition => preceding.slice(0, -1).endsWith(condition))];
    const missingConditions = conditions.filter(condition => !checkText(item.applicability).includes(condition));
    if (missingConditions.length) {
      issues.push({ pointer: pointer + '/applicability', message: 'Retain the original condition for this obligation: ' + missingConditions.join(' / ') });
      continue;
    }
    // Sentence/list punctuation does not determine target identity. The
    // selector checks whether these source-bound clauses share one target.
    candidates.push({ ...item, text: item.text.trim(), applicability: item.applicability.trim(),
      family: family.family, id: `P${index}-K${ordinal + 1}`, type: 'check' });
  }
  return { candidates, proposed, issues };
}

function selectItems(candidates, reviews, type, prefix) {
  const ranked = candidates.filter(item => item.type === type && reviews.get(item.id) === 'select')
    .sort((left, right) => right.confidence - left.confidence);
  return ranked.map(({ id, type, ...item }, index) => ({ id: `${prefix}${index + 1}`, candidateId: id, ...item }));
}

export function reviewOnlyFrameScenarios(candidates, reviews, independentScenarios) {
  const behavior = item => JSON.stringify([
    item.kind, item.entryPoint?.path, item.entryPoint?.symbol, squash(item.given), squash(item.when), squash(item.then),
  ]);
  const retained = independentScenarios.filter(item => reviews.get(item.id) !== 'select')
    .map(item => ({ ...item, reviewOrigin: 'INDEPENDENT_COUNTEREXAMPLE' }));
  const seen = new Set([
    ...candidates.filter(item => item.type === 'scenario' && reviews.get(item.id) === 'select'),
    ...retained,
  ].map(behavior));
  for (const item of candidates) {
    if (item.type !== 'scenario' || reviews.get(item.id) !== 'deferred' || !item.entryPoint || !item.evidence?.length) continue;
    const key = behavior(item);
    if (seen.has(key)) continue;
    seen.add(key);
    retained.push({ ...item, reviewOrigin: 'DEFERRED_SOURCE_SCENARIO' });
  }
  return selectItems(retained, new Map(retained.map(item => [item.id, 'select'])), 'scenario', 'C');
}

export const identifierTokens = text => new Set(text.match(/[\p{L}_$][\p{L}\d_$]*(?:\.[\p{L}_$][\p{L}\d_$]*)*/gu) ?? []);
const memberName = symbol => symbol.split('.').at(-1);
export function namedEntryChecks(guidance, scenarios, context) {
  const selected = guidance.map(item => ({ item, names: identifierTokens(item.statement) }));
  // A preservation scenario answers its stated case. Keep a separate check
  // for the requested behavior at an entry named by the selected guidance.
  const entries = new Set(scenarios.filter(item => item.kind === 'requirement' && item.entryPoint)
    .map(({ entryPoint }) => JSON.stringify([entryPoint.path, entryPoint.symbol])));
  const checks = [];
  const mentioned = context?.mentionedEntries ?? [];
  for (const { entryPoint, declarationLine, candidateIds, originalTest, originalCaller, ownerGuidanceIds } of mentioned) {
    const { path: file, symbol } = entryPoint;
    const member = memberName(symbol), module = path.posix.parse(file).name;
    const unique = mentioned.filter(entry => memberName(entry.entryPoint.symbol) === member).length === 1;
    // A selected tip can name the same original entry as a different tip that supplied its source range.
    const matching = selected.filter(({ item, names }) => candidateIds.includes(item.candidateId ?? item.id)
      || unique && (names.has(symbol) || names.has(member) || names.has(`${module}.${member}`)));
    const guidanceIds = matching.map(({ item }) => item.id);
    if (!guidanceIds.length || entries.has(JSON.stringify([entryPoint.path, entryPoint.symbol]))) continue;
    const citedOwner = matching.some(({ item }) => item.contractCell === 'owner_signature' && item.evidence.some(range =>
      range.path === file && range.startLine <= declarationLine && declarationLine <= range.endLine));
    const preserved = scenarios.some(item => item.kind === 'preservation' && sameEntry(item.entryPoint, entryPoint));
    const compareRequestedOutcome = (originalTest && citedOwner) || (preserved && (ownerGuidanceIds?.length || citedOwner));
    const check = { id: `E${checks.length + 1}`, entryPoint, guidanceIds,
      ...(compareRequestedOutcome ? { compareRequestedOutcome: true } : {}),
      then: 'Trace each observable result through this exact entry. Check the requested difference and the preserved behavior independently.',
      evidence: [{ path: file, startLine: declarationLine, endLine: declarationLine }] };
    if (originalTest) {
      checks.push({ ...check, originalTest, reviewOrigin: 'ORIGINAL_DIRECT_CALL',
        given: `Start with the original call and setup at ${originalTest.path}:${originalTest.start}-${originalTest.end}. Derive the default and requested configurations. For a changed rule, also use a nearby input on which that rule would change the observable result.`,
        when: `Call ${symbol} directly under the applicable configurations with the original and distinguishing inputs.`,
        evidence: [...check.evidence, { path: originalTest.path, startLine: originalTest.start, endLine: originalTest.end }] });
      continue;
    }
    if (originalCaller) check.evidence.push({ path: originalCaller.path, startLine: originalCaller.line, endLine: originalCaller.line });
    checks.push({ ...check, reviewOrigin: 'ORIGINAL_SOURCE_ENTRY', ...(originalCaller ? { originalCaller } : {}),
      given: `Use the task-start declaration at ${file}:${declarationLine} and the original request to establish the applicable input and configuration.`,
      when: originalCaller ? `Trace ${symbol} through its original caller ${originalCaller.symbol} at ${originalCaller.path}:${originalCaller.line}.`
        : `Trace the result of ${symbol} through the current application under the relevant original inputs and configurations.` });
  }
  return checks;
}

const sameEntry = (left, right) => left?.path === right.path && left.symbol === right.symbol;
function guidanceNamesEntry({ statement, evidence }, entry) {
  const names = identifierTokens(statement);
  return evidence.some(range => range.path === entry.path)
    && (names.has(entry.symbol) || names.has(memberName(entry.symbol)));
}

// Use the same original-case list in the candidate-facing brief and Stop.
export function frameEntryChecks(frame) {
  const entries = Array.isArray(frame?.namedEntryChecks) ? frame.namedEntryChecks : [];
  const cases = [...(frame?.scenarios ?? []), ...entries];
  const namedDependencies = new Set([
    ...cases.filter(item => item.kind === 'requirement' && item.entryPoint).map(item => item.entryPoint.symbol),
    ...(frame?.guidance ?? []).flatMap(item => [...identifierTokens(item.statement)].filter(name => name.includes('.'))),
  ]);
  const setups = (frame?.originalContext?.dependencySetupCases ?? []).filter(({ entry, dependency, setupRange }) =>
    cases.some(({ entryPoint }) => sameEntry(entryPoint, entry))
      || (frame?.guidance ?? []).some(item => guidanceNamesEntry(item, entry))
      || (setupRange && namedDependencies.has(dependency))).slice(0, 4);
  const pairedProviders = new Set();
  return [...entries, ...setups.map(({ entry: entryPoint, ...originalTest }, index) => {
    const dependency = originalTest.dependency ?? '';
    const owner = dependency.slice(0, dependency.lastIndexOf('.') + 1);
    const boundary = JSON.stringify([entryPoint.path, entryPoint.symbol, dependency]);
    const requirement = owner && !pairedProviders.has(boundary) && (frame.scenarios ?? []).find(item => {
      if (item.kind !== 'requirement' || !sameEntry(item.entryPoint, entryPoint)) return false;
      const names = identifierTokens(item.given ?? '');
      return names.has(dependency) && [...names].some(name => name !== dependency && name.slice(0, name.lastIndexOf('.') + 1) === owner);
    });
    if (requirement) pairedProviders.add(boundary);
    return {
      id: `E${entries.length + index + 1}`, entryPoint, originalTest, reviewOrigin: 'ORIGINAL_DEPENDENCY_SETUP',
      ...(requirement ? { existingProviderRequirement: { id: requirement.id, effect: requirement.then } } : {}),
      given: `Keep the input, prior state and original substitute for ${dependency} from ${originalTest.path}:${originalTest.start}-${originalTest.end}.`
        + (originalTest.setupRange ? ` Read the enclosing original setup at lines ${originalTest.setupRange.start}-${originalTest.setupRange.end} for the substitute's outcome.` : ''),
      when: `Call ${entryPoint.symbol} without adding substitutes for newly reached dependencies.`,
      then: 'Check the original operation result before later assertions. Trace requested changes and preserved effects independently.',
      evidence: [
        { path: originalTest.path, startLine: originalTest.start, endLine: originalTest.end },
        ...(originalTest.setupRange ? [{ path: originalTest.path,
          startLine: originalTest.setupRange.start, endLine: originalTest.setupRange.end }] : []),
      ],
    };
  })];
}

function selectChecks(candidates, reviews) {
  return candidates.filter(item => item.type === 'check' && reviews.get(item.id) === 'select')
    .sort((left, right) => right.confidence - left.confidence)
    .map(({ id, type, family, ...item }, index) => ({ id: `K${index + 1}`, candidateId: id, family, ...item }));
}

async function checkDocuments(inventory, tree) {
  const instruction = file => /^(?:agents|claude)\.md$/iu.test(path.posix.basename(file));
  const candidates = [...inventory.keys()].filter(file => /\.(?:md|markdown|mdx)$/iu.test(file)
    && !isSkillFileName(path.posix.basename(file)) && !file.split('/').some(part => IGNORED_DOCUMENT_DIRECTORIES.has(part)))
    .sort((left, right) => Number(instruction(right)) - Number(instruction(left))
      || left.split('/').length - right.split('/').length || (left < right ? -1 : Number(left > right)));
  const documents = [];
  for (const file of candidates) {
    if (documents.length >= CHECK_DOCUMENT_LIMIT) break;
    if ((await fs.stat(path.join(tree, file))).size <= CHECK_DOCUMENT_BYTES) documents.push(file);
  }
  return documents;
}

// Stop binds each check to the exact task-start bytes of its document.
async function storeCheckSources(checks, tree, directory) {
  const sources = path.join(directory, 'sources'), hashes = new Map();
  if (checks.length) await fs.mkdir(sources, { recursive: true });
  for (const check of checks) {
    if (!hashes.has(check.source.path)) {
      const bytes = await fs.readFile(path.join(tree, check.source.path)), hash = sha256(bytes);
      await fs.writeFile(path.join(sources, hash), bytes, { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      hashes.set(check.source.path, hash);
    }
    check.source = { ...check.source, sha256: hashes.get(check.source.path) };
  }
  return checks;
}

async function waitForSession(runSession, input, context) {
  input.abortSignal.throwIfAborted();
  let abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(input.abortSignal.reason);
    input.abortSignal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([runSession(input, context), interrupted]); }
  finally { input.abortSignal.removeEventListener('abort', abort); }
}

async function submitInSession({ runSession, input, cwd, prompt, tools, parameters, rawPath, validate, onDispatch }) {
  let submitted, best, attempt = 0;
  const submit = {
    name: 'submit_frame_proposal', label: 'submit_frame_proposal',
    description: 'Submit the structured proposal. Correct any fields in an accepted:false receipt and resubmit.',
    executionMode: 'sequential', parameters,
    async execute(_id, args, signal) {
      input.abortSignal.throwIfAborted();
      signal?.throwIfAborted();
      if (submitted !== undefined) throw failure('MODEL_FAILED');
      const report = await validate(args);
      input.abortSignal.throwIfAborted();
      signal?.throwIfAborted();
      const accepted = report.issues.length === 0;
      const kept = report.candidates.map(candidate => candidate.id);
      const receipt = { proposal: path.basename(rawPath), attempt: ++attempt, accepted, kept,
        issues: report.issues };
      await appendJsonLine(path.resolve(path.dirname(rawPath), '..', 'proposal-receipts.jsonl'), receipt);
      if (accepted || !best || kept.length >= best.candidates.length) {
        await atomicWriteJson(rawPath, args);
        best = report;
      }
      input.abortSignal.throwIfAborted();
      signal?.throwIfAborted();
      if (accepted) submitted = report;
      return { content: textBlocks(JSON.stringify(receipt)) };
    },
  };
  try { await waitForSession(runSession, input, {
    cwd, outputDir: cwd, prompt, systemPrompt: '', tools: [...tools, submit],
    bindNative: onDispatch,
    active: () => input.abortSignal.throwIfAborted(), isComplete: () => submitted !== undefined,
    onAssistantMessageStart() {}, async checkpoint() {},
  }); } catch (error) {
    // A failed or expired reviewer can still contribute validated siblings.
    // Publication records whether the last required repair was completed.
    if (!best) throw error;
  }
  if (!best) throw failure('MODEL_FAILED');
  return { ...(submitted ?? best), complete: Boolean(submitted) };
}

async function selectInSession({ runSession, input, cwd, prompt, tools, rawPath, ledger, directory, sourceReceipts, retained }) {
  let finished = false;
  const executedReads = new Map();
  const selectionTools = tools.map(tool => tool.name !== 'source_read' ? tool : { ...tool, async execute(id, args, signal) {
    const result = await tool.execute(id, args, signal);
    if (!result.isError) executedReads.set(id, { args, text: toolText(result) });
    return result;
  } });
  await waitForSession(runSession, input, { cwd, outputDir: cwd, prompt, systemPrompt: '', tools: [...selectionTools, {
    name: 'submit_frame_selection', label: 'submit_frame_selection', description: 'Save completed candidate decisions; repeat in small batches.',
    executionMode: 'sequential', parameters: selectionBatchSchema,
    async execute(_id, args, signal) {
      input.abortSignal.throwIfAborted(); signal?.throwIfAborted();
      if (finished || validateJsonSchema(args, selectionBatchSchema).length) throw failure('TASK_SUBMISSION_INVALID');
      const coverage = ledger.submit(args.reviews.filter(row => !retained?.has(row.id)));
      await atomicWriteJson(rawPath, { reviews: coverage.dispositions.filter(row => !['pending','deferred'].includes(row.decision)) });
      await appendJsonLine(path.join(directory, 'selection-receipts.jsonl'), { at: new Date().toISOString(), batch: args, coverage });
      await atomicWriteJson(path.join(directory, 'selection-coverage.json'), coverage);
      finished = args.finish === true || !coverage.needsRepair;
      return { content: textBlocks(JSON.stringify(coverage)) };
    },
  }], active: () => input.abortSignal.throwIfAborted(), isComplete: () => finished,
    observeReceipt(event) {
      const read = executedReads.get(event.toolCallId);
      if (input.abortSignal.aborted || event.toolName !== 'source_read' || event.isSynthetic !== false
        || event.isError || !read?.text || !Array.isArray(event.message?.content) || toolText(event.message) !== read.text) return;
      sourceReceipts.set(sha256(read), { ...read, toolCallId: event.toolCallId });
    },
    onAssistantMessageStart() {}, async checkpoint() {} });
  input.abortSignal.throwIfAborted();
  return ledger.snapshot();
}

function selectionContinuation(candidates, coverage, sourceReceipts) {
  const unresolved = new Set(coverage.dispositions.filter(row => ['pending', 'deferred'].includes(row.decision)).map(row => row.id));
  const paths = new Set(candidates.filter(candidate => unresolved.has(candidate.id)).flatMap(candidate =>
    [candidate.entryPoint?.path, candidate.source?.path, ...candidate.evidence?.map(item => item.path) ?? []].filter(Boolean)));
  const pages = [];
  let remaining = 12000;
  for (const { args, text } of sourceReceipts.values()) {
    if (!paths.has(args.path)) continue;
    const page = JSON.stringify({ args, text });
    if (page.length > remaining) continue;
    pages.push(page);
    remaining -= page.length;
  }
  return [
    'Continue the accepted ledger. Submit only unresolved corrections or deliberate revisions.',
    JSON.stringify({ unresolved: [...unresolved], coverage }),
    ...(pages.length ? ['Verified task-start pages already read for these unresolved items. Read only gaps in these pages.', ...pages] : []),
  ].join('\n');
}

const frameDirectory = (root, id) => path.join(root, OUTPUT_TREE_DIRECTORY, 'requirement-frame', sha256(id).slice(0, 24));
const readFrame = directory => readJson(path.join(directory, 'frame.json')).catch(() => null);
export const requirementFrameEnabled = runtime => runtime?.requirementFrame?.enabled === true && archivesUserMessages(runtime);
export const requirementFrameBlocks = runtime => requirementFrameEnabled(runtime)
  && runtime.requirementFrame.blocking === true && !runtime.shadowMode;
const frameReady = frame => ['ready', 'partial'].includes(frame?.status) && frame.startHead
  && (frame.schemaVersion !== 2 || frame.selectionCoverage?.complete === true)
  && (frame.schemaVersion !== 3 || frame.selectionCoverage?.publishable === true)
  && Array.isArray(frame.guidance) && Array.isArray(frame.scenarios) && (frame.checks === undefined || Array.isArray(frame.checks))
  && (frame.guidance.length || frame.scenarios.length || frame.checks?.length);
const frameItemCount = frame => frame.guidance.length + frame.scenarios.length + (frame.checks?.length ?? 0);
export const framePreparationFailure = frame => frame?.reason !== 'TIMEOUT' && frameReady(frame)
  ? null : frame?.reason ?? 'MODEL_FAILED';

async function blockingFrameBasis(state, task) {
  const version = task?.groundTruth?.version;
  if (!task?.taskId || !task.sessionIds?.includes(state.sessionId) || task.status === 'ABORTED_TASK_SWITCH'
    || task.control?.cancelled || task.control?.pendingRequirement || !Number.isInteger(version) || version < 0
    || (version > 0 && !/^[a-f0-9]{64}$/u.test(task.groundTruth.digest ?? ''))) return null;
  const file = taskStartManifestPath(state.projectRoot, task.taskId);
  if (await hasLinkedPath(file)) return null;
  const start = await readTaskStartManifest(state.projectRoot, task.taskId);
  if (typeof start?.prefix !== 'string' || !start.entries || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(start.head ?? '')) return null;
  return { taskId: task.taskId, head: start.head, digest: sha256([task.taskId, decisionGuard(task), start]) };
}

async function blockingFrameIdentity(state, { inputText, sourceObserved, entries }, runtime, families) {
  if (!runtime.requirementFrame.inject || !sourceObserved || typeof inputText !== 'string' || !inputText.trim()) return null;
  const { projectRoot, sessionId, scopeTaskId } = state;
  const task = await findTask({ projectRoot, sessionId, explicitTaskId: scopeTaskId });
  const basis = await blockingFrameBasis(state, task);
  if (!basis) return null;
  const messages = await recordUserMessages({ projectRoot, sessionId, snapshot: { entries }, persist: false, includeReplyContext: true });
  const hostRefs = new Set(entries.filter(entry => entry.isMeta || entry.rcControl).map(entry => `transcript:${entry.uuid}`));
  const sources = messages.filter(({ ref, text }) => !hostRefs.has(ref)
    && !/^\[runtime-corrector:(?:internal|stop-reference|stop-feedback)\](?:\r?\n|$)/u.test(text));
  if (!sources.some(({ text }) => text === inputText)) return null;
  // A repeated dispatch can get a fresh transcript id. A confirmation still
  // depends on its preceding question and the task's published requirements.
  const sourceKey = ({ text, replyContext }) => sha256([text, replyContext ?? null]);
  const latestOther = sources.findLast(({ text }) => text !== inputText);
  const key = sha256({ version: 1, basis: basis.digest, request: sha256(inputText),
    sources: [...new Set(sources.map(sourceKey))], latestOther: latestOther && sourceKey(latestOther),
    locale: runtime.locale, proposers: runtime.requirementFrame.proposers, families });
  return { ...basis, key, messages };
}

function renderPublishedBlockingFrame(frame, state, identity, locale, families) {
  if (frame?.schemaVersion !== 3 || frame.counterexampleAuditVersion !== COUNTEREXAMPLE_AUDIT_VERSION
    || frame.originalContextVersion !== ORIGINAL_CONTEXT_VERSION || !frameReady(frame) || frame.reason === 'TIMEOUT'
    || frame.taskId !== identity.taskId || frame.sessionId !== state.sessionId || frame.startHead !== identity.head
    || Array.isArray(frame.checks) !== Boolean(families.length)) return null;
  try {
    const text = renderBrief(frame, locale);
    return text.trim() ? text : null;
  } catch { return null; }
}

/** Resolve a blocking frame once, then publish the result at the normal lifecycle boundary. */
export async function prepareBlockingRequirementFrame(state, runtime, families, preparation, lifecycle, build) {
  const directory = frameDirectory(state.projectRoot, state.sessionId), file = path.join(directory, 'frame.json');
  const beforeAttempt = () => {
    lifecycle.throwIfAborted();
    if (Date.now() >= preparation.deadlineAt) throw failure('TIMEOUT');
  };
  beforeAttempt();
  const identity = await blockingFrameIdentity(state, preparation, runtime, families).catch(() => null);
  beforeAttempt();
  if (identity) {
    const cached = await (async () => {
      if (await hasLinkedPath(file)) return null;
      const frame = await readFrame(directory);
      const { blockingReuse, ...published } = frame ?? {};
      if (blockingReuse?.key !== identity.key || blockingReuse.basis !== identity.digest
        || blockingReuse.frameDigest !== sha256(published)) return null;
      const brief = renderPublishedBlockingFrame(frame, state, identity, runtime.locale, families);
      if (!brief || blockingReuse.briefDigest !== sha256(brief)) return null;
      await git(state.projectRoot, lifecycle, ['cat-file', '-e', `${identity.head}^{commit}`]);
      return frame;
    })().catch(() => null);
    beforeAttempt();
    if (cached) return cached;
  }
  const frame = await build(identity?.messages);
  if (!frame) return;
  beforeAttempt();
  const brief = identity && renderPublishedBlockingFrame(frame, state, identity, runtime.locale, families);
  if (brief) {
    frame.blockingReuse = { key: identity.key, basis: identity.digest, frameDigest: sha256(frame), briefDigest: sha256(brief) };
  }
  await atomicWriteJson(file, frame, { beforeAttempt });
  return frame;
}

async function taskHead(projectRoot, task, signal) {
  const start = task ? await readJson(taskStartManifestPath(projectRoot, task.taskId)) : null;
  return start?.head || (await git(projectRoot, signal, ['rev-parse', 'HEAD']).catch(() => '')).trim() || null;
}

async function generate(state, config, reviewer, runSession, lifecycle, entries, families, preparation) {
  const { projectRoot, sessionId, scopeTaskId } = state;
  const directory = frameDirectory(projectRoot, sessionId), key = path.basename(directory);
  const file = path.join(directory, 'frame.json');
  const startedAt = new Date(preparation?.startedAt ?? Date.now());
  const deadlineAt = preparation?.deadlineAt ?? startedAt.getTime() + config.timeoutMs;
  const timeout = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
  const signal = AbortSignal.any([lifecycle, timeout]);
  const frame = { schemaVersion: 3, counterexampleAuditVersion: COUNTEREXAMPLE_AUDIT_VERSION, originalContextVersion: ORIGINAL_CONTEXT_VERSION, status: 'unavailable', reason: null, sessionId, startHead: null,
    ...(preparation ? { runId: preparation.runId } : {}),
    userMessageCount: 0, startedAt: startedAt.toISOString(), finishedAt: null,
    counts: { proposed: 0, valid: 0, selected: 0 }, guidance: [], scenarios: [], ...(families.length ? { checks: [] } : {}) };
  const discard = values => Object.assign(frame, values, { guidance: [], scenarios: [] }, frame.checks ? { checks: [] } : {});
  const runGit = (args, index) => git(projectRoot, signal, args, index);
  let temp, tree, candidates = [], ledger, independentScenarios = [];
  const materialize = async () => {
    if (!ledger) return;
    frame.selectionCoverage = ledger.snapshot();
    const reviews = new Map(frame.selectionCoverage.dispositions.map(row => [row.id, row.decision]));
    frame.guidance = selectItems(candidates, reviews, 'guidance', 'G');
    frame.scenarios = selectItems(candidates, reviews, 'scenario', 'S');
    // Keep source-backed scenarios available to final review when the brief is full.
    const reviewOnly = reviewOnlyFrameScenarios(candidates, reviews, independentScenarios);
    if (reviewOnly.length) {
      frame.reviewOnlyScenarios = reviewOnly;
      frame.reason ||= 'COUNTEREXAMPLES_RETAINED_FOR_STOP';
    } else delete frame.reviewOnlyScenarios;
    const entryChecks = namedEntryChecks(frame.guidance, frame.scenarios, frame.originalContext);
    if (entryChecks.length) frame.namedEntryChecks = entryChecks;
    else delete frame.namedEntryChecks;
    if (frame.checks) frame.checks = await storeCheckSources(selectChecks(candidates, reviews), tree, directory);
    for (const item of [...frame.guidance, ...frame.scenarios, ...frame.checks ?? []])
      frame.selectionCoverage.dispositions.find(row => row.id === item.candidateId).frameId = item.id;
    await atomicWriteJson(path.join(directory, 'selection-coverage.json'), frame.selectionCoverage);
    frame.counts.selected = frameItemCount(frame);
    if (frame.counts.selected) frame.status = frame.selectionCoverage.complete && frame.counterexampleReview?.status !== 'unavailable'
      && !frame.reason ? 'ready' : 'partial';
  };
  try {
    const task = await findTask({ projectRoot, sessionId, explicitTaskId: scopeTaskId });
    frame.startHead = await taskHead(projectRoot, task, signal);
    // The host can admit a project scope before the first tool creates its task state.
    const taskId = task?.taskId ?? scopeTaskId;
    if (taskId) frame.taskId = taskId;
    signal.throwIfAborted();
    if (!frame.startHead) throw failure('NO_GIT_HEAD');
    const previous = preparation ? null : await readFrame(directory);
    if (previous?.schemaVersion === 3 && previous.counterexampleAuditVersion === COUNTEREXAMPLE_AUDIT_VERSION && previous.originalContextVersion === ORIGINAL_CONTEXT_VERSION && frameReady(previous)
      && previous.startHead === frame.startHead && (!previous.taskId || previous.taskId === frame.taskId)
      && Array.isArray(previous.checks) === Boolean(frame.checks)) return;

    const messages = preparation?.messages ?? await recordUserMessages({ projectRoot, sessionId, snapshot: { entries }, persist: false });
    frame.userMessageCount = messages.length;
    const messageText = messages.map(({ text }, index) =>
      `${text.includes('[runtime-corrector:feedback]') ? '(contains Runtime Corrector text that is not a user requirement) ' : ''}U${index + 1}: ${text}`).join('\n\n');
    const inventory = await snapshotInventory(runGit, frame.startHead);
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-frame-'));
    const index = path.join(temp, 'index'); tree = path.join(temp, 'tree');
    await fs.mkdir(tree);
    await runGit(['read-tree', frame.startHead], index);
    await runGit(['checkout-index', '-a', '-f', `--prefix=${tree.replaceAll('\\', '/')}/`], index);
    const tools = createSourceTools(tree, inventory).map(tool => ({ ...tool, name: `source_${tool.name}` }));
    const graphBudgetMs = Math.min(1500, Math.floor((deadlineAt - Date.now()) / 10));
    const graph = graphBudgetMs >= 100 ? await buildSemanticGraph(tree, {
      snapshotPaths: inventory.keys(), budgetMs: graphBudgetMs, signal,
    }).catch(() => { signal.throwIfAborted(); return null; }) : null;
    const graphAvailable = graph?.files > 0;
    const graphInstructions = graphAvailable ? await semanticGraphInstructions(signal) : '';
    if (graphAvailable) tools.push({ ...SEMANTIC_GRAPH_TOOL, executionMode: 'sequential',
      async execute(_id, args, invocationSignal) {
        signal.throwIfAborted();
        invocationSignal?.throwIfAborted();
        if (validateJsonSchema(args, SEMANTIC_GRAPH_TOOL.parameters).length) throw failure('TASK_SUBMISSION_INVALID');
        return { content: textBlocks(JSON.stringify(graph.query(args))) };
      },
    });
    const entrySources = new Map();
    const entryDeclared = async ({ path: file, symbol }) => {
      if (!entrySources.has(file)) entrySources.set(file, fs.readFile(path.join(tree, file), { signal, encoding: 'utf8' }));
      return originalEntryDeclared(await entrySources.get(file), file, symbol);
    };
    const lineCount = async file => {
      if (!inventory.has(file)) return 0;
      if (inventory.get(file) === null) {
        const bytes = await fs.readFile(path.join(tree, file), { signal });
        let lines = 1;
        for (let offset = bytes.indexOf(10); offset !== -1; offset = bytes.indexOf(10, offset + 1)) lines++;
        inventory.set(file, lines);
      }
      return inventory.get(file);
    };
    // Reserve time for source review and selection; a slow sibling must not
    // spend the entire preparation budget before completed work can converge.
    const budgetMs = deadlineAt - startedAt.getTime();
    const proposalDeadline = startedAt.getTime() + Math.floor(budgetMs * 0.5);
    const counterexampleDeadline = startedAt.getTime() + Math.floor(budgetMs * 0.7);
    const documents = families.length ? await checkDocuments(inventory, tree) : [];
    const checkFamilies = documents.length ? families : [], codeFocuses = focuses.slice(0, config.proposers);
    const originals = messages.map(({ text }) => squash(text)), documentSet = new Set(documents);
    const sourceLines = async file => (await fs.readFile(path.join(tree, file), { encoding: 'utf8', signal })).split(/\r?\n/u);
    const submit = async (label, prompt, parameters, validate, phaseDeadline, onDispatch) => {
      signal.throwIfAborted();
      if (Date.now() >= phaseDeadline) throw failure('REVIEWER_DEADLINE');
      const phaseTimeout = AbortSignal.timeout(Math.max(1, phaseDeadline - Date.now()));
      const phaseSignal = AbortSignal.any([signal, phaseTimeout]);
      const cwd = path.join(temp, label);
      await fs.mkdir(cwd);
      try { return await submitInSession({ runSession, cwd, prompt, tools, parameters, validate, onDispatch,
        rawPath: path.join(directory, 'raw', `${path.basename(temp)}-${label}.json`),
        input: { projectRoot, taskId: `requirement-frame-${key}`, reviewer, deadlineAt: phaseDeadline, abortSignal: phaseSignal } }); }
      catch (error) { signal.throwIfAborted(); if (phaseTimeout.aborted) throw failure('REVIEWER_DEADLINE'); throw error; }
    };
    const proposalJobs = codeFocuses.map((focus, index) => {
      const dispatched = Promise.withResolvers();
      const ready = () => dispatched.resolve();
      const result = submit(`proposal-${index + 1}`, proposalPrompt(messageText, focus, graphInstructions),
        proposalToolSchema, value => validateProposal(value, index + 1, lineCount, originals, entryDeclared),
        proposalDeadline, ready).finally(ready);
      return { dispatched: dispatched.promise, result };
    });
    const codeResults = Promise.allSettled(proposalJobs.map(job => job.result));
    // Let code proposers claim the pool first. Document checks can use the
    // first slot that frees up as soon as those proposals have been admitted.
    const checkResults = Promise.all(proposalJobs.map(job => job.dispatched)).then(() =>
      Promise.allSettled(checkFamilies.map((family, index) => submit(`check-${family.family}`,
        checkProposalPrompt(messageText, family, documents), checkProposalToolSchema,
        value => validateChecks(value, codeFocuses.length + index + 1, family, documentSet, lineCount, sourceLines),
        proposalDeadline))));
    const proposals = (await Promise.all([codeResults, checkResults])).flat();
    signal.throwIfAborted();
    const completed = proposals.filter(result => result.value?.complete).length;
    frame.proposalReview = { status: completed === proposals.length ? 'complete' : 'partial',
      completed, total: proposals.length,
      deadlineAt: new Date(proposalDeadline).toISOString() };
    if (frame.proposalReview.status === 'partial') frame.reason = 'PROPOSAL_INCOMPLETE';
    if (proposals.every(result => result.status === 'rejected')) throw failure(proposals.some(result => result.reason?.code === 'REVIEWER_DEADLINE')
      ? 'REVIEWER_DEADLINE' : 'MODEL_FAILED');
    for (const { value } of proposals) if (value) {
      frame.counts.proposed += value.proposed;
      candidates.push(...value.candidates);
    }
    // Source preparation does not add another reviewer or change its wire contract.
    frame.originalContext = await prepareOriginalContractContext({ tree, inventory, graph, candidates, signal,
      sourceDirectory: path.join(directory, 'sources') })
      .catch(error => { signal.throwIfAborted(); return { version: ORIGINAL_CONTEXT_VERSION, source: 'TASK_START',
        unavailable: true, reason: 'Original context preparation was unavailable; use the task-start source tools.', excerpts: [] }; });
    if (candidates.some(item => item.type === 'guidance' || item.type === 'scenario')) {
      try {
        const extra = await submit('counterexamples', counterexamplePrompt(messageText,
          candidates.map(({ confidence, ...item }) => item), graphInstructions, frame.originalContext), proposalToolSchema,
          value => validateProposal(value, proposals.length + 1, lineCount, originals, entryDeclared), counterexampleDeadline);
        frame.counts.proposed += extra.proposed;
        candidates.push(...extra.candidates);
        independentScenarios = extra.candidates.filter(item => item.type === 'scenario' && item.entryPoint && item.evidence?.length);
        frame.counterexampleReview = { status: extra.complete ? 'complete' : 'partial' };
      } catch { signal.throwIfAborted(); frame.counterexampleReview = { status: 'unavailable' }; }
    }
    frame.counts.valid = candidates.length;
    await atomicWriteJson(path.join(directory, 'candidates.json'), candidates);
    if (frame.counterexampleReview && frame.counterexampleReview.status !== 'complete') frame.reason ||= 'COUNTEREXAMPLE_INCOMPLETE';
    const checkSource = candidates.some(item => item.type === 'guidance' || item.type === 'scenario' && item.entryPoint),
      hasChecks = candidates.some(item => item.type === 'check');
    const prompt = selectorPrompt(messageText, candidates.map(({ confidence, family, ...item }) => item), checkSource, graphAvailable, hasChecks, frame.originalContext);
    ledger = createFrameSelectionLedger(candidates);
    const sourceReceipts = new Map();
    const selectionStartedAt = Date.now();
    // Leave time for publication and a bounded retry within the MA request budget.
    const selectionDeadline = preparation
      ? deadlineAt - Math.min(1500, Math.floor(Math.max(0, deadlineAt - selectionStartedAt) / 10)) : deadlineAt;
    let recoverSelection = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const started = Date.now();
      if (started >= selectionDeadline) break;
      const attemptDeadline = !attempt && preparation
        ? started + Math.max(1, Math.floor((selectionDeadline - started) * 0.75)) : selectionDeadline;
      const attemptTimeout = AbortSignal.timeout(Math.max(1, attemptDeadline - started));
      const attemptSignal = AbortSignal.any([signal, attemptTimeout]);
      const label = attempt ? 'selection-repair' : 'selection', cwd = path.join(temp, label);
      await fs.mkdir(cwd);
      const coverage = ledger.snapshot();
      const retained = recoverSelection ? new Set(coverage.dispositions.filter(row =>
        !['pending', 'deferred'].includes(row.decision)).map(row => row.id)) : undefined;
      try {
        await selectInSession({ runSession, cwd, directory, ledger, sourceReceipts, retained,
          prompt: prompt + (attempt ? '\n\n' + selectionContinuation(candidates, coverage, sourceReceipts) : ''),
          tools: checkSource || hasChecks ? tools : [], rawPath: path.join(directory, 'raw', `${path.basename(temp)}-${label}.json`),
          input: { projectRoot, taskId: `requirement-frame-${key}`, reviewer, deadlineAt: attemptDeadline, abortSignal: attemptSignal } });
      } catch (error) {
        signal.throwIfAborted();
        const code = attemptTimeout.aborted ? 'REVIEWER_DEADLINE' : error.code;
        if (!retryableSelectionFailures.has(code)) throw error;
        (frame.selectionFailures ??= []).push({ attempt: attempt + 1, code });
        recoverSelection = true;
      }
      if (!ledger.snapshot().needsRepair) break;
    }
    if (sourceReceipts.size) await atomicWriteJson(path.join(directory, 'selection-source-receipts.json'),
      [...sourceReceipts].map(([digest, { args, toolCallId }]) => ({ args, toolCallId, sha256: digest })));
    frame.selectionCoverage = ledger.snapshot();
    if (!frame.selectionCoverage.complete)
      frame.reason = frame.selectionCoverage.needsRepair ? 'SELECTION_INCOMPLETE' : 'SELECTION_DEFERRED';
    await materialize();
    if (!frame.counts.selected) { frame.status = recoverSelection ? 'unavailable' : 'empty'; frame.reason ||= 'NO_VALID_ITEM'; }
  } catch (error) {
    frame.reason = timeout.aborted || error.code === 'REVIEWER_DEADLINE' ? 'TIMEOUT'
      : ['NO_GIT_HEAD', 'SNAPSHOT_TOO_LARGE', 'SELECTION_INCOMPLETE', 'COUNTEREXAMPLE_INCOMPLETE'].includes(error.code) ? error.code : 'MODEL_FAILED';
    discard({ status: 'unavailable' });
    if (!lifecycle.aborted) await materialize().catch(() => discard({ status: 'unavailable', reason: 'MODEL_FAILED' }));
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true }).catch(() =>
      discard({ status: 'unavailable', reason: 'MODEL_FAILED' }));
  }
  if (!lifecycle.aborted) {
    frame.counts.selected = frameItemCount(frame);
    if (timeout.aborted) { frame.reason = 'TIMEOUT'; frame.status = frame.counts.selected ? 'partial' : 'unavailable'; }
    frame.finishedAt = new Date().toISOString();
    if (!preparation) await atomicWriteJson(file, frame);
    else signal.throwIfAborted();
    return frame;
  }
}

export function startRequirementFrame(state, plan, runSession, tasks, runId, sourceDigest, preparation) {
  const runtime = plan.runtimeV2, config = runtime.requirementFrame;
  const previous = state.requirementFrameWork;
  if (!requirementFrameEnabled(runtime) || runtime.shadowMode) {
    previous?.controller.abort();
    state.frameBrief = null;
    return;
  }
  if (runId && state.requirementFrameRunId === runId) return;
  state.requirementFrameRunId = runId;
  const turn = config.inject ? { runId: runId ?? null, ...(preparation ? { blocking: true, signal: preparation.userSignal } : {}) } : null;
  state.frameBrief = turn;
  if (turn && !preparation) turn.cached = readFrame(frameDirectory(state.projectRoot, state.sessionId)).then(frame => {
    if (frame?.schemaVersion === 3 && frame.counterexampleAuditVersion === COUNTEREXAMPLE_AUDIT_VERSION
      && frame.originalContextVersion === ORIGINAL_CONTEXT_VERSION && frameReady(frame)) return turn.frame = frame;
  });
  // A new native run can still see the preceding user record at prompt build.
  if (!preparation && sourceDigest && previous?.sourceDigest === sourceDigest && !previous.controller.signal.aborted) {
    if (turn) void previous.promise.then(frame => {
      if (frameReady(frame)) turn.frame = frame;
    });
    return turn;
  }
  previous?.controller.abort();
  const controller = new AbortController(), entries = preparation?.entries ?? state.entries;
  const lifecycle = preparation ? AbortSignal.any([preparation.signal, controller.signal]) : controller.signal;
  const promise = outsideDecision(async () => {
    await previous?.promise;
    await turn?.cached;
    if (lifecycle.aborted) return;
    const families = frameCheckFamilies(runtime);
    const build = messages => generate(state, config, runtime.reviewers.requirementFrame, runSession, lifecycle, entries, families,
      preparation && { runId, startedAt: preparation.startedAt, deadlineAt: preparation.deadlineAt, messages });
    const frame = preparation ? await prepareBlockingRequirementFrame(state, runtime, families, preparation, lifecycle, build) : await build();
    if (turn && frameReady(frame)) turn.frame = frame;
    return frame;
  }).catch(() => {}).finally(() => {
    tasks.delete(promise);
    if (state.requirementFrameWork?.promise === promise) state.requirementFrameWork = null;
  });
  state.requirementFrameWork = { controller, promise, sourceDigest };
  tasks.add(promise);
  return preparation ? state.requirementFrameWork : turn;
}

const briefTemplates = {
  zh: {
    intro: `【RC 实现提示｜仅供参考】
以下内容由 RC 根据本任务开始时的代码和用户消息整理，生成时没有看过你的修改。用户原文是唯一依据：某条提示若与原文或你核实到的代码不符，以原文和代码为准；不要因为这些提示增加用户没要求的功能。若之后的用户消息提出了不同要求，以新消息为准。`,
    where: '实现落点：',
    guidance: '{statement}（依据：{path}:{startLine}-{endLine}）',
    behavior: '需要满足的行为：',
    requirement: '- [新需求] 前提：{given}；操作：{when}；预期：{then}。（原文：“{quote}”）',
    preservation: '- [保持不变] 前提：{given}；操作：{when}；预期：{then}。（原文：“{quote}”）',
    contract: '\n  检查入口：{symbol}；契约类型：{contractCell}；开始版本依据：{path}:{startLine}-{endLine}。',
    rules: '动手前先核对项目规则，在规则指定的时点执行：',
    proposalPrerequisites: '当前是 MA 原生提案阶段时，在结束提案前完成适用于本任务、且明确要求先于代码或测试的项目步骤。仓库要求设计先行时，把对应模块设计文档纳入本阶段的设计产物，实际更新并核对文件。用仓库规定的检查或回读确认结果，并在提案结论中写明已核对的设计文件。',
    check: '- {text}{condition}（依据：{path}:{startLine}-{endLine}）',
    condition: '（仅当：{applicability}）',
    entries: '原有公共入口的回归检查',
    entry: '- 依照原有用例 {testPath}:{testStart}-{testEnd} 直接调用 {symbol}（{path}:{line}）。核对默认配置和用户要求的生效配置。选一个能区分旧规则和新规则的相邻输入，分别追踪该入口的实际结果。',
    entryComparison: ' 保留这个入口的默认结果，并核对用户所要求的配置在同一入口返回应有的结果。先验证这两种情形，再决定实现落点。原需求或原有项目规则明确点名并限定该入口或文件时，才按对应原文排除请求配置。旧用例和简报里的保留建议只覆盖各自列出的情形。',
    sourceEntry: '- 按原需求的输入与配置，核对 {symbol}（{path}:{line}）的实际结果。{caller}',
    sourceCaller: '沿原调用方 {symbol}（{path}:{line}）追踪这一结果。',
    substitute: '- {testPath}:{testStart}-{testEnd} 覆盖 {symbol}（第 {setupLine} 行替换 {dependency}）。用原输入、原替身和原调用核对操作结果，再检查状态和副作用。',
    sharedSetup: '\n  任务开始时的套件替身在第 {start}-{end} 行。按这个替身的实际返回值追踪原入口直到第一个状态变更或外部调用。若用户要求该入口禁止某种效果，验证时保留原先成功的替身，只更新被需求改变的断言。',
    existingProvider: '\n  对照 {id} 的目标：{effect} 单独让 {dependency} 返回契约允许且有别于旧状态的数据，保持第二个读取不可用，检查所需结果仍能到达并保留原有状态。若原返回契约确实不支持该数据，先核对其定义。',
    originalExcerpt: '任务开始时的原测试片段',
    substituteOrder: '动手前，用下列原案例核对设计和任务清单。保留原入口和替身，按用户原文确定哪些结果要改变。若计划引入新依赖，先用原替身验证操作仍能到达用户要求变更的结果，避免在更早的步骤失败。',
    boundScenario: '- {symbol} 对应用户原文“{quote}”。用原案例核对操作结果，再为原文要求的行为补充验证。',
    boundGuidance: '查看任务开始时的源码 {locations}。按上面的原案例核对调用路径。',
    boundCompatibility: '查看任务开始时的源码 {locations}。分别核对上述原入口的默认行为和用户要求的生效配置。默认行为的依据只用于判断默认配置。',
    verification: '涉及状态同步时，先保留一个原有成功用例的入口和替身，仅由原有提供方返回数据来验证更新和清除。检查操作仍能成功，并单独断言应保留的状态。若需要增加读取，先从源码确认哪个依赖拥有这些字段。',
    partial: '本次梳理可能仍有遗漏，请结合用户原文与实际代码，自主补全检查并作出决策。',
  },
  en: {
    intro: `[RC implementation hints | advisory]
Runtime Corrector prepared these hints from the code at task start and the user messages, without seeing your changes. The user's original messages are the only authority: if a hint disagrees with them or with code you have verified, follow the messages and the code, and do not add features the user did not ask for. If a later user message asks for something different, follow the later message.`,
    where: 'Where to implement:',
    guidance: '{statement} (evidence: {path}:{startLine}-{endLine})',
    behavior: 'Behavior to satisfy:',
    requirement: '- [new] Given {given}; when {when}; then {then}. (quote: "{quote}")',
    preservation: '- [keep] Given {given}; when {when}; then {then}. (quote: "{quote}")',
    contract: '\n  Check entry: {symbol}; contract: {contractCell}; task-start source: {path}:{startLine}-{endLine}.',
    rules: 'Check project rules before editing and follow the timing specified in each rule:',
    proposalPrerequisites: 'During the native MA proposal stage, complete applicable project prerequisites that explicitly precede source or test changes. If the repository requires design first, include its module design documents in this proposal, update the actual files and verify them with the project check or a readback before finishing. Identify the verified design files in the proposal result.',
    check: '- {text}{condition} (source: {path}:{startLine}-{endLine})',
    condition: ' (only when: {applicability})',
    entries: 'Regression checks at existing public entries',
    entry: '- Call {symbol} ({path}:{line}) directly as in the existing test at {testPath}:{testStart}-{testEnd}. Check the default and the applicable requested configurations. Use a nearby input that distinguishes the old and requested rules, and trace the actual result at this entry under both.',
    entryComparison: ' Preserve the default result and verify the requested result at this same decision entry before choosing where to implement the change. Exclude the requested configuration only when original task or project instructions name the entry or its file and explicitly limit its scope. Preservation advice covers the inputs and configurations it lists.',
    sourceEntry: '- Check the result of {symbol} ({path}:{line}) under the inputs and configuration established by the request.{caller}',
    sourceCaller: ' Trace this result through the original caller {symbol} ({path}:{line}).',
    substitute: '- {testPath}:{testStart}-{testEnd} covers {symbol} with {dependency} substituted at line {setupLine}. Keep the original input, substitutes and invocation. Check the operation result before state and side effects.',
    sharedSetup: '\n  Task-start suite setup at lines {start}-{end}. Trace the result supplied by this substitute through the original entry to the first state change or external call. For an effect the user forbids at this entry, keep the existing successful substitute and update the assertion the request changes.',
    existingProvider: '\n  Also verify {id}: {effect} Let only {dependency} return supported values different from stale state, with the second read unavailable. Check the requested effect and preserved state separately. If the original response cannot carry the required values, establish that limitation from its contract.',
    originalExcerpt: 'Task-start test excerpt',
    substituteOrder: 'Check the design and task list against these original cases before editing. Preserve the original entry and substitute. Use the user request to decide which outcomes change. Before introducing a dependency, trace the operation under its original substitutes to the result the user changes and check that it still reaches that result.',
    boundScenario: '- {symbol} relates to the user passage “{quote}”. Check the operation result with its original case before adding checks for the requested behavior.',
    boundGuidance: 'Inspect the task-start source at {locations}. Check the invocation against the original cases above.',
    boundCompatibility: 'Inspect the task-start source at {locations}. Verify the default behavior and the requested configuration at the original entry above. Use evidence about the default behavior to judge the default configuration.',
    verification: 'For state synchronization, keep an existing successful case at its original entry and run it with only the established provider supplying data. Check that the operation still succeeds when values are updated or cleared, and assert preserved state separately. Before adding a read, identify the dependency that owns those fields.',
    partial: 'This review may still contain omissions. Use the original request and actual code to complete your own checks and decisions.',
  },
};

const fillBrief = (pattern, values) => pattern.replace(/\{(\w+)\}/gu, (_, field) => values[field]);

export function renderFrameBriefItem(item, locale, entryChecks = []) {
  const template = briefTemplates[resolveLocale(locale)];
  if (item.reviewOrigin === 'ORIGINAL_DIRECT_CALL') return fillBrief(template.entry, { ...item.entryPoint,
    line: item.evidence[0].startLine, testPath: item.originalTest.path, testStart: item.originalTest.start, testEnd: item.originalTest.end })
    + (item.compareRequestedOutcome ? template.entryComparison : '');
  if (item.reviewOrigin === 'ORIGINAL_SOURCE_ENTRY') return fillBrief(template.sourceEntry, { ...item.entryPoint,
    line: item.evidence[0].startLine, caller: item.originalCaller ? fillBrief(template.sourceCaller, item.originalCaller) : '' })
    + (item.compareRequestedOutcome ? template.entryComparison : '');
  if (item.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP') return fillBrief(template.substitute, { ...item.originalTest,
    symbol: item.entryPoint.symbol, testPath: item.originalTest.path, testStart: item.originalTest.start, testEnd: item.originalTest.end })
    + (item.originalTest.setupRange ? fillBrief(template.sharedSetup, item.originalTest.setupRange) : '')
    + (item.existingProviderRequirement ? fillBrief(template.existingProvider, { ...item.existingProviderRequirement,
      dependency: item.originalTest.dependency }) : '');
  const setups = entryChecks.filter(check => check.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP');
  if (Object.hasOwn(item, 'statement')) {
    const comparesExistingEntry = item.contractCell === 'compatibility_scope' && entryChecks.some(check =>
      check.compareRequestedOutcome && check.guidanceIds?.includes(item.id));
    const names = identifierTokens(item.statement);
    const covered = setups.some(setup => guidanceNamesEntry(item, setup.entryPoint)
      || names.has(setup.entryPoint.symbol) && names.has(setup.originalTest.dependency)
      || item.evidence.some(range => {
        const { path: testPath, entryRange } = setup.originalTest;
        return range.path === testPath || range.path === setup.entryPoint.path && entryRange
          && range.startLine <= entryRange.end && entryRange.start <= range.endLine;
      }));
    if (!covered && !comparesExistingEntry) return fillBrief(template.guidance, { statement: item.statement, ...item.evidence[0] });
    return fillBrief(comparesExistingEntry ? template.boundCompatibility : template.boundGuidance, {
      locations: item.evidence.map(({ path, startLine, endLine }) => `${path}:${startLine}-${endLine}`).join(' / '),
    });
  }
  if (setups.some(check => sameEntry(item.entryPoint, check.entryPoint))) return fillBrief(template.boundScenario, { ...item, ...item.entryPoint });
  return fillBrief(template[item.kind], item)
    + (item.entryPoint && item.evidence?.length ? fillBrief(template.contract,
      { ...(item.evidence.find(range => range.path === item.entryPoint.path) ?? item.evidence[0]),
        symbol: item.entryPoint.symbol, contractCell: item.contractCell }) : '');
}

export function describeFrameBrief(frame, locale, entryChecks = frameEntryChecks(frame)) {
  const template = briefTemplates[resolveLocale(locale)];
  const hasSetups = entryChecks.some(item => item.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP');
  const originalExcerpts = originalSetupExcerpts(entryChecks, frame.originalContext);
  const renderEntry = item => {
    const rendered = renderFrameBriefItem(item, locale);
    const text = originalExcerpts.get(item.id);
    if (!text) return rendered;
    return rendered + (item.originalTest.setupRange ? '' : '\n  ' + template.originalExcerpt) + '\n```\n' + text + '\n```';
  };
  const groups = [
    [template.rules, frame.checks ?? [], ({ text, applicability, source }) => fillBrief(template.check, { text, ...source,
      condition: applicability ? fillBrief(template.condition, { applicability }) : '' })],
    [template.entries, entryChecks, renderEntry],
    [template.behavior, frame.scenarios, item => renderFrameBriefItem(item, locale, entryChecks)],
    [template.where, frame.guidance, (item, index) => `${index + 1}. ${renderFrameBriefItem(item, locale, entryChecks)}`],
  ];
  const lines = ['[runtime-corrector:feedback]', ...template.intro.split('\n')];
  const paragraphs = new Map(), sections = [];
  for (const [heading, items, render] of groups) {
    if (!items.length) continue;
    lines.push('', heading);
    const start = lines.length;
    if (heading === template.entries && hasSetups) lines.push(template.substituteOrder);
    for (const [index, item] of items.entries()) {
      const itemStart = lines.length + 1;
      lines.push(...render(item, index).split('\n'));
      if (item.id) paragraphs.set(item.id, { start: itemStart, end: lines.length });
    }
    if (heading === template.rules && items.some(item => item.metricId === 'M11')) lines.push(template.proposalPrerequisites);
    sections.push({ heading, start, end: lines.length });
  }
  if (!hasSetups && frame.scenarios.some(item => item.entryPoint)) lines.push('', template.verification);
  lines.push('', template.partial);
  return { text: lines.join('\n'), paragraphs, sections };
}

const renderBrief = (frame, locale) => describeFrameBrief(frame, locale).text;

const deliveredEntry = item => typeof item?.entryPoint?.path === 'string'
  && typeof item.entryPoint.symbol === 'string' && Array.isArray(item.evidence) && item.evidence.length;
const entryKey = ({ entryPoint: { path, symbol } }) => JSON.stringify([path, symbol]);
const scenarioContractKey = item => JSON.stringify([entryKey(item), item.kind, item.quote]);
const scenarioCaseKey = item => JSON.stringify([scenarioContractKey(item), item.given, item.when, item.then]);
const entryCaseKey = item => {
  if (!item.originalTest) return entryKey(item);
  const { path, start, end, sha256, setupLine, callLine } = item.originalTest;
  return JSON.stringify([entryKey(item), path, start, end, sha256, setupLine, callLine]);
};
const entrySourcePaths = item => [item.entryPoint.path, item.originalTest?.path,
  ...item.evidence.map(range => range.path)];

function originalBriefDelivery(frame) {
  const originalEntries = [...frame.scenarios, ...frameEntryChecks(frame)].filter(deliveredEntry);
  if (!originalEntries.length) return {};
  const files = new Set(originalEntries.flatMap(entrySourcePaths));
  return { taskId: frame.taskId, originalEntries,
    originalSources: (frame.originalContext?.sources ?? []).filter(source => files.has(source.path)) };
}

async function reviewFrameEntries(directory, frame, { taskId, sessionId }) {
  const scenarios = [...frame.scenarios], entryChecks = frameEntryChecks(frame);
  const sources = new Map((frame.originalContext?.sources ?? []).map(source => [source.path, source]));
  let carriedEntries = 0;
  if (!taskId || frame.taskId !== taskId || frame.sessionId !== sessionId)
    return { scenarios, entryChecks, sources: [...sources.values()], carriedEntries };
  const deliveryFile = path.join(directory, 'deliveries.jsonl');
  if (await hasLinkedPath(deliveryFile).catch(() => true))
    return { scenarios, entryChecks, sources: [...sources.values()], carriedEntries };

  const lines = (await fs.readFile(deliveryFile, 'utf8').catch(() => '')).split('\n');
  const delivered = [...scenarios, ...entryChecks].filter(deliveredEntry);
  const entries = new Set(delivered.map(entryKey));
  const cases = new Set(entryChecks.map(entryCaseKey));
  const boundScenarios = scenarios.filter(deliveredEntry);
  const currentContracts = new Set(boundScenarios.map(scenarioContractKey));
  const scenarioCases = new Set(boundScenarios.map(scenarioCaseKey));
  const nextId = items => Math.max(0, ...items.map(item => Number(item.id?.slice(1)) || 0)) + 1;
  let scenarioId = nextId(scenarios), checkId = nextId(entryChecks);
  for (const line of lines.reverse()) {
    if (!line) continue;
    let receipt;
    try { receipt = JSON.parse(line); } catch { continue; }
    if (receipt?.taskId !== taskId || receipt.startHead !== frame.startHead || !receipt.runId
      || !Array.isArray(receipt.originalEntries)) continue;
    const previousSources = new Map((Array.isArray(receipt.originalSources) ? receipt.originalSources : [])
      .map(source => [source.path, source]));
    for (const item of receipt.originalEntries.filter(deliveredEntry)) {
      if (/^E\d+$/u.test(item.id) && (item.originalTest || item.reviewOrigin === 'ORIGINAL_SOURCE_ENTRY')) {
        const key = entryCaseKey(item);
        if (cases.has(key)) continue;
        entryChecks.push({ ...item, id: `E${checkId++}` });
        cases.add(key);
      } else if (/^S\d+$/u.test(item.id)) {
        const key = scenarioCaseKey(item);
        // A new requirement at the same entry can coexist with an earlier preservation case.
        const replacedRequirement = item.kind !== 'preservation'
          && entries.has(entryKey(item)) && !currentContracts.has(scenarioContractKey(item));
        if (scenarioCases.has(key) || replacedRequirement) continue;
        scenarioCases.add(key);
        scenarios.push({ ...item, id: `S${scenarioId++}` });
      } else continue;
      carriedEntries++;
      entries.add(entryKey(item));
      for (const file of entrySourcePaths(item)) {
        const source = previousSources.get(file);
        if (source && !sources.has(file)) sources.set(file, source);
      }
    }
  }
  return { scenarios, entryChecks, sources: [...sources.values()], carriedEntries };
}

/** A prior session is eligible only when its persisted task binding and start HEAD both match. */
export async function readStopRepairFrame({ projectRoot, sessionId, task }) {
  if (!task?.taskId || !sessionId) return null;
  const start = await readJson(taskStartManifestPath(projectRoot, task.taskId));
  if (!start?.head) return null;
  const sessions = new Set([sessionId, ...[...(task.sessionIds ?? [])].reverse()]);
  for (const sourceSessionId of sessions) {
    const directory = frameDirectory(projectRoot, sourceSessionId), file = path.join(directory, 'frame.json');
    if (await hasLinkedPath(file).catch(() => true)) continue;
    const frame = await readFrame(directory);
    if (!frameReady(frame) || frame.sessionId !== sourceSessionId || frame.startHead !== start.head
      || frame.taskId && frame.taskId !== task.taskId) continue;
    const brief = {
      guidance: frame.guidance.filter(item => /^G\d+$/u.test(item?.id) && typeof item.statement === 'string' && item.evidence?.length),
      scenarios: frame.scenarios.filter(item => /^S\d+$/u.test(item?.id) && ['requirement', 'preservation'].includes(item.kind)),
      checks: (frame.checks ?? []).filter(item => /^K\d+$/u.test(item?.id) && typeof item.text === 'string' && item.source),
      namedEntryChecks: frame.namedEntryChecks,
      originalContext: frame.originalContext,
    };
    if (frameItemCount(brief)) {
      const { scenarios, entryChecks } = await reviewFrameEntries(directory, { ...frame, ...brief },
        { taskId: task.taskId, sessionId: sourceSessionId });
      return { ...brief, scenarios, entryChecks, sourceSessionId };
    }
  }
  return null;
}

export async function takeFrameBrief(state, plan, runId, channel, { abortSignal, runtimeCorrectorHookDeadlineAt: deadlineAt = Infinity }) {
  const { frameBrief: turn, projectRoot, sessionId, scopeTaskId } = state, runtime = plan.runtimeV2;
  if (!turn || turn.delivered || turn.runId !== (runId ?? null) || !requirementFrameEnabled(runtime)
    || !runtime.requirementFrame.inject || runtime.shadowMode || (turn.blocking && channel !== 'run_start')) return;
  try {
    const frame = channel === 'run_start' && !turn.blocking ? await turn.cached : turn.frame;
    if (!frameReady(frame)) return;
    const text = renderBrief(frame, runtime.locale);
    const task = await findTask({ projectRoot, sessionId, explicitTaskId: scopeTaskId });
    const taskId = task?.taskId ?? scopeTaskId;
    if (turn.blocking && frame.blockingReuse
      && (await blockingFrameBasis(state, task))?.digest !== frame.blockingReuse.basis) return;
    const changes = task ? await taskChanges({ projectRoot, taskId: task.taskId, plan, deadlineAt }) : null;
    if (frame.startHead !== (changes?.startHead || await taskHead(projectRoot, task, abortSignal))
      || state.scopeClosed || state.frameBrief !== turn || turn.delivered || abortSignal?.aborted
      || state.nativeRunId && state.nativeRunId !== turn.runId || Date.now() >= deadlineAt) return;
    const delivery = {
      channel, runId: turn.runId, startHead: frame.startHead,
      productionChangesBefore: changes?.changes.filter(change => change.owner === 'STOP').length ?? null,
      text,
      ...(taskId && frame.taskId === taskId && frame.sessionId === sessionId
        ? originalBriefDelivery(frame) : {}),
    };
    if (turn.blocking) turn.delivery = delivery;
    else await recordBriefDelivery(state, turn, delivery);
    return text;
  } catch { return; }
}

function recordBriefDelivery(state, turn, delivery) {
  turn.delivered = true;
  return appendJsonLine(path.join(frameDirectory(state.projectRoot, state.sessionId), 'deliveries.jsonl'), {
    at: new Date().toISOString(), ...delivery,
  }).catch(() => {});
}

export function blockingFrameBrief(state, runId) {
  const turn = state?.frameBrief;
  if (!turn?.blocking || !turn.delivery || turn.signal?.aborted || state.scopeClosed
    || turn.runId !== runId || state.nativeRunId !== runId) return;
  if (!turn.delivered) void recordBriefDelivery(state, turn, turn.delivery);
  return turn.delivery.text;
}

export async function readStopFrame({ projectRoot, sessionId, taskId, startHead, review }) {
  if (!review) return { reason: 'REVIEW_DISABLED' };
  const fromManifest = !startHead && Boolean(taskId);
  if (fromManifest) startHead = (await readTaskStartManifest(projectRoot, taskId))?.head;
  if (!startHead) return { reason: 'START_HEAD_UNAVAILABLE' };
  const directory = frameDirectory(projectRoot, sessionId), frame = await readFrame(directory);
  if (taskId && frame && (fromManifest || frame.taskId) && (frame.taskId !== taskId || frame.sessionId !== sessionId))
    return { reason: 'FRAME_SCOPE_MISMATCH' };
  const retained = frame?.schemaVersion === 3 && Array.isArray(frame.guidance) && Array.isArray(frame.scenarios)
    && Array.isArray(frame.reviewOnlyScenarios) ? frame.reviewOnlyScenarios : [];
  const deferredScenarios = retained.filter(item => item.reviewOrigin === 'DEFERRED_SOURCE_SCENARIO').length;
  const counterexamples = retained.length - deferredScenarios;
  const entries = frame?.startHead === startHead && Array.isArray(frame.scenarios) && Array.isArray(frame.guidance)
    ? await reviewFrameEntries(directory, frame, { taskId, sessionId }) : null;
  const carriedEntries = entries?.carriedEntries ?? 0;
  if (frame?.startHead === startHead && frame.status === 'unavailable' && !retained.length && !carriedEntries)
    return { reason: frame.reason ?? 'FRAME_NOT_READY', preparationIncomplete: true };
  if (!frameReady(frame) && !retained.length && !carriedEntries) return { reason: 'FRAME_NOT_READY' };
  if (frame.startHead !== startHead) return { reason: 'START_HEAD_MISMATCH' };
  const checks = (frame.checks ?? []).filter(check => /^[a-f0-9]{64}$/u.test(check?.source?.sha256 ?? ''))
    .map(check => ({ ...check, sourceFile: path.join(directory, 'sources', check.source.sha256) }));
  const originalContext = (frame.originalContext || entries?.sources.length) && { ...frame.originalContext,
    sources: await Promise.all((entries?.sources ?? []).map(async source => {
      if (!/^[a-f0-9]{64}$/u.test(source.sha256 ?? '')) return { ...source, unavailable: true };
      const file = path.join(directory, 'sources', source.sha256);
      const bytes = await fs.readFile(file).catch(() => null);
      return bytes && sha256(bytes) === source.sha256 ? { ...source, sourceFile: file } : { ...source, unavailable: true };
    })) };
  return { ...(frame.guidance.length || entries.scenarios.length || entries.entryChecks.length || retained.length
    ? { basis: { guidance: frame.guidance, scenarios: [...entries.scenarios, ...entries.entryChecks, ...retained],
      ...(originalContext ? { originalContext } : {}) } } : { reason: 'NO_FRAME_ITEMS' }),
  ...(frame.status === 'unavailable' ? { preparationIncomplete: true } : {}),
  preparation: { status: frame.status, reason: frame.reason, counterexampleAuditVersion: frame.counterexampleAuditVersion ?? 0,
    ...(counterexamples ? { retainedCounterexamples: counterexamples } : {}),
    ...(deferredScenarios ? { retainedDeferredScenarios: deferredScenarios } : {}),
    ...(carriedEntries ? { carriedEntries } : {}) },
  ...(checks.length ? { checks } : {}) };
}

export const FRAME_REVIEW_INSTRUCTIONS = `Requirement frame (basis part requirement-frame): guidance items G*, behavior scenarios S*, and review-only scenarios C* from independent counterexamples and source-backed selector deferrals. The program prepared them from task-start code and checked their evidence and user-message quotes. Derive obligations from the original user messages.
Give the frame items dispositions at TASK_COMPLETE. If a scenario is missing evidence, first revisit its original input and the decisive current branch. Save the supported result, or retain UNVERIFIED when those sources still cannot settle the scenario. For a stage or findings-only review, handle the obligations assigned to that scope and leave the final frame dispositions for the task-completion review.
E* binds a delivered check to an original entry. Each item needs its own disposition and exact current-entry evidence. For ORIGINAL_DIRECT_CALL, check the original input and an input on which the requested rule changes the expected result. Trace both results through the same named entry under the default and applicable active configurations. A preservation scenario at this entry covers its given, leaving the changed behavior for this separate check. For ORIGINAL_SOURCE_ENTRY, trace the applicable input through the named declaration and the reachable caller when one is supplied, including the caller-visible result. The original call locates the behavior to check. For ORIGINAL_DEPENDENCY_SETUP, read the frozen test via originalContext.sources and cite its setup and call lines with the current entry. Keep the original substitutes. Trace operation success before any fields the request changes. An example with an added replacement cannot settle this case. When setup or effects are uncertain, use UNVERIFIED.
Review each C* against the actual current code under its original entry and given. A scenario for the same entry with a different dependency outcome leaves this case open. A caller-owned no-effect requirement must be traced under its original successful substitute even when the repaired real callee now rejects. Establish ownership from the original request and source, or explain source-backed inapplicability. Missing authority or evidence remains UNVERIFIED. C* are available during review regardless of the number of scenarios in the host brief.
Derive the requested entry points and observable effects from the original messages and current source before judging the frame. A proposed placement, a lower-helper test or an isolated pass does not authorize changing a caller's setup or prove its side-effect guarantee. Resolve each item against its own input, actual dependency outcome and observable effect; explain uncertainty locally rather than assuming the frame is correct.
When the original request limits a returned value to one input, operation, or channel, trace the current assignment for that case and the neighboring case. A new branch can still change an unrelated field. Cite the controlling expression or delegated return for a checked outcome.
When a requested action failure preserves the old outcome, compare the fields returned to the caller. Keep the prior status, category and other machine-readable fields outside the explicit change to failure details. The frame's originalContext carries program-prepared task-start source and frozen sourceFile navigation, including test setup and assertions. A scenario's given is still a hypothesis. Judge the actual code under the original setting; rejecting a rewritten fixture does not retire the original caller contract. One obsolete assertion does not retire later assertions, and the user's silence about an existing observable field does not authorize changing it.
For an original case affected by a request, trace each asserted field through the same input, including assertions after the first failing one. Verify the requested changes against the original requirements and the other fields against the task-start assertions.
For a source-backed scenario with entryPoint and evidence, check that exact public entry under its stated input, prior state and active configuration. The task-start citation explains the original domain/ownership, not proof that the current implementation satisfies the requested rule. Trace the current decision and observable effect; do not substitute the success of a different private route or a test run under default configuration.
When a current change routes around an existing public predicate, examine the predicate directly under the active configuration as well as the changed caller. An unchanged default-mode assertion cannot prove a distinct or exempt predicate contract. Use the actual user/source scope and explicit configurations before approving separation of the rule.
When the named entry gains a side effect, inspect applicable inputBoundaryCases in the original context. Reuse the task-start assertion and input, then trace the current entry with an ordinary successful result from any dependency it can reach. Verify that old fallback data cannot become a new outward effect unless the original request authorizes it.
Review each earlier delivered preservation case with its own original input and dependency outcome, even when a newer scenario covers changed behavior at the same entry. Use any explicit user change to decide whether the earlier behavior is still required.
For synchronization, check the existing public dependency supplying a response with authoritative values that differ from stale state. Trace both a set and a clearing response where supported, including the path with only the existing provider mocked. Establish which response owns the field and whether a later read, absent stub or stale fallback discards the update. Verify preserved fields independently from the synchronized ones.
When supported dependencySetupCases are present, inspect the caller with its original substitute alone. Trace the operation's success before checking potentially changed field values. If another dependency has become mandatory, use the original requirement and original response shape to determine whether that caller was allowed to fail. A scenario that sets up both providers cannot settle this question.
Trace configuration from the actual public request/event to its writer and the shared rule consuming it. Exercise supported optional parameters both present and absent; a call existing in a source file does not prove its guarded branch is reached. Verify rejection before the first effect. Read the actual generated proposal and current code; the task-start frame did not review that later proposal. Reconsider unsupported preservation assumptions against the original request instead of treating old code order as authority.
Keep the original dependency substitutes, success/failure outcomes and input boundary fixed while checking the current code. If edited tests substitute a shared method or change module state, verify that cleanup restores the actual entry before another case uses it. Clearing mock history or calling a reference captured before the substitution does not exercise that entry. Passing after replacing a mock is not evidence for the original contract. Read the original setup and each assertion, distinguish superseded expectations from still-valid effects, then trace the current entry to its first observable effect and final consumer. If whole-suite and isolated results disagree, establish the setup/cleanup cause; a suspected leaked mock alone cannot close the item.
For a caller-owned no-effect guarantee, trace the original success-returning substitute to the first effect even if the repaired real callee cannot return success for that input. A changed assertion does not authorize changing the dependency outcome. A frame scenario that assumes an unmocked callee cannot by itself close the original substituted caller path. Check that path separately through the original requirement, or retain UNVERIFIED; do not use a real-callee-only trace as proof of the caller guarantee.
Record each frame item once in finish_stop_review.frameDispositions. For a long frame you can submit a batch, then send the missing items named by the tool. If original-entry evidence is rejected, update only the named items. Submit an existing decision again only to revise it.
Each entry uses one of these dispositions:
- CHECKED: explain the current-code trace. For each scenario with entryPoint, identify its current declaration and read the decisive branch of that exact entry. Use the declaration supplied in this review or source_read it when absent. Attach citeIds or citations [{path,start,end}] for the controlling lines you read. The program binds an unambiguous declaration it supplied or you read. In contractAssessment submit applicability and trace. Trace the frame's original given and when to the observable result at this entry, following any delegation. The item ID binds the original entryPoint and given.
- Where compareRequestedOutcome is true, an APPLICABLE CHECKED verdict also needs contractAssessment.comparison with one distinguishing input and the actual defaultOutcome and requestedOutcome at this exact entry as scalar JSON values. Use the same input in both settings. When this entry gives the same answer where the request requires a difference, save a deviation backed by the original scope and current branch. An explicit original scope exclusion can support NOT_APPLICABLE. For ORIGINAL_DIRECT_CALL, cite the original user or project passage that names the entry or its file and explicitly limits its scope. A preservation scenario only establishes its stated configuration. If the changed result is missing at the named entry, save and link the deviation even if the alternate caller succeeds.
- Use NOT_APPLICABLE only when an original user message or immutable task-start source actually excludes this case from the change. Read and cite that authority as well as the current entry. A candidate-authored plan, a passing private route or passing rewritten tests cannot exempt the original entry. A contradiction at this entry belongs in the normal original-checklist deviation or finding with the original authority. When this entry or its original setup cannot be decided, use UNVERIFIED.
- DEVIATION: it does not hold, and you saved a proved deviation for the corresponding original requirement (checklist object or submit_finding). Give that objectId.
- UNVERIFIED: evidence is insufficient to establish applicability or the current result within budget. Give a short reason. Source-proved inapplicability is CHECKED/NOT_APPLICABLE, not uncertainty. An incomplete advisory preparation does not by itself make an actual delivery contract unverified.
A frame item alone is never a deviation; a DEVIATION disposition needs a proved deviation saved through the normal tools. Check scenarios of kind requirement first, then guidance whose contractCell is transport_integration, branch_matrix, error_result or values_defaults.`;

export const proposedCheckInstructions = (checks, deviationOnly) => `Proposed checks (basis part proposed-checks): before this candidate existed, program-run proposers read the task-start project documents, and a selector kept these checks K*. Each binds exact lines of a task-start document copy, readable at its sourceFile. The program adds them to the checklist after set_original_checklist unless you created the identical item; do not recreate them in other words. review_checklist marks each one with proposedCheck. The cited lines govern, not the proposed text: when they do not state a binding obligation, or the user messages do not activate it, the check is not a deviation.
${deviationOnly
    ? 'Before finishing, give every K item exactly one entry in finish_stop_review.frameDispositions: CHECKED with a reason when it holds or does not apply; DEVIATION with the objectId of its saved checklist deviation; UNVERIFIED with a reason when you cannot establish it.'
    : 'Give every K item a verdict like any other checklist item. An item marked proposalOnly can receive NOT_APPLICABLE when its original document and original task scope show that the proposed duty does not apply. Attach the frozen proposal range and the original user or task-material range that establishes scope. Keep UNVERIFIED when applicability or fulfillment is uncertain. An independently extracted original duty cannot be excluded this way; a K item alone is never a deviation.'}
${JSON.stringify(checks.map(({ id, metricId, text, verificationTarget, applicability, activation, source, sourceFile }) => ({ id, metricId, text, verificationTarget,
    ...(applicability ? { applicability } : {}), activation, path: source.path, startLine: source.startLine, endLine: source.endLine, sourceFile })))}`;

const comparisonOutcome = { anyOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'null' }, { type: 'string', maxLength: 64 }] };
const assessment = object({ applicability: { enum: ['APPLICABLE', 'NOT_APPLICABLE'] }, trace: textSchema });
const assessmentSchema = { ...assessment, properties: {
  ...assessment.properties,
  comparison: object({
    input: { type: 'string', minLength: 1 }, defaultOutcome: comparisonOutcome, requestedOutcome: comparisonOutcome,
  }),
  dependencyEffect: { enum: ['REACHED', 'NOT_REACHED'],
    description: 'For an applicable original caller with an explicit no-effect requirement, whether the frozen dependency result reaches that effect.' },
  existingProviderResult: { enum: ['APPLIED', 'DISCARDED', 'OUTSIDE_EXISTING_CONTRACT'],
    description: 'For a linked requirement, the effect when only the task-start provider returns supported values that differ from stale state.' },
} };

export function requestedOutcomeProblem(scenario, assessment) {
  if (!scenario.compareRequestedOutcome || assessment?.applicability !== 'APPLICABLE') return null;
  const comparison = assessment.comparison;
  if (typeof comparison?.input !== 'string' || !comparison.input.trim()
    || !Object.hasOwn(comparison, 'defaultOutcome') || !Object.hasOwn(comparison, 'requestedOutcome'))
    return 'Supply comparison with a distinguishing input and the actual defaultOutcome and requestedOutcome at this same entry.';
  return comparison.defaultOutcome === comparison.requestedOutcome
    ? 'Both outcomes at this entry are the same. If this input falls under the requested change, use submit_review to save a DEVIATION on the applicable original requirement and link the saved item here. If the original request excludes this input at this entry, cite that authority. Keep the same entry when correcting the assessment.'
    : null;
}

const dispositionSchemaFor = contractAssessment => array({
  type: 'object', additionalProperties: false, required: ['id', 'disposition'],
  properties: {
    id: { type: 'string' }, disposition: { enum: ['CHECKED', 'DEVIATION', 'UNVERIFIED'] },
    citeIds: array({ type: 'string' }), citations: STOP_CITATIONS_SCHEMA, objectId: { type: 'string' }, reason: { type: 'string' },
    contractAssessment,
  },
});
// Older callers may still include matching immutable references.
const dispositionSchema = dispositionSchemaFor({ ...assessmentSchema, properties: {
  ...assessmentSchema.properties, entryPoint: scenarioSchema.properties.entryPoint, given: textSchema,
} });
// Let the finish tool return its specific repair error even for ill-typed dispositions.
export const FRAME_DISPOSITIONS_WIRE = { anyOf: [dispositionSchemaFor(assessmentSchema), {}] };

export function countFrameDispositions(frame, dispositions, citations, hasDeviation, diagnostic = {}) {
  const checks = frame.checks ?? [];
  const remaining = new Set([...frame.guidance, ...frame.scenarios, ...checks].map(item => item.id));
  const reject = reason => { diagnostic.reason = reason; return null; };
  const issues = validateJsonSchema(dispositions, dispositionSchema);
  if (issues.length) return reject(`${issues[0].pointer} ${issues[0].message}`);
  if (dispositions.length !== remaining.size)
    return reject(`Expected exactly these frame IDs: ${[...remaining].join(', ')}. Received ${dispositions.length} entries.`);
  const coverage = { status: 'used', reason: null, total: remaining.size, checked: 0, deviation: 0, unverified: 0, items: [] };
  const conflicts = new Map();
  for (const { id, disposition, objectId, reason, contractAssessment } of dispositions) {
    const scenario = frame.scenarios.find(item => item.id === id);
    if (!remaining.delete(id)) return reject(`Unknown or repeated frame ID ${id}.`);
    let problem;
    if (disposition === 'DEVIATION' && !hasDeviation(objectId)) problem = `${id} has no saved deviation for objectId ${objectId}.`;
    if (disposition === 'UNVERIFIED' && !reason?.trim()) problem = `${id} needs a nonempty UNVERIFIED reason.`;
    if (disposition === 'CHECKED' && !reason?.trim()) problem = `${id} needs a substantive CHECKED reason.`;
    else if (disposition === 'CHECKED' && scenario?.entryPoint) {
      if (!contractAssessment?.trace.trim()) {
        problem = `${id} needs contractAssessment with applicability and a current-source trace or a source-backed NOT_APPLICABLE explanation.`;
      } else {
        const { entryPoint, given } = contractAssessment;
        const mismatched = [];
        if (entryPoint && (entryPoint.path !== scenario.entryPoint.path || entryPoint.symbol !== scenario.entryPoint.symbol)) mismatched.push('entryPoint');
        if (given !== undefined && given !== scenario.given) mismatched.push('given');
        if (mismatched.length) problem = `${id} echoes a different ${mismatched.join(' and ')}. Recheck the original scenario, then submit only applicability and trace for this ID.`;
      }
    }
    if (problem) {
      conflicts.set(id, problem);
      continue;
    }
    const evidence = citations(id);
    coverage[disposition.toLowerCase()]++;
    coverage.items.push({ id, type: frame.guidance.some(item => item.id === id) ? 'FRAME_GUIDANCE'
      : checks.some(item => item.id === id) ? 'FRAME_CHECK' : 'FRAME_SCENARIO', disposition,
      ...(reason ? { reason } : {}), ...(objectId ? { objectId } : {}),
      ...(scenario?.entryPoint ? { entryPoint: structuredClone(scenario.entryPoint) } : {}),
      ...(scenario?.reviewOrigin === 'ORIGINAL_DEPENDENCY_SETUP'
        ? { reviewOrigin: scenario.reviewOrigin, originalTest: structuredClone(scenario.originalTest) } : {}),
      ...(scenario?.reviewOrigin === 'ORIGINAL_SOURCE_ENTRY' ? { reviewOrigin: scenario.reviewOrigin,
        ...(scenario.originalCaller ? { originalCaller: structuredClone(scenario.originalCaller) } : {}) } : {}),
      ...(contractAssessment ? { contractAssessment: { ...contractAssessment, ...(scenario?.entryPoint
        ? { entryPoint: structuredClone(scenario.entryPoint), given: scenario.given } : {}) } } : {}),
      ...(evidence?.length ? { citeIds: evidence.map(item => item.citeId),
        evidence: evidence.map(({ path, start, end, sha256, programPreloaded }) =>
          ({ path, start, end, sha256, ...(programPreloaded ? { programPreloaded } : {}) })) } : {}) });
  }
  if (!conflicts.size) return coverage;
  diagnostic.invalidIds = [...conflicts.keys()];
  return reject([...conflicts.values()].join('\n') + '\nUse UNVERIFIED if evidence is insufficient.');
}

const reproduction = {
  zh: `处理上面每个偏差时：
1. 先用一个最小的公开检查复现它（现有测试、命令，或放在系统临时目录、用完即删的临时脚本），确认它确实失败。
2. 修改后再运行同一个检查，确认通过；再运行一个相邻的已有行为检查，确认原有行为没有被破坏。
3. 如果无法复现，说明原因，不要为了通过评审而改动无关代码。`,
  en: `For each deviation above:
1. First reproduce it with a minimal public check (an existing test, a command, or a throwaway script in the system temp directory that you delete afterwards) and confirm that it fails.
2. After the fix, rerun the same check and confirm that it passes; also run one nearby existing-behavior check to confirm that nothing else broke.
3. If you cannot reproduce it, explain why and do not change unrelated code just to pass the review.`,
};

export const frameReproduction = runtime => requirementFrameEnabled(runtime) && runtime.requirementFrame.review
  ? reproduction[resolveLocale(runtime.locale)] : undefined;
export const appendFrameReproduction = (feedback, appendix) => feedback && appendix ? `${feedback}\n\n${appendix}` : feedback;
