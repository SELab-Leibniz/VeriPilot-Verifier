import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPostRunDispatcher, createPostRunReviewPool } from "../lib/openclaw/post-run-dispatch.mjs";
import { waitPostRunTerminal, completedToolWarningTerminal, createPostRunHostRequester } from "../lib/openclaw/post-run-host.mjs";

test('a drained tool-warning terminal is reviewed only with exact successful stop evidence', async t => {
  const raw = { runId: 'business', status: 'error', error: '⚠️ 🛠️ Exec failed: harmless earlier probe (exit 1)' };
  const completion = { runId: 'business', success: true, stopReason: 'stop' };
  assert.equal(completedToolWarningTerminal(raw, null), raw);
  assert.equal(completedToolWarningTerminal(raw, { ...completion, runId: 'old' }), raw);
  assert.equal(completedToolWarningTerminal(raw, { ...completion, success: false }), raw);
  assert.equal(completedToolWarningTerminal(raw, { ...completion, stopReason: 'aborted' }), raw);
  assert.equal(completedToolWarningTerminal(raw, { runId: 'business', success: true, event: 'agent_end' }).status, 'ok');
  assert.equal(completedToolWarningTerminal(raw, { runId: 'business', success: false, event: 'agent_end' }), raw);
  const failed = { ...raw, error: 'provider request failed' };
  assert.equal(completedToolWarningTerminal(failed, completion), failed);
  let reviews = 0;
  const f = await fixture(t, { waitTerminal: async record => completedToolWarningTerminal(raw, record.candidate?.completion),
    review: async () => { reviews++; return { reviewStatus: 'PASS' }; } });
  const identity = f.identity('warning');
  await f.manager.started(identity, 'business');
  await f.manager.candidate(identity, { runId: 'business', text: 'done', completion, reviewBudgetMs: 10000 });
  await f.manager.drain();
  assert.equal(reviews, 1);
  assert.equal(f.manager.snapshot(identity).reviewStatus, 'PASS');
});

test('Process warnings from completed MA runs preserve the gateway error and admit Stop', () => {
  const historical = [
    { runId: 'a7f13801-1fe6-439e-9782-a2ed1ec4a55e', endedAt: 1796399474983, error: '⚠️ 🧰 Process: `oceanic-breeze` failed' },
    { runId: 'eb8081e3-e3f1-4b1d-a15e-0409fa7f39db', endedAt: 1796393734435, error: '⚠️ 🧰 Process: `tide-willow` failed' },
  ];
  for (const receipt of historical) {
    const terminal = { ...receipt, status: 'error' };
    const completion = { runId: terminal.runId, success: true, event: 'agent_end' };
    assert.deepEqual(completedToolWarningTerminal(terminal, completion), {
      ...terminal, status: 'ok', gatewayStatus: 'error', completedWithToolWarning: true,
    });
    assert.equal(terminal.status, 'error');
    assert.equal(completedToolWarningTerminal(terminal, null), terminal);
    assert.equal(completedToolWarningTerminal(terminal, { ...completion, runId: 'different-run' }), terminal);
    assert.equal(completedToolWarningTerminal(terminal, { ...completion, success: false }), terminal);
    assert.equal(completedToolWarningTerminal(terminal, { ...completion, stopReason: 'aborted' }), terminal);
    const unrelated = { ...terminal, error: '⚠️ 🧰 Process: provider failed to return an answer' };
    assert.equal(completedToolWarningTerminal(unrelated, completion), unrelated);
  }
});

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const pause = ms => new Promise(r => setTimeout(r, ms));
async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rc-post-run-"));
  const sent = [], errors = [];
  const manager = createPostRunDispatcher({ directoryFor: () => root, defaultDirectory: root,
    validate: async () => true, waitTerminal: async () => ({ status: "ok" }), review: async () => ({ reviewStatus: "PASS" }),
    sendUser: async (r, task) => { sent.push({ sessionId: r.sessionId, ...task }); return { runId: task.runId }; },
    onError: e => errors.push(e), ...overrides });
  const identity = id => ({ agentId: "main", sessionKey: `agent:main:${id}`, sessionId: id, projectRoot: root, scopeFingerprint: "scope-1" });
  t.after(async () => { await manager.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); });
  return { root, manager, identity, sent, errors };
}

