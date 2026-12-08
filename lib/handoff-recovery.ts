export type RecoveryOptionMode = 'agent_fix' | 'instant_resume' | 'reverify' | 'fill_comment';

export type RecoveryOption = {
  id: string;
  label: string;
  comment: string;
  mode: RecoveryOptionMode;
  instruction?: string;
  recommended?: boolean;
  destructive?: boolean;
};

export type RecoveryGuidance = {
  hint: string;
  placeholder: string;
  options: RecoveryOption[];
};

export type GrillingQuickAction = {
  id: string;
  label: string;
  prompt: string;
  recommended?: boolean;
};

/** One-click chat replies when Handoff grilling stops without a valid question or handoff-brief block. */
export function handoffGrillingQuickActions(reason: string | null | undefined): GrillingQuickAction[] {
  const text = (reason ?? '').trim();
  if (!text) return [];
  if (/handoff-brief|Продолжи интервью|Интервью прервано/i.test(text)) {
    return [
      {
        id: 'finish-brief',
        label: 'Завершить интервью и к плану',
        prompt: 'Заверши интервью и выведи итоговый блок handoff-brief с JSON, чтобы перейти к планированию.',
        recommended: true,
      },
      {
        id: 'continue-interview',
        label: 'Продолжить интервью',
        prompt: 'Продолжи интервью',
      },
    ];
  }
  if (/цитат|сводк|slug|criteria|Required/i.test(text)) {
    return [
      {
        id: 'fix-brief',
        label: 'Пересобрать handoff-brief',
        prompt: `Исправь ошибку сводки («${text}») и выведи корректный итоговый блок handoff-brief с JSON.`,
        recommended: true,
      },
      {
        id: 'continue-interview',
        label: 'Продолжить интервью',
        prompt: 'Продолжи интервью',
      },
    ];
  }
  return [];
}

const DIRTY_FILE_RE = /Перед группой нужно разобрать изменения:\s*(.+?)\s*$/;
const WORKSPACE_DRIFT_RE = /Рабочая копия изменилась после приёмки группы\.|План или кандидат изменился перед Verify\.|План или файлы кандидата изменились после проверки\.|Кандидат изменился после проверки\.|Кандидат изменился во время проверки|Рабочая копия изменилась перед коммитом\.|Версия изменилась во время Review\.|Кандидат изменился после Review\.|Файл изменился после Review:|HEAD изменился после Review\.|Ветка Run изменилась\./;
const RECOVERY_FIX_REBASELINE_RE = /неподтверждённые изменения|Перед группой нужно разобрать изменения:|Рабочая копия изменилась после приёмки группы\.|План или кандидат изменился перед Verify\.|План или файлы кандидата изменились после проверки\.|Кандидат изменился после проверки\.|Кандидат изменился во время проверки|Рабочая копия изменилась перед коммитом\.|Версия изменилась во время Review\.|Кандидат изменился после Review\.|Файл изменился после Review:|HEAD изменился после Review\.|Ветка Run изменилась\./i;

/** Returns true when a paused Handoff Run failed due to workspace/HEAD drift and can safely re-sync its baseline on explicit owner resume. */
export function isWorkspaceDriftReason(
  reason: string | null | undefined,
  options?: { afterRecoveryFix?: boolean },
): boolean {
  const text = (reason ?? '').trim();
  if (!text) return false;
  return options?.afterRecoveryFix ? RECOVERY_FIX_REBASELINE_RE.test(text) : WORKSPACE_DRIFT_RE.test(text);
}

export const ACCEPT_NO_CHANGES_COMMENT = 'Принять текущее состояние без изменений файлов и выполнить проверку.';

export function isAcceptNoChangesComment(comment: string): boolean {
  return /без изменений файлов|без правок кода|принять без правок/i.test(comment);
}

