import { roleNames } from './handoff-settings.ts';
import type {
  DirtyFileEntry,
  HandoffBlockGateBlocker,
  HandoffBlockInfo,
  HandoffCheckoutBlocker,
  HandoffErrorCategory,
  HandoffGrillingStallKind,
  HandoffRecoveryFixKind,
  HandoffWorkerChip,
} from './model.ts';

export type HandoffRecoveryAction =
  | {
      id: string;
      kind: 'retry_from_blocked';
      label: string;
      primary: boolean;
      destructive: false;
      requiresComment: boolean;
    }
  | {
      id: string;
      kind: 'recovery_fix';
      fixKind: HandoffRecoveryFixKind;
      label: string;
      primary: boolean;
      destructive: boolean;
      targetPaths: string[];
    }
  | {
      id: string;
      kind: 'send_to_rework';
      label: string;
      primary: boolean;
      destructive: false;
      requiresComment: boolean;
    }
  | {
      id: string;
      kind: 'switch_model';
      label: string;
      primary: boolean;
      destructive: false;
    }
  | {
      id: string;
      kind: 'stop_handoff';
      label: string;
      primary: false;
      destructive: false;
    };

export interface HandoffBlockGuidance {
  errorCategory: HandoffErrorCategory;
  title: string;
  summary: string;
  roleLabel: string;
  showCountdown: boolean;
  retryAfter: string | null;
  highlightRolePicker: boolean;
  expandRolePicker: boolean;
  showCommentInput: boolean;
  commentPlaceholder: string | null;
  dirtyFiles: DirtyFileEntry[];
  branch: { expected: string; actual: string | null } | null;
  hungCommand: string | null;
  gateBlockers: HandoffBlockGateBlocker[];
  actions: HandoffRecoveryAction[];
}

