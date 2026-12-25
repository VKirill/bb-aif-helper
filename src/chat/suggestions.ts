// These are literal agent messages, never shell commands. Markdown delimiters
// and subsequent commands/shell statements do not belong to the invocation.
import { blockedByGate, parseReplyGate } from '../checks/gate.ts';
import { SESSION_BRIEF_COMMAND, briefCommands } from '../plans/session-brief.ts';
import { GATE_EVIDENCE_COMMAND, gateEvidenceCommands } from '../checks/gate-evidence-command.ts';
import { confirmationProse } from './confirmation.ts';
import { PLUGIN_SKILLS, type Action, type Snapshot, type Suggestions } from '../model.ts';
import { isAifModePillId } from '../workflow/aif-starter.ts';

function argumentsAfter(tail: string, code: boolean): string | null {
  const tokens: string[] = [];
  let offset = 0;
  while (/^[ \t]/.test(tail.slice(offset, offset + 1))) {
    while (/[ \t]/.test(tail[offset] ?? '') && offset < tail.length) offset++;
    const start = offset;
    if (!tail[offset] || (code ? /[\r\n`;|&<>\x00-\x1f]/ : /[\r\n`;,|&<>\x00-\x1f]/).test(tail[offset]) || /^[/$]aif\b/.test(tail.slice(offset))) break;
    let quote = '';
    while (offset < tail.length) {
      const char = tail[offset];
      if (/[\r\n]/.test(char)) { if (quote) return null; break; }
      if (/[\x00-\x08\x0b-\x1f]/.test(char) || offset > 4000) return null;
      if (quote) {
        if (char === '\\' && tail[offset + 1] === quote) { offset += 2; continue; }
        if (char === quote) quote = '';
      } else {
        if (char === '"' || char === "'") quote = char;
        else if ((code ? /[ \t`;|&<>]/ : /[ \t`;,|&<>]/).test(char) || (char === '$' && tail[offset + 1] === '(')) break;
      }
      offset++;
    }
    if (quote) return null; // Never silently drop an incomplete scoped argument.
    const raw = tail.slice(start, offset);
    const token = code ? raw : raw.replace(/[.,:!?\)\]\}]+$/, '');
    if (!token || !code && /^(?:затем|потом|далее|then|and|или|и)$/i.test(token)) break;
    tokens.push(token);
    if (offset === start || tail.slice(start, offset) !== token) break;
  }
  return tokens.length ? ' ' + tokens.join(' ') : '';
}

// Prefix-free skill names are invocations only at the start of complete code
// spans or code lines. Ordinary prose, paths and partial fences are not commands.
function readCodeItems<T>(text: string, parse: (body: string, index: number) => T | null): T[] {
  const result: T[] = [];
  const add = (body: string, index: number, into = result) => {
    const item = parse(body, index);
    if (item !== null) into.push(item);
  };
  let fence: { char: string; size: number; items: typeof result } | null = null;
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const value = line.replace(/\r?\n$/, '');
    const delimiter = value.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.char && delimiter[1].length >= fence.size && !delimiter[2].trim()) {
        for (const item of fence.items) result.push(item);
        fence = null;
      } else add(value, offset, fence.items);
    } else if (delimiter) {
      fence = { char: delimiter[1][0], size: delimiter[1].length, items: [] };
    } else {
      for (const match of value.matchAll(/(?<!`)(`+)(?!`)([^\r\n]+?)\1(?!`)/g)) {
        add(match[2], offset + match.index!);
      }
    }
    offset += line.length;
  }
  return result;
}

