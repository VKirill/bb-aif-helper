import type { HwaGitStatus } from "./host-contract.js";

export interface WorkspaceChangeEvidence {
  isRepo: boolean;
  headAdvanced: boolean;
  changedFiles: string[];
  changedTestFiles: string[];
}

export interface EnforceChecklistSyncInput {
  previousPlan: string;
  candidatePlan: string;
  taskTitle: string;
  taskDescription: string;
  implementationResult: string;
  workspaceEvidence: WorkspaceChangeEvidence;
}

export interface EnforceChecklistSyncResult {
  plan: string;
  blockedItems: string[];
}

const CHECKBOX_LINE_RE = /^(\s*(?:#{1,6}\s+|[-*]\s*)?\[)([ xX~!])(\]\s+)(.+)$/;
const HEADING_LINE_RE = /^\s*#{1,6}\s+/;

const CLAUSE_SPLIT_RE =
  /[\r\n.!?;,]+|(?<![\p{L}\p{N}_])(?:and\s+then|then|and|и\s+затем|затем|после\s+чего|а\s+также|и)(?![\p{L}\p{N}_])/iu;

const TEST_NOUN_SOURCE =
  "(?:(?:(?:smoke|unit|integration|e2e|end[\\s-]to[\\s-]end|regression|functional|api|contract|snapshot|смоук|юнит|интеграционн[\\p{L}]*|регрессионн[\\p{L}]*|функциональн[\\p{L}]*)[\\s-]+)?(?:tests?|specs?|автотест[\\p{L}]*|тест[\\p{L}]*))";

const CREATE_VERB_SOURCE =
  "(?:add(?:ed|ing)?|creat(?:e|ed|ing)|writ(?:e|ing)|wrote|written|implement(?:ed|ing)?|introduc(?:e|ed|ing)|author(?:ed|ing)?|build(?:ing)?|built|new|добав(?:ить|ь|лять|ляя|ление|ил|ила|или|лен[аоы]?)|созда(?:ть|й|вать|вая|ние|л|ла|ли|н[аоы]?)|напис(?:ать|ши|ание|ал|ала|али|ан[аоы]?)|реализова(?:ть|вывать|ние|л|ла|ли|н[аоы]?)|допис(?:ать|ывать|ал|ала|али|ан[аоы]?)|внести|нов(?:ый|ую|ое|ые|ого|ых))";

const CREATE_ACTION_ONLY_SOURCE =
  "(?:add(?:ed|ing)?|creat(?:e|ed|ing)|writ(?:e|ing)|wrote|written|implement(?:ed|ing)?|introduc(?:e|ed|ing)|author(?:ed|ing)?|добав(?:ить|ь|лять|ление|ил|ила|или|лен[аоы]?)|созда(?:ть|й|вать|ние|л|ла|ли|н[аоы]?)|напис(?:ать|ши|ание|ал|ала|али|ан[аоы]?)|реализова(?:ть|вывать|ние|л|ла|ли|н[аоы]?)|допис(?:ать|ывать|ал|ала|али|ан[аоы]?))";

const CREATE_BEFORE_TEST_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${CREATE_VERB_SOURCE}(?![\\p{L}\\p{N}_])(?:[\\s\\-/]+[\\p{L}\\p{N}_./-]+){0,4}[\\s\\-/]+(?<![\\p{L}\\p{N}_])${TEST_NOUN_SOURCE}(?![\\p{L}\\p{N}_])`,
  "iu",
);

const TEST_BEFORE_CREATE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${TEST_NOUN_SOURCE}(?![\\p{L}\\p{N}_])(?:[\\s\\-/]+[\\p{L}\\p{N}_./-]+){0,4}[\\s\\-/]+(?<![\\p{L}\\p{N}_])${CREATE_ACTION_ONLY_SOURCE}(?![\\p{L}\\p{N}_])`,
  "iu",
);

const COVER_WITH_TEST_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:cover(?:ed|ing)?|покры(?:ть|тие|вать|л|ла|ли|т[аоы]?))(?![\\p{L}\\p{N}_])[\\s\\S]{0,60}(?<![\\p{L}\\p{N}_])${TEST_NOUN_SOURCE}(?![\\p{L}\\p{N}_])`,
  "iu",
);

const REPORT_CREATED_VERB_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:added|created|wrote|written|implemented|introduced|authored|добавил[аи]?|добавлен[аоы]?|создал[аи]?|создан[аоы]?|написал[аи]?|написан[аоы]?|реализовал[аи]?|реализован[аоы]?|дописал[аи]?|дописан[аоы]?)(?![\\p{L}\\p{N}_])`,
  "iu",
);

