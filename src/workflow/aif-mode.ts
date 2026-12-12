import { TOPIC_COMMANDS } from '../chat/suggestions.ts';

export const AIF_MENTION = { provider: 'aif-mode', id: 'aif-mode', label: 'AI Factory' } as const;
export const WORKFLOW_MODES = ['off', 'aif', 'handoff'] as const;
export type WorkflowMode = (typeof WORKFLOW_MODES)[number];

export interface ScopeLocation {
  projectId: string;
  hostId?: string | null;
  path?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  projectName?: string | null;
  explicitSection?: boolean;
}

export interface ResolvedScope {
  projectId: string;
  scopeKey: string;
  scopeLevel: 'project' | 'section';
  scopeLabel: string | null;
  lookupKeys: string[];
}

export function normalizeScopePath(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, '/').replace(/^\/private(?=\/(?:var|tmp)(?:\/|$))/, '');
  if (/^[A-Z]:\//.test(normalized)) normalized = normalized[0].toLowerCase() + normalized.slice(1);
  if (normalized.length > 1 && !/^[a-z]:\/$/.test(normalized)) normalized = normalized.replace(/\/+$/, '');
  return normalized;
}

export function scopePathBasename(raw: string): string | null {
  const normalized = normalizeScopePath(raw);
  if (!normalized || normalized === '/' || /^[a-z]:\/$/.test(normalized)) return null;
  const parts = normalized.split('/').filter(Boolean);
  return parts.at(-1) ?? null;
}

export const projectScopeKey = (projectId: string) => `project:${projectId}`;
export const folderScopeKey = (projectId: string, hostId: string, path: string) =>
  `folder:${projectId}:${hostId}:${normalizeScopePath(path)}`;
export const sectionIdScopeKey = (projectId: string, sectionId: string) =>
  `section:${projectId}:${sectionId}`;

export function scopeLookupKeys(loc: ScopeLocation): string[] {
  const keys: string[] = [];
  if (loc.hostId && loc.path?.trim()) keys.push(folderScopeKey(loc.projectId, loc.hostId, loc.path));
  if (loc.sectionId) keys.push(sectionIdScopeKey(loc.projectId, loc.sectionId));
  keys.push(projectScopeKey(loc.projectId));
  return keys;
}

export function isProjectRootPath(
  hostId: string,
  path: string,
  sources: readonly { hostId: string; path: string }[],
): boolean {
  const target = normalizeScopePath(path);
  return sources.some(s => s.hostId === hostId && normalizeScopePath(s.path) === target);
}

export function resolveCanonicalScope(
  loc: ScopeLocation,
  projectSources: readonly { hostId: string; path: string }[] | null,
): ResolvedScope {
  const lookupKeys = scopeLookupKeys(loc);
  const hasPath = !!loc.hostId && !!loc.path?.trim();
  const isDistinctFolder = hasPath && (
    loc.projectId === 'proj_personal'
    || (!!projectSources && projectSources.length > 0
      ? !isProjectRootPath(loc.hostId!, loc.path!, projectSources)
      : !!loc.explicitSection)
  );
  if (isDistinctFolder) {
    return {
      projectId: loc.projectId,
      scopeKey: folderScopeKey(loc.projectId, loc.hostId!, loc.path!),
      scopeLevel: 'section',
      scopeLabel: loc.sectionName || scopePathBasename(loc.path!),
      lookupKeys,
    };
  }
  if (loc.sectionId) {
    return {
      projectId: loc.projectId,
      scopeKey: sectionIdScopeKey(loc.projectId, loc.sectionId),
      scopeLevel: 'section',
      scopeLabel: loc.sectionName || null,
      lookupKeys,
    };
  }
  return {
    projectId: loc.projectId,
    scopeKey: projectScopeKey(loc.projectId),
    scopeLevel: 'project',
    scopeLabel: loc.projectName || null,
    lookupKeys: [projectScopeKey(loc.projectId)],
  };
}

export function resolveEffectiveWorkflowMode(
  scope: Pick<ResolvedScope, 'projectId' | 'scopeKey' | 'scopeLevel' | 'lookupKeys'>,
  read: (key: string) => WorkflowMode | null,
  legacyProjectAif: boolean,
): { mode: WorkflowMode; matchedKey: string | null; inherited: boolean; projectMode: WorkflowMode } {
  const projKey = projectScopeKey(scope.projectId);
  const projectMode: WorkflowMode = read(projKey) ?? (legacyProjectAif ? 'aif' : 'off');
  for (const key of scope.lookupKeys) {
    const found = read(key);
    if (found) {
      return {
        mode: found,
        matchedKey: key,
        inherited: scope.scopeLevel === 'section' && key !== scope.scopeKey,
        projectMode,
      };
    }
  }
  return {
    mode: projectMode,
    matchedKey: legacyProjectAif ? projKey : null,
    inherited: scope.scopeLevel === 'section',
    projectMode,
  };
}

function formatTopicCommands(): string {
  const names = [...TOPIC_COMMANDS].map(id => `\`/${id}\``);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0] ?? '';
}

export function aifModeInstructions(): string {
  return [
    '## AI Factory mode',
    'This project is run through AI Factory.',
    'At the start read `.ai-factory/DESCRIPTION.md` and `.ai-factory/ARCHITECTURE.md` (or the paths in `.ai-factory/config.yaml` → `paths`).',
    'Drive work with `/aif-plan` → `/aif-implement` → `/aif-verify` → `/aif-commit`; fix bugs with `/aif-fix`.',
    'Follow the rules in `.ai-factory/skill-context/`.',
    'Call `aif_chat_status` at workflow boundaries.',
    `When the next step is ${formatTopicCommands()}, write it with its topic (\`/aif-fix <what to fix>\`), so the chip can send it at once.`,
    'When the next decision depends on outside facts that are not in the code, `DESCRIPTION.md` or `RESEARCH.md` — choosing a library or approach, an error that looks like a known bug in a dependency, or what users complain about and want — offer `/aif-scout "<topic>"` as a next step and name `/aif-scout` nowhere else in that reply, with the topic on one line in double quotes so the chip keeps it whole; the topic holds no double quotes, no other `/aif-` or `$aif-` command and no trailing backslash — if it needs any of them, write bare `/aif-scout` and give the topic in the reply text, naming AI Factory commands there as plain words without `/` or `$` (the aif-implement skill). Do not offer it when one known URL or the codebase answers the question.',
    'This is the default path; a direct owner request to do otherwise wins.',
  ].join('\n');
}

export function nextWorkflowModeCycle(current: WorkflowMode, options?: { canHandoff?: boolean }): WorkflowMode {
  if (current === 'off') return 'aif';
  if (current === 'aif') return options?.canHandoff === false ? 'off' : 'handoff';
  return 'off';
}

export function shouldContribute(input: { enabled: boolean; modeOn: boolean; parentThreadId: string | null }): boolean {
  return input.enabled && input.modeOn && input.parentThreadId === null;
}

const MENTION_TERMS = ['ai factory', 'aif', 'factory', 'фабрика', 'режим'];
/** Mention menu rows for a query: the mode pill when the query is empty or starts one of its terms. */
export function aifMentionItems(query: string) {
  const q = query.trim().toLowerCase();
  return !q || MENTION_TERMS.some(term => term.startsWith(q))
    ? [{ id: AIF_MENTION.id, title: 'AI Factory — режим работы', subtitle: 'Вести задачу через /aif-plan → /aif-implement → /aif-verify', icon: 'Workflow' }]
    : [];
}