test('slow publication preserves concurrent user tasks instead of timing out a local lock contender', async t => {
  const f = await fixture(t), identity = f.identity('slow-queue');
  await f.manager.started(identity, 'business');
  const entered = deferred(), release = deferred(), originalRename = fs.rename;
  const recordFile = path.join(f.root, `${f.manager.get(identity).id}.json`);
  let intercepted = false;
  t.mock.method(fs, 'rename', async (source, target) => {
    if (target === recordFile && !intercepted) {
      intercepted = true; entered.resolve(); await release.promise;
    }
    return originalRename(source, target);
  });
  const first = f.manager.defer(identity, { sourceId: 'first', text: 'first queued user' });
  await entered.promise;
  const second = f.manager.defer(identity, { sourceId: 'second', text: 'second queued user' });
  // Attach rejection observation immediately, retaining both original outcomes.
  const outcomes = Promise.allSettled([first, second]);
  try { await pause(3300); } finally { release.resolve(); }
  const results = await outcomes;
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled']);
  assert.deepEqual(f.manager.get(identity).pending.map(r => r.text), ['first queued user', 'second queued user']);
  assert.equal(f.manager.get(identity).phase, 'RUNNING');
  assert.deepEqual(f.errors, []);
});

test('late host completion rechecks an escalated release without restarting its failed review', async t => {
  let finished = false, reviews = 0, probes = 0;
  const f = await fixture(t, { reconciliation: { intervalMs: 5, maxRetries: 2, escalationMs: 40 },
    waitTerminal: async (_record, runId) => { probes++; return finished ? { runId, status: 'ok' } : null; },
    review: async () => { reviews++; return { reviewStatus: 'PASS' }; } });
  const id = f.identity('failed-hook');
  await f.manager.started(id, 'business');
  await f.manager.release(id, 'RC_HOOK_UNAVAILABLE');
  for (let i = 0; i < 100 && !f.manager.snapshot(id).reconciliation?.escalatedAt; i++) await pause(10);
  assert.equal(f.manager.snapshot(id).reason, 'HOST_RUN_RECONCILIATION_ESCALATED');
  const before = probes;
  await f.manager.hostEnded(id, 'stale-run');
  assert.equal(probes, before);
  await f.manager.hostEnded(id, 'business');
  assert.equal(f.manager.snapshot(id).phase, 'RELEASING', 'agent_end alone cannot prove gateway drainage');
  finished = true;
  await f.manager.hostEnded(id, 'business');
  const record = f.manager.snapshot(id);
  assert.equal(record.phase, 'IDLE');
  assert.equal(record.reviewStatus, 'UNVERIFIED');
  assert.equal(record.reason, 'RC_HOOK_UNAVAILABLE');
  assert.equal(record.lastTerminal.terminalRunId, 'business');
  assert.equal(reviews, 0);
  assert.equal(f.sent.length, 0);
  await f.manager.started(id, 'next-stage');
  await f.manager.hostEnded(id, 'business');
  assert.equal(f.manager.snapshot(id).runId, 'next-stage');
  assert.equal(f.manager.snapshot(id).phase, 'RUNNING');
});

test('late release notification keeps scope invalidation and unknown terminals closed to dispatch', async t => {
  let valid = true;
  const f = await fixture(t, { validate: async () => valid, waitTerminal: async () => null });
  const id = f.identity('changed-scope');
  await f.manager.started(id, 'business');
  await f.manager.release(id, 'RC_HOOK_UNAVAILABLE');
  valid = false;
  await f.manager.hostEnded(id, 'business');
  assert.equal(f.manager.snapshot(id).phase, 'CLOSED');
  assert.equal(f.manager.snapshot(id).reason, 'SESSION_REPLACED');
  assert.equal(f.sent.length, 0);
});