export interface HandoffGrillingGuidance {
  kind: HandoffGrillingStallKind;
  title: string;
  summary: string;
  primaryAction: 'finish_grilling';
  primaryLabel: string;
  secondaryLabel: string;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled error category: ${String(value)}`);
}

const STOP_ACTION: HandoffRecoveryAction = {
  id: 'stop_handoff',
  kind: 'stop_handoff',
  label: 'Остановить Handoff',
  primary: false,
  destructive: false,
};

function switchModelAction(label: string, primary = false): HandoffRecoveryAction {
  return {
    id: 'switch_model',
    kind: 'switch_model',
    label,
    primary,
    destructive: false,
  };
}

function retryAction(label: string, primary: boolean, requiresComment = false): HandoffRecoveryAction {
  return {
    id: 'retry_from_blocked',
    kind: 'retry_from_blocked',
    label,
    primary,
    destructive: false,
    requiresComment,
  };
}

function recoveryFixAction(
  fixKind: HandoffRecoveryFixKind,
  label: string,
  primary: boolean,
  destructive: boolean,
  targetPaths: string[],
): HandoffRecoveryAction {
  return {
    id: `fix_${fixKind}`,
    kind: 'recovery_fix',
    fixKind,
    label,
    primary,
    destructive,
    targetPaths,
  };
}

function reworkAction(label: string, primary: boolean): HandoffRecoveryAction {
  return {
    id: 'send_to_rework',
    kind: 'send_to_rework',
    label,
    primary,
    destructive: false,
    requiresComment: false,
  };
}

function branchSummary(block: HandoffBlockInfo): string {
  if (!block.branch) return block.blockedReason;
  const actualLabel = block.branch.actual ?? 'detached HEAD';
  return `Ожидалась ветка «${block.branch.expected}», текущая — «${actualLabel}». ${block.blockedReason}`.trim();
}

export function handoffBlockGuidance(block: HandoffBlockInfo): HandoffBlockGuidance {
  const roleLabel = roleNames[block.failedRole];
  const base = {
    errorCategory: block.errorCategory,
    roleLabel,
    retryAfter: block.retryAfter,
    dirtyFiles: block.dirtyFiles,
    branch: block.branch,
    hungCommand: block.hungCommand,
    gateBlockers: block.gateBlockers,
  };

  switch (block.errorCategory) {
    case 'rate_limit':
      return {
        ...base,
        title: 'Достигнут лимит провайдера',
        summary: block.blockedReason,
        showCountdown: block.retryAfter !== null,
        highlightRolePicker: true,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить сейчас', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`)] : []),
          STOP_ACTION,
        ],
      };

    case 'timeout':
    case 'stream':
    case 'transport':
      return {
        ...base,
        title:
          block.errorCategory === 'timeout'
            ? 'Превышено время ожидания ответа модели'
            : block.errorCategory === 'stream'
              ? 'Обрыв потока выполнения'
              : 'Сетевой сбой транспорта провайдера',
        summary: block.blockedReason,
        showCountdown: block.retryAfter !== null,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить шаг', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'auth':
    case 'model_not_found':
      return {
        ...base,
        title:
          block.errorCategory === 'auth'
            ? 'Ошибка авторизации провайдера'
            : 'Выбранная модель недоступна',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: true,
        expandRolePicker: true,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`, true)] : []),
          retryAction('Повторить с прежней моделью', !block.canSwitchModel),
          STOP_ACTION,
        ],
      };

    case 'spawn_rejected':
      return {
        ...base,
        title: 'Провайдер отклонил запуск фонового треда',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: true,
        expandRolePicker: true,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`, true)] : []),
          retryAction('Повторить запуск', !block.canSwitchModel),
          STOP_ACTION,
        ],
      };

    case 'context_length':
      return {
        ...base,
        title: 'Превышен размер контекста модели',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: true,
        expandRolePicker: true,
        showCommentInput: true,
        commentPlaceholder: 'Комментарий или уточнение области задачи (необязательно)',
        actions: [
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`, true)] : []),
          retryAction('Повторить с комментарием', !block.canSwitchModel),
          STOP_ACTION,
        ],
      };

    case 'permission':
    case 'content_filter':
      return {
        ...base,
        title:
          block.errorCategory === 'permission'
            ? 'Операция заблокирована правами доступа'
            : 'Ответ заблокирован фильтром политики провайдера',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Уточнение для повторного запуска (необязательно)',
        actions: [
          retryAction('Повторить с комментарием', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'dirty_worktree': {
      const targetPaths = block.dirtyFiles.map(file => file.path);
      return {
        ...base,
        title: 'В рабочем дереве есть незакоммиченные изменения',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          recoveryFixAction('commit_dirty', 'Закоммитить изменения через агента', true, false, targetPaths),
          recoveryFixAction('stash_dirty', 'Убрать в git stash', false, true, targetPaths),
          recoveryFixAction('discard_dirty', 'Откатить грязные файлы', false, true, targetPaths),
          retryAction('Разобрал вручную — продолжить', false),
          STOP_ACTION,
        ],
      };
    }

    case 'branch_drift':
    case 'branch_missing': {
      const restoreLabel = block.branch
        ? `Вернуть ветку «${block.branch.expected}» через агента`
        : 'Восстановить ветку через агента';
      return {
        ...base,
        title:
          block.errorCategory === 'branch_drift'
            ? 'Рабочая ветка сместилась'
            : 'Ожидаемая ветка задачи не найдена',
        summary: branchSummary(block),
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          recoveryFixAction('restore_branch', restoreLabel, true, false, []),
          retryAction('Вернул ветку вручную — продолжить', false),
          STOP_ACTION,
        ],
      };
    }

    case 'base_branch_unavailable':
    case 'base_update_failed':
    case 'git_checkout_or_create_failed':
    case 'git_repo_invalid':
      return {
        ...base,
        title: 'Состояние Git требует восстановления',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          recoveryFixAction('repair_git_head', 'Починить Git через агента', true, false, []),
          retryAction('Исправил вручную — повторить', false),
          STOP_ACTION,
        ],
      };

    case 'worker_stalled':
    case 'worker_deleted':
      return {
        ...base,
        title:
          block.errorCategory === 'worker_stalled'
            ? 'Фоновый воркер не отвечает'
            : 'Фоновый тред воркера был удалён',
        summary: block.hungCommand
          ? `${block.blockedReason} Зависшая команда: ${block.hungCommand}`.trim()
          : block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить шаг', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'verify_blocking_gate':
      return {
        ...base,
        title: 'Верификация обнаружила блокирующие замечания',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Дополнительный комментарий для кодера (необязательно)',
        actions: [
          reworkAction('Отправить в доработку кодеру', true),
          retryAction('Перезапустить Verify', false),
          STOP_ACTION,
        ],
      };

    case 'verify_invalid_gate':
    case 'verify_remediation_failed':
      return {
        ...base,
        title:
          block.errorCategory === 'verify_invalid_gate'
            ? 'Верификатор не вернул валидный отчёт гейта'
            : 'Автоисправление на Verify завершилось с ошибкой',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Пояснение перед повторным запуском или доработкой (необязательно)',
        actions: [
          retryAction('Проверить и перезапустить Verify', true),
          ...(block.canSwitchModel ? [switchModelAction('Сменить модель верификатора или фиксера')] : []),
          reworkAction('Отправить на доработку кодеру', false),
          STOP_ACTION,
        ],
      };

    case 'plan_missing_or_invalid':
      return {
        ...base,
        title: 'Файл плана не найден или некорректен',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Уточнение пути или структуры плана (необязательно)',
        actions: [
          retryAction('Повторить планирование', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'grilling_interrupted':
      return {
        ...base,
        title: 'Предварительное интервью прервано',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Ответ или уточнение для продолжения интервью',
        actions: [
          retryAction('Продолжить интервью', true),
          STOP_ACTION,
        ],
      };

    case 'unknown':
      return {
        ...base,
        title: 'Выполнение поставлено на паузу',
        summary: block.blockedReason,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Комментарий к повторному запуску (необязательно)',
        actions: [
          ...(block.canRetry ? [retryAction('Повторить шаг', true)] : []),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`, !block.canRetry)] : []),
          STOP_ACTION,
        ],
      };

    default: {
      const _exhaustive: never = block.errorCategory;
      return assertNever(_exhaustive);
    }
  }
}

