import type { WorkerCopy } from './handoff-execution.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { handoffRunSchema, type HandoffRun } from './model.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
type Phase = HandoffRun['phase'];
export type Selection = { providerId: string; model: string; reasoningLevel: string | null; serviceTier?: string | null };
export type AttemptSpec = {
  role: 'coder' | 'planner' | 'grilling' | 'improve' | 'peer' | 'task_check' | 'formatter' | 'fast_fix' | 'verify' | 'review' | 'check' | 'tests' | 'security';
  resume?: 'resume_if_available' | 'never'; environmentId?: string; copy?: WorkerCopy;
  taskId: string | null; round: number; selection: Selection; message: string;
};
type Workspace = { checkout: string; artifact: string; exists: boolean; adopted?: boolean };
type Start = Pick<HandoffRun, 'projectId' | 'threadId' | 'environmentId' | 'hostId' | 'branch' | 'request' | 'contextRefs' | 'constraints'> & {
  initialPhase?: 'planning' | 'grilling'; messageId: string; settings: Record<string, unknown>; limits?: Pick<HandoffRun, 'improveLimit' | 'verifyLimit' | 'reviewLimit'>;
};
export type RunEvent = { runId: string; eventId: string; revision: number; phase: Phase; decision: string; basis: string };
type RunChanges = Partial<Pick<HandoffRun, 'phase' | 'base' | 'planVersion' | 'candidate' | 'acceptedVersion' | 'taskId' |
  'improveRound' | 'reviewRound' | 'verifyRound' | 'verifyLimit' | 'question' | 'reason' | 'stopping'>>;

export const handoffMigration = `
CREATE TABLE handoff_modes (threadId TEXT PRIMARY KEY, mode TEXT NOT NULL);
CREATE TABLE handoff_runs (id TEXT PRIMARY KEY, threadId TEXT NOT NULL, active INTEGER NOT NULL, value TEXT NOT NULL);
CREATE UNIQUE INDEX handoff_active_thread ON handoff_runs(threadId) WHERE active=1;
CREATE TABLE handoff_settings (runId TEXT PRIMARY KEY REFERENCES handoff_runs, value TEXT NOT NULL);
CREATE TABLE handoff_messages (threadId TEXT NOT NULL, messageId TEXT NOT NULL, runId TEXT NOT NULL REFERENCES handoff_runs, value TEXT NOT NULL, PRIMARY KEY(threadId,messageId));
CREATE TABLE handoff_versions (runId TEXT NOT NULL REFERENCES handoff_runs, kind TEXT NOT NULL, version TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(runId,kind,version));
CREATE TABLE handoff_tasks (runId TEXT NOT NULL REFERENCES handoff_runs, taskId TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(runId,taskId));
CREATE TABLE handoff_attempts (id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES handoff_runs, role TEXT NOT NULL, taskId TEXT,
  round INTEGER NOT NULL, planVersion TEXT, candidate TEXT, state TEXT NOT NULL, requested TEXT NOT NULL, effective TEXT, reportedModel TEXT, fallback TEXT,
  environmentId TEXT NOT NULL, resume TEXT NOT NULL, threadId TEXT, turnId TEXT, sessionId TEXT, requestId TEXT, message TEXT NOT NULL, reason TEXT,
  FOREIGN KEY(runId,taskId) REFERENCES handoff_tasks(runId,taskId), CHECK(role <> 'coder' OR taskId IS NOT NULL));
CREATE UNIQUE INDEX handoff_active_coder ON handoff_attempts(runId,taskId) WHERE role='coder' AND state IN ('reserved','sent','uncertain');
CREATE UNIQUE INDEX handoff_attempt_turn ON handoff_attempts(threadId,turnId) WHERE turnId IS NOT NULL;
CREATE TABLE handoff_results (attemptId TEXT PRIMARY KEY REFERENCES handoff_attempts, value TEXT NOT NULL);
CREATE TABLE handoff_events (runId TEXT NOT NULL REFERENCES handoff_runs, eventId TEXT NOT NULL, revision INTEGER NOT NULL, decision TEXT NOT NULL, basis TEXT NOT NULL,
  PRIMARY KEY(runId,eventId), UNIQUE(runId,revision));
CREATE TABLE handoff_finding_events (runId TEXT NOT NULL REFERENCES handoff_runs, findingId TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(runId,findingId,revision));
CREATE TABLE handoff_reservations (hostId TEXT NOT NULL, path TEXT NOT NULL, runId TEXT NOT NULL REFERENCES handoff_runs, PRIMARY KEY(hostId,path));`;

