import type { Proof } from './handoff-candidate.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseReplyGate } from './gate.ts';
import { planningInputSchema,reportBlock,type Manifest } from './handoff-plan-model.ts';
import type { ResultContext,Rework } from './handoff-results.ts';
import type { ReviewPacket,SavedReview } from './handoff-review.ts';
import { filesOverlap } from './parallel-plan.ts';
import { checkCommandsInMarkdown, checksByPhase, matchCommandEvidence, matchesCheckCommand, sameWorkspaceDir, shellArg, splitPostPushChecks, taskCheckCommands } from './handoff-commands.ts';
import { checkCommands, compactBrief, handoffWorkerHeader, selectFixModel, skillPrefix } from './handoff-settings.ts';
import type { HandoffRun } from './model.ts';
import { HandoffAttemptError, type AttemptSpec, type HandoffStore } from './handoff-store.ts';

export type GateAttempt = {id:string;state:string;reason?:string|null;threadId:string;turnId:string;value:string|null;requested:string;reportedModel:string|null;role:string;message:string};
type Fact={seq:number;command:string;output:string;exit:number;cwd?:string};
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
export const normalizeSha=(value:string)=>{
  const matches=value.trim().match(/\b[a-f0-9]{64}\b/gi);
  return matches?.length===1?matches[0].toLowerCase():value.trim();
};
export const taskIdNum=z.preprocess(v=>typeof v==='string'&&/^T?\d+$/i.test(v.trim())?Number(v.trim().replace(/^T/i,'')):v,z.number().int().positive());
const criterion=z.object({id:z.string(),action:z.string().min(1),observation:z.string().trim().min(1),outcome:z.enum(['pass','defect','missing']),taskIds:z.array(taskIdNum).optional()});
const evidence=z.object({candidate:z.string(),plan:z.string(),criteria:z.array(criterion)});
export function documentChecksum(paths: string[]) {
  // Paths travel as data so the same command works in sh, cmd and PowerShell.
  const encoded = Buffer.from(JSON.stringify(paths)).toString('base64');
  const script = "for(const f of JSON.parse(Buffer.from(process.argv[1],'base64').toString()))console.log(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(f)).digest('hex')+'  '+f)";
  return {command: 'node -e "' + script + '" ' + encoded, args:['-e',script,encoded]};
}
function documentCommand(m:Manifest) {
  return documentChecksum(m.documents.map(d=>d.path)).command;
}
function documentNodeCommand(m:Manifest){
  const files=JSON.stringify(m.documents.map(d=>d.path));
  return `node -e ${shellArg(`const fs=require('fs'),c=require('crypto');for(const p of ${files})console.log(c.createHash('sha256').update(fs.readFileSync(p)).digest('hex')+'  '+p)`)}`;
}
export function verifyCriteria(m:Manifest,brief:unknown){
  const checkout=checksByPhase(m.verification).verify;
  const checks=splitPostPushChecks(checkCommandsInMarkdown(checkout,true)).local;
  const tasks=taskCheckCommands(m).map(({task,commands})=>({
    id:'T'+task.id,description:task.detail,kind:task.kind,required:splitPostPushChecks(commands).local,
  })).filter(task=>task.kind==='code'||task.required.length);
  const declared=[...new Set([...checks,...tasks.flatMap(task=>task.required)])];
  return [...planningInputSchema.parse(brief).criteria.map((description,i)=>({id:'B'+(i+1),description,command:null,commands:declared,required:[]})),
    ...tasks.map(task=>({...task,command:null,commands:task.required.length?task.required:checks})),
    {id:'plan',description:checkout,command:null,commands:declared,required:[]},
    ...checks.map((command,i)=>({id:'C'+(i+1),description:command,command,commands:[command],required:[command]}))];
}
type FixScope = {id?:string;taskIds?:number[];files?:string[]};
type ReworkScope = {taskIds:number[];unresolved:string[]};
export type ManualRework = {reason:string;report?:string;scope?:ReworkScope};
export function attributeRework(m:Manifest,scopes:FixScope[],changes:{file:string;taskId:string}[]=[]):ReworkScope{
  const tasks=m.tasks.filter(task=>task.kind==='code');
  const matches=new Set<number>();
  const unresolved=new Set<string>();
  const deferred:{id:string;owners:number[]}[]=[];
  for(const scope of scopes){
    const id=scope.id??'замечание';
    if(scope.taskIds?.length){
      for(const taskId of scope.taskIds){
        if(tasks.some(task=>task.id===taskId))matches.add(taskId);
        else unresolved.add(id);
      }
      continue;
    }
    if(tasks.length===1){matches.add(tasks[0].id);continue;}
    if(!scope.files?.length)unresolved.add(id);
    for(const file of scope.files??[]){
      const recorded=changes.filter(change=>change.file===file);
      const owners=tasks.filter(task=>recorded.length
        ?recorded.some(change=>change.taskId===String(task.id)):filesOverlap(task.files,[file]));
      if(owners.length===1)matches.add(owners[0].id);
      else if(owners.length>1)deferred.push({id,owners:owners.map(task=>task.id)});
      else unresolved.add(id);
    }
  }
  for(const item of deferred){
    if(!item.owners.every(taskId=>matches.has(taskId)))unresolved.add(item.id);
  }
  if(!scopes.length&&tasks.length===1)matches.add(tasks[0].id);
  return {taskIds:[...matches],unresolved:[...unresolved]};
}
function reworkTaskIds(m:Manifest,scopes:FixScope[]){
  const scope=attributeRework(m,scopes);
  return scope.taskIds.length&&!scope.unresolved.length?scope.taskIds:null;
}

