## Режимы в треде BB

В обычном режиме AI Factory владелец выбирает следующее действие на панели. В Handoff кнопка 🙌 включает координатор для открытого треда Codex. При занятом треде карточка показывает ожидание. Обычный Enter передаёт задачу планировщику. При включённом Explore сначала проходит исследование с выбранной моделью. Grilling включается отдельной галочкой. Переключение обратно через 🏭 во время Run требует подтверждения остановки.

Метка Handoff в поле ввода передаёт инструкции интервью вместе с сообщением и после перезапуска BB. Если Codex закончил ответ сводкой без обязательного блока и без вопроса, карточка объяснит остановку. Отправьте «Продолжи интервью» в том же треде.

Координатор закрепляет редакцию плана, выдаёт задачи, сверяет файлы и результаты локальных команд. При конфликте переноса или изменении кандидата причина появляется в карточке. Независимые Verify и Review относятся к конкретному снимку. По достижении лимита блокер остаётся на ручном разборе. Кнопка возобновления передаёт комментарий кодеру. По отчётам исполнителей можно открыть их треды.

Принятый Review завершает Run в `done`. Обычный Enter даёт `not_required` для локального коммита. Сохранённое разрешение задачи допускает локальный коммит принадлежащих ей изменений. Отправка в удалённый репозиторий требует отдельного действия владельца.

## What you get

- Open the persistent AI Factory panel from the thread header to choose a plan, see completed tasks and launch the next step.
- Follow AI Factory or AIFHub classic, OpenSpec and legacy ultra workflows with separate task progress and check results.
- Without a project installation, use the bundled research → native BB Plan → implementation → verification → commit flow. Install AI Factory through a separate button when you want its full workflow.
- Run rules, security, review, QA, quality and CI actions beside their check rows. Optional navigation preserves project-required gates.
- Launch commands suggested in the last agent reply. Both `$aif…` and `/aif…` are recognized, the fixed `aif-mode sync` subcommand is retained, and each suggestion can be dismissed independently.
- Inspect CLI, project, Git and extension versions. Matching versions move update buttons into the version details; version probes use a daily cache.
- Run evidence-based internet research with `/aif-scout` as parallel web scouts on your configured research models, saving their findings and report under `.ai-factory/scout/<slug>-<timestamp>/`.

## How it works

Opening a panel reads status. Each action sends one scoped request to the agent in the same thread, using its ordinary permissions and provider quota or billing. Busy threads and pending questions prevent another launch. Draft text is preserved.

Gate results show PASS, WARN or FAIL, blockers and the suggested next action. Historical results and report files remain distinct from current verification. The helper does not manufacture evidence, mark tasks complete or run the next stage automatically.

Without AI Factory, planning uses native BB Plan mode. Completed plans render as styled Markdown documents and are saved under `.bb/aif-helper/plans/`; the saved document links to the file. Workflow controls appear in the thread context card, or beneath the saved document in panes without that card. Interrupted drafts do not save, and retries preserve task edits. Legacy `.bb-aif-helper/plans/` remains readable. Installation reuses an existing CLI where available and preserves these files; it does not automatically migrate plans or add extensions.

## Requirements

Requires BB 0.48+ and a compatible Plugin SDK runtime, 0.6.104+. The interface is currently in Russian. Verified on Windows; other operating systems have not been separately qualified.

The bundled workflow needs no AI Factory installation. Full AI Factory/AIFHub actions require their separately installed project skills. Actions use your configured BB agent; its provider may require an account or payment. Git-backed commit actions require Git.

[Documentation and source](https://github.com/ichinya/bb-aif-helper)
