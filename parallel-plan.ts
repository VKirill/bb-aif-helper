// Parses `## Tasks` checklists from AI Factory plans and packs pending tasks
// into parallel groups: explicit and phase-implied dependencies, file overlap
// and solo tasks (commit/deploy markers, unclear file sets) decide the packing.
import { markdownOutsideFences } from './handoff-commands.ts';

export type PlanTaskKind = 'code' | 'commit' | 'deploy';

export type PlanTask = {
  id: number;
  done: boolean;
  title: string;
  files: string[] | null;
  dependsOn: number[] | 'none' | null;
  phase: number;
  order: number;
  kind: PlanTaskKind;
};

const TASK_LINE = /^\s*- \[([ xX])\] Task (\d+):\s*(.*)$/;
const COMMIT_MARKER = '<!-- aif:task-kind:commit -->';
const DEPLOY_PREFIXES = ['выкатка', 'deploy', 'publish', 'release', 'push'];
const FILES_END = /Depends on|Логи:|Logs:/;
const FILE_RANGE = /(\d+)\s*[-–]\s*(\d+)/g;
const FILE_SINGLE = /\d+/g;
const FILE_TOKEN = /`([^`]+)`/g;
const BAD_FILE = /[*?\s]/;

type DependsHint = { ids: number[]; ranges: [number, number][] } | 'none' | null;

function parseDependsOn(line: string): DependsHint {
  // The hint is the last occurrence: a task description may mention `Depends on` earlier.
  const all = [...line.matchAll(/Depends on\s+([^.;`]*)/g)];
  const m = all[all.length - 1];
  if (!m) return null;
  const cap = m[1].trim();
  if (/^(none|нет)$/i.test(cap) || /^[—–-](?!\d)/.test(cap)) return 'none';
  // A range is kept as its two ends: it is expanded later over the plan's real task ids, so `1-999999999`
  // costs no more than the plan is long, and an end that is not a task still fails the reference check.
  const ranges: [number, number][] = [];
  const ids: number[] = [];
  const rest = cap.replace(FILE_RANGE, (_all, a: string, b: string) => {
    ranges.push([Number(a), Number(b)]);
    ids.push(Number(a), Number(b));
    return ' ';
  });
  for (const s of rest.matchAll(FILE_SINGLE)) ids.push(Number(s[0]));
  return { ids, ranges };
}

function resolveDependsOn(hint: DependsHint, taskIds: number[]): PlanTask['dependsOn'] {
  if (hint === null || hint === 'none') return hint;
  const ids = new Set(hint.ids);
  for (const [a, b] of hint.ranges) {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    for (const id of taskIds) if (id >= lo && id <= hi) ids.add(id);
  }
  return [...ids].sort((x, y) => x - y);
}

function parseFiles(line: string): string[] | null {
  // The hint is the last occurrence: a task description may mention `Files:` earlier.
  const at = line.lastIndexOf('Files:');
  if (at === -1) return null;
  let sub = line.slice(at + 'Files:'.length);
  const end = sub.search(FILES_END);
  if (end !== -1) sub = sub.slice(0, end);
  const files: string[] = [];
  for (const m of sub.matchAll(FILE_TOKEN)) {
    const token = m[1];
    if (BAD_FILE.test(token)) return null;
    let f = token;
    if (f.startsWith('./')) f = f.slice(2);
    if (f.endsWith('/')) f = f.slice(0, -1);
    files.push(f);
  }
  return files.length ? files : null;
}

