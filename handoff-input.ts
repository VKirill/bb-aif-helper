import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { handoffModeView, HandoffDraft } from './contract.ts';
import { grillingContainsQuestion, pendingConfirmation } from './confirmation.ts';
import { threadTag } from './live-updates.ts';
import type { HandoffStore } from './handoff-store.ts';
import type { HandoffRuntime } from './handoff-runtime.ts';
import type { HandoffRun } from './model.ts';
import { briefInstructions } from './handoff-planning.ts';
import { extractRequestedPlanRef } from './handoff-plan-model.ts';
import grillingText from './lib/grilling-text.json' with { type: 'json' };
import { skillPrefix, type Research, type Settings } from './handoff-settings.ts';

type View = z.infer<typeof handoffModeView>;
type Mode = View & { since: number; readThrough?: number; projectId: string; environmentId: string; hostId: string; branch: string | null;
  threadProviderId?: string | null; nativeGrilling?: boolean; fromDraft?: boolean; systemDraft?: boolean; settings: Settings; runId: string | null; toAif: boolean };
type Rows = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>;
type Context = { projectId: string; environmentId: string; hostId: string; branch: string | null; threadProviderId?: string | null; settings: Settings; nativeGrilling: boolean; research: NonNullable<View['research']> };
const settledStatus = (status?: string | null) => status === 'idle' || status === 'error';
export const isThreadNotFound = (error: unknown) => {
  const status = typeof error === 'object' && error !== null && 'status' in error ? (error as { status?: unknown }).status : null;
  if (status === 404) return true;
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /\b404\b|thread not found|not_found/i.test(msg);
};
const off: View = { mode: 'off', previous: null, planner: null, activation: null, reason: null, localAif: null };
const interviewInstructions = 'с дословным сообщением владельца как темой. Перед текстом темы поставь слово «Тема:», чтобы первые слова запроса всегда оставались частью темы. Веди интервью в этом треде. Ответы продолжают начатое интервью. Когда решений для плана достаточно, верни итоговую сводку. Для seq используй события client/turn/requested в bb thread log --self --json. ' + briefInstructions;

export class HandoffInput {
  constructor(private bb: BbPluginApi, private store: HandoffStore, private runtime: HandoffRuntime,
    private prepare: (threadId: string, patch?: Partial<Research>, systemDraft?: boolean) => Promise<Context>, private answer: (run: HandoffRun, text: string, seq: number) => void) {}