test('a late corrective terminal rechecks its released child while retaining the original owner', async t => {
  let finished = false, reviews = 0, probes = 0, f;
  f = await fixture(t, {
    waitTerminal: async (_record, runId) => {
      probes++;
      return runId === 'original' || finished ? { runId, status: 'ok' } : null;
    },
    review: async record => {
      reviews++;
      await f.manager.correction(record, 'repair', Date.now() + 10000, 'stop-1');
      return { reviewStatus: 'DEVIATION' };
    },
  });
  const id = f.identity('released-child');
  await f.manager.started(id, 'original');
  await f.manager.candidate(id, { runId: 'original', text: 'done', reviewBudgetMs: 10000 });
  await f.manager.drain();
  await f.manager.release(id, 'RC_HOOK_UNAVAILABLE');
  assert.equal(f.manager.snapshot(id).terminalRelease.runId, 'repair');
  const before = probes;
  await f.manager.hostEnded(id, 'original');
  assert.equal(probes, before, 'the parent terminal cannot confirm the child is drained');
  finished = true;
  await f.manager.hostEnded(id, 'repair');
  const record = f.manager.snapshot(id);
  assert.equal(record.phase, 'IDLE');
  assert.equal(record.runId, 'original');
  assert.equal(record.lastTerminal.terminalRunId, 'repair');
  assert.equal(record.reviewStatus, 'UNVERIFIED');
  assert.equal(reviews, 1, 'reconciliation must not restart the semantic review');
  assert.equal(f.sent.length, 0);
});

test('an unbounded trusted business correction reaches its next bounded review without execution expiry', async t => {
  let reviews = 0, cancelled = 0, f;
  f = await fixture(t, { cancelCorrection: async () => { cancelled++; }, review: async record => {
    reviews++;
    if (reviews === 1) { await f.manager.correction(record, 'repair-unbounded', Date.now() + 10000, 'stop-1'); return { reviewStatus: 'DEVIATION' }; }
    assert(Number.isFinite(record.deadlineAt));
    return { reviewStatus: 'PASS' };
  } });
  const id = f.identity('unbounded'); await f.manager.started(id, 'original');
  await f.manager.candidate(id, { runId: 'original', text: 'done', reviewBudgetMs: 10000 }); await f.manager.drain();
  await f.manager.started(id, 'repair-unbounded', null);
  await pause(60);
  assert.equal(f.manager.snapshot(id).phase, 'CORRECTING'); assert.equal(f.manager.snapshot(id).deadlineAt, null);
  await f.manager.started(id, 'repair-unbounded', 5);
  assert.equal(f.manager.snapshot(id).deadlineAt, null); assert.equal(cancelled, 0);
  await f.manager.candidate(id, { runId: 'repair-unbounded', text: 'fixed', reviewBudgetMs: 10000 }); await f.manager.drain();
  assert.equal(f.manager.snapshot(id).phase, 'IDLE'); assert.equal(f.manager.snapshot(id).reviewStatus, 'PASS');
  assert.equal(reviews, 2); assert.equal(cancelled, 0);
});

test('a host-retried run that outlives escalated reconciliation is reviewed after its next agent_end', async t => {
  let finished = false, reviews = 0;
  const f = await fixture(t, { reconciliation: { intervalMs: 5, maxRetries: 2, escalationMs: 40 },
    waitTerminal: async (_record, runId, deadlineAt) => {
      while (Date.now() < deadlineAt) { if (finished) return { runId, status: 'ok' }; await pause(5); }
      return null;
    }, review: async () => { reviews++; return { reviewStatus: 'PASS' }; } });
  const id = f.identity('retried'); await f.manager.started(id, 'business');
  await f.manager.candidate(id, { runId: 'business', text: 'failed attempt', reviewBudgetMs: 10000, terminalBudgetMs: 20 });
  for (let i = 0; i < 100 && !f.manager.snapshot(id).reconciliation?.escalatedAt; i++) await pause(10);
  assert.equal(f.manager.snapshot(id).reason, 'HOST_RUN_RECONCILIATION_ESCALATED');
  finished = true;
  await f.manager.candidate(id, { runId: 'business', text: 'delivered after retry', reviewBudgetMs: 10000, terminalBudgetMs: 1000 });
  for (let i = 0; i < 100 && f.manager.snapshot(id).phase !== 'IDLE'; i++) await pause(10);
  const record = f.manager.snapshot(id);
  assert.equal(record.phase, 'IDLE'); assert.equal(record.reviewStatus, 'PASS'); assert.equal(reviews, 1);
  assert.equal(record.reconciliation, null);
});

