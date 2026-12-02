import path from 'node:path';
import { appendFrameReproduction, renderFrameBriefItem } from './requirement-frame.mjs';

const MAX_HINTS = 3;
const MAX_HINT_BYTES = 1024;
const oneLine = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const symbolsIn = text => text.match(/\b(?:[a-z][a-z\d]*(?:[A-Z][a-z\d]*)+|[A-Z][a-z\d]+(?:[A-Z][a-z\d]*)+|[A-Za-z][A-Za-z\d]*(?:_[A-Za-z\d]+)+)\b/gu) ?? [];
const sameRange = (left, right) => left.path === right.path
  && left.startLine <= right.endLine && right.startLine <= left.endLine;

/** Select from the same entries that render the task-start brief. */
export function addStopRepairBrief(deviations, { projectRoot, locale, frame, coverage, objects, citations, userMessages }) {
  if (!deviations.length) return deviations;

  const briefItems = [...(frame?.guidance ?? []), ...(frame?.scenarios ?? [])]
    .filter(item => /^G\d+$/u.test(item?.id) && typeof item.statement === 'string' && item.evidence?.length
      || /^S\d+$/u.test(item?.id) && ['requirement', 'preservation'].includes(item.kind))
    .map(item => ({ item, text: oneLine(renderFrameBriefItem(item, locale)) }))
    .filter(({ text }) => text && Buffer.byteLength(text) <= MAX_HINT_BYTES);
  const byId = new Map(objects.map(object => [object.objectId, object]));
  const fileKey = file => {
    const relative = path.isAbsolute(file) ? path.relative(projectRoot, file) : file;
    const key = relative.replaceAll('\\', '/');
    return process.platform === 'win32' ? key.toLowerCase() : key;
  };

  return deviations.map(deviation => {
    const object = byId.get(deviation.objectId);
    const ids = [deviation.objectId, deviation.objectId.replace(/^finding:/u, '')];
    const linkedIds = new Set((coverage?.items ?? []).filter(item => item.disposition === 'DEVIATION'
      && ids.includes(item.objectId)).map(item => item.id));
    const linked = [...(frame?.guidance ?? []), ...(frame?.scenarios ?? [])].filter(item => linkedIds.has(item.id));
    const anchors = citations.filter(citation => typeof citation.path === 'string' && citation.usedBy?.some(id => ids.includes(id)))
      .map(citation => ({ path: fileKey(citation.path), startLine: citation.start, endLine: citation.end }));
    anchors.push(...linked.flatMap(item => (item.evidence ?? []).map(range => ({ ...range, path: fileKey(range.path) }))));

    const original = object?.originalSource;
    const message = original?.kind === 'USER_MESSAGE' ? userMessages.find(user => user.ref === original.ref
      && user.sha256 === original.sha256) : null;
    const clause = oneLine(message?.text.split(/\r?\n/u).slice(original.start - 1, original.end).join(' '));
    const description = oneLine(object?.description);
    const topic = oneLine([deviation.result.reason, description, clause, ...linked.flatMap(item =>
      [item.statement, item.entryPoint?.symbol, item.given, item.when, item.then])].filter(Boolean).join(' '));
    const topicWords = new Set(topic.split(/[^\p{L}\p{N}_$]+/u));
    const hints = [];
    for (const { item, text } of briefItems) {
      const quote = oneLine(item.quote);
      const exactClause = quote.length >= 16 && (clause.includes(quote) || description.includes(quote));
      const exactEntry = item.entryPoint?.symbol && topicWords.has(item.entryPoint.symbol);
      const citedLocation = item.evidence?.some(range => {
        const source = { ...range, path: fileKey(range.path) };
        return anchors.some(anchor => sameRange(source, anchor));
      });
      const exactSymbol = symbolsIn([item.statement, item.given, item.when, item.then].filter(Boolean).join(' '))
        .some(symbol => topicWords.has(symbol));
      const directlyLinked = linkedIds.has(item.id);
      if (!directlyLinked && !exactClause && !(citedLocation && (exactEntry || (item.statement && exactSymbol)))) continue;
      const priority = (directlyLinked ? 16 : 0) + (exactClause ? 8 : 0)
        + (exactEntry ? 4 : 0) + (citedLocation ? 2 : 0) + (exactSymbol ? 1 : 0);
      hints.push({ id: item.id, text, priority });
    }
    hints.sort((left, right) => right.priority - left.priority);
    return { ...deviation, repairBrief: { locale, hints: hints.slice(0, MAX_HINTS) } };
  });
}

/** Render for the exact deviation subset that survived correction admission. */
export function appendStopRepairContext(feedback, reproduction, deviations = []) {
  const current = appendFrameReproduction(feedback, reproduction);
  const briefs = deviations.flatMap(deviation => deviation.repairBrief ? [deviation.repairBrief] : []);
  if (!current || !briefs.length) return current;
  const zh = String(briefs[0].locale).startsWith('zh');
  const reread = zh
    ? '修复前，请先回读与本次偏差对应的原始用户需求和适用的项目规则。'
    : 'Before making changes, reread the original user requirements and applicable project rules for these deviations.';
  const productionRepair = deviations.some(deviation => deviation.objectId.startsWith('M16:'))
    ? [zh
      ? '按交接中已确认的输入和依赖返回值重现偏差。若问题发生在生产调用链，请修改拥有该行为的生产入口，并用相同输入、相同替身返回值和相同断言复核修复。测试改动用于补充对生产修复的验证。'
      : 'Reproduce the confirmed input and dependency result from the handoff. Correct the production entry point that owns the effect. Recheck it with the same input, shared substitute result and assertion. Use test changes to demonstrate the production fix.']
    : [];
  const ranked = briefs.flatMap(brief => brief.hints).sort((left, right) => right.priority - left.priority);
  const seen = new Set();
  const hints = [];
  for (const hint of ranked) {
    if (seen.has(hint.text)) continue;
    seen.add(hint.text);
    hints.push(hint.text.startsWith('- ') ? hint.text : '- ' + hint.text);
    if (hints.length === MAX_HINTS) break;
  }
  if (!hints.length) return [current, reread, ...productionRepair].join('\n\n');
  const intro = zh
    ? '原简报中的相关线索来自任务起始版本。请用当前源码逐条核实其适用性，并以原始需求为依据。'
    : 'These related hints come from the task-start brief. Verify each against the current source and use the original requirements to decide what applies.';
  return [current, [reread, ...productionRepair, intro, ...hints].join('\n')].join('\n\n');
}