export class HandoffAttemptError extends Error {
  constructor(readonly attemptId:string, error:unknown, readonly inCheckout=false) {
    super(error instanceof Error ? error.message : String(error));
  }
}
type Recovery = {attemptId?:string; inCheckout?:boolean; reason:string};
export type WorkspaceRebaseline = { snapshot: string; head: string | null };

export class HandoffStore {
  constructor(readonly db: Database, private log: BbPluginApi['log']) {}

  private decode(row: unknown): HandoffRun | null {
    return row ? handoffRunSchema.parse(JSON.parse((row as { value: string }).value)) : null;
  }

  latest(threadId: string) {
    return this.decode(this.db.prepare('SELECT value FROM handoff_runs WHERE threadId=? ORDER BY rowid DESC LIMIT 1').get(threadId));
  }

  get(id: string) {
    const run = this.decode(this.db.prepare('SELECT value FROM handoff_runs WHERE id=?').get(id));
    if (!run) throw new Error('Run не найден.');
    return run;
  }

  recovery(run:HandoffRun):Recovery|null {
    const row=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='recovery' AND version=?")
      .get(run.id,String(run.revision)) as {value:string}|undefined;
    return row?JSON.parse(row.value):null;
  }

  pause(run:HandoffRun,error:unknown) {
    this.db.transaction(()=>{
      if(run.stopping || this.get(run.id).revision!==run.revision || this.recovery(run))return;
      const reason=error instanceof Error?error.message:String(error);
      const next=this.transition({runId:run.id,phase:run.phase,revision:run.revision,eventId:'pause-'+run.revision,decision:'manual_recovery',basis:reason},{reason});
      const recovery:Recovery={reason,...(error instanceof HandoffAttemptError?{attemptId:error.attemptId,inCheckout:error.inCheckout}:{})};
      this.db.prepare("INSERT INTO handoff_versions VALUES (?,'recovery',?,?)").run(run.id,String(next.revision),JSON.stringify(recovery));
    }).immediate();
  }

