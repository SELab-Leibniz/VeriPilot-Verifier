import { beforeStopDeadline, scheduleStopDeadline } from "../runtime-v2/stop-deadline.mjs";

const monotonicNow = () => performance.now();

export function createReviewSlots(limit, invalidLimitMessage, earliestDispatchAt) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw new Error(invalidLimitMessage);
  let active = 0;
  let cancelWake;
  const queue = new Set();
  function pump() {
    cancelWake?.();
    cancelWake = undefined;
    while (active < limit && queue.size) {
      const startAt = earliestDispatchAt?.();
      if (startAt !== undefined && monotonicNow() < startAt) {
        cancelWake = scheduleStopDeadline(pump, startAt, monotonicNow);
        return;
      }
      const item = queue.values().next().value;
      queue.delete(item);
      active++;
      let released = false;
      item.release = () => {
        if (released) return;
        released = true;
        active--;
        pump();
      };
      item.resolve(item.release);
    }
  }
  return async function acquire({ deadlineAt, signal, code, message }) {
    let item;
    try {
      return await beforeStopDeadline(() => new Promise(resolve => {
        item = { resolve };
        queue.add(item);
        pump();
      }), { deadlineAt, signal, code, message });
    } catch (error) {
      if (item?.release) item.release();
      else if (item && queue.delete(item)) pump();
      throw error;
    }
  };
}

export function createReviewerAgentPool(limit, agentCooldownMs = 0) {
  const maxCooldownMs = 2 ** 31 - 1;
  if (!Number.isSafeInteger(agentCooldownMs) || agentCooldownMs < 0 || agentCooldownMs > maxCooldownMs)
    throw new Error("Invalid agentCooldownMs. Expected an integer from 0 to " + maxCooldownMs + ".");
  const cooldownMs = limit === 1 ? agentCooldownMs : 0;
  let nextDispatchAt;
  const acquire = createReviewSlots(limit, "Invalid agentConcurrency. Expected an integer from 1 to 32.", () => nextDispatchAt);
  return {
    async run(dispatch, { deadlineAt, signal }) {
      const wait = { deadlineAt, signal, code: "REVIEWER_DEADLINE",
        message: "The reviewer deadline was reached while waiting for an RC Agent slot." };
      const release = await acquire(wait);
      let dispatched = false;
      try {
        signal?.throwIfAborted();
        if (Date.now() >= deadlineAt) throw Object.assign(new Error(wait.message), { code: wait.code });
        return await dispatch((native, wasInvoked = () => true) => {
          // A caller can stop waiting before the native run settles.
          dispatched = true;
          const settleSlot = () => {
            if (cooldownMs && wasInvoked()) nextDispatchAt = monotonicNow() + cooldownMs;
            release();
          };
          void native.then(settleSlot, settleSlot);
        });
      } finally {
        if (!dispatched) release();
      }
    },
  };
}
