import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { briefSchema, extractRequestedPlanRef, reportBlock, slugifyPlanTitle, type Brief, type Destination, type PlanOptions, type Manifest } from './handoff-plan-model.ts';
import { handoffWorkerHeader, parseStoredSettings, skillPrefix, type Settings } from './handoff-settings.ts';
import { HandoffAttemptError, type HandoffStore } from './handoff-store.ts';
import type { HandoffRun } from './model.ts';
import { threadTag } from './live-updates.ts';

export type PlanningOperations = {
  destination(run: HandoffRun, options: PlanOptions): Promise<Destination>;
  adoptExisting?(run: HandoffRun, options: PlanOptions, ref: string): Promise<{ destination: Destination; mode: PlanOptions['mode']; slug: string; manifest: Manifest } | null>;
  prepare(run: HandoffRun, options: PlanOptions, destination: Destination): Promise<unknown>;
  load(run: HandoffRun, options: PlanOptions, destination: Destination, brief: Brief): Promise<Manifest>;
};
type Packet = { brief: Brief; options: PlanOptions; destination: Destination };
const answer = z.discriminatedUnion('kind',[
  z.object({ kind: z.literal('written'), entry: z.string().min(1) }),
  z.object({ kind: z.literal('question'), question: z.string().trim().min(1), options: z.array(z.string().min(1)) }),
]);
export const briefInstructions = 'Заверши интервью итоговым блоком Markdown handoff-brief с JSON. Поля slug (английское имя темы через дефис), goal, constraints[], outOfScope[], criteria[], decisions[{seq,quote,decision}], references[{seq,quote}], facts[], proposals[], unknowns[], research (путь RESEARCH.md или null), reconciliation (boolean). В criteria перечисли наблюдаемое поведение продукта, которое предстоит подтвердить на Verify. Назначенные владельцем проверки последующих этапов сохрани целиком в decisions и constraints с указанием роли: Review получает ту же сводку. Для ссылок возьми seq и точную цитату из журнала исходного треда BB. Разреши относительные ссылки владельца на предыдущие варианты и включи дословную цитату в references. Пока решений недостаточно, задай вопрос без блока.';

export class HandoffPlanning {
  constructor(private store: HandoffStore, private bb: BbPluginApi, private ops: PlanningOperations) {}
  private get db() { return this.store.db; }

  private value<T>(run: HandoffRun, kind: string, version: string): T | null {
    const row = this.db.prepare('SELECT value FROM handoff_versions WHERE runId=? AND kind=? AND version=?').get(run.id,kind,version) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  }
  private save(run: HandoffRun, kind: string, version: string, value: unknown) {
    this.db.prepare('INSERT OR IGNORE INTO handoff_versions VALUES (?,?,?,?)').run(run.id,kind,version,JSON.stringify(value));
  }
  private event(run: HandoffRun, decision: string, basis: string) {
    return { runId: run.id, phase: run.phase, revision: run.revision, eventId: decision + '-' + run.revision, decision, basis };
  }
  improveContext(run: HandoffRun, write: (p: Packet,m: Manifest,after: Manifest['documents']) => Promise<Manifest>) {
    const p = this.value<Packet>(run,'planning','packet');
    if (!p) throw new Error('Пакет Run не найден.');
    const row = this.db.prepare('SELECT value FROM handoff_settings WHERE runId=?').get(run.id) as {value:string};
    return { root:p.destination.checkout, branch:p.destination.branch, settings: parseStoredSettings(JSON.parse(row.value)), brief:p.brief,
      read: () => this.ops.load(run,p.options,p.destination,p.brief),
      write: (m:Manifest, after:Manifest['documents']) => write(p,m,after) };
  }
  private async quotes(run: HandoffRun, brief: Brief) {
    const want = [...brief.decisions,...brief.references];
    if (/второй вариант|как выше|second option|as above/i.test(run.request) && !brief.references.length)
      throw new Error('В сводке отсутствует цитата варианта из исходной переписки.');
    const pending = new Set(want);
    let cursor = 0;
    while (pending.size) {
      const rows = await this.bb.sdk.threads.events.list({ threadId: run.threadId, afterSeq: String(cursor), order: 'asc', limit: '100',
        types: ['item/completed','client/turn/requested','system/userQuestion/lifecycle','system/interaction/lifecycle'] });
      for (const row of rows) {
        const owner = row.type === 'client/turn/requested' && row.data.initiator === 'user' && !row.data.senderThreadId && (!row.data.systemMessageKind || row.data.systemMessageKind === 'unlabeled');
        const q = row.type === 'system/userQuestion/lifecycle' ? row.data : row.type === 'system/interaction/lifecycle' ? row.data.interaction : null;
        const native = q?.resolution && 'kind' in q.resolution && q.resolution.kind === 'user_answer' ? Object.values(q.resolution.answers).flatMap(a => [...(a.selected ?? []), ...(a.freeText ? [a.freeText] : [])]).join('\n') : '';
        const text = native || (owner && row.type === 'client/turn/requested' ? row.data.input.flatMap(p => p.type === 'text' && p.visibility !== 'agent-only' ? [p.text] : []).join('') :
          row.type === 'item/completed' && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId ? row.data.item.text : '');
        for (const ref of pending) if (row.seq === ref.seq && text.includes(ref.quote) && (!('decision' in ref) || owner || native)) pending.delete(ref);
      }
      if (!pending.size) break;
      if (rows.length < 100 || rows.at(-1)!.seq <= cursor) throw new Error('Цитата сводки не подтверждена журналом исходного треда.');
      cursor = rows.at(-1)!.seq;
    }
  }

