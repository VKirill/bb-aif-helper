import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseReplyGate } from './gate.ts';
import { GateLedger,type GateAttempt } from './handoff-gates.ts';
import { reportBlock } from './handoff-plan-model.ts';
import { checkCommands } from './handoff-settings.ts';
import type { ResultContext } from './handoff-results.ts';
import type { HandoffRun,GateResult } from './model.ts';

const finding=z.object({id:z.string().regex(/^[\w.-]{1,100}$/),section:z.enum(['critical','suggestion']),text:z.string().trim().min(1),
  files:z.array(z.string()),input:z.string(),expected:z.string(),actual:z.string(),impact:z.string(),evidence:z.string(),
  mandatory:z.boolean(),basisFiles:z.array(z.string())});
const draft=z.object({candidate:z.string(),round:z.number(),items:z.array(finding),observations:z.string().trim().min(1),
  resolved:z.array(z.object({id:z.string(),evidence:z.string().trim().min(1),basisFiles:z.array(z.string()).min(1)})).default([]),
  changes:z.array(z.object({file:z.string(),taskId:z.string(),reason:z.string().trim().min(1),behavior:z.boolean()})).default([])});
export type Finding=z.infer<typeof finding>;
type Role='review'|'tests'|'security';
export type Source={role:Role;attempt:string;thread:string;draft:z.infer<typeof draft>;gate:GateResult|null};
export type ReviewPacket={sources:Source[];items:Finding[];candidate:string;round:number;previous:string|null;files:string[];diff:string;base:string};
export function reviewSource(role:Role,a:GateAttempt,run:HandoffRun,files:string[],tasks:string[]):Source{
  const parsed=parseReplyGate(a.value??'');
  if(role!=='tests' && (parsed.error||parsed.warning||parsed.gate?.gate!==role))throw new Error('Нет действительного '+role+' gate: '+(parsed.error??parsed.warning??a.id));
  if(parsed.gate?.blockers.some(b=>b.id==='review-validation-failed'))throw new Error('Review ожидает технического результата валидации.');
  const result=draft.parse(reportBlock('handoff-review',role==='tests'?a.value??'':parsed.prose));
  if(result.candidate!==run.candidate||result.round!==run.reviewRound)throw new Error('Ответ относится к другой версии Review.');
  if(new Set(result.items.map(f=>f.id)).size!==result.items.length)throw new Error('Повторяющийся ID замечания.');
  if(parsed.gate?.blockers.some(b=>!result.items.some(f=>f.id===b.id))){
    throw new Error('Не хватает материалов по блокеру '+role+'.');
  }
  if(role==='review'&&files.some(f=>!result.changes.some(v=>v.file===f&&tasks.includes(v.taskId))))throw new Error('Не все изменения сопоставлены с задачей.');
  return {role,attempt:a.id,thread:a.threadId,gate:parsed.gate,draft:result};
}
export function reviewRoles(files:string[],behavior:boolean,tests:boolean,security:boolean):Role[]{
  const testChanges=files.some(f=>/(^|\/)(__tests__|tests?|spec)(\/|$)|[._-](test|spec)[._-]/i.test(f));
  return ['review',...(tests&&(behavior||testChanges)?['tests' as const]:[]),...(security?['security' as const]:[])];
}
const format='Перед итоговым gate верни блок handoff-review JSON {candidate,round,observations,changes,items}. changes: [{file,taskId,reason,behavior}] по каждому изменённому пути. items: [{id,section,text,files,input,expected,actual,impact,evidence,mandatory,basisFiles}]. section critical или suggestion. Для устранённых ранее замечаний передай resolved: [{id,evidence,basisFiles}] со стабильным ID из истории и конкретной проверкой на текущей версии. Для PASS верни suggested_next.command=null. Сохрани ID прежних замечаний. Перечисли все блокеры gate с их точными ID и материалами. Проверяющий тестов заканчивает блоком handoff-review.';
type Helper=(operation:'prepare'|'finish',value:unknown)=>Promise<unknown>;
type CommitOutcome={status:'not_required'|'not_applicable'|'no_changes'|'committed';sha:string|null};
export function savedCommitOutcome(task:{executionOwner?:string;autoQueueCommitStatus?:string|null;commitSha?:string|null}|null,git:boolean):CommitOutcome|null{
  if(task?.executionOwner!=='ai')return {status:'not_required',sha:null};
  const status=task.autoQueueCommitStatus;
  if(status==='committed'){
    if(!task.commitSha||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(task.commitSha))throw new Error('В сохранённом результате коммита отсутствует SHA.');
    return {status,sha:task.commitSha};
  }
  if(status==='not_applicable'||status==='no_changes')return {status,sha:null};
  if(status!=='pending')return {status:'not_required',sha:null};
  return git?null:{status:'not_applicable',sha:null};
}
type ReviewContext=ResultContext & {helper?:Helper;terminalCommit?(base:string,candidate:string):Promise<CommitOutcome>};
type Verdict='accepted'|'rework_requested'|'manual_review_required'|'incomplete';
export function reviewVerdict(reply:ReturnType<typeof handoffReviewReply>,items:Finding[],decisions:Decisions,round:number,limit:number):{decision:Verdict;reason:string}{
  const gate=reply.gate;
  if(reply.error||reply.warning||gate?.gate!=='review'||gate.blockers.some(b=>b.id==='review-validation-failed'))
    return {decision:'incomplete',reason:reply.error??reply.warning??'Требуется действительное заключение Review и валидатора.'};
  const missing=decisions.filter(d=>d.assessment==='UNCLEAR'&&items.some(i=>i.id===d.id&&i.mandatory));
  const open=gate.blockers.map(b=>b.id+' '+b.summary).concat(missing.map(d=>d.id+' '+d.reason));
  const reason=open.join(' · ') || (gate.status==='warn'?'Замечания Review сохранены.':'Review принят.');
  if(open.length || gate.status==='warn')return {decision:round<limit?'rework_requested':open.length?'manual_review_required':'accepted',reason};
  return {decision:'accepted',reason};
}
const preparedSchema=z.object({workflow_version:z.literal(3),task:z.object({prompt:z.string(),subagent_type:z.string()}).nullable(),review:z.object({items:z.array(finding)}).passthrough(),boundary_warning:z.string().nullable()}).passthrough();
const finishedSchema=z.object({output:z.string(),warnings:z.array(z.string()),counters:z.unknown(),review:z.object({items:z.array(finding)}).passthrough()}).passthrough();
// finishCheck emits its structured gate verbatim as the last fence. Keep the original reply as evidence.
export function handoffReviewReply(finished:{output:string;gate?:unknown}){
  let output=finished.output;
  const raw=finished.gate;
  if(raw && typeof raw==='object' && 'gate' in raw && raw.gate==='review' && 'status' in raw && raw.status==='pass'
      && 'suggested_next' in raw && raw.suggested_next && typeof raw.suggested_next==='object'
      && 'command' in raw.suggested_next && typeof raw.suggested_next.command==='string'){
    const fence=(value:unknown)=>'```aif-gate-result\n'+JSON.stringify(value,null,2)+'\n```';
    const original=fence(raw);
    if(output.endsWith(original))output=output.slice(0,-original.length)+fence({...raw,suggested_next:{...raw.suggested_next,command:null}});
  }
  const {gate,error,warning}=parseReplyGate(output);
  return {output,gate,error,warning};
}
const validation=z.array(z.object({id:z.string(),verdict:z.enum(['keep','modify','drop']),assessment:z.enum(['REAL','NOT_REAL','UNCLEAR']),
  reason:z.string().trim().min(1),evidence:z.string().trim().min(1),modified:z.string().optional(),severity:z.enum(['critical','suggestion','unchanged']),
  basisFiles:z.array(z.string()).min(1)}));