export function verifyOutcome(text:string,attempt:Pick<GateAttempt,'id'> & {message?:string},run:HandoffRun,m:Manifest,criteria:ReturnType<typeof verifyCriteria>,facts:Fact[]){
  const parsed=parseReplyGate(text);
  const retry=(reason:string)=>({decision:run.verifyRound>=run.verifyLimit?'manual':'retry',reason} as const);
  if(parsed.error||parsed.warning||parsed.gate?.gate!=='verify')return retry(parsed.error??parsed.warning??'Нет итогового Verify gate.');
  let report:z.infer<typeof evidence>;
  try{report=evidence.parse(reportBlock('handoff-verify',parsed.prose));}catch{return retry('Отсутствуют свидетельства Verify '+attempt.id);}
  if(normalizeSha(report.plan)!==m.version||normalizeSha(report.candidate)!==run.candidate)return retry('Verify проверял другую редакцию.');
  const checksum=documentCommand(m);
  const nodeChecksum=documentNodeCommand(m);
  const latest=(command:string)=>matchCommandEvidence(facts,command);
  const legacy='sha256sum -- '+m.documents.map(d=>shellArg(d.path)).join(' ');
  const docs=[latest(checksum),latest(nodeChecksum),attempt.message?.split('\n').includes(legacy)?latest(legacy):undefined]
    .filter((f):f is Fact=>!!f).sort((a,b)=>b.seq-a.seq)[0];
  const checksumLines=docs?new Set(docs.output.split(/\r?\n/)):new Set<string>();
  const matchedDoc=(d:Manifest['documents'][number])=>{
    const sum=hash(d.text);
    return checksumLines.has(sum+'  '+d.path)||checksumLines.has(sum+' *'+d.path);
  };
  if(!docs||docs.exit!==0||!m.documents.every(matchedDoc))return retry('Нет подтверждения чтения всех документов Run.');
  const commands=[...new Set(criteria.flatMap(c=>c.commands))].filter(command=>!matchesCheckCommand(command,checksum)&&!matchesCheckCommand(command,nodeChecksum));
  if(!commands.length)return {decision:'manual',reason:'План не задаёт команд для независимой проверки обязательных критериев.'} as const;
  const recorded=new Map(commands.map(command=>[command,latest(command)]));
  const root = facts.find(f => f.cwd)?.cwd;
  const observed=criteria.map(c=>{
    const found=report.criteria.filter(r=>r.id===c.id);
    if(found.length!==1)return null;
    const r=found[0];
    const action=c.commands.find(command=>matchesCheckCommand(r.action,command,root));
    const fact=action===undefined?undefined:recorded.get(action);
    const taskIds=c.id.startsWith('T')?[Number(c.id.slice(1))]:r.taskIds;
    const checks=c.required.map(command=>({command,fact:recorded.get(command)}));
    const failures=checks.flatMap(({command,fact})=>fact&&fact.exit!==0?[{command,seq:fact.seq,exit:fact.exit}]:[]);
    if(failures.length){
      const observation=failures.map(({command,exit})=>'Код выхода '+exit+' · '+command).join('\n');
      return {id:c.id,fact:failures[0].seq,observation:r.outcome==='defect'?r.observation+'\n'+observation:observation,outcome:'defect',taskIds};
    }
    if(r.outcome==='missing')return null;
    if(r.outcome==='defect'){
      return {id:c.id,fact:fact?.seq??0,observation:r.observation,outcome:'defect',taskIds,
        checks:checks.flatMap(({command,fact})=>fact?[{command,seq:fact.seq}]:[])};
    }
    if(!fact||checks.some(check=>!check.fact)||fact.exit!==0)return null;
    return {id:c.id,fact:fact.seq,observation:r.observation,outcome:r.outcome,taskIds,
      checks:checks.flatMap(({command,fact})=>fact?[{command,seq:fact.seq}]:[])};
  });
  const defects=observed.flatMap(result=>result?.outcome==='defect'?[result]:[]);
  const incomplete=criteria.filter((_,i)=>!observed[i]).map(c=>c.id);
  if(incomplete.length&&!defects.length)return retry('Нет результата обязательных критериев: '+incomplete.join(', '));
  const last=run.verifyRound>=run.verifyLimit;
  const warningOnly=!defects.length&&!incomplete.length&&!parsed.gate.blocking&&parsed.gate.status==='warn';
  if(defects.length||parsed.gate.blocking||(parsed.gate.status==='warn'&&!last)){
    const reason=defects.length||parsed.gate.blocking?JSON.stringify([...defects,...parsed.gate.blockers]):parsed.prose;
    const {blockers,affected_files}=parsed.gate;
    const scopes:FixScope[]=defects.map(defect=>{
      const related=blockers.find(blocker=>blocker.id===defect.id);
      return {id:defect.id,taskIds:defect.taskIds,files:related?.file?[related.file]:related||!blockers.length?affected_files:undefined};
    });
    for(const blocker of blockers){
      if(!defects.some(defect=>defect.id===blocker.id))scopes.push({id:blocker.id,files:blocker.file?[blocker.file]:undefined});
    }
    if(!scopes.length)scopes.push({files:affected_files});
    const scope=attributeRework(m,scopes);
    if(scope.unresolved.length||!scope.taskIds.length){
      if(warningOnly)return {decision:'review',reason:parsed.prose,evidence:observed} as const;
      return {decision:'manual',reason:'Укажите Task N для исправления Verify. '+reason,scope} as const;
    }
    if(last)return {decision:'manual',reason,scope} as const;
    return {decision:'fix',reason,taskIds:scope.taskIds,warningOnly} as const;
  }
  return {decision:'review',reason:parsed.gate.status==='warn'?parsed.prose:null,evidence:observed} as const;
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
  attempt(run:HandoffRun,role:string,round:number,afterRowid=0){
    const gateAfter=this.read<number>(run,'execution','gate_after_rowid')??0;
    const minRowid=Math.max(afterRowid,gateAfter);
    return this.db.prepare(`SELECT a.rowid,a.*,r.value FROM handoff_attempts a LEFT JOIN handoff_results r ON r.attemptId=a.id WHERE a.runId=? AND a.candidate=? AND a.planVersion=? AND a.role=? AND a.round=? AND a.state<>'cancelled' AND a.rowid>MAX(COALESCE((SELECT MAX(c.rowid) FROM handoff_attempts c WHERE c.runId=a.runId AND c.role='coder'),0),?) ORDER BY a.rowid DESC LIMIT 1`)
      .get(run.id,run.candidate,run.planVersion,role,round,minRowid) as (GateAttempt & { rowid: number })|undefined;
  }
  async commitProof(run:HandoffRun,bb:BbPluginApi){
    const afterRowid=this.read<number>(run,'execution','proof_after_rowid')??0;
    const rows=this.db.prepare(`SELECT a.threadId,a.turnId,a.candidate,v.value FROM handoff_attempts a
      LEFT JOIN handoff_versions v ON v.runId=a.runId AND v.kind='task_result' AND v.version=a.id
      WHERE a.runId=? AND a.rowid>? AND a.role='coder' AND a.threadId IS NOT NULL AND a.turnId IS NOT NULL AND
        ((a.state='completed' AND v.value IS NOT NULL) OR
         (a.state='failed' AND a.environmentId=? AND EXISTS (
           SELECT 1 FROM handoff_attempts retry JOIN handoff_versions result ON result.runId=retry.runId
             AND result.kind='task_result' AND result.version=retry.id
           WHERE retry.runId=a.runId AND retry.taskId=a.taskId AND retry.role='coder'
             AND retry.state='completed' AND retry.rowid>a.rowid)))
      ORDER BY a.rowid`).all(run.id,afterRowid,run.environmentId) as {threadId:string;turnId:string;candidate:string|null;value:string|null}[];
    const proof:Proof=[];
    for(const row of rows){
      const receipt=row.value?JSON.parse(row.value):null;
      const snapshot=receipt?.startSnapshot??row.candidate;
      const origin=snapshot?{snapshot}:{};
      if(receipt?.applied&&receipt.patch){proof.push({...origin,transfer:receipt.patch});continue;}
      if(receipt?.inCheckoutFix && receipt.startSnapshot && receipt.candidate && receipt.checked){
        proof.push({...origin,before:receipt.startSnapshot,after:receipt.candidate});
        continue;
      }
      let cursor=0,diff='';
      for(;;){
        const events=await bb.sdk.threads.events.list({threadId:row.threadId,types:['turn/diff/updated'],order:'asc',afterSeq:String(cursor),limit:'100'});
        for(const e of events)if(e.type==='turn/diff/updated'&&e.scope.kind==='turn'&&e.scope.turnId===row.turnId)diff=e.data.diff??'';
        if(events.length<100)break;
        const next=events.at(-1)!.seq;if(next<=cursor)throw new Error('Неполный журнал изменений кодера.');cursor=next;
      }
      if(diff)proof.push({...origin,diff});
      else if(receipt?.startSnapshot && receipt?.candidate && receipt?.checked)
        proof.push({...origin,before:receipt.startSnapshot,after:receipt.candidate});
    }
    return proof;
  }
  async material(run:HandoffRun,c:ResultContext){
    const m=await c.read();
    if(m.version!==run.planVersion||await c.capture(m)!==run.candidate)throw new Error('План или файлы кандидата изменились после проверки.');
    const commitBase=this.read<string>(run,'execution','base');
    const reviewBase=this.read<string>(run,'execution','review_base') ?? commitBase;
    if(!commitBase||!reviewBase||!run.candidate)throw new Error('Нет сохранённого снимка Run.');
    return {m,delta:await c.diff(reviewBase,run.candidate),base:commitBase,reviewBase};
  }
  fix(run:HandoffRun,c:ResultContext,m:Manifest,source:'verify'|'review'|'owner',reason:string,taskIds=reworkTaskIds(m,[])){
    const tasks=m.tasks.filter(t=>t.kind==='code'&&taskIds?.includes(t.id));
    const attemptNo=source==='verify'?Math.max(1,run.verifyRound):source==='review'?Math.max(1,run.reviewRound):1;
    const fixPick=selectFixModel(c.settings,attemptNo);
    if(!tasks.length||tasks.length!==taskIds?.length||!fixPick)throw new Error('Укажите Task N для исправления и проверьте модель кодера.');
    const taskId=String(tasks[0].id);
    const scope=tasks.map(task=>'Task '+task.id).join(', ');
    const tierLabel=fixPick.escalated
      ?`Tier L2 escalation (${fixPick.selection.model})`
      :`Tier L1 (${fixPick.selection.model})`;
    this.db.transaction(()=>{
      const rework:Rework={source,candidate:run.candidate!,reason,taskIds:tasks.map(task=>task.id),
        verify:source==='owner'?0:run.verifyRound,review:source==='owner'?0:run.reviewRound};
      this.save(run,'execution','rework',rework);
      this.move(run,'request_rework',`${tierLabel} · ${reason}`,{phase:'implementing',taskId,reason:null,...(source==='owner'?{candidate:run.candidate,reviewRound:0,verifyRound:0}:{})},{role:'coder',taskId,round:run.revision,selection:fixPick.selection,resume:'never',
        message:[
          `${skillPrefix(fixPick.selection.providerId)}aif-fix --fix-now --no-patch Fix ${scope} in @${m.entry}`,
          `REWORK REQUEST (${scope} · ${tierLabel}) — THIS IS THE PRIMARY TASK`,
          `Fix ONLY ${scope}. This rework request supersedes the checklist state of the plan — do NOT treat checked [x] items as "already done". Do NOT create FIX_PLAN.md, switch branches, commit, edit plan files, or delegate to other agents.`,
          ...handoffWorkerHeader(run.id, c.root),
          `Rework source: ${source}. Fix tier: ${tierLabel} (round ${attemptNo}). Candidate: ${run.candidate}`,
          `Original request: ${run.request}`,
          `Context refs: ${JSON.stringify(run.contextRefs)}`,
          `Brief: ${compactBrief(c.brief)}`,
          `Plan: @${m.entry} (${run.acceptedVersion})`,
          ...tasks.map(task => `Task ${task.id}: ${task.detail}`),
          '<<<FINDINGS_AND_OBSERVED_BEHAVIOR',
          reason,
          'FINDINGS_AND_OBSERVED_BEHAVIOR',
          'Rework protocol (Regression-First):',
          '1) FIRST, briefly restate the rework request in your own words (1-2 sentences), referencing specific files, functions, or finding IDs.',
          '2) Reproduce or locate the root cause; make the minimal set of changes required (do NOT refactor unrelated code).',
          '3) Run the relevant tests/build checks and verify the fix.',
          '4) If a finding cannot be satisfied inside this workspace (e.g. requires an external push/deploy or contradicts an earlier decision), state so EXPLICITLY in your final report — do NOT silently skip it or claim "already done".',
          '5) In your final report, explicitly list which finding IDs were resolved and which remain unresolved (with reasons).',
        ].join('\n')});
      const created=this.db.prepare("SELECT id FROM handoff_attempts WHERE runId=? AND role='coder' ORDER BY rowid DESC LIMIT 1").get(run.id) as {id:string}|undefined;
      if(created){
        this.save(run,'task_fix',taskId,{
          planVersion:m.version,
          reworkCandidate:run.candidate!,
          attempts:[{
            attemptId:created.id,
            tier:fixPick.tier,
            model:fixPick.selection.model,
            command:source+' rework',
            exitCode:1,
            summary:reason.slice(0,400),
          }],
        });
      }
    }).immediate();
  }
}
export async function gateFacts(bb:BbPluginApi,a:GateAttempt,root:string){
  const facts:Fact[]=[];
  let cursor=0;
  for(;;){
    const rows=await bb.sdk.threads.events.list({threadId:a.threadId,afterSeq:String(cursor),types:['item/completed'],order:'asc',limit:'100'});
    for(const row of rows){
      if(row.type!=='item/completed'||row.scope.kind!=='turn'||row.scope.turnId!==a.turnId)continue;
      const i=row.data.item;
      if(i.type==='commandExecution'&&(!i.cwd||sameWorkspaceDir(i.cwd,root))&&!i.approvalStatus&&typeof i.exitCode==='number'&&['completed','failed'].includes(i.status))
        facts.push({seq:row.seq,command:i.command,output:i.aggregatedOutput??'',exit:i.exitCode,cwd:root});
    }
    if(rows.length<100)return facts;
    const next=rows.at(-1)!.seq;if(next<=cursor)throw new Error('Неполный журнал команд проверки.');cursor=next;
  }
}
export class HandoffVerify extends GateLedger {
  constructor(store:HandoffStore,private bb:BbPluginApi){super(store);}
  private priorReview(run:HandoffRun){
    const previous=this.read<{round:number;candidate:string}>(run,'review','previous');
    if(!previous||run.reviewRound!==previous.round+1)return null;
    const row=this.db.prepare(`SELECT p.version,p.value FROM handoff_versions p JOIN handoff_versions f
      ON f.runId=p.runId AND f.kind='review_finish' AND f.version=p.version
      WHERE p.runId=? AND p.kind='review_packet' AND json_extract(p.value,'$.candidate')=? AND json_extract(p.value,'$.round')=?
      ORDER BY p.rowid DESC LIMIT 1`).get(run.id,previous.candidate,previous.round) as {version:string;value:string}|undefined;
    if(!row)return null;
    const packet=JSON.parse(row.value) as ReviewPacket;
    const review=this.read<SavedReview>(run,'review_finish',row.version)!;
    return {attempt:row.version,...previous,blockers:review.bbReply?.gate?.blockers,decisions:review.decisions,
      checks:packet.sources.flatMap(source=>(source.checks??[]).map(check=>({...check,ref:source.thread+'#msg='+check.seq})))};
  }
  async advance(run:HandoffRun,c:ResultContext){
    const manual=this.read(run,'manual',String(run.revision));
    const a=this.attempt(run,'verify',run.verifyRound);
    if(a&&!['completed','failed'].includes(a.state))return;
    const prior=(!a||manual)&&run.reviewRound>1?this.priorReview(run):null;
    const heading=prior?'Prior Review findings '+prior.attempt:'';
    // Recheck a persisted manual verdict once if its Verify request omitted the preceding Review.
    if(manual&&(!prior||a?.state!=='completed'||a.message.includes(heading)))return;
    const {m,delta}=await this.material(run,c);
    const criteria=verifyCriteria(m,c.brief);
    if(!a||manual){
      if(!c.settings.verifier)throw new Error('Не выбрана модель Verify.');
      const message=[
        checkCommands(c.settings).verify,
        ...handoffWorkerHeader(run.id, c.root, { readOnly: true }),
        'Independently verify the saved implementation plan against the current workspace. If verification finds issues, report them in the final `aif-gate-result` block and stop.',
        `Plan: @${m.entry} · accepted ${run.acceptedVersion} · progress ${m.version}`,
        `Documents: ${m.documents.map(d=>d.path).join(', ')}`,
        'Use the `progress` document-set version in the `plan` field. Read the documents and verify the SHA-256 checksum of every plan file in its own verbatim command:',
        documentCommand(m),
        'If sha256sum is unavailable (e.g. on Windows), run:',
        documentNodeCommand(m),
        'Expected checksum output:',
        ...m.documents.map(d=>hash(d.text)+'  '+d.path),
        `Candidate: ${run.candidate}`,
        'CHANGED_FILES='+JSON.stringify(delta.files),
        ...(delta.deleted?.length ? ['Deleted paths (skip for lint): ' + JSON.stringify(delta.deleted)] : []),
        ...(prior?[heading,JSON.stringify(prior),'These are facts from the previous candidate. Consider them when checking whether prior findings were fixed, and re-verify the current candidate in full.']:[]),
        ...(run.verifyRound>1&&run.reason?[`Reason for repeating the previous Verify attempt: ${run.reason}. Fix this exact issue in the new run.`]:[]),
        'Run the Verify commands only. Checks assigned specifically to Review will run in their own Review thread and log.',
        c.settings.git?'Include staged, unstaged, and untracked files in your verification.':'Git is disabled. Verify file contents directly from the current workspace snapshot without Git commands.',
        'Declared verification commands (valid `action` values for `B*` and `plan` criteria): ' + JSON.stringify([...new Set(criteria.flatMap(cr => cr.commands))]),
        'Criteria (read full task specs from the plan documents on disk): ' + JSON.stringify(criteria.map(cr => {
          const entry: Record<string, unknown> = { id: cr.id };
          if (cr.id.startsWith('B')) entry.description = cr.description.length > 160 ? cr.description.slice(0, 160) + '…' : cr.description;
          if (cr.required.length) entry.required = cr.required;
          if (cr.commands.length && cr.required.length === 0 && !cr.id.startsWith('B') && cr.id !== 'plan') entry.commands = cr.commands;
          return entry;
        })),
        'CRITICAL: Run the SHA-256 command and every `required` command as its EXACT verbatim string in a separate shell call — WITHOUT pipes (| tail, | grep), WITHOUT redirects (> /tmp/...), and WITHOUT chaining extra commands via ; or &&, otherwise the BB command log cannot verify exit codes.',
        'Record an observation for every criterion ID. Do not commit, publish, or execute actions assigned to the owner. For each criterion, cite a matching command from its `commands` list in `action` (exact command executed in this turn) and set `outcome` to `pass`, `defect`, or `missing`. For every `defect`, list the responsible plan task IDs in `taskIds`. If a gate blocker mirrors a criterion defect, reuse the same ID; for an independent blocker, give it its own ID and `file`.',
        'Before the terminal `aif-gate-result` fence, output a fenced `handoff-verify` JSON block with `{candidate, plan, criteria: [{id, action, observation, outcome, taskIds?}]}`.',
      ].join('\n');
      this.move(run,'start_verify',String(run.verifyRound),{reason:null},{role:'verify',round:run.verifyRound,taskId:run.taskId,selection:c.settings.verifier,message});return;
    }
    if(a.state==='failed')throw new HandoffAttemptError(a.id,(a as { reason?: string | null }).reason ?? 'Verify не завершил работу.');
    const facts=await gateFacts(this.bb,a,c.root);
    const result=verifyOutcome(a.value??'',a,run,m,criteria,facts);
    await this.material(run,c);
    this.db.transaction(()=>{
      this.save(run,'verify',a.id,{...result,attempt:a.id,candidate:run.candidate,plan:run.planVersion,requested:a.requested,reported:a.reportedModel,round:run.verifyRound});
      if(result.decision==='review')this.move(run,'verified_candidate',a.id,{phase:'review',reviewRound:Math.max(1,run.reviewRound),reason:result.reason});
      else if(result.decision==='fix')this.fix(run,c,m,'verify',result.reason+'\n'+a.value,result.taskIds);
      else if(result.decision==='retry')this.move(run,'repeat_verify',a.id,{verifyRound:run.verifyRound+1,reason:result.reason});
      else {
        const next=this.move(run,'manual_review_required',a.id,{reason:result.reason});
        this.save(next,'manual',String(next.revision),{reason:result.reason,report:a.value??undefined,scope:'scope' in result?result.scope:undefined} satisfies ManualRework);
      }
    }).immediate();
  }
}