for (const recovery of ['agent_end', 'recheck']) test(`an owned correction resumes after late host drainage through ${recovery}`, async t => {
  let finished = false, reviews = 0, f;
  f = await fixture(t, { reconciliation: { intervalMs: 5, maxRetries: 2, escalationMs: 40 },
    waitTerminal: async (_record, runId, deadlineAt) => {
      if (runId === 'original') return { runId, status: 'ok' };
      while (Date.now() < deadlineAt) { if (finished) return { runId, status: 'ok' }; await pause(5); }
      return null;
    }, review: async record => {
      reviews++;
      if (reviews === 1) { await f.manager.correction(record, 'repair', Date.now()+10000, 'stop-1'); return { reviewStatus: 'DEVIATION' }; }
      return { reviewStatus: 'PASS' };
    } });
  const id = f.identity(`late-correction-${recovery}`);
  await f.manager.started(id, 'original');
  await f.manager.candidate(id, { runId: 'original', text: 'draft', reviewBudgetMs: 10000 }); await f.manager.drain();
  await f.manager.started(id, 'repair', null);
  await f.manager.candidate(id, { runId: 'repair', text: 'fixed', reviewBudgetMs: 10000, terminalBudgetMs: 20 });
  for (let i=0; i<100 && !f.manager.snapshot(id).reconciliation?.escalatedAt; i++) await pause(10);
  assert.equal(f.manager.snapshot(id).reason, 'HOST_RUN_RECONCILIATION_ESCALATED');
  assert.equal(reviews, 1, 'agent_end alone must not start a review before public drainage');
  finished = true;
  if (recovery === 'agent_end') await f.manager.candidate(id, { runId: 'repair', text: 'fixed',
    completion: { runId: 'repair', success: true, event: 'agent_end' }, reviewBudgetMs: 10000, terminalBudgetMs: 1000 });
  else { const record = f.manager.snapshot(id); await f.manager.recheck(id, { runId: 'repair', version: record.version, actor: 'test-operator' }); }
  for (let i=0; i<100 && f.manager.snapshot(id).phase !== 'IDLE'; i++) await pause(10);
  const record = f.manager.snapshot(id);
  assert.equal(record.phase, 'IDLE'); assert.equal(record.reviewStatus, 'PASS');
  assert.equal(reviews, 2); assert.equal(record.reconciliation, null); assert.equal(f.sent.length, 0);
  assert.equal(f.errors.length, 0);
});

test('explicit owner cancellation still cancels an unbounded correction', async t => {
  let cancelled = 0, f;
  f = await fixture(t, { cancelCorrection: async (_record, runId) => { assert.equal(runId, 'repair-unbounded'); cancelled++; },
    review: async record => { await f.manager.correction(record, 'repair-unbounded', Date.now() + 10000, 'stop-1'); return { reviewStatus: 'DEVIATION' }; } });
  const id = f.identity('cancel-unbounded'); await f.manager.started(id, 'original');
  await f.manager.candidate(id, { runId: 'original', text: 'done', reviewBudgetMs: 10000 }); await f.manager.drain();
  await f.manager.started(id, 'repair-unbounded', null);
  await f.manager.release(id, 'USER_DISABLED'); await f.manager.drain();
  assert.equal(cancelled, 1); assert.equal(f.manager.snapshot(id).phase, 'IDLE');
});

test('task history retains target, unknown dispatch, actual start and final review across reload', async t => {
  const f = await fixture(t, { review: async () => ({ reviewStatus: 'UNVERIFIED', reasonCode: 'STOP_STAGE_METRICS_UNDECLARED',
    reviewSummary: { groundTruthVersion: 2, status: 'UNVERIFIED', scopeSelection: { fullObjectCount: 4, selectedObjectCount: 0 } } }) });
  const a = f.identity('a'), b = f.identity('b');
  const task = await f.manager.defer(a, { sourceId: 'control:one', text: 'insertion sort' }); await f.manager.drain();
  assert.equal(f.manager.snapshot(a).history[0].status, 'QUEUED');
  assert.equal(f.manager.snapshot(a).history[0].id, task.id);
  assert.equal(f.manager.get(b), undefined);
  const runId = f.sent[0].runId; await f.manager.started(a, runId);
  assert.equal(f.manager.snapshot(a).history[0].status, 'RUNNING');
  await f.manager.candidate(a, { runId, text: 'done', reviewBudgetMs: 10000 }); await f.manager.drain();
  const record = f.manager.snapshot(a);
  assert.equal(record.history[0].status, 'FINISHED'); assert.equal(record.history[0].reviewStatus, 'UNVERIFIED');
  assert.equal(record.pending.length, 0); assert.equal(record.reviewSummary.scopeSelection.fullObjectCount, 4);
  const recovered = createPostRunDispatcher({ directoryFor: () => f.root, defaultDirectory: f.root, validate: async () => true,
    sendUser: async () => { throw new Error('finished tasks cannot replay'); } });
  t.after(() => recovered.dispose()); await recovered.load();
  assert.equal(recovered.snapshot(a).history[0].status, 'FINISHED');
  assert.equal(recovered.snapshot(a).reviewSummary.groundTruthVersion, 2);
});

