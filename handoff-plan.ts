import { createHash, randomUUID } from 'node:crypto';
import { realpath, open, rename, unlink, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import type { z } from 'zod';
import { Reader, parseYaml, safeRelative } from './reader.ts';
import { parsePlanTasks } from './parallel-plan.ts';
import { handoffWorkspace } from './handoff-workspace.ts';
import type { Destination, Manifest, PlanOptions, evidenceSchema } from './handoff-plan-model.ts';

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

function section(doc: string, heading: RegExp) {
  const lines = doc.split(/\r?\n/);
  const at = lines.findIndex(line => heading.test(line));
  if (at < 0) return '';
  const level = lines[at].match(/^#+/)![0].length;
  const next = lines.findIndex((line,i) => i > at && new RegExp('^#{1,' + level + '} ').test(line));
  return lines.slice(at + 1,next < 0 ? undefined : next).join('\n').trim();
}

async function installedFormat(read: Reader) {
  const meta = await read.json('.ai-factory.json');
  const agent = (Array.isArray(meta?.agents) ? meta.agents : [meta]).find(a => ['codex','codex-app','universal'].includes(a?.id ?? a?.agent));
  const rel = safeRelative((agent?.skillsDir ?? '') + '/aif-plan');
  const skill = await read.skill(rel + '/SKILL.md',meta ?? {});
  const dir = await realpath(path.join(read.root,rel));
  const files = ['TASK-FORMAT','ULTRA-FORMAT'];
  const hashes = await Promise.all(files.map(async name => digest(await read.read(path.relative(read.root,path.join(dir,'references',name + '.md'))) ?? '')));
  if (!skill?.match(/^version: 1\.0\.0$/m) || hashes.join(':') !== 'cc9c4a4e1ddcb64dac5486cabc93d7f3609981c7b0c17336d73409e40696c46e:95f7c5269c154eba292912e8b0af1b855e5ec3ddf565502b88c255e9233104ef')
    throw new Error('Установленная версия шаблона aif-plan не поддерживается.');
  return 'aif-plan/1.0.0:' + hashes.join(':');
}

type ManifestInput = Input & { entry: string; evidence: z.infer<typeof evidenceSchema> };
export async function loadManifest({ root, options, entry, evidence }: ManifestInput, overlay?: Map<string,string | null>): Promise<Manifest> {
  const read = new Reader(await realpath(root));
  const format = await installedFormat(read);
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
  if (lines[0] !== '<!-- handoff:task:' + options.runId + ' -->') fail(entry,'отсутствует первая строка привязки Run.');
  if (!lines.some(l => /^# \S/.test(l)) || !lines.some(l => /^(?:Branch|Ветка): .+/.test(l)) || !lines.some(l => /^(?:Created|Создан[оа]?): .+/.test(l))) fail(entry,'нужны заголовок, ветка и дата плана.');
  const settings = section(doc,/^## Settings$/);
  for (const field of [/^- Testing: (yes|no)$/m,/^- Logging: (verbose|standard|minimal)$/m,/^- Docs: (yes|no)$/m,
    /^- Commit strategy: (incremental|incremental-at-end|single-commit)$/m,/^- Development methodology: (implementation-first|tdd)$/m]) {
    if (!field.test(settings)) fail(entry,'не заполнено поле настроек ' + field.source);
  }
  if (settings.includes('methodology: tdd') && !/^- TDD granularity: (task-based|feature-based)$/m.test(settings)) fail(entry,'TDD granularity');
  if (section(doc,/^## (Original Request|Исходный запрос)$/) !== evidence.request.trim()) fail(entry,'исходный запрос изменился.');
  if (evidence.brief.reconciliation && !section(doc,/^## Requirements Reconciliation$/)) fail(entry,'нет Requirements Reconciliation.');
  if (evidence.brief.research && !section(doc,/^## (Research Context|Контекст исследования)$/).includes(evidence.brief.research)) fail(entry,'нет ссылки на выбранный RESEARCH.md.');
  if (evidence.layout === 'task-based' && /^## Commit Plan$/m.test(doc)) fail(entry,'совмещены варианты оформления коммитов.');
  const verification = section(doc,/^## (Definition of Done|Verification|Критерии готовности|Проверки|Приёмка)(?: .*)?$/i);
  if (!verification || !section(doc,/^## (Scope|Goal|Цель|Границы)(?: .*)?$/i) || !/(?:out of scope|за границ|вне (?:скоупа|объёма|границ))/i.test(doc)) fail(entry,'нужны цель, границы и наблюдаемая проверка.');
  if (!section(doc,/^## Tasks$/)) fail(entry,'нет раздела Tasks.');
  const parsed = parsePlanTasks(doc);
  const ids = new Set(parsed.map(t => t.id));
  if (!parsed.length || ids.size !== parsed.length) fail(entry,'пустой список задач или повтор Task ID.');
  const details = new Map<number,{ source: string; detail: string }>();
  if (options.mode === 'ultra') {
    const marker = '<!-- aif:plan-mode:ultra -->';
    if (path.basename(entry) !== 'index.md' || lines[1] !== marker || lines.filter(l => l === marker).length !== 1) fail(entry,'неверный маркер Ultra.');
    if (!section(doc,/^## (?:Architecture and Decisions|Архитектура и решения)$/) ||
        !section(doc,/^## (?:Cross-Phase Dependencies|Межфазные зависимости|Зависимости между фазами)$/)) fail(entry,'нет архитектуры или зависимостей между фазами.');
    const links = [...section(doc,/^## Phase Index$/).matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]);
    if (!links.length || links.length !== new Set(links).size) fail(entry,'Phase Index пуст или содержит повтор.');
    const dir = path.posix.dirname(entry);
    for (const link of links) {
      if (!/^phase-\d{2,}-[^/\\:#?]+\.md$/.test(link)) fail(entry,'недопустимая ссылка фазы ' + link);
      const file = dir + '/' + link;
      const phase = await add(file);
      if (/^\s*[-*] \[[ xX]\] Task /m.test(phase)) fail(file,'повторный checklist.');
      const sections = [...phase.matchAll(/^## Task (\d+):[^\n]*$/gm)];
      for (const [i,m] of sections.entries()) {
        const id = Number(m[1]);
        const anchor = m[0].slice(3).toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu,'').replaceAll(' ','-');
        const task = parsed.find(t => t.id === id);
        if (!task || details.has(id) || !task.title.includes('](' + link + '#' + anchor + ')')) fail(file,'неверная связь Task ' + id);
        const detail = phase.slice(m.index,sections[i + 1]?.index).split(/\n## (?!Task )/)[0];
        if (!/(?:acceptance|приёмк|критерии)/i.test(detail) || !/(?:verification|проверк|провероч)/i.test(detail)) fail(file,'нет проверки или ожидаемого результата Task ' + id);
        details.set(id,{ source: file, detail });
      }
    }
    for (const item of await read.list(dir)) {
      if (item.name.endsWith('.md') && overlay?.get(dir + '/' + item.name) !== null && item.name !== 'index.md' && !links.includes(item.name)) fail(entry,'несвязанная фаза ' + item.name);
    }
    if (details.size !== parsed.length) fail(entry,'отсутствует раздел Task в фазах.');
  }
  const tasks = parsed.map(task => {
    const detail = details.get(task.id) ?? { source: entry, detail: task.title };
    if (!task.files || task.dependsOn === null || (Array.isArray(task.dependsOn) && task.dependsOn.some(id => !ids.has(id)))) return fail(entry,'Files или Depends on для Task ' + task.id);
    if (!/(?:провер|verification|test|check)/i.test(detail.detail) || !/(?:ожида|критер|приёмк|результат|expected|acceptance)/i.test(detail.detail)) fail(entry,'локальная проверка и ожидаемый результат Task ' + task.id);
    return { ...task, ...detail, files: task.files, dependsOn: task.dependsOn === 'none' ? [] : task.dependsOn };
  });
  return { entry, format, version: digest(JSON.stringify([format,documents])), documents, tasks, verification };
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