export function rulesSyncCommand(text: string, change: string): string | undefined {
  const bounded = text.slice(0, 1024 * 1024);
  const prose = confirmationProse(bounded.replace(/(`+)stale-generated-rules\1/gi, 'stale-generated-rules'));
  if (!/\bstale-generated-rules\b/.test(prose)) return;
  const commands = readCodeItems(bounded, body => {
    const command = body.trim();
    const match = command.match(/^ai-factory[ \t]+aifhub-mode[ \t]+sync[ \t]+--change[ \t]+(?:"([a-z0-9][a-z0-9._-]{0,199})"|'([a-z0-9][a-z0-9._-]{0,199})'|([a-z0-9][a-z0-9._-]{0,199}))[ \t]+--json$/);
    return match ? { command, change: match[1] ?? match[2] ?? match[3] } : null;
  });
  if (commands.every(item => item.change === change)) return commands[0]?.command;
}

export function extractAifInvocations(text: string): { id: string; command: string }[] {
  const result: { id: string; command: string }[] = [];
  const bounded = text.slice(0, 1024 * 1024);
  const codeRanges = readCodeItems(bounded, (body, index) => {
    const ticks = bounded.slice(index, index + body.length) === body ? 0 : bounded.slice(index).match(/^`*/)?.[0].length ?? 0;
    return [index + ticks, index + ticks + body.length] as const;
  });
  const matches = [...bounded.matchAll(/(?<![\w$\\/.-])[/$](aif(?:-[a-z0-9]+)*)(?![\w/-])/g)].map(match => ({
    name: match[1], tail: bounded.slice(match.index! + match[0].length), index: match.index!,
    code: bounded[match.index! - 1] === '`' || codeRanges.some(([from, to]) => match.index! >= from && match.index! < to),
  }));
  const bare = readCodeItems(bounded, (body, index) => {
    const match = body.match(/^[ \t]*(aif(?:-[a-z0-9]+)*)(?=$|[ \t])/);
    return match ? { name: match[1], tail: body.slice(match[0].length), index, code: true } : null;
  });
  for (const { name, tail, code } of matches.concat(bare).sort((a, b) => a.index - b.index)) {
    const args = argumentsAfter(tail, code);
    if (args === null) continue;
    const command = name + args;
    const existing = result.find(item => item.id === name);
    if (existing && existing.command === name && args) existing.command = command;
    else if (name.length <= 100 && !existing) result.push({ id: name, command });
    if (result.length === 12) break;
  }
  return result;
}
export function extractAifCommands(text: string): string[] {
  return extractAifInvocations(text).map(item => item.id);
}
export function analyzeReply(text: string) {
  const parsed = parseReplyGate(text);
  const next = !parsed.error ? parsed.gate?.suggested_next?.command?.slice(1) : null;
  const evidenceCommands = gateEvidenceCommands(parsed.prose);
  const invocations = [...evidenceCommands, ...extractAifInvocations(parsed.prose), ...briefCommands(parsed.prose)];
  const commands = new Map(invocations.map(item => [item.id, item.command]));
  for (const item of evidenceCommands) commands.set(item.id, item.command);
  if (next) commands.set(next, next); // Gate's allowlist remains authoritative.
  const ids = [...new Set([...(next ? [next] : []), ...invocations.map(item => item.id)])].slice(0, 12);
  return { ...parsed, ids, next, commands, evidenceCommands };
}

// Chips write into the composer draft: bare commands that need the user's
// topic wait for text; a command that already carries arguments submits an
// empty draft right away and only edits a non-empty one.
export const TOPIC_COMMANDS = new Set(['aif-explore', 'aif-plan', 'aif-fix', 'aif-scout']);
// Standalone maintenance/finalization chips never absorb unrelated user draft text from the composer.
export const STANDALONE_CHIP_COMMANDS = new Set([
  'aif-commit',
  'aif-archive',
  'aif-done',
  SESSION_BRIEF_COMMAND,
  GATE_EVIDENCE_COMMAND,
]);

/** A bare topic command takes the gate's reason as its topic, so its chip can send at once. */
export function withTopic(command: string, id: string, topic: string | null | undefined): string {
  const text = topic?.replace(/\s+/g, ' ').trim().slice(0, 500);
  return TOPIC_COMMANDS.has(id) && text && !/\s/.test(command.trim()) ? `${command} ${text}` : command;
}

const stripRanges = (text: string, ranges: readonly { from: number; to: number }[]) => {
  let out = '';
  let pos = 0;
  for (const m of ranges) { out += text.slice(pos, m.from); pos = Math.max(pos, m.to); }
  return out + text.slice(pos);
};

const isModePill = (m: { kind?: string; pluginId?: string; provider?: string; id?: string }) =>
  m.kind === 'plugin' && (
    (m.provider === 'aif-mode' && isAifModePillId(m.id)) ||
    ((!m.pluginId || m.pluginId === 'aif-chat') && m.provider === 'handoff' && Boolean(m.id?.startsWith('factory/')))
  );

