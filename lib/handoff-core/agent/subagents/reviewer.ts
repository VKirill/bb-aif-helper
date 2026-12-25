import { findProjectById, findTaskById, setTaskFields } from "@aif/data";
import { createRuntimeWorkflowSpec, type RuntimeWorkflowSpec } from "@aif/runtime";
import { getEnv, logger, formatAttachmentsForPrompt } from "@aif/shared";
import { assertCurrentBranch, restorePersistedBranch } from "../gitBranch.js";
import { logActivity } from "../hooks.js";
import {
  resolveEffectiveAutoReviewStrategy,
  resolveReviewSettingsOverride,
} from "../../seam/settings-overlay.js";
import { executeSubagentQuery, startHeartbeat } from "../subagentQuery.js";
import {
  buildStructuredReviewComments,
  createAutoReviewFindingId,
  formatPreviousFindingsForPrompt,
  parseStructuredSidecarOutput,
} from "../reviewContract.js";
import { evaluateReviewCommentsForAutoMode } from "../reviewGate.js";

const log = logger("reviewer");

function extractVerificationSection(reviewComments: string | null): string | null {
  const normalizedComments = reviewComments?.trim();
  if (!normalizedComments) return null;

  const match = /^## Verification\b.*$/m.exec(normalizedComments);
  if (!match || match.index === undefined) return null;

  return normalizedComments.slice(match.index).trim();
}

function preserveVerificationSection(reviewComments: string | null, nextReviewComments: string) {
  const verificationSection = extractVerificationSection(reviewComments);
  if (!verificationSection) {
    return nextReviewComments;
  }

  return `${nextReviewComments.trim()}\n\n${verificationSection}`;
}

async function runSidecar(
  prompt: string,
  taskId: string,
  projectRoot: string,
  agentName: string,
  maxBudgetUsd: number | null,
  useSubagentAgent: boolean,
  workflowSpec: RuntimeWorkflowSpec,
  fallbackSlashCommand?: string,
): Promise<string> {
  const { resultText } = await executeSubagentQuery({
    taskId,
    projectRoot,
    agentName,
    prompt,
    profileMode: "review",
    maxBudgetUsd,
    agent: useSubagentAgent ? agentName : undefined,
    workflowSpec,
    workflowKind: workflowSpec.workflowKind,
    fallbackSlashCommand,
  });
  return resultText;
}