test('an unknown dispatch stays visible with one history record and never reports execution completion', async t => {
  const f = await fixture(t, { sendUser: async () => { throw new Error('lost response'); } });
  const id = f.identity('a'); await f.manager.defer(id, { sourceId: 'one', text: 'new work' }); await f.manager.drain();
  await f.manager.defer(id, { sourceId: 'one', text: 'new work' });
  assert.equal(f.manager.snapshot(id).history.length, 1);
  assert.equal(f.manager.snapshot(id).history[0].status, 'UNKNOWN');
  assert.equal(f.manager.snapshot(id).history[0].endedAt, undefined);
});

test("normal host terminal precedes review; deferred input never waits and survives correction priority", async t => {
  const terminal = deferred(), reviewed = deferred(); let reviews = 0, f;
  f = await fixture(t, { waitTerminal: () => terminal.promise, review: async record => {
    reviews++; await f.manager.correction(record, "repair-1", Date.now() + 10000, "stop-1"); reviewed.resolve();
    return { reviewStatus: "DEVIATION" };
  } });
  const id = f.identity("a");
  await f.manager.started(id, "run-1");
  const task = await f.manager.defer(id, { sourceId: "user-2", text: "next" });
  await f.manager.candidate(id, { runId: "run-1", text: "finished", reviewBudgetMs: 10000 });
  assert.equal(f.manager.snapshot(id).phase, "FINALIZING"); assert.equal(reviews, 0);
  terminal.resolve({ status: "ok" }); await reviewed.promise; await f.manager.drain();
  assert.equal(reviews, 1); assert.equal(f.manager.snapshot(id).phase, "WAIT_CORRECTION"); assert.equal(f.sent.length, 0);
  await f.manager.mutate(id, { id: task.id, revision: task.revision, text: "changed next" });
  await f.manager.started(id, "repair-1");
  await f.manager.candidate(id, { runId: "repair-1", text: "fixed", reviewBudgetMs: 10000, needsReview: false });
  await f.manager.drain();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].text, "changed next");
  assert.equal(f.manager.snapshot(id).phase, "USER_DISPATCHING");
});

test("A reviewing never blocks B; deleting A's pending task does not cancel review", async t => {
  const gate = deferred(), started = deferred();
  const f = await fixture(t, { review: async () => { started.resolve(); await gate.promise; return { reviewStatus: "PASS" }; } });
  const a = f.identity("a"), b = f.identity("b");
  await f.manager.started(a, "run-a");
  const task = await f.manager.defer(a, { sourceId: "pending-a", text: "pending A" });
  await f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 }); await started.promise;
  await f.manager.defer(b, { sourceId: "pending-b", text: "pending B" });
  await f.manager.mutate(a, { id: task.id, revision: 1, remove: true });
  assert.equal(f.manager.snapshot(a).phase, "REVIEWING");
  gate.resolve(); await f.manager.drain();
  assert.deepEqual(f.sent.map(x => x.sessionId), ["b"]); assert.equal(f.manager.snapshot(a).phase, "IDLE");
});

