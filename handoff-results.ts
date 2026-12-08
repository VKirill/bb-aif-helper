import { HandoffAttemptError } from './handoff-store.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { type Group, type GroupContext, type Task,prepareGroup,reserveGroup,waivedTasks } from './handoff-execution.ts';
import type { HandoffStore } from './handoff-store.ts';
import type { HandoffRun } from './model.ts';
import type { Manifest } from './handoff-plan-model.ts';
import { checkCommandsInMarkdown, checksByPhase, matchCommandEvidence, matchesCheckCommand, sameWorkspaceDir, splitChainedCheckCommands, splitPostPushChecks, taskCheckCommands, unwrapShellCommand } from './handoff-commands.ts';
import {gateFacts,verifyCriteria,verifyOutcome,type GateAttempt} from './handoff-gates.ts';
import { handoffWorkerHeader, selectFixModel, skillPrefix } from './handoff-settings.ts';
import { compactReviewDiff, diffStatSummary, reviewVerdict, type ReviewPacket, type SavedReview } from './handoff-review.ts';

type Attempt={rowid:number;id:string;state:string;threadId:string;turnId:string;environmentId:string;taskId:string;role:string};
type Evidence={seq:number;command:string;cwd:string;exitCode:number;outputRef:string;report:{file:string;hash:string}|null};
export type Rework={source:'verify'|'review'|'owner';candidate:string;reason:string;verify:number;review:number;taskIds?:number[]};
type CoordinatorReceipt={result:string;candidate:string;planVersion:string;waived:boolean};
type Receipt={startSnapshot?:string;patch?:string;applied?:boolean;checked?:Evidence[];writeIntent?:boolean;candidate?:string;inCheckoutFix?:boolean;allowNoChanges?:boolean};
const CODE_AUTHORING_TITLE_RE=/(?:^|[\s(:—–-])(?:add|create|write|implement|build|update|edit|modify|refactor|fix|migrate|move|rename|remove|delete|extract|introduce|port|wire|enable|support|добав\p{L}*|созда\p{L}*|напис\p{L}*|напиш\p{L}*|реализ\p{L}*|обнов\p{L}*|измен\p{L}*|исправ\p{L}*|перенес\p{L}*|удал\p{L}*|вынес\p{L}*|внедр\p{L}*|подключ\p{L}*|перевед\p{L}*|перестро\p{L}*|доработ\p{L}*|покры\p{L}*|покро\p{L}*)(?=$|[\s):.,—–-])/iu;
const READ_ONLY_VERIFICATION_TASK_RE=/\bread-only\b|verification[\s_-]*only|только\s+проверк|сквозн\p{L}*\s+проверк|сравнен\p{L}*\s+с\s+эталон|(?:^|[\s(:—–-])(?:run|execute|verify|re-?run|check|прогн\p{L}*|запуст\p{L}*|провест\p{L}*|выполн\p{L}*|провер\p{L}*)\s+(?:the\s+)?(?:existing\s+|существующ\p{L}*\s+)?(?:smoke|e2e|end-to-end|golden|regression)\b/iu;
const SHELL_META_RE=/[|&;><`\n\r]|\$\(/;
const PURE_INSPECT_SEGMENT_RE=/^(?:git[ \t]+(?:status|diff|log|rev-parse)(?:[ \t]+[^\n]+)?|git[ \t]+branch(?:[ \t]+(?:--show-current|--list|-a|--all|-r|--remotes|-v|-vv))*|ls(?:[ \t]+[^\n]+)?|pwd)$/;
function isPureReadOnlyInspectSegment(segment:string):boolean{
  const trimmed=segment.trim();
  return Boolean(trimmed) && !SHELL_META_RE.test(trimmed) && PURE_INSPECT_SEGMENT_RE.test(trimmed);
}
export function isReadOnlyVerificationTask(t:Pick<Task,'title'|'detail'>):boolean{
  if(CODE_AUTHORING_TITLE_RE.test(t.title))return false;
  return READ_ONLY_VERIFICATION_TASK_RE.test(t.title+'\n'+t.detail);
}
type TaskFixRecord={attemptId:string;fixNo:number;tier:'L1'|'L2';model:string;failedCommand:string;exitCode:number;outputRef:string;summary:string};
type TaskFixHistory={planVersion:string;reworkCandidate:string|null;attempts:TaskFixRecord[]};
function compactFixSummary(text:string,maxChars=240):string{
  const oneLine=text.replace(/\s+/g,' ').trim();
  return oneLine.length<=maxChars?oneLine:oneLine.slice(0,maxChars-1)+'…';
}
export type ResultContext=GroupContext & {root:string;read():Promise<Manifest>;write(m:Manifest,docs:Manifest['documents']):Promise<Manifest>;
  capture(m:Manifest):Promise<string>; diff(base:string,candidate:string):Promise<{files:string[];deleted?:string[];diff:string}>;
  patch(worker:string,attempt:string,sha:string,m:Manifest):Promise<{id:string}>;
  report?(file:string):Promise<{file:string;hash:string}>;
  apply(id:string,recover:boolean):Promise<unknown>};
export function completedLedger(m:Manifest,id:number) {
  const d=m.documents[0];
  const section=/^## (?:Tasks|Задачи)\s*$/m.exec(d.text);
  if(!section)throw new Error('В принятом плане нет раздела Tasks.');
  const at=section.index+section[0].length;
  const rest=d.text.slice(at),end=rest.search(/^## /m);
  const ledger=end<0?rest:rest.slice(0,end);
  const line=new RegExp('^([ \\t]*- )\\[ \\]( Task '+id+':)','gm');
  if(Array.from(ledger.matchAll(line)).length!==1)throw new Error('Изменилась строка Task '+id+'.');
  return [{...d,text:d.text.slice(0,at)+ledger.replace(line,'$1[x]$2')+(end<0?'':rest.slice(end))},...m.documents.slice(1)];
}
export class HandoffResults {
  constructor(private store:HandoffStore,private bb:BbPluginApi){}
  private get db(){return this.store.db;}
  private artifact<T>(run:HandoffRun,kind:string,version:string){
    const row=this.db.prepare('SELECT value FROM handoff_versions WHERE runId=? AND kind=? AND version=?').get(run.id,kind,version) as {value:string}|undefined;
    return row?JSON.parse(row.value) as T:null;
  }
  private put(run:HandoffRun,kind:string,version:string,value:unknown){
    this.db.prepare('INSERT OR REPLACE INTO handoff_versions VALUES (?,?,?,?)').run(run.id,kind,version,JSON.stringify(value));
  }
  private event(run:HandoffRun,decision:string,basis:string){
    return {runId:run.id,phase:run.phase,revision:run.revision,eventId:decision+'-'+run.revision,decision,basis};
  }
  private async evidence(a:Attempt,root:string,commands:string[]):Promise<Evidence[]>{
    const recorded:{seq:number;command:string;exit:number}[]=[];
    let cursor=0;
    for(;;){
      const rows=await this.bb.sdk.threads.events.list({threadId:a.threadId,afterSeq:String(cursor),order:'asc',types:['item/completed'],limit:'100'});
      for(const row of rows){
        if(row.type!=='item/completed'||row.scope.kind!=='turn'||row.scope.turnId!==a.turnId)continue;
        const item=row.data.item;
        if(item.type!=='commandExecution'||(item.cwd&&!sameWorkspaceDir(item.cwd,root))||typeof item.exitCode!=='number'||item.approvalStatus||!['completed','failed'].includes(item.status))continue;
        recorded.push({seq:row.seq,command:item.command,exit:item.exitCode});
      }
      if(rows.length<100)break;
      const last=rows.at(-1)!.seq;if(last<=cursor)throw new Error('Некорректная страница команд BB.');cursor=last;
    }
    return commands.flatMap(command=>{
      const hit=matchCommandEvidence(recorded,command,root);
      return hit?[{seq:hit.seq,command,cwd:root,exitCode:hit.exit,outputRef:a.threadId+'#msg='+hit.seq,report:null}]:[];
    });
  }
  /** Reuse BB command execution evidence from a main-checkout coder turn when every required command exited 0 strictly after the coder's last mutation. */
  private async coderProvenEvidence(coder:Attempt,root:string,commands:string[]):Promise<Evidence[]|null>{
    if(!coder.threadId||!coder.turnId||!commands.length)return null;
    try {
      const recorded:{seq:number;command:string;exit:number}[]=[];
      let lastMutationSeq=0;
      let cursor=0;
      for(;;){
        const rows=await this.bb.sdk.threads.events.list({threadId:coder.threadId,afterSeq:String(cursor),order:'asc',types:['item/completed'],limit:'100'});
        for(const row of rows){
          if(row.type!=='item/completed'||row.scope.kind!=='turn'||row.scope.turnId!==coder.turnId)continue;
          const item=row.data.item;
          if(item.type==='fileChange'){
            lastMutationSeq=Math.max(lastMutationSeq,row.seq);
            continue;
          }
          if(item.type==='toolCall'){
            lastMutationSeq=Math.max(lastMutationSeq,row.seq);
            continue;
          }
          if(item.type!=='commandExecution'||typeof item.exitCode!=='number'||item.approvalStatus||!['completed','failed'].includes(item.status))continue;
          const exitCode=item.exitCode;
          const inRoot=!item.cwd||sameWorkspaceDir(item.cwd,root);
          const body=unwrapShellCommand(item.command,root);
          const segments=splitChainedCheckCommands(body)??[body];
          let hasRequired=false;
          let mayMutate=false;
          for(const seg of segments){
            const segRequired=inRoot && commands.some(cmd=>matchesCheckCommand(seg,cmd,root));
            if(segRequired){
              hasRequired=true;
            } else if(!isPureReadOnlyInspectSegment(seg)){
              mayMutate=true;
              break;
            }
          }
          if(!mayMutate && hasRequired){
            recorded.push({seq:row.seq,command:item.command,exit:exitCode});
          } else if(mayMutate){
            lastMutationSeq=Math.max(lastMutationSeq,row.seq);
          }
        }
        if(rows.length<100)break;
        const last=rows.at(-1)!.seq;if(last<=cursor)return null;cursor=last;
      }
      const postMutation=recorded.filter(r=>r.seq>lastMutationSeq);
      if(!postMutation.length)return null;
      const matched:Evidence[]=[];
      for(const command of commands){
        const hit=matchCommandEvidence(postMutation,command,root);
        if(!hit||hit.exit!==0)return null;
        matched.push({seq:hit.seq,command,cwd:root,exitCode:0,outputRef:coder.threadId+'#msg='+hit.seq,report:null});
      }
      return matched.length===commands.length?matched:null;
    } catch {
      return null;
    }
  }
  private coordinatorTask(run:HandoffRun) {
    if(run.phase!=='implementing'||run.stopping||this.artifact(run,'execution','rework'))return;
    const m=this.artifact<Manifest>(run,'plan',run.planVersion!);
    const group=this.artifact<Group>(run,'execution','group');
    if(!m||group?.ids.length!==1||String(group.ids[0])!==run.taskId)return;
    const task=m.tasks.find(t=>t.id===group.ids[0]&&!t.done&&t.kind!=='code');
    if(task&&!waivedTasks(this.store,run).has(task.id))return {m,task};
  }
  pendingCoordinatorTask(run:HandoffRun) {
    const pending=this.coordinatorTask(run);
    if(pending&&!this.artifact(run,'coordinator_result',String(pending.task.id)))return pending.task;
  }
  coordinatorNotes(run:HandoffRun) {
    const rows=this.db.prepare("SELECT version,value FROM handoff_versions WHERE runId=? AND kind='coordinator_result' ORDER BY rowid")
      .all(run.id) as {version:string;value:string}[];
    return rows.map(({version,value})=>{
      const receipt:CoordinatorReceipt=JSON.parse(value);
      return 'Task '+version+' · '+(receipt.waived?'Владелец продолжил без коммита':'Владелец подтвердил выполнение')
        +' · '+receipt.result+' · кандидат '+receipt.candidate;
    });
  }
  async confirmCoordinatorTask(run:HandoffRun,c:ResultContext,id:number,result:string,waived:boolean){
    const pending=this.coordinatorTask(run);
    if(!pending||pending.task.id!==id||this.artifact(run,'coordinator_result',String(id)))
      throw new Error('Task '+id+' больше не ожидает решения владельца.');
    if(waived && (pending.task.kind!=='commit'||c.settings.git))throw new Error('Отказ предусмотрен для коммита при выключенном Git.');
    if(!result.trim())throw new Error('Укажите результат или основание отказа.');
    if(this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND state IN ('sent','reserved','uncertain')").get(run.id))
      throw new Error('Ожидается завершение исполнителей.');
    const {m}=pending;
    if((await c.read()).version!==m.version)throw new Error('План изменился перед подтверждением Task '+id+'.');
    const receipt:CoordinatorReceipt={result:result.trim(),candidate:await c.capture(m),planVersion:m.version,waived};
    this.db.transaction(()=>{
      this.put(run,'coordinator_result',String(id),receipt);
      this.store.transition(this.event(run,'coordinator_confirmation',String(id)),{reason:'Сохранён результат владельца для Task '+id+'.'});
    }).immediate();
  }

  private async finishCoordinatorTask(run:HandoffRun,m:Manifest,t:Task,c:ResultContext,receipt:CoordinatorReceipt){
    if(receipt.planVersion!==m.version||await c.capture(m)!==receipt.candidate)throw new Error('План или кандидат изменился после подтверждения Task '+t.id+'.');
    if(receipt.waived && (await c.read()).version!==m.version)throw new Error('План изменился после подтверждения Task '+t.id+'.');
    const updated=receipt.waived?m:await c.write(m,completedLedger(m,t.id));
    this.db.transaction(()=>{
      this.put(run,'plan',updated.version,updated);
      this.db.prepare("UPDATE handoff_tasks SET value=json_set(value,'$.state',?,'$.result',?) WHERE runId=? AND taskId=?")
        .run(receipt.waived?'waived':'completed',receipt.result,run.id,String(t.id));
      this.store.transition(this.event(run,receipt.waived?'coordinator_waived':'coordinator_completed',String(t.id)),
        {planVersion:updated.version,candidate:receipt.candidate,reason:receipt.waived?'Владелец подтвердил продолжение без коммита Task '+t.id+'.':null});
    }).immediate();
  }

  async advance(run:HandoffRun,c:ResultContext){
    const m=this.artifact<Manifest>(run,'plan',run.planVersion!)!;
    const group=this.artifact<Group>(run,'execution','group');
    if(!group)throw new Error('Не найдена активная группа.');
    const attempts=this.db.prepare("SELECT rowid,* FROM handoff_attempts WHERE runId=? AND role IN ('coder','task_check') ORDER BY rowid DESC").all(run.id) as Attempt[];
    if(attempts.some(a=>['sent','reserved','uncertain'].includes(a.state)))return;
    const rework=this.artifact<Rework>(run,'execution','rework');
    if(rework){
      const task=m.tasks.find(t=>String(t.id)===run.taskId);
      const coder=attempts.find(a=>a.role==='coder' && a.taskId===run.taskId && a.state!=='cancelled');
      if(coder?.state==='failed')throw new HandoffAttemptError(coder.id,'Кодер не завершил исправление.');
      if(!task||coder?.state!=='completed')throw new Error('Ожидается отчёт кодера об исправлении.');
      await this.finish(run,m,task,coder,{...group,ids:[task.id],snapshot:rework.candidate},c,attempts,rework);return;
    }
    const waived=waivedTasks(this.store,run);
    for(const id of group.ids){
      const task=m.tasks.find(t=>t.id===id)!;
      if(task.done||waived.has(id))continue;
      if(task.kind!=='code'){
        const receipt=this.artifact<CoordinatorReceipt>(run,'coordinator_result',String(task.id));
        if(receipt)await this.finishCoordinatorTask(run,m,task,c,receipt);
        return;
      }
      const coder=attempts.find(a=>a.taskId===String(id)&&a.role==='coder');
      if(coder?.state==='failed'){
        const isSequentialFallback=!coder.turnId && !!this.artifact(run,'worker_copy',coder.id) && !!this.artifact(run,'execution','sequential');
        if(!isSequentialFallback)throw new HandoffAttemptError(coder.id,'Кодер не завершил задачу.');
        continue;
      }
      if(!coder||coder.state==='cancelled')continue;
      if(coder.state!=='completed')throw new Error('Не подтверждено завершение кодера '+id);
      const current=run.taskId===String(id)?run:this.store.transition(this.event(run,'select_task',String(id)),{taskId:String(id),reason:null});
      await this.finish(current,m,task,coder,group,c,attempts);return;
    }
    if(m.tasks.some(t=>!t.done&&!waived.has(t.id))){
      reserveGroup(this.store,run,m,c,await prepareGroup(this.store,run,m,c),false);return;
    }
    const candidate=await c.capture(m);
    if((await c.read()).version!==m.version || candidate!==(run.candidate??group.snapshot))throw new Error('План или кандидат изменился перед Verify.');
    const lastCode=attempts.find(a=>a.role==='coder'&&a.state==='completed'&&m.tasks.some(t=>String(t.id)===a.taskId&&t.done));
    this.store.transition(this.event(run,'verify_candidate',candidate),{phase:'verify',candidate,taskId:lastCode?.taskId??null,verifyRound:1,reason:null});
  }
  private async finish(run:HandoffRun,m:Manifest,t:Task,coder:Attempt,group:Group,c:ResultContext,attempts:Attempt[],rework?:Rework){
    const receipt=this.artifact<Receipt>(run,'task_result',coder.id)??{};
    receipt.startSnapshot??=group.snapshot;
    const record=()=>this.put(run,'task_result',coder.id,receipt);
    const current=receipt.writeIntent?m:await c.read();
    if(current.version!==m.version)throw new Error('Сохранённый комплект плана изменён вне Run.');
    const selected=rework?.taskIds??[t.id];
    const criteria=taskCheckCommands(current,current.tasks.filter(task=>selected.includes(task.id)));
    if(criteria.length!==selected.length)throw new Error('В сохранённом плане не найдены задачи для проверки.');
    const fallbackChecks=splitPostPushChecks(checkCommandsInMarkdown(checksByPhase(current.verification).verify,true)).local;
    const missing=criteria.find(criterion=>!criterion.commands.length);
    if(!receipt.checked&&missing&&!fallbackChecks.length)throw new Error('В плане отсутствует исполняемая команда проверки Task '+missing.task.id);
    const commands=[...new Set(criteria.flatMap(criterion=>criterion.commands.length?criterion.commands:fallbackChecks))];
    if(group.ids.length>1&&!receipt.applied&&coder.environmentId!==run.environmentId){
      const recover=!!receipt.patch;
      try {
        if(!receipt.patch){
          const env=await this.bb.sdk.environments.get({environmentId:coder.environmentId});
          if(!env.path||env.projectId!==run.projectId||env.hostId!==run.hostId)throw new Error('Недоступна рабочая копия Task '+t.id);
          receipt.patch=(await c.patch(env.path,coder.id,group.sha!,m)).id;record();
        }
        await c.apply(receipt.patch,recover);receipt.applied=true;record();
      } catch (error) {
        throw new HandoffAttemptError(coder.id, error, !!receipt.applied);
      }
    }
    if(!group.snapshot)throw new Error('Нет исходного снимка группы для проверки изменений.');
    if(!receipt.checked){
      if(!receipt.candidate){receipt.candidate=await c.capture(m);record();}
      const existingCheck=attempts.find(a=>a.role==='task_check'&&a.taskId===String(t.id)&&a.rowid>coder.rowid&&a.state!=='cancelled');
      const coderFacts=!existingCheck && coder.environmentId===run.environmentId
        ? await this.coderProvenEvidence(coder,c.root,commands)
        : null;
      const allowZeroDiff=Boolean(receipt.allowNoChanges)
        || Boolean(rework && receipt.candidate===rework.candidate && await this.warningOnly(run,m,c,rework))
        || (isReadOnlyVerificationTask(t) && (!rework || !!coderFacts));
      if(receipt.inCheckoutFix && receipt.startSnapshot && receipt.candidate===receipt.startSnapshot && !allowZeroDiff){
        const escalated=this.scheduleTaskAutoFix(run,m,t,coder,receipt,c,commands,
          {command:commands[0]??'verification',exitCode:1,outputRef:coder.id},
          'Previous auto-fix attempt made no file changes.',rework);
        if(escalated)return;
        throw new HandoffAttemptError(coder.id,'Task '+t.id+' не содержит изменений.',!!receipt.applied);
      }
      const delta=await c.diff(run.candidate??group.snapshot,receipt.candidate);
      if(!delta.files.length && !allowZeroDiff)
        throw new HandoffAttemptError(coder.id,'Task '+t.id+' не содержит изменений.',!!receipt.applied);
      if(coderFacts){
        receipt.checked=coderFacts;record();
      } else {
        const check=existingCheck;
        if(!check){
          if(!c.settings.coder)throw new Error('Не выбрана модель кодера.');
          const checkRound=attempts.filter(a=>a.role==='task_check'&&a.taskId===String(t.id)).length+1;
          this.store.transition(this.event(run,'local_check',coder.id),{reason:null},{role:'task_check',taskId:String(t.id),round:checkRound,
            selection:c.settings.coder,resume:'resume_if_available',message:[
              `Verify the result of Task ${t.id} in ${c.root}. Read-only check: preserve code and plan files.`,
              ...handoffWorkerHeader(run.id, c.root, { readOnly: true }),
              'Inspect the changes and run each required plan command VERBATIM as its own shell call — WITHOUT pipes (| tail, | grep), WITHOUT redirects (> /tmp/...), and WITHOUT chaining commands via ; or &&, so the BB command log can verify every exit code.',
              ...commands,
              ...criteria.map(({task}) => `Task ${task.id} criteria: ${task.detail}`),
              'Changed files: ' + (delta.files.length ? delta.files.join(', ') : '(без изменений файлов в репозитории)'),
              c.settings.git
                ? 'Changed summary (inspect details on demand with git diff / Read):\n' + diffStatSummary(delta.diff, delta.files, 4_000)
                : (delta.diff.length <= 8_000 ? delta.diff : compactReviewDiff(delta.diff, delta.files, 16_000)),
              'If a standard report file was written, end your reply with `HANDOFF_REPORT <relative-path>`.',
            ].join('\n')});
          return;
        }
        if(check.state==='failed')throw new HandoffAttemptError(check.id,'Проверка задачи прервана.');
        if(check.state!=='completed')return;
        const facts=await this.evidence(check,c.root,commands);
        if(facts.length!==commands.length)throw new HandoffAttemptError(check.id,'Task '+t.id+': не все команды подтверждены журналом BB.');
        const output=this.db.prepare('SELECT value FROM handoff_results WHERE attemptId=?').get(check.id) as {value:string};
        const file=output.value.trimEnd().match(/(?:^|\n)HANDOFF_REPORT ([^\n]+)$/)?.[1];
        if(file && c.report){
          let report: Awaited<ReturnType<NonNullable<ResultContext['report']>>>;
          try { report=await c.report(file); }
          catch (error) { throw new HandoffAttemptError(check.id, error); }
          for(const fact of facts)fact.report=report;
        }
        receipt.checked=facts;record();
      }
    }
    const failed=receipt.checked.find(f=>f.exitCode!==0);
    if(failed){
      const check=attempts.find(a=>a.role==='task_check'&&a.taskId===String(t.id)&&a.rowid>coder.rowid&&a.state!=='cancelled');
      const checkOut=check?(this.db.prepare('SELECT value FROM handoff_results WHERE attemptId=?').get(check.id) as {value:string}|undefined)?.value??'':'';
      if(this.scheduleTaskAutoFix(run,m,t,coder,receipt,c,commands,failed,checkOut,rework))return;
      const history=this.taskFixHistory(run,t.id,m.version,rework?.candidate??null);
      const summary=compactFixSummary(checkOut);
      const detail=history.attempts.length>0
        ?` (авто-фикс ${history.attempts.length}/${c.settings.fixLimit} не устранил ошибку${summary?': '+summary:''})`
        :'';
      throw new HandoffAttemptError(coder.id,'Task '+t.id+': код выхода '+failed.exitCode+' · '+failed.outputRef+detail,!!receipt.applied);
    }
    if(await c.capture(m)!==receipt.candidate)throw new Error('Кандидат изменился во время проверки Task '+t.id+'.');
    if(rework){
      this.db.transaction(()=>{
        this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='execution' AND version='rework'").run(run.id);
        this.store.transition(this.event(run,'verify_rework',coder.id),{phase:'verify',candidate:receipt.candidate,verifyRound:rework.source==='verify'?rework.verify+1:1,
          reviewRound:rework.source==='review'?rework.review+1:rework.review,reason:null});
      }).immediate();
      return;
    }
    receipt.writeIntent=true;record();
    const updated=await c.write(m,completedLedger(m,t.id));
    this.db.transaction(()=>{
      this.put(run,'plan',updated.version,updated);
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='task_fix' AND version=?").run(run.id,String(t.id));
      this.db.prepare("UPDATE handoff_tasks SET value=json_set(value,'$.state','completed','$.result',?) WHERE runId=? AND taskId=?").run(coder.id,run.id,String(t.id));
      this.store.transition(this.event(run,'task_completed',coder.id),{planVersion:updated.version,candidate:receipt.candidate,taskId:String(t.id),reason:null});
    }).immediate();
  }
  private taskFixHistory(run:HandoffRun,taskId:number,planVersion:string,reworkCandidate:string|null):TaskFixHistory{
    const saved=this.artifact<TaskFixHistory>(run,'task_fix',String(taskId));
    if(!saved || saved.planVersion!==planVersion || saved.reworkCandidate!==reworkCandidate) {
      return {planVersion,reworkCandidate,attempts:[]};
    }
    // Exclude runtime-crashed/cancelled attempts so infrastructure failures never burn fixLimit or trigger premature escalation.
    const validAttempts=saved.attempts.filter(entry => {
      const row=this.db.prepare('SELECT state FROM handoff_attempts WHERE id=?').get(entry.attemptId) as {state:string}|undefined;
      return !row || row.state==='completed';
    });
    return {planVersion,reworkCandidate,attempts:validAttempts};
  }
  private scheduleTaskAutoFix(
    run:HandoffRun,
    m:Manifest,
    t:Task,
    coder:Attempt,
    receipt:Receipt,
    c:ResultContext,
    commands:string[],
    failed:{command:string;exitCode:number;outputRef:string},
    checkReportRaw:string,
    rework?:Rework,
  ):boolean{
    if(c.settings.fixLimit<=0)return false;
    const history=this.taskFixHistory(run,t.id,m.version,rework?.candidate??null);
    const nextFixNo=history.attempts.length+1;
    if(nextFixNo>c.settings.fixLimit)return false;
    const fixPick=selectFixModel(c.settings,nextFixNo);
    if(!fixPick)return false;
    const checkReport=checkReportRaw.trim().length<=6_000
      ?checkReportRaw.trim()
      :checkReportRaw.trim().slice(0,3_500)+'\n… [truncated]\n'+checkReportRaw.trim().slice(-2_200);
    const failedLines=(receipt.checked?.filter(f=>f.exitCode!==0)??[failed])
      .map(f=>`- Command: \`${f.command}\` · exit code ${f.exitCode} · ${f.outputRef}`);
    const priorSection=history.attempts.length
      ?[
        'Previous auto-fix attempts that STILL failed (do NOT repeat the same unsuccessful approach):',
        ...history.attempts.map(a=>`- Attempt #${a.fixNo} (${a.tier}, ${a.model}): failed \`${a.failedCommand}\` (exit ${a.exitCode}) — ${a.summary}`),
      ]
      :[];
    const tierLabel=fixPick.escalated
      ?`Tier L2 escalation (${fixPick.selection.model})`
      :`Tier L1 (${fixPick.selection.model})`;
    const fixMessage=[
      `${skillPrefix(fixPick.selection.providerId)}aif-fix --fix-now --no-patch Fix failing verification for Task ${t.id} in @${m.entry}`,
      `AUTO-FIX REQUEST (${tierLabel} · attempt ${nextFixNo}/${c.settings.fixLimit}) — THIS IS THE PRIMARY TASK`,
      `Fix ONLY the failing verification for Task ${t.id} directly in ${c.root}. Do NOT create FIX_PLAN.md, switch branches, commit/push, edit plan files, or spawn child threads.`,
      ...handoffWorkerHeader(run.id,c.root),
      'HANDOFF_SKIP_REVIEW: 0',
      `Plan: @${m.entry} · document set version ${m.version}`,
      `Task ${t.id} specification:\n${t.detail}`,
      '<<<FAILURE_EVIDENCE',
      'Failed verification commands:',
      ...failedLines,
      ...(checkReport?['','Verification check report:',checkReport]:[]),
      'FAILURE_EVIDENCE',
      ...priorSection,
      'Fix protocol (Regression-First):',
      '1) Reproduce the failing command(s) above and identify the true root cause (do NOT weaken tests or skip checks).',
      '2) Apply the minimal, clean fix in the current workspace directory.',
      '3) Re-run EVERY required verification command VERBATIM and confirm exit code 0:',
      ...commands,
      '4) Report the root cause, modified files, and verified command results.',
    ].join('\n');
    this.db.transaction(()=>{
      const basis=`Task ${t.id} · ${tierLabel} · attempt ${nextFixNo}/${c.settings.fixLimit} · exit ${failed.exitCode}`;
      this.store.transition(
        this.event(run,'auto_fix_task',basis),
        {taskId:String(t.id),reason:null},
        {role:'coder',taskId:String(t.id),round:nextFixNo+1,selection:fixPick.selection,resume:'never',environmentId:run.environmentId,message:fixMessage},
      );
      const {id}=this.db.prepare('SELECT id FROM handoff_attempts WHERE runId=? ORDER BY rowid DESC LIMIT 1').get(run.id) as {id:string};
      this.put(run,'task_result',id,{
        applied:!!receipt.applied,
        ...(receipt.candidate?{startSnapshot:receipt.candidate}:{}),
        inCheckoutFix:true,
      } satisfies Receipt);
      const nextHistory:TaskFixHistory={
        planVersion:m.version,
        reworkCandidate:rework?.candidate??null,
        attempts:[
          ...history.attempts,
          {
            attemptId:id,
            fixNo:nextFixNo,
            tier:fixPick.tier,
            model:fixPick.selection.model,
            failedCommand:failed.command,
            exitCode:failed.exitCode,
            outputRef:failed.outputRef,
            summary:compactFixSummary(checkReportRaw||`exit ${failed.exitCode} (from ${coder.id})`),
          },
        ],
      };
      this.put(run,'task_fix',String(t.id),nextHistory);
    }).immediate();
    return true;
  }
  private async warningOnly(run:HandoffRun,m:Manifest,c:ResultContext,rework:Rework){
    if(rework.source==='owner')return false;
    const a=this.db.prepare(`SELECT a.*,r.value FROM handoff_attempts a JOIN handoff_results r ON r.attemptId=a.id
      WHERE a.runId=? AND a.role=? AND a.candidate=? AND a.planVersion=? AND a.round=? AND a.state='completed'
      ORDER BY a.rowid DESC LIMIT 1`).get(run.id,rework.source,run.candidate,m.version,rework[rework.source]) as GateAttempt|undefined;
    if(!a)return false;
    if(rework.source==='review'){
      const packet=this.artifact<ReviewPacket>(run,'review_packet',a.id);
      const result=this.artifact<SavedReview>(run,'review_finish',a.id);
      return !!packet && !!result?.bbReply && result.bbReply.gate?.status==='warn' && !result.finished.review.items.length &&
        packet.sources.every(s=>s.checks?.every(check=>check.exit===0)??true) &&
        reviewVerdict(result.bbReply,result.items,result.decisions,run.reviewLimit,run.reviewLimit).decision==='accepted';
    }
    const saved=this.artifact<{decision:string;warningOnly?:boolean}>(run,'verify',a.id);
    if(saved?.decision!=='fix')return false;
    if(saved.warningOnly!==undefined)return saved.warningOnly;
    // Older runs retain the report and BB command events used to classify the warning.
    const outcome=verifyOutcome(a.value??'',a,run,m,verifyCriteria(m,c.brief),await gateFacts(this.bb,a,c.root));
    return outcome.decision==='fix' && outcome.warningOnly;
  }
}