export function handoffGrillingGuidance(
  kind: HandoffGrillingStallKind | null,
): HandoffGrillingGuidance | null {
  if (kind === null) return null;

  switch (kind) {
    case 'missing_brief_or_question':
      return {
        kind,
        title: 'Интервью остановилось без вопроса и итога',
        summary: 'Исследователь завершил ход без вопроса пользователю и без итогового блока handoff-brief.',
        primaryAction: 'finish_grilling',
        primaryLabel: 'Завершить интервью и собрать план',
        secondaryLabel: 'Продолжить интервью',
      };
    case 'invalid_brief_json':
      return {
        kind,
        title: 'Итог интервью содержит некорректный JSON',
        summary: 'Блок handoff-brief не прошёл проверку структуры. Завершите интервью, чтобы пересобрать бриф.',
        primaryAction: 'finish_grilling',
        primaryLabel: 'Завершить интервью и собрать план',
        secondaryLabel: 'Продолжить интервью',
      };
    default: {
      const _exhaustive: never = kind;
      return assertNever(_exhaustive);
    }
  }
}

/**
 * Group chronologically ordered worker chips into sequential columns where
 * concurrent sibling sessions (same `parentThreadId` and overlapping time
 * intervals, explicit `parallelGroup`, or simultaneously active) are stacked
 * vertically inside a single column.
 */
export function groupWorkerChipsIntoColumns(
  chips: readonly HandoffWorkerChip[],
): HandoffWorkerChip[][] {
  const columns: {
    parentKey: string;
    groupKey: string | null;
    maxEnd: number;
    items: HandoffWorkerChip[];
  }[] = [];

  for (const chip of chips) {
    const parentKey = chip.parentThreadId ?? '';
    const groupKey = chip.parallelGroup ?? null;
    const isActive = chip.state === 'reserved' || chip.state === 'sent';
    const start = typeof chip.startedAt === 'number' && Number.isFinite(chip.startedAt)
      ? chip.startedAt
      : null;
    const end = typeof chip.endedAt === 'number' && Number.isFinite(chip.endedAt)
      ? chip.endedAt
      : (isActive ? Number.POSITIVE_INFINITY : null);
    const prev = columns.at(-1);

    let joinPrev = false;
    if (prev && prev.parentKey === parentKey) {
      if (groupKey && prev.groupKey === groupKey) {
        joinPrev = true;
      } else if (start !== null && Number.isFinite(prev.maxEnd) && start < prev.maxEnd) {
        joinPrev = true;
      } else if (prev.maxEnd === Number.POSITIVE_INFINITY && isActive) {
        joinPrev = true;
      }
    }

    if (joinPrev && prev) {
      prev.items.push(chip);
      if (end !== null && end > prev.maxEnd) {
        prev.maxEnd = end;
      }
    } else {
      columns.push({
        parentKey,
        groupKey,
        maxEnd: end ?? (start ?? Number.NEGATIVE_INFINITY),
        items: [chip],
      });
    }
  }

  return columns.map(col => col.items);
}

