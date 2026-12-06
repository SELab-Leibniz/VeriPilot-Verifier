import path from 'node:path';
import fs from 'node:fs/promises';
import { hasLinkedPath } from '../path-utils.mjs';
import { appendFrameReproduction, describeFrameBrief, frameEntryChecks, readStopRepairFrame, renderFrameBriefItem } from './requirement-frame.mjs';
import { recordUserMessages } from './original-requirements.mjs';
import { OUTPUT_TREE_DIRECTORY } from './paths.mjs';
import { atomicWrite, sha256 } from './utils.mjs';

const MAX_HINTS = 3;
const MAX_HINT_BYTES = 1024;
const oneLine = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const symbolsIn = text => text.match(/\b(?:[a-z][a-z\d]*(?:[A-Z][a-z\d]*)+|[A-Z][a-z\d]+(?:[A-Z][a-z\d]*)+|[A-Za-z][A-Za-z\d]*(?:_[A-Za-z\d]+)+)\b/gu) ?? [];
const sameRange = (left, right) => left.path === right.path
  && left.startLine <= right.endLine && right.startLine <= left.endLine;
const rangeText = ({ start, end }) => start === end ? String(start) : `${start}-${end}`;

function describeUserReadback(messages, zh) {
  const lines = zh
    ? ['# 用户原文与后续回复', '只有标为用户原话的段落是用户输入。此前追问只供理解回复。以用户后续确认的澄清为准。']
    : ['# Original user messages and follow-up replies', 'The user passages are user input. A preceding question provides context for its reply. Follow the latest decision the user actually confirmed.'];
  const entries = [];
  for (const message of messages) {
    const id = `U${entries.length + 1}`;
    lines.push('', `## ${id} · ${message.ref}`);
    const sectionStart = lines.length;
    if (message.replyContext) {
      lines.push(zh ? '此前追问（上下文）' : 'Preceding question (context)', ...message.replyContext.split(/\r?\n/u), '');
    }
    lines.push(zh ? '用户原话' : 'User message');
    const start = lines.length + 1;
    lines.push(...message.text.split(/\r?\n/u));
    entries.push({ id, ref: message.ref, sha256: message.sha256 ?? sha256(message.text), start, end: lines.length, sectionStart });
  }
  return { text: lines.join('\n') + '\n', entries };
}

/** Materialize only the task's existing advisory brief and authenticated user text. */
export async function prepareStopRepairReadback({ projectRoot, task, sessionId, snapshot, userMessages, locale }) {
  const frame = await readStopRepairFrame({ projectRoot, sessionId, task });
  if (!frame) return null;
  const appRoot = path.join(projectRoot, OUTPUT_TREE_DIRECTORY);
  if (await hasLinkedPath(appRoot)) return null;
  const directory = path.join(appRoot, 'stop-repair', sha256([task.taskId, sessionId]).slice(0, 24));
  await fs.mkdir(directory, { recursive: true });
  if (await hasLinkedPath(directory)) return null;
  async function publish(name, text) {
    const file = path.join(directory, `${name}-${sha256(text).slice(0, 24)}.md`);
    await atomicWrite(file, text);
    return file;
  }

  const brief = describeFrameBrief(frame, locale, frame.entryChecks);
  const pathToBrief = await publish('brief', brief.text + '\n');
  const active = await recordUserMessages({ projectRoot, sessionId, snapshot, persist: false, includeReplyContext: true }).catch(() => []);
  const context = new Map(active.map(message => [message.ref, message]));
  const originals = userMessages?.length ? userMessages.map(message => {
    const logged = context.get(message.ref);
    return logged?.text === message.text && logged.replyContext ? { ...message, replyContext: logged.replyContext } : message;
  }) : active;
  const preceding = frame.sourceSessionId === sessionId ? [] : await recordUserMessages({
    projectRoot, sessionId: frame.sourceSessionId, persist: false, includeReplyContext: true,
  }).catch(() => []);
  const messages = [...new Map([...preceding, ...originals].map(message => [message.ref, message])).values()]
    .filter(({ text }) => !text.trimStart().startsWith('[runtime-corrector:stop-feedback]'));
  let user;
  if (messages.length) {
    const basis = describeUserReadback(messages, String(locale).startsWith('zh'));
    const file = await publish('user', basis.text).catch(() => null);
    if (file) user = { path: file, entries: basis.entries };
  }
  return { frame, brief: { path: pathToBrief, paragraphs: brief.paragraphs, sections: brief.sections }, user, messages };
}

