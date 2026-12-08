import type { Manifest } from './handoff-plan-model.ts';
import { documentSchema, reportBlock } from './handoff-plan-model.ts';
import type { HandoffRun } from './model.ts';
import { prepareGroup,reserveGroup,type GroupContext } from './handoff-execution.ts';
import { HandoffAttemptError, type HandoffStore } from './handoff-store.ts';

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
  const taskIndent=body.match(/^([ \t]*)[-*] \[[ xX]\] Task \d+:/m)?.[1];
  const converted=body.replace(plain,(line,marker:string,content:string)=>taskIndent===undefined
    || (marker.slice(0,-1)===taskIndent && /^Task \d+:/.test(content)) ? marker.replace(/\*$/, '-')+' [ ] '+content:line)
    .replace(/^([ \t]*)\* \[([ xX])\] (Task \d+:)/gm,'$1- [$2] $3');
  if (checked.test(body)) return before+converted+after;
  if (reply===undefined) return null;
  const stripped=reply.trim().replace(/^(\x60{3,})(?:md|markdown)?\s*\n([\s\S]*)\n\1$/,'$2');
  if (!stripped) throw new Error('Пустой ответ plan-checker.');
  const completed=body.match(/^[ \t]*[-*] \[[xX]\] .+$/gm) ?? [];
  if (checked.test(stripped) && normalize(stripped)===normalize(doc) && completed.every(line=>stripped.includes(line))) return stripped;
  return checked.test(converted)?before+converted+after:doc;
}

type Context = GroupContext & {read():Promise<Manifest>;write(m:Manifest,docs:Docs):Promise<Manifest>};
type Pending = { role:'fast_fix'|'formatter'; attemptId:string; version:string; comment:string; after?:Docs };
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
    const spec = role === 'formatter'
      ? 'Ensure the plan is a markdown checklist where actionable task items use "- [ ] Item" format. Keep headings, completed "- [x]" items, and non-actionable context intact. Return ONLY the full updated plan markdown, no explanations.'
      : 'Apply a targeted Markdown edit matching the owner comment. Return the full document set in a fenced `handoff-documents` JSON array `[{path, text}]`.';
    const message = [
      'HANDOFF_MODE: 1',
      `HANDOFF_TASK_ID: ${run.id}`,
      'Autonomous Handoff mode: true. Do not use tools, subagents, or modify files on disk.',
      spec,
      comment,
      role === 'formatter' ? m.documents[0].text : JSON.stringify(m.documents),
    ].filter(Boolean).join('\n');
    this.db.transaction(()=>{
      this.store.transition(this.event(run,role),{reason:null},{role,taskId:null,round:1,selection:c.settings.planner!,message});
      const a=this.db.prepare('SELECT id FROM handoff_attempts WHERE runId=? AND role=? ORDER BY rowid DESC LIMIT 1').get(run.id,role) as {id:string};
      this.put(run,'ready','pending',{role,version:m.version,attemptId:a.id,comment});
    }).immediate();
  }

  private async start(run:HandoffRun,c:Context,m:Manifest) {
    const current=await c.read();
    if(current.version!==m.version) throw new Error('План на диске изменился после утверждения. Перечитайте план перед запуском.');
    const group=await prepareGroup(this.store,run,current,c);
    reserveGroup(this.store,run,current,c,group,true);
  }
  async action(run:HandoffRun,c:Context,action:ReadyAction,comment:string) {
    if(run.phase!=='plan_ready'||run.stopping||c.settings.control!=='manual'||this.artifact(run,'ready','pending')) throw new Error('Ручное действие сейчас недоступно.');
    const m=this.artifact<Manifest>(run,'plan',run.planVersion!)!;
    if(action==='start_implementation'){await this.start(run,c,m);return;}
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
      if(text===m.documents[0].text){await this.start(run,c,m);return;}
      this.put(run,'ready','pending',{role:'formatter',attemptId:'local',version:m.version,comment:'',after:[{...m.documents[0],text},...m.documents.slice(1)]});
      return;
    }
    if(p.version!==m.version)throw new Error('Действие относится к другой версии плана.');
    if(!p.after){
      if(p.attemptId!=='local'){
        const att=this.db.prepare('SELECT state,reason FROM handoff_attempts WHERE id=?').get(p.attemptId) as {state:string;reason:string|null}|undefined;
        if(!att || att.state==='cancelled'){
          this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='ready' AND version='pending'").run(run.id);
          return;
        }
        if(att.state==='failed')throw new HandoffAttemptError(p.attemptId,att.reason ?? 'Попытка правки плана не завершилась.');
      }
      const row=this.db.prepare('SELECT value FROM handoff_results WHERE attemptId=?').get(p.attemptId) as {value:string}|undefined;
      if(!row)return;
      if(p.role==='formatter'){
        let formatted: string | null;
        try { formatted=formattedPlan(m.documents[0].text,row.value); }
        catch (error) { throw new HandoffAttemptError(p.attemptId,error); }
        if(!formatted)throw new HandoffAttemptError(p.attemptId,'Форматтер не вернул корректный чеклист плана.');
        p.after=[{...m.documents[0],text:formatted},...m.documents.slice(1)];
      } else {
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
      if (p.role==='formatter' && p.attemptId!=='local') {
        const { after: _discard, ...pendingWithoutAfter } = p;
        this.put(run,'ready','pending',pendingWithoutAfter);
        throw new HandoffAttemptError(p.attemptId,error);
      }
      if (p.role!=='fast_fix' || !(error instanceof Error) || !error.message.includes('Ошибка проверки предложенной редакции:')) throw error;
      this.rejectFix(run,error); return;
    }
    const group=p.role==='formatter'?await prepareGroup(this.store,run,updated,c):null;
    this.db.transaction(()=>{
      this.put(run,'plan',updated.version,updated);
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='ready' AND version='pending'").run(run.id);
      if(group)reserveGroup(this.store,run,updated,c,group,true);
      else this.store.transition(this.event(run,'fast_fix_saved'),{planVersion:updated.version,reason:null});
    }).immediate();
  }
}