  async advance(threadId: string) {
    const run = this.store.latest(threadId);
    if (!run || run.stopping || !['grilling','planning'].includes(run.phase) || run.planVersion) return;
    const row = this.db.prepare('SELECT value FROM handoff_settings WHERE runId=?').get(run.id) as { value: string };
    const settings = parseStoredSettings(JSON.parse(row.value));
    if (!settings.planner) {
      if (run.phase === 'planning' && !this.store.recovery(run)) {
        this.store.pause(this.store.get(run.id), new Error('Не выбрана модель планировщика.'));
        this.bb.rpc.experimental_invalidate([threadTag(threadId)]);
      }
      return;
    }
    try {
      if (run.phase === 'grilling') await this.interview(run,settings);
      else if (!this.value(run,'planning','packet')) {
        const planRef = extractRequestedPlanRef(run.request);
        if (planRef && this.ops.adoptExisting) {
          const fallbackSlug = slugifyPlanTitle(planRef) || ('task-' + run.id.slice(0, 8));
          const probeOptions: PlanOptions = { runId: run.id, mode: settings.planMode, slug: fallbackSlug, git: settings.git,
            createBranch: false, baseBranch: settings.baseBranch, prefix: settings.branchPrefix, sourceBranch: run.branch };
          const adopted = await this.ops.adoptExisting(run, probeOptions, planRef);
          if (adopted) {
            const brief: Brief = { slug: adopted.slug, goal: run.request.trim() || planRef,
              constraints: run.constraints, criteria: [], outOfScope: [], decisions: [], references: [], facts: [],
              proposals: [], unknowns: [], research: null, reconciliation: false };
            const adoptedOptions: PlanOptions = { ...probeOptions, mode: adopted.mode, slug: adopted.slug };
            this.db.transaction(() => {
              const next = this.store.transition(
                this.event(run, 'adopt_plan', adopted.destination.entry),
                { phase: 'plan_ready', base: adopted.destination.base, planVersion: adopted.manifest.version, reason: null },
                undefined,
                adopted.destination,
              );
              if (next.phase === 'plan_ready' && !next.reason) {
                this.save(run, 'planning', 'packet', { brief, options: adoptedOptions, destination: adopted.destination });
                this.save(run, 'plan', adopted.manifest.version, adopted.manifest);
              }
            }).immediate();
            if (run.revision !== this.store.get(run.id).revision) this.bb.rpc.experimental_invalidate([threadTag(threadId)]);
            return;
          }
        }
        const slug = slugifyPlanTitle(run.request) || ('task-' + run.id.slice(0, 8));
        const brief: Brief = { slug, goal: run.request.trim() || run.contextRefs[0],
          constraints: run.constraints, criteria: [], outOfScope: [], decisions: [], references: [], facts: [],
          proposals: [], unknowns: [], research: null, reconciliation: false };
        await this.preparePlan(run,settings,brief);
      } else await this.plan(run,settings);
    } catch (e) {
      const latest = this.store.get(run.id);
      const reason = e instanceof Error ? e.message : 'Не удалось подготовить план.';
      if (latest.phase === 'planning') {
        if (!this.store.recovery(latest)) this.store.pause(latest, e);
      } else if (run.revision === latest.revision && run.reason !== reason) {
        this.store.transition(this.event(run,'planning_wait',reason),{ reason });
      }
    }
    if (run.revision !== this.store.get(run.id).revision) this.bb.rpc.experimental_invalidate([threadTag(threadId)]);
  }

