const byId = run => new Map(run?.cases.map(row => [row.id, row]));

// The host qualifies these IDs on the task-start baseline and this witness.
// Both trial records must be complete before an absent case can count as lost.
export function compareRepositoryWitness({ ids, original, current, testInputsUnchanged }) {
  const before = byId(original), after = byId(current);
  const newIds = [...after.keys()].some(id => !before.has(id));
  return ids.map(id => {
    const old = before.get(id), next = after.get(id);
    const result = { id, original: old?.status ?? 'UNVERIFIED', current: next?.status ?? 'UNVERIFIED' };
    const unverified = reason => ({ ...result, status: 'UNVERIFIED', reason });
    if (!original?.complete) return unverified(original?.reason ?? 'ORIGINAL_SUITE_INCOMPLETE');
    if (!current?.complete) return unverified(current?.reason ?? 'CURRENT_SUITE_INCOMPLETE');
    if (old?.status !== 'FAIL') return unverified('ORIGINAL_TEST_DID_NOT_REPRODUCE');
    if ((!next && !newIds) || next?.status === 'IGNORED') return { ...result, status: 'DEGRADED', current: 'NOT_RUN' };
    if (!next) return unverified('CURRENT_TEST_ID_UNALIGNED');
    if (next.status === 'PASS') return { ...result, status: 'DEGRADED' };
    if (next.status !== 'FAIL') return unverified('CURRENT_TEST_RESULT_UNVERIFIED');

    // A same-name failure may be a different assertion. Any assertion identity
    // must come from a source location tied to that actual runner event.
    if (old.failureAssertionId && next.failureAssertionId) return old.failureAssertionId === next.failureAssertionId
      ? { ...result, status: 'RETAINED' } : unverified('FAILURE_ASSERTION_CHANGED');
    if (testInputsUnchanged) return { ...result, status: 'RETAINED' };
    return unverified('FAILURE_ASSERTION_UNVERIFIED');
  });
}
