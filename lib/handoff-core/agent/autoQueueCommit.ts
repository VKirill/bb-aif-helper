import { appendTaskActivityLog, findTaskById, getAutoQueueMode, setTaskFields } from "@aif/data";
import { createRuntimeWorkflowSpec, UsageSource } from "@aif/runtime";
import {
  assertCurrentBranch,
  buildCommitPrompt,
  countCommitsBetween,
  describeDirtyWorkingTree,
  getHeadCommitSha,
  isGitRepo,
  logger,
  restorePersistedBranch,
} from "@aif/shared";
import { executeSubagentQuery } from "./subagentQuery.js";
import { StageManualBlockError } from "./stageErrorHandler.js";
import { notifyTaskBroadcast } from "./notifier.js";
import { resolveGitOverride } from "../seam/settings-overlay.js";
import { verifyCommitPushed } from "../seam/host-git.js";

const log = logger("auto-queue-commit");
const PROJECT_SCOPE_APPEND =
  "Project scope rule: work strictly inside the current working directory. " +
  "Do not inspect or modify parent or sibling directories.";

export type AutoQueueCommitOutcome =
  | { status: "not_required" | "not_applicable" | "no_changes"; commitSha: null }
  | { status: "committed"; commitSha: string };

function recordCommitOutcome(
  taskId: string,
  outcome:
    | { status: "committed"; commitSha: string }
    | { status: "no_changes" | "not_applicable"; commitSha: null },
): void {
  const completedAt = new Date().toISOString();
  setTaskFields(taskId, {
    autoQueueCommitStatus: outcome.status,
    commitSha: outcome.commitSha,
    autoQueueCommitError: null,
    autoQueueCommitCompletedAt: completedAt,
    updatedAt: completedAt,
  });
  appendTaskActivityLog(
    taskId,
    outcome.status === "committed"
      ? `[${completedAt}] [auto-queue-commit] Commit verified: ${outcome.commitSha}`
      : `[${completedAt}] [auto-queue-commit] ${outcome.status}`,
  );
  void notifyTaskBroadcast(taskId, "task:updated", {});
  log.info(
    { taskId, status: outcome.status, commitSha: outcome.commitSha },
    "Auto-queue commit gate completed",
  );
}

function blockForCommitFailure(
  taskId: string,
  reason: string,
  err?: unknown,
  options?: { preserveCommitSha?: string | null },
): never {
  const failedAt = new Date().toISOString();
  setTaskFields(taskId, {
    autoQueueCommitStatus: "failed",
    commitSha: options?.preserveCommitSha ?? null,
    autoQueueCommitError: reason,
    autoQueueCommitCompletedAt: null,
    updatedAt: failedAt,
  });
  appendTaskActivityLog(taskId, `[${failedAt}] [auto-queue-commit] Failed: ${reason}`);
  void notifyTaskBroadcast(taskId, "task:updated", {});
  log.error({ taskId, err, reason }, "Auto-queue commit gate failed");
  throw new StageManualBlockError(reason);
}

async function isVerifiedSingleCommit(
  projectRoot: string,
  beforeSha: string | null,
  afterSha: string | null,
): Promise<boolean> {
  if (!afterSha || afterSha === beforeSha) return false;
  if (!beforeSha) return true;
  return (await countCommitsBetween(projectRoot, beforeSha, afterSha)) === 1;
}

function reconcileCleanTree(input: {
  taskId: string;
  projectRoot: string;
  baseSha: string | null;
  currentSha: string | null;
}): AutoQueueCommitOutcome {
  const { taskId, projectRoot, baseSha, currentSha } = input;
  if (currentSha && currentSha !== baseSha) {
    recordCommitOutcome(taskId, { status: "committed", commitSha: currentSha });
    return { status: "committed", commitSha: currentSha };
  }
  recordCommitOutcome(taskId, { status: "no_changes", commitSha: null });
  log.debug({ taskId, projectRoot }, "Auto-queue commit skipped because work tree is clean");
  return { status: "no_changes", commitSha: null };
}

