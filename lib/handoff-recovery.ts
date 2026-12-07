export type RecoveryOption = {
  id: string;
  label: string;
  comment: string;
  recommended?: boolean;
};

export type RecoveryGuidance = {
  hint: string;
  placeholder: string;
  options: RecoveryOption[];
};

const DIRTY_FILE_RE = /Перед группой нужно разобрать изменения:\s*(.+?)\s*$/;

/** Build context-aware Russian recovery guidance and one-click comment presets for a paused Handoff Run. */
export function handoffRecoveryGuidance(
  reason: string | null | undefined,
  phase: string,
  taskId?: string | null,
): RecoveryGuidance {
  const text = (reason ?? '').trim();
  const dirtyFile = DIRTY_FILE_RE.exec(text)?.[1]?.trim();

  if (dirtyFile) {
    return {
      hint: `В папке есть незакоммиченные правки (${dirtyFile}). Закоммитьте их, уберите в git stash или откатите, затем выберите вариант и нажмите «Возобновить после разбора».`,
      placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
      options: [
        {
          id: 'commit-dirty',
          label: `Закоммитил ${dirtyFile}`,
          comment: `Закоммитил изменения (${dirtyFile}), папка чистая — можно продолжать.`,
          recommended: true,
        },
        {
          id: 'stash-dirty',
          label: 'Убрал в git stash',
          comment: `Убрал незакоммиченные правки (${dirtyFile}) в git stash, можно продолжать.`,
        },
        {
          id: 'revert-dirty',
          label: `Откатил ${dirtyFile}`,
          comment: `Откатил лишние изменения в ${dirtyFile}, можно продолжать.`,
        },
      ],
    };
  }

  if (/неподтверждённые изменения/i.test(text)) {
    return {
      hint: 'В рабочей папке есть незафиксированные или неподтверждённые правки. Проверьте git status, закоммитьте нужное или уберите лишнее в stash, затем возобновите.',
      placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
      options: [
        {
          id: 'cleaned-worktree',
          label: 'Разобрал изменения в git',
          comment: 'Проверил git status и зафиксировал изменения, можно продолжать.',
          recommended: true,
        },
        {
          id: 'stashed-worktree',
          label: 'Убрал лишнее в stash',
          comment: 'Убрал лишние правки в git stash, рабочая папка чистая.',
        },
      ],
    };
  }

  if (/отклонил запуск|модел|reasoning|провайдер/i.test(text)) {
    return {
      hint: 'BB отклонил запуск фонового воркера. Проверьте выбранную модель и провайдера роли в настройках «Исполнители», затем возобновите.',
      placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
      options: [
        {
          id: 'fixed-model',
          label: 'Поправил модель роли',
          comment: 'Поправил модель/провайдера в настройках роли, повтори запуск.',
          recommended: true,
        },
        {
          id: 'retry-spawn',
          label: 'Повторить запуск',
          comment: 'Провайдер снова доступен, повтори запуск исполнителя.',
        },
      ],
    };
  }

  if (/Command failed:\s*git|Git \(HEAD\)|git rev-parse|ветк/i.test(text)) {
    return {
      hint: 'Ошибка Git в репозитории. Почините ветку/HEAD (или отключите Git в настройках «Цикл Handoff»), затем возобновите.',
      placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
      options: [
        {
          id: 'fixed-git',
          label: 'Починил Git',
          comment: 'Починил состояние Git-репозитория, повтори шаг.',
          recommended: true,
        },
        {
          id: 'disabled-git',
          label: 'Отключил Git в Handoff',
          comment: 'Отключил Git в настройках Handoff, продолжай без Git.',
        },
      ],
    };
  }

  if (/Укажите Task N/i.test(text) || phase === 'verify' || phase === 'review') {
    const num = taskId?.trim() || '1';
    return {
      hint: 'Проверка или ревью остановились на ручном разборе. Укажите номер задачи плана (Task N), которую нужно доработать, и нажмите «Возобновить после разбора».',
      placeholder: 'Task N и описание исправления',
      options: [
        {
          id: 'fix-task',
          label: `Доработать Task ${num}`,
          comment: `Task ${num}: исправь замечания проверки и заново прогони тесты.`,
          recommended: true,
        },
        {
          id: 'recheck-task',
          label: `Перепроверить Task ${num}`,
          comment: `Task ${num}: проверь критерии плана и обнови отчёт без лишних правок.`,
        },
      ],
    };
  }

  if (/Попытка прервана|не содержит отчёта|не подтверждены журналом|не проявляет активности|Сбой/i.test(text)) {
    return {
      hint: 'Фоновая попытка прервалась или не подтвердила проверки. Можно безопасно повторить этот шаг.',
      placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
      options: [
        {
          id: 'retry-full',
          label: 'Повторить шаг и проверки',
          comment: 'Повтори попытку целиком и прогони все обязательные проверки.',
          recommended: true,
        },
        {
          id: 'continue-current',
          label: 'Продолжить с текущими файлами',
          comment: 'Продолжи с учётом текущего состояния рабочей папки и заверши проверку.',
        },
      ],
    };
  }

  return {
    hint: 'Этап поставлен на паузу. Устраните причину выше, выберите готовый вариант или напишите комментарий и нажмите «Возобновить после разбора».',
    placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
    options: [
      {
        id: 'resolved-retry',
        label: 'Причина устранена — повторить',
        comment: 'Причина устранена, повтори текущий шаг.',
        recommended: true,
      },
      {
        id: 'continue-state',
        label: 'Продолжить с текущим состоянием',
        comment: 'Продолжи с текущим состоянием рабочей папки.',
      },
    ],
  };
}