export type CheckoutBlockerStatusInput = Pick<
  HandoffCheckoutBlocker,
  'status' | 'paused' | 'commitStatus' | 'reasons' | 'parentState' | 'bridgeState' | 'intakeState'
>;

export function checkoutBlockerStatusLabel(blocker: CheckoutBlockerStatusInput): string {
  if (blocker.parentState === 'deleted') return 'Чат удалён';
  if (blocker.parentState === 'archived') return 'Чат в архиве';
  if (blocker.bridgeState === 'stopping') return 'Останавливается…';
  const reasons = blocker.reasons;
  if (blocker.commitStatus === 'running') return 'Создаётся коммит…';
  if (reasons.includes('commit') && !reasons.includes('pipeline')) {
    if (blocker.bridgeState === 'stopped' || blocker.intakeState === 'stopped') return 'Зависший флаг коммита';
    return 'Ожидает коммит';
  }
  if (reasons.includes('recovery') && !reasons.includes('pipeline')) return 'Исправляет в фоне';
  if (reasons.includes('call') && !reasons.includes('pipeline')) return 'Активный шаг агента';
  if (blocker.status === 'done') {
    if (blocker.commitStatus === 'pending' && reasons.includes('commit')) return 'Ожидает коммит';
    return 'Ждёт подтверждения (done)';
  }
  if (blocker.status === 'blocked_external') return 'Пауза · нужно решение';
  if (blocker.paused) return 'На паузе';
  if (blocker.status === 'plan_ready') return 'План готов · ждёт решения';
  if (blocker.status === 'review') return 'Ревью';
  if (blocker.status === 'verify') return 'Проверка';
  if (blocker.status === 'implementing') return 'Выполнение';
  if (blocker.status === 'planning' || blocker.status === 'improve' || blocker.status === 'backlog') {
    return 'Планирование';
  }
  return blocker.status || 'Активный запуск';
}

const CHECKOUT_BLOCKER_TITLE_MAX = 80;

function shortenCheckoutBlockerTitle(value: string): string {
  const flat = value.trim().replace(/\s+/g, ' ');
  if (flat.length <= CHECKOUT_BLOCKER_TITLE_MAX) return flat;
  return `${flat.slice(0, CHECKOUT_BLOCKER_TITLE_MAX - 1).trimEnd()}…`;
}

export function formatCheckoutBlockerSummary(blocker: HandoffCheckoutBlocker): string {
  const label = checkoutBlockerStatusLabel(blocker);
  const rawTitle = blocker.title?.trim() ?? '';
  const head = rawTitle ? `«${shortenCheckoutBlockerTitle(rawTitle)}»` : `задача ${blocker.taskId}`;
  const parts = [head, label];
  if (blocker.parentThreadId) {
    let ref = `чат ${blocker.parentThreadId}`;
    if (blocker.parentState === 'deleted') ref += ' (чат удалён)';
    else if (blocker.parentState === 'archived') ref += ' (чат в архиве)';
    else if (blocker.parentState === 'unknown') ref += ' (статус чата неизвестен)';
    parts.push(ref);
  } else {
    if (blocker.parentState === 'deleted') parts.push('(чат удалён)');
    else if (blocker.parentState === 'archived') parts.push('(чат в архиве)');
    else if (blocker.parentState === 'unknown') parts.push('(статус чата неизвестен)');
  }
  return parts.join(' · ');
}

export type CheckoutBusyContext = 'launch' | 'resume' | 'recovery' | 'config';

export function formatCheckoutBusyError(
  blockers: readonly HandoffCheckoutBlocker[],
  context?: CheckoutBusyContext,
): string {
  let prefix = 'На этой рабочей папке уже запущен активный цикл Handoff';
  if (context === 'resume' || context === 'recovery') {
    prefix = 'На этой рабочей папке уже запущен другой активный цикл Handoff';
  }
  const guidance = 'Откройте этот чат или освободите папку в панели Handoff.';
  if (blockers.length === 0) return `${prefix}. ${guidance}`;
  const first = blockers[0];
  if (!first) return `${prefix}. ${guidance}`;
  let detail = formatCheckoutBlockerSummary(first);
  if (blockers.length > 1) detail += ` (+ ещё ${blockers.length - 1})`;
  return `${prefix}: ${detail}. ${guidance}`;
}
