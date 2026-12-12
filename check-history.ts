import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { checkCommandGates } from './check-actions.ts';
import { parseReplyGate } from './gate.ts';
import type { GateResult, Snapshot } from './model.ts';
import { normalizeWorkspaceDir } from './workspace-path.ts';

export type ChatCheck = { seq: number; at: string; target: string; result: GateResult; inputFingerprint?: string; observedAt?: string };
export type HistoryRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
const normalize = (value: string) => value.replace(/\\/g, '/').replace(/^@/, '').replace(/^\.\//, '');

const EXPLICIT_PLAN_PATH_RE =
  /(?:^|\/)\.ai-factory\/(?:plans\/.*\.md|PLAN\.md|FIX_PLAN\.md)$|(?:^|\/)\.(?:bb\/aif-helper|bb-aif-helper)\/plans\/.*\.md$|(?:^|\/)openspec\/changes\/.*\/(?:tasks|proposal)\.md$/i;
const MARKDOWN_FILE_RE = /\.md$/i;
const COMMAND_FLAG_RE = /^(?:\+[a-z0-9][\w-]*|--?[a-z0-9][\w-]*)$/i;

function extractEnvSwitchPath(row: HistoryRow): string | null {
  if (row.type !== 'client/turn/requested') return null;
  const data = row.data as {
    systemMessageKind?: string | null;
    systemMessageSubject?: { kind?: string; path?: string } | null;
  };
  if (data.systemMessageKind !== 'environment-directory-updated') return null;
  const rawPath = data.systemMessageSubject?.kind === 'directory' ? data.systemMessageSubject.path : null;
  return typeof rawPath === 'string' && rawPath.trim() ? normalizeWorkspaceDir(rawPath.trim()) : '';
}

/**
 * Filters thread history rows to the active checkout directory across `environment-directory-updated`
 * boundaries using canonical `normalizeWorkspaceDir` (handles macOS `/private/tmp` vs `/tmp` and
 * case-insensitive aliases) so gate results from a previous directory never contaminate a new one (R20-05 / R21-03).
 */
export function scopeRowsToActiveCheckout(rows: HistoryRow[], activeRoot?: string): HistoryRow[] {
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  const boundaries: Array<{ index: number; path: string }> = [];
  for (let i = 0; i < sorted.length; i++) {
    const dir = extractEnvSwitchPath(sorted[i]!);
    if (dir !== null) boundaries.push({ index: i, path: dir });
  }
  if (boundaries.length === 0) return sorted;
  const last = boundaries[boundaries.length - 1]!;
  const activeNorm = activeRoot ? normalizeWorkspaceDir(activeRoot) : '';
  if (!activeNorm || !last.path || last.path === activeNorm) {
    return sorted.slice(last.index + 1);
  }
  // Active checkout differs from the latest recorded switch target: keep only segments whose
  // boundary explicitly matches activeRoot, plus the initial pre-switch segment if it wasn't switched to from activeRoot.
  const kept: HistoryRow[] = [];
  const firstBoundary = boundaries[0]!;
  if (firstBoundary.path && firstBoundary.path !== activeNorm) {
    kept.push(...sorted.slice(0, firstBoundary.index));
  }
  for (let b = 0; b < boundaries.length; b++) {
    const start = boundaries[b]!.index + 1;
    const end = b + 1 < boundaries.length ? boundaries[b + 1]!.index : sorted.length;
    if (boundaries[b]!.path === activeNorm) {
      kept.push(...sorted.slice(start, end));
    }
  }
  return kept;
}

function parseCheckCommandArgs(text: string): { gate: GateResult['gate']; positional: string[] } | null {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const match = /^[ \t]*[/$](aif(?:-[a-z0-9]+)*)(?:[ \t]+(.*))?$/.exec(firstLine);
  if (!match) return null;
  const gate = checkCommandGates[match[1]];
  if (!gate) return null;
  const rawRest = (match[2] ?? '').trim();
  if (!rawRest) return { gate, positional: [] };
  const tokens: string[] = [];
  const tokenRe = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(rawRest)) !== null) {
    const token = m[1] ?? m[2] ?? m[3] ?? '';
    if (!token || COMMAND_FLAG_RE.test(token)) continue;
    tokens.push(token);
  }
  return { gate, positional: tokens };
}