  resume(run:HandoffRun,comment:string,rebaseline?:WorkspaceRebaseline,overrideSelection?:Selection) {
    const recovery=this.recovery(run);
    if(!recovery || !comment.trim() || run.stopping)throw new Error('Для возобновления нужен актуальный остановленный этап и комментарий.');
    this.db.transaction(()=>{
      if(rebaseline && !recovery.attemptId){
        const maxRowid=(this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS maxRowid FROM handoff_attempts WHERE runId=?').get(run.id) as {maxRowid:number}).maxRowid;
        const headChanged=Boolean(rebaseline.head && rebaseline.head!==run.base);
        const currentBaseRow=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='base'").get(run.id) as {value:string}|undefined;
        const hasReviewBase=!!this.db.prepare("SELECT 1 FROM handoff_versions WHERE runId=? AND kind='execution' AND version='review_base'").get(run.id);
        if(headChanged){
          // Preserve original pre-Run baseline for Verify/Review diff so Review never sees an empty diff after a mid-Run commit.
          const hasCompletedCode=!!this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND role='coder' AND state='completed' LIMIT 1").get(run.id);
          if(currentBaseRow && !hasReviewBase && hasCompletedCode){
            this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','review_base',?)").run(run.id,currentBaseRow.value);
          }
          this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','base',?)").run(run.id,JSON.stringify(rebaseline.snapshot));
          this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','proof_after_rowid',?)").run(run.id,JSON.stringify(maxRowid));
        }
        this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','gate_after_rowid',?)").run(run.id,JSON.stringify(maxRowid));
        const groupRow=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='group'").get(run.id) as {value:string}|undefined;
        if(groupRow && (headChanged || run.phase==='implementing')){
          const group=JSON.parse(groupRow.value) as Record<string,unknown>;
          group.snapshot=rebaseline.snapshot;
          if(rebaseline.head)group.sha=rebaseline.head;
          this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','group',?)").run(run.id,JSON.stringify(group));
        }
        const reworkRow=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='rework'").get(run.id) as {value:string}|undefined;
        if(reworkRow){
          const rework=JSON.parse(reworkRow.value) as Record<string,unknown>;
          rework.candidate=rebaseline.snapshot;
          this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','rework',?)").run(run.id,JSON.stringify(rework));
        }
        // Invalidate checked/candidate on unfinished task_result receipts (and cancel their old task_check) so Task N re-verifies against the new snapshot.
        const resultRows=this.db.prepare("SELECT version,value FROM handoff_versions WHERE runId=? AND kind='task_result'").all(run.id) as Array<{version:string;value:string}>;
        for(const r of resultRows){
          const receipt=JSON.parse(r.value) as Record<string,unknown>;
          if(!receipt.writeIntent && (receipt.candidate || receipt.checked)){
            delete receipt.candidate;
            delete receipt.checked;
            this.db.prepare("UPDATE handoff_versions SET value=? WHERE runId=? AND kind='task_result' AND version=?").run(JSON.stringify(receipt),run.id,r.version);
          }
        }
        if(run.phase==='implementing'){
          this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason='Снимок обновлён при возобновлении.' WHERE runId=? AND role='task_check' AND state='completed' AND rowid<=?").run(run.id,maxRowid);
        }
        const changes:RunChanges={
          ...(rebaseline.head?{base:rebaseline.head}:{}),
          ...(run.candidate!==null?{candidate:rebaseline.snapshot}:{}),
          reason:null,
          ...(run.phase==='review'?{phase:'verify',verifyRound:Math.max(1,run.verifyRound)}:{}),
        };
        this.transition({runId:run.id,phase:run.phase,revision:run.revision,eventId:'resume-'+run.revision,decision:'rebaseline_resume',basis:comment},changes);
        this.db.prepare("UPDATE handoff_attempts SET reason=NULL WHERE runId=? AND state='reserved' AND reason IS NOT NULL").run(run.id);
        return;
      }
      const previous=recovery.attemptId && this.db.prepare("SELECT * FROM handoff_attempts WHERE runId=? AND id=? AND state IN ('failed','completed')").get(run.id,recovery.attemptId) as
        {id:string;role:AttemptSpec['role'];round:number;state:string;taskId:string|null;requested:string;environmentId:string;message:string}|undefined;
      if(recovery.attemptId && !previous)throw new Error('Попытка уже изменилась.');
      const rebuildOversized=!!(previous && previous.state==='failed' && ['review','tests','security','check'].includes(previous.role) && previous.message.length>120_000);
      if(rebuildOversized){
        this.db.prepare("UPDATE handoff_attempts SET state='cancelled' WHERE id=?").run(previous.id);
        if(previous.role==='check'){
          this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='review_prepared'").run(run.id);
        }
        this.transition({runId:run.id,phase:run.phase,revision:run.revision,eventId:'resume-'+run.revision,decision:'resume_phase',basis:comment},{reason:null});
        return;
      }
      const prevResultRow=previous?this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='task_result' AND version=?").get(run.id,previous.id) as {value:string}|undefined:undefined;
      const prevReceipt=prevResultRow?(JSON.parse(prevResultRow.value) as {applied?:boolean;inCheckoutFix?:boolean;startSnapshot?:string;candidate?:string}):null;
      const inCheckout=Boolean(recovery.inCheckout || prevReceipt?.applied || prevReceipt?.inCheckoutFix);
      const nextSelection=overrideSelection ?? (previous ? JSON.parse(previous.requested) as Selection : undefined);
      const next=this.transition({runId:run.id,phase:run.phase,revision:run.revision,eventId:'resume-'+run.revision,decision:'resume_phase',basis:comment},{reason:null},previous?{
        role:previous.role,round:previous.round,taskId:previous.taskId,selection:nextSelection!,resume:'never',
        environmentId:inCheckout?run.environmentId:previous.environmentId,
        message:previous.message.replace(/^\/plan /,'').replace(/\n<!-- handoff-attempt:[\w-]+ -->$/,'')+
          '\nПредыдущая попытка: '+recovery.reason+'\nКомментарий владельца: '+comment+
          (inCheckout?'\nИсправь результат в текущей основной рабочей папке Run. Перенос в неё уже завершён.':'')
      }:undefined);
      if(overrideSelection){
        this.db.prepare("UPDATE handoff_attempts SET requested=?, reason=NULL WHERE runId=? AND state='reserved' AND reason IS NOT NULL")
          .run(JSON.stringify(overrideSelection), run.id);
      } else {
        this.db.prepare("UPDATE handoff_attempts SET reason=NULL WHERE runId=? AND state='reserved' AND reason IS NOT NULL").run(run.id);
      }
      if(!previous)return;
      const {id}=this.db.prepare("SELECT id FROM handoff_attempts WHERE runId=? ORDER BY rowid DESC LIMIT 1").get(run.id) as {id:string};
      this.db.prepare("UPDATE handoff_versions SET value=json_remove(json_set(value,'$.attemptId',?),'$.after') WHERE runId=? AND kind='ready' AND version='pending' AND json_extract(value,'$.attemptId')=?")
        .run(id,next.id,previous.id);
      if(inCheckout){
        const prevCandidate=prevReceipt?.candidate ?? prevReceipt?.startSnapshot;
        this.db.prepare("INSERT INTO handoff_versions VALUES (?,'task_result',?,?)").run(
          run.id,id,JSON.stringify({applied:true,...(prevCandidate?{startSnapshot:prevCandidate,inCheckoutFix:true}:{})}),
        );
      }
    }).immediate();
  }

  /** Accept a zero-diff task result on owner recovery without re-running the coder, letting HandoffResults verify and advance. */
  acceptNoChanges(run: HandoffRun, comment: string) {
    const recovery = this.recovery(run);
    if (!recovery || !recovery.attemptId || !comment.trim() || run.stopping) {
      throw new Error('Для принятия шага без изменений нужен актуальный остановленный этап.');
    }
    this.db.transaction(() => {
      const existingRow = this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='task_result' AND version=?")
        .get(run.id, recovery.attemptId!) as { value: string } | undefined;
      const receipt = existingRow ? JSON.parse(existingRow.value) as Record<string, unknown> : {};
      receipt.allowNoChanges = true;
      delete receipt.checked;
      this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'task_result',?,?)")
        .run(run.id, recovery.attemptId!, JSON.stringify(receipt));
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='recovery' AND version='current'").run(run.id);
      const current = this.get(run.id);
      const next = handoffRunSchema.parse({ ...current, reason: null, revision: current.revision + 1 });
      this.db.prepare('UPDATE handoff_runs SET value=? WHERE id=?').run(JSON.stringify(next), run.id);
      this.db.prepare('INSERT INTO handoff_events VALUES (?,?,?,?,?)').run(run.id, 'accept-no-changes-' + next.revision, next.revision, 'owner_accept_no_changes', comment.trim());
    }).immediate();
  }