/** True when the draft text, ignoring the AI Factory pill, starts with a `/aif-…` or `$aif-…` command. */
export function isCommandDraft(draft: { text: string; mentions: readonly { from: number; to: number; kind?: string; pluginId?: string; provider?: string; id?: string }[] }): boolean {
  const pills = draft.mentions.filter(isModePill).sort((a, b) => a.from - b.from);
  // Only an AI Factory command takes the rest of the draft as its arguments; `/tmp contains …` and `$20` are plain text.
  return /^[/$]aif[\w-]*(\s|$)/i.test(stripRanges(draft.text, pills).trimStart());
}

export function chipDraft<M extends { from: number; to: number; kind?: string; pluginId?: string; provider?: string; id?: string }>(
  draft: { text: string; mentions: readonly M[] },
  command: string,
  id: string,
): { text: string; mentions: M[]; submit: boolean } {
  if (STANDALONE_CHIP_COMMANDS.has(id)) {
    return { text: command, mentions: [] as M[], submit: true };
  }
  // The AI Factory mode pill never enters a command draft: BB would pass its
  // text to the skill as arguments, while commands read the mode from
  // skill-context. A draft holding only the pill counts as empty.
  const pills = draft.mentions.filter(isModePill).sort((a, b) => a.from - b.from);
  const hasArgs = /\s/.test(command.replace(/^[/\$][\w-]+/, ''));
  const empty = () => {
    const topic = TOPIC_COMMANDS.has(id) && !hasArgs;
    return { text: topic ? `${command} ` : command, mentions: [] as M[], submit: !topic };
  };
  const text = stripRanges(draft.text, pills);
  const unshift = (at: number) => pills.reduce((n, m) => n + (m.to <= at ? m.to - m.from : m.from < at ? at - m.from : 0), 0);
  const mentions = draft.mentions.filter(m => !isModePill(m)).map(m => ({ ...m, from: m.from - unshift(m.from), to: m.to - unshift(m.to) }));
  if (!text.trim()) return empty();
  const lead = /^\s*/.exec(text)![0].length;
  const body = text.slice(lead);
  const head = /^[/$][\w-]+/.exec(body);
  if (head) {
    const start = lead;
    const end = lead + head[0].length;
    const tail = text.slice(end);
    const overlaps = mentions.some(m => m.from < end && m.to > start);
    if (!overlaps) {
      if (!tail.trim() && !hasArgs) return empty();
      if (hasArgs) {
        const newline = text.indexOf('\n', end);
        const cut = newline === -1 ? text.length : newline;
        const delta = command.length - (cut - start);
        return {
          text: text.slice(0, start) + command + text.slice(cut),
          mentions: mentions.filter(m => m.to <= start || m.from >= cut)
            .map(m => m.from >= cut ? { ...m, from: m.from + delta, to: m.to + delta } : m),
          submit: false,
        };
      }
      const delta = command.length - head[0].length;
      return {
        text: text.slice(0, start) + command + tail,
        mentions: mentions.map(m => {
          const by = m.from >= end ? delta : 0;
          return { ...m, from: m.from + by, to: m.to + by };
        }),
        submit: true,
      };
    }
  }
  const shift = command.length + 1 - lead;
  return {
    text: hasArgs ? `${command}\n${body}` : `${command} ${body}`,
    mentions: mentions.map(m => ({ ...m, from: m.from + shift, to: m.to + shift })),
    submit: !hasArgs,
  };
}

/** Pure eligibility check: a suggestion chip can launch in a new thread when available,
 * not an improve-approval, and its draft resolves to submit. */
export function canLaunchSuggestionInNewThread(
  item: Pick<Suggestions['items'][number], 'id' | 'command' | 'available' | 'kind'>,
  draft: { text: string; mentions: readonly { from: number; to: number; kind?: string; provider?: string; id?: string }[] },
): boolean {
  return Boolean(item.available && item.kind !== 'improve-approval' && chipDraft(draft, item.command, item.id).submit);
}

/**
 * Chips for a chat whose last reply names no AI Factory command (mode on): up to three available
 * `next` actions whose skill is installed, one per skill, in the runtime's prefix.
 */
export function nextStepItems(actions: readonly Action[], o: { skills: readonly string[]; invalid: boolean; prefix: '/' | '$'; hidden: readonly string[] }): Suggestions['items'] {
  if (o.invalid) return [];
  const seen = new Set<string>();
  return actions.filter(a => a.group === 'next' && a.available).flatMap(a => {
    const body = a.command.replace(/^[/$]/, '');
    const id = body.split(/\s/, 1)[0];
    if (seen.has(id) || !(o.skills.includes(id) || (PLUGIN_SKILLS as readonly string[]).includes(id))) return [];
    seen.add(id);
    return [{ id, command: `${o.prefix}${body}`, available: true, reason: 'Следующий шаг', probability: null }];
  }).filter(item => !o.hidden.includes(item.id)).slice(0, 3);
}

