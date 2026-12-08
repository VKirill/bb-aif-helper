import { HandoffAttemptError } from './handoff-store.ts';
import type { WorkerCopy } from './handoff-execution.ts';
import { WORKTREE_PROVIDER_ID,worktreeInputs } from './worktree-provider.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { threadTag } from './live-updates.ts';
import { turnModel } from './child-model.ts';
import { HandoffStore, type AttemptSpec, type Selection } from './handoff-store.ts';
import type { HandoffRun } from './model.ts';

type Threads = BbPluginApi['sdk']['threads'];
type Thread = Awaited<ReturnType<Threads['get']>>;
type Events = Awaited<ReturnType<Threads['events']['list']>>;
type Attempt = {
  id: string; runId: string; role: AttemptSpec['role']; taskId: string | null; round: number;
  candidate: string | null; planVersion: string | null; environmentId: string; resume: string;
  state: string; message: string; requested: string; threadId: string | null; reason: string | null;
};
const active = "state IN ('reserved','sent','uncertain')";
const spawnRejected = 'BB отклонил запуск исполнителя до выдачи задания.';
const isSettledStatus = (status: string | null | undefined) => status === 'idle' || status === 'error';
const isInFlightStatus = (status: string | null | undefined) =>
  status === 'active' || status === 'starting' || status === 'pending' || status === 'stopping';

function isWorktreeSpawnRejected(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'BbHttpError' || !('status' in error) || !('code' in error)) return false;
  if (error.status === 400) {
    return error.code === 'environment_provider_rejected' || /environment provider|worktree/i.test(error.message);
  }
  return error.status === 409 && (error.code === 'environment_provider_rejected' ||
    (error.code === 'invalid_request' && error.message === 'HTTP 409: No project source configured for this host'));
}

function isSpawnRejected(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'BbHttpError' || !('status' in error) || !('code' in error)) return false;
  // Only BB refusals known to precede the first dispatch settle a possibly delivered spawn.
  if (error.status === 400) return true;
  if (error.status === 404) return error.code === 'project_not_found' || error.code === 'thread_not_found';
  return isWorktreeSpawnRejected(error);
}

function isMissingThreadError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  if (status === 404) return true;
  if (typeof code === 'string' && /not_found|deleted|missing/i.test(code)) return true;
  return /\b404\b|thread\s+not\s+found|not\s+found|deleted/i.test(error.message);
}
const textMatches = (parts: readonly { type: string; text?: string }[], message: string) =>
  parts.some(part => part.type === 'text' && (part.text === message || (message.startsWith('/plan ') && part.text === message.slice(6))));

function evidence(rows: Events, message: string) {
  const requests = rows.filter(
    (row): row is Extract<Events[number], { type: 'client/turn/requested' }> =>
      row.type === 'client/turn/requested' && textMatches(row.data.input, message),
  );
  if (!requests.length) return null;
  let request = requests[0];
  if (requests.length > 1) {
    const knownIds = new Set<string>([requests[0].data.requestId]);
    for (let i = 1; i < requests.length; i++) {
      const candidate = requests[i];
      const retryOf = (candidate.data as { retryOfRequestId?: string | null }).retryOfRequestId;
      if (!retryOf || !knownIds.has(retryOf)) {
        throw new PermanentAttemptError('В истории несколько отправок одного задания.');
      }
      knownIds.add(candidate.data.requestId);
      request = candidate;
    }
  }
  const accepted = rows.find(row => row.type === 'turn/input/accepted' && row.data.clientRequestId === request.data.requestId);
  const scope = accepted?.scope;
  const turn = scope?.kind === 'turn' ? rows.filter(row => row.scope.kind === 'turn' && row.scope.turnId === scope.turnId) : [];
  const completed = turn.find(row => row.type === 'turn/completed');
  const output = turn.filter(row => row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId).at(-1);
  const nextRequest = rows.find(row => row.type === 'client/turn/requested' && row.seq > request.seq);
  const range = rows.filter(row => row.seq >= request.seq && row.seq < (nextRequest?.seq ?? Infinity) && row.seq <= (completed?.seq ?? Infinity)
    && (row.scope.kind === 'thread' || row.scope.turnId === (scope?.kind === 'turn' ? scope.turnId : undefined)));
  return { requestId: request.data.requestId, turnId: scope?.kind === 'turn' ? scope.turnId : null,
    sessionId: accepted?.type === 'turn/input/accepted' ? accepted.data.providerThreadId : null,
    ...turnModel(range), latest: !nextRequest, status: completed?.data.status,
    output: output?.type === 'item/completed' && output.data.item.type === 'agentMessage' ? output.data.item.text : null };
}

export class HandoffRuntime {
  private static readonly AUTO_RETRY_ROLES = new Set<AttemptSpec['role']>(['verify', 'review', 'tests', 'security', 'check', 'task_check', 'improve', 'peer']);
  private running: Promise<void> | null = null;
  private uncertainSince = new Map<string, number>();
  private stopSince = new Map<string, number>();
  private retryDueAt = new Map<string, number>();
  constructor(
    private store: HandoffStore,
    private bb: BbPluginApi,
    private stallTimeoutMs = 15 * 60_000,
    private uncertainStopTimeoutMs = 30_000,
    private autoRetryLimit = 2,
    private autoRetryBackoffMs = 15_000,
    private resolveSkillPath?: (run: HandoffRun, environmentId: string, skill: string) => Promise<string | null>,
  ) {}
  private get db() { return this.store.db; }
  private get threads() { return this.bb.sdk.threads; }