type Decisions=z.infer<typeof validation>;
export function validatorText(items:Finding[],values:unknown){
  const decisions=validation.parse(values);
  if(decisions.length!==items.length||new Set(decisions.map(d=>d.id)).size!==items.length)throw new Error('Валидатор вернул неполный пакет.');
  const lines=items.map((item,i)=>{
    const d=decisions.find(d=>d.id===item.id);
    if(!d||(d.verdict==='modify'&&!d.modified?.trim())||(d.verdict==='drop'&&d.assessment==='REAL')||(d.verdict!=='drop'&&d.assessment==='NOT_REAL'))throw new Error('Несогласованный вердикт '+item.id);
    for(const field of [d.reason,d.evidence,d.modified??''])if(/^[#]{3} Item |^(?:Verdict|Severity|Reason|Modified-text):/m.test(field))throw new Error('Неверные границы позиции '+item.id);
    return ['### Item '+(i+1)+' (section: '+item.section+')','Verdict: '+d.verdict,'Severity: '+d.severity,'Reason: '+d.reason.replace(/\s+/g,' ')+' '+d.evidence.replace(/\s+/g,' '),
      ...(d.verdict==='modify'?['Modified-text: '+d.modified]:[])].join('\n');
  });
  return {decisions,text:lines.join('\n\n')};
}
export class HandoffReview extends GateLedger{
  async collect(run:HandoffRun,c:ResultContext):Promise<ReviewPacket|null>{
    if(this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND role IN ('review','tests','security','check') AND state IN ('reserved','sent','uncertain')").get(run.id))return null;
    const {m,delta,base}=await this.material(run,c);
    const verifier=this.attempt(run,'verify',run.verifyRound);
    if(!verifier?.value||this.read<{decision:string}>(run,'verify',verifier.id)?.decision!=='review')throw new Error('Нет принятого Verify для текущего кандидата.');
    const current=this.attempt(run,'review',run.reviewRound);
    const cached=current&&this.read<ReviewPacket>(run,'review_packet',current.id);
    if(cached?.candidate===run.candidate)return cached;
    const previous=this.read<{candidate:string;round:number}>(run,'review','previous');
    const history=this.db.prepare("SELECT version,value FROM handoff_versions WHERE runId=? AND kind='finding' ORDER BY rowid").all(run.id);
    const reports=this.db.prepare("SELECT a.taskId,a.threadId,r.value FROM handoff_attempts a JOIN handoff_results r ON r.attemptId=a.id WHERE a.runId=? AND a.role='coder' ORDER BY a.rowid").all(run.id);
    const taskIds=m.tasks.map(t=>String(t.id));
    const sources:Source[]=[];
    for(const role of ['review','tests','security'] as const){
      const behavior=sources[0]?.draft.changes.some(f=>f.behavior)??false;
      if(!reviewRoles(delta.files,behavior,c.settings.tests,c.settings.security).includes(role))continue;
      const attempt=this.attempt(run,role,run.reviewRound);
      if(!attempt){
        const selection=role==='review'?c.settings.reviewer:role==='tests'?c.settings.testsModel:c.settings.securityModel;
        if(!selection)throw new Error('Не выбрана модель '+role+'.');
        const instructions={review:checkCommands(c.settings).review+' в режиме подготовки черновика. Передай черновик координатору до prepare/dispatch/finish; все дополнительные роли координирует Handoff. Обоснуй связь каждого изменения с Task.',
          tests:'Проверь качество тестов. Укажи защищаемое поведение, реальные ошибки, прежнее покрытие, ослабленные assertions, лишние mock и пробелы. Сопоставь результаты существующей проверки до и после изменения по материалам.',
          security:'Выполни статический защитный обзор $aif-security-checklist по текущему коду и diff. '+(c.settings.git?'Используй доступные свидетельства проекта.':'Git выключен. Пропусти scripts/audit.sh и все команды Git; проверка отслеживания .env неприменима. Проверь остальные применимые критерии по снимку.')};
        const message=[instructions[role],'Работай только на чтение. Не запускай дочерние роли.',
          'Запрос: '+run.request,'Ссылки на контекст: '+JSON.stringify(run.contextRefs),'Бриф: '+JSON.stringify(c.brief),'План: '+m.entry+' '+m.version,
          'Задачи: '+JSON.stringify(m.tasks),'Критерии: '+m.verification,'Авторские отчёты: '+JSON.stringify(reports),
          'Verify '+verifier.threadId+': '+verifier.value,'Снимки: '+base+' → '+run.candidate+' · Review '+run.reviewRound,
          'Полная разница:',delta.diff,'Прежние замечания: '+JSON.stringify(history),
          ...(previous?['После Review '+previous.round+':',(await c.diff(previous.candidate,run.candidate!)).diff]:[]),
          ...sources.map(s=>s.role+': '+JSON.stringify(s.draft)),format].join('\n');
        this.move(run,'start_'+role,String(run.reviewRound),{reason:null},{role,taskId:run.taskId,round:run.reviewRound,selection,message,resume:'never'});return null;
      }
      if(attempt.state!=='completed')return null;
      sources.push(reviewSource(role,attempt,run,delta.files,taskIds));
    }
    await this.material(run,c);
    const items=sources.flatMap(source=>source.draft.items.map(f=>({...f,id:source.role+'.'+f.id})));
    const packet:ReviewPacket={sources,items,base,candidate:run.candidate!,round:run.reviewRound,previous:previous?.candidate??null,diff:delta.diff,files:delta.files};
    this.save(run,'review_packet',sources[0].attempt,packet);
    return packet;
  }
  async validate(run:HandoffRun,c:ReviewContext,packet:ReviewPacket){
    await this.material(run,c);
    const key=packet.sources[0].attempt;
    const saved=this.read<{finished:z.infer<typeof finishedSchema>;decisions:Decisions;items:Finding[];candidate:string}>(run,'review_finish',key);
    if(saved?.candidate===run.candidate){
      const bbReply=handoffReviewReply(saved.finished);
      if(!('bbReply' in saved))this.save(run,'review_finish',key,{...saved,bbReply});
      return {...saved,bbReply};
    }
    if(!c.helper)throw new Error('Недоступен штатный helper Review.');
    let prepared=this.read<z.infer<typeof preparedSchema>>(run,'review_prepared',key);
    const marked=(f:Finding)=>/\(confidence: (?:low|medium)\)\s*$/.test(f.text);
    if(!prepared){
      const items=[...packet.items];
      const prior=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='finding' ORDER BY rowid DESC").all(run.id) as {value:string}[];
      const seen=new Set(items.map(f=>f.id));
      for(const row of prior){
        const old=JSON.parse(row.value) as {finding:Finding;candidate:string;decision:Decisions[number]|null};
        if(seen.has(old.finding.id))continue;
        seen.add(old.finding.id);
        if(old.candidate===packet.candidate)continue;
        const closed=packet.sources.flatMap(s=>s.draft.resolved.filter(v=>v.id.startsWith(s.role+'.'))).find(v=>v.id===old.finding.id);
        if(closed){
          this.save(run,'finding',key+'/'+old.finding.id,{finding:old.finding,candidate:packet.candidate,round:packet.round,decision:{
            id:closed.id,assessment:'NOT_REAL',verdict:'drop',severity:'unchanged',reason:'Устранено в текущем кандидате.',evidence:closed.evidence,basisFiles:closed.basisFiles}});
          continue;
        }
        if(old.decision?.assessment!=='NOT_REAL'){
          items.push(old.decision?.assessment==='UNCLEAR'&&old.finding.mandatory?{...old.finding,section:'critical'}:old.finding);
          continue;
        }
        const changed=(await c.diff(old.candidate,packet.candidate)).files;
        if(old.decision?.assessment==='NOT_REAL' && old.decision.basisFiles.some(f=>changed.includes(f)))
          items.push({...old.finding,text:old.finding.text+' (confidence: low)'});
      }
      const sha=createHash('sha256').update(packet.diff).digest('hex');
      prepared=preparedSchema.parse(await c.helper('prepare',{review:{items,reviewed_files:packet.files,
        uncertainty:packet.sources.some(s=>s.gate?.status==='warn'&&!s.draft.items.length)},diff:packet.diff,
        source:{mode:'snapshot',base:packet.base,candidate:packet.candidate,files:packet.files,diff:{sha256:sha,bytes:Buffer.byteLength(packet.diff)}},
        project_context:run.request+'\n'+JSON.stringify(c.brief),validator:{available:false,read_only_enforced:false},lenses:c.settings.coupling?['coupling']:[]}));
      this.save(run,'review_prepared',key,prepared);
    }
    const items=prepared.review.items;
    const wants=c.settings.check||items.some(marked);
    let result:{outcome:string;text?:string}|null=null,decisions:Decisions=[];
    if(wants && prepared.task){
      if(!c.settings.check)result={outcome:'validator tool boundary not enforced by this runtime'};
      else {
        const a=this.attempt(run,'check',run.reviewRound);
        if(!a){
          if(!c.settings.checkModel)throw new Error('Не выбрана модель перепроверки.');
          const message=[prepared.task.prompt,'Единый пакет Handoff '+packet.candidate+' · круг '+packet.round,
            'Сопоставление Item и ID: '+JSON.stringify(items.map((f,i)=>({item:i+1,...f}))),
            'Проверь достижимость чтением кода, вызывающей стороны и guards. Для каждого ID явно укажи REAL, NOT_REAL или UNCLEAR, причину, проверяемое свидетельство и пути основания.',
            'Верни terminal handoff-validation JSON {candidate,round,decisions}. decisions: [{id,verdict,assessment,severity,reason,evidence,modified,basisFiles}]. verdict keep/modify/drop, severity unchanged/critical/suggestion. Поле modified требуется для modify.'].join('\n');
          this.move(run,'start_check',key,{reason:null},{role:'check',taskId:run.taskId,selection:c.settings.checkModel,round:run.reviewRound,message});
          return null;
        }
        if(a.state!=='completed')return null;
        const validated=z.object({candidate:z.literal(packet.candidate),round:z.literal(packet.round),decisions:validation}).parse(reportBlock('handoff-validation',a.value??''));
        const native=validatorText(items,validated.decisions);decisions=native.decisions;result={outcome:'success',text:native.text};
      }
    }
    const finished=finishedSchema.parse(await c.helper('finish',{prepared:wants?prepared:{...prepared,task:null},result}));
    const bbReply=handoffReviewReply(finished);
    await this.material(run,c);
    this.db.transaction(()=>{
      this.save(run,'review_finish',key,{finished,decisions,items,bbReply,candidate:packet.candidate});
      for(const f of items)this.save(run,'finding',key+'/'+f.id,{finding:f,candidate:packet.candidate,round:packet.round,decision:decisions.find(d=>d.id===f.id)??null});
    }).immediate();
    return {finished,decisions,items,bbReply};
  }
  async owner(run:HandoffRun,c:ReviewContext,action:'approve_done'|'request_changes'|'restart',comment:string,reactivate?:()=>void){
    if(action==='approve_done' && run.phase==='done'){
      this.move(run,'approve_done','Подтверждение владельца.',{phase:'verified'});return;
    }
    const manual=this.read(run,'manual',String(run.revision));
    if(!comment.trim() || !(action==='request_changes'&&run.phase==='done'||action==='restart'&&manual))throw new Error('Для возврата нужно актуальное состояние и описание исправления.');
    const m=await c.read();
    const current=await c.capture(m);
    const terminal=this.read<{postCandidate?:string}>(run,'terminal',run.candidate!);
    if(m.version!==run.planVersion||current!==(terminal?.postCandidate??run.candidate))throw new Error('Кандидат изменился после проверки.');
    this.db.transaction(()=>{
      if(run.phase==='done'){this.store.reclaim(run);reactivate?.();}
      this.fix({...run,candidate:current},c,m,'owner',comment);
    }).immediate();
  }

  private async finishAccepted(run:HandoffRun,c:ReviewContext,intent:{base:string;candidate:string;key:string;reason:string;warnings:string[];sources:string[]}){
    if(!c.terminalCommit)throw new Error('Ожидается проверка условия локального коммита.');
    const m=await c.read();
    if(m.version!==run.planVersion)throw new Error('План изменился после Review.');
    const commit=await c.terminalCommit(intent.base,intent.candidate);
    const postCandidate=await c.capture(m);
    if(postCandidate!==intent.candidate && (commit.status!=='committed'||(await c.diff(intent.candidate,postCandidate)).files.length))throw new Error('Кандидат изменился после Review.');
    this.db.transaction(()=>{
      this.save(run,'terminal',intent.candidate,{...intent,decision:'accepted',commit,postCandidate,plan:run.planVersion,acceptedPlan:run.acceptedVersion,
        verify:this.attempt(run,'verify',run.verifyRound)?.id,review:intent.key});
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='accepting' AND version=?").run(run.id,intent.candidate);
      this.move(run,'accepted',intent.key,{phase:'done',reason:intent.reason});
    }).immediate();
  }
  async advance(run:HandoffRun,c:ReviewContext){
    if(this.read(run,'manual',String(run.revision)))return;
    const intent=this.read<Parameters<HandoffReview['finishAccepted']>[2]>(run,'accepting',run.candidate!);
    if(intent){await this.finishAccepted(run,c,intent);return;}
    const packet=await this.collect(run,c);
    if(!packet)return;
    const result=await this.validate(run,c,packet);
    if(!result)return;
    const verdict=reviewVerdict(result.bbReply,result.items,result.decisions,run.reviewRound,run.reviewLimit);
    const key=packet.sources[0].attempt;
    const m=await c.read();
    if(m.version!==run.planVersion||await c.capture(m)!==packet.candidate)throw new Error('Версия изменилась во время Review.');
    if(verdict.decision==='incomplete')throw new Error(verdict.reason);
    if(verdict.decision==='accepted'){
      const intent={base:packet.base,candidate:packet.candidate,key,reason:verdict.reason,sources:packet.sources.map(s=>s.attempt),
        warnings:[...result.finished.warnings,...result.finished.review.items.map(f=>f.id+' '+f.text)]};
      this.save(run,'accepting',packet.candidate,intent);
      await this.finishAccepted(run,c,intent);
      return;
    }
    this.db.transaction(()=>{
      this.save(run,'review','previous',{round:packet.round,candidate:packet.candidate});
      if(verdict.decision==='manual_review_required'){
        const next=this.move(run,verdict.decision,key,{reason:verdict.reason});
        this.save(next,'manual',String(next.revision),{reason:verdict.reason,attempt:key});return;
      }
      this.fix(run,c,m,'review',[verdict.reason,result.finished.output,JSON.stringify(packet.sources),JSON.stringify(result.decisions)].join('\n'));
    }).immediate();
  }
}
