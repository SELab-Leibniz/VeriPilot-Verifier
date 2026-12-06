import test from "node:test";
import assert from "node:assert/strict";
import { stopFeedbackNotice, savedStopFeedbackNotice } from "../lib/openclaw/stop-feedback-notice.mjs";
import { stopWaitText } from "../lib/openclaw/stop-wait-status.mjs";

const feedback = "FILE_QUALITY_DEVIATION delivery.md: title is missing; the intended subject is unclear.\nEvidence: delivery.md:1";

test("incomplete quality notice survives native settlement without admitting business work", async () => {
  const notice = stopFeedbackNotice({ fileQualityIncomplete: true, feedback });
  const settled = { status: "SETTLED", reviewStatus: "UNVERIFIED", evaluationId: "evaluation", verificationFeedback: notice };
  assert.equal(settled.status, "SETTLED");
  assert.equal(settled.followupStatus, undefined);
  assert.match(stopWaitText(settled), /title is missing/);
  assert.match(stopWaitText(settled), /delivery.md:1/);
  assert.doesNotMatch(stopWaitText(settled), /验收通过/);
});

test("only a matching committed assessment can supply the next normal prompt's historical notice", () => {
  const task = { verification: { assessmentId: "assessment", evaluationId: "evaluation" }, stop: { lastAssessmentId: "evaluation" },
    assessments: { assessment: { verification: { evaluationId: "evaluation" }, result: { stop: { fileQualityIncomplete: true, feedback } } } } };
  assert.equal(savedStopFeedbackNotice(task).evaluationId, "evaluation");
  task.stop.lastAssessmentId = "newer";
  assert.equal(savedStopFeedbackNotice(task), null);
  assert.equal(stopFeedbackNotice({ feedback }), null);
  assert.equal(stopFeedbackNotice({ savedReviewCollection: { completedItems: 1 }, feedback }), feedback);
});

test("a document-only Stop skip is never carried into the next business prompt", () => {
  const skipped = { status: "SKIPPED", reasonCode: "STOP_DOCUMENT_ONLY_CHANGES", verificationIncomplete: true,
    feedback: "[runtime-corrector:status] SKIPPED (STOP_DOCUMENT_ONLY_CHANGES)：只涉及工作流文档。" };
  assert.equal(stopFeedbackNotice(skipped), null);
  const task = { verification: { assessmentId: "assessment", evaluationId: "stop-skip-1" }, stop: { lastAssessmentId: "stop-skip-1" },
    assessments: { assessment: { verification: { evaluationId: "stop-skip-1" }, result: { stop: skipped } } } };
  assert.equal(savedStopFeedbackNotice(task), null);
});

test("an unconfigured stage stays visible without prompting the next coding turn to repair it", () => {
  const stage = { status: "UNVERIFIED", reasonCode: "STOP_STAGE_METRICS_UNDECLARED", verificationIncomplete: true,
    feedback: "该阶段未配置审查指标。请按现有工作流继续原任务。" };
  const evaluationId = "proposal-stage";
  const task = { verification: { assessmentId: "assessment", evaluationId }, stop: { lastAssessmentId: evaluationId },
    assessments: { assessment: { verification: { evaluationId }, result: { stop: stage } } } };
  assert.equal(stopFeedbackNotice(stage), stage.feedback);
  assert.match(stopWaitText({ reviewStatus: stage.status, reasonCode: stage.reasonCode }), /本阶段未配置审查指标/u);
  assert.equal(savedStopFeedbackNotice(task), null);
});

test("native display wrapping retains the existing total feedback limit", () => {
  const message = stopWaitText({ verificationFeedback: "诊断".repeat(10000) });
  assert.ok(Buffer.byteLength(message, "utf8") <= 8192);
});

test("ordinary metric UNVERIFIED and process no-progress notices disclose the failure without dispatching a correction", () => {
  const metric = "UNVERIFIED: runtime proof is missing. See the saved item for details.";
  assert.equal(stopFeedbackNotice({ report: { status: "UNVERIFIED" }, feedback: metric }), metric);
  const stopped = "PROCESS_CORRECTION_NO_PROGRESS: the same scope violation remains; automatic correction stopped.";
  assert.equal(stopFeedbackNotice({ verificationIncomplete: true, feedback: stopped }), stopped);
  assert.match(stopWaitText({ reviewStatus: "UNVERIFIED", reasonCode: "PROCESS_CORRECTION_NO_PROGRESS", verificationFeedback: stopped }), /same scope violation/u);
  assert.match(stopWaitText({ reviewStatus: "UNVERIFIED", reasonCode: "REVIEW_DEADLINE_EXPIRED", verificationFeedback: "Saved 98/110: progress.json" }), /98\/110/u);
  assert.equal(stopFeedbackNotice({ report: { status: "PASS" }, feedback: "Passed." }), null);
});