  private get db() { return this.store.db; }
  private read(threadId: string): Mode | null {
    const row = this.db.prepare('SELECT mode FROM handoff_modes WHERE threadId=?').get(threadId) as { mode: string } | undefined;
    return row ? JSON.parse(row.mode) : null;
  }
  view(threadId: string): View { const mode=this.read(threadId);
    return mode?.mode==='active' && mode.runId ? {...mode,interview:this.store.get(mode.runId).phase==='grilling'} : mode ?? off; }
  instructions(threadId: string) {
    const m = this.read(threadId);
    if (m && m.settings.explore !== false && (['arming','armed'].includes(m.mode) || (m.mode === 'active' && this.store.latest(threadId)?.phase === 'grilling'))) {
      const grill = m.settings.grilling !== false;
      const prefix = skillPrefix(m.threadProviderId ?? m.planner?.providerId);
      const command = grill ? `${prefix}aif-explore --grilling` : `${prefix}aif-explore`;
      const embedded = grill && m.nativeGrilling === false ? '\n\nПрименяй это дополнение перед базовыми инструкциями aif-explore:\n' + grillingText : '';
      return 'Вызови ' + command + ' ' + interviewInstructions + embedded;
    }
    return 'Координатор ведёт Run. Ответ владельца на вопрос передаётся фоновому исполнителю. Не начинай своё планирование или реализацию.';
  }
  suppressesAif(threadId: string) {
    return ['arming','armed','active','stopping'].includes(this.view(threadId).mode);
  }
  private save(id: string, value: View | Mode) {
    this.db.prepare('INSERT INTO handoff_modes VALUES (?,?) ON CONFLICT(threadId) DO UPDATE SET mode=excluded.mode').run(id, JSON.stringify(value));
    this.bb.rpc.experimental_invalidate([threadTag(id)]);
    this.bb.log.debug(`handoff mode thread=${id} state=${value.mode}`);
  }
  setLocalAif(threadId: string, on: boolean | null, activation?: string) {
    const mode = this.view(threadId);
    this.save(threadId,{...mode,localAif:on,activation:mode.activation ?? activation ?? null});
  }
  private async busy(threadId: string) {
    const [thread, list, pending] = await Promise.all([this.bb.sdk.threads.get({ threadId }),
      this.bb.sdk.threads.list({ threadIds: [threadId], includeHidden: true }), this.bb.sdk.threads.interactions.list({ threadId })]);
    const activity = list.find(t => t.id === threadId)?.activity;
    if (!settledStatus(thread.status) || !settledStatus(thread.runtime.displayStatus) || thread.queuedMessageCount > 0 ||
      thread.activeBackgroundAgentCount > 0 || !!activity?.activeWorkflowCount || !!activity?.activePlanModeCount ||
      !!activity?.activeBackgroundCommandCount || pending.length > 0) return true;
    const history = await this.bb.sdk.threads.events.list({ threadId, limit: '100', order: 'desc', types: ['client/turn/requested','item/completed'] });
    return pendingConfirmation(history);
  }
  async enable(threadId: string, previous: View['previous']) {
    let prior = this.view(threadId);
    if (prior.mode !== 'off') {
      const m = this.read(threadId);
      const latestRun = m?.runId ? this.store.get(m.runId) : null;
      if (m && latestRun && ['done', 'verified', 'stopped'].includes(latestRun.phase)) {
        await this.finish(threadId, m);
        prior = this.view(threadId);
      }
      if (prior.mode !== 'off') return prior;
    }
    const context = await this.prepare(threadId);
    if (!context.settings.planner) throw new Error('В настройках Handoff недоступен планировщик.');
    const busy = await this.busy(threadId);
    const mode: Mode = { ...off, ...context, mode: busy ? 'pending_if_busy' : 'arming', since: 0, toAif: false,
      localAif: prior.localAif, activation: randomUUID(), planner: context.settings.explore ? context.settings.exploreModel : context.settings.planner, previous, runId: null,
      reason: busy ? 'Handoff включится после завершения текущей задачи' : null };
    this.save(threadId, mode);
    if (!busy) await this.arm(threadId, mode);
    return this.view(threadId);
  }
  // The host provisions a new thread after dispatch. Its first user turn must be
  // consumed from the start of its journal, without stopping the session being opened.
  async startDraft(threadId: string, draft: HandoffDraft, systemDraft = false) {
    if (this.read(threadId)) return;
    // A new-thread composer always carries the owner's actual model/provider selection on draft.selected.
    const context = await this.prepare(threadId, draft.offered ? draft.research : undefined, true);
    const defaultSelected = context.settings.explore ? context.settings.exploreModel : context.settings.planner;
    const selected = draft.selected ?? defaultSelected;
    if (context.projectId !== draft.projectId || !selected ||
      context.settings.explore !== draft.research.explore ||
      (context.settings.explore && context.settings.grilling !== draft.research.grilling))
      throw new Error('Настройки Handoff изменились. Включите Handoff заново в этом треде.');
    const settings = context.settings.explore
      ? { ...context.settings, exploreModel: selected }
      : context.settings;
    const research = context.settings.explore
      ? { ...context.research, exploreModel: selected }
      : context.research;
    if (draft.offered && context.research.offered)
      this.db.prepare('INSERT OR REPLACE INTO handoff_thread_research VALUES (?,?)').run(threadId,JSON.stringify({ ...draft.research, ...(context.settings.explore ? { exploreModel: selected } : {}) }));
    this.save(threadId,{...off,...context,threadProviderId:selected.providerId ?? context.threadProviderId ?? null,settings,research,fromDraft:true,systemDraft,mode:'armed',since:0,activation:draft.id,localAif:false,planner:selected,
      previous:draft.previous,runId:null,toAif:false});
  }
  async updateResearch(threadId: string, activation: string, patch?: Partial<Research>) {
    await this.refresh(threadId);
    const m = this.read(threadId);
    if (!m || m.mode !== 'armed' || m.activation !== activation) {
      if (patch) throw new Error('Настройки исследования можно изменить до отправки задачи.');
      return this.view(threadId);
    }
    if (await this.busy(threadId)) {
      if (patch) throw new Error('В этом треде уже началась отправка задачи.');
      return this.view(threadId);
    }
    let ctx: Context;
    try {
      ctx = await this.prepare(threadId,patch);
    } catch (error) {
      // A menu change is already persisted. Block the old route until this thread can re-arm.
      if (patch) throw error;
      this.save(threadId,{...m,mode:'arming',reason:error instanceof Error ? error.message : 'Ожидается обновление настроек Handoff.'});
      return this.view(threadId);
    }
    if (patch && !ctx.research.offered) throw new Error('Исследование уже включено в меню Handoff.');
    const planner = ctx.settings.explore ? ctx.settings.exploreModel : ctx.settings.planner;
    if (!planner) throw new Error('Выберите модель в настройках Handoff.');
    this.db.transaction(() => {
      if (patch) {
        const row = this.db.prepare('SELECT value FROM handoff_thread_research WHERE threadId=?').get(threadId) as {value:string} | undefined;
        const saved = {...(row ? JSON.parse(row.value) : {}), ...patch};
        this.db.prepare('INSERT INTO handoff_thread_research VALUES (?,?) ON CONFLICT(threadId) DO UPDATE SET value=excluded.value')
          .run(threadId,JSON.stringify(saved));
      }
      const changed = JSON.stringify(ctx.research) !== JSON.stringify(m.research);
      this.save(threadId,{ ...m,...ctx,planner,activation: changed ? randomUUID() : m.activation });
    }).immediate();
    return this.view(threadId);
  }
  private async arm(threadId: string, mode: Mode) {
    const threads = this.bb.sdk.threads;
    const thread = await threads.get({ threadId });
    if (thread.environmentId !== mode.environmentId) {
      this.save(threadId, { ...mode, mode: 'off', reason: 'Для Handoff нужен тред в выбранной среде.' });
      return;
    }
    const saved = await threads.defaultExecutionOptions({ threadId });
    const previous = mode.previous ?? (saved ? { providerId: thread.providerId, model: saved.model, reasoningLevel: saved.reasoningLevel } : null);
    mode = { ...mode, threadProviderId: thread.providerId ?? mode.threadProviderId ?? null, mode: 'arming', previous, reason: 'Подготовка сессии Handoff.' };
    this.save(threadId, mode);
    try { await threads.stop({ threadId }); } catch {}
    if (await this.busy(threadId)) { this.save(threadId, { ...mode, reason: 'Ожидается подтверждение освобождения сессии.' }); return; }
    const last = await threads.events.list({ threadId, order: 'desc', limit: '1' });
    this.save(threadId, { ...mode, mode: 'armed', since: last[0]?.seq ?? 0, reason: null });
  }

