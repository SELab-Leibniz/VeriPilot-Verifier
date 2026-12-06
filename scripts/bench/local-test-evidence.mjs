import { stripVTControlCharacters } from 'node:util';
import { parseHypium } from './hypium-results.mjs';

function assertionLocations(compileOutput) {
  const locations = new Map();
  let current;
  for (const line of stripVTControlCharacters(compileOutput).split(/\r?\n/u)) {
    const assertion = /^\s*> hvigor ERROR: (Error in .+)$/u.exec(line);
    if (assertion) {
      if (!locations.has(assertion[1])) locations.set(assertion[1], []);
      current = locations.get(assertion[1]);
      continue;
    }
    if (!current) continue;
    const stack = /^\s*> hvigor ERROR:\s+at [^(]+\(([^()]+):([1-9]\d*):[1-9]\d*\)\s*$/u.exec(line);
    if (!stack) { current = undefined; continue; }
    const path = stack[1].replaceAll('\\', '/').replace(/^\.\//u, '');
    const sourceLine = Number(stack[2]);
    if (path.startsWith('/') || path.includes(':') || path.split('/').includes('..') || !Number.isSafeInteger(sourceLine)) continue;
    if (current.length < 8 && !current.some(item => item.path === path && item.line === sourceLine))
      current.push({ path, line: sourceLine });
  }
  return locations;
}

function runtimeDiagnostics(raw, freshReport, compileOutput) {
  const messages = [];
  let matchedLines = 0;
  const locations = freshReport ? assertionLocations(compileOutput) : new Map();
  if (freshReport) for (const [index, line] of raw.split(/\r?\n/u).entries()) {
    const marker = 'OHOS_REPORT_STATUS: stream=Error in ';
    const start = line.indexOf(marker);
    if (start < 0) continue;
    matchedLines++;
    if (messages.length >= 16) continue;
    const text = line.slice(start + 'OHOS_REPORT_STATUS: stream='.length);
    const sourceLocations = locations.get(stripVTControlCharacters(text).trimEnd());
    messages.push({ line: index + 1, text: text.slice(0, 800), truncated: text.length > 800,
      ...(sourceLocations?.length ? { sourceLocations } : {}) });
  }
  return { available: Boolean(freshReport), messages, matchedLines, truncated: matchedLines > messages.length,
    interpretation: 'Fresh original local runtime assertion messages only. Diagnostic text does not establish test identity, completion or score; use the parsed results separately. Line numbers refer to the supplied report; bench_check exposes its archived reportPath.' };
}

// These are original, public workspace tests, never the hidden test oracle.
export function localTestEvidence(raw, execution, { freshReport, compileOutput }) {
  const parsed = freshReport ? parseHypium(raw) : { statuses: {}, errors: [], finished: false };
  const completeRuntime = Boolean(freshReport && execution.outputComplete && !execution.interrupted
    && parsed.finished && !parsed.errors.length && /Finished :entry:.*@UnitTestArkTS/u.test(compileOutput));
  const counts = {};
  for (const status of Object.values(parsed.statuses)) counts[status] = (counts[status] ?? 0) + 1;
  const failures = Object.entries(parsed.statuses).filter(([, status]) => status !== 'PASS').map(([id, status]) => ({ id, status }));
  const diagnostics = runtimeDiagnostics(raw, freshReport, compileOutput);
  if (completeRuntime) for (const { text, sourceLocations } of diagnostics.messages) {
    if (!sourceLocations?.length) continue;
    const cases = failures.filter(({ id }) => text.startsWith('Error in ' + id.replace(/^[^:]+::[^:]+::/u, '') + ', '));
    if (cases.length === 1) (cases[0].observedFailureLocations ??= []).push(...sourceLocations);
  }
  return { freshReport, finished: parsed.finished, completeRuntime, statuses: parsed.statuses, counts,
    allObservedPassed: completeRuntime && Object.keys(parsed.statuses).length > 0 && Object.values(parsed.statuses).every(status => status === 'PASS'),
    failures, metadataErrors: parsed.errors, runtimeDiagnostics: diagnostics };
}

export function publicLocalTestEvidence(current, baseline) {
  const { statuses, ...summary } = current;
  if (!baseline) return { ...summary, baselineComparison: { available: false } };
  const comparable = baseline.completeRuntime === true && current.completeRuntime === true;
  return { ...summary, baselineComparison: { available: true, comparable,
    baselineCounts: baseline.counts, baselineFailures: baseline.failures,
    ...(comparable ? {
      regressions: Object.keys(baseline.statuses).filter(id => baseline.statuses[id] === 'PASS' && statuses[id] && statuses[id] !== 'PASS'),
      noLongerObserved: Object.keys(baseline.statuses).filter(id => !Object.hasOwn(statuses, id)),
      persistingFailures: current.failures.filter(({ id, status }) => baseline.statuses[id] === status).map(({ id }) => id),
      newFailures: current.failures.filter(({ id }) => !Object.hasOwn(baseline.statuses, id)).map(({ id }) => id),
    } : {}),
    interpretation: 'Observed original local tests only. Existing failures remain failures; matching a baseline is not proof of correctness.' } };
}
