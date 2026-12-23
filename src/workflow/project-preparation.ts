import type { Snapshot } from '../model.ts';

export const preparationCommands: Record<string, { skill: string; args?: string; icon: string }> = {
  architecture: { skill: 'aif-architecture', icon: 'Layers' },
  roadmap: { skill: 'aif-roadmap', icon: 'ListEnd' },
  quality: { skill: 'aif-quality-setup', args: ' setup', icon: 'ListTodo' },
  ci: { skill: 'aif-ci', icon: 'Workflow' },
  rules: { skill: 'aif-rules', icon: 'FileText' },
  docs: { skill: 'aif-docs', icon: 'News01' },
  build: { skill: 'aif-build-automation', icon: 'Terminal' },
  docker: { skill: 'aif-dockerize', icon: 'PackageReceive' },
};

export const preparationHelp: Readonly<Record<string, string>> = {
  install: 'Устанавливает AI Factory и добавляет навыки в текущий проект.',
  update: 'Обновляет существующий CLI, навыки проекта и зарегистрированные расширения.',
  describe: 'Фиксирует назначение проекта, его стек и контекст для следующих задач.',
  architecture: 'Описывает устройство проекта, границы модулей и расположение кода.',
  roadmap: 'Фиксирует цели проекта и порядок работ.',
  quality: 'Настраивает подходящие проекту проверки кода и локальные Git-хуки.',
  ci: 'Настраивает автоматические проверки в CI проекта.',
  rules: 'Фиксирует правила и соглашения, которыми пользуются агенты в этом проекте.',
  docs: 'Готовит README и документацию проекта.',
  build: 'Собирает команды сборки и разработки в одном месте.',
  docker: 'Готовит конфигурацию для запуска проекта в контейнерах.',
};

/** Returns true when required preparation steps exist and every required step is found. */
export function requiredPreparationComplete(steps: Snapshot['preparation']): boolean {
  const required = steps?.filter(step => !step.optional) ?? [];
  return required.length > 0 && required.every(step => step.state === 'found');
}
