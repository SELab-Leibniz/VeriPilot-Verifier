// Shared native transport only. The task owns its tools, protocol and completion.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bindTaskTools } from './task-tools.mjs';
import { assertRequiredReviewerTools, withNativeEvidenceToolBudget, withNativeSessionLockBudget, withNativeTaskToolPolicy, withReadOnlyReviewerTools, withNativeMaxOutputTokens, withNativeReviewerEffort, withPrivateReviewerConfig, PRIVATE_REVIEW_MEMORY_POLICY } from './native-config.mjs';
import { blockReviewerToolCall, usesReadOnlyReviewerTools } from '../reviewer-tools.mjs';
import { assertReviewerRunCompleted, reviewerEffortPrompt } from './reviewer-policy.mjs';
import { recordNativeRun, listNativeRuns, closeUndispatchedNativeRun } from './native-runs.mjs';
import { relayNativeReviewActivity } from './review-activity.mjs';
import { loadNativeCompatibility } from './compat-2026.10.3.mjs';
import { loadSupervisedCompatibility } from './compat-2026.7.1-2.mjs';
import { createInternalRunLease, releaseInternalRunLease } from '../runtime-v2/internal-run.mjs';
import { runInternalExecution } from './internal-context.mjs';
import { acquireBaselineAgent } from './baseline-agent.mjs';
import { taskDirectory } from '../runtime-v2/task-store.mjs';
import { atomicWriteJson } from '../runtime-v2/utils.mjs';
import { outsideDecision } from '../runtime-v2/decision-scope.mjs';
import { reviewerFailureDetail } from '../runtime-v2/reviewer.mjs';

export function nativeTaskFailure(error, identity, config = {}) {
  const env = { ...process.env };
  for (const [id, provider] of Object.entries(config.models?.providers ?? {})) {
    if (typeof provider.apiKey === 'string') env[`${id}_API_KEY`] = provider.apiKey;
    for (const [name, value] of Object.entries(provider.headers ?? {}))
      if (/auth|key|token|secret|password/iu.test(name) && typeof value === 'string') env[`${id}_${name}_TOKEN`] = value;
  }
  const clean = value => reviewerFailureDetail({ stderr: value }, env).replace(/^stderr: /u, '').slice(0, 2000);
  const code = clean(error?.code ?? 'REVIEWER_RUN_FAILED').slice(0, 160);
  let reason = clean(error?.message ?? error);
  while (reason.startsWith(`${code}: `)) reason = reason.slice(code.length + 2);
  const causes = []; let cause = error?.cause;
  for (let index = 0; cause && index < 3; index++, cause = cause.cause)
    causes.push({ code: clean(cause.code ?? '').slice(0, 160), reason: clean(cause.message ?? cause) });
  const failure = { ...identity, code, reason, causes, ...(error?.hostContextOverflow === true ? { hostContextOverflow: true } : {}) };
  return Object.assign(new Error(`${code}: ${reason}`), { code, nativeFailure: failure,
    ...(causes.length ? { cause: Object.assign(new Error(causes[0].reason), { code: causes[0].code }) } : {}) });
}

