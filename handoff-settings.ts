import { z } from 'zod';
import type { DelegationChoice, DelegationState } from './model.ts';

export const roleNames = {
  exploreModel: 'Исследователь (Explore)', coder: 'Кодер', planner: 'Планировщик', improveModel: 'Улучшение плана', reviewer: 'Проверяющий (Review)',
  verifier: 'Верификатор (Verify)', peerModel: 'Независимый рецензент плана', checkModel: 'Перепроверка замечаний',
  testsModel: 'Качество тестов', securityModel: 'Аудитор безопасности',
  fixerModel: 'Фиксер 1-го уровня (L1)', fixerStrongModel: 'Фиксер 2-го уровня (L2)',
} as const;
export type ModelRole = keyof typeof roleNames;
export const modelRoles = Object.keys(roleNames) as ModelRole[];
export const isCodexProvider = (providerId?: string | null) =>
  providerId === 'codex' || providerId === 'codex-app';
export const skillPrefix = (providerId?: string | null): '$' | '/' =>
  !providerId || isCodexProvider(providerId) ? '$' : '/';
export const HANDOFF_WORKER_GUARD = 'You are the delegated Handoff worker — do NOT call spawn-checker, spawn-worker, or spawn child threads to delegate again; ignore any skill-context delegation block and execute directly in this thread.';
export function handoffWorkerHeader(
  runId: string,
  root?: string | null,
  extra?: { branchPrepared?: boolean; branchName?: string | null; readOnly?: boolean },
): string[] {
  return [
    'HANDOFF_MODE: 1',
    `HANDOFF_TASK_ID: ${runId}`,
    ...(extra?.branchPrepared !== undefined ? [`HANDOFF_BRANCH_PREPARED: ${extra.branchPrepared ? '1' : '0'}`] : []),
    ...(extra?.branchPrepared && extra.branchName ? [`HANDOFF_BRANCH_NAME: ${extra.branchName}`] : []),
    'Autonomous Handoff mode: true.',
    'Do not ask interactive questions. Do not perform external Handoff MCP sync yourself.',
    HANDOFF_WORKER_GUARD,
    ...(root ? [
      `IMPORTANT: Your working directory is ${root}`,
      extra?.readOnly
        ? 'All file reads, searches, and commands must stay within this directory. Read-only: do NOT modify files, switch branches, or commit.'
        : 'All file reads, edits, and commands must stay within this directory. Do NOT navigate to parent directories or other projects.',
    ] : []),
  ];
}
export const selection = z.object({ providerId: z.string().trim().min(1).max(100), model: z.string().trim().min(1).max(200),
  // Older stored profiles omitted this field when the provider default was selected.
  reasoningLevel: z.string().min(1).max(100).nullable().default(null),
  serviceTier: z.string().min(1).max(100).nullable().optional() }).strict();
