import type { Manifest } from './handoff-plan-model.ts';
import { documentSchema, reportBlock } from './handoff-plan-model.ts';
import type { HandoffRun } from './model.ts';
import type { HandoffStore, AttemptSpec } from './handoff-store.ts';
import type { Settings } from './handoff-settings.ts';

type Docs = Manifest['documents'];
export type ReadyAction = 'start_implementation'|'request_replanning'|'fast_fix';
const checked = /^\s*[-*] \[[ xX]\] \S/m;
const plain = /^([ \t]*[-*])[ \t]+(?!\[[ xX]\]\s)(\S.*)$/gm;
const normalize = (s:string) => s.replace(/^([ \t]*)(?:[-*]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm,'$1').trim();
function ledger(doc:string) {
  const match=doc.match(/^## (?:Tasks|Задачи)\s*$/m);
  if (!match) return { before:'', body:doc, after:'' };
  const at=match.index!+match[0].length;
  const section=doc.slice(at);
  const end=section.search(/^## /m);
  return { before:doc.slice(0,at),body:end<0?section:section.slice(0,end),after:end<0?'':section.slice(end) };
}

export function formattedPlan(doc:string,reply?:string): string | null {
  const {before,body,after}=ledger(doc);
  if (!body.trim()) return doc;
  const converted=body.replace(plain,'$1 [ ] $2');
  if (checked.test(body)) return before+converted+after;
  if (reply===undefined) return null;
  const stripped=reply.trim().replace(/^(\x60{3,})(?:md|markdown)?\s*\n([\s\S]*)\n\1$/,'$2');
  if (!stripped) throw new Error('Пустой ответ plan-checker.');
  const completed=body.match(/^[ \t]*[-*] \[[xX]\] .+$/gm) ?? [];
  if (checked.test(stripped) && normalize(stripped)===normalize(doc) && completed.every(line=>stripped.includes(line))) return stripped;
  return checked.test(converted)?before+converted+after:doc;
}

type Context = {settings:Settings;brief:unknown;read():Promise<Manifest>;write(m:Manifest,docs:Docs):Promise<Manifest>};
type Pending = { role:'fast_fix'|'formatter'; attemptId:string; version:string; comment:string; after?:Docs };
export function coderEffect(run:HandoffRun,m:Manifest,t:Manifest['tasks'][number],settings:Settings,brief:unknown): AttemptSpec {
  if (!settings.coder) throw new Error('Выберите модель кодера.');
  const message=['Выполни только назначенную Task '+t.id+' по правилам $aif-implement. Не запускай другие задачи, треды, commit/push или смену ветки. Координатор сам ведёт checklist.',
    'Run '+run.id+'. Исходная задача: '+run.request,'Сводка и ограничения: '+JSON.stringify(brief),'План: '+m.entry+' · '+m.version,
    'Источник задачи: '+t.source,'Задание: '+t.detail,'База: '+(run.base??'снимок рабочей папки'),
    'Files — подсказка. Изменяй необходимые файлы в границах задачи. Выполни локальную проверку и дай отчёт с командой, результатом и изменёнными файлами.',
    settings.git?'Сохрани текущую ветку.':'Git отключён.'].join('\n');
  return {role:'coder',taskId:String(t.id),round:1,selection:settings.coder,message,resume:'resume_if_available'};
}

export class HandoffReady {
  constructor(private store:HandoffStore) {}
  private get db(){return this.store.db;}
  private artifact<T>(run:HandoffRun,kind:string,version:string){
    const row=this.db.prepare('SELECT value FROM handoff_versions WHERE runId=? AND kind=? AND version=?').get(run.id,kind,version) as {value:string}|undefined;
    return row?JSON.parse(row.value) as T:null;
  }
  private put(run:HandoffRun,kind:string,version:string,value:unknown) {
    this.db.prepare('INSERT INTO handoff_versions VALUES (?,?,?,?) ON CONFLICT(runId,kind,version) DO UPDATE SET value=excluded.value')
      .run(run.id,kind,version,JSON.stringify(value));
  }
  private event(run:HandoffRun,decision:string) {
    return { runId:run.id,phase:run.phase,revision:run.revision,eventId:decision+'-'+run.revision,decision,basis:run.planVersion??run.id };
  }
  private launch(run:HandoffRun,c:Context,m:Manifest,role:Pending['role'],comment:string){
    if (!c.settings.planner) throw new Error('Не настроена модель планировщика.');
    const spec=role==='formatter'?'Оформи пункты задач чекбоксами, верни полный исходный Markdown с сохранением заголовков, завершённых пунктов и остального текста.':
      'Предложи точечную правку Markdown согласно комментарию. Верни полный комплект в блоке handoff-documents с JSON-массивом [{path,text}].';
    const message=['Только анализ переданного документа, без инструментов и записи файлов.',spec,comment,
      role==='formatter'?m.documents[0].text:JSON.stringify(m.documents)].join('\n');
    this.db.transaction(()=>{
      this.store.transition(this.event(run,role),{reason:null},{role,taskId:null,round:1,selection:c.settings.planner!,message});
      const a=this.db.prepare('SELECT id FROM handoff_attempts WHERE runId=? AND role=? ORDER BY rowid DESC LIMIT 1').get(run.id,role) as {id:string};
      this.put(run,'ready','pending',{role,version:m.version,attemptId:a.id,comment});
    }).immediate();
  }

  private start(run:HandoffRun,c:Context,m:Manifest) {
    const done=new Set(m.tasks.filter(t=>t.done).map(t=>t.id));
    const work=m.tasks.filter(t=>!t.done && t.kind==='code');
    const first=work.find(t=>t.dependsOn.every(id=>done.has(id)))??work[0];
    this.db.transaction(()=>{
      for(const t of m.tasks) this.db.prepare('INSERT INTO handoff_tasks VALUES (?,?,?) ON CONFLICT(runId,taskId) DO UPDATE SET value=excluded.value')
        .run(run.id,String(t.id),JSON.stringify({task:t,state:t.done?'completed':'pending',planVersion:m.version}));
      this.put(run,'plan',m.version,m);
      this.store.transition(this.event(run,'start_implementation'),{phase:'implementing',acceptedVersion:m.version,planVersion:m.version,
        reason:null,taskId:first?String(first.id):null}, first?coderEffect(run,m,first,c.settings,c.brief):undefined);
    }).immediate();
  }
  async action(run:HandoffRun,c:Context,action:ReadyAction,comment:string) {
    if(run.phase!=='plan_ready'||run.stopping||c.settings.control!=='manual'||this.artifact(run,'ready','pending')) throw new Error('Ручное действие сейчас недоступно.');
    const m=this.artifact<Manifest>(run,'plan',run.planVersion!)!;
    if(action==='start_implementation'){this.start(run,c,m);return;}
    if(!comment.trim()) throw new Error('Введите содержательный комментарий к плану.');
    if(action==='fast_fix'){this.launch(run,c,m,'fast_fix',comment);return;}
    const last=this.db.prepare("SELECT id FROM handoff_attempts WHERE runId=? AND role='planner' AND state='completed' ORDER BY rowid DESC LIMIT 1").get(run.id) as {id:string}|undefined;
    if(!last) throw new Error('Не удалось найти автора плана.');
    this.db.transaction(()=>{
      this.put(run,'answer',last.id,comment);
      this.store.transition(this.event(run,action),{phase:'planning',planVersion:null,question:null,reason:null,improveRound:0});
    }).immediate();
  }
  private rejectFix(run:HandoffRun,error:unknown) {
    this.db.transaction(()=>{
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='ready' AND version='pending'").run(run.id);
      this.store.transition(this.event(run,'fast_fix_rejected'),{reason:error instanceof Error?error.message:'Неполная правка плана.'});
    }).immediate();
  }
  async advance(run:HandoffRun,c:Context) {
    const m=this.artifact<Manifest>(run,'plan',run.planVersion!)!;
    const p=this.artifact<Pending>(run,'ready','pending');
    if(!p) {
      if(c.settings.control==='manual')return;
      const text=formattedPlan(m.documents[0].text);
      if(text===null){this.launch(run,c,m,'formatter','');return;}
      if(text===m.documents[0].text){this.start(run,c,m);return;}
      this.put(run,'ready','pending',{role:'formatter',attemptId:'local',version:m.version,comment:'',after:[{...m.documents[0],text},...m.documents.slice(1)]});
      return;
    }
    if(p.version!==m.version)throw new Error('Действие относится к другой версии плана.');
    if(!p.after){
      const row=this.db.prepare('SELECT value FROM handoff_results WHERE attemptId=?').get(p.attemptId) as {value:string}|undefined;
      if(!row)return;
      if(p.role==='formatter')p.after=[{...m.documents[0],text:formattedPlan(m.documents[0].text,row.value)!},...m.documents.slice(1)];
      else {
        try {
          const docs=documentSchema.array().parse(reportBlock('handoff-documents',row.value));
          if(docs.length!==m.documents.length || m.documents.some((old,i)=>docs[i].path!==old.path ||
            (old.text.match(/^#{1,3} .+$/gm)??[]).some(h=>!docs[i].text.includes(h)))) throw new Error('Быстрая правка вернула неполный комплект.');
          p.after=docs;
        } catch (error) {
          this.rejectFix(run,error);
          return;
        }
      }
      this.put(run,'ready','pending',p);
    }
    let updated: Manifest;
    try { updated=await c.write(m,p.after); }
    catch (error) {
      if (p.role!=='fast_fix' || !(error instanceof Error) || !error.message.includes('Ошибка проверки предложенной редакции:')) throw error;
      this.rejectFix(run,error); return;
    }
    this.db.transaction(()=>{
      this.put(run,'plan',updated.version,updated);
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='ready' AND version='pending'").run(run.id);
      if(p.role==='formatter')this.start(run,c,updated);
      else this.store.transition(this.event(run,'fast_fix_saved'),{planVersion:updated.version,reason:null});
    }).immediate();
  }
}