const REPORT_TEST_NOUN_OR_PATH_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${TEST_NOUN_SOURCE}(?![\\p{L}\\p{N}_])|(?:^|[\\s\`"'(])(?:tests?|__tests__|specs?|e2e|smoke)/[^\\s\`"')]+|\\b[^\\s\`"')]+(?:[._-]tests?|[._-]specs?)\\.[a-z0-9]+`,
  "iu",
);

const NEGATION_IN_CLAUSE_RE =
  /(?<![\p{L}\p{N}_])(?:not|no|never|without|didn't|did\s+not|skipped|haven't|have\s+not|не|без|нет)(?![\p{L}\p{N}_])/iu;

const INLINE_TEST_SOURCE_RE = /\.(?:rs|ex|exs|zig)$/i;

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isMetaWorkspacePath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  return (
    norm === ".ai-factory" ||
    norm.startsWith(".ai-factory/") ||
    norm === ".bb" ||
    norm.startsWith(".bb/")
  );
}

/**
 * Heuristic detector for test files across JS/TS, Python, Go, Java, Ruby, shell, etc.
 */
export function isTestFilePath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (!norm || isMetaWorkspacePath(norm)) return false;
  if (/(?:^|\/)(?:tests?|__tests__|specs?|__specs__|e2e|smoke|integration|test_[^/]*)\//i.test(norm)) {
    return true;
  }
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  if (/^(?:test[-_.]|spec[-_.])/i.test(base)) return true;
  if (/(?:[-_.]tests?|[-_.]specs?|Test|Spec)\.[^./]+$/.test(base)) return true;
  if (/smoke[^/]*\.[^./]+$/i.test(base)) return true;
  if (/^(?:smoke|test)\.[^./]+$/i.test(base)) return true;
  return false;
}

/**
 * Determine whether a task title, description, or checklist item asks to create/add/write a test
 * (as opposed to only running existing tests).
 */