export async function createNativeTaskSession(input, { api, nativeRunner, selection, env, options = {} }) {
  let sessionId = randomUUID();
  const runId = randomUUID(), agentId = options.agentId ?? 'main';
  selection = { ...selection, config: withPrivateReviewerConfig(selection.config, agentId),
    privateReviewMemoryPolicy: PRIVATE_REVIEW_MEMORY_POLICY };
  let sessionKey = `agent:${agentId}:runtime-corrector:${sessionId}`, extractor;
  const readOnlyTools = input.role === 'stop-reviewer' || Boolean(input.stopTask) || usesReadOnlyReviewerTools(input.role, input.request);
  const controller = new AbortController();
  const parents = [...new Set([input.abortSignal, options.abortSignal].filter(Boolean))];
  const cancel = () => controller.abort(parents.find(signal => signal.aborted)?.reason);
  for (const signal of parents) signal.addEventListener('abort', cancel, { once: true });
  if (parents.some(signal => signal.aborted)) cancel();
  const deadlineAt = Math.min(input.deadlineAt ?? Infinity, options.deadlineAt ?? Infinity,
    Date.now() + (input.reviewer?.timeoutMs ?? options.reviewerTimeoutMs ?? 120000));
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Task deadline exhausted'), { code: 'REVIEWER_DEADLINE' })), Math.max(0, deadlineAt - Date.now()));
  const baseline = input.role === 'ground-truth-extractor' && input.request?.reviewScope?.boundedBasis === true;
  let activity = Promise.resolve(), lastPhase, lastReportedRunId, candidateComplete = false, lastFailure, failureStage = 'SESSION_PREPARATION', currentNativeRunId = runId;
  const notify = callback => { activity = activity.then(callback).catch(() => {}); };
  function reportPhase(phase) {
    if (!baseline || phase === lastPhase && lastReportedRunId === currentNativeRunId) return activity;
    lastPhase = phase; lastReportedRunId = currentNativeRunId;
    const status = { taskId: input.taskId, runId: currentNativeRunId, sessionId, phase, pid: process.pid,
      ...(lastFailure ? { failure: lastFailure } : {}),
      updatedAt: Date.now(), deadlineAt, navigationOnly: true };
    // Side-channel progress must be visible while the enclosing decision is
    // still pending. It never enters host messages or establishes a verdict.
    notify(() => outsideDecision(() => atomicWriteJson(path.join(taskDirectory(input.projectRoot, input.taskId), 'baseline-extraction-status.json'), status)));
    return activity;
  }
  let lease;
  try {
    if (baseline) {
      await reportPhase('QUEUED');
      extractor = await acquireBaselineAgent({ owner: api, projectRoot: input.projectRoot, agentId, selection,
        signal: controller.signal, deadlineAt, dispose: async (key, id) => { await nativeRunner.close?.(key, id); } });
      ({ sessionId, sessionKey } = extractor);
    }
    lease = await createInternalRunLease({ projectRoot: input.projectRoot, taskId: input.taskId, role: input.role,
      ttlMs: Math.max(1800000, (input.reviewer?.timeoutMs ?? 120000) * 4) });
  } catch (error) {
    clearTimeout(timer); for (const signal of parents) signal.removeEventListener('abort', cancel);
    await reportPhase('INTERRUPTED'); await extractor?.release(); throw error;
  }
  let pending, unbind, unbindApproval, removeActivity, running = false, runs = 0, closed = false, reopened = false, settlement = Promise.resolve();
  const ownedRuns = new Map();
  const active = () => {
    controller.signal.throwIfAborted();
    if (closed) throw Object.assign(new Error('Task session closed'), { code: 'REVIEW_TASK_CLOSED' });
    if (Date.now() >= deadlineAt) throw Object.assign(new Error('Task deadline exhausted'), { code: 'REVIEWER_DEADLINE' });
  };
  // Waiting is separate from close: the same extractor must remain repairable.
  async function awaitOwnedSettlement() {
    active();
    const owned = [...ownedRuns.values()];
    const unverified = (message, cause) => Object.assign(new Error(message, { cause }), { code: 'OWNED_SETTLEMENT_UNVERIFIED' });
    if (!owned.length) throw unverified('No owned native dispatch can establish settlement');
    async function wait(operation) {
      active();
      let abort;
      try {
        const value = await Promise.race([Promise.resolve().then(() => { active(); return operation(); }), new Promise((_, reject) => {
          abort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', abort, { once: true });
          if (controller.signal.aborted) abort();
        })]);
        active(); return value;
      } finally { controller.signal.removeEventListener('abort', abort); }
    }
    if (owned.some(run => !run.invocation || !run.settlement))
      throw unverified('An owned native dispatch has no tracked invocation and settlement');
    await wait(() => Promise.all(owned.map(run => Promise.all([run.invocation, run.settlement]))));
    for (const run of owned) if (run.settlementFailed) {
      const detail = String(run.settlementFailure?.message ?? '').split('\n\nReceived arguments:')[0].slice(0, 256);
      throw unverified(`An owned native settlement could not be recorded${detail ? `: ${detail}` : ''}`, run.settlementFailure);
    }
    const records = await wait(() => listNativeRuns(input.projectRoot, input.taskId));
    if (ownedRuns.size !== owned.length || owned.some(run => ownedRuns.get(run.identity.runId) !== run))
      throw unverified('Owned native dispatches changed while checking settlement');
    for (const run of owned) {
      const matches = records.filter(record => record.runId === run.identity.runId);
      if (matches.length !== 1) throw unverified('An owned native settlement record is missing or duplicated');
      const record = matches[0];
      if (['taskId', 'sessionId', 'runId', 'role', 'ownerPid', 'startedAt', 'sessionFile']
        .some(key => record[key] !== run.identity[key]) || record.status !== 'SETTLED'
        || !Number.isFinite(record.settledAt))
        throw unverified('An owned native settlement record has a foreign identity or is not SETTLED');
    }
    active();
    return { taskId: owned[0].identity.taskId, sessionId, role: owned[0].identity.role,
      ownerPid: owned[0].identity.ownerPid, status: 'SETTLED', runIds: owned.map(run => run.identity.runId) };
  }
  async function reopenAfterContextOverflow(error) {
    const failure = error?.nativeFailure;
    if (input.role !== 'stop-reviewer' || reopened || running || failure !== lastFailure || !failure?.hostContextOverflow
      || failure.stage !== 'RESULT_VALIDATION' || failure.runId !== currentNativeRunId || failure.sessionId !== sessionId)
      return false;
    await awaitOwnedSettlement();
    active();
    await nativeRunner.close?.(sessionKey, sessionId);
    active();
    sessionId = randomUUID();
    sessionKey = `agent:${agentId}:runtime-corrector:${sessionId}`;
    reopened = true;
    return true;
  }
  async function run(worker) {
    failureStage = 'DISPATCH_PREPARATION';
    lastFailure = null;
    active();
    if (running || pending) throw new Error('Concurrent native task runs are forbidden');
    running = true;
    try {
      if (worker.nativeOwner && ownedRuns.size) { await settlement; active(); }
      const dispatch = releaseWhenSettled => dispatchTask(worker, releaseWhenSettled);
      return await (options.reviewerAgentPool
        ? options.reviewerAgentPool.run(dispatch, { deadlineAt, signal: controller.signal }) : dispatch());
    } finally { running = false; }
  }
  async function dispatchTask(worker, releaseWhenSettled) {
    active();
    candidateComplete = false;
    const nativeRunId = runs++ === 0 ? runId : randomUUID();
    currentNativeRunId = nativeRunId;
    await reportPhase(worker.phase?.() ?? 'READING');
    const completed = new AbortController(), hostSignal = AbortSignal.any([controller.signal, completed.signal]);
    unbind?.();
    const toolNames = worker.tools.map(tool => tool.name);
    assertRequiredReviewerTools(selection.config, agentId, toolNames, selection);
    const scopedConfig = withNativeTaskToolPolicy(structuredClone(selection.config), agentId, toolNames);
    const taskConfig = !options.privateReviewerAgent && worker.observeReceipt && toolNames.includes('source_read')
      ? withNativeEvidenceToolBudget(scopedConfig, agentId) : scopedConfig;
    const config = withNativeReviewerEffort(withNativeMaxOutputTokens(readOnlyTools ? withReadOnlyReviewerTools(taskConfig, agentId) : taskConfig,
      selection.provider, selection.model, input.taskLimits?.maxTokens ?? input.reviewer?.maxOutputTokens ?? worker.maxTokens ?? options.maxOutputTokens, agentId),
      selection.provider, selection.model, input.reviewer?.effort ?? 'low', agentId);
    const sessionFile = extractor?.sessionFile ?? path.join(worker.outputDir, reopened ? 'host-session-reopened.jsonl' : 'host-session.jsonl');
    const nativeRecord = Object.freeze({ taskId: input.taskId, runId: nativeRunId, sessionId, role: input.role,
      ...(input.role === 'ground-truth-extractor' ? { reviewStage: 'BASELINE_EXTRACTION' } : {}),
      ...(input.role === 'stop-reviewer' && options.stopReviewOwner ? { stopReviewOwner: options.stopReviewOwner } : {}),
      ownerPid: process.pid, startedAt: Date.now(), sessionFile, status: 'DISPATCH_COMMITTED',
      ...(options.privateReviewerAgent ? { reviewAgent: options.privateReviewerAgent.backend } : {}) });
    await recordNativeRun(input.projectRoot, nativeRecord);
    const ownedRun = { identity: nativeRecord, invocation: null, settlement: null, settlementFailed: false, settlementFailure: null };
    let activityPublished = false;
    const releaseBindings = () => {
      unbind?.(); unbind = null; removeActivity?.(); removeActivity = null;
      unbindApproval?.(); unbindApproval = null;
      completed.abort(new Error('Task host run settled'));
      if (activityPublished) notify(() => options.onRunEnd?.(nativeRunId, { role: input.role, endedAt: Date.now() }));
    };
    const closeUndispatched = async () => {
      await closeUndispatchedNativeRun(input.projectRoot, nativeRecord);
      ownedRuns.delete(nativeRunId);
    };
    try {
      await worker.bindNative?.(nativeRecord);
      active();
      unbind = bindTaskTools({ sessionId, sessionKey, runId: nativeRunId, agentId, signal: hostSignal, tools: worker.tools,
        active: () => { active(); worker.active(); }, checkpoint: worker.checkpoint, observeReceipt: worker.observeReceipt,
        nativeOwner: worker.nativeOwner });
      ownedRuns.set(nativeRunId, ownedRun);
      activityPublished = true;
      notify(() => options.onRunStart?.(nativeRunId, { role: input.role, attemptPhase: 'isolated-task', startedAt: Date.now() }));
      if (options.activityTarget?.runId) {
        removeActivity?.();
        const sdk = await (options.compatibility ?? (api.runtime.version === '2026.10.3' ? loadNativeCompatibility : loadSupervisedCompatibility))();
        removeActivity = relayNativeReviewActivity({ sdk, parent: options.activityTarget, runId: nativeRunId, role: input.role, controller, deadlineAt });
        removeActivity.stage?.(worker.phase?.());
      }
    } catch (error) {
      try { await closeUndispatched(); } finally { releaseBindings(); }
      throw error;
    }
    let hostFailure, nativeLifecycleError, abort, nativeInvoked = false;
    pending = Promise.resolve().then(() => {
      failureStage = 'NATIVE_EXECUTION';
      active(); const remaining = Math.max(1, Math.floor(deadlineAt - Date.now()));
      if (!options.privateReviewerAgent) unbindApproval = options.approvalBridge?.bind({ sessionId, sessionKey, agentId, runId: nativeRunId,
        parentSessionKey: options.parentSessionKey, taskId: input.taskId, projectRoot: input.projectRoot,
        signal: hostSignal, deadlineAt, toolNames: worker.tools.map(tool => tool.name) });
      return runInternalExecution(sessionId, () => {
      const params = { sessionId, sessionKey, agentId,
      sessionFile, workspaceDir: extractor?.workspace(worker.cwd) ?? worker.cwd, cwd: extractor?.workspace(worker.cwd) ?? worker.cwd,
      agentDir: options.privateReviewerAgent ? undefined : api.runtime.agent.resolveAgentDir?.(config, agentId),
      config: withNativeSessionLockBudget(config, remaining),
      provider: selection.provider, model: selection.model, agentHarnessRuntimeOverride: 'openclaw', modelFallbacksOverride: [],
      runId: nativeRunId, trigger: 'manual', lane: `runtime-corrector-reviewer:${sessionId}`,
      timeoutMs: remaining, runTimeoutOverrideMs: remaining, abortSignal: hostSignal, toolsAllow: toolNames,
      disableMessageTool: true, requireExplicitMessageTarget: true, skillsSnapshot: { prompt: '', skills: [] },
      bootstrapContextMode: 'lightweight', promptMode: 'minimal', thinkLevel: input.reviewer?.effort === 'max' ? 'high' : input.reviewer?.effort ?? 'low',
      suppressLiveStreamOutput: true, extraSystemPrompt: [...reviewerEffortPrompt(selection.model, input.reviewer?.effort), '[runtime-corrector:internal]', worker.systemPrompt].join('\n'),
      prompt: worker.prompt, onAgentToolResult: event => {
        worker.observeResult?.(event);
        removeActivity?.stage?.(worker.phase?.());
        if (!closed && !controller.signal.aborted) {
          candidateComplete = worker.phase?.() === 'CANDIDATE_COMPLETE';
          reportPhase(worker.phase?.() ?? 'READING');
        }
        if (!event.isError && worker.isComplete()) completed.abort(new Error('Task receipts committed'));
      }, onAssistantMessageStart: () => {
        try { active(); worker.onAssistantMessageStart({ runId: nativeRunId, sessionId }); }
        catch (error) { hostFailure = error; completed.abort(error); }
      }, onAgentEvent: event => {
        // The embedded callback belongs to this invocation even on hosts that omit the run ID.
        if (!options.privateReviewerAgent && event?.stream === 'lifecycle'
          && (event.runId === undefined || event.runId === nativeRunId)) {
          nativeLifecycleError = event.data?.phase === 'error' ? event.data.error : undefined;
        }
        return worker.onAgentEvent?.(event);
      } };
      active(); params.timeoutMs = params.runTimeoutOverrideMs = Math.max(1, Math.floor(deadlineAt - Date.now()));
      nativeInvoked = true;
      if (options.privateReviewerAgent) return nativeRunner(params, { selection, env,
        reviewer: { ...input.reviewer, maxOutputTokens: input.taskLimits?.maxTokens ?? input.reviewer?.maxOutputTokens ?? worker.maxTokens ?? options.maxOutputTokens },
        onActivity: removeActivity?.activity, onCompaction: () => worker.checkpoint?.('after_compaction'),
      });
      return nativeRunner(params);
      }, readOnlyTools ? name => blockReviewerToolCall(name) : undefined);
    });
    const invocation = pending;
    releaseWhenSettled?.(invocation, () => nativeInvoked);
    ownedRun.invocation = invocation.then(() => {}, () => {});
    const previousSettlement = settlement;
    settlement = invocation.finally(async () => {
      try {
        if (!nativeInvoked) return await closeUndispatched();
        await recordNativeRun(input.projectRoot, { taskId: input.taskId, runId: nativeRunId,
          sessionId, role: input.role, status: 'SETTLED', settledAt: Date.now() });
        await worker.closeNativeWindow?.(nativeRecord);
      } catch (error) { ownedRun.settlementFailed = true; ownedRun.settlementFailure = error; throw error; }
    }).catch(() => {});
    ownedRun.settlement = settlement;
    settlement = Promise.all([previousSettlement, settlement]).then(() => {});
    try {
      let result = await Promise.race([invocation, new Promise((_, reject) => {
        abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', abort, { once: true });
        if (controller.signal.aborted) abort();
      })]);
      if (hostFailure) throw hostFailure;
      failureStage = 'RESULT_VALIDATION';
      // Some embedded hosts report overflow in their lifecycle callback and return a generic
      // incomplete turn after failed compaction. Retain the typed cause for Stop recovery.
      if (result?.meta?.error?.kind === 'incomplete_turn' && typeof nativeLifecycleError === 'string'
        && /(?:maximum context length|context overflow|context_length_exceeded|prompt (?:is )?too (?:long|large)|too many input tokens)/iu.test(nativeLifecycleError)) {
        result = { ...result, meta: { ...result.meta, error: { ...result.meta.error,
          kind: 'context_overflow', message: nativeLifecycleError } } };
      }
      if (!worker.isComplete()) assertReviewerRunCompleted(result);
      candidateComplete = worker.phase?.() === 'CANDIDATE_COMPLETE';
      await reportPhase(worker.phase?.() ?? 'READING');
      active();
    } catch (error) {
      if (!nativeInvoked) await ownedRun.settlement;
      controller.signal.throwIfAborted();
      // Preserve program-owned validation navigation for its existing repair loop.
      if (!worker.isComplete() && error.baselineValidation
        && ['BASELINE_SCOPE_INVALID', 'BASELINE_REPAIR_LIMIT'].includes(error.code)) throw error;
      if (!worker.isComplete()) throw error;
    } finally {
      controller.signal.removeEventListener('abort', abort);
      // A cancelled host cannot keep publishing to a later repair attempt.
      releaseBindings();
      void invocation.finally(() => { if (pending === invocation) pending = null; }).catch(() => {});
    }
  }
  async function execute(worker) {
    try { return await run(worker); }
    catch (error) {
      const failure = nativeTaskFailure(error, { taskId: input.taskId, runId: currentNativeRunId, sessionId,
        stage: failureStage, phase: worker.phase?.() ?? lastPhase }, selection.config);
      lastFailure = failure.nativeFailure;
      const failedRunId = currentNativeRunId, recordedFailure = lastFailure;
      if (ownedRuns.has(currentNativeRunId)) notify(() => outsideDecision(() => recordNativeRun(input.projectRoot,
        { taskId: input.taskId, runId: failedRunId, failure: recordedFailure })));
      await reportPhase('INTERRUPTED');
      if (error.baselineValidation && ['BASELINE_SCOPE_INVALID', 'BASELINE_REPAIR_LIMIT'].includes(error.code)) {
        error.nativeFailure = lastFailure; throw error;
      }
      throw failure;
    }
  }
  async function close({ reusable = true } = {}) {
    if (closed) return;
    closed = true; clearTimeout(timer); unbind?.(); unbindApproval?.(); removeActivity?.();
    for (const signal of parents) signal.removeEventListener('abort', cancel);
    controller.abort(new Error('Task session closed'));
    const cleanup = async () => {
      await settlement;
      await reportPhase(candidateComplete ? 'CANDIDATE_COMPLETE' : 'INTERRUPTED');
      try { if (extractor) await extractor.release({ ran: runs > 0, healthy: reusable && !lastFailure && candidateComplete }); else await nativeRunner.close?.(sessionKey, sessionId); }
      finally { await releaseInternalRunLease(lease); }
    };
    if (pending) void pending.then(cleanup, cleanup).catch(() => {}); else await cleanup();
  }
  return { run: execute, close, active, awaitOwnedSettlement, reopenAfterContextOverflow, deadlineAt, signal: controller.signal, runId, sessionId, sessionKey, lease,
    extractorReused: extractor?.reused ?? false };
}
