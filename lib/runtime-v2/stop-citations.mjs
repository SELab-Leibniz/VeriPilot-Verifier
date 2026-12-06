import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from './utils.mjs';
import { covers } from '../review-task/evidence-utils.mjs';
import { locateCallableMemberAssignments, scanSemanticSource } from '../semantic-graph-syntax.mjs';

// Validate attachment contents inside the item tool, so a malformed range can
// use the same bounded repair/downgrade path as a missing file or stale hash.
export const STOP_CITATIONS_SCHEMA = { description: 'Evidence attachments: an array of {path,start,end}. Required only for deviations; validated per item with one repair opportunity.' };
export const STOP_CITE_IDS_SCHEMA = { description: 'Array of legacy citation IDs or path/range strings; prefer citations: [{path,start,end}].' };

const invalid = message => Object.assign(new Error(message), { code: 'TASK_CITATION_INVALID' });
const changed = () => Object.assign(new Error('Cited evidence changed during this review.'), { code: 'BASELINE_INPUT_CHANGED' });
const version = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const semanticSource = /\.(?:[cm]?[jt]s|[jt]sx|ets)$/iu;

/** Bind references to current bytes without claiming the reviewer read them. */
export async function resolveStopCitations(ctx, { citeIds = [], citations = [] }, projectRoot, { attachment = false, allowedFiles = [] } = {}) {
  if (!Array.isArray(citeIds) || !Array.isArray(citations)) throw invalid('Use an array of {path,start,end} attachments.');
  const references = citeIds.map(id => {
    const known = ctx.evidence.lookupCitation?.(id) ?? ctx.evidence.registry.get(id);
    if (known) return known;
    const match = /^(.*?)(?:#L|:)([1-9]\d*)(?:-(?:L)?([1-9]\d*))?$/u.exec(id);
    if (!match) throw invalid(`Unknown citation ${id}. Use an issued ID, path#Lstart-Lend, or citations with path/start/end.`);
    return { path: match[1], start: Number(match[2]), end: Number(match[3] ?? match[2]) };
  }).concat(citations);
  const resolved = [];
  for (const ref of references) {
    ctx.active();
    if (!ref || typeof ref.path !== 'string' || !ref.path || ref.path.includes('\0')) throw invalid('Use citations: [{path,start,end}].');
    const requested = path.resolve(projectRoot, ref.path);
    let real, before, after, bytes;
    try {
      real = await fs.realpath(requested);
      const relative = path.relative(projectRoot, real);
      if ((relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) && !allowedFiles.includes(real))
        throw invalid(`Citation is outside the allowed project files: ${ref.path}`);
      before = await fs.stat(real, { bigint: true });
      if (!before.isFile()) throw invalid(`Citation is not a regular file: ${ref.path}`);
      bytes = await fs.readFile(real);
      after = await fs.stat(real, { bigint: true });
    } catch (error) { if (error.code === 'TASK_CITATION_INVALID') throw error; throw invalid(`Cannot read cited file: ${ref.path}`); }
    ctx.active();
    const stale = () => attachment ? invalid('The cited file no longer matches this review snapshot.') : changed();
    if (version(before) !== version(after) || await fs.realpath(requested).catch(() => null) !== real) throw stale();
    const hash = sha256(bytes), lines = bytes.toString('utf8').split('\n').length;
    if (!Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) || ref.start < 1 || ref.end < ref.start || ref.end > lines)
      throw invalid(`Citation range is outside ${ref.path} (1-${lines}).`);
    if (ref.sha256 !== undefined && (typeof ref.sha256 !== 'string' || ref.sha256.toLowerCase() !== hash)) throw invalid(`Citation content hash does not match ${ref.path}.`);
    const attachmentSnapshot = ctx.evidence.attachmentSnapshot ??= new Map();
    const captured = ctx.evidence.snapshot.get(real) ?? attachmentSnapshot.get(real);
    if (captured && captured.sha256 !== hash || ctx.evidence.resolutions.has(requested) && ctx.evidence.resolutions.get(requested) !== real)
      throw stale();
    if (attachment) attachmentSnapshot.set(real, { sha256: hash, lines, bytes: bytes.length });
    else { ctx.evidence.resolutions.set(requested, real); ctx.evidence.snapshot.set(real, { sha256: hash, lines, bytes: bytes.length }); }
    const byteSpan = ref.rangeKind === 'bytes' || !ref.rangeKind && (ref.byteStart !== undefined || ref.byteEnd !== undefined);
    if (byteSpan) {
      if (!Number.isSafeInteger(ref.byteStart) || !Number.isSafeInteger(ref.byteEnd) || ref.byteStart < 0 || ref.byteEnd <= ref.byteStart || ref.byteEnd > bytes.length)
        throw invalid('Invalid half-open original byte citation.');
      const first = 1 + bytes.subarray(0, ref.byteStart).reduce((n, b) => n + Number(b === 10), 0);
      const last = first + bytes.subarray(ref.byteStart, ref.byteEnd - 1).reduce((n, b) => n + Number(b === 10), 0);
      if (first !== ref.start || last !== ref.end) throw invalid('The byte citation and its named original lines disagree.');
    }
    resolved.push({ ...ref, path: real, sha256: hash,
      ...(byteSpan ? { rangeKind: 'bytes', excerptSha256: sha256(bytes.subarray(ref.byteStart, ref.byteEnd)) } : {}),
      ...(attachment ? { attachment: true, requestedPath: requested, exactQuote: byteSpan ? bytes.subarray(ref.byteStart, ref.byteEnd).toString('utf8')
        : bytes.toString('utf8').split('\n').slice(ref.start - 1, ref.end).join('\n') } : {}),
      citeId: ref.citeId ?? `path-${sha256([real, hash, ref.start, ref.end, ...(byteSpan ? [ref.byteStart, ref.byteEnd] : [])]).slice(0, 24)}` });
  }
  return resolved;
}

