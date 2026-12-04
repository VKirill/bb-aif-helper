# BB AIF Orchestrator

Форк [BB AIF Helper](https://github.com/ichinya/bb-aif-helper) для BB. Добавляет **Handoff** для запуска задач в Codex и сохраняет панель AI Factory/AIFHub с планами, статусом и командами.

## Handoff

Нажмите **🙌 Handoff** рядом с полем ввода, опишите задачу и нажмите **Enter**. Это работает в новом и в открытом треде Codex.

**Исследование → План → Реализация → Verify → Review**

- **Explore** уточняет задачу перед планированием. Встроенный **Grilling** проводит подробное интервью и передаёт решения планировщику. Без Explore Handoff начинает с плана.
- **Автоматический режим** запускает реализацию и проверки по плану. **Ручной режим** ждёт вашего решения о начале реализации.
- Если Review требует исправлений, Handoff возвращает задачу кодеру и повторяет Verify и Review. Текущий этап виден в плашке треда.

Модели, тип плана и лимиты кругов можно задать в **AI Factory → Настройки → Handoff**. Обычный режим AI Factory открывается кнопкой **🏭** рядом с полем ввода.

## Быстрый старт

Требуются [BB](https://getbb.app/) **0.49+**, SDK плагинов **0.6.132+** и Git на хосте установки. Для полного цикла Handoff настройте Codex в BB и установите [AI Factory](https://github.com/lee-to/ai-factory) в проекте. Для Explore нужен навык `aif-explore`.

### Если BB AIF Helper уже установлен

Helper и Orchestrator используют один ID плагина — `aif-chat`. При удалении BB стирает настройки, секреты, сохранённые файлы и расписания плагина.

**Перед удалением** сохраните обычные настройки Helper:

```sh
bb plugin config aif-chat --json > aif-helper-settings.json
```

Этот файл поможет вручную восстановить нужные значения в **Settings → Installed plugins → AI Factory** после установки форка. Ключи Gemini и System One нужно ввести заново. Если заданы **«Модели по умолчанию для новых проектов»**, запишите их отдельно. После установки можно снова выбрать **«Взять из этого проекта»**.

Модели кода и разведчиков, заданные в конкретном проекте, хранятся в `.ai-factory.json` и `.ai-factory/skill-context/`. Для Handoff модели выбираются отдельно в его настройках.

После сохранения данных удалите Helper:

```sh
bb plugin remove aif-chat
```

### Установка форка

```sh
bb plugin install https://github.com/metallalhemist/bb-aif-helper
bb plugin source aif-chat
```

В источнике плагина должен быть указан `metallalhemist/bb-aif-helper`. После установки откройте тред Codex в своём проекте. Чтобы обновить плагин из форка, выполните `bb plugin update aif-chat`.

## Документация

- [Настройки и команды](docs/reference.md)
- [Рабочий процесс AI Factory](docs/workflow.md)
- [Спецификация Handoff](docs/orchestration/bb-aif-orchestration-design.md)
- [Скриншоты](docs/screenshots/README.md)
- [Разработка](CONTRIBUTING.md)
