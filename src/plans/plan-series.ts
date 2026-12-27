export const MAX_PLAN_SERIES_PARTS = 30;

export interface PlanSeriesCandidate {
  path: string;
  title: string;
  kind: string;
  closed?: boolean;
  progress?: {
    completed: number;
    total: number;
    verified: boolean;
  };
  activeElsewhere?: {
    threadId: string;
    title: string | null;
    kind: 'worker' | 'handoff';
    workerCount: number;
  };
}

export interface PlanSeriesItem {
  path: string;
  title: string;
  kind: string;
  partNumber: number;
  completed: boolean;
}

export interface PlanSeriesMatch {
  seriesPrefix: string;
  selectedPartNumber: number;
  seriesTotalCount: number;
  allParts: PlanSeriesItem[];
  runnableParts: PlanSeriesItem[];
  deferredParts: PlanSeriesItem[];
}

interface ParsedPlanPart {
  dir: string;
  prefix: string;
  tokenKind: string;
  partNumber: number;
}

const SUPPORTED_SERIES_KINDS = new Set(['full', 'fast', 'classic', 'basic']);
const STANDARD_PLANS_DIRS = new Set([
  '.ai-factory/plans',
  '.bb/aif-helper/plans',
  '.bb-aif-helper/plans',
]);

function normalizeRelPlanPath(rawPath: string): string {
  return rawPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function isCandidateCompleted(candidate: PlanSeriesCandidate): boolean {
  if (candidate.closed) return true;
  if (!candidate.progress) return false;
  return candidate.progress.total > 0 && candidate.progress.completed >= candidate.progress.total;
}

export function parsePlanPartDescriptor(planPath: string): ParsedPlanPart | null {
  const clean = normalizeRelPlanPath(planPath);
  if (!clean.toLowerCase().endsWith('.md')) return null;

  const slashIdx = clean.lastIndexOf('/');
  const dir = slashIdx >= 0 ? clean.slice(0, slashIdx) : '';
  const fileName = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  if (fileName.toLowerCase() === 'index.md' || fileName.toLowerCase() === 'tasks.md') {
    return null;
  }
  const stem = fileName.slice(0, -3);

  const tokenRe = /(?:^|[-_.])(part|phase|stage|step|chast|часть)[-._]?(\d+)(?=$|[-_.])/gi;
  let match: RegExpExecArray | null = null;
  let lastMatch: RegExpExecArray | null = null;
  while ((match = tokenRe.exec(stem)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return null;

  const rawToken = (lastMatch[1] ?? '').toLowerCase();
  const tokenKind = rawToken === 'часть' || rawToken === 'chast' ? 'part' : rawToken;
  const partNumber = Number.parseInt(lastMatch[2] ?? '', 10);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 999) {
    return null;
  }

  const rawPrefix = stem.slice(0, lastMatch.index).replace(/[-_.]+$/, '').toLowerCase();
  const inDedicatedSubfolder = dir.length > 0 && !STANDARD_PLANS_DIRS.has(dir.toLowerCase());
  if (rawPrefix.length < 2 && !inDedicatedSubfolder) {
    return null;
  }

  return {
    dir: dir.toLowerCase(),
    prefix: rawPrefix,
    tokenKind,
    partNumber,
  };
}

/**
 * Detects if `selectedPath` belongs to an ordered multi-part plan series (`part1 -> part2 -> part3`)
 * among `candidates`. Split the eligible suffix into one RPC queue and parts left for a later launch.
 * Fails closed (`null`) on duplicate part numbers or a conflict on the selected part.
 */
export function resolvePlanSeries(
  selectedPath: string,
  candidates: ReadonlyArray<PlanSeriesCandidate>,
  options?: { includeCompleted?: boolean },
): PlanSeriesMatch | null {
  const cleanSelected = normalizeRelPlanPath(selectedPath);
  const selectedCandidate = candidates.find(c => normalizeRelPlanPath(c.path) === cleanSelected);
  if (!selectedCandidate || !SUPPORTED_SERIES_KINDS.has(selectedCandidate.kind)) {
    return null;
  }

  const selectedDesc = parsePlanPartDescriptor(cleanSelected);
  if (!selectedDesc) return null;

  const matchedByPart = new Map<number, PlanSeriesItem>();
  for (const candidate of candidates) {
    if (!SUPPORTED_SERIES_KINDS.has(candidate.kind)) continue;
    const cleanPath = normalizeRelPlanPath(candidate.path);
    const desc = parsePlanPartDescriptor(cleanPath);
    if (!desc) continue;
    if (
      desc.dir !== selectedDesc.dir ||
      desc.prefix !== selectedDesc.prefix ||
      desc.tokenKind !== selectedDesc.tokenKind
    ) {
      continue;
    }
    if (matchedByPart.has(desc.partNumber)) {
      // Duplicate part numbers in the same series prefix -> ambiguous, fail closed.
      return null;
    }
    matchedByPart.set(desc.partNumber, {
      path: cleanPath,
      title: candidate.title,
      kind: candidate.kind,
      partNumber: desc.partNumber,
      completed: isCandidateCompleted(candidate),
    });
  }

  if (matchedByPart.size < 2) return null;

  const allParts = [...matchedByPart.values()].sort((a, b) => a.partNumber - b.partNumber);
  const includeCompleted = Boolean(options?.includeCompleted);

  const runnableParts: PlanSeriesItem[] = [];
  for (const part of allParts) {
    if (part.partNumber < selectedDesc.partNumber) continue;
    const sourceCandidate = candidates.find(c => normalizeRelPlanPath(c.path) === part.path);
    if (sourceCandidate?.activeElsewhere) {
      // Stop series before a part locked by another live thread, or fail closed if it's the selected part.
      if (part.partNumber === selectedDesc.partNumber) return null;
      break;
    }
    if (part.partNumber > selectedDesc.partNumber && part.completed && !includeCompleted) {
      continue;
    }
    runnableParts.push(part);
  }

  if (runnableParts.length < 2) return null;

  return {
    seriesPrefix: selectedDesc.prefix || selectedDesc.dir,
    selectedPartNumber: selectedDesc.partNumber,
    seriesTotalCount: allParts.length,
    allParts,
    runnableParts: runnableParts.slice(0, MAX_PLAN_SERIES_PARTS),
    deferredParts: runnableParts.slice(MAX_PLAN_SERIES_PARTS),
  };
}