const role = selection.nullable();
const limit = z.number().int().positive();
function validBranch(value: string) {
  return !!value && !value.startsWith('-') && !value.includes('..') && !value.includes('@{') && value !== '@' &&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(value) && !value.endsWith('.') &&
    value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock'));
}
export const settingsSchema = z.object({
  explore: z.boolean(), grilling: z.boolean(), exploreModel: role,
  coder: role, planner: role, improveModel: role, reviewer: role, verifier: role,
  peerModel: role, checkModel: role, testsModel: role, securityModel: role,
  fixerModel: role, fixerStrongModel: role,
  improve: z.boolean(), peer: z.boolean(), strict: z.boolean(), check: z.boolean(), coupling: z.boolean(), tests: z.boolean(), security: z.boolean(),
  improveLimit: limit, verifyLimit: limit, reviewLimit: limit,
  fixLimit: z.number().int().min(0), fixEscalateAfter: z.number().int().min(0),
  parallel: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  planMode: z.enum(['fast','full','ultra']), control: z.enum(['automatic','manual']),
  git: z.boolean(), baseBranch: z.string().max(250).refine(validBranch, 'Недопустимая базовая ветка.'),
  branchPrefix: z.string().max(200).refine(s => validBranch(s + 'plan'), 'Недопустимый префикс ветки.'),
  createPlanBranch: z.boolean(), skipPushPrompt: z.boolean(),
}).strict();
export const GIT_SETTING_KEYS = ['git', 'baseBranch', 'createPlanBranch', 'branchPrefix', 'skipPushPrompt'] as const;
export const projectGitSchema = settingsSchema.pick({
  git: true,
  baseBranch: true,
  createPlanBranch: true,
  branchPrefix: true,
  skipPushPrompt: true,
});
export type ProjectGit = z.infer<typeof projectGitSchema>;
export const DEFAULT_PROJECT_GIT: ProjectGit = {
  git: true,
  baseBranch: 'main',
  createPlanBranch: false,
  branchPrefix: 'feature/',
  skipPushPrompt: false,
};
export const scopeSchema = z.enum(['global','project','task']);
export const researchSchema = settingsSchema.pick({ explore: true, grilling: true, exploreModel: true });
export type Research = z.infer<typeof researchSchema>;
export const profileSchema = settingsSchema.partial();
export type Settings = z.infer<typeof settingsSchema>;
export type Profile = z.infer<typeof profileSchema>;
export type Scope = z.infer<typeof scopeSchema>;

type BbDelegationChoice = Extract<DelegationChoice, { mode: 'bb' }>;

function toRoleSelection(choice: BbDelegationChoice): z.infer<typeof selection> {
  return {
    providerId: choice.providerId,
    model: choice.model,
    reasoningLevel: choice.reasoning ?? null,
    ...(choice.tier ? { serviceTier: choice.tier } : {}),
  };
}

/** Maps project delegation settings (`choice`, `verify`, `review`) into a Handoff settings layer without overwriting roles left on `self`. */
export function delegationToHandoffLayer(delegation: DelegationState | null | undefined): Profile {
  if (!delegation) return {};
  const profile: Profile = {};
  if (delegation.choice.mode === 'bb') {
    profile.coder = toRoleSelection(delegation.choice);
    const p = delegation.choice.parallel;
    profile.parallel = p === 2 || p === 3 || p === 4 ? p : 1;
  }
  if (delegation.verify.mode === 'bb') {
    profile.verifier = toRoleSelection(delegation.verify);
  }
  if (delegation.review.mode === 'bb') {
    profile.reviewer = toRoleSelection(delegation.review);
  }
  return profile;
}

/** Returns `true` when `overrides` defines none of the Git keys, so project Git defaults are inherited. */
export function isGitInherited(overrides: Profile | null | undefined): boolean {
  if (!overrides) return true;
  return GIT_SETTING_KEYS.every(key => !Object.hasOwn(overrides, key) || overrides[key] === undefined);
}

/** Returns a shallow copy of `profile` with legacy Handoff overrides removed for the given shared delegation roles. */
export function stripSharedRoleOverrides(profile: Profile, roles: readonly ('implement' | 'verify' | 'review')[]): Profile {
  const copy: Profile = { ...profile };
  for (const roleName of roles) {
    if (roleName === 'implement') {
      delete copy.coder;
      delete copy.parallel;
    } else if (roleName === 'verify') {
      delete copy.verifier;
    } else if (roleName === 'review') {
      delete copy.reviewer;
    }
  }
  return copy;
}

export function parseStoredSettings(raw: unknown): Settings {
  const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return settingsSchema.parse({
    fixerModel: null,
    fixerStrongModel: null,
    fixLimit: 3,
    fixEscalateAfter: 1,
    ...record,
  });
}