export function parsePlanTasksWithDetails(text: string): (PlanTask & { detail: string; markdown: string })[] {
  const lines = text.split('\n').map(l => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const headingsOnly = markdownOutsideFences(text).split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < headingsOnly.length; i++) {
    const t = headingsOnly[i].trim();
    if (start === -1) {
      if (t === '## Tasks') start = i;
    } else if (t.startsWith('## ')) {
      end = i;
      break;
    }
  }
  const scan = start === -1 ? lines : lines.slice(start, end);
  const tasks: (PlanTask & { detail: string })[] = [];
  const hints: DependsHint[] = [];
  let headings = 0;
  let prev = '';
  let current: (typeof tasks)[number] | undefined;
  let fence: string | null = null;
  for (const line of scan) {
    const delimiter = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (fence || delimiter) {
      if (current) current.detail += '\n' + line;
      if (!fence) fence = delimiter![1];
      else if (delimiter?.[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = null;
      continue;
    }
    if (line.startsWith('### ') || line.trim() === COMMIT_MARKER) {
      if (line.startsWith('### ')) headings++;
      current = undefined;
    } else {
      const m = TASK_LINE.exec(line);
      if (m) {
        const title = m[3];
        const kind: PlanTaskKind = prev.trim() === COMMIT_MARKER ? 'commit'
          : DEPLOY_PREFIXES.some(p => title.toLowerCase().startsWith(p)) ? 'deploy' : 'code';
        current = {
          id: Number(m[2]),
          done: m[1].toLowerCase() === 'x',
          title,
          detail: line,
          files: parseFiles(line),
          dependsOn: null,
          phase: Math.max(1, headings),
          order: tasks.length,
          kind,
        };
        tasks.push(current);
        hints.push(parseDependsOn(line));
      } else if (current) current.detail += '\n' + line;
    }
    if (line.trim()) prev = line;
  }
  const taskIds = tasks.map(t => t.id);
  return tasks.map((task, i) => {
    const markdown = task.detail.trimEnd();
    const body = markdown.indexOf('\n');
    const detail = body < 0 ? task.title.trimEnd() : task.title + markdown.slice(body);
    return { ...task, detail, markdown, dependsOn: resolveDependsOn(hints[i], taskIds) };
  });
}

export function parsePlanTasks(text: string): PlanTask[] {
  return parsePlanTasksWithDetails(text).map(({ detail, markdown, ...task }) => task);
}

export function filesOverlap(a: string[], b: string[]): boolean {
  return a.some(x => b.some(y => x === y || x.startsWith(y + '/') || y.startsWith(x + '/')));
}

export type ParallelGroups = { groups: number[][]; coordinatorOnly: number[] } | { error: string };

export function parallelGroups(text: string, max: number): ParallelGroups {
  if (text.includes('<!-- aif:plan-mode:ultra -->')) {
    return { error: 'Ultra-планы не поддерживаются: выполняйте задачи последовательно.' };
  }
  return groupPlanTasks(parsePlanTasks(text),max);
}

export function groupPlanTasks(tasks: PlanTask[],max:number): ParallelGroups {
  if (!tasks.length) return { error: 'В плане нет задач.' };
  let limit = Math.trunc(max);
  if (!Number.isFinite(limit)) limit = 1;
  limit = Math.min(4, Math.max(1, limit));

  const byId = new Map(tasks.map(t => [t.id, t]));
  for (const t of tasks) {
    if (!Array.isArray(t.dependsOn)) continue;
    for (const d of t.dependsOn) {
      if (!byId.has(d)) return { error: `Задача ${t.id} зависит от несуществующей задачи ${d}.` };
    }
  }
  const depsOf = new Map<number, number[]>();
  for (const t of tasks) {
    depsOf.set(t.id, Array.isArray(t.dependsOn) ? t.dependsOn
      : t.dependsOn === 'none' ? []
      : tasks.filter(o => o.phase < t.phase).map(o => o.id));
  }

  let pending = tasks.filter(t => !t.done).sort((a, b) => a.order - b.order);
  const groups: number[][] = [];
  const scheduled = new Set<number>();
  while (pending.length) {
    const group: PlanTask[] = [];
    for (const t of pending) {
      const ready = depsOf.get(t.id)!.every(d => byId.get(d)!.done || scheduled.has(d));
      if (!ready) continue;
      if (t.kind !== 'code' || t.files === null) {
        if (group.length === 0) {
          group.push(t);
          break;
        }
        continue;
      }
      const files = t.files;
      if (group.length >= limit || group.some(m => filesOverlap(files, m.files!))) continue;
      group.push(t);
    }
    if (!group.length) {
      return { error: `Цикл в зависимостях задач: ${pending.map(t => t.id).join(', ')}.` };
    }
    const placed = new Set(group);
    for (const t of group) scheduled.add(t.id);
    pending = pending.filter(t => !placed.has(t));
    groups.push(group.map(t => t.id));
  }
  const coordinatorOnly = tasks.filter(t => !t.done && t.kind !== 'code').map(t => t.id);
  return { groups, coordinatorOnly };
}
