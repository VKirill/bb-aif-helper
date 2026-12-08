import type {
  EnsureFeatureBranchInput,
  EnsureFeatureBranchResult,
  EnsureTaskWorktreeInput,
  EnsureTaskWorktreeResult,
  RestorePersistedBranchInput,
} from "../shared/gitIsolation.js";
import { callHost } from "./host-client.js";
import type { HwaGitStatus } from "./host-contract.js";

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
export type { DirtyFileEntry, HwaGitStatus } from "./host-contract.js";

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

export function projectUsesSharedBranchIsolation(projectRoot: string): Promise<boolean> {
  return callHost("hwaProjectUsesSharedBranchIsolation", projectRoot, { projectRoot });
}

export function projectSupportsTaskWorktrees(projectRoot: string): Promise<boolean> {
  return callHost("hwaProjectSupportsTaskWorktrees", projectRoot, { projectRoot });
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
  const res = await callHost("hwaEnsureFeatureBranch", input.projectRoot, input);
  return {
    action: res.action,
    branchName: res.branchName,
    ...(res.reason !== null ? { reason: res.reason } : {}),
  };
}

export async function restorePersistedBranch(
  input: RestorePersistedBranchInput,
): Promise<void> {
  await callHost("hwaRestorePersistedBranch", input.projectRoot, input);
}

export async function ensureTaskWorktree(
  input: EnsureTaskWorktreeInput,
): Promise<EnsureTaskWorktreeResult> {
  const res = await callHost("hwaEnsureTaskWorktree", input.projectRoot, input);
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
