import {
  describeModelSelection,
  humanizeModelId,
  type ModelSelectionDisplay,
  type ProviderDisplayCatalog,
} from '../src/handoff/handoff-settings.ts';
import type { HandoffRunView, HandoffWorkerChip } from '../src/model.ts';

export function pluralRu(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(n);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export interface WorkerModelDisplay {
  providerId: string;
  modelLabel: string;
  providerIcon: ModelSelectionDisplay['providerIcon'];
}

function stripReasoningSuffix(raw: string): string {
  const withoutQuery = raw.split('?')[0] ?? raw;
  return withoutQuery
    .replace(/\s*\((?:low|medium|high|xhigh|max|minimal|extra\s+high|низкий|средний|высокий|максимальный)\)\s*$/i, '')
    .replace(/\s*[·•]\s*(?:low|medium|high|xhigh|max|minimal|низкий|средний|высокий|максимальный)\s*$/i, '')
    .trim();
}

function inferProviderFromModel(model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes('claude') || lower.includes('sonnet') || lower.includes('opus') || lower.includes('haiku')) {
    return 'claude-code';
  }
  if (lower.includes('gemini')) {
    return 'antigravity-pool';
  }
  if (lower.includes('gpt') || /\bo[134]\b/.test(lower) || lower.includes('codex')) {
    return 'codex';
  }
  return 'unknown';
}

export function resolveWorkerModelDisplay(
  chip: Pick<HandoffWorkerChip, 'providerId' | 'modelId' | 'modelLabel'>,
  catalog?: ProviderDisplayCatalog | null,
): WorkerModelDisplay | null {
  let providerId = chip.providerId?.trim() || '';
  let rawModel = chip.modelId?.trim() || '';

  if ((!providerId || !rawModel) && chip.modelLabel?.trim()) {
    const cleaned = stripReasoningSuffix(chip.modelLabel.trim());
    const parts = cleaned.split(/\s*·\s*/).filter(Boolean);
    if (parts.length >= 2) {
      if (!providerId) providerId = parts[0]!;
      if (!rawModel) rawModel = parts[1]!;
    } else if (parts.length === 1) {
      const single = parts[0]!;
      if (!providerId && (single === 'codex' || single === 'claude-code' || single === 'antigravity-pool' || single === 'pi' || single === 'opencode2')) {
        providerId = single;
      } else if (!rawModel) {
        rawModel = single;
      }
    }
  }

  rawModel = stripReasoningSuffix(rawModel);
  if (!providerId && rawModel) {
    providerId = inferProviderFromModel(rawModel);
  }
  if (!providerId && !rawModel) return null;

  if (!rawModel) {
    const desc = describeModelSelection({ providerId, model: providerId }, catalog);
    return {
      providerId,
      modelLabel: desc.providerName,
      providerIcon: desc.providerIcon,
    };
  }

  const desc = describeModelSelection({ providerId, model: rawModel }, catalog);
  const label = desc.modelLabel || humanizeModelId(rawModel) || rawModel;
  return {
    providerId: desc.providerId,
    modelLabel: stripReasoningSuffix(label),
    providerIcon: desc.providerIcon,
  };
}