  start(input: Start) {
    return this.db.transaction(() => {
      const previous = this.db.prepare('SELECT runId FROM handoff_messages WHERE threadId=? AND messageId=?').get(input.threadId, input.messageId) as { runId: string } | undefined;
      if (previous) return this.get(previous.runId);
      const { messageId, settings, limits, initialPhase = 'grilling', ...origin } = input;
      const run: HandoffRun = { ...origin, id: randomUUID(), phase: initialPhase, revision: 1, base: null, taskId: null,
        planVersion: null, candidate: null, acceptedVersion: null, question: null, reason: null, stopping: false,
        improveRound: 0, reviewRound: 0, verifyRound: 0, improveLimit: limits?.improveLimit ?? 3,
        reviewLimit: limits?.reviewLimit ?? 3, verifyLimit: limits?.verifyLimit ?? 3 };
      this.db.prepare('INSERT INTO handoff_runs VALUES (?,?,1,?)').run(run.id, run.threadId, JSON.stringify(run));
      this.db.prepare('INSERT INTO handoff_settings VALUES (?,?)').run(run.id, JSON.stringify(settings));
      this.db.prepare('INSERT INTO handoff_messages VALUES (?,?,?,?)').run(run.threadId, messageId, run.id, run.request);
      this.db.prepare('INSERT INTO handoff_events VALUES (?,?,1,?,?)').run(run.id, messageId, run.phase, 'owner_message');
      this.log.info(`handoff created run=${run.id} revision=1`);
      return run;
    }).immediate();
  }