  async stop(threadId: string, toAif: boolean) {
    const m = this.read(threadId);
    if (!m || m.mode === 'off') return this.view(threadId);
    if (m.mode === 'pending_if_busy' || ((m.mode === 'armed' || m.mode === 'arming') && !m.runId)) {
      this.save(threadId, { ...m, mode: 'off', planner: null, localAif: toAif, reason: null });
    } else {
      this.save(threadId, { ...m, mode: 'stopping', toAif, reason: 'Ожидается остановка исполнителей.' });
      await this.refresh(threadId);
    }
    return this.view(threadId);
  }

  private async finish(threadId: string, m: Mode) {
    const threads = this.bb.sdk.threads;
    if (m.runId) {
      const run = this.store.get(m.runId);
      if (run.phase !== 'done' && run.phase !== 'verified' && run.phase !== 'stopped' && !run.stopping) {
        this.store.transition({ runId: run.id, eventId: 'source-stop-' + m.activation, phase: run.phase, revision: run.revision,
          decision: 'stop', basis: 'Команда владельца.' }, { stopping: true, reason: 'Ожидается остановка исполнителей.' });
      }
    }
    const terminal = m.runId && ['done','verified','stopped'].includes(this.store.get(m.runId).phase);
    const hasActiveGrilling = Boolean(m.runId && this.db.prepare(
      "SELECT 1 FROM handoff_attempts WHERE runId=? AND role='grilling' AND state IN ('reserved','sent','uncertain') LIMIT 1",
    ).get(m.runId));
    let thread = await threads.get({ threadId });
    if (!terminal && hasActiveGrilling && !settledStatus(thread.status)) {
      try { await threads.stop({ threadId }); } catch {}
      thread = await threads.get({ threadId });
    }
    if (m.runId) {
      this.db.prepare("UPDATE handoff_attempts SET state='cancelled' WHERE runId=? AND role='grilling' AND state IN ('reserved','sent','uncertain')").run(m.runId);
      await this.runtime.sweep();
    }
    const displaySettled = settledStatus(thread.runtime.displayStatus)
      || thread.runtime.displayStatus === 'waiting-for-host'
      || thread.runtime.displayStatus === 'provisioning';
    if (hasActiveGrilling && (!settledStatus(thread.status) || !displaySettled)) return;
    if (m.runId && !['stopped','done','verified'].includes(this.store.get(m.runId).phase)) return;
    this.save(threadId, { ...m, mode: 'off', planner: null, reason: null, localAif: m.mode === 'stopping' ? m.toAif : null });
  }

