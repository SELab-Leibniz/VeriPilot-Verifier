// Shared semantic contract for the single workspace reviewer and retained
// development classification protocol. No legacy worker dependency is needed.
export const completionProperties = {
  completionClaim: { type: 'boolean', description: 'Whether the original reply claims the requested scope is complete; this is not an acceptance verdict.' },
  requiredUserInput: { type: ['string', 'null'], maxLength: 768, description: 'Include only a necessary unresolved user decision; otherwise omit. Optional improvements are not prerequisites.' },
  externalBlocker: { type: ['string', 'null'], maxLength: 768, description: 'Include only a concrete unresolved external blocker; otherwise omit.' },
};
export const COMPLETION_INSTRUCTIONS = [
  'Choose the scope from the current work order and the original assistant completion report. Read completionReport.files when the report is provided as file pointers.',
  'A turn can complete a workflow stage of a larger task. When a reply completes planning artifacts and puts required implementation in a later phase, use STAGE_COMPLETE with the applicable allowed stage. Use INTERMEDIATE if that stage has no allowed label.',
  'Use TASK_COMPLETE when the reply claims delivery of the whole requested result. This includes a finished document-only task and a full delivery with optional follow-up work. A missing test receipt or a defect found during review does not narrow a whole-task completion claim.',
  'WAITING_FOR_USER requires a necessary unresolved user decision. BLOCKED_EXTERNAL requires a concrete blocker.',
  'With classificationContract=2 submit a boolean completionClaim. Include requiredUserInput or externalBlocker only for a real unresolved prerequisite. Include stage only for STAGE_COMPLETE. Never send the string "null" for absent values.',
].join(' ');

export function validateStopClassification(value, { contract, allowedStages = [] } = {}) {
  const invalid = message => { throw Object.assign(new Error(message), { code: 'STOP_CLASSIFICATION_INVALID' }); };
  if (contract === 2) {
    if (typeof value.completionClaim !== 'boolean') invalid('A structured completion claim assessment is required');
    if (value.stopClassification === 'WAITING_FOR_USER' && (value.completionClaim || !value.requiredUserInput?.trim()))
      invalid('Waiting requires a necessary unresolved user decision; optional follow-ups cannot narrow completed scope');
    if (value.stopClassification === 'BLOCKED_EXTERNAL' && (value.completionClaim || !value.externalBlocker?.trim()))
      invalid('External blocking requires an unresolved concrete blocker');
    if (['TASK_COMPLETE', 'STAGE_COMPLETE'].includes(value.stopClassification) && (!value.completionClaim || value.requiredUserInput?.trim() || value.externalBlocker?.trim()))
      invalid('Completion cannot have unresolved prerequisites');
    if (value.stopClassification === 'INTERMEDIATE' && value.completionClaim) invalid('A completion claim requires completion scope assessment');
  }
  if (value.stopClassification === 'STAGE_COMPLETE') {
    if (!value.stage?.trim() || !allowedStages.includes(value.stage)) invalid('Stage must match the frozen workflow scope');
  } else if (value.stage != null) invalid('Only STAGE_COMPLETE owns a stage');
}