export async function runReviewer(taskId: string, projectRoot: string): Promise<void> {
  const env = getEnv();
  const task = findTaskById(taskId);

  if (!task) {
    log.error({ taskId }, "Task not found for review");
    throw new Error(`Task ${taskId} not found`);
  }

  // Reviewer must diff against the task's feature branch — not whatever HEAD
  // happens to be. Same mandatory-restore contract as implementer/plan-checker.
  if (task.branchName && !task.isFix) {
    await restorePersistedBranch({
      projectRoot,
      taskId,
      persistedBranchName: task.branchName,
    });
    logActivity(taskId, "Agent", `Restored feature branch: ${task.branchName}`);
  }

  const project = findProjectById(task.projectId);
  const sidecarBudget = project?.reviewSidecarMaxBudgetUsd ?? null;
  const useSubagents = task.useSubagents;
  const reviewSettings = await resolveReviewSettingsOverride(taskId);
  const reviewIteration = (task.reviewIterationCount ?? 0) + 1;
  const maxIterations = task.maxReviewIterations ?? env.AGENT_MAX_REVIEW_ITERATIONS;
  const strategy = resolveEffectiveAutoReviewStrategy(
    reviewSettings?.reviewStrategy,
    env.AGENT_AUTO_REVIEW_STRATEGY,
    reviewIteration,
    maxIterations,
  );
  const runSecurityAudit = reviewSettings?.runSecurityAudit ?? true;
  const previousFindings = task.autoReviewState?.findings ?? [];
  const reviewPreviousFindingState = previousFindings.filter((finding) =>
    ["code_review", "review_gate"].includes(finding.source),
  );
  const securityPreviousFindingState = previousFindings.filter(
    (finding) => finding.source === "security_audit",
  );
  const reviewPreviousFindings = formatPreviousFindingsForPrompt(reviewPreviousFindingState);
  const securityPreviousFindings = formatPreviousFindingsForPrompt(securityPreviousFindingState);

  log.info(
    { taskId, title: task.title, useSubagents, strategy, reviewIteration },
    "Starting review stage",
  );

  const scopeConstraint = `IMPORTANT: Your working directory is ${projectRoot}
All file reads, searches, and analysis must stay within this directory. Do NOT navigate to parent directories or other projects.`;

  const reviewOutputContract = `Output contract:
Return markdown only with these exact sections, in this exact order:

## Blocking Findings
- <blocking finding>
or
- none

## Advisories
- <non-blocking advisory>
or
- none

## Previous Findings
- [<id>] resolved | <short closure note>
- [<id>] still_blocking | <short reason>
or
- none

Rules:
- Blocking Findings must list ONLY critical merge-blocking issues (data loss/corruption, security vulnerabilities, broken core user paths, or failing builds/tests/contracts).
- Advisories are non-blocking suggestions, minor edge-case hardening, defensive polish, style, refactors, or follow-ups.
- When Previous Findings Input is not "- none", include an entry in Previous Findings for EVERY listed ID (resolved or still_blocking), and do not repeat resolved items in Blocking Findings.
- Reuse only IDs provided in the Previous Findings input below.
- Do not add any headings before, between, or after these sections.
- Do not use code fences.`;

  const closureGuidance =
    strategy === "closure_first" && reviewIteration > 1
      ? `

Closure-first rework check (iteration ${reviewIteration}): focus on verifying whether every item in Previous Findings Input is resolved and whether the rework introduced any critical regression. Do NOT promote prior Advisories or invent minor edge-case blockers if the previous findings are fixed.`
      : "";

  const reviewPromptBase = `Review the implementation for this task:

${scopeConstraint}

Title: ${task.title}
Description: ${task.description}
Task attachments:
${formatAttachmentsForPrompt(task.attachments)}

Implementation Log:
${task.implementationLog ?? "No implementation log available."}

Auto-review strategy: ${strategy}
Review iteration: ${reviewIteration}

Previous Findings Input:
${reviewPreviousFindings}${closureGuidance}

Review changed code for correctness, regression risks, performance, and maintainability.

${reviewOutputContract}`;

  const securityPromptBase = `Audit the implementation for security risks:

${scopeConstraint}

Title: ${task.title}
Description: ${task.description}
Task attachments:
${formatAttachmentsForPrompt(task.attachments)}

Auto-review strategy: ${strategy}
Review iteration: ${reviewIteration}

Previous Findings Input:
${securityPreviousFindings}${closureGuidance}

Focus on auth, validation, secrets, injection, and unsafe shell/file handling in changed code.

${reviewOutputContract}`;
  const reviewPrompt = useSubagents ? reviewPromptBase : `/aif-review ${reviewPromptBase}`;
  const securityPrompt = useSubagents
    ? securityPromptBase
    : `/aif-security-checklist ${securityPromptBase}`;
  const reviewAgentName = useSubagents ? "review-sidecar" : "aif-review";
  const securityAgentName = useSubagents ? "security-sidecar" : "aif-security-checklist";
  const reviewWorkflow = createRuntimeWorkflowSpec({
    workflowKind: "reviewer",
    prompt: reviewPrompt,
    requiredCapabilities: useSubagents ? ["supportsAgentDefinitions"] : [],
    agentDefinitionName: useSubagents ? reviewAgentName : undefined,
    fallbackSlashCommand: "/aif-review",
    fallbackStrategy: useSubagents ? "slash_command" : "none",
    executionMode: useSubagents ? "native_subagents" : "standard",
    sessionReusePolicy: "new_session",
    systemPromptAppend: scopeConstraint,
  });
  const securityWorkflow = createRuntimeWorkflowSpec({
    workflowKind: "review-security",
    prompt: securityPrompt,
    requiredCapabilities: useSubagents ? ["supportsAgentDefinitions"] : [],
    agentDefinitionName: useSubagents ? securityAgentName : undefined,
    fallbackSlashCommand: "/aif-security-checklist",
    fallbackStrategy: useSubagents ? "slash_command" : "none",
    executionMode: useSubagents ? "native_subagents" : "standard",
    sessionReusePolicy: "new_session",
    systemPromptAppend: scopeConstraint,
  });

  try {
    const heartbeatTimer = startHeartbeat(taskId);

    let reviewResult = "";
    let securityResult = "";
    try {
      if (!runSecurityAudit) {
        reviewResult = await runSidecar(
          reviewPrompt,
          taskId,
          projectRoot,
          reviewAgentName,
          sidecarBudget,
          useSubagents,
          reviewWorkflow,
          "/aif-review",
        );
        securityResult = "Skipped (security audit disabled in Handoff settings).";
      } else if (useSubagents) {
        [reviewResult, securityResult] = await Promise.all([
          runSidecar(
            reviewPrompt,
            taskId,
            projectRoot,
            reviewAgentName,
            sidecarBudget,
            true,
            reviewWorkflow,
            "/aif-review",
          ),
          runSidecar(
            securityPrompt,
            taskId,
            projectRoot,
            securityAgentName,
            sidecarBudget,
            true,
            securityWorkflow,
            "/aif-security-checklist",
          ),
        ]);
      } else {
        reviewResult = await runSidecar(
          reviewPrompt,
          taskId,
          projectRoot,
          reviewAgentName,
          sidecarBudget,
          false,
          reviewWorkflow,
          "/aif-review",
        );
        securityResult = await runSidecar(
          securityPrompt,
          taskId,
          projectRoot,
          securityAgentName,
          sidecarBudget,
          false,
          securityWorkflow,
          "/aif-security-checklist",
        );
      }
    } finally {
      try {
        clearInterval(heartbeatTimer);
      } catch {
        /* safety guard */
      }
    }

    // Post-run drift check: review sidecars must not have switched HEAD.
    if (task.branchName && !task.isFix) {
      await assertCurrentBranch(projectRoot, task.branchName);
    }

    log.info({ taskId, runSecurityAudit }, "Review and security sidecars completed");

    let parsedReview = parseStructuredSidecarOutput(
      reviewResult,
      "code_review",
      reviewPreviousFindingState,
    );
    let parsedSecurity = runSecurityAudit
      ? parseStructuredSidecarOutput(
          securityResult,
          "security_audit",
          securityPreviousFindingState,
        )
      : { blockingFindings: [], advisories: [], previousFindings: [] };

    if (task.autoMode) {
      if (parsedReview && !parsedSecurity && securityPreviousFindingState.length === 0) {
        try {
          const salvaged = await evaluateReviewCommentsForAutoMode({
            taskId,
            projectRoot,
            reviewComments: `## Security Audit\n\n${securityResult}`,
            strategy,
            iteration: reviewIteration,
            previousFindings: [],
          });
          if (salvaged.status === "success" || salvaged.status === "request_changes") {
            parsedSecurity = {
              blockingFindings: salvaged.blockingFindings.map((finding) => ({
                id: createAutoReviewFindingId("security_audit", finding.text),
                source: "security_audit" as const,
                text: finding.text,
              })),
              advisories: [],
              previousFindings: [],
            };
          }
        } catch (salvageErr) {
          log.warn(
            { taskId, err: (salvageErr as Error).message },
            "Security sidecar fallback salvage failed; falling back to legacy combined review format",
          );
        }
      } else if (!parsedReview && parsedSecurity && reviewPreviousFindingState.length === 0) {
        try {
          const salvaged = await evaluateReviewCommentsForAutoMode({
            taskId,
            projectRoot,
            reviewComments: `## Code Review\n\n${reviewResult}`,
            strategy,
            iteration: reviewIteration,
            previousFindings: [],
          });
          if (salvaged.status === "success" || salvaged.status === "request_changes") {
            parsedReview = {
              blockingFindings: salvaged.blockingFindings.map((finding) => ({
                id: createAutoReviewFindingId("code_review", finding.text),
                source: "code_review" as const,
                text: finding.text,
              })),
              advisories: [],
              previousFindings: [],
            };
          }
        } catch (salvageErr) {
          log.warn(
            { taskId, err: (salvageErr as Error).message },
            "Code review sidecar fallback salvage failed; falling back to legacy combined review format",
          );
        }
      }
    }

    const combinedReview =
      parsedReview && parsedSecurity
        ? buildStructuredReviewComments({
            strategy,
            iteration: reviewIteration,
            codeReview: parsedReview,
            securityAudit: parsedSecurity,
            rawCodeReview: reviewResult,
            rawSecurityAudit: securityResult,
          })
        : runSecurityAudit
          ? `## Code Review\n\n${reviewResult}\n\n## Security Audit\n\n${securityResult}`
          : `## Code Review\n\n${reviewResult}`;

    if (!parsedReview || !parsedSecurity) {
      log.warn(
        {
          taskId,
          parsedReview: Boolean(parsedReview),
          parsedSecurity: Boolean(parsedSecurity),
        },
        "Structured review contract not satisfied, falling back to legacy review comment format",
      );
    }

    setTaskFields(taskId, {
      reviewComments: preserveVerificationSection(task.reviewComments, combinedReview),
      updatedAt: new Date().toISOString(),
    });

    logActivity(
      taskId,
      "Agent",
      runSecurityAudit
        ? useSubagents
          ? "review stage complete (review-sidecar + security-sidecar)"
          : "review stage complete (aif-review + aif-security-checklist)"
        : useSubagents
          ? "review stage complete (review-sidecar; security audit disabled)"
          : "review stage complete (aif-review; security audit disabled)",
    );
    log.debug({ taskId }, "Review comments saved to task");
  } catch (err) {
    logActivity(taskId, "Agent", `review stage failed — ${(err as Error).message}`);
    throw err;
  }
}
