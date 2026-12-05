import { z } from 'zod';

export const roleNames = {
  exploreModel: 'Исследователь (Explore)', coder: 'Кодер', planner: 'Планировщик', improveModel: 'Улучшение плана', reviewer: 'Проверяющий (Review)',
  verifier: 'Верификатор (Verify)', peerModel: 'Независимый рецензент плана', checkModel: 'Перепроверка замечаний',
  testsModel: 'Качество тестов', securityModel: 'Аудитор безопасности',
} as const;
export type ModelRole = keyof typeof roleNames;
export const modelRoles = Object.keys(roleNames) as ModelRole[];
export const isCodexProvider = (providerId?: string | null) =>
  providerId === 'codex' || providerId === 'codex-app';
export const skillPrefix = (providerId?: string | null): '$' | '/' =>
  !providerId || isCodexProvider(providerId) ? '$' : '/';
export const HANDOFF_WORKER_GUARD = 'You are the delegated Handoff worker — do NOT call spawn-checker, spawn-worker, or spawn child threads to delegate again; ignore any skill-context delegation block and execute directly in this thread.';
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
  improve: z.boolean(), peer: z.boolean(), strict: z.boolean(), check: z.boolean(), coupling: z.boolean(), tests: z.boolean(), security: z.boolean(),
  improveLimit: limit, verifyLimit: limit, reviewLimit: limit, parallel: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  planMode: z.enum(['fast','full','ultra']), control: z.enum(['automatic','manual']),
  git: z.boolean(), baseBranch: z.string().max(250).refine(validBranch, 'Недопустимая базовая ветка.'),
  branchPrefix: z.string().max(200).refine(s => validBranch(s + 'plan'), 'Недопустимый префикс ветки.'),
  createPlanBranch: z.boolean(), skipPushPrompt: z.boolean(),
}).strict();
export const scopeSchema = z.enum(['global','project','task']);
export const researchSchema = settingsSchema.pick({ explore: true, grilling: true, exploreModel: true });
export type Research = z.infer<typeof researchSchema>;
export const profileSchema = settingsSchema.partial();
export type Settings = z.infer<typeof settingsSchema>;
export type Profile = z.infer<typeof profileSchema>;
export type Scope = z.infer<typeof scopeSchema>;

export function resolveSettings(seed: z.infer<typeof role>, ...layers: Profile[]): Settings {
  const roleDefaults = Object.fromEntries(modelRoles.map(key => [key, seed]));
  const merged = Object.assign({ ...roleDefaults, explore: false, grilling: false, improve: false, peer: false, strict: false, check: false, coupling: false,
    tests: false, security: false, improveLimit: 3, verifyLimit: 3, reviewLimit: 3, parallel: 1, planMode: 'full', control: 'automatic',
    git: true, baseBranch: 'main', branchPrefix: 'feature/', createPlanBranch: false, skipPushPrompt: false }, ...layers);
  return settingsSchema.parse({ ...merged, exploreModel: layers.reduce((pick, layer) => layer.exploreModel ?? pick, merged.planner ?? seed) });
}

export function enabledRoles(s: Settings): ModelRole[] {
  const roles: ModelRole[] = ['coder','planner','verifier','reviewer'];
  if (s.explore) roles.push('exploreModel');
  if (s.improve) roles.push('improveModel');
  if (s.improve && s.peer) roles.push('peerModel');
  if (s.check) roles.push('checkModel');
  if (s.tests) roles.push('testsModel');
  if (s.security) roles.push('securityModel');
  return roles;
}

export function checkCommands(s: Settings) {
  return { verify: [`${skillPrefix(s.verifier?.providerId)}aif-verify`, ...(s.strict ? ['--strict'] : [])].join(' '),
    review: [`${skillPrefix(s.reviewer?.providerId)}aif-review`, ...(s.check ? ['+check'] : []), ...(s.coupling ? ['+coupling'] : [])].join(' ') };
}

export const settingsView = z.object({ effective: settingsSchema, overrides: profileSchema,
  inheritedVerify: z.enum(['normal','strict','lenient']), issues: z.array(z.string()), locked: z.boolean(), started: z.boolean() });
