import { arr, bool, obj, opt, str } from "@harsi/core";
import type {
  ReviewLoopInput,
  ReviewLoopOutput,
  ReviewerVerdict,
  WorkflowContext,
} from "./types.js";

export const ReviewerVerdictSchema = obj({
  approved: bool(),
  summary: str(),
  issues: opt(arr(str())),
});

/**
 * Built-in starter workflow function: developer -> optional shell gate ->
 * reviewer (`workflow_result` validated) loop up to `maxRounds`.
 */
export async function executeReviewLoop(
  wfCtx: WorkflowContext,
  input: ReviewLoopInput,
): Promise<ReviewLoopOutput> {
  const maxRounds = Math.max(1, input.maxRounds ?? 3);
  const developerRole = input.developerRole ?? "developer";
  const reviewerRole = input.reviewerRole ?? "reviewer";

  let feedback = "";
  let lastDeveloperOutput = "";
  let lastVerdict: ReviewerVerdict = {
    approved: false,
    summary: "Review loop did not execute any rounds.",
    issues: [],
  };
  let roundsExecuted = 0;

  for (let round = 1; round <= maxRounds; round += 1) {
    roundsExecuted = round;

    const devPrompt =
      round === 1
        ? `Implement the following task:\n${input.task}`
        : `Round ${round} fix required.\nOriginal task:\n${input.task}\n\nFeedback from previous round:\n${feedback}`;

    const devRes = await wfCtx.agent<string>(devPrompt, {
      role: developerRole,
      stepKey: `review_loop.round_${round}.developer`,
    });
    lastDeveloperOutput = devRes.text || String(devRes.output ?? "");

    if (input.shellGate) {
      const gateRes = await wfCtx.shell(input.shellGate, {
        stepKey: `review_loop.round_${round}.shell_gate`,
        allowNonZeroExit: true,
      });
      if (gateRes.exitCode !== 0) {
        feedback = [
          `Shell gate failed (command: ${input.shellGate}, exitCode=${gateRes.exitCode}):`,
          gateRes.stderr || gateRes.stdout || "non-zero exit status",
        ].join("\n");
        lastVerdict = {
          approved: false,
          summary: `Shell gate failed on round ${round}`,
          issues: [feedback],
        };
        continue;
      }
    }

    const criteriaSection = input.criteria
      ? `\nAcceptance criteria:\n${input.criteria}`
      : "";
    const reviewPrompt = [
      `Review the implementation for task:\n${input.task}${criteriaSection}`,
      `Developer summary (round ${round}):\n${lastDeveloperOutput}`,
      `Call \`workflow_result\` with { approved: boolean, summary: string, issues?: string[] }.`,
    ].join("\n\n");

    const revRes = await wfCtx.agent<ReviewerVerdict>(reviewPrompt, {
      role: reviewerRole,
      schema: ReviewerVerdictSchema,
      stepKey: `review_loop.round_${round}.reviewer`,
    });
    lastVerdict = revRes.output;

    if (lastVerdict.approved) {
      return {
        approved: true,
        rounds: roundsExecuted,
        summary: lastVerdict.summary,
        ...(lastVerdict.issues !== undefined ? { issues: lastVerdict.issues } : {}),
        lastDeveloperOutput,
      };
    }

    const issueList =
      lastVerdict.issues && lastVerdict.issues.length > 0
        ? `\nIssues:\n- ${lastVerdict.issues.join("\n- ")}`
        : "";
    feedback = `Reviewer rejected round ${round}: ${lastVerdict.summary}${issueList}`;
  }

  return {
    approved: false,
    rounds: roundsExecuted,
    summary: lastVerdict.summary,
    ...(lastVerdict.issues !== undefined ? { issues: lastVerdict.issues } : {}),
    lastDeveloperOutput,
  };
}