export async function ensureAutoQueueTaskCommit(input: {
  taskId: string;
  projectRoot: string;
  abortSignal?: AbortSignal;
}): Promise<AutoQueueCommitOutcome> {
  const throwIfAborted = () => {
    if (input.abortSignal?.aborted) {
      const err = new Error("Auto-queue commit aborted because task was stopped.");
      err.name = "AbortError";
      throw err;
    }
  };
  throwIfAborted();
  const task = findTaskById(input.taskId);
  if (!task) {
    throw new StageManualBlockError(`Auto-queue commit failed: task ${input.taskId} not found.`);
  }
  if (task.executionOwner !== "ai") {
    if (task.autoQueueCommitStatus === "pending" || task.autoQueueCommitStatus === "running") {
      setTaskFields(task.id, { autoQueueCommitStatus: null, updatedAt: new Date().toISOString() });
      void notifyTaskBroadcast(task.id, "task:updated", {});
    }
    log.debug(
      { taskId: task.id, executionOwner: task.executionOwner },
      "Auto-queue commit skipped for human-owned task",
    );
    return { status: "not_required", commitSha: null };
  }

  if (task.autoQueueCommitStatus === "committed" && task.commitSha) {
    return { status: "committed", commitSha: task.commitSha };
  }
  if (
    task.autoQueueCommitStatus === "no_changes" ||
    task.autoQueueCommitStatus === "not_applicable"
  ) {
    return { status: task.autoQueueCommitStatus, commitSha: null };
  }

  const gitOverride = await resolveGitOverride({
    taskId: task.id,
    projectRoot: input.projectRoot,
  });
  throwIfAborted();
  if (gitOverride && !gitOverride.enabled) {
    if (task.autoQueueCommitStatus === "pending" || task.autoQueueCommitStatus === "running") {
      recordCommitOutcome(task.id, { status: "not_applicable", commitSha: null });
    }
    return { status: "not_applicable", commitSha: null };
  }
  const uiAutoCommit = Boolean(gitOverride && gitOverride.enabled && gitOverride.commitMode !== "none");
  const autoQueueEnabled = getAutoQueueMode(task.projectId);
  if (!autoQueueEnabled && !uiAutoCommit && task.autoQueueCommitStatus == null) {
    return { status: "not_required", commitSha: null };
  }

  const executionRoot = task.worktreePath ?? input.projectRoot;
  if (!(await isGitRepo(executionRoot))) {
    throwIfAborted();
    recordCommitOutcome(task.id, { status: "not_applicable", commitSha: null });
    return { status: "not_applicable", commitSha: null };
  }
  throwIfAborted();

  if (task.branchName && !task.isFix) {
    await restorePersistedBranch({
      projectRoot: executionRoot,
      taskId: task.id,
      persistedBranchName: task.branchName,
    });
    throwIfAborted();
  }

  const currentSha = await getHeadCommitSha(executionRoot);
  throwIfAborted();
  const baseSha = task.autoQueueCommitBaseSha ?? currentSha;
  if (task.autoQueueCommitStatus == null || task.autoQueueCommitBaseSha == null) {
    setTaskFields(task.id, {
      autoQueueCommitStatus: task.autoQueueCommitStatus ?? "pending",
      autoQueueCommitBaseSha: baseSha,
      commitSha: null,
      autoQueueCommitError: null,
      autoQueueCommitCompletedAt: null,
      updatedAt: new Date().toISOString(),
    });
    void notifyTaskBroadcast(task.id, "task:updated", {});
  }

  const shouldPush = gitOverride?.commitMode === "commit_and_push";
  const dirtyBefore = await describeDirtyWorkingTree(executionRoot);
  throwIfAborted();
  log.info(
    {
      taskId: task.id,
      projectId: task.projectId,
      executionRoot,
      baseSha,
      currentSha,
      dirty: Boolean(dirtyBefore),
      shouldPush,
    },
    "Evaluating auto-queue commit gate",
  );

  const hasCommittedWorkOnCleanTree =
    !dirtyBefore &&
    Boolean(currentSha && ((baseSha && currentSha !== baseSha) || task.commitSha === currentSha));

  if (!dirtyBefore && !(shouldPush && hasCommittedWorkOnCleanTree)) {
    return reconcileCleanTree({
      taskId: task.id,
      projectRoot: executionRoot,
      baseSha,
      currentSha,
    });
  }

  if (hasCommittedWorkOnCleanTree && shouldPush && currentSha) {
    const prePushCheck = await verifyCommitPushed(executionRoot, currentSha, task.branchName);
    throwIfAborted();
    if (prePushCheck.pushed) {
      recordCommitOutcome(task.id, { status: "committed", commitSha: currentSha });
      return { status: "committed", commitSha: currentSha };
    }
  }

  setTaskFields(task.id, {
    autoQueueCommitStatus: "running",
    autoQueueCommitError: null,
    updatedAt: new Date().toISOString(),
  });
  void notifyTaskBroadcast(task.id, "task:updated", {});

  const pushOnlyCleanTree = hasCommittedWorkOnCleanTree && shouldPush;
  const prompt = pushOnlyCleanTree
    ? [
        "All task changes are already committed on the current branch and the working tree is clean.",
        "1. Run `git status` to confirm the working tree is clean.",
        "2. Run `git push` on the current branch. Do not force-push, do not amend, do not create empty commits, and never skip git hooks (no --no-verify).",
      ].join("\n")
    : buildCommitPrompt(shouldPush);
  const workflowSpec = createRuntimeWorkflowSpec({
    workflowKind: "commit",
    prompt,
    fallbackSlashCommand: "/aif-commit",
    sessionReusePolicy: "never",
    systemPromptAppend: PROJECT_SCOPE_APPEND,
  });

  let runtimeError: unknown;
  try {
    const executionBoundaryTask = findTaskById(task.id);
    if (!executionBoundaryTask || executionBoundaryTask.executionOwner !== "ai") {
      if (
        executionBoundaryTask &&
        (executionBoundaryTask.autoQueueCommitStatus === "pending" ||
          executionBoundaryTask.autoQueueCommitStatus === "running")
      ) {
        setTaskFields(task.id, { autoQueueCommitStatus: null, updatedAt: new Date().toISOString() });
        void notifyTaskBroadcast(task.id, "task:updated", {});
      }
      log.warn(
        {
          taskId: task.id,
          executionOwner: executionBoundaryTask?.executionOwner ?? null,
        },
        "Auto-queue commit aborted at ownership boundary",
      );
      return { status: "not_required", commitSha: null };
    }
    await executeSubagentQuery({
      taskId: task.id,
      projectRoot: executionRoot,
      agentName: "aif-commit",
      prompt,
      profileMode: "task",
      workflowSpec,
      workflowKind: "commit",
      fallbackSlashCommand: "/aif-commit",
      sessionReusePolicy: "never",
      systemPromptAppend: PROJECT_SCOPE_APPEND,
      usageSource: UsageSource.COMMIT,
    });
  } catch (err) {
    runtimeError = err;
  }
  throwIfAborted();

  if (task.branchName && !task.isFix) {
    try {
      await assertCurrentBranch(executionRoot, task.branchName);
    } catch (err) {
      throwIfAborted();
      return blockForCommitFailure(
        task.id,
        "Auto-queue commit changed the task branch. Restore the task branch and retry.",
        err,
      );
    }
  }
  throwIfAborted();

  const afterSha = await getHeadCommitSha(executionRoot);
  const dirtyAfter = await describeDirtyWorkingTree(executionRoot);
  throwIfAborted();
  if (pushOnlyCleanTree) {
    const preservedSha = !dirtyAfter && afterSha && afterSha === currentSha ? afterSha : null;
    if (!runtimeError && preservedSha) {
      const pushCheck = await verifyCommitPushed(executionRoot, preservedSha, task.branchName);
      throwIfAborted();
      if (pushCheck.pushed) {
        recordCommitOutcome(task.id, { status: "committed", commitSha: preservedSha });
        return { status: "committed", commitSha: preservedSha };
      }
      const unverifiedReason = pushCheck.reason
        ? `Auto-queue git push could not be verified on remote (${pushCheck.reason}). Local commit ${preservedSha.slice(0, 12)} was preserved for retry.`
        : `Auto-queue git push could not be verified on remote. Local commit ${preservedSha.slice(0, 12)} was preserved for retry.`;
      return blockForCommitFailure(task.id, unverifiedReason, undefined, {
        preserveCommitSha: preservedSha,
      });
    }
    const pushReason = runtimeError
      ? "Auto-queue git push failed after task commits were created. Inspect agent logs and retry."
      : "Auto-queue git push altered the working tree or HEAD unexpectedly. Inspect git status and retry.";
    return blockForCommitFailure(task.id, pushReason, runtimeError, {
      preserveCommitSha: preservedSha,
    });
  }
  const commitVerified =
    Boolean(afterSha) &&
    !dirtyAfter &&
    (await isVerifiedSingleCommit(executionRoot, currentSha, afterSha));

  if (commitVerified && afterSha) {
    if (shouldPush) {
      const pushCheck = await verifyCommitPushed(executionRoot, afterSha, task.branchName);
      throwIfAborted();
      if (!pushCheck.pushed) {
        const pushReason = pushCheck.reason
          ? `Auto-queue commit ${afterSha.slice(0, 12)} succeeded locally, but git push could not be verified (${pushCheck.reason}). Retry to push without re-committing.`
          : `Auto-queue commit ${afterSha.slice(0, 12)} succeeded locally, but git push could not be verified. Retry to push without re-committing.`;
        return blockForCommitFailure(task.id, pushReason, runtimeError, {
          preserveCommitSha: afterSha,
        });
      }
    }
    recordCommitOutcome(task.id, { status: "committed", commitSha: afterSha });
    return { status: "committed", commitSha: afterSha };
  }

  const reason = runtimeError
    ? "Auto-queue commit runtime failed before a clean commit was verified. Inspect agent logs and retry."
    : dirtyAfter
      ? "Auto-queue commit left uncommitted changes. Inspect the work tree and retry."
      : "Auto-queue commit did not create exactly one commit. Inspect agent logs and retry.";
  return blockForCommitFailure(task.id, reason, runtimeError);
}