/** Commands come from the local workflow, including its target arguments and availability checks. */
export function contextCandidates(snapshot: Snapshot, offered: readonly string[], reply?: ReturnType<typeof analyzeReply>): Suggestions['items'] {
  const excluded = new Set(offered);
  const candidates: Suggestions['items'] = [];
  const routed = new Set(['aif-implement', 'aif-done', 'aif-commit', 'aif-mode', 'aif-session-brief', 'aif-gate-evidence']);
  for (const action of snapshot.actions) {
    const id = /^[/$](aif(?:-[a-z0-9]+)*)(?:\s|$)/.exec(action.command)?.[1];
    if (!id) continue;
    routed.add(id);
    if (!action.available || excluded.has(id) || !snapshot.skills.includes(id)
      || blockedByGate(id, reply?.gate ?? null, reply?.warning)) continue;
    excluded.add(id);
    candidates.push({ id, command: action.command, available: true, probability: null, fromContext: true,
      reason: 'Из контекста · ' + action.reason });
  }
  const prefix = ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/';
  for (const id of new Set(snapshot.skills)) {
    if (routed.has(id) || excluded.has(id) || id.length > 100 || !/^aif(?:-[a-z0-9]+)*$/.test(id)
      || blockedByGate(id, reply?.gate ?? null, reply?.warning)) continue;
    candidates.push({ id, command: prefix + id, available: true, probability: null, fromContext: true, reason: 'Из контекста · установленный навык' });
  }
  return candidates;
}

const COMPACT_PLAN_PATH_RE = /(?:^|\/)(?:\.ai-factory|\.bb-aif-helper|\.bb\/aif-helper|openspec\/changes)\/([^/]+(?:\/[^/]+)*)$/;