async function namedEntryTarget(entry, projectRoot, isProgramOwned) {
  const target = path.resolve(projectRoot, entry.path);
  const real = await fs.realpath(target).catch(() => null);
  const relative = real && path.relative(projectRoot, real);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || isProgramOwned(real))
    throw invalid('The original entry path is unavailable on the current candidate.');
  return { target, real, relative };
}

function namedDeclarationLines(source, relative, symbol) {
  const name = symbol.trim().replace(/\(.*$/u, '');
  if (semanticSource.test(relative)) {
    const declarations = scanSemanticSource(source, relative).symbols
      .filter(({ item }) => item.qualified === name || item.symbol === name).map(({ item }) => item.line);
    if (declarations.length) return declarations;
    const assignments = locateCallableMemberAssignments(source, name);
    return assignments.length === 1 ? assignments : [];
  }
  const member = name.split(/[.:#]/u).at(-1);
  return source.split('\n').flatMap((line, index) => line.split(/[^\p{ID_Continue}$]+/u).includes(member) ? [index + 1] : []);
}

export function originalEntryDeclared(source, relative, symbol) {
  return !semanticSource.test(relative) || namedDeclarationLines(source, relative, symbol).length > 0;
}

/** Prepare the current declaration to show at the start of this review. */
export async function prepareNamedEntryEvidence(entry, projectRoot, isProgramOwned, signal) {
  try {
    const { real, relative } = await namedEntryTarget(entry, projectRoot, isProgramOwned);
    const before = await fs.stat(real, { bigint: true });
    if (!before.isFile() || before.size > 2n * 1024n * 1024n) return null;
    const bytes = await fs.readFile(real, { signal });
    if (version(before) !== version(await fs.stat(real, { bigint: true }))) return null;
    const source = bytes.toString('utf8');
    if (!Buffer.from(source).equals(bytes)) return null;
    const declarations = [...new Set(namedDeclarationLines(source, relative, entry.symbol))];
    if (declarations.length !== 1) return null;
    const [line] = declarations;
    const excerpt = source.split(/\r?\n/u).slice(line - 1, line + 7)
      .map((text, index) => (line + index) + ': ' + text).join('\n');
    if (Buffer.byteLength(excerpt) > 2400) return null;
    return { path: real, entryPath: entry.path, symbol: entry.symbol, line, sha256: sha256(bytes), excerpt };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Bind a named entry to an acknowledged read or to a declaration shown by the program. */
export async function resolveNamedEntryEvidence(ctx, entry, submission, projectRoot, isProgramOwned, prepared = null,
  authorizeRemoved = null) {
  const { target, real, relative } = await namedEntryTarget(entry, projectRoot, isProgramOwned);

  const refs = await resolveStopCitations(ctx, submission, projectRoot, { attachment: true });
  const acknowledged = refs.filter(ref => covers(ctx.evidence.reads, ref.path, ref.start, ref.end));
  const explicitEntry = acknowledged.filter(ref => ref.path === real);
  const location = entry.path + (prepared?.line ? ':' + prepared.line : '');
  const wrongEntry = refs.length > 0 && explicitEntry.length === 0;
  const wrongEntryMessage = 'Read and cite the exact current entry path ' + location + ' for ' + entry.symbol
    + '. Trace this entry under this item’s input and configuration, then resubmit it with the current declaration and relevant branches.';
  if (wrongEntry && !authorizeRemoved) throw invalid(wrongEntryMessage);

  const reads = ctx.evidence.reads.filter(range => range.path === real);
  const noCurrentRead = !reads.length && !prepared;
  const readEntryMessage = 'Read the current entry with source_read at ' + entry.path + '.';
  if (noCurrentRead && !authorizeRemoved) throw invalid(readEntryMessage);
  const bytes = await fs.readFile(real).catch(() => { throw invalid('Cannot read the current entry: ' + entry.path); });
  const hash = sha256(bytes);
  if (reads.length && ctx.evidence.snapshot.get(real)?.sha256 !== hash) throw invalid('The entry changed after the cited read.');

  const source = bytes.toString('utf8');
  const declarations = namedDeclarationLines(source, relative, entry.symbol);
  const lineCount = source.split('\n').length;
  if (!declarations.length && semanticSource.test(relative) && authorizeRemoved
    && !locateCallableMemberAssignments(source, entry.symbol).length) {
    const authority = authorizeRemoved(acknowledged);
    const wholeFileRead = covers(reads, real, 1, lineCount);
    if (!authority || wrongEntry || !wholeFileRead && !(authority.privateHelper && explicitEntry.length)) {
      throw invalid('The current file has no declaration for ' + entry.symbol + '. For an authorized removal, cite the original user scope '
        + 'and the current caller or replacement path, and explain the original caller’s result. For a removed private method, also cite its '
        + 'frozen task-start declaration. Other removals require a complete read of the current file.');
    }
    if (explicitEntry.some(ref => ref.start === 1 && ref.end === lineCount)) return acknowledged;
    const [attachment] = await resolveStopCitations(ctx, { citations: [{ path: target, start: 1, end: lineCount, sha256: hash }] },
      projectRoot, { attachment: true });
    return [...acknowledged, { ...attachment, ...(wholeFileRead ? {} : { programPreloaded: true }) }];
  }
  if (wrongEntry) throw invalid(wrongEntryMessage);
  if (noCurrentRead) throw invalid(readEntryMessage);
  const contains = (range, line) => range.start <= line && line <= range.end;
  if (explicitEntry.some(ref => declarations.some(line => contains(ref, line)))) return acknowledged;

  // Attach an already acknowledged declaration when the final submission omitted it.
  // Preserve any explicit branch evidence and reject wholly different entry paths above.
  const known = [...new Set(declarations)].filter(line => reads.some(range => contains(range, line)));
  const supplied = prepared?.path === real && prepared.entryPath === entry.path && prepared.symbol === entry.symbol
    && prepared.sha256 === hash && declarations.length === 1 && declarations[0] === prepared.line;
  const line = known.length === 1 ? known[0] : supplied ? prepared.line : null;
  if (line) {
    const [attachment] = await resolveStopCitations(ctx, { citations: [{ path: target, start: line, end: line, sha256: hash }] },
      projectRoot, { attachment: true });
    return [...acknowledged, { ...attachment, ...(known.length === 0 ? { programPreloaded: true } : {}) }];
  }
  throw invalid('Read and cite the declaration of ' + entry.symbol + ' at ' + entry.path + ', then trace its own result.');
}

/** Recheck the same bytes and path binding immediately before publication. */
export async function stopAttachmentCurrent(ref) {
  if (!ref.attachment) return true;
  try {
    return await fs.realpath(ref.requestedPath ?? ref.path) === ref.path
      && sha256(await fs.readFile(ref.path)) === (ref.contentHash ?? ref.sha256);
  } catch { return false; }
}

/** Local degradation at a publication boundary; basis/lifecycle guards stay separate. */
export async function recheckStopAttachments(handle) {
  if (!handle?.reviewEvidence?.citationAttachments) return [];
  const result = handle.result, refs = handle.sourceCitations ?? [];
  const bad = new Set();
  for (const ref of refs) if (!await stopAttachmentCurrent(ref)) for (const owner of ref.usedBy ?? []) bad.add(owner);
  const changed = [], reason = 'The evidence attachment changed or disappeared before publication.';
  const issue = id => { const row = { id, type: 'CITATION', reason }; changed.push(row); return row; };
  for (const row of result.metricObjectJudgements ?? []) if (row.judgement === 'DEVIATION' && bad.has(row.objectId)) {
    Object.assign(row, { judgement: 'UNVERIFIED', reason, evidence: [], citationFailure: true });
    issue(row.objectId).objectId = row.objectId;
  }
  for (const file of result.fileAssessments ?? []) if (file.status === 'DEVIATION' && bad.has(file.path)) {
    Object.assign(file, { status: 'UNVERIFIED', reason, evidence: [], citationFailure: true }); issue('file:' + file.path);
  }
  result.findings = (result.findings ?? []).filter(finding => {
    if (!bad.has(finding.deviationKey)) return true; issue('finding:' + finding.deviationKey); return false;
  });
  for (const entry of result.frameCoverage?.items ?? []) if (entry.disposition === 'CHECKED' && bad.has('frame:' + entry.id)) {
    Object.assign(entry, { disposition: 'UNVERIFIED', reason, citeIds: [], evidence: [] });
    issue(entry.id).type = entry.type;
  }
  if (!changed.length) return [];
  for (const row of handle.followUps ?? []) if (bad.has(row.objectId)) Object.assign(row, { judgement: 'UNVERIFIED', reason, evidence: [], citationFailure: true });
  for (const entry of result.frameCoverage?.items ?? []) if (entry.disposition === 'DEVIATION' && bad.has(entry.objectId))
    Object.assign(entry, { disposition: 'UNVERIFIED', reason });
  for (const entry of result.regressionCheck?.cases ?? []) if (entry.verdict === 'REGRESSION' && bad.has(entry.objectId))
    Object.assign(entry, { verdict: 'UNVERIFIED', reason });
  const related = [...(result.frameCoverage?.items ?? []).filter(item => item.disposition === 'UNVERIFIED'),
    ...(result.regressionCheck?.cases ?? []).filter(item => item.verdict === 'UNVERIFIED').map(item => ({ ...item, type: 'REGRESSION_CHECK' }))];
  if (result.frameCoverage?.items) for (const name of ['checked', 'deviation', 'unverified'])
    result.frameCoverage[name] = result.frameCoverage.items.filter(item => item.disposition.toLowerCase() === name).length;
  result.unverifiedItems = [...result.unverifiedItems ?? [], ...changed, ...related.map(({id,type,reason}) => ({id,type,reason}))]
    .filter((item, i, all) => all.findIndex(x => x.id === item.id) === i);
  const diagnostics = result.citationDiagnostics ??= { rejectedSubmissions: 0, correctedItems: 0, downgradedItems: 0, events: [] };
  diagnostics.downgradedItems += changed.length;
  diagnostics.events.push(...changed.map(item => ({ itemId: item.id, action: 'DOWNGRADED_BEFORE_PUBLICATION', reason })));
  if (result.reviewCoverage) {
    for (const item of result.reviewCoverage.items) if (bad.has(item.id) || changed.some(x => x.id === item.id) || related.some(x => x.id === item.id))
      Object.assign(item, { disposition: 'UNVERIFIED', unverified: true, reason });
    for (const item of changed) if (!result.reviewCoverage.items.some(x => x.id === item.id))
      result.reviewCoverage.items.push({ ...item, disposition: 'UNVERIFIED', unverified: true });
    result.reviewCoverage.total = result.reviewCoverage.items.length;
    result.reviewCoverage.unverified = result.reviewCoverage.items.filter(x => x.unverified).length;
    result.reviewCoverage.unverifiedRatio = result.reviewCoverage.total ? result.reviewCoverage.unverified / result.reviewCoverage.total : null;
  }
  refs.splice(0, refs.length, ...refs.filter(ref => !ref.usedBy?.some(owner => bad.has(owner))));
  handle.sourceCitations = refs;
  return changed;
}