test("duplicate terminal and incoming events are idempotent; stale revisions cannot edit or delete", async t => {
  let reviews = 0;
  const f = await fixture(t, { review: async () => { reviews++; return { reviewStatus: "PASS" }; } });
  const a = f.identity("a"); await f.manager.started(a, "run-a");
  const task = await f.manager.defer(a, { sourceId: "m", text: "v1" });
  await f.manager.defer(a, { sourceId: "m", text: "v1" });
  assert.equal(f.manager.snapshot(a).pending.length, 1);
  await f.manager.mutate(a, { id: task.id, revision: 1, text: "v2" });
  await assert.rejects(f.manager.mutate(a, { id: task.id, revision: 1, remove: true }), { code: "CONFLICT" });
  await Promise.all([1, 2].map(() => f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 })));
  await f.manager.drain(); assert.equal(reviews, 1); assert.equal(f.sent[0].text, "v2");
  await assert.rejects(f.manager.mutate(a, { id: task.id, revision: 2, remove: true }), { code: "CONFLICT" });
});

test("reset fences a delayed review result and keeps another session independent", async t => {
  const gate = deferred(), started = deferred();
  const f = await fixture(t, { review: async () => { started.resolve(); await gate.promise; return { reviewStatus: "PASS" }; } });
  const a = f.identity("a"); await f.manager.started(a, "run-a");
  await f.manager.defer(a, { text: "not after reset" });
  await f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 }); await started.promise;
  await f.manager.close(a); gate.resolve(); await f.manager.drain();
  assert.equal(f.manager.snapshot(a).phase, "CLOSED"); assert.equal(f.sent.length, 0);
  assert.equal(f.manager.get(f.identity("new-incarnation")), undefined);
});

test("review concurrency is bounded and queue wait consumes the review deadline", async t => {
  const gate = deferred(), started = deferred(); let calls = 0;
  const f = await fixture(t, { concurrency: 1, review: async () => { calls++; started.resolve(); await gate.promise; return { reviewStatus: "PASS" }; } });
  const a = f.identity("a"), b = f.identity("b");
  await f.manager.started(a, "run-a"); await f.manager.started(b, "run-b");
  await f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 }); await started.promise;
  await f.manager.candidate(b, { runId: "run-b", text: "done", reviewBudgetMs: 40 });
  // The absolute review budget remains 40ms. Under concurrent filesystem
  // load its expiry still needs asynchronous persistence/queue settlement;
  // observe that terminal state rather than promise a 100ms wall-clock turn.
  const settlementDeadline = Date.now() + 2000;
  while (f.manager.snapshot(b).phase !== "IDLE" && Date.now() < settlementDeadline) await pause(10);
  assert.equal(f.manager.snapshot(b).phase, "IDLE");
  assert.equal(f.manager.snapshot(b).reviewStatus, "UNVERIFIED"); assert.equal(calls, 1);
  gate.resolve(); await f.manager.drain();
});

test("recovery does not resend an unknown user dispatch and preserves later pending tasks", async t => {
  const f = await fixture(t, { sendUser: async () => { throw new Error("lost ACK"); } });
  const a = f.identity("a"); await f.manager.defer(a, { sourceId: "1", text: "first" }); await f.manager.drain();
  await f.manager.defer(a, { sourceId: "2", text: "second" });
  let resends = 0;
  const recovered = createPostRunDispatcher({ directoryFor: () => f.root, defaultDirectory: f.root,
    validate: async () => true, waitTerminal: async () => ({ status: "timeout" }), review: async () => {},
    sendUser: async () => { resends++; } });
  t.after(() => recovered.dispose());
  await recovered.load(); await recovered.drain();
  const r = recovered.snapshot(a);
  assert.equal(resends, 0); assert.equal(r.dispatching.status, "UNKNOWN"); assert.equal(r.pending[0].text, "second");
  assert.equal(r.reason, "HOST_RUN_RECONCILIATION_REQUIRED");
});

test("host terminal reader rejects a different run and accepts only a trustworthy terminal", async () => {
  const calls = []; let count = 0;
  const api = { runtime: { gateway: { request: async (method, params) => {
    calls.push({ method, params }); return { runId: "r", status: ++count === 1 ? "timeout" : "ok" };
  } } } };
  assert.equal((await waitPostRunTerminal(api, {}, "r", Date.now() + 2000)).status, "ok");
  assert.equal(calls.length, 2); assert.equal(calls[0].method, "agent.wait");
  api.runtime.gateway.request = async () => ({ runId: "wrong", status: "ok" });
  await assert.rejects(waitPostRunTerminal(api, {}, "r", Date.now() + 2000), /IDENTITY/);
});

