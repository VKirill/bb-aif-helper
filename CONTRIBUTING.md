# Разработка

[README](README.md) · [Проверенные результаты](docs/VERIFICATION.md)

## Локальная сборка

Нужны Git, Node.js/npm и BB. Проверенная среда: Linux, macOS и Windows, Node.js 24.15.0, BB 0.52.0 (с сохранением совместимости BB 0.51+), `@get-bb/plugin-sdk 0.6.255`. Для тестов нужен `node:module.registerHooks`; используйте Node 24. `better-sqlite3` может потребовать подходящий prebuilt binary или инструменты нативной сборки.

```text
git clone https://github.com/ichinya/bb-aif-helper.git
cd bb-aif-helper
npm ci --include=dev
npm run typecheck
npm test
bb plugin build .
bb plugin install .
```

Установку из папки выполняйте один раз. После правок уже установленного плагина:

```text
bb plugin build .
bb plugin reload aif-chat
```

React и frontend SDK предоставляет BB. Не коммитьте `node_modules`, кэши, `dist` и `.tgz`; Git-установка собирается средствами BB.

## CI и автоматические теги

`.github/workflows/ci.yml` запускает typecheck, проверку пина SDK (`bb plugin types --check .`), тесты и сборку на Linux, macOS и Windows для pull request и push в `main`. Используются Node 24 и зафиксированный CLI `bb-app@0.52.0` (например, `npm exec --yes --package=bb-app@0.52.0 -- bb plugin types --check .` и `bb plugin build .`), а также контрольная build-only проверка совместимости на `bb-app@0.51.0` (`npm exec --yes --package=bb-app@0.51.0 -- bb plugin build .`); сборка не требует работающего BB-сервера.

`.github/workflows/own-runners.yml` работает только в форке `VKirill/bb-aif-helper`: при push в `main` и `dev` и при ручном запуске он прогоняет typecheck и тесты на своих машинах сопровождающего (`linux-ci`, `macos-ci`, `windows-ci`). Триггера `pull_request` нет, поэтому код из форков на эти машины не попадает. Ресурсы ограничены в службах раннеров: Linux — `CPUQuota=400%`, `MemoryMax=6G`, `Nice=10`; macOS — `Nice=15`, `LowPriorityIO`, `ProcessType=Background`; Windows — VM на 4 vCPU и 12 ГБ.

После успешных проверок push в `main` в `ichinya/bb-aif-helper` получает аннотированный тег `v<version>` из `package.json`, например `v0.8.5`. Версии manifest и lockfile должны совпадать; автоматически выпускаются только стабильные `X.Y.Z`. При уже существующем теге он пропускается без изменения. Для следующего выпуска поднимите версии в обоих файлах и обновите CHANGELOG. Устаревший запуск, когда `main` уже ушёл вперёд, тоже пропускается.

Права `contents: write` есть только у задачи тега, после всех проверок. Она не устанавливает зависимости и использует штатный `GITHUB_TOKEN`; отдельный PAT не нужен. PR, fork и другие ветки теги не создают. GitHub Release и npm-публикация не выполняются. Тег от `GITHUB_TOKEN` не запускает отдельные tag-push workflows, поэтому проверки находятся в этом же workflow.

Marketplace отслеживает `^0.8.0`: новый тег `v0.8.x` не требует нового marketplace PR. Для `0.9.0` нужно отдельно изменить диапазон каталога. Workflow начнёт работать после публикации этих файлов в GitHub.

Логику тега можно проверить отдельно: `node --test tests/auto-tag.test.mjs`. Интеграционные тесты создают только временные локальные Git-репозитории и локальный bare remote, без отправки в GitHub.

## Исходники

- `src/app.tsx`, `src/ui/aif-chat.css` — карточка, кнопка заголовка, правая панель и контекстная секция.
- `src/server.ts` — RPC, agent tool, CLI, настройки, selection и защита доставки.
- `src/host.ts` — host entry на хосте рабочей среды чата.
- `src/project/reader.ts` — read-only чтение версий, metadata, skills, задач и отчётов.
- `src/workflow/workflow.ts` — маршруты и запросы владельцам skills.
- `src/chat/suggestions.ts` — ограниченный разбор имён `$aif…` в последнем ответе агента; server RPC отвечает за проверку и доставку, composer banner — за показ и крестики.
- `src/checks/gate.ts` — разбор завершающего `aif-gate-result`, проверка семантики и допустимых рекомендаций; данные JSON не становятся произвольными командами.
- `src/checks/check-history.ts` — привязка завершённых gates из истории к явному canonical plan path и отдельное отображение результатов чата без подмены файлового evidence.
- `src/checks/check-actions.ts` — соответствие строк действиям и единая блокировка повторных gates при неизменном отпечатке входов; сервер и UI сохраняют причину отключения отдельно от отсутствующего skill.
- `src/project/snapshot-cache.ts` — общий stale-while-revalidate кэш с объединением запросов, поколениями invalidation, задержкой после ошибок и сохранением через SQLite в `src/server.ts`. Снимок файлов не включает состояние чата и историю gates: они добавляются для каждого ответа отдельно.
- `src/project/versions.ts` — суточный срок хранения версий и правила размещения updater-кнопок. `src/server.ts` хранит CLI/Git-снимки в отдельной таблице, резервирует внешние попытки в сохранённом upstream-кэше и сбрасывает локальную версию при maintenance.
- `src/model.ts`, `src/contract.ts` — schemas и RPC-контракты.
- `skills/aif-chat/SKILL.md` — инструкции агенту, CLI и просмотр CI.
- `tests/` — fixtures, parser/routing tests, официальный SDK harness и проверка публичных импортов.

## Проверки

Перед отправкой изменений запустите typecheck, tests и build. UI-правки дополнительно проверьте в реальном BB: harness не доказывает размещение, CSS и поведение хоста.

Тесты используют временные fixtures и заглушки SDK. Они не запускают модель, платный inference, пользовательские навыки или CI приложения. URL с `user:secret@example.org` в fixture намеренно синтетический: проверяет удаление credentials и query из отображаемого источника расширения.

При live-проверке нажатие workflow-кнопки отправляет команду агенту. Открытие панели можно проверять без запуска workflow.

## Сохраняемые контракты

- Только публичный `@get-bb/plugin-sdk`, без private `@bb/*`.
- Read-only status не импортирует extension JS и не запускает workflow.
- Старый отчёт не превращается в подтверждённый актуальный PASS.
- Owner handoff, gate blocks и upstream/AIFHub/legacy ultra остаются разделены.
- Перед отправкой проверяются цель, fingerprint, skill, занятость, очередь и вопросы.
- Неопределённая доставка не повторяется автоматически; полномочия BB не обходятся.
- При добавлении поверхности обновляются README, `PLUGIN_OVERVIEW.md` и агентский skill.

## Сообщения об ошибках

В [issue](https://github.com/ichinya/bb-aif-helper/issues) укажите версии BB/плагина, ОС, профиль workflow, ожидаемое и фактическое поведение. Для воспроизведения предпочтителен синтетический минимальный проект.

Перед отправкой логов/status JSON/скриншотов удалите токены, имена закрытых репозиториев, абсолютные локальные пути и частные планы. Не публикуйте реальные секреты для демонстрации ошибки.