function namesOtherMarkdownFile(affectedFiles: readonly string[], singleCandidatePath: string): boolean {
  return affectedFiles.some(file => {
    const normalized = normalize(file);
    return MARKDOWN_FILE_RE.test(normalized) && normalized !== singleCandidatePath;
  });
}

function evaluateRequestRow(
  text: string,
  plans: ReadonlyArray<{ path: string; kind: string }>,
  paths: readonly string[],
) {
  const tokens = new Set((text.match(/(?:\.?[\w.-]+\/)+[\w.-]+/g) ?? []).map(normalize));
  const requested = paths.filter(path => tokens.has(path));
  const parsedCmd = parseCheckCommandArgs(text);
  const singleChange =
    parsedCmd && parsedCmd.positional.length === 1 && /^[\w-]+$/.test(parsedCmd.positional[0]!)
      ? parsedCmd.positional[0]!
      : null;
  const changeRequest = parsedCmd && singleChange
    ? {
        gate: parsedCmd.gate,
        paths: plans
          .filter(plan => plan.kind === 'openspec' && plan.path.endsWith(`/${singleChange}/tasks.md`))
          .map(plan => plan.path),
      }
    : undefined;
  let namesOtherPlan = false;
  if (requested.length === 0 && !(changeRequest && changeRequest.paths.length > 0)) {
    const rawTokens = text.match(/(?:\.?[\w.-]+\/)+[\w.-]+|[\w.-]+\.md/gi) ?? [];
    const candidateBasenames = new Set(paths.map(p => p.slice(p.lastIndexOf('/') + 1).toLowerCase()));
    for (const raw of rawTokens) {
      const norm = normalize(raw);
      if (paths.includes(norm)) continue;
      if (EXPLICIT_PLAN_PATH_RE.test(norm)) {
        namesOtherPlan = true;
        break;
      }
      if (MARKDOWN_FILE_RE.test(norm) && !candidateBasenames.has(norm.toLowerCase())) {
        namesOtherPlan = true;
        break;
      }
    }
    if (!namesOtherPlan && parsedCmd && parsedCmd.positional.length > 0) {
      for (const pos of parsedCmd.positional) {
        const arg = normalize(pos);
        const matchesAnyCandidate = plans.some(
          plan =>
            plan.path === arg ||
            plan.path.endsWith(`/${arg}`) ||
            plan.path.endsWith(`/${arg}.md`) ||
            plan.path.endsWith(`/${arg}/index.md`) ||
            (plan.kind === 'openspec' && plan.path.endsWith(`/${arg}/tasks.md`)),
        );
        if (!matchesAnyCandidate) {
          namesOtherPlan = true;
          break;
        }
      }
    }
  }
  // An explicit flag-only/no-arg check command (e.g. `/aif-review +check`) scopes to the sole candidate plan (R21-01).
  const ownNoArgCommandGate: GateResult['gate'] | null =
    parsedCmd &&
    parsedCmd.positional.length === 0 &&
    requested.length === 0 &&
    !namesOtherPlan &&
    paths.length === 1
      ? parsedCmd.gate
      : null;
  return { requested, changeRequest, requestedOtherPlan: namesOtherPlan, ownNoArgCommandGate };
}