test('a transient terminal-read failure retries only the same read and preserves the actual error terminal', async () => {
  const calls = [], terminal = { runId: 'original', status: 'error', error: 'The native run failed' };
  const request = async (method, params) => {
    calls.push({ method, params });
    if (calls.length === 1) throw Object.assign(new Error('Temporary transport timeout'), { name: 'GatewayTransportError', kind: 'timeout' });
    if (calls.length === 2) throw Object.assign(new Error('Abnormal connection close'), { name: 'GatewayTransportError', kind: 'closed', code: 1006 });
    return terminal;
  };
  assert.equal(await waitPostRunTerminal({}, {}, 'original', Date.now() + 2000, undefined, request), terminal);
  assert.equal(calls.length, 3);
  assert(calls.every(call => call.method === 'agent.wait' && call.params.runId === 'original'));
});

test('authorization, unknown protocol failures and a different terminal remain failures without retry', async () => {
  for (const error of [Object.assign(new Error('Unauthorized'), { name: 'GatewayTransportError', kind: 'closed', code: 1008 }),
    Object.assign(new Error('Invalid request'), { name: 'GatewayClientRequestError', code: 'INVALID_REQUEST' }), new Error('Unknown host failure')]) {
    let calls = 0;
    await assert.rejects(waitPostRunTerminal({}, {}, 'original', Date.now() + 1000, undefined, async () => { calls++; throw error; }), value => value === error);
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(waitPostRunTerminal({}, {}, 'original', Date.now() + 1000, undefined, async () => {
    if (++calls === 1) throw Object.assign(new Error('Transient'), { name: 'GatewayTransportError', kind: 'timeout' });
    return { runId: 'replacement', status: 'ok' };
  }), /HOST_TERMINAL_IDENTITY_MISMATCH/u);
  assert.equal(calls, 2);
});

test('terminal-read retry still obeys cancellation and the unchanged overall deadline', async () => {
  const controller = new AbortController(), cancelled = new Error('Original owner cancelled'); let calls = 0;
  const request = async () => { calls++; throw Object.assign(new Error('Transient'), { name: 'GatewayTransportError', kind: 'timeout' }); };
  const pending = waitPostRunTerminal({}, {}, 'original', Date.now() + 2000, controller.signal, request);
  controller.abort(cancelled);
  await assert.rejects(pending, value => value === cancelled);
  assert.equal(calls, 0, 'cancellation before the scheduled request prevents any RPC');
  let entered;
  const started = new Promise(resolve => { entered = resolve; }), running = new AbortController();
  const active = waitPostRunTerminal({}, {}, 'original', Date.now() + 2000, running.signal, async () => {
    calls++; entered(); throw Object.assign(new Error('Transient'), { name: 'GatewayTransportError', kind: 'timeout' });
  });
  await started; running.abort(cancelled);
  await assert.rejects(active, value => value === cancelled);
  assert.equal(calls, 1, 'an in-flight read never retries after cancellation');
  calls = 0;
  const result = await waitPostRunTerminal({}, {}, 'original', Date.now() + 150, undefined, request).then(value => value, () => null);
  assert.equal(result, null);
  assert(calls <= 2);
});

test("unknown host terminal holds later tasks instead of starting them beside an unfinished run", async t => {
  const f = await fixture(t, { waitTerminal: async () => null });
  const a = f.identity("a"); await f.manager.started(a, "run-a");
  await f.manager.defer(a, { text: "later" });
  await f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 });
  await f.manager.drain();
  assert.equal(f.sent.length, 0); assert.equal(f.manager.snapshot(a).phase, "FINALIZING");
  assert.equal(f.manager.snapshot(a).reason, "HOST_RUN_RECONCILIATION_REQUIRED");
});

