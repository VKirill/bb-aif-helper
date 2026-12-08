import type { AifProjectConfig } from "../shared/projectConfig.js";
import { callHost } from "./host-client.js";
import { resolveGitOverride, toHostGitOverride } from "./settings-overlay.js";

export type {
  AifProjectConfig,
  AifProjectGit,
  AifProjectLanguage,
  AifProjectPaths,
  AifProjectTaskDefaults,
  AifProjectWorkflow,
} from "../shared/projectConfig.js";

export async function getProjectConfig(projectRoot: string): Promise<AifProjectConfig> {
  const [raw, gitOverride] = await Promise.all([
    callHost("hwaGetProjectConfig", projectRoot, { projectRoot }),
    resolveGitOverride({ projectRoot }),
  ]);
  const hostGitOverride = toHostGitOverride(gitOverride);
  return {
    paths: raw.paths,
    workflow: raw.workflow,
    git: hostGitOverride ? { ...raw.git, ...hostGitOverride } : raw.git,
    language: raw.language,
    task_defaults: {
      autoMode: raw.task_defaults.autoMode ?? undefined,
      plannerMode: raw.task_defaults.plannerMode ?? undefined,
      skipReview: raw.task_defaults.skipReview ?? undefined,
      useSubagents: raw.task_defaults.useSubagents ?? undefined,
      planTests: raw.task_defaults.planTests ?? undefined,
      maxReviewIterations: raw.task_defaults.maxReviewIterations ?? undefined,
    },
  };
}

export function clearProjectConfigCache(_projectRoot?: string): void {
  // Host owns project config reading without server-side state.
}
