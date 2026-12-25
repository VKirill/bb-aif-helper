import type {
  EnsureFeatureBranchInput,
  EnsureFeatureBranchResult,
  EnsureTaskWorktreeInput,
  EnsureTaskWorktreeResult,
  RestorePersistedBranchInput,
} from "../shared/gitIsolation.js";
import { callHost } from "./host-client.js";
import type { HwaGitStatus, HwaVerifyCommitPushedResult } from "./host-contract.js";
import { resolveGitOverride, toHostGitOverride } from "./settings-overlay.js";

export {
  BranchIsolationError,
  buildBranchName,
  isBranchIsolationError,
  slugifyTitle,
  type EnsureFeatureBranchInput,
  type EnsureFeatureBranchResult,
  type EnsureTaskWorktreeInput,
  type EnsureTaskWorktreeResult,
  type RestorePersistedBranchInput,
} from "../shared/gitIsolation.js";
export type { DirtyFileEntry, HwaGitStatus, HwaVerifyCommitPushedResult } from "./host-contract.js";

export function isGitRepo(projectRoot: string): Promise<boolean> {
  return callHost("hwaIsGitRepo", projectRoot, { projectRoot });
}

export function getCurrentBranch(projectRoot: string): Promise<string | null> {
  return callHost("hwaGetCurrentBranch", projectRoot, { projectRoot });
}

export function getHeadCommitSha(projectRoot: string): Promise<string | null> {
  return callHost("hwaGetHeadCommitSha", projectRoot, { projectRoot });
}

export function countCommitsBetween(
  projectRoot: string,
  baseSha: string,
  headSha: string,
): Promise<number | null> {
  return callHost("hwaCountCommitsBetween", projectRoot, {
    projectRoot,
    baseSha,
    headSha,
  });
}

export function branchExists(projectRoot: string, branchName: string): Promise<boolean> {
  return callHost("hwaBranchExists", projectRoot, { projectRoot, branchName });
}

export function workingTreeClean(projectRoot: string): Promise<boolean> {
  return callHost("hwaWorkingTreeClean", projectRoot, { projectRoot });
}

export function describeDirtyWorkingTree(projectRoot: string): Promise<string | null> {
  return callHost("hwaDescribeDirtyWorkingTree", projectRoot, { projectRoot });
}

export async function projectUsesSharedBranchIsolation(projectRoot: string): Promise<boolean> {
  const gitOverride = toHostGitOverride(await resolveGitOverride({ projectRoot }));
  return callHost("hwaProjectUsesSharedBranchIsolation", projectRoot, {
    projectRoot,
    ...(gitOverride ? { gitOverride } : {}),
  });
}

export async function projectSupportsTaskWorktrees(projectRoot: string): Promise<boolean> {
  const gitOverride = toHostGitOverride(await resolveGitOverride({ projectRoot }));
  return callHost("hwaProjectSupportsTaskWorktrees", projectRoot, {
    projectRoot,
    ...(gitOverride ? { gitOverride } : {}),
  });
}

export async function assertWorkingTreeClean(
  projectRoot: string,
  branchName: string | null,
): Promise<void> {
  await callHost("hwaAssertWorkingTreeClean", projectRoot, { projectRoot, branchName });
}

export async function assertCurrentBranch(
  projectRoot: string,
  expected: string,
): Promise<void> {
  await callHost("hwaAssertCurrentBranch", projectRoot, { projectRoot, expected });
}

export async function validateBranchName(
  projectRoot: string,
  branchName: string,
): Promise<void> {
  await callHost("hwaValidateBranchName", projectRoot, { projectRoot, branchName });
}

export async function ensureFeatureBranch(
  input: EnsureFeatureBranchInput,
): Promise<EnsureFeatureBranchResult> {
  const gitOverride =
    input.gitOverride ??
    toHostGitOverride(await resolveGitOverride({ taskId: input.taskId, projectRoot: input.projectRoot }));
  const res = await callHost("hwaEnsureFeatureBranch", input.projectRoot, {
    ...input,
    ...(gitOverride ? { gitOverride } : {}),
  });
  return {
    action: res.action,
    branchName: res.branchName,
    ...(res.reason !== null ? { reason: res.reason } : {}),
  };
}

export async function restorePersistedBranch(
  input: RestorePersistedBranchInput,
): Promise<void> {
  const gitOverride =
    input.gitOverride ??
    toHostGitOverride(await resolveGitOverride({ taskId: input.taskId, projectRoot: input.projectRoot }));
  await callHost("hwaRestorePersistedBranch", input.projectRoot, {
    ...input,
    ...(gitOverride ? { gitOverride } : {}),
  });
}

export async function ensureTaskWorktree(
  input: EnsureTaskWorktreeInput,
): Promise<EnsureTaskWorktreeResult> {
  const gitOverride =
    input.gitOverride ??
    toHostGitOverride(await resolveGitOverride({ taskId: input.taskId, projectRoot: input.projectRoot }));
  const res = await callHost("hwaEnsureTaskWorktree", input.projectRoot, {
    ...input,
    ...(gitOverride ? { gitOverride } : {}),
  });
  return {
    action: res.action,
    branchName: res.branchName,
    worktreePath: res.worktreePath,
    ...(res.reason !== null ? { reason: res.reason } : {}),
  };
}

export function buildTaskWorktreePath(
  projectRoot: string,
  branchName: string,
  taskId: string,
): Promise<string> {
  return callHost("hwaBuildTaskWorktreePath", projectRoot, {
    projectRoot,
    branchName,
    taskId,
  });
}

export function getGitStatus(projectRoot: string): Promise<HwaGitStatus> {
  return callHost("hwaGitStatus", projectRoot, { projectRoot });
}

export function getChangedFilesBetween(
  projectRoot: string,
  baseSha: string,
  headSha: string,
): Promise<string[]> {
  return callHost("hwaGitChangedFiles", projectRoot, {
    projectRoot,
    baseSha,
    headSha,
  });
}

export function verifyCommitPushed(
  projectRoot: string,
  expectedSha: string,
  branchName?: string | null,
): Promise<HwaVerifyCommitPushedResult> {
  return callHost("hwaVerifyCommitPushed", projectRoot, {
    projectRoot,
    expectedSha,
    ...(branchName ? { branchName } : {}),
  });
}