function shortenPlanPathToken(token: string): string {
  let inner = token;
  if (inner.startsWith('@')) inner = inner.slice(1);
  if (inner.length >= 2 && (inner.startsWith('"') && inner.endsWith('"') || inner.startsWith("'") && inner.endsWith("'"))) {
    inner = inner.slice(1, -1);
  }
  if (inner.startsWith('@')) inner = inner.slice(1);
  const normalized = inner.replace(/[\\/]+/g, '/').replace(/^\.\//, '');
  if (!COMPACT_PLAN_PATH_RE.test(normalized)) return token;
  const parts = normalized.split('/').filter(Boolean);
  const base = parts.at(-1);
  if (!base) return token;
  if (base === 'index.md' && parts.length >= 2) return `${parts.at(-2)}/${base}`;
  return base;
}

/**
 * Formats a command string for compact chip display by shortening AI Factory / BB plan
 * or change file path arguments to their basename (or `<dir>/index.md`) without mutating
 * the underlying command.
 */
export function compactSuggestionLabel(command: string): string {
  const head = /^[ \t]*[^\s]+/.exec(command);
  if (!head) return command;
  let out = head[0];
  let i = head[0].length;
  while (i < command.length) {
    const ws = /^\s+/.exec(command.slice(i));
    if (ws) {
      out += ws[0];
      i += ws[0].length;
      continue;
    }
    const start = i;
    if (command[i] === '@' && (command[i + 1] === '"' || command[i + 1] === "'")) i++;
    const quote = command[i] === '"' || command[i] === "'" ? command[i] : '';
    if (quote) {
      i++;
      while (i < command.length && command[i] !== quote) {
        if (command[i] === '\\' && command[i + 1] === quote) i += 2;
        else i++;
      }
      if (i < command.length && command[i] === quote) i++;
      else return command;
    } else {
      while (i < command.length && !/\s/.test(command[i])) i++;
    }
    out += shortenPlanPathToken(command.slice(start, i));
  }
  return out;
}

const COMMAND_HELP: Record<string, { title: string; description: string }> = {
  'aif': { title: 'Настроить контекст проекта', description: 'Анализирует репозиторий и создаёт или обновляет DESCRIPTION.md и ARCHITECTURE.md.' },
  'aif-analyze': { title: 'Анализ проекта (AIFHub)', description: 'Сканирует кодовую базу и обновляет описание, архитектуру и правила проекта.' },
  'aif-explore': { title: 'Исследовать задачу', description: 'Изучает код и требования без правок файлов — помогает выбрать подход до планирования.' },
  'aif-plan': { title: 'Составить план', description: 'Разбивает задачу на пошаговый план с проверками. Файлы проекта пока не меняет.' },
  'aif-improve': { title: 'Улучшить план', description: 'Проверяет готовый план на пробелы, риски и неточности до начала написания кода.' },
  'aif-implement': { title: 'Реализовать план', description: 'Пошагово пишет код по утверждённому плану и отмечает выполненные задачи.' },
  'aif-verify': { title: 'Проверить реализацию', description: 'Сверяет код с планом и запускает тесты/сборку. Код не правит и не коммитит.' },
  'aif-review': { title: 'Ревью кода', description: 'Ищет баги, регрессии и нарушения архитектуры в изменениях без правки файлов.' },
  'aif-fix': { title: 'Исправить проблему', description: 'Чинит баг или замечания проверки/ревью и при необходимости записывает урок в патч.' },
  'aif-commit': { title: 'Подготовить коммит', description: 'Проверяет diff и оформляет аккуратный коммит без случайных лишних файлов.' },
  'aif-done': { title: 'Завершить задачу', description: 'Проверяет готовность артефактов и подводит итог выполненного плана.' },
  'aif-archive': { title: 'Архивировать планы', description: 'Переносит завершённые планы из .ai-factory/plans/ в архив, чтобы не загромождать список.' },
  'aif-ci': { title: 'Настроить CI/CD', description: 'Создаёт или обновляет автопроверки и пайплайны сборки (GitHub Actions, GitLab CI и др.).' },
  'aif-docker': { title: 'Настроить Docker', description: 'Создаёт или проверяет Dockerfile и docker-compose под стек проекта.' },
  'aif-build-automation': { title: 'Автоматизация сборки', description: 'Настраивает Makefile, Taskfile или скрипты сборки и запуска проекта.' },
  'aif-docs': { title: 'Обновить документацию', description: 'Пишет и синхронизирует README и docs/ с текущим состоянием кода.' },
  'aif-rules': { title: 'Правила проекта', description: 'Создаёт или обновляет соглашения и правила разработки в .ai-factory/rules/.' },
  'aif-rules-check': { title: 'Проверить правила', description: 'Сверяет код с правилами проекта из .ai-factory/rules/ (только чтение).' },
  'aif-architecture': { title: 'Архитектура проекта', description: 'Помогает выбрать или обновить архитектуру и границы слоёв в ARCHITECTURE.md.' },
  'aif-roadmap': { title: 'Дорожная карта', description: 'Создаёт или обновляет этапы развития проекта в ROADMAP.md.' },
  'aif-roadmap-next': { title: 'Следующий этап Roadmap', description: 'Берёт ближайшую задачу из ROADMAP.md и готовит по ней план.' },
  'aif-security-checklist': { title: 'Проверка безопасности', description: 'Аудит изменений на уязвимости, утечки секретов и проблемы доступа (только чтение).' },
  'aif-best-practices': { title: 'Лучшие практики', description: 'Проверяет код и подсказывает инженерные практики под стек проекта.' },
  'aif-evolve': { title: 'Самообучение (Evolve)', description: 'Переносит накопленные уроки из прошлых исправлений в постоянные правила навыков.' },
  'aif-loop': { title: 'Автономный цикл', description: 'Запускает итеративное выполнение задачи с самопроверкой до готовности.' },
  'aif-skill-generator': { title: 'Создать навык', description: 'Генерирует новый SKILL.md для повторяющихся задач в этом проекте.' },
  'aif-scout': { title: 'Разведка (Scout)', description: 'Делает глубокий read-only анализ темы или кода и сохраняет структурированный отчёт.' },
  'aif-qa': { title: 'Тест-план (QA)', description: 'Составляет сценарии и тест-кейсы для проверки изменений.' },
  'aif-qa-check': { title: 'Прогон QA-проверки', description: 'Выполняет тест-кейсы из QA-плана и фиксирует результаты.' },
  'aif-warmup': { title: 'Прогрев контекста', description: 'Загружает в чат ключевые документы проекта перед началом работы.' },
  'aif-ground': { title: 'Проверка фактов', description: 'Проверяет гипотезы и утверждения по реальным файлам репозитория.' },
  'aif-reference': { title: 'Справочники проекта', description: 'Создаёт или обновляет локальные шпаргалки и справочники в .ai-factory/references/.' },
  'aif-mode': { title: 'Режим AI Factory', description: 'Подключает контекст и рабочий процесс AI Factory к текущему чату.' },
  'aif-doctor': { title: 'Диагностика проекта', description: 'Проверяет целостность конфигурации и артефактов без внесения правок.' },
  'aif-opsx-explore': { title: 'Исследовать (OpenSpec)', description: 'Исследует задачу и ограничения перед оформлением OpenSpec-изменения.' },
  'aif-opsx-propose': { title: 'Оформить OpenSpec', description: 'Создаёт спецификацию, дизайн и список задач для нового OpenSpec-изменения.' },
  'aif-opsx-apply': { title: 'Выполнить OpenSpec', description: 'Реализует задачи выбранного OpenSpec-изменения.' },
  'aif-opsx-verify': { title: 'Проверить OpenSpec', description: 'Сверяет реализацию со спецификацией и задачами OpenSpec.' },
  'aif-opsx-archive': { title: 'Архивировать OpenSpec', description: 'Переносит завершённое OpenSpec-изменение в архив спецификаций.' },
  'aif-opsx-sync': { title: 'Синхронизировать OpenSpec', description: 'Обновляет основные спецификации из завершённого изменения.' },
};

const GENERIC_REASONS = new Set([
  'Команда из последнего ответа агента',
  'Следующий шаг',
  'Из контекста · установленный навык',
]);

const FLAG_NOTES: readonly [RegExp, string][] = [
  [/(?:^|\s)--grilling(?:\s|$)/, '--grilling: сначала задаст уточняющие вопросы по требованиям.'],
  [/(?:^|\s)--strict(?:\s|$)/, '--strict: строгий режим — любое замечание блокирует прохождение.'],
  [/(?:^|\s)\+peer(?:\s|$)/, '+peer: добавляет независимое второе мнение другой модели.'],
  [/(?:^|\s)\+check(?:\s|$)/, '+check: перепроверяет найденные замечания в свежем контексте.'],
  [/(?:^|\s)\+coupling(?:\s|$)/, '+coupling: проверяет архитектурную связность модулей.'],
  [/(?:^|\s)--list(?:\s|$)/, '--list: только покажет список доступных планов без изменений.'],
  [/(?:^|\s)ultra(?:\s|$)/, 'ultra: подробный многофазный план для крупной задачи.'],
  [/(?:^|\s)fast(?:\s|$)/, 'fast: быстрый компактный план без лишних шагов.'],
];

/** Human-friendly Russian hover tooltip explaining what a suggested AI Factory command does. */
export function suggestionTooltip(
  item: { id: string; command: string; reason: string; available: boolean; kind?: string },
  options: { busy?: boolean; takesDraft?: boolean } = {},
): string {
  if (item.kind === 'improve-approval') return item.reason;
  const cmdName = (/^[ \t]*[/$]([a-z0-9-]+)/i.exec(item.command)?.[1] ?? item.id).toLowerCase();
  const help = COMMAND_HELP[cmdName];
  const shortCmd = compactSuggestionLabel(item.command);
  const lines: string[] = [];

  if (help) {
    lines.push(`${item.command.split(/\s/, 1)[0]} — ${help.title}`);
    lines.push(help.description);
  } else {
    lines.push(item.command);
  }

  for (const [pattern, note] of FLAG_NOTES) {
    if (pattern.test(item.command)) lines.push(note);
  }

  const trimmedReason = item.reason.trim();
  const cleanContextReason = trimmedReason.startsWith('Из контекста · ')
    ? trimmedReason.slice('Из контекста · '.length).trim()
    : trimmedReason;
  if (!item.available && trimmedReason) {
    lines.push(`Недоступно: ${trimmedReason}`);
  } else if (trimmedReason && !GENERIC_REASONS.has(trimmedReason)) {
    if (!help || cleanContextReason.toLowerCase() !== help.title.toLowerCase()) {
      lines.push(cleanContextReason);
    }
  }

  if (shortCmd !== item.command && help) {
    lines.push(`Команда: ${item.command}`);
  }
  if (options.busy) lines.push('Дождитесь завершения текущей работы.');
  else if (options.takesDraft) lines.push('Отправится вместе с вашим текстом из поля ввода.');

  return lines.join('\n');
}
