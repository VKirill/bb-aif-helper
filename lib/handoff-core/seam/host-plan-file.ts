import { callHost } from "./host-client.js";

export { slugify, generatePlanPath } from "../shared/planPath.js";
export type { GeneratePlanPathOptions } from "../shared/planPath.js";

export interface CanonicalPlanInput {
  projectRoot: string;
  isFix: boolean;
  planPath?: string;
}

export interface SyncCanonicalPlanInput extends CanonicalPlanInput {
  planText: string | null;
}

export function getCanonicalPlanPath(input: CanonicalPlanInput): Promise<string> {
  return callHost("hwaGetCanonicalPlanPath", input.projectRoot, {
    projectRoot: input.projectRoot,
    isFix: input.isFix,
    planPath: input.planPath ?? null,
  });
}

export function syncPlanTextToCanonicalFile(input: SyncCanonicalPlanInput): Promise<string> {
  return callHost("hwaSyncPlanText", input.projectRoot, {
    projectRoot: input.projectRoot,
    isFix: input.isFix,
    planPath: input.planPath ?? null,
    planText: input.planText,
  });
}
