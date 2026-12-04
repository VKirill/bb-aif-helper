import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseReplyGate } from './gate.ts';
import { briefSchema,reportBlock,type Manifest } from './handoff-plan-model.ts';
import { taskCommands,type ResultContext } from './handoff-results.ts';
import { checkCommands } from './handoff-settings.ts';
import type { HandoffRun } from './model.ts';
import type { AttemptSpec,HandoffStore } from './handoff-store.ts';

export type GateAttempt = {id:string;state:string;threadId:string;turnId:string;value:string|null;requested:string;reportedModel:string|null;role:string};
type Fact={seq:number;command:string;output:string;exit:number};
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const criterion=z.object({id:z.string(),action:z.string().min(1),observation:z.string().trim().min(1),outcome:z.enum(['pass','defect','missing'])});
const evidence=z.object({candidate:z.string(),plan:z.string(),criteria:z.array(criterion)});
export const shellArg=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
function documentCommand(m:Manifest){
  return 'sha256sum -- '+m.documents.map(d=>shellArg(d.path)).join(' ');
}
const exact=(actual:string,cmd:string)=>actual===cmd||['/bin/bash -lc ','/bin/sh -c '].some(prefix=>actual===prefix+shellArg(cmd)||actual===prefix+cmd);
export function verifyCriteria(m:Manifest,brief:unknown){
  const checks=taskCommands({detail:m.verification} as Manifest['tasks'][number]);
  return [...briefSchema.parse(brief).criteria.map((description,i)=>({id:'B'+(i+1),description,command:null as string|null})),
    ...m.tasks.filter(t=>t.kind==='code').map(t=>({id:'T'+t.id,description:t.detail,command:null})),
    {id:'plan',description:m.verification,command:null},
    ...checks.map((command,i)=>({id:'C'+(i+1),description:command,command}))];
}
export function verifyOutcome(text:string,attempt:Pick<GateAttempt,'id'>,run:HandoffRun,m:Manifest,criteria:ReturnType<typeof verifyCriteria>,facts:Fact[]){
  const parsed=parseReplyGate(text);
  const retry=(reason:string)=>({decision:run.verifyRound>=run.verifyLimit?'manual':'retry',reason} as const);
  if(parsed.error||parsed.warning||parsed.gate?.gate!=='verify')return retry(parsed.error??parsed.warning??'Нет итогового Verify gate.');
  let report:z.infer<typeof evidence>;
  try{report=evidence.parse(reportBlock('handoff-verify',parsed.prose));}catch{return retry('Отсутствуют свидетельства Verify '+attempt.id);}
  if(report.plan!==m.version||report.candidate!==run.candidate)return retry('Verify проверял другую редакцию.');
  const docs=facts.find(f=>exact(f.command,documentCommand(m))&&f.exit===0);
  if(!docs||!m.documents.every(d=>docs.output.split(/\r?\n/).includes(hash(d.text)+'  '+d.path)))return retry('Нет подтверждения чтения всех документов Run.');
  const observed=criteria.map(c=>{
    const found=report.criteria.filter(r=>r.id===c.id);
    if(found.length!==1)return null;
    const r=found[0],fact=facts.find(f=>exact(f.command,r.action)&&(!c.command||exact(f.command,c.command)));
    if(!fact||r.outcome==='missing'||(r.outcome==='pass'&&fact.exit!==0))return null;
    return {id:c.id,...{fact:fact.seq,observation:r.observation,outcome:r.outcome}};
  });
  const defects=observed.filter(r=>r?.outcome==='defect');
  const incomplete=criteria.filter((_,i)=>!observed[i]).map(c=>c.id);
  if(incomplete.length&&!defects.length)return retry('Нет результата обязательных критериев: '+incomplete.join(', '));
  const last=run.verifyRound>=run.verifyLimit;
  if(defects.length||parsed.gate.blocking)return {decision:last?'manual':'fix',reason:JSON.stringify([...defects,...parsed.gate.blockers])};
  if(parsed.gate.status==='warn'&&!last)return {decision:'fix',reason:parsed.prose};
  return {decision:'review',reason:parsed.gate.status==='warn'?parsed.prose:null,evidence:observed};
}
export class GateLedger {
  constructor(readonly store:HandoffStore){}
  get db(){return this.store.db;}
  read<T>(run:HandoffRun,kind:string,key:string){
    const row=this.db.prepare('SELECT value FROM handoff_versions WHERE runId=? AND kind=? AND version=?').get(run.id,kind,key) as {value:string}|undefined;
    return row?JSON.parse(row.value) as T:null;
  }
  save(run:HandoffRun,kind:string,key:string,value:unknown){
    this.db.prepare('INSERT OR REPLACE INTO handoff_versions VALUES (?,?,?,?)').run(run.id,kind,key,JSON.stringify(value));
  }
  move(run:HandoffRun,decision:string,basis:string,changes:Parameters<HandoffStore['transition']>[1],effect?:AttemptSpec){
    return this.store.transition({runId:run.id,phase:run.phase,revision:run.revision,eventId:decision+'-'+run.revision,decision,basis},changes,effect);
  }
  attempt(run:HandoffRun,role:string,round:number){
    return this.db.prepare(`SELECT a.*,r.value FROM handoff_attempts a LEFT JOIN handoff_results r ON r.attemptId=a.id WHERE a.runId=? AND a.candidate=? AND a.planVersion=? AND a.role=? AND a.round=? AND a.rowid>COALESCE((SELECT MAX(c.rowid) FROM handoff_attempts c WHERE c.runId=a.runId AND c.role='coder'),0) ORDER BY a.rowid DESC LIMIT 1`)
      .get(run.id,run.candidate,run.planVersion,role,round) as GateAttempt|undefined;
  }
  async commitProof(run:HandoffRun,bb:BbPluginApi){
    const rows=this.db.prepare("SELECT a.threadId,a.turnId,v.value FROM handoff_attempts a JOIN handoff_versions v ON v.runId=a.runId AND v.kind='task_result' AND v.version=a.id WHERE a.runId=? AND a.role='coder' AND a.state='completed' ORDER BY a.rowid").all(run.id) as {threadId:string;turnId:string;value:string}[];
    const proof:({transfer:string}|{diff:string})[]=[];
    for(const row of rows){
      const receipt=JSON.parse(row.value);
      if(receipt.applied&&receipt.patch){proof.push({transfer:receipt.patch});continue;}
      let cursor=0,diff='';
      for(;;){
        const events=await bb.sdk.threads.events.list({threadId:row.threadId,types:['turn/diff/updated'],order:'asc',afterSeq:String(cursor),limit:'100'});
        for(const e of events)if(e.type==='turn/diff/updated'&&e.scope.kind==='turn'&&e.scope.turnId===row.turnId)diff=e.data.diff??'';
        if(events.length<100)break;
        const next=events.at(-1)!.seq;if(next<=cursor)throw new Error('Неполный журнал изменений кодера.');cursor=next;
      }
      if(diff)proof.push({diff});
    }
    return proof;
  }
  async material(run:HandoffRun,c:ResultContext){
    const m=await c.read();
    if(m.version!==run.planVersion||await c.capture(m)!==run.candidate)throw new Error('План или файлы кандидата изменились после проверки.');
    const base=this.read<string>(run,'execution','base');
    if(!base||!run.candidate)throw new Error('Нет сохранённого снимка Run.');
    return {m,delta:await c.diff(base,run.candidate),base};
  }
  fix(run:HandoffRun,c:ResultContext,m:Manifest,source:'verify'|'review'|'owner',reason:string){
    const task=m.tasks.find(t=>String(t.id)===run.taskId);
    const coder=c.settings.coder;
    if(!task||!coder)throw new Error('Нет задачи или модели для исправления.');
    this.db.transaction(()=>{
      this.save(run,'execution','rework',{source,candidate:run.candidate,reason,verify:source==='owner'?0:run.verifyRound,review:source==='owner'?0:run.reviewRound});
      const history=this.db.prepare('SELECT id,role,round,threadId FROM handoff_attempts WHERE runId=?').all(run.id);
      this.move(run,'request_rework',reason,{phase:'implementing',reason:null,...(source==='owner'?{candidate:run.candidate,reviewRound:0,verifyRound:0}:{})},{role:'coder',taskId:run.taskId,round:run.revision,selection:coder,resume:source==='verify'?'resume_if_available':'never',
        message:['Исправь только Task '+task.id+' по правилам $aif-implement. Последнее поручение действует при закрытом checklist. Без FIX_PLAN, смены ветки, коммита, изменения плана или выдачи другим агентам.',
          'Запрос: '+run.request,'Ссылки на вложения: '+JSON.stringify(run.contextRefs),'Бриф: '+JSON.stringify(c.brief),'План: '+m.entry+' '+run.acceptedVersion,task.detail,'Кандидат: '+run.candidate,
          'Предыдущие попытки: '+JSON.stringify(history),'Замечания и наблюдаемое поведение:',reason,'Исправь и проверь. Перечисли исправленные и оставшиеся ID с причинами.'].join('\n')});
    }).immediate();
  }
}
export class HandoffVerify extends GateLedger {
  constructor(store:HandoffStore,private bb:BbPluginApi){super(store);}
  private async facts(a:GateAttempt,root:string){
    const facts:Fact[]=[];
    let cursor=0;
    for(;;){
      const rows=await this.bb.sdk.threads.events.list({threadId:a.threadId,afterSeq:String(cursor),types:['item/completed'],order:'asc',limit:'100'});
      for(const row of rows){
        if(row.type!=='item/completed'||row.scope.kind!=='turn'||row.scope.turnId!==a.turnId)continue;
        const i=row.data.item;
        if(i.type==='commandExecution'&&i.cwd===root&&!i.approvalStatus&&typeof i.exitCode==='number')
          facts.push({seq:row.seq,command:i.command,output:i.aggregatedOutput??'',exit:i.exitCode});
      }
      if(rows.length<100)return facts;
      const next=rows.at(-1)!.seq;if(next<=cursor)throw new Error('Неполный журнал Verify.');cursor=next;
    }
  }
  async advance(run:HandoffRun,c:ResultContext){
    if(this.read(run,'manual',String(run.revision)))return;
    const a=this.attempt(run,'verify',run.verifyRound);
    if(a&&!['completed','failed'].includes(a.state))return;
    const {m,delta}=await this.material(run,c);
    const criteria=verifyCriteria(m,c.brief);
    if(!a){
      if(!c.settings.verifier)throw new Error('Не выбрана модель Verify.');
      const message=[checkCommands(c.settings).verify,'Независимо проверь сохранённый план до штатного выбора по ветке. Рабочая папка '+c.root,
        'План '+m.entry+' · принят '+run.acceptedVersion+' · прогресс '+m.version,'Документы: '+m.documents.map(d=>d.path).join(', '),
        'Прочитай эти файлы и выполни в указанной папке отдельной командой:',documentCommand(m),
        'Кандидат '+run.candidate,'CHANGED_FILES='+JSON.stringify(delta.files),'Существующие пути для lint: '+JSON.stringify(delta.files.filter(f=>!delta.deleted?.includes(f))),
        c.settings.git?'Учитывай также staged, unstaged и новые файлы.':'Git выключен. Проверяй содержимое по указанному снимку без команд Git.',
        'Критерии: '+JSON.stringify(criteria),'Выполни команды и зафиксируй наблюдение по каждому ID. Перед terminal aif-gate-result помести JSON в блок handoff-verify с полями candidate, plan и criteria. Элемент criteria: {id,action,observation,outcome}. action — точная исполненная команда в журнале этого turn, outcome — pass, defect или missing.'].join('\n');
      this.move(run,'start_verify',String(run.verifyRound),{reason:null},{role:'verify',round:run.verifyRound,taskId:run.taskId,selection:c.settings.verifier,message});return;
    }
    const facts=a.state==='completed'?await this.facts(a,c.root):[];
    const result=verifyOutcome(a.value??'',a,run,m,criteria,facts);
    await this.material(run,c);
    this.db.transaction(()=>{
      this.save(run,'verify',a.id,{...result,attempt:a.id,candidate:run.candidate,plan:run.planVersion,requested:a.requested,reported:a.reportedModel,round:run.verifyRound});
      if(result.decision==='review')this.move(run,'verified_candidate',a.id,{phase:'review',reviewRound:Math.max(1,run.reviewRound),reason:result.reason});
      else if(result.decision==='fix')this.fix(run,c,m,'verify',result.reason+'\n'+a.value);
      else if(result.decision==='retry')this.move(run,'repeat_verify',a.id,{verifyRound:run.verifyRound+1,reason:result.reason});
      else {const next=this.move(run,'manual_review_required',a.id,{reason:result.reason});this.save(next,'manual',String(next.revision),{reason:result.reason});}
    }).immediate();
  }
}
