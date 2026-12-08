import type { AifProjectGit } from "../shared/projectConfig.js";

export type HandoffCommitMode = "none" | "commit" | "commit_and_push";

export interface HandoffGitOverride {
  enabled: boolean;
  base_branch: string;
  branch_prefix: string;
  create_branches: boolean;
  skip_push_after_commit: boolean;
  commitMode: HandoffCommitMode;
}

export interface HandoffRuntimeSettingsResolver {
  resolveVerifyMaxFixAttempts?: (taskId: string) => Promise<number | null> | number | null;
  resolveGitOverride?: (input: {
    taskId?: string;
    projectRoot: string;
  }) => Promise<HandoffGitOverride | null> | HandoffGitOverride | null;
}

let activeResolver: HandoffRuntimeSettingsResolver | null = null;

export function setHandoffRuntimeSettingsResolver(
  resolver: HandoffRuntimeSettingsResolver | null,
): void {
  activeResolver = resolver;
}

export async function resolveVerifyMaxFixAttemptsOverride(
  taskId: string,
): Promise<number | null> {
  if (!activeResolver?.resolveVerifyMaxFixAttempts) return null;
  const value = await activeResolver.resolveVerifyMaxFixAttempts(taskId);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return Math.min(10, value);
}

export async function resolveGitOverride(input: {
  taskId?: string;
  projectRoot: string;
}): Promise<HandoffGitOverride | null> {
  if (!activeResolver?.resolveGitOverride) return null;
  return (await activeResolver.resolveGitOverride(input)) ?? null;
}

export function toHostGitOverride(
  override: HandoffGitOverride | null | undefined,
): Partial<AifProjectGit> | undefined {
  if (!override) return undefined;
  return {
    enabled: override.enabled,
    base_branch: override.base_branch,
    branch_prefix: override.branch_prefix,
    create_branches: override.create_branches,
    skip_push_after_commit: override.skip_push_after_commit,
  };
}