  reactivate(run:HandoffRun){
    const mode=this.read(run.threadId);
    if(!mode||mode.runId!==run.id||!['off','active'].includes(mode.mode))throw new Error('Исходный тред занят другим процессом.');
    this.save(run.threadId,{...mode,mode:'active',reason:null});
  }
  pendingThreads(projectId?: string) {
    return this.db.prepare("SELECT threadId FROM handoff_modes WHERE json_extract(mode,'$.mode') <> 'off' AND (? IS NULL OR json_extract(mode,'$.projectId')=?)").all(projectId ?? null,projectId ?? null) as { threadId: string }[];
  }

  abandon(threadId: string) {
    const m = this.read(threadId);
    const activeRun = this.store.latest(threadId);
    const runActive = !!activeRun && !['done', 'verified', 'stopped'].includes(activeRun.phase);
    if ((!m || m.mode === 'off') && !runActive) return false;
    if (m && m.mode !== 'off') {
      this.abandonMissingThread(threadId, m.runId ? m : { ...m, runId: runActive ? activeRun!.id : null });
      return true;
    }
    if (activeRun && runActive) {
      this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason=NULL WHERE runId=? AND role='grilling' AND state IN ('reserved','sent','uncertain')").run(activeRun.id);
      if (!activeRun.stopping) {
        this.store.transition({ runId: activeRun.id, eventId: 'missing-thread-' + activeRun.revision, phase: activeRun.phase, revision: activeRun.revision,
          decision: 'stop', basis: 'Исходный тред удалён.' }, { stopping: true, reason: 'Исходный тред удалён.' });
      }
      this.bb.log.info(`handoff abandoned missing thread=${threadId} run=${activeRun.id}`);
      return true;
    }
    return false;
  }

  private abandonMissingThread(threadId: string, m: Mode) {
    if (m.runId) {
      this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason=NULL WHERE runId=? AND role='grilling' AND state IN ('reserved','sent','uncertain')").run(m.runId);
      const run = this.store.get(m.runId);
      if (run.phase !== 'done' && run.phase !== 'verified' && run.phase !== 'stopped' && !run.stopping) {
        this.store.transition({ runId: run.id, eventId: 'missing-thread-' + run.revision, phase: run.phase, revision: run.revision,
          decision: 'stop', basis: 'Исходный тред удалён.' }, { stopping: true, reason: 'Исходный тред удалён.' });
      }
    }
    this.save(threadId, { ...m, mode: 'off', planner: null, reason: null, localAif: null });
    this.bb.log.info(`handoff abandoned missing thread=${threadId}`);
  }