  transition(event: RunEvent, changes: RunChanges, effect?: AttemptSpec | AttemptSpec[], workspace?: Workspace) {
    return this.db.transaction(() => {
      const run = this.get(event.runId);
      if (this.db.prepare('SELECT 1 FROM handoff_events WHERE runId=? AND eventId=?').get(run.id, event.eventId)) return run;
      if (event.revision !== run.revision || event.phase !== run.phase) {
        this.log.warn(`handoff stale run=${run.id} revision=${event.revision}`);
        throw new Error('Устаревшая ревизия или этап Run.');
      }
      this.log.debug(`handoff transition run=${run.id} previous=${run.revision}`);
      if (!workspace && ['planning','improving','implementing'].includes(changes.phase ?? '') &&
        !this.db.prepare('SELECT 1 FROM handoff_reservations WHERE runId=?').get(run.id)) {
        throw new Error('Для записи нужно зарезервировать рабочую папку и путь плана.');
      }
      let reason: string | null = null;
      if (workspace) reason = this.reserveWorkspace(run, workspace);
      if (reason && run.reason === reason) return run;
      const next = handoffRunSchema.parse({ ...run, ...(reason ? { reason } : changes), revision: run.revision + 1 });
      if (!reason && effect) {
        if (next.stopping) throw new Error('Остановка Run уже началась.');
        for (const spec of Array.isArray(effect) ? effect : [effect]) this.reserveAttempt(next,spec);
      }
      const active = !['done', 'verified', 'stopped'].includes(next.phase);
      if (!active) {
        if (this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND state IN ('sent','reserved','uncertain')").get(run.id)) {
          throw new Error('Ожидается завершение исполнителей.');
        }
        const paths=this.db.prepare('SELECT hostId,path FROM handoff_reservations WHERE runId=?').all(run.id);
        if(paths.length)this.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'workspace','released',?)").run(run.id,JSON.stringify(paths));
        this.db.prepare('DELETE FROM handoff_reservations WHERE runId=?').run(run.id);
      }
      this.db.prepare('UPDATE handoff_runs SET value=?, active=? WHERE id=?').run(JSON.stringify(next), Number(active), next.id);
      this.db.prepare('INSERT INTO handoff_events VALUES (?,?,?,?,?)').run(next.id, event.eventId, next.revision, reason ? 'waiting' : event.decision, reason ?? event.basis);
      this.log.info(`handoff run=${next.id} phase=${next.phase} revision=${next.revision}`);
      return next;
    }).immediate();
  }

  reclaim(run:HandoffRun){
    const row=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='workspace' AND version='released'").get(run.id) as {value:string}|undefined;
    if(!row)throw new Error('Нет сохранённых путей Run для возобновления.');
    for(const entry of JSON.parse(row.value) as {hostId:string;path:string}[]){
      const taken=this.db.prepare('SELECT runId FROM handoff_reservations WHERE hostId=? AND path=?').get(entry.hostId,entry.path);
      if(taken)throw new Error('Рабочая папка или план заняты другим Run.');
      this.db.prepare('INSERT INTO handoff_reservations VALUES (?,?,?)').run(entry.hostId,entry.path,run.id);
    }
  }

  private reserveWorkspace(run: HandoffRun, workspace: Workspace) {
    const owner = (path: string) => (this.db.prepare('SELECT runId FROM handoff_reservations WHERE hostId=? AND path=?')
      .get(run.hostId, path) as { runId: string } | undefined)?.runId;
    const paths = [workspace.checkout, workspace.artifact];
    if (paths.some(path => { const id = owner(path); return id && id !== run.id; })) return 'Рабочая папка или план заняты другим Run.';
    if (workspace.exists && !workspace.adopted && owner(workspace.artifact) !== run.id) return 'По этому пути уже существует чужой план.';
    for (const path of paths) this.db.prepare('INSERT OR IGNORE INTO handoff_reservations VALUES (?,?,?)').run(run.hostId, path, run.id);
    return null;
  }

  private reserveAttempt(run: HandoffRun, effect: AttemptSpec) {
    const id = randomUUID();
    if (effect.copy) this.db.prepare("INSERT INTO handoff_versions VALUES (?,'worker_copy',?,?)").run(run.id,id,JSON.stringify(effect.copy));
    this.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,planVersion,candidate,state,environmentId,resume,requested,message)
      VALUES (?,?,?,?,?,?,?,'reserved',?,?,?,?)`).run(id, run.id, effect.role, effect.taskId, effect.round, run.planVersion,
        run.candidate, effect.environmentId ?? run.environmentId, effect.resume ?? 'never', JSON.stringify(effect.selection), (['peer','review','tests','security','check'].includes(effect.role) ? '/plan ' : '') + effect.message + '\n<!-- handoff-attempt:' + id + ' -->');
  }

  recordResult(binding: { attemptId: string; runId: string; taskId: string | null; candidate: string | null; planVersion: string | null }, value: string) {
    return this.db.transaction(() => {
      const run = this.get(binding.runId);
      const row = this.db.prepare(`SELECT state FROM handoff_attempts WHERE id=? AND runId=? AND taskId IS ? AND candidate IS ? AND planVersion IS ?`)
        .get(binding.attemptId, run.id, binding.taskId, binding.candidate, binding.planVersion) as { state: string } | undefined;
      if (!row) throw new Error('Результат не соответствует попытке.');
      if (row.state === 'completed') {
        const saved = this.db.prepare('SELECT value FROM handoff_results WHERE attemptId=?').get(binding.attemptId) as { value: string };
        if (saved.value !== value) throw new Error('Повторный результат расходится с сохранённым.');
        return;
      }
      if (run.stopping || row.state !== 'sent' || run.candidate !== binding.candidate || run.planVersion !== binding.planVersion) throw new Error('Попытка устарела.');
      this.db.prepare('INSERT INTO handoff_results VALUES (?,?)').run(binding.attemptId, value);
      this.db.prepare("UPDATE handoff_attempts SET state='completed' WHERE id=?").run(binding.attemptId);
    }).immediate();
  }
}