/** Build context-aware Russian recovery guidance and one-click actions (agent auto-fix + auto-resume, instant retry, or comment fill) for a paused Handoff Run. */
export function handoffRecoveryGuidance(
  reason: string | null | undefined,
  phase: string,
  taskId?: string | null,
  options?: { isRecovery?: boolean },
): RecoveryGuidance {
  const text = (reason ?? '').trim();
  const dirtyFile = DIRTY_FILE_RE.exec(text)?.[1]?.trim();

  if (dirtyFile) {
    return {
      hint: `В папке есть незакоммиченные правки (${dirtyFile}). Выберите действие — агент выполнит его сам и автоматически продолжит Handoff:`,
      placeholder: 'Или введите свой комментарий, если разобрали вручную',
      options: [
        {
          id: 'commit-dirty',
          label: `Закоммитить ${dirtyFile}`,
          comment: `Агент закоммитил изменения (${dirtyFile}), папка чистая — можно продолжать.`,
          mode: 'agent_fix',
          instruction: `Проверь git status и дифф файла «${dirtyFile}», затем выполни git add -- "${dirtyFile}" и git commit с коротким осмысленным сообщением (не трогай другие файлы). Убедись, что «${dirtyFile}» больше не отображается в git status --short.`,
          recommended: true,
        },
        {
          id: 'stash-dirty',
          label: `Убрать ${dirtyFile} в stash`,
          comment: `Агент убрал незакоммиченные правки (${dirtyFile}) в git stash, папка чистая.`,
          mode: 'agent_fix',
          instruction: `Сохрани незакоммиченные правки файла «${dirtyFile}» в git stash (git stash push -u -m "handoff: save ${dirtyFile}" -- "${dirtyFile}") и убедись, что «${dirtyFile}» больше не отображается в git status --short.`,
          destructive: true,
        },
        {
          id: 'revert-dirty',
          label: `Откатить ${dirtyFile}`,
          comment: `Агент откатил лишние изменения в ${dirtyFile}, папка чистая.`,
          mode: 'agent_fix',
          instruction: `Если файл «${dirtyFile}» отслеживается в Git, откати изменения командой git checkout -- "${dirtyFile}"; если это неотслеживаемый временный файл, аккуратно убери его в корзину / удали. Убедись, что «${dirtyFile}» исчез из git status --short.`,
          destructive: true,
        },
      ],
    };
  }

  if (/неподтверждённые изменения/i.test(text)) {
    return {
      hint: 'В рабочей папке есть незафиксированные или неподтверждённые правки. Выберите действие — агент разберёт их и продолжит Handoff:',
      placeholder: 'Или введите свой комментарий, если разобрали вручную',
      options: [
        {
          id: 'commit-worktree',
          label: 'Закоммитить текущие правки',
          comment: 'Агент проверил git status и закоммитил изменения, можно продолжать.',
          mode: 'agent_fix',
          instruction: 'Проверь git status --short, зафиксируй текущие незакоммиченные изменения отдельным коммитом (git add -A && git commit с понятным сообщением) и убедись, что git status --short пуст.',
          recommended: true,
        },
        {
          id: 'stash-worktree',
          label: 'Убрать правки в stash',
          comment: 'Агент убрал лишние правки в git stash, рабочая папка чистая.',
          mode: 'agent_fix',
          instruction: 'Сохрани все незакоммиченные изменения в git stash (git stash push -u -m "handoff: save working tree") и убедись, что git status --short пуст.',
          destructive: true,
        },
      ],
    };
  }

  if (WORKSPACE_DRIFT_RE.test(text)) {
    return {
      hint: 'Состояние рабочей папки или Git HEAD изменилось после прошлого снимка (например, после коммита или ручной правки). Можно принять текущее состояние как новую базу и продолжить Handoff без остановки:',
      placeholder: 'Или введите комментарий и нажмите «Возобновить после разбора»',
      options: [
        {
          id: 'resync-workspace',
          label: 'Принять текущее состояние и продолжить',
          comment: 'Принять текущее состояние рабочей папки как новую базу и продолжить Handoff.',
          mode: 'instant_resume',
          recommended: true,
        },
        {
          id: 'commit-before-resync',
          label: 'Сначала закоммитить правки',
          comment: 'Агент проверил git status и зафиксировал незакоммиченные правки, можно продолжать.',
          mode: 'agent_fix',
          instruction: 'Проверь git status --short. Если есть незакоммиченные правки, зафиксируй их отдельным коммитом (git add -A && git commit с понятным сообщением) и убедись, что git status --short пуст. Если рабочая папка уже чистая, просто подтверди это через git status --short.',
        },
      ],
    };
  }

  const isGateFindingPause = !options?.isRecovery && (phase === 'verify' || phase === 'review')
    && (/Укажите Task N|несоответств|замечани|блокер|review\.|verify\.|Task \d+/i.test(text));

  if (!isGateFindingPause && /отклонил запуск|выбор модели|расходится со снимком роли|не выбрана модель|не настроена модель|неверный провайдер|провайдер.*недоступ/i.test(text)) {
    return {
      hint: 'BB отклонил запуск фонового воркера. Проверьте выбранную модель и провайдера роли в настройках «Исполнители», затем возобновите:',
      placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
      options: [
        {
          id: 'fixed-model',
          label: 'Поправил модель роли — повторить',
          comment: 'Поправил модель/провайдера в настройках роли, повтори запуск.',
          mode: 'fill_comment',
          recommended: true,
        },
        {
          id: 'retry-spawn',
          label: 'Повторить запуск сейчас',
          comment: 'Провайдер снова доступен, повтори запуск исполнителя.',
          mode: 'instant_resume',
        },
      ],
    };
  }

  const branchDrift = /Ветка репозитория изменилась: ожидалась «([^»]+)»(?:, текущая «([^»]+)»)?/i.exec(text);
  if (branchDrift) {
    const expected = branchDrift[1]!;
    const actual = branchDrift[2];
    return {
      hint: `Воркер переключил ветку репозитория${actual ? ` (сейчас «${actual}» вместо «${expected}»)` : ` (ожидалась «${expected}»)`}. Агент может безопасно вернуть нужную ветку и продолжить Handoff:`,
      placeholder: 'Или введите свой комментарий, если вернули ветку вручную',
      options: [
        {
          id: 'restore-branch',
          label: `Вернуть ветку ${expected}`,
          comment: `Агент вернул рабочую ветку «${expected}», можно продолжать.`,
          mode: 'agent_fix',
          instruction: `Проверь git status --short и текущую ветку (git rev-parse --abbrev-ref HEAD). Не теряя локальные изменения, верни репозиторий на ветку «${expected}» (git checkout "${expected}") и убедись, что git rev-parse --abbrev-ref HEAD возвращает «${expected}».`,
          recommended: true,
        },
        {
          id: 'branch-restored-manual',
          label: 'Вернул ветку вручную — продолжить',
          comment: `Вернул ветку «${expected}» вручную, продолжай.`,
          mode: 'instant_resume',
        },
      ],
    };
  }

  if (!isGateFindingPause && /Command failed:\s*git|Git \(HEAD\)|git rev-parse|ветк[аиу]\s+(?:репозитория|не определена|изменил)/i.test(text)) {
    return {
      hint: 'Ошибка Git в репозитории. Агент может сам диагностировать и починить состояние Git, либо вы можете отключить Git в настройках «Цикл Handoff»:',
      placeholder: 'Или введите свой комментарий, если починили вручную',
      options: [
        {
          id: 'fix-git-agent',
          label: 'Починить Git через агента',
          comment: 'Агент починил состояние Git-репозитория, можно продолжать.',
          mode: 'agent_fix',
          instruction: 'Проверь git status, git branch -a и git rev-parse --verify HEAD. Если в репозитории нет ни одного коммита (unborn HEAD) или сломана ветка, аккуратно приведи Git в рабочее состояние (создай начальный коммит на ветке main или восстанови корректный HEAD), не теряя пользовательские файлы, и проверь git rev-parse --verify HEAD.',
          recommended: true,
        },
        {
          id: 'disabled-git',
          label: 'Отключил Git в настройках',
          comment: 'Отключил Git в настройках Handoff, продолжай без Git.',
          mode: 'fill_comment',
        },
      ],
    };
  }

  if (phase === 'verify' && !options?.isRecovery && /Нет подтверждения чтения всех документов|Нет результата обязательных критериев|Отсутствуют свидетельства Verify|Нет итогового Verify gate|Verify проверял другую редакцию/i.test(text)) {
    return {
      hint: 'Предыдущий прогон Verify не прошёл проверку формата или журнала команд BB. Можно сразу перезапустить Verify с новыми правилами или отправить конкретные задачи (Task N) в доработку:',
      placeholder: 'Task N и описание исправления (если хотите сразу отправить в доработку)',
      options: [
        {
          id: 'reverify-now',
          label: 'Перезапустить Verify',
          comment: 'Повторный запуск Verify с актуальными правилами проверки.',
          mode: 'reverify',
          recommended: true,
        },
        {
          id: 'verify-fix-tasks',
          label: 'Отправить Task N на доработку',
          comment: `Task ${taskId?.trim() || '1'}: исправь замечания Verify и прогони тесты.`,
          mode: 'fill_comment',
        },
      ],
    };
  }

  const closureFirst = /Все прежние блокеры Review закрыты, но найдены новые \(([^)]+)\)/i.exec(text);
  if (closureFirst && phase === 'review' && !options?.isRecovery) {
    const newIds = closureFirst[1]!;
    const target = `Task ${taskId?.trim() || '1'}`;
    return {
      hint: `Все прошлые блокеры Review закрыты, но найдены новые (${newIds}). Вы можете принять результат кнопкой «Принять без доработки» выше или отправить новые замечания в доработку:`,
      placeholder: 'Комментарий к доработке (или примите результат кнопкой выше)',
      options: [
        {
          id: 'fix-new-blockers',
          label: 'Доработать новые замечания',
          comment: `${target}: исправь новые замечания Review (${newIds}) и заново прогони проверки.`,
          mode: 'fill_comment',
          recommended: true,
        },
      ],
    };
  }

  if (!isGateFindingPause && /(?:HTTP\s*429|\b429\b\s*(?:Too Many|rate|error)|rate[ -]?limit|quota|overloaded|capacity|request\s+timed?\s*out|timed?\s*out\s+waiting)/i.test(text)) {
    return {
      hint: 'Провайдер модели временно ограничил запросы (лимит, квота или таймаут). Можно повторить шаг сейчас или сменить модель роли в настройках «Исполнители»:',
      placeholder: 'Комментарий к повтору (или выберите вариант выше)',
      options: [
        {
          id: 'retry-after-quota',
          label: 'Повторить шаг сейчас',
          comment: 'Лимит провайдера прошёл, повтори шаг.',
          mode: 'instant_resume',
          recommended: true,
        },
        {
          id: 'switched-model-quota',
          label: 'Поменял модель роли — повторить',
          comment: 'Переключил модель роли в настройках, повтори шаг.',
          mode: 'fill_comment',
        },
      ],
    };
  }

  if (/Task \d+:\s*код выхода \d+/i.test(text)) {
    const target = `Task ${taskId?.trim() || '1'}`;
    return {
      hint: 'Локальная проверка задачи завершилась с ошибкой (ненулевой код выхода). Можно сразу отправить кодеру ещё один проход исправления или уточнить подсказку ниже:',
      placeholder: 'Уточните, что именно нужно исправить, и нажмите «Возобновить после разбора»',
      options: [
        {
          id: 'retry-task-fix',
          label: `Исправить ${target} и перепроверить`,
          comment: `Исправь провалившуюся проверку ${target} в рабочей копии и заново прогони все команды проверки.`,
          mode: 'instant_resume',
          recommended: true,
        },
        {
          id: 'explain-task-fix',
          label: 'Добавить подсказку для фиксера',
          comment: `${target}: `,
          mode: 'fill_comment',
        },
      ],
    };
  }

  if (/не содержит изменений/i.test(text)) {
    return {
      hint: 'Кодер завершил шаг без изменений файлов в репозитории (например, проверочная задача, внешние артефакты или код уже готов). Можно сразу принять результат и перейти к проверке, либо уточнить правку для кодера:',
      placeholder: 'Опишите конкретное изменение в коде или нажмите кнопку выше',
      options: [
        {
          id: 'accept-no-changes',
          label: 'Принять без правок и проверить',
          comment: ACCEPT_NO_CHANGES_COMMENT,
          mode: 'instant_resume',
          recommended: true,
        },
        {
          id: 'retry-with-details',
          label: 'Уточнить правку для кодера',
          comment: `Task ${taskId?.trim() || '1'}: внеси конкретные правки по замечанию и прогони проверки.`,
          mode: 'fill_comment',
        },
      ],
    };
  }

  const deterministicFailure = /конфликт|патч не ложится|отсутствует\s+aif-|изменился после|чужой план|заняты другим Run|git add/i.test(text);
  const isTechnicalFailure = !deterministicFailure && (!!options?.isRecovery || /Попытка прервана|не содержит отчёта|не подтверждены журналом|не проявляет активности|Сбой|Проверяющий не завершил работу|Перепроверка прервана|В журнале Review отсутствует команда|context overflow|Превышен лимит контекста|Не хватает материалов по блокеру|Нет действительного .* gate|Ответ относится к другой версии/i.test(text));
  if (isTechnicalFailure && !/Укажите Task N/i.test(text)) {
    return {
      hint: 'Фоновая попытка прервалась или завершилась технической ошибкой. Можно сразу повторить шаг в один клик:',
      placeholder: 'Или введите уточняющий комментарий для повтора',
      options: [
        {
          id: 'retry-full',
          label: 'Повторить шаг и проверки',
          comment: 'Повтори попытку целиком и прогони все обязательные проверки.',
          mode: 'instant_resume',
          recommended: true,
        },
        {
          id: 'continue-current',
          label: 'Продолжить с текущими файлами',
          comment: 'Продолжи с учётом текущего состояния рабочей папки и заверши проверку.',
          mode: 'instant_resume',
        },
      ],
    };
  }

  if (/Укажите Task N/i.test(text) || phase === 'verify' || phase === 'review') {
    const mentioned = [...new Set([...text.matchAll(/"taskIds"\s*:\s*\[([^\]]+)\]/g)].flatMap(m => [...m[1].matchAll(/\d+/g)].map(n => n[0])))];
    const targetTasks = mentioned.length ? mentioned : [taskId?.trim() || '1'];
    const labelTasks = targetTasks.length === 1 ? `Task ${targetTasks[0]}` : `Task ${targetTasks.join(', ')}`;
    const commentTasks = targetTasks.map(n => `Task ${n}`).join(', ');
    return {
      hint: 'Проверка или ревью требуют указать номер задачи плана (Task N) для доработки. Выберите вариант или уточните номер ниже:',
      placeholder: 'Task N и описание исправления',
      options: [
        {
          id: 'fix-task',
          label: `Доработать ${labelTasks}`,
          comment: `${commentTasks}: исправь замечания проверки и заново прогони тесты.`,
          mode: 'fill_comment',
          recommended: true,
        },
        ...(phase === 'verify' && !options?.isRecovery ? [{
          id: 'reverify-fallback',
          label: 'Перезапустить Verify',
          comment: 'Повторный запуск Verify.',
          mode: 'reverify' as const,
        }] : [{
          id: 'recheck-task',
          label: `Перепроверить ${labelTasks}`,
          comment: `${commentTasks}: проверь критерии плана и обнови отчёт без лишних правок.`,
          mode: 'fill_comment' as const,
        }]),
      ],
    };
  }

  return {
    hint: 'Этап поставлен на паузу. Выберите действие или напишите комментарий и нажмите «Возобновить после разбора»:',
    placeholder: 'Комментарий к возобновлению (или выберите вариант выше)',
    options: [
      {
        id: 'resolved-retry',
        label: 'Повторить текущий шаг',
        comment: 'Причина устранена, повтори текущий шаг.',
        mode: 'instant_resume',
        recommended: true,
      },
      {
        id: 'continue-state',
        label: 'Продолжить с текущим состоянием',
        comment: 'Продолжи с текущим состоянием рабочей папки.',
        mode: 'fill_comment',
      },
    ],
  };
}
