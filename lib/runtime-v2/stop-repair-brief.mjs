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
    for (const { item, text: originalText } of briefItems) {
      const quote = oneLine(item.quote);
      const exactClause = quote.length >= 16 && (clause.includes(quote) || description.includes(quote));
      const exactEntry = item.entryPoint?.symbol && topic.includes(item.entryPoint.symbol);
      const citedRanges = (item.evidence ?? []).filter(range => {
        const source = { ...range, path: fileKey(range.path) };
        return anchors.some(anchor => sameRange(source, anchor));
      });
      const directlyLinked = linkedIds.has(item.id);
      if (!directlyLinked && !citedRanges.length) continue;
      const symbols = [...new Set([item.entryPoint?.symbol, ...symbolsIn(originalText)]
        .filter(symbol => symbol && (topicWords.has(symbol) || symbol === item.entryPoint?.symbol && exactEntry)))].slice(0, 3);
      // A location overlap supplies navigation. Repeating the whole historical
      // recommendation can change the control used by the current reproduction.
      const text = directlyLinked ? originalText : [item.id, ...symbols,
        ...citedRanges.map(range => `${range.path}:${range.startLine}-${range.endLine}`)].join(' · ');
      const priority = (directlyLinked ? 16 : 0) + (citedRanges.length ? 8 : 0)
        + (exactEntry ? 4 : 0) + (exactClause ? 2 : 0) + (symbols.length ? 1 : 0);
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
      ? '以本次偏差所引用的当前源码和复现条件为准。先按反馈中的原输入、原依赖返回值和原断言追到产生错误结果的生产路径。确认偏差后，先修复实际拥有该行为的生产入口，再用这组固定条件复核，并说明修改的入口和复核结果。原简报的测试建议仅用于补充独立的检查。如果当前源码已经能在同一组条件下阻止该结果，请引用对应的分支作为依据。'
      : 'Use the current evidence and reproduction conditions cited in this deviation. Trace the original input, shared dependency result and assertion to the production path that produces the wrong effect. Once confirmed, fix the production entry point that owns the effect first. Recheck those fixed conditions and report the entry point and result. Use historical testing suggestions for separate checks. If current source already prevents the effect under the same conditions, cite the branch that proves it.']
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
    ? '原简报中的相关线索来自任务起始版本。请用当前源码逐条核实其适用性，并按上文的复现条件处理本次偏差。'
    : 'These related hints come from the task-start brief. Verify each against the current source and use the reproduction conditions above for this deviation.';
  return [current, [reread, ...productionRepair, intro, ...hints].join('\n')].join('\n\n');
}
