import { parseDocument, YAMLMap } from 'yaml';
import { z } from 'zod';

const BCP47_TAG = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;

function validBranchName(value: string): boolean {
  return !!value && !value.startsWith('-') && !value.includes('..') && !value.includes('@{') && value !== '@' &&
    !/[\x00-\x20\x7f~^:?*[\\]/.test(value) && !value.endsWith('.') &&
    value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export const aifConfigLanguageSchema = z.object({
  ui: z.string().trim().min(2).max(20).refine(v => BCP47_TAG.test(v), 'Некорректный код языка (например, ru или en).'),
  artifacts: z.string().trim().min(2).max(20).refine(v => BCP47_TAG.test(v), 'Некорректный код языка (например, ru или en).'),
  technical_terms: z.enum(['keep', 'mixed', 'translate']),
}).strict();

export const aifConfigWorkflowSchema = z.object({
  explore_mode: z.enum(['regular', 'ultra']),
  plan_mode: z.enum(['ask', 'fast', 'full', 'ultra']),
  improve_check: z.boolean(),
  fix_mode: z.enum(['ask', 'now', 'plan']),
  fix_patch: z.boolean(),
  auto_create_dirs: z.boolean(),
  plan_id_format: z.enum(['slug', 'sequential']),
  plan_structure: z.enum(['classic', 'task-based']),
  analyze_updates_architecture: z.boolean(),
  architecture_updates_roadmap: z.boolean(),
  verify_mode: z.enum(['strict', 'normal', 'lenient']),
}).strict();

export const aifConfigGitSchema = z.object({
  enabled: z.boolean(),
  base_branch: z.string().trim().min(1).max(250).refine(validBranchName, 'Недопустимая базовая ветка.'),
  create_branches: z.boolean(),
  branch_prefix: z.string().trim().max(200).refine(s => s === '' || validBranchName(s + 'plan'), 'Недопустимый префикс ветки.'),
  skip_push_after_commit: z.boolean(),
  strict_base_update: z.boolean(),
}).strict();

export const aifProjectConfigDataSchema = z.object({
  language: aifConfigLanguageSchema,
  workflow: aifConfigWorkflowSchema,
  git: aifConfigGitSchema,
}).strict();
export type AifProjectConfigData = z.infer<typeof aifProjectConfigDataSchema>;

export const aifProjectConfigPatchSchema = z.object({
  language: aifConfigLanguageSchema.partial().optional(),
  workflow: aifConfigWorkflowSchema.partial().optional(),
  git: aifConfigGitSchema.partial().optional(),
}).strict();
export type AifProjectConfigPatch = z.infer<typeof aifProjectConfigPatchSchema>;

export const aifProjectConfigHostResultSchema = z.object({
  exists: z.boolean(),
  configured: z.boolean(),
  trackedInGit: z.boolean().nullable(),
  gitIgnored: z.boolean(),
  config: aifProjectConfigDataSchema,
  error: z.string().nullable(),
}).strict();
export type AifProjectConfigHostResult = z.infer<typeof aifProjectConfigHostResultSchema>;

export const aifProjectConfigViewSchema = aifProjectConfigHostResultSchema.extend({
  activeHandoffLock: z.boolean(),
}).strict();
export type AifProjectConfigView = z.infer<typeof aifProjectConfigViewSchema>;

export const DEFAULT_AIF_PROJECT_CONFIG: AifProjectConfigData = {
  language: {
    ui: 'en',
    artifacts: 'en',
    technical_terms: 'keep',
  },
  workflow: {
    explore_mode: 'regular',
    plan_mode: 'ask',
    improve_check: false,
    fix_mode: 'ask',
    fix_patch: true,
    auto_create_dirs: true,
    plan_id_format: 'slug',
    plan_structure: 'classic',
    analyze_updates_architecture: true,
    architecture_updates_roadmap: true,
    verify_mode: 'normal',
  },
  git: {
    enabled: true,
    base_branch: 'main',
    create_branches: true,
    branch_prefix: 'feature/',
    skip_push_after_commit: false,
    strict_base_update: false,
  },
};

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function normLang(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().toLowerCase();
  return trimmed && BCP47_TAG.test(trimmed) ? trimmed : fallback;
}

function normEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

function normBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

function normBranch(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return validBranchName(trimmed) ? trimmed : fallback;
}

function normPrefix(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed === '' || validBranchName(trimmed + 'plan') ? trimmed : fallback;
}

/**
 * Parse `.ai-factory/config.yaml` into the normalized subset managed by the settings UI.
 * Invalid/missing fields fall back to canonical AI Factory 2.23 defaults.
 */
export function parseAifProjectConfig(rawYaml: string): { config: AifProjectConfigData; error: string | null } {
  const doc = parseDocument(rawYaml, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    return {
      config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
      error: `Некорректный YAML в .ai-factory/config.yaml: ${doc.errors[0]?.message ?? 'синтаксическая ошибка'}`,
    };
  }
  const root = doc.toJS({ maxAliasCount: 20 });
  if (root !== null && (typeof root !== 'object' || Array.isArray(root))) {
    return {
      config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
      error: 'Корень .ai-factory/config.yaml должен быть YAML-объектом.',
    };
  }
  const obj = asObj(root);
  const lang = asObj(obj.language);
  const wf = asObj(obj.workflow);
  const git = asObj(obj.git);

  const ui = normLang(lang.ui, DEFAULT_AIF_PROJECT_CONFIG.language.ui);
  const artifacts = normLang(lang.artifacts, ui);
  const rawTech = typeof lang.technical_terms === 'string' ? lang.technical_terms.trim().toLowerCase() : '';
  const technical_terms = rawTech === 'translate' || rawTech === 'mixed' ? rawTech : 'keep';

  return {
    config: {
      language: { ui, artifacts, technical_terms },
      workflow: {
        explore_mode: normEnum(wf.explore_mode, ['regular', 'ultra'] as const, DEFAULT_AIF_PROJECT_CONFIG.workflow.explore_mode),
        plan_mode: normEnum(wf.plan_mode, ['ask', 'fast', 'full', 'ultra'] as const, DEFAULT_AIF_PROJECT_CONFIG.workflow.plan_mode),
        improve_check: normBool(wf.improve_check, DEFAULT_AIF_PROJECT_CONFIG.workflow.improve_check),
        fix_mode: normEnum(wf.fix_mode, ['ask', 'now', 'plan'] as const, DEFAULT_AIF_PROJECT_CONFIG.workflow.fix_mode),
        fix_patch: normBool(wf.fix_patch, DEFAULT_AIF_PROJECT_CONFIG.workflow.fix_patch),
        auto_create_dirs: normBool(wf.auto_create_dirs, DEFAULT_AIF_PROJECT_CONFIG.workflow.auto_create_dirs),
        plan_id_format: normEnum(wf.plan_id_format, ['slug', 'sequential'] as const, DEFAULT_AIF_PROJECT_CONFIG.workflow.plan_id_format),
        plan_structure: normEnum(wf.plan_structure, ['classic', 'task-based'] as const, DEFAULT_AIF_PROJECT_CONFIG.workflow.plan_structure),
        analyze_updates_architecture: normBool(wf.analyze_updates_architecture, DEFAULT_AIF_PROJECT_CONFIG.workflow.analyze_updates_architecture),
        architecture_updates_roadmap: normBool(wf.architecture_updates_roadmap, DEFAULT_AIF_PROJECT_CONFIG.workflow.architecture_updates_roadmap),
        verify_mode: normEnum(wf.verify_mode, ['strict', 'normal', 'lenient'] as const, DEFAULT_AIF_PROJECT_CONFIG.workflow.verify_mode),
      },
      git: {
        enabled: normBool(git.enabled, DEFAULT_AIF_PROJECT_CONFIG.git.enabled),
        base_branch: normBranch(git.base_branch, DEFAULT_AIF_PROJECT_CONFIG.git.base_branch),
        create_branches: normBool(git.create_branches, DEFAULT_AIF_PROJECT_CONFIG.git.create_branches),
        branch_prefix: normPrefix(git.branch_prefix, DEFAULT_AIF_PROJECT_CONFIG.git.branch_prefix),
        skip_push_after_commit: normBool(git.skip_push_after_commit, DEFAULT_AIF_PROJECT_CONFIG.git.skip_push_after_commit),
        strict_base_update: normBool(git.strict_base_update, DEFAULT_AIF_PROJECT_CONFIG.git.strict_base_update),
      },
    },
    error: null,
  };
}

/**
 * Applies a partial patch to `.ai-factory/config.yaml` using YAML AST (`parseDocument`),
 * preserving all existing comments, blank lines, section order, `paths.*`, `rules.*`,
 * `warmup.*`, and `writing.*` untouched.
 */
export function applyAifConfigYamlPatch(rawYaml: string, patch: AifProjectConfigPatch): string {
  const validated = aifProjectConfigPatchSchema.parse(patch);
  const isEmpty = rawYaml.trim().length === 0;
  const doc = parseDocument(isEmpty ? '{}\n' : rawYaml, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new Error(`Невозможно обновить некорректный YAML: ${doc.errors[0]?.message ?? 'синтаксическая ошибка'}`);
  }
  if (!doc.contents || !(doc.contents instanceof YAMLMap)) {
    throw new Error('Корень .ai-factory/config.yaml должен быть YAML-объектом.');
  }

  const sections: Array<['language' | 'workflow' | 'git', Record<string, unknown> | undefined]> = [
    ['language', validated.language],
    ['workflow', validated.workflow],
    ['git', validated.git],
  ];

  for (const [sectionName, entries] of sections) {
    if (!entries) continue;
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) continue;
      const normalized = sectionName === 'language' && (key === 'ui' || key === 'artifacts') && typeof value === 'string'
        ? value.trim().toLowerCase()
        : value;
      doc.setIn([sectionName, key], normalized);
    }
  }

  const out = doc.toString({ lineWidth: 0 });
  return out.endsWith('\n') ? out : `${out}\n`;
}