/** Select from the same entries that render the task-start brief. */
export function addStopRepairBrief(deviations, { projectRoot, locale, readback, coverage, objects, citations, userMessages }) {
  if (!deviations.length) return deviations;

  const frame = readback?.frame;
  const entryChecks = frame?.entryChecks ?? frameEntryChecks(frame);
  const briefItems = [...(frame?.guidance ?? []), ...(frame?.scenarios ?? []), ...entryChecks, ...(frame?.checks ?? [])]
    .map(item => ({ item, text: oneLine(item.source ? item.text : renderFrameBriefItem(item, locale, entryChecks)) }));
  const byId = new Map(objects.map(object => [object.objectId, object]));
  const [first, ...replies] = readback?.user?.entries ?? [];
  const last = replies.at(-1);
  const user = first && { path: readback.user.path, first: { id: first.id, start: first.start, end: first.end },
    ...(last ? { replies: { id: last === replies[0] ? last.id : `${replies[0].id}–${last.id}`,
      start: replies[0].sectionStart, end: last.end } } : {}) };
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
    const linked = briefItems.filter(({ item }) => linkedIds.has(item.id)).map(({ item }) => item);
    const anchors = citations.filter(citation => typeof citation.path === 'string' && citation.usedBy?.some(id => ids.includes(id)))
      .map(citation => ({ path: fileKey(citation.path), startLine: citation.start, endLine: citation.end }));
    anchors.push(...linked.flatMap(item => (item.evidence ?? []).map(range => ({ ...range, path: fileKey(range.path) }))));

    const original = object?.originalSource;
    const message = original?.kind === 'USER_MESSAGE' ? (readback?.messages ?? userMessages).find(user => user.ref === original.ref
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
      const itemRanges = item.evidence ?? (item.source ? [item.source] : []);
      const citedRanges = itemRanges.filter(range => {
        const source = { ...range, path: fileKey(range.path) };
        return anchors.some(anchor => sameRange(source, anchor));
      });
      const directlyLinked = linkedIds.has(item.id);
      const sharedSource = itemRanges.some(range => anchors.some(anchor => fileKey(range.path) === anchor.path));
      if (!directlyLinked && !citedRanges.length && !sharedSource && !exactEntry) continue;
      const symbols = [...new Set([item.entryPoint?.symbol, ...symbolsIn(originalText)]
        .filter(symbol => symbol && (topicWords.has(symbol) || symbol === item.entryPoint?.symbol && exactEntry)))].slice(0, 3);
      // A location overlap supplies navigation. Repeating the whole historical
      // recommendation can change the control used by the current reproduction.
      const text = directlyLinked && Buffer.byteLength(originalText) <= MAX_HINT_BYTES ? originalText : [item.id, ...symbols,
        ...citedRanges.map(range => `${range.path}:${range.startLine}-${range.endLine}`)].join(' · ');
      const priority = (directlyLinked ? 16 : 0) + (citedRanges.length ? 8 : 0)
        + (exactEntry ? 4 : 0) + (exactClause ? 2 : 0) + (symbols.length || sharedSource ? 1 : 0);
      hints.push({ id: item.id, text, priority, paragraph: readback.brief.paragraphs.get(item.id) });
    }
    hints.sort((left, right) => right.priority - left.priority);
    const entry = readback?.user?.entries.find(row => row.ref === original?.ref && row.sha256 === original.sha256);
    const range = entry && { start: entry.start + original.start - 1, end: entry.start + original.end - 1 };
    const userClause = range && range.start >= entry.start && range.end <= entry.end && range.start <= range.end
      ? { id: entry.id, ...range } : null;
    return { ...deviation, repairBrief: { locale, hints: hints.slice(0, MAX_HINTS),
      ...(readback ? { path: readback.brief.path, sections: readback.brief.sections, user, clause: userClause } : {}) } };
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
  const hints = [], passages = [];
  for (const hint of ranked) {
    if (seen.has(hint.text)) continue;
    seen.add(hint.text);
    hints.push(hint.text.startsWith('- ') ? hint.text : '- ' + hint.text);
    if (hint.paragraph) {
      const lines = zh ? `第 ${rangeText(hint.paragraph)} 行` : `lines ${rangeText(hint.paragraph)}`;
      passages.push(`- ${hint.id} (${lines}) ${hint.text.replace(/^- /u, '')}`);
    }
    if (hints.length === MAX_HINTS) break;
  }
  const brief = briefs.find(value => value.path);
  if (brief) {
    const briefPath = '`' + brief.path + '`';
    const directions = [zh
      ? '修复前，请先回读原简报、对应的原需求条款和用户已有的确认澄清。随后用当前源码和原复现条件逐项核实偏差。'
      : 'Before editing, reread the task-start brief, the relevant original requirement clauses, and clarifications the user actually confirmed. Then verify each deviation against current source and the original reproduction conditions.',
    zh ? `原简报路径 ${briefPath}` : `Task-start brief ${briefPath}`];
    if (passages.length) directions.push(zh ? '相关段落' : 'Relevant brief passages', ...passages);
    else directions.push(...brief.sections.map(section => zh
      ? `- ${section.heading} 第 ${rangeText(section)} 行` : `- ${section.heading} lines ${rangeText(section)}`));
    if (brief.user) {
      const { first, replies } = brief.user;
      const clauses = [...new Set(briefs.flatMap(value => value.clause ? [value.clause] : [])
        .map(clause => `${clause.id} ${rangeText(clause)}`))];
      const originals = clauses.length ? clauses.join(', ') : `${first.id} ${rangeText(first)}`;
      const userPath = '`' + brief.user.path + '`';
      directions.push(zh ? `原需求 ${userPath}，回读 ${originals} 行。` : `Original wording ${userPath}, read ${originals}.`);
      if (replies) {
        directions.push(zh ? `已有用户回复与确认澄清见同一文件的 ${replies.id}（第 ${rangeText(replies)} 行）。如回复确认了此前选项，请连同对应追问回读。`
          : `Read the user follow-ups and any confirmed clarifications in ${replies.id}, lines ${rangeText(replies)} of that file. Read an actual confirmation with its preceding question when available.`);
      }
    }
    directions.push(zh
      ? '以用户原文和已确认澄清为准。简报是任务起始时的线索，请用当前源码核实。'
      : 'The original user requirements and confirmed clarifications govern. Verify each brief hint against current source.');
    return [feedback, directions.join('\n'), reproduction, ...productionRepair].filter(Boolean).join('\n\n');
  }
  if (!hints.length) return [current, reread, ...productionRepair].join('\n\n');
  const intro = zh
    ? '原简报中的相关线索来自任务起始版本。请用当前源码逐条核实其适用性，并按上文的复现条件处理本次偏差。'
    : 'These related hints come from the task-start brief. Verify each against the current source and use the reproduction conditions above for this deviation.';
  return [current, [reread, ...productionRepair, intro, ...hints].join('\n')].join('\n\n');
}