export function resolveSettings(seed: z.infer<typeof role>, ...layers: Profile[]): Settings {
  const roleDefaults = Object.fromEntries(modelRoles.map(key => [key, key === 'fixerModel' || key === 'fixerStrongModel' ? null : seed]));
  const merged = Object.assign({ ...roleDefaults, explore: false, grilling: false, improve: false, peer: false, strict: false, check: false, coupling: false,
    tests: false, security: false, improveLimit: 3, verifyLimit: 3, reviewLimit: 3, fixLimit: 3, fixEscalateAfter: 1, parallel: 1, planMode: 'full', control: 'automatic',
    git: true, baseBranch: 'main', branchPrefix: 'feature/', createPlanBranch: false, skipPushPrompt: false }, ...layers);
  return settingsSchema.parse({ ...merged, exploreModel: layers.reduce((pick, layer) => layer.exploreModel ?? pick, merged.planner ?? seed) });
}

export type FixSelection = {
  selection: NonNullable<Settings['coder']>;
  tier: 'L1' | 'L2';
  escalated: boolean;
};

/**
 * Selects the model for fix attempt `attemptNo` (1-based).
 * Attempts `1..fixEscalateAfter` use Tier L1 (`fixerModel ?? coder`);
 * attempts `> fixEscalateAfter` escalate to Tier L2 (`fixerStrongModel ?? fixerModel ?? coder`).
 */
export function selectFixModel(settings: Settings, attemptNo: number): FixSelection | null {
  const l1 = settings.fixerModel ?? settings.coder;
  const l2 = settings.fixerStrongModel ?? l1;
  const shouldEscalate = attemptNo > settings.fixEscalateAfter;
  const chosen = shouldEscalate ? l2 : l1;
  if (!chosen) return null;
  const isDistinctL2 = shouldEscalate && !!settings.fixerStrongModel;
  return {
    selection: chosen,
    tier: isDistinctL2 ? 'L2' : 'L1',
    escalated: isDistinctL2,
  };
}

export function enabledRoles(s: Settings): ModelRole[] {
  const roles: ModelRole[] = ['coder','planner','verifier','reviewer'];
  if (s.explore) roles.push('exploreModel');
  if (s.improve) roles.push('improveModel');
  if (s.improve && s.peer) roles.push('peerModel');
  if (s.check) roles.push('checkModel');
  if (s.tests) roles.push('testsModel');
  if (s.security) roles.push('securityModel');
  if (s.fixerModel) roles.push('fixerModel');
  if (s.fixerStrongModel) roles.push('fixerStrongModel');
  return roles;
}

export function checkCommands(s: Settings) {
  return { verify: [`${skillPrefix(s.verifier?.providerId)}aif-verify`, ...(s.strict ? ['--strict'] : [])].join(' '),
    review: [`${skillPrefix(s.reviewer?.providerId)}aif-review`, ...(s.check ? ['+check'] : []), ...(s.coupling ? ['+coupling'] : [])].join(' ') };
}

export function compactBrief(brief: unknown, maxChars = 3_000): string {
  const full = JSON.stringify(brief);
  if (full.length <= maxChars) return full;
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return full.slice(0, maxChars) + '…';
  const rec = brief as Record<string, unknown>;
  const slim: Record<string, unknown> = {};
  for (const key of ['slug', 'goal', 'constraints', 'outOfScope', 'criteria', 'research']) {
    if (rec[key] !== undefined) slim[key] = rec[key];
  }
  if (Array.isArray(rec.decisions)) {
    slim.decisions = rec.decisions.map(d => (d && typeof d === 'object' && 'decision' in d ? (d as { decision: unknown }).decision : d));
  }
  const encoded = JSON.stringify(slim);
  return encoded.length <= maxChars ? encoded : encoded.slice(0, maxChars) + '…';
}

export const settingsView = z.object({
  effective: settingsSchema,
  overrides: profileSchema,
  inheritedVerify: z.enum(['normal', 'strict', 'lenient']),
  inheritedGit: projectGitSchema.default(DEFAULT_PROJECT_GIT),
  gitInherited: z.boolean().default(true),
  issues: z.array(z.string()),
  locked: z.boolean(),
  started: z.boolean(),
});