  async refresh(threadId: string) {
    const m = this.read(threadId);
    if (!m || m.mode === 'off') return;
    try {
      if (m.mode === 'pending_if_busy' || m.mode === 'arming') {
        if (!(await this.busy(threadId))) {
          try {
            const ctx = await this.prepare(threadId);
            await this.arm(threadId,{...m,...ctx,planner:ctx.settings.explore ? ctx.settings.exploreModel : ctx.settings.planner});
          } catch (prepareError) {
            if (isThreadNotFound(prepareError)) throw prepareError;
            const reason = prepareError instanceof Error ? prepareError.message : String(prepareError);
            if (m.reason !== reason) {
              this.save(threadId, { ...m, reason });
              this.bb.rpc.experimental_invalidate([threadTag(threadId)]);
            }
            throw prepareError;
          }
        }
        return;
      }
      if (m.mode === 'stopping' || (m.runId && ['done','verified','stopped'].includes(this.store.get(m.runId).phase))) {
        await this.finish(threadId, m); return;
      }
      if (m.runId) {
        const current = this.store.get(m.runId);
        if (current.phase !== 'grilling' && !(current.phase === 'planning' && current.question)) return;
      }
      let hasNewEvents = true;
      if (m.readThrough !== undefined) {
        const probe = await this.bb.sdk.threads.events.list({ threadId, afterSeq: String(m.readThrough), order: 'asc', limit: '1' });
        hasNewEvents = probe.length > 0;
      }
      if (hasNewEvents) {
        const rows: Rows = [];
        let afterSeq = String(m.since);
        for (;;) {
          const page = await this.bb.sdk.threads.events.list({ threadId, afterSeq, order: 'asc', limit: '100',
            types: ['client/turn/requested','turn/input/accepted','item/completed','turn/completed','system/userQuestion/lifecycle','system/interaction/lifecycle'] });
          rows.push(...page);
          if (page.length < 100) break;
          const cursor = String(page.at(-1)!.seq);
          if (cursor === afterSeq) throw new Error('BB не вернул следующую страницу журнала интервью.');
          afterSeq = cursor;
        }
        if (rows.length) this.db.transaction(() => this.consume(threadId, m, rows)).immediate();
      }
      // If a grilling turn settled to error (or stayed idle >15s without emitting turn/completed), unblock grilling instead of hanging forever.
      if (m.runId) {
        const current = this.store.get(m.runId);
        if (current.phase === 'grilling' && !current.stopping) {
          const sent = this.db.prepare("SELECT id,turnId FROM handoff_attempts WHERE runId=? AND role='grilling' AND state='sent' ORDER BY rowid DESC LIMIT 1")
            .get(m.runId) as { id: string; turnId: string | null } | undefined;
          if (sent) {
            const t = await this.bb.sdk.threads.get({ threadId });
            let interrupted = t.status === 'error';
            if (!interrupted && t.status === 'idle' && !t.queuedMessageCount) {
              try {
                const latest = (await this.bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '1' }))[0];
                const ts = (latest as { createdAt?: unknown } | undefined)?.createdAt;
                if (typeof ts === 'number' && ts > 0 && Date.now() - ts >= 15_000) interrupted = true;
              } catch {}
            }
            if (interrupted) {
              this.db.transaction(() => {
                this.db.prepare("UPDATE handoff_attempts SET state='interrupted', reason=? WHERE id=? AND state='sent'")
                  .run('Интервью прервано.', sent.id);
                const latestRun = this.store.get(m.runId!);
                if (latestRun.phase === 'grilling' && latestRun.reason !== 'Интервью прервано.') {
                  this.store.transition(
                    { runId: latestRun.id, phase: latestRun.phase, revision: latestRun.revision, eventId: 'grilling-interrupted-' + sent.id, decision: 'grilling_interrupted', basis: 'Интервью прервано.' },
                    { reason: 'Интервью прервано.' },
                  );
                }
              }).immediate();
              this.bb.rpc.experimental_invalidate([threadTag(threadId)]);
            }
          }
        }
      }
    } catch (error) {
      if (isThreadNotFound(error)) {
        this.abandonMissingThread(threadId, m);
        return;
      }
      throw error;
    }
  }

  private consume(threadId: string, m: Mode, rows: Rows) {
    const turns = new Set<string>();
    const acceptedRequests = new Set<string>();
    const requests = new Map(rows.filter(r => r.type === 'client/turn/requested').map(r => [r.data.requestId,r]));
    const original = JSON.stringify(m);
    for (const row of rows) {
      if (row.seq <= m.since) continue;
      if (row.type === 'turn/input/accepted' && row.scope.kind === 'turn') {
        const request = requests.get(row.data.clientRequestId);
        if (!request || request.data.initiator !== 'user' || request.data.senderThreadId ||
          (request.data.systemMessageKind && request.data.systemMessageKind !== 'unlabeled')) continue;
        if (request.data.retryOfRequestId) {
          if (m.runId && acceptedRequests.has(request.data.retryOfRequestId)) {
            acceptedRequests.add(request.data.requestId);
            turns.add(row.scope.turnId);
            this.db.prepare("UPDATE handoff_attempts SET turnId=?, requestId=?, state='sent', reason=NULL WHERE runId=? AND role='grilling' AND requestId=?")
              .run(row.scope.turnId, request.data.requestId, m.runId, request.data.retryOfRequestId);
          }
          continue;
        }
        if (m.fromDraft && !m.systemDraft && !m.runId && !request.data.input.some(p=>p.type === 'text' && p.mentions?.some(({resource})=>
          resource.kind === 'plugin' && resource.pluginId === 'aif-chat' && (resource.itemId === 'handoff:draft/' + m.activation || resource.itemId === 'handoff:' + threadId + '/' + m.activation)))) continue;
        acceptedRequests.add(request.data.requestId);
        const text = request.data.input.flatMap(p => {
          if (p.type !== 'text' || p.visibility === 'agent-only') return [];
          let visible = p.text;
          for (const {start,end,resource} of [...p.mentions ?? []].sort((a,b) => b.start-a.start)) {
            if (resource.kind === 'plugin' && resource.pluginId === 'aif-chat' && (resource.itemId === 'handoff:' + threadId + '/' + m.activation || resource.itemId === 'handoff:draft/' + m.activation))
              visible = visible.slice(0,start) + visible.slice(end);
          }
          return [visible];
        }).join('');
        const refs = [threadId + '#msg=' + request.seq, ...request.data.input.flatMap((p,i) => p.type === 'text' ? [] : [threadId + '#msg=' + request.seq + '/input/' + i])];
        if (m.runId) {
          const run = this.store.get(m.runId);
          if (run.phase !== 'grilling') {
            if (row.seq > (m.readThrough ?? m.since)) this.answer(run,text,request.seq);
            continue;
          }
        }
        turns.add(row.scope.turnId);
        const directExistingPlan = !m.runId && !!extractRequestedPlanRef(text);
        if (!m.runId) {
          const run = this.store.start({ threadId, environmentId: m.environmentId, projectId: m.projectId, hostId: m.hostId, branch: m.branch,
            initialPhase: m.settings.explore === false || directExistingPlan ? 'planning' : 'grilling', request: text, messageId: request.data.requestId, contextRefs: refs, constraints: [], settings: m.settings, limits: m.settings });
          m.runId = run.id; m.mode = 'active';
          this.db.prepare("DELETE FROM handoff_profiles WHERE scope='task' AND owner=?").run(threadId);
        }
        if (m.settings.explore === false || directExistingPlan) { turns.delete(row.scope.turnId); continue; }
        const attemptId = m.activation + '/' + request.data.requestId;
        this.db.prepare(`INSERT OR IGNORE INTO handoff_attempts(id,runId,role,round,state,environmentId,resume,threadId,turnId,requestId,sessionId,requested,effective,message)
          VALUES (?,?,'grilling',1,'sent',?,'resume_if_available',?,?,?,?,?,?,?)`).run(attemptId,m.runId,m.environmentId,threadId,row.scope.turnId,
          request.data.requestId,row.data.providerThreadId,JSON.stringify(m.planner),JSON.stringify(request.data.execution),text);
        this.record(m.runId, threadId, request.seq, 'owner', text, null);
      } else if (m.runId && row.scope.kind === 'turn' && turns.has(row.scope.turnId)) {
        if (row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) {
          const text = row.data.item.text;
          this.record(m.runId, threadId, row.seq, 'planner', text, grillingContainsQuestion(text) ? text : null,row.scope.turnId);
        } else if (row.type === 'system/userQuestion/lifecycle' || row.type === 'system/interaction/lifecycle') {
          const q = row.type === 'system/userQuestion/lifecycle' ? row.data : row.data.interaction;
          if (q.payload.kind !== 'user_question') continue;
          const prompt = q.payload.questions.map(p => p.prompt).join('\n');
          this.record(m.runId, threadId, row.seq, q.status, JSON.stringify(q.resolution ?? q.payload), q.status === 'pending' ? prompt : null);
        } else if (row.type === 'turn/completed') {
          this.db.prepare("UPDATE handoff_attempts SET state=? WHERE runId=? AND role='grilling' AND turnId=? AND state='sent'")
            .run(row.data.status === 'completed' ? 'completed' : 'interrupted',m.runId,row.scope.turnId);
          if (row.data.status !== 'completed') this.record(m.runId,threadId,row.seq,'interrupted','Интервью прервано.',null);
        }
      }
    }
    m.readThrough = rows.at(-1)?.seq;
    if (original !== JSON.stringify(m)) this.save(threadId,m);
  }

  private record(runId: string, threadId: string, seq: number, kind: string, text: string, question: string | null, turnId?: string) {
    const key = 'seq-' + seq;
    const insert = this.db.prepare('INSERT OR IGNORE INTO handoff_messages VALUES (?,?,?,?)')
      .run(threadId,key,runId,JSON.stringify({ kind,text,seq,turnId }));
    if (!insert.changes) return;
    const run = this.store.get(runId);
    this.store.transition({ runId, eventId: key, phase: run.phase, revision: run.revision, decision: kind, basis: threadId + '#msg=' + seq },
      { question, reason: ['interrupted','selection_mismatch'].includes(kind) ? text : kind === 'owner' ? null : run.reason });
    this.bb.rpc.experimental_invalidate([threadTag(threadId)]);
  }
}