// Scope comes from a canonical path, an explicit check command naming an OpenSpec change,
// or an explicit no-arg/flag-only check command (e.g. `/aif-review +check`) when there is a single candidate plan.
export function readChatChecks(
  rows: HistoryRow[],
  candidates: Pick<Snapshot['candidates'][number], 'path' | 'kind'>[],
  options?: { activeRoot?: string },
): ChatCheck[] {
  const plans = candidates.map(candidate => ({ path: normalize(candidate.path), kind: candidate.kind }));
  const paths = plans.map(plan => plan.path);
  let requested: string[] = [];
  let changeRequest: { gate: GateResult['gate']; paths: string[] } | undefined;
  let ownNoArgCommandGate: GateResult['gate'] | null = null;
  const results: ChatCheck[] = [];
  for (const row of scopeRowsToActiveCheckout(rows, options?.activeRoot)) {
    if (row.type === 'client/turn/requested') {
      const text = row.data.input.filter(i => i.type === 'text').map(i => i.text).join('\n');
      const evaluated = evaluateRequestRow(text, plans, paths);
      requested = evaluated.requested;
      changeRequest = evaluated.changeRequest;
      ownNoArgCommandGate = evaluated.ownNoArgCommandGate;
    } else if (row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) {
      const { gate, error } = parseReplyGate(row.data.item.text);
      if (!gate || error) continue;
      const direct = gate.affected_files.map(normalize).filter(file => paths.includes(file));
      // An explicitly different plan must not inherit the preceding launch's scope.
      if (!direct.length && gate.affected_files.some(file => EXPLICIT_PLAN_PATH_RE.test(normalize(file)))) continue;
      let targets = direct.length
        ? direct
        : [...new Set([...requested, ...(changeRequest?.gate === gate.gate ? changeRequest.paths : [])])];
      if (
        targets.length === 0 &&
        ownNoArgCommandGate === gate.gate &&
        paths.length === 1 &&
        !namesOtherMarkdownFile(gate.affected_files, paths[0]!)
      ) {
        targets = [paths[0]!];
      }
      if (targets.length !== 1) continue;
      results.push({ seq: row.seq, at: new Date(row.createdAt).toISOString(), target: targets[0], result: gate });
    }
  }
  return results;
}

/**
 * Attributes a gate observed via `threads.output` using the exact same target-scoping rules
 * as `readChatChecks`: never assigns another plan's gate to the selected plan, never lets a
 * post-reply request re-attribute an earlier reply (R21-02), never attributes stale pre-switch
 * output into a newly switched directory (R21-04), and uses a half-step sequence
 * (`Math.floor(maxKnownSeq) + 0.5`) so any real subsequent event cleanly supersedes it.
 */
