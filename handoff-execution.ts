import type { Manifest } from './handoff-plan-model.ts';
import { groupPlanTasks } from './parallel-plan.ts';
import { compactBrief, handoffWorkerHeader, skillPrefix, type Settings } from './handoff-settings.ts';
import type { HandoffStore, AttemptSpec } from './handoff-store.ts';
import type { HandoffRun } from './model.ts';

export type Task = Manifest['tasks'][number];
export type WorkerCopy = { basePath:string; ref:string; name:string };
export type Group = { ids:number[]; sha:string|null; root:string; snapshot?:string; sequential:boolean; reason:string|null };
export type GroupContext = { settings:Settings; brief:unknown; root?:string; branch?:string|null;
  capture?(m:Manifest):Promise<string>; checkpoint?(docs:Manifest['documents']):Promise<string> };

export function nextGroup(m:Manifest, settings:Settings, sequential:boolean, waived = new Set<number>()) {
  const limit=settings.git && !sequential && !m.entry.endsWith('/index.md') && !/(^|\/)FIX_PLAN\.md$/i.test(m.entry)?settings.parallel:1;
  const tasks=m.tasks.map((t,order)=>({...t,order,done:t.done || waived.has(t.id),files:t.files.length?t.files:null}));
  const groups=groupPlanTasks(tasks,limit);
  if('error' in groups) return {ids:tasks.filter(t=>!t.done).slice(0,1).map(t=>t.id),sequential:true,reason:groups.error};
  return {ids:groups.groups[0]??[],sequential,reason:null};
}

export function coderEffect(run:HandoffRun,m:Manifest,t:Task,c:GroupContext,group:Group):AttemptSpec {
  if(!c.settings.coder)throw new Error('Выберите модель кодера.');
  const copy=group.ids.length>1 ? {basePath:group.root,ref:group.sha!,name:'handoff-'+run.id+'-'+run.revision+'-'+t.id}:undefined;
  const message = [
    `${skillPrefix(c.settings.coder.providerId)}aif-implement @${m.entry}`,
    `Implement ONLY the assigned Task ${t.id}. Do not execute other tasks, spawn child threads, commit/push, or switch branches. The coordinator owns the plan checklist — treat plan files as read-only.`,
    ...handoffWorkerHeader(run.id, copy ? null : (c.root ?? null)),
    'HANDOFF_SKIP_REVIEW: 0',
    `Original request: ${run.request}`,
    'Brief and constraints: ' + compactBrief(c.brief),
    `Plan: @${m.entry} · document set version ${m.version}`,
    `Task source: ${t.source}`,
    `Task ${t.id} details:\n${t.detail}`,
    `Base snapshot: ${group.sha ?? run.base ?? 'workspace snapshot'}`,
    copy ? `Work inside the assigned BB worker copy: ${copy.name}.` : `Workspace directory: ${c.root ?? 'current BB environment'}.`,
    'Execution rules: `Files` is a hint — modify only the files needed for this task, run the task\'s local verification command non-interactively (e.g. `< /dev/null` or `CI=1` if a test might read stdin) as your final step after all edits, and report the command, its result, and modified files.',
    c.settings.git ? 'Keep the current Git branch.' : 'Git is disabled.',
  ].join('\n');
  return {role:'coder',taskId:String(t.id),round:1,selection:c.settings.coder,message,resume:copy?'never':'resume_if_available',copy};
}

export function waivedTasks(store:HandoffStore,run:HandoffRun) {
  const rows=store.db.prepare("SELECT taskId FROM handoff_tasks WHERE runId=? AND json_extract(value,'$.state')='waived'").all(run.id) as {taskId:string}[];
  return new Set(rows.map(row=>Number(row.taskId)));
}

export async function prepareGroup(store:HandoffStore,run:HandoffRun,m:Manifest,c:GroupContext):Promise<Group>{
  const prior=store.db.prepare("SELECT 1 FROM handoff_versions WHERE runId=? AND kind='execution' AND version='sequential'").get(run.id);
  const group=nextGroup(m,c.settings,!!prior,waivedTasks(store,run));
  let sha=run.base;
  if(group.ids.length>1) {
    if(!c.checkpoint || !c.root)throw new Error('Недоступна рабочая копия для параллельной группы.');
    sha=await c.checkpoint(m.documents);
  }
  const snapshot=await c.capture?.(m);
  return {...group,root:c.root??'',sha,snapshot};
}
export function reserveGroup(store:HandoffStore,run:HandoffRun,m:Manifest,c:GroupContext,group:Group,initial:boolean) {
  store.db.transaction(()=>{
    const first=m.tasks.find(t=>t.id===group.ids[0]);
    const effects=group.ids.flatMap(id=>{
      const task=m.tasks.find(t=>t.id===id)!;
      return task.kind==='code'?[coderEffect(run,m,task,c,group)]:[];
    });
    if(initial) {
      if(group.snapshot)store.db.prepare("INSERT OR IGNORE INTO handoff_versions VALUES (?,'execution','base',?)").run(run.id,JSON.stringify(group.snapshot));
      for(const task of m.tasks) store.db.prepare(`INSERT INTO handoff_tasks VALUES (?,?,?) ON CONFLICT(runId,taskId) DO UPDATE SET value=
          json_set(json_patch(handoff_tasks.value,excluded.value),'$.executionOwner',
            COALESCE(json_extract(handoff_tasks.value,'$.executionOwner'),json_extract(excluded.value,'$.executionOwner')))`)
        .run(run.id,String(task.id),JSON.stringify({task,executionOwner:task.kind==='code'?'ai':'coordinator',state:task.done?'completed':'pending',planVersion:m.version}));
      store.db.prepare("INSERT OR IGNORE INTO handoff_versions VALUES (?,'plan',?,?)").run(run.id,m.version,JSON.stringify(m));
    }
    store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','group',?)").run(run.id,JSON.stringify(group));
    if(group.sequential) store.db.prepare("INSERT OR IGNORE INTO handoff_versions VALUES (?,'execution','sequential',?)").run(run.id,JSON.stringify(group.reason));
    store.transition({runId:run.id,phase:run.phase,revision:run.revision,eventId:'group-'+run.revision,decision:initial?'start_implementation':'next_group',basis:JSON.stringify(group)},
      {phase:'implementing',acceptedVersion:run.acceptedVersion??m.version,planVersion:m.version,reason:first && first.kind!=='code'?'Ожидается результат Task '+first.id+' от владельца.':group.reason,taskId:first?String(first.id):null},effects);
  }).immediate();
}
