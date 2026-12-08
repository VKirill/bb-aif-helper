import { createHash, randomUUID } from 'node:crypto';
import { realpath, open, rename, unlink, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import type { z } from 'zod';
import { Reader, installedHandoffSkill, parseYaml, safeRelative } from './reader.ts';
import { markdownOutsideFences, parseCheckCommands, taskCheckCommands } from './handoff-commands.ts';
export { taskCheckCommands };
import { parsePlanTasksWithDetails } from './parallel-plan.ts';
import { handoffWorkspace } from './handoff-workspace.ts';
import { slugifyPlanTitle, type Destination, type Manifest, type PlanOptions, type evidenceSchema } from './handoff-plan-model.ts';

type Input = { root: string; options: PlanOptions };
const exec = promisify(execFile);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
async function git(root: string, ...args: string[]) {
  return (await exec('git',['-C',root,...args],{ timeout: 15000 })).stdout.trim();
}

export async function planDestination({ root, options: o }: Input): Promise<Destination> {
  const checkout = await realpath(root);
  const read = new Reader(checkout);
  const config = parseYaml(await read.read('.ai-factory/config.yaml') ?? '');
  let plan = safeRelative(config.paths?.plan ?? '.ai-factory/PLAN.md');
  let plans = safeRelative(config.paths?.plans ?? '.ai-factory/plans');
  const prepared = o.git && o.createBranch;
  const branch = prepared ? o.prefix + o.slug : o.sourceBranch;
  const base = o.git ? await git(checkout,'rev-parse','--verify','--end-of-options',(prepared ? o.baseBranch : 'HEAD') + '^{commit}') : null;
  let stem = prepared ? branch!.replaceAll('/','-') : o.slug;
  if (!prepared && o.mode !== 'fast' && config.workflow?.plan_id_format === 'sequential') {
    let high = 0;
    for (const item of await read.list(plans)) {
      if (!/^\d{4}_.+/.test(item.name)) continue;
      const valid = item.directory ? (await read.read(plans + '/' + item.name + '/index.md'))?.includes('<!-- aif:plan-mode:ultra -->') : item.name.endsWith('.md');
      if (valid) high = Math.max(high,Number(item.name.slice(0,4)));
    }
    if (high >= 9999) throw new Error('В каталоге планов исчерпаны последовательные номера.');
    stem = String(high + 1).padStart(4,'0') + '_' + stem;
  }
  const output = () => o.mode === 'fast' ? plan : plans + '/' + stem + (o.mode === 'ultra' ? '/index.md' : '.md');
  let entry = output();
  const reserved = () => handoffWorkspace({ root: checkout, artifact: o.mode === 'ultra' ? path.posix.dirname(entry) : entry });
  let ws = await reserved();
  if (ws.exists) {
    const dir = '.ai-factory/handoff/' + o.runId;
    plan = dir + '/' + path.posix.basename(plan);
    plans = dir + '/plans';
    if (!prepared && config.workflow?.plan_id_format === 'sequential') stem = '0001_' + o.slug;
    entry = output();
    ws = await reserved();
  }
  // Reject symlink aliases for writable plan paths, even when both names are inside the checkout.
  await read.resolve(entry);
  return { ...ws, entry, plan, plans, base, branch, prepared, layout: config.workflow?.plan_structure === 'task-based' ? 'task-based' : 'classic' };
}

export async function resolveExistingPlan({ root, options: o, ref }: Input & { ref: string }): Promise<
  | { found: false; reason?: string }
  | { found: true; destination: Destination; mode: PlanOptions['mode']; slug: string; manifest: Manifest }
> {
  const checkout = await realpath(root);
  const read = new Reader(checkout);
  const config = parseYaml(await read.read('.ai-factory/config.yaml') ?? '');
  const plan = safeRelative(config.paths?.plan ?? '.ai-factory/PLAN.md');
  const plans = safeRelative(config.paths?.plans ?? '.ai-factory/plans');
  const cleanRef = ref.trim().replace(/^@+/, '').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleanRef) return { found: false };
  const rawCandidates = [
    cleanRef,
    cleanRef + '/index.md',
    plans + '/' + cleanRef,
    ...(cleanRef.endsWith('.md') ? [] : [plans + '/' + cleanRef + '.md', plans + '/' + cleanRef + '/index.md']),
    ...(cleanRef.toLowerCase() === 'plan.md' || cleanRef === plan ? [plan] : []),
  ];
  const seen = new Set<string>();
  let entry: string | null = null;
  let content: string | null = null;
  for (const candidate of rawCandidates) {
    let rel: string;
    try { rel = safeRelative(candidate); } catch { continue; }
    if (seen.has(rel)) continue;
    seen.add(rel);
    let text: string | null = null;
    try { text = await read.read(rel); } catch { continue; }
    if (text?.trim()) {
      entry = rel;
      content = text;
      break;
    }
  }
  if (!entry || !content) return { found: false };
  await read.resolve(entry);
  const mode: PlanOptions['mode'] =
    path.posix.basename(entry) === 'index.md' && content.includes('<!-- aif:plan-mode:ultra -->')
      ? 'ultra'
      : entry === plan
        ? 'fast'
        : 'full';
  const branch = o.git ? ((await git(checkout, 'branch', '--show-current')) || o.sourceBranch) : o.sourceBranch;
  const base = o.git ? await git(checkout, 'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}') : null;
  const ws = await handoffWorkspace({ root: checkout, artifact: mode === 'ultra' ? path.posix.dirname(entry) : entry });
  const rawSlug = mode === 'ultra'
    ? path.posix.basename(path.posix.dirname(entry))
    : path.posix.basename(entry, '.md');
  const slug = slugifyPlanTitle(rawSlug) || o.slug;
  const layout: Destination['layout'] = config.workflow?.plan_structure === 'task-based' ? 'task-based' : 'classic';
  const destination: Destination = { ...ws, entry, plan, plans, base, branch, prepared: false, layout, adopted: true };
  const adoptedOptions: PlanOptions = { ...o, mode, slug };
  const brief = {
    slug,
    goal: `Execute existing plan ${entry}`,
    constraints: [],
    criteria: [],
    outOfScope: [],
    decisions: [],
    references: [],
    facts: [],
    proposals: [],
    unknowns: [],
    research: null,
    reconciliation: false,
  };
  try {
    const manifest = await loadManifest({
      root: checkout,
      options: adoptedOptions,
      entry,
      evidence: { brief, request: `Execute existing plan ${entry}`, layout, adopted: true },
    });
    return { found: true, destination, mode, slug, manifest };
  } catch (error) {
    return { found: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function preparePlanBranch({ root, options: o, destination: d }: Input & { destination: Destination }) {
  if (o.git) {
    const current = await git(root,'branch','--show-current');
    if (!d.branch) throw new Error('Для планирования с Git нужна рабочая ветка.');
    if (current !== d.branch && d.prepared && current === o.sourceBranch) {
      // switch -c fails on an existing branch and preserves conflicting local changes.
      await git(root,'switch','-c',d.branch,d.base!);
    }
    if (await git(root,'branch','--show-current') !== d.branch || await git(root,'rev-parse','HEAD') !== d.base)
      throw new Error('Ветка или базовый коммит изменились до запуска планировщика.');
  }
  const ws = await handoffWorkspace({root,artifact:o.mode === 'ultra' ? path.posix.dirname(d.entry) : d.entry});
  if (ws.exists || ws.artifact !== d.artifact || ws.checkout !== d.checkout) throw new Error('Путь плана изменился после резервирования.');
  return { ok: true as const };
}

const KNOWN_PLAN_HEADING = /^## (?:Settings|Goal|Цель|Scope|Границы|Requirements Reconciliation|Research Context|Контекст исследования|Architecture and Decisions|Архитектура и решения|Cross-Phase Dependencies|Межфазные зависимости|Зависимости между фазами|Phase Index|Проверенные факты|Допущения|Tasks|Задачи|Definition of Done|Verification|Критерии готовности|Проверки|Приёмка|Commit Plan)(?: .*)?$/i;

function originalRequestMatches(doc: string, expectedRequest: string): boolean {
  const expected = expectedRequest.replace(/\r\n/g, '\n').trim();
  const standard = section(doc, /^## (Original Request|Исходный запрос)$/).replace(/\r\n/g, '\n');
  if (standard === expected) return true;
  // When the owner's verbatim request itself contains `#` or `##` headings,
  // extract up to the next recognized top-level plan heading (and unwrap an optional fence).
  const lines = doc.replace(/\r\n/g, '\n').split('\n');
  const headings = markdownOutsideFences(doc.replace(/\r\n/g, '\n')).split('\n');
  const at = headings.findIndex(line => /^## (Original Request|Исходный запрос)$/.test(line));
  if (at < 0) return false;
  let next = -1;
  for (let i = at + 1; i < headings.length; i++) {
    if (KNOWN_PLAN_HEADING.test(headings[i])) { next = i; break; }
  }
  const raw = lines.slice(at + 1, next < 0 ? undefined : next).join('\n').trim();
  if (raw === expected) return true;
  const fenced = raw.match(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1$/);
  return !!fenced && fenced[2].trim() === expected;
}

function section(doc: string, heading: RegExp, preserveIndent = false) {
  const lines = doc.split(/\r?\n/);
  const headings = markdownOutsideFences(doc).split(/\r?\n/);
  const at = headings.findIndex(line => heading.test(line));
  if (at < 0) return '';
  const level = headings[at].match(/^#+/)![0].length;
  const boundary = new RegExp('^#{1,' + level + '} ');
  const next = headings.findIndex((line,i) => i > at && boundary.test(line));
  const text = lines.slice(at + 1,next < 0 ? undefined : next).join('\n');
  return preserveIndent ? text.replace(/^(?:[ \t]*\n)+/, '').trimEnd() : text.trim();
}

async function installedFormat(read: Reader) {
  const skill = await installedHandoffSkill(read, 'aif-plan');
  if (!skill) throw new Error('В проекте отсутствует aif-plan.');
  const dir = await realpath(path.join(read.root, skill.rel, 'references'));
  const [taskFormat, ultraFormat] = await Promise.all(['TASK-FORMAT', 'ULTRA-FORMAT'].map(async name =>
    (await read.read(path.relative(read.root, path.join(dir, name + '.md')).split(path.sep).join('/')) ?? '').replace(/\r\n/g, '\n')));
  const validTask = !!taskFormat && (/##\s+Settings/i.test(taskFormat) || (/##\s+Tasks/i.test(taskFormat) && /Files:|Depends on/i.test(taskFormat)));
  const validUltra = !!ultraFormat && (/##\s+Phase Index/i.test(ultraFormat) || (/index\.md/i.test(ultraFormat) && /aif:plan-mode:ultra/i.test(ultraFormat)));
  if (!/^version:\s*1\.\d+\.\d+\s*$/m.test(skill.text) || !validTask || !validUltra)
    throw new Error('Установленная версия шаблона aif-plan не поддерживается.');
  return 'aif-plan/1.0.0:' + digest(taskFormat) + ':' + digest(ultraFormat);
}

type ManifestInput = Input & { entry: string; evidence: z.infer<typeof evidenceSchema> };
export async function loadManifest({ root, options, entry, evidence }: ManifestInput, overlay?: Map<string,string | null>): Promise<Manifest> {
  const read = new Reader(await realpath(root));
  const adopted = !!evidence.adopted;
  let format: string;
  try { format = await installedFormat(read); }
  catch (err) {
    if (!adopted) throw err;
    format = 'adopted/1.0.0';
  }
  entry = safeRelative(entry);
  const documents: Manifest['documents'] = [];
  const fail = (file: string, rule: string): never => { throw new Error(file + ' — ' + rule); };
  async function add(file: string) {
    const doc = overlay?.has(file) ? overlay.get(file) : await read.read(file);
    if (!doc?.trim()) return fail(file,'файл отсутствует или пуст.');
    if (doc.includes('\uFFFD')) return fail(file,'ожидается Markdown в UTF-8.');
    documents.push({ path: file, text: doc });
    return doc;
  }
  const doc = await add(entry);
  const lines = doc.split(/\r?\n/);
  if (!adopted) {
    if (lines[0] !== '<!-- handoff:task:' + options.runId + ' -->') fail(entry,'отсутствует первая строка привязки Run.');
    if (!lines.some(l => /^# \S/.test(l)) || !lines.some(l => /^(?:Branch|Ветка): .+/.test(l)) || !lines.some(l => /^(?:Created|Создан[оа]?): .+/.test(l))) fail(entry,'нужны заголовок, ветка и дата плана.');
    const settings = section(doc,/^## Settings$/);
    for (const field of [/^- Testing: (yes|no)$/m,/^- Logging: (verbose|standard|minimal)$/m,/^- Docs: (yes|no)$/m,
      /^- Commit strategy: (incremental|incremental-at-end|single-commit)$/m,/^- Development methodology: (implementation-first|tdd)$/m]) {
      if (!field.test(settings)) fail(entry,'не заполнено поле настроек ' + field.source);
    }
    if (settings.includes('methodology: tdd') && !/^- TDD granularity: (task-based|feature-based)$/m.test(settings)) fail(entry,'TDD granularity');
    if (!originalRequestMatches(doc, evidence.request)) fail(entry,'исходный запрос изменился.');
    if (evidence.brief.reconciliation && !section(doc,/^## Requirements Reconciliation$/)) fail(entry,'нет Requirements Reconciliation.');
    if (evidence.brief.research && !section(doc,/^## (Research Context|Контекст исследования)$/).includes(evidence.brief.research)) fail(entry,'нет ссылки на выбранный RESEARCH.md.');
    if (evidence.layout === 'task-based' && /^## Commit Plan$/m.test(doc)) fail(entry,'совмещены варианты оформления коммитов.');
  }
  const verification = section(doc,/^## (Definition of Done|Verification|Критерии готовности|Проверки|Приёмка)(?: .*)?$/i,true);
  if (!adopted && (!verification || !section(doc,/^## (Scope|Goal|Цель|Границы)(?: .*)?$/i) || !/(?:out of scope|за границ|вне (?:скоупа|объёма|границ))/i.test(doc))) fail(entry,'нужны цель, границы и наблюдаемая проверка.');
  if (verification && parseCheckCommands(verification,true).ambiguous) fail(entry,'Оформите отдельные проверки отдельными shell-блоками или запишите общий скрипт без объявления отдельных проверок.');
  if (!section(doc,/^## (?:Tasks|Задачи)$/)) fail(entry,'нет раздела Tasks.');
  const parsed = parsePlanTasksWithDetails(doc);
  const ids = new Set(parsed.map(t => t.id));
  if (!parsed.length || ids.size !== parsed.length) fail(entry,'пустой список задач или повтор Task ID.');
  const details = new Map<number,{ source: string; detail: string }>();
  if (options.mode === 'ultra') {
    const marker = '<!-- aif:plan-mode:ultra -->';
    const markerOk = adopted ? (lines[0] === marker || lines[1] === marker) : lines[1] === marker;
    if (path.basename(entry) !== 'index.md' || !markerOk || lines.filter(l => l === marker).length !== 1) fail(entry,'неверный маркер Ultra.');
    if (!adopted && (!section(doc,/^## (?:Architecture and Decisions|Архитектура и решения)$/) ||
        !section(doc,/^## (?:Cross-Phase Dependencies|Межфазные зависимости|Зависимости между фазами)$/))) fail(entry,'нет архитектуры или зависимостей между фазами.');
    const links = [...section(doc,/^## Phase Index$/).matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]);
    if (!links.length || links.length !== new Set(links).size) fail(entry,'Phase Index пуст или содержит повтор.');
    const dir = path.posix.dirname(entry);
    for (const link of links) {
      if (!/^phase-\d{2,}-[^/\\:#?]+\.md$/.test(link)) fail(entry,'недопустимая ссылка фазы ' + link);
      const file = dir + '/' + link;
      const phase = await add(file);
      const phaseStructure = markdownOutsideFences(phase);
      if (/^\s*[-*] \[[ xX]\] Task /m.test(phaseStructure)) fail(file,'повторный checklist.');
      const sections = [...phaseStructure.matchAll(/^## Task (\d+):[^\n]*$/gm)];
      for (const [i,m] of sections.entries()) {
        const id = Number(m[1]);
        const anchor = m[0].slice(3).toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu,'').replaceAll(' ','-');
        const task = parsed.find(t => t.id === id);
        const linkMatches = adopted
          ? !!task && !details.has(id) && task.title.includes(link)
          : !!task && !details.has(id) && task.title.includes('](' + link + '#' + anchor + ')');
        if (!linkMatches) fail(file,'неверная связь Task ' + id);
        const next = sections[i + 1]?.index ?? phase.length;
        const boundary = phaseStructure.slice(m.index,next).search(/\n## (?!Task )/);
        const detail = phase.slice(m.index,boundary < 0 ? next : m.index + boundary);
        if (!adopted && (!/(?:acceptance|приёмк|критерии)/i.test(detail) || !/(?:verification|проверк|провероч)/i.test(detail))) fail(file,'нет проверки или ожидаемого результата Task ' + id);
        details.set(id,{ source: file, detail });
      }
    }
    for (const item of await read.list(dir)) {
      if (item.name.endsWith('.md') && overlay?.get(dir + '/' + item.name) !== null && item.name !== 'index.md' && !links.includes(item.name)) fail(entry,'несвязанная фаза ' + item.name);
    }
    if (details.size !== parsed.length) fail(entry,'отсутствует раздел Task в фазах.');
  }
  const globalChecks = verification ? parseCheckCommands(verification, true).commands : [];
  const tasks = parsed.map(({markdown,...task}) => {
    const phaseDetail = details.get(task.id);
    const detail = phaseDetail ?? { source: entry, detail: task.detail };
    if (!adopted && (!task.title.includes('Files:') || task.dependsOn === null)) return fail(entry,'Files или Depends on для Task ' + task.id);
    const checks = parseCheckCommands(phaseDetail?.detail ?? markdown);
    if (checks.ambiguous) fail(detail.source,'Оформите отдельные проверки Task ' + task.id + ' отдельными shell-блоками или запишите общий скрипт без объявления отдельных проверок.');
    if (!adopted && task.kind === 'code') {
      if (!/(?:ожида|критер|приёмк|результат|expected|acceptance)/i.test(detail.detail)) fail(detail.source,'нет ожидаемого результата Task ' + task.id);
      if (!checks.commands.length) fail(detail.source,'нет исполняемой команды проверки Task ' + task.id);
    } else if (adopted && task.kind === 'code' && !checks.commands.length && !globalChecks.length) {
      fail(detail.source,'нет исполняемой команды проверки Task ' + task.id);
    }
    return { ...task, ...detail, files: task.files ?? [], dependsOn: task.dependsOn === 'none' || task.dependsOn === null ? [] : task.dependsOn };
  });
  return { entry, format, version: digest(JSON.stringify([format,documents])), documents, tasks, verification: verification || 'Verification from task checks.' };
}

export async function updatePlanBundle(input: ManifestInput & { before: Manifest; after: Manifest['documents'] }) {
  const { root, entry, before, after } = input;
  if (entry !== before.entry || after[0]?.path !== entry) throw new Error('Изменилась принадлежность плана.');
  const read = new Reader(await realpath(root));
  const old = new Map(before.documents.map(doc => [doc.path,doc.text]));
  const next = new Map(after.map(doc => [doc.path,doc.text]));
  const overlay = new Map<string,string | null>(Array.from(old.keys(), file => [file,null]));
  for (const [file,text] of next) overlay.set(file,text);
  if (next.size !== after.length || digest(JSON.stringify([before.format,before.documents])) !== before.version) throw new Error('Повреждён журнал редакции плана.');
  for (const file of overlay.keys()) {
    if (file !== entry && (input.options.mode !== 'ultra' || path.posix.dirname(file) !== path.posix.dirname(entry) ||
        !/^phase-\d{2,}-[^/\\:#?]+\.md$/.test(path.basename(file)))) throw new Error('Файл за пределами комплекта.');
  }
  let result: Manifest;
  try {
    result = await loadManifest(input,overlay);
    if (JSON.stringify(result.documents) !== JSON.stringify(after)) throw new Error('Предложенный комплект не совпадает с Phase Index.');
  } catch (error) {
    throw new Error('Ошибка проверки предложенной редакции: ' + (error instanceof Error ? error.message : String(error)));
  }
  async function check(file: string) {
    const current = await read.read(file);
    if (current !== (old.get(file) ?? null) && current !== overlay.get(file)) throw new Error('План изменён независимо: ' + file);
    return current;
  }
  // The coordinator saves both revisions before this call. On recovery only those two byte sequences are accepted.
  for (const file of overlay.keys()) await check(file);
  for (const file of [...overlay.keys()].sort((a,b) => Number(a === entry) - Number(b === entry))) {
    const current = await check(file);
    const target = overlay.get(file)!;
    if (target === current) continue;
    const dest = await read.resolve(file);
    if (target === null) { await unlink(dest); continue; }
    const tmp = dest + '.handoff-' + randomUUID();
    const handle = await open(tmp,'wx',current === null ? 0o600 : (await stat(dest)).mode & 0o777);
    try {
      try { await handle.writeFile(target); await handle.sync(); } finally { await handle.close(); }
      await check(file);
      await rename(tmp,dest);
    } finally { await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  }
  const actual = await loadManifest(input);
  if (actual.version !== result.version) throw new Error('Файлы изменились во время сохранения плана.');
  return actual;
}