  attempts(runId: string) {
    return this.db.prepare(`SELECT id,role,taskId,round,state,reason,threadId,requestId,turnId,sessionId,requested,effective,reportedModel,fallback
      FROM handoff_attempts WHERE runId=? ORDER BY rowid`).all(runId) as Array<Pick<Attempt, 'id' | 'role' | 'taskId' | 'round' | 'state' | 'reason' | 'threadId' | 'requested'> & {
        requestId: string | null; turnId: string | null; sessionId: string | null; effective: string | null; reportedModel: string | null; fallback: string | null;
      }>;
  }

  async serve(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.sweep();
      } catch (error) {
        this.bb.log.warn(`handoff runtime sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await delay(1500, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  }

  sweep() {
    this.running ??= this.reconcileAll().finally(() => { this.running = null; });
    return this.running;
  }

  private async reconcileAll() {
    const changed = new Set<string>();
    const attempts = this.db.prepare('SELECT * FROM handoff_attempts WHERE role<>\'grilling\' AND ' + active + ' ORDER BY rowid').all() as Attempt[];
    for (const attempt of attempts) {
      const before = this.attemptState(attempt.id);
      const beforeRun = this.store.get(attempt.runId);
      try { await this.reconcile(attempt); }
      catch (error) {
        if (error instanceof PermanentAttemptError) {
          this.failAttempt(attempt, this.store.get(attempt.runId), error.message, { allowAutoRetry: false });
        } else {
          if (!(error instanceof EvidenceError)) this.bb.log.warn(`handoff attempt=${attempt.id} error=${error instanceof Error ? error.message : String(error)}`);
          this.note(attempt, error instanceof EvidenceError ? error.message : 'Не удалось сверить исполнителя с BB.');
        }
      }
      const afterRun = this.store.get(attempt.runId);
      if (before !== this.attemptState(attempt.id) || beforeRun.revision !== afterRun.revision) changed.add(afterRun.threadId);
    }
    const stopping = this.db.prepare("SELECT id FROM handoff_runs WHERE active=1 AND json_extract(value,'$.stopping')=1").all() as { id: string }[];
    for (const { id } of stopping) {
      try {
        this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason=NULL WHERE runId=? AND role='grilling' AND " + active).run(id);
        if (this.db.prepare('SELECT 1 FROM handoff_attempts WHERE runId=? AND ' + active).get(id)) continue;
        const run = this.store.get(id);
        changed.add(run.threadId);
        this.store.transition({ runId: id, phase: run.phase, revision: run.revision, eventId: 'stopped-' + run.revision,
          decision: 'stopped', basis: 'BB подтвердил остановку исполнителей.' }, { phase: 'stopped', stopping: false, reason: null });
      } catch (error) {
        this.bb.log.warn(`handoff finalize stop run=${id} error=${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (changed.size) this.bb.rpc.experimental_invalidate([...changed].map(threadTag));
  }

  private attemptState(id: string) {
    return JSON.stringify(this.db.prepare('SELECT state,reason,threadId,turnId,effective,reportedModel FROM handoff_attempts WHERE id=?').get(id));
  }

  stop(runId: string) {
    const run = this.store.get(runId);
    if (!run.stopping && run.phase !== 'stopped') {
      this.store.transition({ runId, phase: run.phase, revision: run.revision,
        eventId: 'stop-' + run.revision, decision: 'stop', basis: 'Команда владельца.' }, { stopping: true, reason: 'Ожидается остановка исполнителей.' });
      this.bb.rpc.experimental_invalidate([threadTag(run.threadId)]);
    }
    return this.sweep();
  }

  private async tryStopThread(threadId: string) {
    try { await this.threads.stop({ threadId }); } catch {}
  }

  private async findRunningCommand(threadId: string, turnId: string | null): Promise<string | null> {
    try {
      const recent = await this.threads.events.list({
        threadId,
        order: 'desc',
        limit: '40',
        types: ['item/started', 'item/completed'],
      });
      const completedIds = new Set<string>();
      for (const row of recent) {
        if (row.type === 'item/completed' && row.data.item.type === 'commandExecution' && row.data.item.id) {
          completedIds.add(row.data.item.id);
        }
      }
      for (const row of recent) {
        if (turnId && row.scope.kind === 'turn' && row.scope.turnId !== turnId) continue;
        if (row.type === 'item/started' && row.data.item.type === 'commandExecution') {
          if (!row.data.item.id || !completedIds.has(row.data.item.id)) {
            const cmd = row.data.item.command?.trim();
            if (cmd) return cmd;
          }
        }
      }
    } catch {}
    return null;
  }

  private async lastActivityAt(t: Thread, rows: Events): Promise<number | null> {
    let latestCreatedAt = 0;
    for (const row of rows) {
      const ts = (row as { createdAt?: unknown }).createdAt;
      if (typeof ts === 'number' && ts > latestCreatedAt) latestCreatedAt = ts;
    }
    try {
      const latest = await this.threads.events.list({ threadId: t.id, order: 'desc', limit: '1' });
      const ts = (latest[0] as { createdAt?: unknown } | undefined)?.createdAt;
      if (typeof ts === 'number' && ts > latestCreatedAt) latestCreatedAt = ts;
    } catch { /* fall back to history rows or thread timestamp */ }
    if (latestCreatedAt > 0) return latestCreatedAt;
    return typeof t.updatedAt === 'number' && t.updatedAt > 0 ? t.updatedAt : null;
  }

  private failAttempt(a: Attempt, run: HandoffRun, reason: string, options: { allowAutoRetry: boolean }) {
    this.uncertainSince.delete(a.id);
    this.stopSince.delete(a.id);
    this.retryDueAt.delete(a.id);
    let scheduledRetry: { id: string; attemptNo: number } | null = null;
    this.db.transaction(() => {
      const updated = this.db.prepare("UPDATE handoff_attempts SET state='failed', reason=? WHERE id=? AND " + active).run(reason, a.id);
      if (!updated.changes) return;
      const latestRun = this.store.get(run.id);
      const canAutoRetry = options.allowAutoRetry
        && !latestRun.stopping
        && !this.store.recovery(latestRun)
        && HandoffRuntime.AUTO_RETRY_ROLES.has(a.role)
        && this.autoRetryLimit > 0;
      if (canAutoRetry) {
        const failedCount = (this.db.prepare(
          "SELECT COUNT(*) AS n FROM handoff_attempts WHERE runId=? AND role=? AND round=? AND COALESCE(taskId,'')=COALESCE(?,'') AND state='failed'",
        ).get(a.runId, a.role, a.round, a.taskId) as { n: number }).n;
        if (failedCount <= this.autoRetryLimit) {
          const cleanMessage = a.message.replace(/^\/plan /, '').replace(/\n<!-- handoff-attempt:[\w-]+ -->$/, '');
          this.store.transition(
            { runId: latestRun.id, phase: latestRun.phase, revision: latestRun.revision, eventId: 'auto-retry-' + latestRun.revision, decision: 'auto_retry', basis: `${a.role} ${a.id} (${failedCount}/${this.autoRetryLimit}): ${reason}` },
            { reason: null },
            { role: a.role, round: a.round, taskId: a.taskId, selection: JSON.parse(a.requested), resume: 'never', environmentId: a.environmentId, message: cleanMessage },
          );
          const created = this.db.prepare('SELECT id FROM handoff_attempts WHERE runId=? ORDER BY rowid DESC LIMIT 1').get(latestRun.id) as { id: string } | undefined;
          if (created) scheduledRetry = { id: created.id, attemptNo: failedCount };
          return;
        }
      }
      const receiptRow = this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='task_result' AND version=?")
        .get(a.runId, a.id) as { value: string } | undefined;
      const receipt = receiptRow ? (JSON.parse(receiptRow.value) as { applied?: boolean; inCheckoutFix?: boolean }) : null;
      const inCheckout = Boolean(receipt?.applied || receipt?.inCheckoutFix);
      this.store.pause(latestRun, new HandoffAttemptError(a.id, reason, inCheckout));
    }).immediate();
    if (scheduledRetry) {
      const retry = scheduledRetry as { id: string; attemptNo: number };
      const delayMs = this.autoRetryBackoffMs * retry.attemptNo;
      if (delayMs > 0) this.retryDueAt.set(retry.id, Date.now() + delayMs);
      this.bb.log.warn(`handoff auto-retry role=${a.role} attempt=${a.id} -> ${retry.id} (${retry.attemptNo}/${this.autoRetryLimit}) delayMs=${delayMs}`);
    } else {
      this.bb.log.warn(`handoff paused attempt=${a.id} role=${a.role} reason=${reason}`);
    }
  }

  private note(a: Attempt, reason: string) {
    if (a.reason === reason) return;
    this.db.prepare('UPDATE handoff_attempts SET reason=? WHERE id=? AND ' + active).run(reason, a.id);
    this.bb.log.warn(`handoff attempt=${a.id} state=${a.state}`);
  }

  private async history(threadId: string) {
    const rows: Events = [];
    let afterSeq: string | undefined;
    while (true) {
      const page = await this.threads.events.list({ threadId, order: 'asc', limit: '100', afterSeq,
        types: ['client/turn/requested', 'turn/input/accepted', 'turn/completed', 'item/completed', 'provider/modelFallback'] });
      rows.push(...page);
      if (page.length < 100) return rows;
      const last = String(page.at(-1)!.seq);
      if (last === afterSeq) throw new PermanentAttemptError('BB не вернул следующую страницу журнала.');
      afterSeq = last;
    }
  }

  private workerCopy(a: Attempt): WorkerCopy|null {
    const row=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='worker_copy' AND version=?").get(a.runId,a.id) as {value:string}|undefined;
    return row?JSON.parse(row.value):null;
  }
  private sequential(a:Attempt, rejected?:string) {
    this.db.transaction(()=>{
      this.db.prepare("INSERT OR IGNORE INTO handoff_versions VALUES (?,'execution','sequential',?)").run(a.runId,JSON.stringify('Сбой запуска параллельной группы.'));
      this.db.prepare("UPDATE handoff_attempts SET state='cancelled',reason='Последовательный остаток плана' WHERE runId=? AND role='coder' AND state='reserved'").run(a.runId);
      if (rejected) this.db.prepare("UPDATE handoff_attempts SET state='failed',reason=?,environmentId=? WHERE id=? AND state='uncertain'")
        .run(rejected,a.environmentId,a.id);
    }).immediate();
  }
  private async matchesCopy(id:string,run:HandoffRun,spec:WorkerCopy) {
    const env=await this.bb.sdk.environments.get({environmentId:id});
    const inputs=worktreeInputs.safeParse(env.environmentProviderSelection?.inputs);
    return env.projectId===run.projectId && env.hostId===run.hostId && env.environmentProviderId===WORKTREE_PROVIDER_ID && inputs.success &&
      inputs.data.ref===spec.ref && inputs.data.basePath===spec.basePath && inputs.data.name===spec.name;
  }
  private ownsThread(t: Pick<Thread, 'parentThreadId' | 'projectId' | 'environmentId'>, a: Attempt, run: HandoffRun) {
    return t.parentThreadId === run.threadId && t.projectId === run.projectId && t.environmentId === a.environmentId;
  }

  private async target(a: Attempt, run: HandoffRun, expectedProviderId?: string) {
    if (a.resume !== 'resume_if_available' || !['planner','improve','coder','task_check'].includes(a.role)) return null;
    const previous = this.db.prepare(`SELECT threadId FROM handoff_attempts WHERE runId=? AND taskId IS ? AND role=? AND environmentId=?
      AND state='completed' AND sessionId IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(run.id, a.taskId,a.role==='task_check'?'coder':a.role,a.environmentId) as { threadId: string } | undefined;
    if (!previous) return null;
    let t: Thread;
    try {
      t = await this.threads.get({ threadId: previous.threadId });
    } catch (error) {
      if (isMissingThreadError(error)) return null;
      throw error;
    }
    if (!this.ownsThread(t, a, run) || t.archivedAt || t.deletedAt || t.status === 'error') return null;
    if (expectedProviderId && t.providerId !== expectedProviderId) return null;
    if (t.status !== 'idle' || t.queuedMessageCount) throw new EvidenceError('Сессия ещё занята.');
    return t;
  }

  private async supportsPlanMode(environmentId: string, providerId: string): Promise<boolean> {
    try {
      const providers = await this.bb.sdk.providers.list({ environmentId });
      const provider = providers.find(p => p.id === providerId);
      if (!provider) return ['codex', 'claude-code'].includes(providerId);
      const plan = provider.composerActions.find(action => action.kind === 'plan');
      return plan?.kind === 'plan' && plan.command.trigger === '/' && plan.command.name === 'plan';
    } catch {
      return ['codex', 'claude-code'].includes(providerId);
    }
  }

  private async resolveSkillDispatch(
    run: HandoffRun,
    environmentId: string,
    providerId: string,
    text: string,
    skillOffset: number,
  ): Promise<{
    mention: {
      start: number;
      end: number;
      resource: {
        kind: 'command';
        trigger: '/' | '$';
        name: string;
        source: 'skill';
        origin: 'builtin' | 'project' | 'user';
        label: string;
        argumentHint: string | null;
      };
    } | null;
    fallbackPath: string | null;
  }> {
    const match = /^([/$])(aif(?:-[a-z0-9]+)*)(?=\s|$)/.exec(text.slice(skillOffset));
    if (!match) return { mention: null, fallbackPath: null };
    const trigger = match[1] as '/' | '$';
    const name = match[2]!;
    const start = skillOffset;
    const end = skillOffset + match[0].length;
    try {
      const { commands } = await this.bb.sdk.projects.commands({ projectId: run.projectId, environmentId, provider: providerId });
      const skill = commands.find(c => c.source === 'skill' && c.name === name);
      if (skill) {
        return {
          mention: {
            start,
            end,
            resource: {
              kind: 'command',
              trigger,
              name: skill.name,
              source: 'skill',
              origin: skill.origin,
              label: skill.name,
              argumentHint: skill.argumentHint ?? null,
            },
          },
          fallbackPath: null,
        };
      }
    } catch { /* projects.commands unavailable or unsupported */ }
    const fallbackPath = await this.resolveSkillPath?.(run, environmentId, name).catch(() => null) ?? null;
    return { mention: null, fallbackPath };
  }

  private async dispatch(a: Attempt, run: HandoffRun) {
    if (this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND id<>? AND (state='uncertain' OR (state='sent' AND reason IS NOT NULL))").get(run.id, a.id)) return;
    const selection = JSON.parse(a.requested) as Selection;
    if (!selection.model || !selection.providerId) {
      this.failAttempt(a, run, 'Выбор модели недоступен для этой попытки.', { allowAutoRetry: false });
      return;
    }
    const target = await this.target(a, run, selection.providerId);
    const execution = { model: selection.model, reasoningLevel: selection.reasoningLevel ?? undefined,
      ...(selection.serviceTier ? { serviceTier: selection.serviceTier } : {}) };
    let targetInput: Array<{ type: 'text'; text: string; mentions: Array<{ start: number; end: number; resource: { kind: 'command'; trigger: '/' | '$'; name: string; source: 'skill'; origin: 'builtin' | 'project' | 'user'; label: string; argumentHint: string | null } }>; visibility?: 'agent-only' }> | null = null;
    let spawnSubmission: { prompt: string } | { input: Array<{ type: 'text'; text: string; mentions: Array<{ start: number; end: number; resource: { kind: 'command'; trigger: '/' | '$'; name: string; source: 'command' | 'skill'; origin: 'builtin' | 'project' | 'user'; label: string; argumentHint: string | null } }>; visibility?: 'agent-only' }> } | null = null;
    if (target) {
      const { mention, fallbackPath } = await this.resolveSkillDispatch(run, a.environmentId, selection.providerId, a.message, 0);
      targetInput = [{ type: 'text', text: a.message, mentions: mention ? [mention] : [] }];
      if (fallbackPath) {
        targetInput.push({
          type: 'text',
          text: `Skill contract fallback (not registered natively for this provider): read ${fallbackPath} before executing and follow its rules.`,
          mentions: [],
          visibility: 'agent-only',
        });
      }
    } else {
      const readOnly = ['peer','review','tests','security','check'].includes(a.role);
      const usePlanCommand = readOnly && a.message.startsWith('/plan ') && await this.supportsPlanMode(a.environmentId, selection.providerId);
      const primaryText = usePlanCommand ? a.message : (readOnly && a.message.startsWith('/plan ') ? a.message.slice(6) : a.message);
      const mentions: Array<{
        start: number;
        end: number;
        resource: {
          kind: 'command';
          trigger: '/' | '$';
          name: string;
          source: 'command' | 'skill';
          origin: 'builtin' | 'project' | 'user';
          label: string;
          argumentHint: string | null;
        };
      }> = usePlanCommand
        ? [{ start: 0, end: 5, resource: { kind: 'command', trigger: '/', name: 'plan', source: 'command', origin: 'builtin', label: 'plan', argumentHint: null } }]
        : [];
      const { mention: skillMention, fallbackPath } = await this.resolveSkillDispatch(run, a.environmentId, selection.providerId, primaryText, usePlanCommand ? 6 : 0);
      if (skillMention) mentions.push(skillMention);
      spawnSubmission = mentions.length > 0 || fallbackPath
        ? {
            input: [
              { type: 'text' as const, text: primaryText, mentions },
              ...(fallbackPath ? [{
                type: 'text' as const,
                text: `Skill contract fallback (not registered natively for this provider): read ${fallbackPath} before executing and follow its rules.`,
                mentions: [],
                visibility: 'agent-only' as const,
              }] : []),
            ],
          }
        : { prompt: primaryText };
    }
    const freshRun = this.store.get(run.id);
    if (freshRun.stopping || this.store.recovery(freshRun)) return;
    // Commit the uncertain boundary right before crossing the process boundary, including the resume destination.
    if (!this.db.prepare("UPDATE handoff_attempts SET state='uncertain', threadId=?, reason=NULL WHERE id=? AND state='reserved' AND reason IS NOT ?")
      .run(target?.id ?? null, a.id, spawnRejected).changes) return;
    this.bb.log.debug(`handoff dispatch attempt=${a.id} model=${selection.model}`);
    if (target) {
      try {
        await this.threads.send({ threadId: target.id, input: targetInput!, mode: 'start', ...execution });
      } catch (error) {
        if (!isSpawnRejected(error)) throw error;
        const detail = error instanceof Error && error.message ? `${spawnRejected} ${error.message}` : spawnRejected;
        this.db.prepare("UPDATE handoff_attempts SET state='reserved', threadId=NULL, reason=? WHERE id=? AND state='uncertain'")
          .run(spawnRejected, a.id);
        this.store.pause(this.store.get(run.id), new Error(detail));
        this.bb.log.warn(`handoff send rejected attempt=${a.id}`);
        return;
      }
    } else {
      const copy=this.workerCopy(a);
      let thread:Thread;
      try {
        thread=await this.threads.spawn({projectId:run.projectId,parentThreadId:run.threadId,environment:copy?
          {type:'provider',environmentProviderId:WORKTREE_PROVIDER_ID,inputs:copy,machine:{type:'existing',hostId:run.hostId}}:
          {type:'reuse',environmentId:a.environmentId},
        providerId: selection.providerId, title: 'Handoff · ' + a.role, ...spawnSubmission!, parentNotifications: 'off', ...execution });
      } catch(error) {
        const worktreeRejected = !!copy && isWorktreeSpawnRejected(error);
        const rejected = isSpawnRejected(error);
        if (copy && (worktreeRejected || !rejected)) this.sequential(a, worktreeRejected ? spawnRejected : undefined);
        if (!rejected) throw error;
        if (worktreeRejected) {
          this.bb.log.warn(`handoff worktree spawn rejected attempt=${a.id}`);
          return;
        }
        // A non-worktree refusal (e.g. invalid provider/model/parent thread) pauses the run for owner recovery
        // while keeping the attempt reserved so Stop can cancel it immediately and Resume can retry it.
        const detail = error instanceof Error && error.message ? `${spawnRejected} ${error.message}` : spawnRejected;
        this.db.prepare("UPDATE handoff_attempts SET state='reserved',reason=? WHERE id=? AND state='uncertain'")
          .run(spawnRejected, a.id);
        this.store.pause(this.store.get(run.id), new Error(detail));
        this.bb.log.warn(`handoff spawn rejected attempt=${a.id}`);
        return;
      }
      if (thread.id) {
        a.threadId = thread.id;
        this.db.prepare("UPDATE handoff_attempts SET threadId=? WHERE id=? AND state='uncertain' AND threadId IS NULL").run(thread.id, a.id);
      }
      if(copy) {
        // BB can acknowledge spawn before provisioning attaches the worktree.
        // Reconcile the reserved copy by its recorded inputs and first request (threadId is already persisted above).
        if (!thread.environmentId) return;
        if(!await this.matchesCopy(thread.environmentId,run,copy)) {
          await this.tryStopThread(thread.id);
          this.sequential(a);
          this.failAttempt(a, this.store.get(run.id), 'BB не подтвердил общую базу и рабочую копию кодера.', { allowAutoRetry: false });
          return;
        }
        a.environmentId=thread.environmentId;
      }
      if (!this.ownsThread(thread, a, run)) {
        await this.tryStopThread(thread.id);
        this.failAttempt(a, this.store.get(run.id), 'BB вернул исполнителя в другой среде.', { allowAutoRetry: false });
        return;
      }
      a.threadId = thread.id;
    }
    const finalThreadId = target?.id ?? a.threadId;
    this.db.prepare("UPDATE handoff_attempts SET state='sent', threadId=?, environmentId=?, reason=NULL WHERE id=? AND state='uncertain'").run(finalThreadId,a.environmentId,a.id);
    if (finalThreadId && this.store.get(run.id).stopping) {
      await this.tryStopThread(finalThreadId);
    }
  }

  private async locate(a: Attempt, run: HandoffRun) {
    if (a.threadId) {
      let t: Thread;
      try {
        t = await this.threads.get({ threadId: a.threadId });
      } catch (error) {
        if (isMissingThreadError(error)) throw new ThreadDeletedError('Тред исполнителя был удалён или недоступен в BB.');
        throw error;
      }
      if ((t as { deletedAt?: unknown }).deletedAt) throw new ThreadDeletedError('Тред исполнителя был удалён.');
      const copy = a.state === 'uncertain' && a.environmentId === run.environmentId ? this.workerCopy(a) : null;
      if (copy) {
        if (!t.environmentId) return null;
        if (!await this.matchesCopy(t.environmentId, run, copy)) {
          this.sequential(a, 'Не удалось создать рабочую копию.');
          return null;
        }
        a.environmentId = t.environmentId;
      }
      if (!this.ownsThread(t, a, run)) throw new PermanentAttemptError('Родитель или среда треда изменились.');
      return t;
    }
    const copy=this.workerCopy(a);
    if(copy){
      const envs=await this.bb.sdk.environments.list({projectId:run.projectId,hostId:run.hostId,environmentProviderId:WORKTREE_PROVIDER_ID});
      const matches=envs.filter(e=>{
        const i=worktreeInputs.safeParse(e.environmentProviderSelection?.inputs);
        return i.success && i.data.name===copy.name && i.data.basePath===copy.basePath && i.data.ref===copy.ref;
      });
      if(matches.length!==1)return null;
      a.environmentId=matches[0].id;
      if(matches[0].status==='error'){
        this.sequential(a,'Не удалось создать рабочую копию.');
        return null;
      }
    }
    const summary = await this.threads.childSummary({ threadId: run.threadId });
    if (!summary.nonDeletedChildCount) return null;
    const matches: Thread[] = [];
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const children = await this.threads.list({ parentThreadId: run.threadId, projectId: run.projectId, includeHidden: true, archived, offset, limit: 100 });
        for (const t of children) {
          if (!this.ownsThread(t, a, run)) continue;
          const rows = await this.history(t.id);
          const first = rows.find(row => row.type === 'client/turn/requested');
          if (first?.type === 'client/turn/requested' && textMatches(first.data.input, a.message)) matches.push(await this.threads.get({ threadId: t.id }));
        }
        if (children.length < 100) break;
      }
    }
    if (matches.length > 1) throw new PermanentAttemptError('Несколько тредов содержат маркер попытки.');
    return matches[0] ?? null;
  }

  private async reconcile(a: Attempt) {
    const run = this.store.get(a.runId);
    if (a.state === 'reserved') {
      if (run.stopping) {
        this.retryDueAt.delete(a.id);
        this.db.prepare("UPDATE handoff_attempts SET state='cancelled' WHERE id=? AND state='reserved'").run(a.id);
      } else if (!this.store.recovery(run) && a.reason !== spawnRejected) {
        const dueAt = this.retryDueAt.get(a.id);
        if (dueAt && Date.now() < dueAt) return;
        if (dueAt) this.retryDueAt.delete(a.id);
        await this.dispatch(a, run);
      }
      return;
    }
    let t: Thread | null;
    try {
      t = await this.locate(a, run);
    } catch (error) {
      if (!(error instanceof ThreadDeletedError)) throw error;
      this.uncertainSince.delete(a.id);
      this.retryDueAt.delete(a.id);
      const latestRun = this.store.get(run.id);
      if (latestRun.stopping) {
        this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason=NULL WHERE id=?").run(a.id);
        return;
      }
      this.failAttempt(a, latestRun, error.message, { allowAutoRetry: false });
      return;
    }
    if (!t) {
      const latestRun = this.store.get(run.id);
      if (latestRun.stopping && a.state === 'uncertain' && !a.threadId) {
        const since = this.uncertainSince.get(a.id) ?? Date.now();
        this.uncertainSince.set(a.id, since);
        if (Date.now() - since >= this.uncertainStopTimeoutMs) {
          this.uncertainSince.delete(a.id);
          this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason=NULL WHERE id=? AND state='uncertain' AND threadId IS NULL").run(a.id);
          return;
        }
      } else if (!latestRun.stopping && a.state === 'uncertain') {
        const since = this.uncertainSince.get(a.id) ?? Date.now();
        this.uncertainSince.set(a.id, since);
        const uncertainTimeoutMs = Math.max(this.uncertainStopTimeoutMs * 2, 100);
        if (Date.now() - since >= uncertainTimeoutMs) {
          // Escalate/pause without auto-spawning a blind duplicate while first spawn outcome is unproven.
          this.failAttempt(a, latestRun, 'Исход запуска не подтверждён журналом BB.', { allowAutoRetry: false });
          return;
        }
      }
      throw new EvidenceError('Исход запуска не подтверждён журналом BB.');
    }
    const rows=await this.history(t.id);
    const trace=evidence(rows,a.message);
    if(a.role==='task_check' && trace && !trace.output && trace.status==='completed' && rows.some(r=>r.type==='item/completed'&&r.scope.kind==='turn'&&r.scope.turnId===trace.turnId&&r.data.item.type==='commandExecution'))
      trace.output='Команды записаны в журнал BB.';
    const queue = await this.threads.queuedMessages.list({ threadId: t.id });
    const owned = queue.filter(entry => textMatches(entry.content, a.message));
    if (this.store.get(run.id).stopping) {
      if (!trace && !owned.length && a.state !== 'sent') {
        const since = this.uncertainSince.get(a.id) ?? Date.now();
        this.uncertainSince.set(a.id, since);
        if (Date.now() - since >= this.uncertainStopTimeoutMs) {
          this.uncertainSince.delete(a.id);
          this.db.prepare("UPDATE handoff_attempts SET state='cancelled', threadId=?, reason=NULL WHERE id=?").run(t.id, a.id);
          return;
        }
        throw new EvidenceError('Остановка ждёт подтверждения отправки.');
      }
      for (const item of owned) await this.threads.queuedMessages.delete({ threadId: t.id, queuedMessageId: item.id });
      const foreignTurnActive = !!trace && (!!trace.status || !trace.latest);
      const queuedOnly = !trace && owned.length > 0;
      if (!foreignTurnActive && !queuedOnly) {
        await this.tryStopThread(t.id);
        const stopped = await this.threads.get({ threadId: t.id });
        if (!isSettledStatus(stopped.status) || !isSettledStatus(stopped.runtime.displayStatus)) {
          const since = this.stopSince.get(a.id) ?? Date.now();
          this.stopSince.set(a.id, since);
          // Only allow settling if host is unreachable (waiting-for-host/provisioning) after timeout;
          // NEVER silently release workspace locks while a live worker is still actively running.
          const unreachableHost = stopped.runtime.displayStatus === 'waiting-for-host' || stopped.runtime.displayStatus === 'provisioning';
          if (!unreachableHost || Date.now() - since < this.uncertainStopTimeoutMs) {
            throw new EvidenceError(Date.now() - since >= this.uncertainStopTimeoutMs
              ? 'BB не подтвердил остановку активного исполнителя — рабочая папка остаётся защищённой.'
              : 'BB ещё не подтвердил остановку.');
          }
          this.bb.log.warn(`handoff cancelled worker on unreachable host thread=${t.id} status=${stopped.status}/${stopped.runtime.displayStatus}`);
        }
      }
      if ((await this.threads.queuedMessages.list({ threadId: t.id })).some(item => textMatches(item.content, a.message))) throw new EvidenceError('Задание остаётся в очереди.');
      this.uncertainSince.delete(a.id);
      this.stopSince.delete(a.id);
      this.db.prepare("UPDATE handoff_attempts SET state='cancelled',threadId=?,reason=NULL WHERE id=?").run(t.id, a.id);
      return;
    }
    if (!trace) {
      if (!owned.length && isSettledStatus(t.status)) {
        const since = this.uncertainSince.get(a.id) ?? Date.now();
        this.uncertainSince.set(a.id, since);
        if (Date.now() - since >= this.uncertainStopTimeoutMs) {
          this.failAttempt(a, this.store.get(run.id), 'В журнале не подтверждена отправка задания.', { allowAutoRetry: false });
          return;
        }
      }
      throw new EvidenceError(owned.length ? 'Задание ожидает в очереди BB.' : 'В журнале ещё нет подтверждённой заявки.');
    }
    const selected = JSON.parse(a.requested) as Selection;
    const mismatch = selected.providerId !== t.providerId || (trace.execution && (selected.model !== trace.execution.model ||
      (selected.reasoningLevel !== null && selected.reasoningLevel !== trace.execution.reasoning))) || (trace.fallback && trace.fallback.to !== selected.model);
    let currentThread = t;
    if (!trace.status && !owned.length && t.status === 'idle') {
      try { currentThread = await this.threads.get({ threadId: t.id }); } catch {}
    }
    const inFlight = !trace.status && isInFlightStatus(currentThread.status);
    const activityAt = inFlight && this.stallTimeoutMs > 0 ? await this.lastActivityAt(currentThread, rows) : null;
    const stalled = inFlight && this.stallTimeoutMs > 0 && activityAt !== null && Date.now() - activityAt > this.stallTimeoutMs;
    const hungCmd = stalled ? await this.findRunningCommand(currentThread.id, trace.turnId) : null;
    const stallDetail = hungCmd ? ` (зависла команда: \`${hungCmd.replace(/\s+/g, ' ').slice(0, 120)}\`)` : '';
    const emptyOutput = trace.status === 'completed' && !trace.output?.trim();
    const errorWithoutCompletion = !trace.status && !owned.length && currentThread.status === 'error';
    let idleWithoutCompletion = false;
    if (!trace.status && !owned.length && currentThread.status === 'idle') {
      if (!trace.turnId) {
        // Brief idle before turn/input/accepted arrives — wait for grace window instead of failing on tick 1.
        const since = this.uncertainSince.get(a.id) ?? Date.now();
        this.uncertainSince.set(a.id, since);
        if (Date.now() - since >= this.uncertainStopTimeoutMs) idleWithoutCompletion = true;
      } else {
        // Turn was accepted and thread is now idle with empty queue — confirm across grace period so BB restart replays aren't falsely killed.
        const since = this.uncertainSince.get(a.id) ?? Date.now();
        this.uncertainSince.set(a.id, since);
        if (Date.now() - since >= this.uncertainStopTimeoutMs) idleWithoutCompletion = true;
      }
    } else {
      this.uncertainSince.delete(a.id);
    }
    const reason = mismatch ? 'Отправленный выбор модели или reasoning расходится со снимком роли.' :
      trace.status && trace.status !== 'completed' ? 'Попытка прервана. Требуется возобновление.' :
      emptyOutput ? 'Завершённый turn не содержит отчёта.' :
      errorWithoutCompletion ? 'Исполнитель завершился с ошибкой без отчёта.' :
      idleWithoutCompletion ? 'BB ожидает. Завершение этой попытки не подтверждено.' :
      stalled ? `Исполнитель не проявляет активности дольше ${Math.round(this.stallTimeoutMs / 60_000)} мин${stallDetail}. Попытка остановлена.` : null;
    this.db.prepare(`UPDATE handoff_attempts SET state='sent',threadId=?,environmentId=?,turnId=?,requestId=?,sessionId=?,effective=?,reportedModel=?,fallback=?,reason=? WHERE id=?`)
      .run(currentThread.id,a.environmentId, trace.turnId, trace.requestId, trace.sessionId, trace.execution ? JSON.stringify({ ...trace.execution, providerId: currentThread.providerId }) : null,
        trace.fallback?.to ?? null, trace.fallback ? JSON.stringify(trace.fallback) : null, reason, a.id);
    if (reason) {
      if ((mismatch || stalled) && trace.latest && !trace.status && isInFlightStatus(currentThread.status)) {
        await this.tryStopThread(currentThread.id);
        let afterStop: Thread = currentThread;
        try { afterStop = await this.threads.get({ threadId: currentThread.id }); } catch {}
        if (!isSettledStatus(afterStop.status)) {
          const since = this.stopSince.get(a.id) ?? Date.now();
          this.stopSince.set(a.id, since);
          if (Date.now() - since < this.uncertainStopTimeoutMs) {
            if (reason !== a.reason) this.bb.log.warn(`handoff stopping attempt=${a.id} role=${a.role} reason=${reason}`);
            return;
          }
          // Stop was not confirmed within grace period: pause the Run visibly WITHOUT spawning a duplicate worker.
          const unconfirmedReason = `${reason} BB не подтвердил остановку треда исполнителя — проверьте его вручную перед повтором.`;
          this.bb.log.warn(`handoff stop unconfirmed attempt=${a.id} thread=${currentThread.id} status=${afterStop.status}`);
          this.db.prepare("UPDATE handoff_attempts SET reason=? WHERE id=? AND state='sent'").run(unconfirmedReason, a.id);
          this.store.pause(this.store.get(run.id), new Error(unconfirmedReason));
          return;
        }
      }
      this.failAttempt(a, this.store.get(run.id), reason, { allowAutoRetry: !mismatch });
      return;
    }
    this.stopSince.delete(a.id);
    if (trace.status === 'completed' && trace.output?.trim()) {
      try {
        this.store.recordResult({ ...a, attemptId: a.id }, trace.output);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'Попытка устарела.') {
          this.db.prepare("UPDATE handoff_attempts SET state='cancelled', reason=? WHERE id=? AND state='sent'").run(message, a.id);
          return;
        }
        this.failAttempt(a, this.store.get(run.id), message, { allowAutoRetry: false });
      }
    }
  }
}
class EvidenceError extends Error {}
class PermanentAttemptError extends Error {}
class ThreadDeletedError extends Error {}