export function formatElapsedDuration(
  startedAtMs: number | null | undefined,
  endedAtMs: number = Date.now(),
): string | null {
  if (startedAtMs == null || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
  const diffSec = Math.max(0, Math.floor((endedAtMs - startedAtMs) / 1000));
  if (diffSec < 60) return `${diffSec}с`;
  const totalMin = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  if (totalMin < 60) {
    return `${totalMin}м ${String(sec).padStart(2, '0')}с`;
  }
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${hours}ч ${String(min).padStart(2, '0')}м`;
}

export interface FindingPresentation {
  title: string;
  body: string | null;
  fileChip: string | null;
}

const FILE_PATH_RE = /(?:^|[\s(`'"])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::\d+(?:-\d+)?)?)/;
const ROOT_FILE_RE = /`([A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::\d+)?)`/;

export function parseFindingPresentation(
  rawText: string,
  explicitFile?: string | null,
): FindingPresentation {
  const text = rawText.trim();
  let fileChip = explicitFile?.trim() || null;
  if (!fileChip) {
    const pathMatch = text.match(FILE_PATH_RE);
    if (pathMatch?.[1]) {
      fileChip = pathMatch[1];
    } else {
      const rootMatch = text.match(ROOT_FILE_RE);
      if (rootMatch?.[1]) fileChip = rootMatch[1];
    }
  }

  // Try splitting on newline first, then on bold title prefix, then on sentence boundary / em-dash / colon.
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const first = lines[0]!.replace(/^\*\*(.+?)\*\*:?\s*$/, '$1').replace(/^#+\s+/, '').trim();
    const rest = lines.slice(1).join('\n').trim();
    if (first && first.length <= 140) {
      return { title: first, body: rest || null, fileChip };
    }
  }

  const boldLead = text.match(/^\*\*([^*\n]{3,140})\*\*[:.\s—–-]*(.*)$/s);
  if (boldLead) {
    return {
      title: boldLead[1]!.trim(),
      body: boldLead[2]?.trim() || null,
      fileChip,
    };
  }

  const sepMatch = text.match(/^(.{8,110}?)(?:\s+[—–]\s+|:\s+|\.\s+)(.+)$/s);
  if (sepMatch) {
    return {
      title: sepMatch[1]!.trim(),
      body: sepMatch[2]!.trim() || null,
      fileChip,
    };
  }

  return { title: text, body: null, fileChip };
}

export interface ReviewGatePill {
  id: 'verify' | 'review' | 'security';
  label: string;
  tone: 'pass' | 'warn';
  threadId: string | null;
}

export function buildReviewGatePills(run: HandoffRunView): ReviewGatePill[] {
  const pills: ReviewGatePill[] = [];
  const findings = run.manualReview?.blockingFindings ?? [];
  const reviewCount = findings.filter(f => f.source === 'code_review' || f.source === 'review_gate').length;
  const securityCount = findings.filter(f => f.source === 'security_audit').length;

  const lastByStage = (stages: readonly string[]): HandoffWorkerChip | undefined => {
    for (let i = run.completedSources.length - 1; i >= 0; i -= 1) {
      const chip = run.completedSources[i];
      if (chip && stages.includes(chip.stage)) return chip;
    }
    return undefined;
  };

  const verifier = lastByStage(['verifier', 'verify-fix']);
  if (run.runPostVerify || verifier) {
    const failed = verifier?.state === 'failed';
    pills.push({
      id: 'verify',
      label: failed ? 'Верификация · FAIL' : 'Верификация · PASS',
      tone: failed ? 'warn' : 'pass',
      threadId: verifier?.threadId ?? null,
    });
  }

  const reviewer = lastByStage(['reviewer', 'review-gate']);
  if (!run.skipReview || reviewer || reviewCount > 0) {
    const label = reviewCount > 0
      ? `Ревью кода · ${reviewCount} ${pluralRu(reviewCount, 'замечание', 'замечания', 'замечаний')}`
      : 'Ревью кода · PASS';
    pills.push({
      id: 'review',
      label,
      tone: reviewCount > 0 ? 'warn' : 'pass',
      threadId: reviewer?.threadId ?? null,
    });
  }

  const security = lastByStage(['security-sidecar']);
  if (security || securityCount > 0) {
    const label = securityCount > 0
      ? `Безопасность · ${securityCount} ${pluralRu(securityCount, 'замечание', 'замечания', 'замечаний')}`
      : 'Безопасность · PASS';
    pills.push({
      id: 'security',
      label,
      tone: securityCount > 0 ? 'warn' : 'pass',
      threadId: security?.threadId ?? null,
    });
  }

  return pills;
}

const TIMELINE_STAGE_LABELS: Record<string, string> = {
  grilling: 'Исследование',
  explore: 'Исследование',
  planner: 'Планировщик',
  improver: 'Уточнение плана',
  'plan-checker': 'Проверка плана',
  'fast-fix': 'Правка плана',
  implementer: 'Кодер',
  'coder-worker': 'Кодер',
  verifier: 'Верификация',
  'verify-fix': 'Исправление проверки',
  reviewer: 'Ревью кода',
  'security-sidecar': 'Безопасность',
  'review-gate': 'Сводка ревью',
  commit: 'Коммит',
};

function dedupeModels(chips: readonly HandoffWorkerChip[], catalog?: ProviderDisplayCatalog | null): WorkerModelDisplay[] {
  const seen = new Set<string>();
  const out: WorkerModelDisplay[] = [];
  for (const chip of chips) {
    const resolved = resolveWorkerModelDisplay(chip, catalog);
    if (!resolved) continue;
    const key = `${resolved.providerId}:${resolved.modelLabel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function coderTaskNumber(chip: HandoffWorkerChip): number | null {
  const raw = chip.taskLabel?.trim() ?? '';
  const m = raw.match(/#?(\d+)/);
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

export function buildCompactCompletedPreview(completedSources: readonly HandoffWorkerChip[]): string {
  const parts: string[] = [];
  const hasExplore = completedSources.some(c => c.stage === 'grilling' || c.stage === 'explore');
  const hasPlan = completedSources.some(c => c.stage === 'planner' || c.stage === 'improver' || c.stage === 'plan-checker');
  const coderWorkers = completedSources.filter(c => c.stage === 'coder-worker');
  const hasImpl = completedSources.some(c => c.stage === 'implementer');
  const hasVerify = completedSources.some(c => c.stage === 'verifier' || c.stage === 'verify-fix');
  const hasReview = completedSources.some(c => c.stage === 'reviewer' || c.stage === 'review-gate' || c.stage === 'security-sidecar');

  if (hasExplore) parts.push('Исследование');
  if (hasPlan) parts.push('План');
  if (coderWorkers.length > 0) {
    const nums = coderWorkers.map(coderTaskNumber).filter((n): n is number => n !== null).sort((a, b) => a - b);
    if (nums.length >= 2) {
      parts.push(`Кодер #${nums[0]}–${nums[nums.length - 1]}`);
    } else if (nums.length === 1) {
      parts.push(`Кодер #${nums[0]}`);
    } else {
      parts.push(`Кодер · ${coderWorkers.length}`);
    }
  } else if (hasImpl) {
    parts.push('Код');
  }
  if (hasVerify) parts.push('Проверка');
  if (hasReview) parts.push('Ревью');
  return parts.join(' → ');
}

export type HandoffTimelineRow =
  | {
      kind: 'stage';
      key: string;
      title: string;
      subtitle: string | null;
      status: 'completed' | 'failed' | 'cancelled';
      models: WorkerModelDisplay[];
      threadId: string | null;
      chips: HandoffWorkerChip[];
    }
  | {
      kind: 'coder-group';
      key: string;
      title: string;
      subtitle: string;
      status: 'completed' | 'failed';
      models: WorkerModelDisplay[];
      branches: HandoffWorkerChip[];
    }
  | {
      kind: 'active-group';
      key: string;
      title: string;
      subtitle: string;
      models: WorkerModelDisplay[];
      workers: HandoffWorkerChip[];
    }
  | {
      kind: 'upcoming';
      key: string;
      title: string;
      subtitle: string;
      aside: string;
    };

export function buildHandoffTimelineRows(
  run: HandoffRunView,
  catalog?: ProviderDisplayCatalog | null,
): HandoffTimelineRow[] {
  const rows: HandoffTimelineRow[] = [];
  const completed = run.completedSources;

  let i = 0;
  while (i < completed.length) {
    const chip = completed[i]!;

    // Combine planner + adjacent improver / plan-checker into one tidy row
    if (chip.stage === 'planner') {
      const group: HandoffWorkerChip[] = [chip];
      while (i + 1 < completed.length && ['improver', 'plan-checker'].includes(completed[i + 1]!.stage)) {
        i += 1;
        group.push(completed[i]!);
      }
      const hasCheck = group.some(c => c.stage === 'plan-checker' || c.stage === 'improver');
      const totalTasks = run.checklistProgress?.total ?? null;
      const subtitleParts: string[] = [];
      if (totalTasks !== null) {
        subtitleParts.push(`${totalTasks} ${pluralRu(totalTasks, 'задача', 'задачи', 'задач')}`);
      }
      const hasFailed = group.some(c => c.state === 'failed');
      const lastWithThread = [...group].reverse().find(c => c.threadId);
      rows.push({
        kind: 'stage',
        key: `plan:${group[0]!.attemptId}`,
        title: hasCheck ? 'Планировщик + проверка плана' : 'Планировщик',
        subtitle: subtitleParts.join(' · ') || null,
        status: hasFailed ? 'failed' : group.every(c => c.state === 'cancelled') ? 'cancelled' : 'completed',
        models: dedupeModels(group, catalog),
        threadId: lastWithThread?.threadId ?? null,
        chips: group,
      });
      i += 1;
      continue;
    }

    // Group consecutive coder-worker subthreads into a compact collapsible row
    if (chip.stage === 'coder-worker') {
      const group: HandoffWorkerChip[] = [chip];
      while (i + 1 < completed.length && completed[i + 1]!.stage === 'coder-worker') {
        i += 1;
        group.push(completed[i]!);
      }
      const nums = group.map(coderTaskNumber).filter((n): n is number => n !== null).sort((a, b) => a - b);
      const rangeTitle = nums.length >= 2
        ? `Кодер · задачи #${nums[0]}–${nums[nums.length - 1]}`
        : nums.length === 1
          ? `Кодер · задача #${nums[0]}`
          : `Кодер · ${group.length} ${pluralRu(group.length, 'задача', 'задачи', 'задач')}`;
      const failedCount = group.filter(c => c.state === 'failed').length;
      const subtitle = failedCount > 0
        ? `${group.length - failedCount} закрыто, ${failedCount} с ошибкой`
        : `${group.length} ${pluralRu(group.length, 'задача закрыта', 'задачи закрыто', 'задач закрыто')}`;
      rows.push({
        kind: 'coder-group',
        key: `coders:${group[0]!.attemptId}`,
        title: rangeTitle,
        subtitle,
        status: failedCount > 0 ? 'failed' : 'completed',
        models: dedupeModels(group, catalog),
        branches: group,
      });
      i += 1;
      continue;
    }

    const baseTitle = TIMELINE_STAGE_LABELS[chip.stage] ?? chip.stage;
    const title = chip.taskLabel && !baseTitle.includes(chip.taskLabel)
      ? `${baseTitle} · ${chip.taskLabel}`
      : baseTitle;
    const status: 'completed' | 'failed' | 'cancelled' =
      chip.state === 'failed' ? 'failed' : chip.state === 'cancelled' ? 'cancelled' : 'completed';
    rows.push({
      kind: 'stage',
      key: chip.attemptId,
      title,
      subtitle: chip.reason || (chip.round && chip.round > 1 ? `Раунд ${chip.round}` : null),
      status,
      models: dedupeModels([chip], catalog),
      threadId: chip.threadId,
      chips: [chip],
    });
    i += 1;
  }

  // Active workers row inside timeline
  if (run.activeWorkers.length > 0) {
    const activeCoders = run.activeWorkers.filter(w => w.stage === 'coder-worker' || w.stage === 'implementer');
    if (activeCoders.length >= 2) {
      const nums = activeCoders.map(coderTaskNumber).filter((n): n is number => n !== null);
      const title = nums.length > 0
        ? `Кодер · ${nums.map(n => `#${n}`).join(' и ')}`
        : `Кодер · ${activeCoders.length} потока`;
      rows.push({
        kind: 'active-group',
        key: 'active:coders',
        title,
        subtitle: `Выполняются параллельно (${activeCoders.length} ${pluralRu(activeCoders.length, 'поток', 'потока', 'потоков')})`,
        models: dedupeModels(activeCoders, catalog),
        workers: activeCoders,
      });
    } else {
      for (const w of run.activeWorkers) {
        const baseTitle = TIMELINE_STAGE_LABELS[w.stage] ?? w.stage;
        const title = w.taskLabel ? `${baseTitle} · ${w.taskLabel}` : baseTitle;
        rows.push({
          kind: 'active-group',
          key: `active:${w.attemptId}`,
          title,
          subtitle: w.reason || 'Выполняется в фоне',
          models: dedupeModels([w], catalog),
          workers: [w],
        });
      }
    }
  }

  // Upcoming stages muted row when run is still in progress
  if (['grilling', 'backlog', 'planning', 'improve', 'plan_ready', 'implementing'].includes(run.status)) {
    const upcoming: string[] = [];
    if (['grilling', 'backlog', 'planning', 'improve', 'plan_ready'].includes(run.status)) {
      upcoming.push('Реализация');
    }
    if (run.runPostVerify) upcoming.push('Верификация');
    if (!run.skipReview) {
      upcoming.push('Ревью');
      upcoming.push('Безопасность');
    }
    if (upcoming.length > 0) {
      const triggerHint = run.status === 'implementing' && run.checklistProgress?.total
        ? `Запустятся автоматически после задачи ${run.checklistProgress.total}`
        : 'Запустятся автоматически по завершении этапа';
      rows.push({
        kind: 'upcoming',
        key: 'upcoming',
        title: upcoming.join(' → '),
        subtitle: triggerHint,
        aside: 'по настройкам ролей',
      });
    }
  }

  return rows;
}
