[К README](../README.md) · [Workflow и проверки →](workflow.md)

# Автоматический цикл Handoff

**Handoff** — встроенный оркестратор BB AIF Helper на базе ядра [`lee-to/aif-handoff`](https://github.com/lee-to/aif-handoff) (`ef2170d`, адаптировано в `lib/handoff-core/`), который ведёт задачу от постановки до проверенного кода в фоновых дочерних тредах BB. Поддерживает мультипровайдерную работу (`Codex`, `Claude Code`, `ACP`-провайдеры включая `acp-antigravity`), 9 настраиваемых ролей с лестницей фиксеров `L1 → L2`, цикл автоисправлений на `Verify`, структурированный `Review Gate` и типизированное восстановление на паузе.

---

## Как включить и запустить

1. В правой вкладке **Настройки → Режим работы** выберите **Handoff** (для проекта или конкретного раздела).
2. В новом или уже открытом чате убедитесь, что единая кнопка режима в поле ввода активна (фиолетовая иконка). При переключении режима в настройках на `Handoff` открытый тред взводится автоматически.
3. Отправьте формулировку задачи — или сошлитесь на готовый файл плана. В новом треде Handoff стартует через системные инструкции; в открытом треде к первому сообщению прикрепляется скрытое упоминание `@Handoff`.
4. Кнопка режима в поле ввода работает по циклу из 3 состояний: **Выкл → AI Factory → Handoff → Выкл** (`nextWorkflowModeCycle` в `aif-mode.ts`). Правый клик по кнопке не открывает нативное меню браузера. Выход из `Handoff` в `Выкл` при активном фоновом Run сохраняет диалог-подтверждение `Остановить активный Handoff?`.

> [!IMPORTANT]
> Для работы Handoff требуются установленный в проекте AI Factory (`.ai-factory.json`) и хотя бы один коммит Git (`HEAD`), если включена изоляция веток. Если чего-то не хватает, на экране нового чата появится карточка подготовки с кнопками **«Установить AI Factory»** или **«Подготовить Git-коммит»**.
>
> Защита от ложного автозапуска в новом треде: Handoff взводится автоматически, только когда выбран конкретный раздел/среда (есть `environmentId`, `folderId` или путь — не заглушка `«Проект или раздел»`) **и** подтверждена установка AI Factory (`configured === true`). На невыбранном экране `project-folders` или в папке без `.ai-factory.json` черновик не взводится, а ранее взведённый черновик автоматически снимается.

---

## Конвейер стадий цикла

```mermaid
flowchart LR
  G["grilling · Explore + Прожарка (опц.)"] --> B["backlog"]
  B -->|"start_ai"| P["planning · Lite / Full"]
  B -->|"accept_existing_plan"| PR["plan_ready · plan-checker"]
  P -->|"runPlanImprove"| I["improve (опц.)"] --> PR
  P -->|"без improve"| PR
  PR -->|"Авто / start_implementation"| IMP["implementing"]
  IMP -->|"runPostVerify"| V["verify · + цикл /aif-fix"]
  IMP -->|"без verify"| R["review · код + security + review-gate"]
  V -->|"PASS"| R
  V -->|"skipReview"| D["done"]
  R -->|"accepted"| D
  R -->|"rework_requested"| IMP
  D -->|"request_changes"| IMP
  D -->|"approve_done"| VER["verified"]
```

### Подробно о каждой стадии

| Статус / Стадия | Что происходит | Участие владельца |
| :--- | :--- | :--- |
| **`grilling`** *(опционально)* | Если включён `Explore`, исследователь изучает код. При включённой «Прожарке (Grilling)» задаёт уточняющие вопросы и собирает итоговый блок `handoff-brief`, после чего создаётся задача в `backlog`. | Ответы на вопросы исследования (либо кнопки быстрого продолжения/завершения интервью при обрыве). |
| **`backlog`** | Координатор создаёт задачу Run, проверяет/создаёт ветку задачи и запускает следующий этап. | Автоматически (если выбран готовый план — переход `accept_existing_plan`). |
| **`planning`** | Планировщик (`planner`) составляет план уровня `Lite` (`fast`) или `Full` (`full`) с учётом флагов `planTests` и `planDocs`. | Автоматически. |
| **`improve`** *(опционально)* | При включённом `runPlanImprove` (и `useSubagents = false`) агент `improver` ищет пробелы в плане и усиливает его до проверки готовности. | Автоматически. |
| **`plan_ready`** | Проверяющий `plan-checker` убеждается, что план имеет валидный чеклист (`- [ ]`). В режиме `Авто` сразу переходит в `implementing`. В режиме `По шагам` (`autoMode = false`) ждёт решения владельца. | В `По шагам`: **Начать реализацию** (`start_implementation`), **Исправить план (Fast Fix)** (`fast_fix` с комментарием) или **Вернуть на планирование** (`request_replanning` с комментарием). |
| **`implementing`** | Кодер (`coder`) выполняет задачи плана (`/aif-implement`) и синхронизирует чеклист плана; при доработке (`reworkRequested`) подключаются фиксеры L1/L2. После реализации, если включён `runPostVerify`, переходит в `verify`, иначе в `review` (или в `done`, если включён `skipReview`). | Наблюдение за фоновым тредом. |
| **`verify`** *(опционально)* | Верификатор (`verifier`) запускает `/aif-verify` и проверяет итоговый блок `aif-gate-result`. При блокирующем `FAIL` с `suggested_next.command = /aif-fix` запускается встроенный цикл ремедиации: `/aif-fix` (`verify-fix`, с эскалацией L1 → L2) → повторный `/aif-verify` PASS в пределах `verifyMaxFixAttempts`. Если лимит исчерпан или отчёт некорректен, цикл переходит в паузу `blocked_external`. | Автоматически (или решение на паузе при исчерпании попыток). |
| **`review`** *(опционально)* | Параллельная/последовательная связка: code review (`/aif-review`, роль `reviewer`), аудит безопасности (`/aif-security-checklist`, роль `securityModel`) и автоматический `review-gate` (`handleAutoReviewGate`). При замечаниях (`rework_requested`) задача возвращается в `implementing` (в пределах `maxReviewIterations`). При исчерпании итераций, появлении новых блокеров после доработки или неструктурированном отчёте включается ручной разбор (`manualReviewRequired`). | При ручном ревью: **Отправить на доработку** (`request_review_changes`) или **Принять без доработки** (`complete_review`). |
| **`done`** | Автоматический цикл завершён и ждёт финального приёма. | **Подтвердить результат** (`approve_done`, при желании с флагом «Создать коммит при подтверждении»), **Запросить изменения** (`request_changes` → возврат в `implementing`) или **Повторить цикл Handoff**. |
| **`verified` / `blocked_external` / `stopped`** | Конечные и приостановленные состояния Run: `verified` — результат подтверждён; `blocked_external` — пауза из-за ошибки провайдера, Git-дрейфа или блокирующего гейта (с кнопками Recovery); `stopped` — Run остановлен владельцем. | Для `blocked_external` — выбор действия восстановления или **Остановить Handoff**. |

### Принятие готового плана (`accept_existing_plan`)

Если на старте Handoff вы ссылаетесь на уже существующий и согласованный план в репозитории (маршрут `adopt`), оркестратор читает файл плана на хосте и выполняет переход `backlog → plan_ready` напрямую через событие `accept_existing_plan` — без повторного запуска планировщика (`planning`). На этапе `plan_ready` план проходит проверку структуры чеклиста (`plan-checker`), после чего сразу переходит в `implementing` (в `Авто`) или ждёт подтверждения (в `По шагам`).

### Автоочередь серии связанных планов (`Часть 1 → Часть 2 → Часть 3`)

Если выбранный план входит в связанную серию с общим префиксом (`*-part1-*.md` / `*-part2-*.md` / `*-phase-1*.md` / `*-часть-1*.md`, модуль `plan-series.ts`), кнопка запуска превращается в сплит-меню **«Запустить серию (N ч.) в Handoff ▾»** (с выбором очереди или только текущей части). Посторонние старые планы в `.ai-factory/plans/` в очередь не попадают. Пока серия активна (`aifh_plan_series_queue`), будущие части помечаются занятыми для других чатов, в шапке карточки отображается бейдж **`Часть X/Y`**, а после завершения и автокоммита текущей части Handoff автоматически переходит к следующей части в том же треде. В настройках Git проекта (`Настройки → Настройки AI Factory → Git проекта`) отправка коммитов управляется прямым переключателем **«Отправлять коммиты в GitHub (git push)»** (`!git.skip_push_after_commit`).

За один запуск в очередь попадает до 30 частей. Если доступно больше, кнопка показывает размер очереди и общее число доступных частей. В меню указан номер первой отложенной части. После завершения очереди выберите её и запустите оставшиеся части отдельно.

---

## Карточка цикла над полем ввода

Во время работы над полем ввода закрепляется карточка **Handoff** с:

- **компактной шапкой** — бейджем режима (`Full · Авто` / `Lite · По шагам`) или раунда ревью (`Раунд X/Y`), пилюлей состояния (`Запуск…`, `Работает в фоне`, `В фоне: N`, `Ждёт ответа`, `План готов · ждёт решения`, `Ждёт решения`, `Пауза · нужно решение`, `Исправляет в фоне`, `Готово`, `Подтверждено`, `Остановлен`, `Останавливается…`) и компактной кнопкой `□ Стоп` в шапке во время фоновой работы;
- **полосой этапов с прогрессом** (`✓ Исследование › ✓ План › ● Код · 14/16 › Проверка › Ревью › Готово`, необязательные шаги скрываются) и тонким прогресс-баром;
- **чистыми строками активных воркеров** с нативными иконками провайдеров BB и понятным названием модели (без уровня рассуждений и таймеров по шагам) — клик открывает фоновый тред в разделённом экране BB;
- **сфокусированным режимом внимания на этапе Ревью** — янтарная рамка, кликабельная полоса отчётов (`Верификация`, `Ревью кода`, `Безопасность`), единый список замечаний с бейджами ID и чипами файлов, таймер автодоработки с кнопкой `Отменить` и однострочный маячок в исходном чате (`Перейти к решению ↗`);
- **кнопкой «Слить в `<baseBranch>`» в одно нажатие** на этапах `Готово` и `Подтверждено` (если задача шла в отдельной ветке и подтверждено наличие коммитов поверх базовой) — безопасно выполняет локальный merge без `--force` и сразу отправляет базовую ветку на `origin`; в обычном чекауте рабочая копия после слияния остаётся на `<baseBranch>`, а в linked worktree слияние идёт прямо в рабочую копию `<baseBranch>`;
- **сворачиваемой хронологией «Пройденные шаги» / «Все шаги»** (`Хронология шагов Handoff` с общим временем в заголовке и сворачиваемыми ветками кодеров `N веток >`) и секцией **«Данные запуска»** (`runId`, путь плана, ветка, переход в исходный чат).

---

## Трёхслойные настройки и права редактирования

Во вкладке **Настройки → Цикл Handoff** (в ручном режиме свёрнута в строку **«Параметры цикла»**) настройки разрешаются из **трёх слоёв**:

1. **`global` («Общие»)** — общие значения по умолчанию для всех проектов.
2. **`project` («Проект» + блок «Исполнители»)** — объединяет настройки проекта (`.ai-factory/config.yaml`, включая `git:` и `task_defaults`), модели ролей из блока «Исполнители» (`delegationToHandoffLayer`) и сохранённый проектный профиль Handoff. Параметр `workflow.plan_id_format: sequential` применяется только для ручного `/aif-plan`; в автоматическом цикле Handoff пути полных планов всегда формируются в формате `slug` (в соответствии с правилом AI Factory для `HANDOFF_BRANCH_PREPARED=1`).
3. **`task` («Текущий Run» / `task.roleOverrides`)** — точечные переопределения для конкретного запуска в текущем треде.

Явный выбор «По умолчанию» / `null` на более высоком слое перекрывает модель нижнего слоя, а отсутствие ключа (`undefined`) наследует значение.

### Роли исполнителей и лестница фиксеров (`L1 → L2`)

| Ключ роли | Название в UI | Где используется |
| :--- | :--- | :--- |
| `exploreModel` | Исследователь (Explore) | Этап `grilling` / исследование перед планом |
| `planner` | Планировщик | `planner`, `plan-checker`, `fast-fix` |
| `improveModel` | Улучшение плана | `improver` (`/aif-improve`) |
| `coder` | Кодер | Основная реализация `/aif-implement` и синхронизация чеклиста |
| `fixerModel` | Фиксер 1-го уровня (L1) | Первые `fixEscalateAfter` попыток автоисправления на `Verify` и первые раунды доработки после `Review` |
| `fixerStrongModel` | Фиксер 2-го уровня (L2) | Эскалация после превышения порога `fixEscalateAfter` (если не задана — используется L1 / Кодер) |
| `verifier` | Верификатор (Verify) | Пост-верификация `/aif-verify` |
| `reviewer` | Проверяющий (Review) | Независимое ревью кода `/aif-review` и `review-gate` |
| `securityModel` | Аудитор безопасности | Аудит `/aif-security-checklist` (при `null` наследует модель `reviewer` → `coder`) |

### Серверные права (`permissions`) и смена модели на паузе

Доступность редактирования вычисляется на сервере (`computeSettingsPermissions`) и возвращается в `permissions`:

- **`permissions.canEditRoles`** — `true` на любом этапе (кроме состояния `stopping`), в том числе **на паузе** (`blocked_external`, `plan_ready`, ручном `review`). При смене модели роли из блока **«Исполнители»** или **«Текущий Run»** сервер очищает закэшированные переопределения паузы у приостановленных задач проекта (`clearPausedTaskRoleOverridesForProject`), чтобы новая модель сразу применилась при продолжении.
- **`permissions.canEditPlanMode`** — редактирование уровня плана (`Lite` = `fast` / `Full` = `full`) разрешено до запуска (`grilling`, `backlog`) и после завершения (`done`, `verified`, `stopped`).
- **`permissions.canEditCycle`** — структура цикла (`Explore`, `Improve`, лимиты `Verify`/`Review`, `Git`) блокируется после старта Run и разблокируется только до запуска или после завершения/остановки; причина блокировки отображается в `permissions.lockReason`.

### Отложенная запись `.ai-factory.json` (`pending_delegation_sync`)

Если во время активного Run на этом чекауте вы меняете модели ролей в блоке **«Исполнители»**, плагин **не перезаписывает** `.ai-factory.json` и файлы `.ai-factory/skill-context/` прямо посреди работы воркеров, чтобы не создавать лишних грязных правок в Git. Изменения сразу сохраняются в серверном профиле проекта и таблице `aifh_pending_delegation_sync`, подмешиваются поверх чтения делегирования в UI и Handoff-оркестраторе, а на диск сбрасываются автоматически после перехода Run в `verified` или `stopped`.

### Activity-Based Inactivity Timeout & Silent-Command Protection

- **Event-driven silence timer instead of a 60-minute wall-clock cap (BB runtime adapter):** For BB child-thread stages (the runtime adapter used by this plugin), Handoff no longer aborts an actively working model after 60 minutes of wall-clock time. A stage can run past one hour as long as owned BB child-thread events keep arriving, and the task lock (`lockedUntil` / `lastHeartbeatAt`) is continuously renewed for the full stage duration. (Legacy non-BB CLI/stream adapters vendored in `lib/handoff-core/runtime/timeouts.ts` intentionally keep `AGENT_STAGE_RUN_TIMEOUT_MS` as a 60-minute safety wall-clock fuse.) Configure the silence threshold in the 3-layer cycle settings (`Global` -> `Project` -> `Current Run`) via **`inactivityTimeoutMinutes`** (`5–120` min, default `20` min). Programmatic/test defaults (`AGENT_INACTIVITY_TIMEOUT_MS` = `20` min, `AGENT_COMMAND_SILENCE_TIMEOUT_MS` = `60` min) are configured through `configureHandoffEnv(...)` in `lib/handoff-core/seam/env-source.ts`; `handoffEnvSource()` is intentionally isolated from host `process.env`.
- **Per-attempt reset:** Any new owned BB thread event resets the silence clock. Each sub-attempt inside `Verify -> /aif-fix -> Verify` starts with a fresh inactivity budget, while `verifyMaxFixAttempts` and `maxReviewIterations` continue to bound total rounds.
- **Silent long-command protection:** While an owned executable item is in flight (`item/started` for `commandExecution`, `toolCall`, `mcpToolCall`, `backgroundTask`, or `delegation`, or BB background command/agent activity `activeBackgroundCommandCount` / `activeBackgroundAgentCount` — e.g., `npm test` or a quiet build), Handoff defers stopping up to the command silence ceiling (`AGENT_COMMAND_SILENCE_TIMEOUT_MS`, default `60` min, always `>= inactivityTimeoutMinutes`). If a silent command exceeds that ceiling, the child thread is stopped and its redacted command label is persisted in `hungCommand`.
- **Post-restart reconciliation:** The `aifh_runtime_calls` journal persists `last_activity_at` and `active_items_json`. After a server restart, `engine.ts` measures orphan silence from the last owned event (with `seq 0` replay fallback for pre-upgrade rows), keeps holding the barrier whenever `events.list` transiently fails or hits the per-pass page limit (never stopping on stale or truncated history), extends barrier locks for active threads and in-flight commands, and settles genuinely silent orphans with `providerCode: "inactivity_timeout"` (`adapterCode: "bb_inactivity_timeout"`) without misclassifying them as owner pauses (`bb_stopped`).
- **Manual stop & partial-remediation guard:** Manual `owner_stop` (`bb_stopped`) works at any time — including during a silent command — and is never misclassified as an inactivity timeout. If `inactivity_timeout` interrupts `/aif-fix` or post-remediation `/aif-verify` (`fixAttempts > 0`), `StageManualBlockError` (`verify_remediation_failed`, `retryAfter: null`) blocks the task with a working-tree inspection warning; on the initial read-only `/aif-verify`, the typed timeout propagates normally.
- **Diagnostic logs:** Lifecycle traces are emitted under `[handoff:settings]` (`debug`: resolved per-task timeout), `[handoff:runtime]` (`debug`: silent-command deferral heartbeat; `warn`: `inactivity_timeout` trigger with `silentMs`, `thresholdMs`, and `hungCommand`; `info`: stop confirmation), `[handoff:engine]` (`debug`: orphan barrier renewal, deferral, or incomplete-history guard; `warn`: silent orphan stop), and `[handoff:journal]` (`debug`: safe fallback on corrupt `active_items_json`), alongside `coordinator`, `subagent-query`, and `verifier` logs.

---

## Типизированный Recovery и безопасный `handoffRecoveryFix`

При переходе в `blocked_external` сервер формирует структурированный объект `HandoffBlockInfo` (`buildHandoffBlockInfo`), а чистое представление `handoff-recovery-view.ts` преобразует его в понятную карточку восстановления **без единого регулярного выражения** (по типизированному `errorCategory`):

- **Сбои провайдера, модели и среды:** `rate_limit` (с таймером обратного отсчёта до автоповтора), `timeout` (including inactivity timeout `bb_inactivity_timeout`: displays the silence reason, surfaces redacted `hungCommand` when a silent command exceeded the ceiling, and offers retry, switch-role-model, and stop actions), `stream`, `transport` (включая `bb_environment_provisioning_failed` при `thread.runtime.failure === 'provisioning'` — выделяется отдельно от сбоев модели и не уходит в `provider-retry`), `auth`, `model_not_found`, `spawn_rejected`, `context_length`, `content_filter` — предлагают повтор шага (`retry_from_blocked`) или встроенный пикер смены модели именно для `failedRole`.
- **Воркер и интервью:** `worker_stalled` (с показом зависшей команды `hungCommand`), `worker_deleted`, `grilling_interrupted`, `plan_missing_or_invalid`.
- **Проверки Verify:** `verify_blocking_gate` (показывает список `gateBlockers` с файлами и кнопкой отправки в доработку кодеру), `verify_invalid_gate`, `verify_remediation_failed`.
- **Состояние Git и веток:** `dirty_worktree` (список изменённых файлов с пометками `staged`/`modified`/`untracked`), `branch_drift`, `branch_missing`, `base_branch_unavailable`, `base_update_failed`, `git_checkout_or_create_failed`, `git_repo_invalid`.

Для Git-блокировок кнопка восстановления вызывает RPC **`handoffRecoveryFix`**:

1. Сервер **сам** строит безопасный промпт по `fixKind` (`commit_dirty`, `stash_dirty`, `discard_dirty`, `restore_branch`, `repair_git_head`) и **проверяет относительные пути** против серверного списка `block.dirtyFiles` (клиентский текст не подставляется в команду).
2. Разрушительные варианты (`stash_dirty`, `discard_dirty`) требуют двухшагового подтверждения (`Подтвердить: …` / `Отмена`).
3. Ремонтный дочерний тред (`Handoff Fix · <fixKind>`) можно открыть в сплите или отменить кнопкой **«Отменить»** (`cancelHandoffRecoveryFix`); после успешного завершения ремонтного агента цикл автоматически продолжает работу с этапа, на котором встал на паузу.

---

## Блокировки рабочей папки, диагностика и освобождение

На одной рабочей папке одновременно может работать только один цикл Handoff, чтобы два запуска не конфликтовали за ветки, файлы и `.ai-factory/`. Замок учитывает незавершённые задачи (включая неподтверждённый `done`, чтобы не потерять незакоммиченные правки), активные коммиты и живые вызовы воркеров/ремонта.

- **Защита от зависших флагов коммита:** при остановке (`finalizeStopForThread`) и при запуске сервера (`engine.ts`, для всех статусов, а не только `done`) осиротевший `auto_queue_commit_status = 'pending'` без живого процесса коммита сбрасывается автоматически, а уже остановленная задача со старым флагом `pending` больше не запирает папку. При этом живой коммит на `verified` или активный `commit`-вызов продолжают удерживать замок до завершения.
- **Авто-остановка при архиве и удалении чата:** при событиях `thread.archived` и `thread.deleted` родительского чата Handoff плагин запускает мягкую остановку именно этой задачи (без автозапуска при возврате из архива `thread.unarchived`). При запуске/возобновлении Handoff также проверяет владельцев блокировок через `threads.get`: подтверждённые архивные/удалённые призраки (`404`/`deletedAt`/`archivedAt`) автоматически останавливаются, а транзиентные ошибки (`403`/`5xx`/сеть) сохраняют замок с пометкой `parentState: 'unknown'`.
- **Баннер спасения и понятные ошибки:** вместо общей строки «папка занята» ошибки и баннер `HandoffCheckoutBlockerBanner` (в карточке Handoff, в панели AI Factory и в секции настроек проекта) показывают название блокирующей задачи, статус/причину («Ждёт подтверждения (done)», «На паузе», «Чат в архиве», «Чат удалён», «Зависший флаг коммита»), кнопку **«Открыть чат»** (в сплите, скрывается для удалённого чата) и двухшаговую кнопку **«Остановить и освободить»** (`handoffReleaseCheckoutLock` RPC с проверкой владельца и ревизии).
- **Диагностика из CLI:** команда `bb plugin run aif-chat handoff-locks [--all] [--release <taskId> [--expect-parent <threadId>] [--expect-revision <rev>]] [--json]` показывает блокировки текущей папки или всех папок (`--all`, строго read-only) и позволяет точечно освободить выбранную задачу через ту же безопасную серверную проверку.

---

## Языковая политика (`languagePolicy`) и ограничения v1

- **Язык артефактов 1:1 (`languagePolicy`):** `lib/handoff-core/runtime/languagePolicy.ts` читает из `.ai-factory/config.yaml` проекта секцию `language:` (`language.artifacts` и `language.technical_terms`: `keep` или `translate`) и автоматически добавляет языковую директиву в системный промпт при запуске каждой стадии Handoff через wrapper `RuntimeRegistry`. Если `language.artifacts` не задан или равен `en` (включая региональные теги `en-*`), директива не добавляется.
- **Один путь — один хост (v1):** таблица привязок `aifh_project_bindings` (`lib/handoff-core/seam/bindings.ts`) держит `UNIQUE`-индекс по нормализованному пути `root_key` (учитывает `/private/var`, `/private/tmp` и регистр macOS/Windows). Один каталог на одном пути нельзя одновременно привязать к двум разным хостам BB или двум разным проектам.
- **`useSubagents = false`:** в адаптере BB флаг `useSubagents` по умолчанию выключен (`false`), чтобы координация всех фоновых шагов шла исключительно через нативные BB-треды и установленные навыки `/aif-*` (что также включает полную поддержку этапов `improve`, `verify` и цикла ремедиации `/aif-fix`).
- **Интеграция с рантаймом BB `0.51+` / `0.52` (SDK `0.6.255`):**
  - `confirmStopProtocol` (`lib/handoff-core/seam/bb-runtime-adapter.ts`) и `lib/handoff-core/seam/thread-bridge.ts` учитывают `threads.stop().progress === 'complete'` + `status` как быстрое подтверждение остановки и сохраняют polling `threads.get` + `queuedMessages.list` при `progress === 'in-progress'`.
  - Переключение рабочей директории через `update_environment_directory` в дочернем треде воркера: `lib/handoff-core/seam/call-journal.ts` (`isSuccessfulEnvDirectoryUpdateToolCall`, `reduceCallEvents`), `lib/handoff-core/seam/bb-runtime-adapter.ts` и `lib/handoff-core/seam/engine.ts` (`reconcileInFlightCalls`) распознают переключение каталога (прямые вызовы MCP/BB-bridge и Pi `codemode`, плюс fallback по изменению `environmentId`), сохраняют `pending_env_switch_turn_id` и `switched_environment_id` в таблице `aifh_runtime_calls` (оставляя `environment_id` неизменным) и ожидают автоматическое продолжение BB `client/turn/requested` (`initiator: 'system'`, `systemMessageKind: 'environment-directory-updated'`) в пределах ограниченного окна `envSwitchContinuationWaitMs` (по умолчанию 15 с) — в том числе после перезапуска сервера — вместо преждевременного закрытия стадии на первом ходе. `lib/handoff-core/seam/child-archiver.ts` безопасно архивирует завершённые дочерние треды с подтверждённым `switched_environment_id` в неуправляемой среде (`isManagedWorktreeEnvironment === false`: `managed === false` и не worktree-провайдер), но по-прежнему fail-closed пропускает архивацию для worktree BB (`managed !== false`, `git-worktree`, `aif-chat-worktree` или при недоступном `environments.get`). Диагностические события пишутся под префиксами `[handoff:runtime]`, `[handoff:engine]` и `[handoff:archiver]` (`debug` — взведение ожидания, связывание продолжения и принятие неуправляемой среды, `info` — фиксация `switched_environment_id`, `warn` — истечение окна ожидания или пропуск управляемой worktree-среды).
  - Событие `experimental_thread.settled` (`server.ts` → `handoffCore.notifyThreadSettled`) используется как мгновенный ускоритель пробуждения наблюдателя поверх журнала событий (без отказа от crash-recovery).
  - HTTP-ошибки SDK (`404`/`409`/`429`) разбираются через `experimental_BbHttpError` (с fallback для обычных ошибок) в `lib/handoff-core/seam/child-archiver.ts` и `lib/handoff-core/seam/bb-runtime-adapter.ts`.
  - **Бейджи Handoff в боковой панели (BB `0.52`, opt-in):** на хостах с `experimental_threadRowMetadata` (`canRegisterThreadRowMetadata` в `lib/bb-sdk-compat.ts`) список тредов запрашивает пакетный RPC `sidebarThreadStatuses` (с нулём обращений к хосту и SDK) и показывает компактный статус цикла Handoff или связанного запуска рядом с тредом; на BB `0.51` слот безопасно пропускается.
  - **Прямой доступ инструментов в Antigravity и hostless / `bb harness` треды:** инструмент `handoff_start` (наряду с `aif_chat_status`) помечен `experimental_alwaysListed: true`, чтобы провайдеры вроде Antigravity получали его без дополнительного поиска, а `server.ts` допускает nullable `ctx.environment` / `ctx.host` с fallback через `resolveThreadEnvironmentId` на `workEnvironmentIds[0]`.

---

## См. также

- [Workflow и проверки](workflow.md) — ручной режим AI Factory, параллельные Git worktree, `/aif-scout`, gates и кэширование
- [Настройки, CLI и проблемы](reference.md) — параметры плагина, чипы команд, консольные команды и устранение неполадок
- [Галерея скриншотов](screenshots/README.md) — экраны интерфейса в светлой теме
