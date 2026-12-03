import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewerAgentPool } from '../lib/openclaw/review-concurrency.mjs';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

test('the shared Agent slot waits for physical settlement and drops cancelled or expired queued work', async () => {
  const pool = createReviewerAgentPool(1);
  const active = deferred(), backend = deferred(), caller = deferred();
  const first = pool.run(track => {
    track(backend.promise);
    active.resolve();
    return caller.promise;
  }, { deadlineAt: Infinity });
  await active.promise;
  caller.resolve('caller finished');
  assert.equal(await first, 'caller finished');

  const controller = new AbortController(), starts = [];
  const queued = (label, options = {}) => pool.run(() => starts.push(label), { deadlineAt: Infinity, ...options });
  const cancelled = assert.rejects(queued('cancelled', { signal: controller.signal }), /cancel this review/u);
  const expired = assert.rejects(queued('expired', { deadlineAt: Date.now() + 25 }), { code: 'REVIEWER_DEADLINE' });
  const next = queued('next'), last = queued('last');
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('cancel this review'));
  await Promise.all([cancelled, expired]);
  assert.deepEqual(starts, []);
  backend.resolve();
  await Promise.all([next, last]);
  assert.deepEqual(starts, ['next', 'last']);
});

test('failed dispatch preparation and a rejected host run both return the Agent slot', async () => {
  const pool = createReviewerAgentPool(1), options = { deadlineAt: Date.now() + 1000 };
  await assert.rejects(pool.run(() => { throw new Error('preparation failed'); }, options), /preparation failed/u);
  await assert.rejects(pool.run(track => {
    const native = Promise.reject(new Error('the host failed'));
    track(native);
    return native;
  }, options), /the host failed/u);
  assert.equal(await pool.run(() => 'ready', options), 'ready');
  for (const invalid of [0, 33, 1.5, '2', null]) assert.throws(() => createReviewerAgentPool(invalid), /agentConcurrency/u);
});

for (const outcome of ['resolve', 'reject']) {
  test('serial cooldown starts at native ' + outcome + ' and serves queued work in order', { timeout: 5000 }, async () => {
    const cooldownMs = 80;
    const pool = createReviewerAgentPool(1, cooldownMs);
    const backend = deferred(), starts = [];
    const first = pool.run(track => {
      track(backend.promise);
      starts.push('first');
      return 'caller finished';
    }, { deadlineAt: Infinity });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(starts, ['first']);
    assert.equal(await first, 'caller finished');

    const second = pool.run(() => {
      starts.push('second');
      return performance.now();
    }, { deadlineAt: Infinity });
    const third = pool.run(() => starts.push('third'), { deadlineAt: Infinity });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(starts, ['first']);
    const settledAt = performance.now();
    backend[outcome](new Error('test native settlement'));
    const startedAt = await second;
    await third;
    assert(startedAt - settledAt >= cooldownMs);
    assert.deepEqual(starts, ['first', 'second', 'third']);
  });
}

test('queued reviews can expire or be cancelled during the cooldown', { timeout: 5000 }, async () => {
  const cooldownMs = 100;
  const pool = createReviewerAgentPool(1, cooldownMs);
  const backend = deferred(), entered = deferred(), controller = new AbortController();
  const first = pool.run(track => {
    track(backend.promise);
    entered.resolve();
    return backend.promise;
  }, { deadlineAt: Infinity });
  await entered.promise;

  const cancelled = assert.rejects(pool.run(() => assert.fail('cancelled review was dispatched'),
    { deadlineAt: Infinity, signal: controller.signal }), /cancel this review/u);
  const expired = assert.rejects(pool.run(() => assert.fail('expired review was dispatched'),
    { deadlineAt: Date.now() + 25 }), { code: 'REVIEWER_DEADLINE' });
  const next = pool.run(() => performance.now(), { deadlineAt: Infinity });
  const settledAt = performance.now();
  backend.resolve();
  await first;

  controller.abort(new Error('cancel this review'));
  await Promise.all([cancelled, expired]);
  assert(await next - settledAt >= cooldownMs);
});

test('time already spent idle counts toward the serial cooldown', { timeout: 5000 }, async () => {
  const cooldownMs = 80;
  const pool = createReviewerAgentPool(1, cooldownMs), options = { deadlineAt: Infinity };
  await pool.run(track => {
    const native = Promise.resolve();
    track(native);
    return native;
  }, options);
  await new Promise(resolve => setTimeout(resolve, cooldownMs + 20));

  let started = false;
  const next = pool.run(() => { started = true; }, options);
  await new Promise(resolve => setImmediate(resolve));
  assert(started);
  await next;
});

test('parallel Agent pools do not delay admission after a native run', { timeout: 5000 }, async () => {
  const pool = createReviewerAgentPool(2, 1000), options = { deadlineAt: Infinity };
  const backend = deferred(), entered = deferred();
  const first = pool.run(track => {
    track(backend.promise);
    entered.resolve();
    return backend.promise;
  }, options);
  await entered.promise;
  await pool.run(track => {
    const native = Promise.resolve();
    track(native);
    return native;
  }, options);

  let started = false;
  const next = pool.run(() => { started = true; }, options);
  await new Promise(resolve => setImmediate(resolve));
  assert(started);
  backend.resolve();
  await Promise.all([first, next]);
});

test('a rejected predispatch invocation does not start a cooldown', { timeout: 5000 }, async () => {
  const pool = createReviewerAgentPool(1, 1000), options = { deadlineAt: Infinity };
  await assert.rejects(pool.run(track => {
    const invocation = Promise.reject(new Error('cancelled before native dispatch'));
    track(invocation, () => false);
    return invocation;
  }, options), /cancelled before native dispatch/u);

  let started = false;
  const next = pool.run(() => { started = true; }, options);
  await new Promise(resolve => setImmediate(resolve));
  assert(started);
  await next;
});

test('Agent cooldown accepts only integer milliseconds within the supported range', () => {
  for (const invalid of [-1, 0.5, '1000', null, NaN, Infinity, 2 ** 31])
    assert.throws(() => createReviewerAgentPool(1, invalid), /agentCooldownMs/u);
  assert.doesNotThrow(() => createReviewerAgentPool(1, 2 ** 31 - 1));
});