  private async interview(run: HandoffRun, s: Settings) {
    if (run.question || run.reason === 'Отправленный выбор не совпал с выбором планировщика.') return;
    const last = this.db.prepare("SELECT turnId,state FROM handoff_attempts WHERE runId=? AND role='grilling' ORDER BY rowid DESC LIMIT 1").get(run.id) as { state: string; turnId: string } | undefined;
    if (last?.state !== 'completed') return;
    const msg = this.db.prepare("SELECT value FROM handoff_messages WHERE runId=? AND json_valid(value) AND json_extract(value,'$.kind')='planner' AND json_extract(value,'$.turnId')=? ORDER BY rowid DESC LIMIT 1").get(run.id,last.turnId) as { value: string } | undefined;
    const text = msg && JSON.parse(msg.value).text;
    if (typeof text !== 'string' || !text.includes('```handoff-brief'))
      throw new Error('Интервью завершилось без вопроса и итогового блока handoff-brief. Отправьте «Продолжи интервью» в этом чате.');
    const brief = briefSchema.parse(reportBlock('handoff-brief',text));
    await this.quotes(run,brief);
    await this.preparePlan(run,s,brief);
  }

  private async preparePlan(run: HandoffRun, s: Settings, brief: Brief) {
    const options: PlanOptions = { runId: run.id, mode: s.planMode, slug: brief.slug, git: s.git, createBranch: s.createPlanBranch,
      baseBranch: s.baseBranch, prefix: s.branchPrefix, sourceBranch: run.branch };
    const destination = await this.ops.destination(run,options);
    this.db.transaction(() => {
      const next = this.store.transition(this.event(run,'prepare_plan',destination.entry),{ phase: 'planning', base: destination.base, reason: null },undefined,destination);
      if (next.phase === 'planning' && !next.reason) this.save(run,'planning','packet',{ brief,options,destination });
    }).immediate();
  }