test("recovery checks the admitted corrective run instead of treating its ended parent as idle", async t => {
  let first;
  const f = await fixture(t, { review: async record => {
    await f.manager.correction(record, "queued-repair", Date.now() + 10000, "stop"); return { reviewStatus: "DEVIATION" };
  } });
  const a = f.identity("a"); await f.manager.started(a, "parent");
  await f.manager.defer(a, { text: "later" });
  await f.manager.candidate(a, { runId: "parent", text: "done", reviewBudgetMs: 10000 }); await f.manager.drain();
  await f.manager.dispose();
  const recovered = createPostRunDispatcher({ directoryFor: () => f.root, defaultDirectory: f.root, validate: async () => true,
    waitTerminal: async (_id, runId) => { first = runId; return { status: "timeout" }; },
    review: async () => assert.fail("An uncertain repair cannot be reviewed"), sendUser: () => assert.fail("Repair is still uncertain") });
  t.after(() => recovered.dispose());
  await recovered.load(); await recovered.drain();
  assert.equal(first, "queued-repair"); assert.equal(recovered.snapshot(a).pending.length, 1);
});

test("FIFO review slots are fair and cancellation does not release a slot twice", async () => {
  const pool = createPostRunReviewPool(1), first = deferred(), trace = [];
  const options = { deadlineAt: Date.now() + 10000 };
  const a = pool.run(async () => { trace.push("a"); await first.promise; }, options);
  const b = pool.run(async () => { trace.push("b"); }, options);
  const c = pool.run(async () => { trace.push("c"); }, options);
  await pause(10); assert.deepEqual(trace, ["a"]); first.resolve();
  await Promise.all([a, b, c]); assert.deepEqual(trace, ["a", "b", "c"]);
});

test("disposing a scheduler never waits for a terminal reader that ignores cancellation", async t => {
  const f = await fixture(t, { waitTerminal: () => new Promise(() => {}) });
  const a = f.identity("a"); await f.manager.started(a, "run-a");
  await f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 });
  await pause(10); const start = Date.now(); await f.manager.dispose();
  assert(Date.now() - start < 1000); assert.equal(f.manager.snapshot(a).phase, "FINALIZING");
});

test("reset during delayed scope validation cannot reopen review or dispatch a waiting task", async t => {
  const entered = deferred(), gate = deferred(); let reviewed = 0;
  const f = await fixture(t, { validate: async () => { entered.resolve(); await gate.promise; return true; },
    review: async () => { reviewed++; return { reviewStatus: "PASS" }; } });
  const a = f.identity("a"); await f.manager.started(a, "run-a"); await f.manager.defer(a, { text: "later" });
  await f.manager.candidate(a, { runId: "run-a", text: "done", reviewBudgetMs: 10000 });
  await entered.promise; await f.manager.close(a); gate.resolve(); await f.manager.drain();
  assert.equal(f.manager.snapshot(a).phase, "CLOSED"); assert.equal(reviewed, 0); assert.equal(f.sent.length, 0);
});

test("third-party host dispatch uses native authentication only after a definite pre-dispatch denial", async () => {
  const calls = []; let nativeCalls = 0;
  const api = { runtime: { gateway: { request: async () => {
    nativeCalls++; throw new Error("Gateway requests are only available to bundled or trusted official plugins.");
  } } } };
  const request = createPostRunHostRequester(api, { compatibility: async () => ({ callGatewayFromCli: async (...args) => {
    calls.push(args); return { runId: "r" };
  } }) });
  await request("agent.wait", { runId: "r" }); await request("chat.send", { idempotencyKey: "r" });
  assert.equal(nativeCalls, 1); assert.equal(calls.length, 2);
  assert.deepEqual(calls[0][3].scopes, ["operator.read", "operator.write"]); assert.equal(calls[0][1].json, true);
  const uncertain = createPostRunHostRequester({ runtime: { gateway: { request: async () => { throw new Error("ACK lost"); } } } },
    { compatibility: async () => assert.fail("An uncertain dispatch must never be sent through a second transport") });
  await assert.rejects(uncertain("chat.send", {}), /ACK lost/u);
});

test("concurrent first registration and duplicate receipt create only one pending task and host intent", async t => {
  const f = await fixture(t), a = f.identity("new");
  const results = await Promise.all(Array.from({ length: 5 }, () => f.manager.defer(a, { sourceId: "one", text: "only once" })));
  await f.manager.drain();
  assert.equal(new Set(results.map(r => r.id)).size, 1); assert.equal(f.sent.length, 1);
  assert.equal(f.manager.list().sessions.length, 1); assert.equal(f.errors.length, 0);
});
