import { isCodexProvider } from '../handoff/handoff-settings.ts';

export const AIF_STARTER_MODES = ['chat', 'explore', 'plan'] as const;
export type AifStarterMode = (typeof AIF_STARTER_MODES)[number];
export type AifStarterPrefix = 'slash' | 'dollar';

export interface AifStarterState {
  mode: AifStarterMode;
  grilling: boolean;
}

export const DEFAULT_AIF_STARTER_STATE: AifStarterState = {
  mode: 'chat',
  grilling: false,
};

export interface ParsedAifStarterPill {
  mode: Exclude<AifStarterMode, 'chat'>;
  grilling: boolean;
  prefix: AifStarterPrefix;
}

export const AIF_STARTER_FIRST_TURN_SCOPE =
  "## First-Message Starter (Turn 1 ONLY)\nApply this starter directive ONLY to the very first user message in this conversation (when there are no prior assistant replies in the transcript). On Turn 2 and all later user messages, do not re-run this starter command automatically — respond normally or follow the user's explicit command.";

export const AIF_STARTER_RESEARCH_DELEGATION =
  "For read-only codebase analysis, read the skill's applicable project contexts. If the managed Research delegation block is present in `.ai-factory/skill-context/global-skill-context.md`, assign the relevant investigations to the workers it specifies, wait for their reports, and use the findings instead of investigating everything solely in the main thread. Otherwise follow the skill's normal research flow. Preserve the skill's own questions, approvals, and artifact ownership rules.";

const STARTER_PILL_ALLOWLIST: Readonly<Record<string, ParsedAifStarterPill>> = {
  'start/explore:slash': { mode: 'explore', grilling: false, prefix: 'slash' },
  'start/explore:dollar': { mode: 'explore', grilling: false, prefix: 'dollar' },
  'start/explore+grilling:slash': { mode: 'explore', grilling: true, prefix: 'slash' },
  'start/explore+grilling:dollar': { mode: 'explore', grilling: true, prefix: 'dollar' },
  'start/plan:slash': { mode: 'plan', grilling: false, prefix: 'slash' },
  'start/plan:dollar': { mode: 'plan', grilling: false, prefix: 'dollar' },
};

export function aifStarterCommandPrefix(providerId?: string | null): AifStarterPrefix {
  return isCodexProvider(providerId) ? 'dollar' : 'slash';
}

export function aifStarterPill(
  state: AifStarterState,
  providerId?: string | null,
): { provider: 'aif-mode'; id: string; label: string } | null {
  if (state.mode === 'chat') return null;
  const prefix = aifStarterCommandPrefix(providerId);
  if (state.mode === 'explore') {
    return state.grilling
      ? { provider: 'aif-mode', id: `start/explore+grilling:${prefix}`, label: 'Explore · Прожарка' }
      : { provider: 'aif-mode', id: `start/explore:${prefix}`, label: 'Explore' };
  }
  return { provider: 'aif-mode', id: `start/plan:${prefix}`, label: 'План' };
}

export function parseAifStarterPillId(itemId: string | undefined): ParsedAifStarterPill | null {
  if (!itemId || !Object.hasOwn(STARTER_PILL_ALLOWLIST, itemId)) return null;
  const entry = STARTER_PILL_ALLOWLIST[itemId]!;
  return { mode: entry.mode, grilling: entry.grilling, prefix: entry.prefix };
}

export function isAifStarterPillId(itemId: string | undefined): boolean {
  return parseAifStarterPillId(itemId) !== null;
}

export function isAifModePillId(itemId: string | undefined): boolean {
  return itemId === 'aif-mode' || isAifStarterPillId(itemId);
}

export function shouldShowManualAifStarter(input: {
  scopeKind: string;
  aifOn: boolean;
  handoffOn: boolean;
  configured: boolean | null;
}): boolean {
  return input.scopeKind === 'new-thread' && input.aifOn && !input.handoffOn && input.configured !== false;
}

export function aifStarterInstructions(parsed: ParsedAifStarterPill, grillingText?: string | null): string {
  const sym = parsed.prefix === 'dollar' ? '$' : '/';
  const skillName = parsed.mode === 'explore' ? 'aif-explore' : 'aif-plan';
  const skillReadFallback =
    `If \`${skillName}\` cannot be invoked directly via a Skill tool (for example due to \`disable-model-invocation: true\`), ` +
    `read and follow its instructions directly from the first existing file among \`.claude/skills/${skillName}/SKILL.md\`, ` +
    `\`.agents/skills/${skillName}/SKILL.md\`, or \`.codex/skills/${skillName}/SKILL.md\`.`;

  if (parsed.mode === 'explore') {
    const command = parsed.grilling ? `${sym}aif-explore --grilling` : `${sym}aif-explore`;
    const intro = parsed.grilling
      ? `Start immediately by running \`${command}\` (with \`--grilling\` before the topic) using the user's message and any attached files as the research topic. Do not modify code or create implementation plans yet.`
      : `Start immediately by running \`${command}\` using the user's message and any attached files as the research topic. Do not modify code or create implementation plans yet.`;
    const trimmedGrilling = parsed.grilling && grillingText?.trim() ? grillingText.trim() : null;
    return [
      AIF_STARTER_FIRST_TURN_SCOPE,
      intro,
      skillReadFallback,
      AIF_STARTER_RESEARCH_DELEGATION,
      ...(trimmedGrilling ? [trimmedGrilling] : []),
    ].join('\n\n');
  }

  const command = `${sym}aif-plan`;
  const intro = `Start immediately by running \`${command}\` using the user's message and any attached files as the feature request.`;
  return [AIF_STARTER_FIRST_TURN_SCOPE, intro, skillReadFallback, AIF_STARTER_RESEARCH_DELEGATION].join('\n\n');
}