  private async plan(run: HandoffRun, s: Settings) {
    if (run.question) return;
    const p = this.value<Packet>(run,'planning','packet');
    if (!p) throw new Error('Пакет планирования Run не найден.');
    const attempt = this.db.prepare("SELECT a.id,a.state,a.reason,r.value FROM handoff_attempts a LEFT JOIN handoff_results r ON r.attemptId=a.id WHERE a.runId=? AND a.role='planner' AND a.state<>'cancelled' ORDER BY a.rowid DESC LIMIT 1")
      .get(run.id) as { id: string; state: string; reason: string | null; value: string | null } | undefined;
    let feedback = '';
    if (attempt) {
      if (attempt.state === 'failed') {
        this.store.pause(this.store.get(run.id), new HandoffAttemptError(attempt.id, attempt.reason ?? 'Планировщик не завершил работу.'));
        return;
      }
      if (attempt.state !== 'completed' || !attempt.value) return;
      const savedAnswer = this.value<string>(run,'answer',attempt.id);
      if (savedAnswer) feedback = 'Owner answered the planning question: ' + savedAnswer;
      else {
        try {
          if (/^```handoff-plan\b/m.test(attempt.value)) {
            const result = answer.parse(reportBlock('handoff-plan',attempt.value));
            if (result.kind === 'question') {
              const latest = await this.bb.sdk.threads.events.list({ threadId: run.threadId, order: 'desc', limit: '1' });
              this.db.transaction(() => {
                this.save(run,'question_after',attempt.id,latest[0]?.seq ?? 0);
                this.store.transition(this.event(run,'owner_question',attempt.id),{ question: [result.question,...result.options].join('\n'), reason: null });
              }).immediate();
              return;
            }
            if (result.entry !== p.destination.entry) throw new Error('Путь результата отличается от зарезервированного.');
          }
          const manifest = await this.ops.load(run,p.options,p.destination,p.brief);
          this.db.transaction(() => {
            this.save(run,'plan',manifest.version,manifest);
            this.store.transition(this.event(run,'plan_format',manifest.version),{ planVersion: manifest.version, phase: s.improve ? 'improving' : 'plan_ready', reason: null });
          }).immediate();
          return;
        } catch (e) {
          feedback = 'Fix the plan or final handoff-plan block: ' + (e instanceof Error ? e.message : String(e));
          const lastResetRow = this.db.prepare(
            "SELECT MAX(a.rowid) AS r FROM handoff_attempts a WHERE a.runId=? AND a.role='planner' AND (" +
            "EXISTS (SELECT 1 FROM handoff_versions v WHERE v.runId=a.runId AND v.kind='answer' AND v.version=a.id) OR " +
            "EXISTS (SELECT 1 FROM handoff_versions v WHERE v.runId=a.runId AND v.kind='recovery' AND json_extract(v.value,'$.attemptId')=a.id)" +
            ")",
          ).get(run.id) as { r: number | null } | undefined;
          const afterRow = lastResetRow?.r ?? 0;
          const failures = (this.db.prepare(
            "SELECT COUNT(*) AS n FROM handoff_attempts a WHERE a.runId=? AND a.role='planner' AND a.state='completed' AND a.rowid>? AND NOT EXISTS (SELECT 1 FROM handoff_versions v WHERE v.runId=a.runId AND v.kind='question_after' AND v.version=a.id)",
          ).get(run.id, afterRow) as { n: number }).n;
          if (failures >= 3) {
            this.store.pause(this.store.get(run.id), new HandoffAttemptError(attempt.id, `Планировщик не смог подготовить валидный план за ${failures} попытки: ${e instanceof Error ? e.message : String(e)}`));
            return;
          }
        }
      }
    } else await this.ops.prepare(run,p.options,p.destination);
    const d = p.destination;
    const prompt = [
      `${skillPrefix(s.planner?.providerId)}aif-plan ${s.planMode} @${d.entry}`,
      ...handoffWorkerHeader(run.id, d.checkout, s.git ? { branchPrepared: d.prepared, branchName: d.branch } : undefined),
      'Effective configuration for this run only: ' + JSON.stringify({ git:{ enabled:s.git,create_branches:false },paths:{ plan:d.plan,plans:d.plans } }),
      `Selected topic slug: ${p.options.slug}. Always write the final plan to ${d.entry}.`,
      s.git ? 'The coordinator prepared the branch — stay on it and preserve the working copy. Do NOT run git checkout -b.' : 'Git is disabled for all actions and checks.',
      'Do not start the next stage, run external MCP sync, or ask for separate summary approval. Write plan prose in the user\'s language while preserving required Markdown headings and checklist tokens.',
      `Origin thread: @thread:${run.threadId}. Attachments and context refs: ${JSON.stringify(run.contextRefs)}`,
      'Original request (verbatim):\n' + run.request,
      s.explore ? 'Explore brief and citations: ' + JSON.stringify(p.brief) : 'Start planning from the original request and its attachments.',
      'Checklist item format example: `- [ ] Task 1: Title. Files: `src/file.ts`. Depends on none.` (for dependent tasks use e.g. `Depends on 1, 2.`).',
      'If a release check belongs specifically to Review, place it as a separate `- Review:` list item under `## Definition of Done` with `Verification: \`command\`` inside it. Keep Verify commands in their own items. Every Verify and Review command MUST be runnable on an uncommitted local workspace candidate before any git commit or git push — never put post-push or remote CI commands (such as `test-bench .`, `git push`, or remote deploy checks) as runnable Verification commands; note them as post-Handoff manual release steps instead.',
      'Include Goal, Scope / Out of Scope, `## Definition of Done` with global verification commands, and preserve `Original Request`. For every `Task N`, include `Files` and `Depends on` in the checklist, plus an exact runnable verification command on its own line (`Verification: \`command\`` or a `sh`/`bash` fenced block) and expected outcome.',
      'End your reply with a fenced Markdown `handoff-plan` JSON block: `{"kind":"written","entry":"<path>"}` or `{"kind":"question","question":"product choice","options":["option"]}`.',
      feedback,
    ].filter(Boolean).join('\n');
    this.store.transition(this.event(run,'planner',attempt?.id ?? d.entry),{ reason: feedback || null, question: null },
      { role:'planner',taskId:null,round:1,selection:s.planner!,message:prompt,resume:'resume_if_available' });
  }

  ownerAnswer(run: HandoffRun, text: string, seq: number) {
    if (run.phase !== 'planning' || !run.question || !text.trim()) return;
    const a = this.db.prepare("SELECT id FROM handoff_attempts WHERE runId=? AND role='planner' AND state='completed' ORDER BY rowid DESC LIMIT 1").get(run.id) as { id: string } | undefined;
    if (!a || seq <= (this.value<number>(run,'question_after',a.id) ?? Infinity)) return;
    this.db.transaction(() => {
      this.save(run,'answer',a.id,text);
      this.store.transition(this.event(run,'planning_answer',run.threadId + '#msg=' + seq),{ question: null, reason: null });
    }).immediate();
  }
}