export function requiresTestCreation(text: string): boolean {
  if (!text || !text.trim()) return false;
  const clauses = text
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (
      CREATE_BEFORE_TEST_RE.test(clause) ||
      TEST_BEFORE_CREATE_RE.test(clause) ||
      COVER_WITH_TEST_RE.test(clause)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether an implementation result report claims actual creation of a test
 * (used only when git workspace evidence is unavailable or for inline-test languages).
 */
export function hasTestCreationEvidenceInReport(report: string): boolean {
  if (!report || !report.trim()) return false;
  const clauses = report
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (NEGATION_IN_CLAUSE_RE.test(clause)) continue;
    if (REPORT_CREATED_VERB_RE.test(clause) && REPORT_TEST_NOUN_OR_PATH_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

/**
 * Compute changed non-meta files and changed test files observed across an implementer run.
 */
export function computeWorkspaceChangeEvidence(
  before: HwaGitStatus | null,
  after: HwaGitStatus | null,
  committedFiles: readonly string[] = [],
): WorkspaceChangeEvidence {
  if (!before || !after || !before.isRepo || !after.isRepo) {
    return {
      isRepo: false,
      headAdvanced: false,
      changedFiles: [],
      changedTestFiles: [],
    };
  }

  const headAdvanced = Boolean(before.headSha && after.headSha && before.headSha !== after.headSha);
  const beforeDirty = new Map<string, string>();
  for (const entry of before.dirtyFiles) {
    const key = normalizePath(entry.path);
    beforeDirty.set(key, `${entry.staged}:${entry.unstaged}:${entry.untracked}`);
  }

  const changed = new Set<string>();
  for (const entry of after.dirtyFiles) {
    const norm = normalizePath(entry.path);
    if (!norm || isMetaWorkspacePath(norm)) continue;
    const state = `${entry.staged}:${entry.unstaged}:${entry.untracked}`;
    if (headAdvanced || beforeDirty.get(norm) !== state) {
      changed.add(norm);
    }
  }

  if (headAdvanced) {
    for (const filePath of committedFiles) {
      const norm = normalizePath(filePath);
      if (!norm || isMetaWorkspacePath(norm)) continue;
      changed.add(norm);
    }
  }

  const changedFiles = Array.from(changed).sort();
  const changedTestFiles = changedFiles.filter(isTestFilePath);
  return {
    isRepo: true,
    headAdvanced,
    changedFiles,
    changedTestFiles,
  };
}

/**
 * Format workspace diff facts for the checklist-sync LLM prompt.
 */
export function formatWorkspaceChangeEvidenceForPrompt(evidence: WorkspaceChangeEvidence): string {
  if (!evidence.isRepo) {
    return "Git repository status unavailable for this workspace.";
  }
  if (evidence.changedFiles.length === 0) {
    return "No repository code or test files were created or modified during this implementation run (empty diff).";
  }
  const filesPreview = evidence.changedFiles.slice(0, 30).join(", ");
  const testSummary =
    evidence.changedTestFiles.length > 0
      ? `Changed test files (${evidence.changedTestFiles.length}): ${evidence.changedTestFiles.slice(0, 15).join(", ")}`
      : "Changed test files: NONE";
  return `Changed workspace files (${evidence.changedFiles.length}): ${filesPreview}\n${testSummary}`;
}

interface ParsedCheckboxItem {
  lineIndex: number;
  prefix: string;
  state: string;
  checked: boolean;
  suffix: string;
  label: string;
  normalizedLabel: string;
  blockText: string;
}

function normalizeLabel(label: string): string {
  return label
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function parseCheckboxItems(planText: string): ParsedCheckboxItem[] {
  const lines = planText.split(/\r?\n/);
  const items: ParsedCheckboxItem[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = CHECKBOX_LINE_RE.exec(line);
    if (!match) continue;
    const [, prefix, state, suffix, label] = match;
    const blockLines = [label!];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]!;
      if (CHECKBOX_LINE_RE.test(next) || HEADING_LINE_RE.test(next)) break;
      if (next.trim().length > 0) blockLines.push(next.trim());
    }
    items.push({
      lineIndex: i,
      prefix: prefix!,
      state: state!,
      checked: state!.toLowerCase() === "x",
      suffix: suffix!,
      label: label!.trim(),
      normalizedLabel: normalizeLabel(label!),
      blockText: blockLines.join("\n"),
    });
  }

  return items;
}

function hasTestCreationEvidence(
  evidence: WorkspaceChangeEvidence,
  implementationResult: string,
): boolean {
  if (evidence.isRepo) {
    if (evidence.changedTestFiles.length > 0) return true;
    if (evidence.changedFiles.length === 0) return false;
    // Allow inline unit tests in languages where tests canonically live in source files.
    if (
      evidence.changedFiles.some((filePath) => INLINE_TEST_SOURCE_RE.test(filePath)) &&
      hasTestCreationEvidenceInReport(implementationResult)
    ) {
      return true;
    }
    return false;
  }
  return hasTestCreationEvidenceInReport(implementationResult);
}

/**
 * Deterministically block newly-checked `[x]` items when a task/item requires creating a test
 * and neither workspace file changes nor (in non-git workspaces) creation evidence backs it.
 */
export function enforceChecklistSyncEvidence(
  input: EnforceChecklistSyncInput,
): EnforceChecklistSyncResult {
  const prevItems = parseCheckboxItems(input.previousPlan);
  const candItems = parseCheckboxItems(input.candidatePlan);
  if (candItems.length === 0) {
    return { plan: input.candidatePlan, blockedItems: [] };
  }

  const prevByLabel = new Map<string, ParsedCheckboxItem>();
  for (const item of prevItems) {
    if (!prevByLabel.has(item.normalizedLabel)) {
      prevByLabel.set(item.normalizedLabel, item);
    }
  }

  const flipped: ParsedCheckboxItem[] = [];
  for (let idx = 0; idx < candItems.length; idx += 1) {
    const item = candItems[idx]!;
    if (!item.checked) continue;
    const prev =
      prevByLabel.get(item.normalizedLabel) ??
      (prevItems.length === candItems.length ? prevItems[idx] : undefined);
    if (!prev || !prev.checked) {
      flipped.push(item);
    }
  }

  if (flipped.length === 0) {
    return { plan: input.candidatePlan, blockedItems: [] };
  }

  const testEvidencePresent = hasTestCreationEvidence(
    input.workspaceEvidence,
    input.implementationResult,
  );
  if (testEvidencePresent) {
    return { plan: input.candidatePlan, blockedItems: [] };
  }

  const anyItemRequiresTest = candItems.some((item) => requiresTestCreation(item.blockText));
  const taskRequiresTest = requiresTestCreation(`${input.taskTitle}\n${input.taskDescription}`);
  if (!anyItemRequiresTest && !taskRequiresTest) {
    return { plan: input.candidatePlan, blockedItems: [] };
  }

  const lineEnding = input.candidatePlan.includes("\r\n") ? "\r\n" : "\n";
  const lines = input.candidatePlan.split(/\r?\n/);
  const blockedItems: string[] = [];

  for (const item of flipped) {
    const itemRequiresTest =
      requiresTestCreation(item.blockText) || (!anyItemRequiresTest && taskRequiresTest);
    if (!itemRequiresTest) continue;
    lines[item.lineIndex] = `${item.prefix} ${item.suffix}${item.label}`;
    blockedItems.push(item.label);
  }

  if (blockedItems.length === 0) {
    return { plan: input.candidatePlan, blockedItems: [] };
  }

  return {
    plan: lines.join(lineEnding),
    blockedItems,
  };
}