export function resolveObservedReplyGateCheck(
  rows: HistoryRow[],
  candidates: Pick<Snapshot['candidates'][number], 'path' | 'kind'>[],
  observedGate: GateResult,
  maxKnownSeq: number,
  options?: { allowSingleCandidateFallback?: boolean; activeRoot?: string; maxPreOutputRequestSeq?: number },
): ChatCheck | null {
  const plans = candidates.map(candidate => ({ path: normalize(candidate.path), kind: candidate.kind }));
  const paths = plans.map(plan => plan.path);
  if (paths.length === 0) return null;

  const sortedAll = [...rows].sort((a, b) => a.seq - b.seq);
  const hasEnvSwitchBoundary = sortedAll.some(row => extractEnvSwitchPath(row) !== null);
  const scopedRows = scopeRowsToActiveCheckout(sortedAll, options?.activeRoot);
  const serializedObserved = JSON.stringify(observedGate);

  // R21-04: After an `environment-directory-updated` boundary, stale `threads.output` / `lastAssistantText`
  // from the previous directory MUST NOT be attributed to the new directory before any turn runs there.
  if (hasEnvSwitchBoundary) {
    if (scopedRows.length === 0) return null;
    const hasScopedMatch = scopedRows.some(row => {
      if (row.type !== 'item/completed' || row.data.item.type !== 'agentMessage' || row.data.item.parentToolCallId) return false;
      const parsed = parseReplyGate(row.data.item.text);
      return Boolean(parsed.gate && !parsed.error && JSON.stringify(parsed.gate) === serializedObserved);
    });
    const hasScopedRequest = scopedRows.some(row => row.type === 'client/turn/requested');
    if (!hasScopedMatch && !hasScopedRequest) return null;
  }

  // R21-02: Bind attribution strictly to the request that produced this reply — never to a newer request
  // that arrived after the reply (or after threads.output was observed).
  let matchedReplySeq: number | null = null;
  for (let i = scopedRows.length - 1; i >= 0; i--) {
    const row = scopedRows[i]!;
    if (row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) {
      const parsed = parseReplyGate(row.data.item.text);
      if (parsed.gate && !parsed.error && JSON.stringify(parsed.gate) === serializedObserved) {
        matchedReplySeq = row.seq;
        break;
      }
    }
  }
  const requestCeiling =
    matchedReplySeq !== null
      ? matchedReplySeq - 1e-9
      : options?.maxPreOutputRequestSeq && options.maxPreOutputRequestSeq > 0
        ? options.maxPreOutputRequestSeq
        : Infinity;

  let requested: string[] = [];
  let requestedOtherPlan = false;
  let ownNoArgCommandGate: GateResult['gate'] | null = null;
  let changeRequest: { gate: GateResult['gate']; paths: string[] } | undefined;
  for (const row of scopedRows) {
    if (row.type === 'client/turn/requested' && row.seq <= requestCeiling) {
      const text = row.data.input.filter(i => i.type === 'text').map(i => i.text).join('\n');
      const evaluated = evaluateRequestRow(text, plans, paths);
      requested = evaluated.requested;
      changeRequest = evaluated.changeRequest;
      requestedOtherPlan = evaluated.requestedOtherPlan;
      ownNoArgCommandGate = evaluated.ownNoArgCommandGate;
    }
  }
  const direct = observedGate.affected_files.map(normalize).filter(file => paths.includes(file));
  // An explicitly different plan must NEVER be attributed to another candidate plan.
  if (!direct.length && observedGate.affected_files.some(file => EXPLICIT_PLAN_PATH_RE.test(normalize(file)))) {
    return null;
  }
  let targets = direct.length
    ? [...new Set(direct)]
    : [...new Set([...requested, ...(changeRequest?.gate === observedGate.gate ? changeRequest.paths : [])])];
  if (
    targets.length === 0 &&
    ownNoArgCommandGate === observedGate.gate &&
    paths.length === 1 &&
    !namesOtherMarkdownFile(observedGate.affected_files, paths[0]!)
  ) {
    targets = [paths[0]!];
  }
  if (targets.length === 0 && !requestedOtherPlan && options?.allowSingleCandidateFallback && paths.length === 1) {
    // Do not blindly fall back to the single candidate when affected_files names another markdown file/plan.
    if (!namesOtherMarkdownFile(observedGate.affected_files, paths[0]!)) {
      targets = [paths[0]!];
    }
  }
  if (targets.length !== 1) return null;
  const syntheticSeq = Math.floor(Math.max(0, maxKnownSeq)) + 0.5;
  return {
    seq: syntheticSeq,
    at: new Date().toISOString(),
    target: targets[0],
    result: observedGate,
  };
}

export function hasBlockingGateForTarget(records: readonly ChatCheck[], targetPath: string): boolean {
  const normalizedTarget = normalize(targetPath);
  if (!normalizedTarget) return false;
  const latestByGate = new Map<string, ChatCheck>();
  for (const rec of records) {
    if (normalize(rec.target) !== normalizedTarget) continue;
    const prev = latestByGate.get(rec.result.gate);
    if (!prev || rec.seq > prev.seq) latestByGate.set(rec.result.gate, rec);
  }
  return [...latestByGate.values()].some(rec => rec.result.blocking || rec.result.status === 'fail');
}

export function attachChatChecks(snapshot: Snapshot, records: ChatCheck[]) {
  if (!snapshot.target) return;
  for (const check of snapshot.checks) {
    const record = records.filter(r => r.target === normalize(snapshot.target!.path) && r.result.gate === check.id)
      .sort((a, b) => b.seq - a.seq)[0];
    if (record) check.chat = { ...record, freshness: record.inputFingerprint && snapshot.inputsFingerprint
      ? record.inputFingerprint === snapshot.inputsFingerprint ? 'unchanged' : 'changed' : 'unknown' };
  }
}
