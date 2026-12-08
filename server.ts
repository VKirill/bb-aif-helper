import type { Manifest } from './handoff-plan-model.ts';
import { HandoffReview,savedCommitOutcome } from './handoff-review.ts';
import { HandoffVerify } from './handoff-gates.ts';
import { HandoffResults } from './handoff-results.ts';
import { HandoffReady } from './handoff-ready.ts';
import { HandoffImprove } from './handoff-improve.ts';
import type { HandoffRun } from './model.ts';
import { HandoffPlanning } from './handoff-planning.ts';
import { HandoffInput, isThreadNotFound } from './handoff-input.ts';
import { setTimeout as wait } from 'node:timers/promises';
import { researchSchema, type Research, profileSchema, selection as roleSelection, resolveSettings, enabledRoles, roleNames, type Scope, type Profile, type Settings, type ProjectGit, projectGitSchema, delegationToHandoffLayer, isGitInherited, stripSharedRoleOverrides } from './handoff-settings.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash, randomUUID } from 'node:crypto';
import { HandoffRuntime } from './handoff-runtime.ts';
import { HandoffStore, handoffMigration } from './handoff-store.ts';
import { z } from 'zod';
import { hostContract, hostSignals, rpcContract, workspaceProbeSchema, type HandoffDraft, type ChipScoringInput, type ChipScoringView, type DelegationView, type WorkflowModeView, type WorkspaceProbe } from './contract.ts';
import { CHECKER_ROLES, DELEGATION_ROLES, checkerToggleSchema, delegationDefaultsSchema, modelSpec } from './model.ts';
import { sameWorkspaceDir } from './handoff-commands.ts';
import { childModel, type ChildModel } from './child-model.ts';
import type { CheckerRole, CheckerToggle, DelegationChoice, DelegationDefaults, DelegationRole, DelegationState } from './delegation.ts';
import { PLUGIN_SKILLS, requestSchema, phaseSchema, snapshotSchema, chipScoringStateSchema, delegationStateSchema, type CardRequest, type ChipScoringState, type Snapshot, type Phase, type Suggestions } from './model.ts';
import { actionPrompt, workflowActions, commitNavigationDeferred } from './workflow.ts';
import { applyRan, applySkipped, RUN_CONFIRMED_STEPS } from './readiness.ts';
import { analyzeReply, contextCandidates, nextStepItems, withTopic, rulesSyncCommand } from './suggestions.ts';
import { blockedByGate } from './gate.ts';
import { attachChatChecks, readChatChecks, type ChatCheck, type HistoryRow } from './check-history.ts';
import { lockUnchangedChecks, unchangedCheck, unchangedReason } from './check-actions.ts';
import { SnapshotCache } from './snapshot-cache.ts';
import { AIF_MENTION, WORKFLOW_MODES, aifMentionItems, aifModeInstructions, normalizeScopePath, projectScopeKey, resolveCanonicalScope, resolveEffectiveWorkflowMode, scopeLookupKeys, shouldContribute, type ResolvedScope, type ScopeLocation, type WorkflowMode } from './aif-mode.ts';
import { versionSampleFresh } from './versions.ts';
import { DECISIONS_URL, chipContext, decisionsRequest, decisionsResponseSchema, probabilitiesFor, scoringErrorMessage, scoringKey } from './chip-scoring.ts';
import { CHIP_SCORING_TAG, projectTag, threadTag } from './live-updates.ts';
import { isBasicPlanPath, nativePlanInput } from './basic-workflow.ts';
import { readChatPlan, type ChatPlanRecord } from './chat-plan.ts';
import { pendingConfirmation, asksToApplyPlanChanges } from './confirmation.ts';
import { IMPROVE_APPROVAL, pendingImproveProposal } from './improve-approval.ts';
import { readSessionBrief, sessionBriefBlocked, sessionBriefCommandAvailable, briefCommands, SESSION_BRIEF_COMMAND, type SessionBriefReport } from './session-brief.ts';
import { GATE_EVIDENCE_COMMAND, gateEvidenceCommandAvailable } from './gate-evidence-command.ts';
import { registerWorktreeProvider, WORKTREE_PROVIDER_ID } from './worktree-provider.ts';
import { requiredPreparationComplete } from './project-preparation.ts';
import { waitWorker } from './worker-wait.ts';
import { isAcceptNoChangesComment, isWorkspaceDriftReason } from './lib/handoff-recovery.ts';
export { rpcContract } from './contract.ts';
type DraftRoute = 'draft' | 'factory' | 'system';
const handoffPreparing = 'Дождитесь подготовки Handoff и отправьте задачу ещё раз.';
type DraftBinding = { id: string; value: string; createdAt: number; threadId: string | null; route: DraftRoute; admitted: number; error: string | null };
type Selection = { environmentId: string; target: string; phase: Phase; newTask?: boolean };
type Delivery = { requestId: string; fingerprint: string; actionId: string; state: 'attempting' | 'sent' | 'uncertain'; at: number };
type DismissedSuggestions = { sourceKey: string; ids: string[] };
const suggestionSource = (root: string, output: string | null, proposalSeq?: number) => createHash('sha256')
  .update(JSON.stringify(proposalSeq === undefined ? [root, output] : [root, output, proposalSeq])).digest('hex');
const CHIP_SCORE_CACHE_LIMIT = 200;
const chatStorageKey = (threadId: string, environmentId: string, hostId: string, root: string) =>
  `chat-checks:${threadId}:${environmentId}:${createHash('sha256').update(JSON.stringify([hostId, root])).digest('hex')}`;
const commandInput = (command: string, context: string) => [
  { type: 'text' as const, text: command, mentions: [] },
  { type: 'text' as const, text: context, mentions: [], visibility: 'agent-only' as const },
];
export function cardDirective(request: { target?: string; phase?: Phase; cardId?: string }): string {
  const attrs = [request.cardId ? `card=${JSON.stringify(request.cardId)}` : '', request.target ? `target=${JSON.stringify(request.target)}` : '', request.phase && request.phase !== 'unknown' ? `phase=${JSON.stringify(request.phase)}` : ''].filter(Boolean).join(' ');
  return `::aif-chat{${attrs}}`;
}
const envListOutputSchema = z.looseObject({ variables: z.array(z.looseObject({ name: z.string() })) });
const envValueOutputSchema = z.looseObject({ name: z.string(), value: z.string().nullable() });
const projectFoldersListSchema = z.looseObject({
  folders: z.array(z.looseObject({
    id: z.string(),
    projectId: z.string(),
    hostId: z.string(),
    path: z.string(),
    name: z.string().optional(),
  })).default([]),
});
const pr5StrictMigrations = [
  'CREATE TABLE strict_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, base_root TEXT NOT NULL, base_sha TEXT NOT NULL, current_package TEXT)',
  'CREATE TABLE strict_run_plan_packages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES strict_runs(id), value TEXT NOT NULL)',
  'CREATE TABLE strict_run_reviews (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), value TEXT NOT NULL)',
  'CREATE TABLE strict_run_acceptances (id TEXT PRIMARY KEY, package_id TEXT NOT NULL UNIQUE REFERENCES strict_run_plan_packages(id), review_id TEXT NOT NULL UNIQUE REFERENCES strict_run_reviews(id), value TEXT NOT NULL)',
  'CREATE TABLE strict_run_progress (package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), task_id TEXT NOT NULL, PRIMARY KEY (package_id, task_id))',
  'CREATE TABLE strict_run_change_requests (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), value TEXT NOT NULL)',
  'ALTER TABLE strict_runs ADD COLUMN host_id TEXT',
  'ALTER TABLE strict_runs ADD COLUMN block_reason TEXT',
  'CREATE TABLE strict_run_baselines (acceptance_id TEXT NOT NULL REFERENCES strict_run_acceptances(id), task_id TEXT NOT NULL, probe TEXT NOT NULL, baseline TEXT NOT NULL, PRIMARY KEY (acceptance_id, task_id))',
  'CREATE TABLE strict_run_leases (key TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES strict_runs(id), attempt INTEGER NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, reason TEXT, UNIQUE(run_id, attempt))',
  "CREATE UNIQUE INDEX strict_run_active_lease ON strict_run_leases (run_id) WHERE state <> 'revoked'",
];
export const legacyMigrations = ['CREATE TABLE IF NOT EXISTS status_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS local_versions (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS project_modes (project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
    ...Array<string>(11).fill('SELECT 1')];

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    enabled: { type: 'boolean', label: 'Карточки AI Factory в чате', default: true },
    sourceRepo: { type: 'string', label: 'Путь к исходникам AI Factory на хосте (необязательно)', default: '' },
    runtime: { type: 'select', label: 'Runtime установки проекта', options: ['auto', 'codex', 'codex-app', 'claude', 'cursor', 'opencode', 'gemini', 'devin', 'windsurf'], default: 'auto' },
    upstreamRepo: { type: 'string', label: 'GitHub upstream AI Factory', default: 'lee-to/ai-factory', experimental_schema: z.string().regex(/^[\w.-]+\/[\w.-]+$/) },
    upstreamRef: { type: 'string', label: 'Upstream ref (пусто — последний стабильный release)', default: '', experimental_schema: z.string().max(200) },
    decisionsKey: { type: 'string', label: 'Ключ Gemini Decisions (ручной ввод)', secret: true, default: '' },
    systemOneCredential: { type: 'string', label: 'Подключение System One (из раздела «Оценка кнопок»)', secret: true, default: '' },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
  registerWorktreeProvider(bb, host);
  const watchers = new Map<string, Set<string>>();
  const threadEnvironments = new Map<string, string | null>();
  const noteEnvironment = (threadId: string, environmentId: string | null) => {
    const previous = threadEnvironments.get(threadId);
    if (previous === environmentId) return;
    threadEnvironments.set(threadId, environmentId);
    if (previous !== undefined) bb.rpc.experimental_invalidate([threadTag(threadId)]);
  };
  let enabled = (await settings.get()).enabled;
  settings.onChange(next => {
    enabled = next.enabled;
    const ids = new Set<string>();
    for (const listeners of watchers.values()) for (const id of listeners) ids.add(id);
    bb.rpc.experimental_invalidate(['system-instructions', ...[...ids].map(threadTag)]);
  });
  const queues = new Map<string, Promise<unknown>>();
  let disposed = false;
  const db = bb.storage.database();
  const tableExists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const upgrading = tableExists('handoff_profiles') && !tableExists('handoff_thread_research');
  const existingProjects = upgrading ? await bb.sdk.projects.list({ includePersonal: true }) : [];
  db.transaction(() => {
    // Migration 17 is already shipped. Preserve explicit nulls across its JSON Merge Patch.
    const originalProfiles = upgrading ? db.prepare("SELECT owner,value FROM handoff_profiles WHERE scope='project'").all() as {owner:string;value:string}[] : [];
    const baseMigrations = tableExists('strict_runs') && tableExists('strict_run_leases')
      ? [...legacyMigrations.slice(0, 3), ...pr5StrictMigrations]
      : legacyMigrations;
    bb.storage.migrate(db, [...baseMigrations, handoffMigration,
    'CREATE TABLE handoff_profiles (scope TEXT NOT NULL, owner TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,owner))',
    `CREATE TABLE handoff_thread_research (threadId TEXT PRIMARY KEY, value TEXT NOT NULL);
     INSERT INTO handoff_profiles(scope,owner,value)
       SELECT 'project',id,'{"explore":true,"grilling":true}' FROM (
         SELECT project_id AS id FROM project_modes UNION SELECT owner FROM handoff_profiles WHERE scope='project'
         UNION SELECT json_extract(mode,'$.projectId') FROM handoff_modes
         UNION SELECT json_extract(value,'$.projectId') FROM handoff_runs
       ) WHERE id IS NOT NULL ON CONFLICT(scope,owner) DO UPDATE SET value=json_patch(excluded.value,handoff_profiles.value);
     UPDATE handoff_settings SET value=json_set(value,'$.explore',json('true'),'$.grilling',json('true'),'$.exploreModel',json_extract(value,'$.planner'));
     UPDATE handoff_modes SET mode=json_set(mode,'$.settings.explore',json('true'),'$.settings.grilling',json('true'),
       '$.settings.exploreModel',json_extract(mode,'$.settings.planner')) WHERE json_type(mode,'$.settings')='object';`,
    'CREATE TABLE handoff_drafts(id TEXT PRIMARY KEY, projectId TEXT NOT NULL, value TEXT NOT NULL, threadId TEXT UNIQUE, createdAt INTEGER NOT NULL, error TEXT)',
    `ALTER TABLE handoff_drafts ADD COLUMN route TEXT NOT NULL DEFAULT 'draft';
     ALTER TABLE handoff_drafts ADD COLUMN admitted INTEGER NOT NULL DEFAULT 0;
     UPDATE handoff_drafts SET admitted=1 WHERE error IS NOT NULL OR threadId IN (
       SELECT threadId FROM handoff_modes UNION SELECT threadId FROM handoff_runs
     );`,
    `CREATE TABLE IF NOT EXISTS workflow_modes (scope_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, mode TEXT NOT NULL, updated_at INTEGER NOT NULL);
     INSERT OR IGNORE INTO workflow_modes (scope_key, project_id, mode, updated_at)
       SELECT 'project:' || project_id, project_id, CASE WHEN enabled = 1 THEN 'aif' ELSE 'off' END, updated_at FROM project_modes;`
    ]);
    const preserve = db.prepare(`INSERT OR IGNORE INTO handoff_profiles VALUES ('project',?,'{"explore":true,"grilling":true}')`);
    for (const project of existingProjects) preserve.run(project.id);
    const restoreProfile = db.prepare(`UPDATE handoff_profiles SET value=json_insert(?,'$.explore',json('true'),'$.grilling',json('true')) WHERE scope='project' AND owner=?`);
    for (const profile of originalProfiles) restoreProfile.run(profile.value,profile.owner);
  }).immediate();
  const handoff = new HandoffStore(db, bb.log);
  const runtime = new HandoffRuntime(handoff, bb, undefined, undefined, undefined, undefined, async (run, environmentId, skill) => {
    const env = await bb.sdk.environments.get({ environmentId }).catch(() => null);
    if (!env?.path) return null;
    const res = await host.call('resolveSkillFile', { root: env.path, skill }, { hostId: env.hostId ?? run.hostId }).catch(() => null);
    return res?.path ?? null;
  });
  bb.background.service('handoff-runtime', { start: signal => runtime.serve(signal) });
  async function planHost(run: HandoffRun) {
    const { environment } = await context(run.threadId);
    if (environment.id !== run.environmentId || environment.hostId !== run.hostId) throw new Error('Изменилась среда Run.');
    return { root: environment.path!, hostId: environment.hostId };
  }
  const planning = new HandoffPlanning(handoff,bb,{
    async destination(run,options) { const {root,hostId} = await planHost(run); return host.call('planDestination',{ root,options },{ hostId }); },
    async adoptExisting(run,options,ref) {
      const {root,hostId} = await planHost(run);
      const res = await host.call('resolveExistingPlan',{ root,options,ref },{ hostId });
      if (!res.found) {
        if (res.reason) bb.log.warn(`handoff adoptExisting ref=${ref} skipped: ${res.reason}`);
        return null;
      }
      return { destination: res.destination, mode: res.mode, slug: res.slug, manifest: res.manifest };
    },
    async prepare(run,options,destination) { const {root,hostId} = await planHost(run); return host.call('preparePlanBranch',{ root,options,destination },{ hostId }); },
    async load(run,options,d,brief) { const {root,hostId} = await planHost(run); return host.call('loadManifest',{ root,options,entry:d.entry,evidence:{ brief,request:run.request,layout:d.layout,...(d.adopted?{adopted:true}:{}) } },{ hostId }); },
  });
  const entry = new HandoffInput(bb, handoff, runtime, async (threadId, researchPatch, systemDraft) => {
    const { thread, environment } = await context(threadId);
    const { effective, issues, offerResearch } = await handoffSettings(threadId, 'task', researchPatch);
    const plannerIssue = issues.find(issue => issue.startsWith(roleNames.planner) || (effective.explore && !systemDraft && issue.startsWith(roleNames.exploreModel)));
    if (plannerIssue) throw new Error(plannerIssue);
    const facts = await host.call('handoffEntryFacts', {
      root: environment.path!,
      gitEnabled: effective.git,
      ...(effective.git && effective.createPlanBranch ? { baseBranch: effective.baseBranch } : {}),
      inspectExplore: effective.explore,
    }, { hostId: environment.hostId });
    if (effective.git && facts.gitError) throw new Error(facts.gitError);
    if (effective.explore && facts.explore === false) throw new Error('Для исследования установите базовый навык aif-explore в проекте.');
    return { projectId: thread.projectId, environmentId: environment.id, hostId: environment.hostId, branch: facts.branch, threadProviderId: thread.providerId ?? null, settings: effective, nativeGrilling: facts.grilling,
      research: { explore: effective.explore, grilling: effective.grilling, exploreModel: effective.exploreModel, offered: offerResearch, environmentId: environment.id } };
  }, (run,text,seq) => planning.ownerAnswer(run,text,seq));
  const improve = new HandoffImprove(handoff);
  const ready = new HandoffReady(handoff);
  const reviewer=new HandoffReview(handoff,bb);
  const verifier=new HandoffVerify(handoff,bb);
  const results=new HandoffResults(handoff,bb);
  function improveContext(run: HandoffRun) {
    const context=planning.improveContext(run,async (p,before,after) => {
      const {root,hostId} = await planHost(run);
      return host.call('updatePlanBundle',{root,entry:p.destination.entry,options:p.options,evidence:{ brief:p.brief,request:run.request,layout:p.destination.layout,...(p.destination.adopted?{adopted:true}:{}) },before,after},{hostId});
    });
    const scope={root:context.root,runId:run.id};
    return {...context,
      terminalCommit:async(base:string,candidate:string)=>{
        const row=handoff.db.prepare('SELECT value FROM handoff_tasks WHERE runId=? AND taskId=?').get(run.id,run.taskId) as {value:string}|undefined;
        const task=row?JSON.parse(row.value):null;
        const saved=savedCommitOutcome(task,context.settings.git);
        if(saved)return saved;
        if(!context.branch)throw new Error('Ветка для локального коммита не определена.');
        return host.call('commitCandidate',{...scope,branch:context.branch,base,candidate,proof:await reviewer.commitProof(run,bb)},{hostId:run.hostId});
      },
      helper:async(operation:'prepare'|'finish',payload:unknown)=>JSON.parse(await host.call('reviewHelper',{root:context.root,operation,payload:JSON.stringify(payload)},{hostId:run.hostId})) as unknown,
      report:(file:string)=>host.call('saveTaskReport',{...scope,file},{hostId:run.hostId}),
      capture:async(m:Manifest)=>(await host.call('captureCandidate',{...scope,git:context.settings.git,branch:context.branch,exclude:m.documents.map(d=>d.path)},{hostId:run.hostId})).id,
      diff:(base:string,candidate:string)=>host.call('candidateDiff',{...scope,base,candidate},{hostId:run.hostId}),
      patch:(worker:string,attempt:string,sha:string,m:Manifest)=>host.call('preparePatch',{...scope,worker,attempt,sha,exclude:m.documents.map(d=>d.path)},{hostId:run.hostId}),
      apply:(id:string,recover:boolean)=>host.call('applyPatch',{...scope,id,recover},{hostId:run.hostId}),
      checkpoint:async(docs: Parameters<typeof context.write>[1])=>{
        const {root,hostId}=await planHost(run);
        if(!context.branch)throw new Error('Ветка Run не определена.');
        const base=reviewer.read<string>(run,'execution','base');
        if(run.candidate && !base)throw new Error('Нет сохранённого снимка Run.');
        const accepted=run.candidate && base && run.candidate!==base ? {runId:run.id,base,candidate:run.candidate,proof:await reviewer.commitProof(run,bb)} : undefined;
        return (await host.call('checkpointGroup',{root,docs,branch:context.branch,accepted},{hostId})).sha;
      }};
  }
  const ROLE_SETTING_KEYS = new Set<string>([
    'planner', 'coder', 'verifier', 'reviewer',
    'exploreModel', 'improveModel', 'peerModel',
    'fixerModel', 'fixerStrongModel',
    'checkModel', 'testsModel', 'securityModel',
  ]);
  const roleSettingKey = (role: string): keyof Settings | null => {
    switch (role) {
      case 'planner': case 'formatter': case 'fast_fix': return 'planner';
      case 'coder': case 'task_check': return 'coder';
      case 'verify': return 'verifier';
      case 'review': return 'reviewer';
      case 'improve': return 'improveModel';
      case 'peer': return 'peerModel';
      case 'check': return 'checkModel';
      case 'tests': return 'testsModel';
      case 'security': return 'securityModel';
      default: return null;
    }
  };
  async function resolveRetrySelection(run: HandoffRun): Promise<Parameters<HandoffStore['resume']>[3]> {
    const recovery = handoff.recovery(run);
    if (!recovery) return undefined;
    const targetAttempt = recovery.attemptId
      ? db.prepare('SELECT role, requested FROM handoff_attempts WHERE runId=? AND id=?').get(run.id, recovery.attemptId) as { role: string; requested: string } | undefined
      : db.prepare("SELECT role, requested FROM handoff_attempts WHERE runId=? AND state='reserved' AND reason IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(run.id) as { role: string; requested: string } | undefined;
    if (!targetAttempt) return undefined;
    const key = roleSettingKey(targetAttempt.role);
    if (!key) return undefined;
    try {
      const latestSettings = (await handoffSettings({ threadId: run.threadId }, 'task')).effective;
      const fresh = latestSettings[key];
      const parsed = roleSelection.safeParse(fresh);
      if (parsed.success && JSON.stringify(parsed.data) !== targetAttempt.requested) {
        db.prepare(`UPDATE handoff_settings SET value=json_set(value,'$.${key}',json(?)) WHERE runId=?`).run(JSON.stringify(parsed.data), run.id);
        return parsed.data;
      }
    } catch {}
    return undefined;
  }
  async function resumeRun(run: HandoffRun, comment: string, options?: { afterRecoveryFix?: boolean }) {
    const recovery = handoff.recovery(run);
    if (
      recovery?.attemptId &&
      run.phase === 'implementing' &&
      /не содержит изменений/i.test(recovery.reason) &&
      isAcceptNoChangesComment(comment)
    ) {
      handoff.acceptNoChanges(run, comment);
      return;
    }
    if (
      recovery &&
      !recovery.attemptId &&
      ['implementing', 'verify', 'review'].includes(run.phase) &&
      run.planVersion &&
      isWorkspaceDriftReason(recovery.reason, options)
    ) {
      const context = improveContext(run);
      const currentPlan = await context.read();
      if (currentPlan.version !== run.planVersion) {
        throw new Error('Сохранённый комплект плана изменён вне Run. Верните сохранённую редакцию плана перед возобновлением.');
      }
      const fresh = await host.call(
        'captureCandidate',
        {
          root: context.root,
          runId: run.id,
          git: context.settings.git,
          branch: context.branch,
          exclude: currentPlan.documents.map(d => d.path),
        },
        { hostId: run.hostId },
      );
      handoff.resume(run, comment, { snapshot: fresh.id, head: fresh.head });
      return;
    }
    const overrideSelection = await resolveRetrySelection(run);
    handoff.resume(run, comment, undefined, overrideSelection);
  }
  type RecoveryFixRecord = {
    threadId: string;
    label: string;
    resumeComment: string;
    state: 'running' | 'failed';
    startedAt?: number;
    marker?: string;
    error?: string | null;
  };
  const RECOVERY_FIX_STALL_MS = 15 * 60_000;
  const RECOVERY_FIX_IDLE_GRACE_MS = 15_000;
  const readRecoveryFix = (run: HandoffRun): RecoveryFixRecord | null => {
    const row = db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='recovery_fix' AND version=?")
      .get(run.id, String(run.revision)) as { value: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(row.value) as RecoveryFixRecord; } catch { return null; }
  };
  const saveRecoveryFix = (run: HandoffRun, record: RecoveryFixRecord) => {
    db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'recovery_fix',?,?)")
      .run(run.id, String(run.revision), JSON.stringify(record));
  };
  const stopRunningRecoveryFix = async (run: HandoffRun | null, reason: string) => {
    if (!run) return;
    const fix = readRecoveryFix(run);
    if (fix?.state !== 'running') return;
    try { await bb.sdk.threads.stop({ threadId: fix.threadId }); } catch {}
    saveRecoveryFix(run, { ...fix, state: 'failed', error: reason });
  };
  const archiveFinishedChildThreads = async (run: HandoffRun) => {
    const recoveryAttemptId = handoff.recovery(run)?.attemptId ?? null;
    const rows = db.prepare(`SELECT a.id, a.role, a.taskId, a.state, a.threadId, a.rowid
      FROM handoff_attempts a
      WHERE a.runId=? AND a.threadId IS NOT NULL AND a.threadId<>? AND a.role<>'grilling'
        AND a.environmentId=? AND a.state IN ('completed','failed','cancelled')
        AND NOT EXISTS (SELECT 1 FROM handoff_versions v WHERE v.runId=a.runId AND v.kind='archived_child' AND v.version=a.threadId)
        AND NOT EXISTS (SELECT 1 FROM handoff_attempts active WHERE active.runId=a.runId AND active.threadId=a.threadId AND active.state IN ('reserved','sent','uncertain'))
      ORDER BY a.rowid`).all(run.id, run.threadId, run.environmentId) as Array<{ id: string; role: string; taskId: string | null; state: string; threadId: string; rowid: number }>;
    if (!rows.length) return;
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.threadId)) continue;
      if (recoveryAttemptId && row.id === recoveryAttemptId) continue;
      const isReusableRoleStillNeeded =
        (row.role === 'planner' && row.state === 'completed' && !run.planVersion) ||
        (row.role === 'improve' && row.state === 'completed' && run.phase === 'improving') ||
        (row.role === 'coder' && row.state === 'completed' && run.phase === 'implementing' && row.taskId !== null && !db.prepare(
          "SELECT 1 FROM handoff_attempts tc WHERE tc.runId=? AND tc.role='task_check' AND tc.taskId=? AND tc.rowid>? AND tc.state='completed' LIMIT 1",
        ).get(run.id, row.taskId, row.rowid));
      if (isReusableRoleStillNeeded) continue;
      seen.add(row.threadId);
      try {
        const child = await bb.sdk.threads.get({ threadId: row.threadId });
        if (child.parentThreadId === run.threadId && child.projectId === run.projectId && !child.archivedAt && !child.deletedAt && (child.status === 'idle' || child.status === 'error')) {
          await bb.sdk.threads.archive({ threadId: row.threadId });
        }
        db.prepare("INSERT OR IGNORE INTO handoff_versions VALUES (?,'archived_child',?,'true')").run(run.id, row.threadId);
      } catch (err) {
        if (isThreadNotFound(err)) {
          db.prepare("INSERT OR IGNORE INTO handoff_versions VALUES (?,'archived_child',?,'true')").run(run.id, row.threadId);
        }
      }
    }
  };
  const refreshEntry = (threadId: string) => serial('handoff:' + threadId, async () => {
    await entry.refresh(threadId);
    if (entry.view(threadId).mode !== 'active') return;
    const run = handoff.latest(threadId);
    if (!run || run.stopping) return;
    if (handoff.recovery(run)) {
      const fix = readRecoveryFix(run);
      if (fix?.state === 'running') {
        try {
          const child = await bb.sdk.threads.get({ threadId: fix.threadId });
          if (child.deletedAt || child.archivedAt) {
            saveRecoveryFix(run, { ...fix, state: 'failed', error: 'Тред исправления был закрыт до завершения.' });
            bb.rpc.experimental_invalidate([threadTag(threadId)]);
          } else if (child.status === 'error') {
            saveRecoveryFix(run, { ...fix, state: 'failed', error: 'Агент исправления завершился с ошибкой. Откройте его тред или повторите вручную.' });
            bb.rpc.experimental_invalidate([threadTag(threadId)]);
          } else if (child.status === 'idle' && child.runtime.displayStatus === 'idle' && child.queuedMessageCount === 0) {
            const evs = await bb.sdk.threads.events.list({ threadId: child.id, order: 'asc', limit: '100', types: ['client/turn/requested', 'turn/input/accepted', 'turn/completed'] });
            const hasRequestEvents = evs.some(e => e.type === 'client/turn/requested');
            let ownedTurnId: string | null = null;
            if (fix.marker && hasRequestEvents) {
              const req = evs.find(e => e.type === 'client/turn/requested' && e.data.input.some(p => p.type === 'text' && p.text.includes(fix.marker!)));
              if (req?.type === 'client/turn/requested') {
                const acc = evs.find(e => e.type === 'turn/input/accepted' && e.data.clientRequestId === req.data.requestId);
                if (acc?.scope.kind === 'turn') ownedTurnId = acc.scope.turnId;
              }
            }
            const completed = evs.filter(e => e.type === 'turn/completed' && (!(fix.marker && hasRequestEvents) || (ownedTurnId !== null && e.scope.kind === 'turn' && e.scope.turnId === ownedTurnId))).at(-1);
            if (completed?.type === 'turn/completed') {
              if (completed.data.status === 'completed') {
                try {
                  await resumeRun(run, fix.resumeComment, { afterRecoveryFix: true });
                } catch (e) {
                  saveRecoveryFix(run, { ...fix, state: 'failed', error: errMessage(e) });
                }
                bb.rpc.experimental_invalidate([threadTag(threadId)]);
                // Immediately advance / sweep on next tick.
              } else {
                saveRecoveryFix(run, { ...fix, state: 'failed', error: 'Исправление было прервано. Проверьте тред агента или возобновите вручную.' });
                bb.rpc.experimental_invalidate([threadTag(threadId)]);
              }
            } else {
              const latestEv = (await bb.sdk.threads.events.list({ threadId: child.id, order: 'desc', limit: '1' }).catch(() => []))[0];
              const baseline = (latestEv as { createdAt?: number } | undefined)?.createdAt ?? fix.startedAt ?? child.createdAt ?? 0;
              if (baseline > 0 && Date.now() - baseline >= RECOVERY_FIX_IDLE_GRACE_MS) {
                saveRecoveryFix(run, { ...fix, state: 'failed', error: 'Агент исправления завершился без подтверждения turn/completed. Проверьте его тред или повторите вручную.' });
                bb.rpc.experimental_invalidate([threadTag(threadId)]);
              }
            }
          } else {
            const latestEv = (await bb.sdk.threads.events.list({ threadId: child.id, order: 'desc', limit: '1' }).catch(() => []))[0];
            const lastAt = (latestEv as { createdAt?: number } | undefined)?.createdAt ?? fix.startedAt ?? child.createdAt ?? 0;
            if (lastAt > 0 && Date.now() - lastAt > RECOVERY_FIX_STALL_MS) {
              try { await bb.sdk.threads.stop({ threadId: child.id }); } catch {}
              saveRecoveryFix(run, { ...fix, state: 'failed', error: `Агент исправления не проявляет активности дольше ${Math.round(RECOVERY_FIX_STALL_MS / 60_000)} мин и был остановлен.` });
              bb.rpc.experimental_invalidate([threadTag(threadId)]);
            }
          }
        } catch (error) {
          if (isThreadNotFound(error)) {
            saveRecoveryFix(run, { ...fix, state: 'failed', error: 'Тред исправления был удалён до завершения.' });
            bb.rpc.experimental_invalidate([threadTag(threadId)]);
          } else {
            bb.log.warn(`handoff recovery-fix poll failed run=${run.id}: ${errMessage(error)}`);
          }
        }
      }
      return;
    }
    if (['improving','plan_ready','implementing','verify','review'].includes(run.phase)) {
      try { await (run.phase === 'improving' ? improve : run.phase==='implementing'?results:run.phase==='verify'?verifier:run.phase==='review'?reviewer:ready).advance(run,improveContext(run)); }
      catch (e) {
        handoff.pause(handoff.get(run.id),e);
      }
      const afterAdvance = handoff.get(run.id);
      if (run.revision !== afterAdvance.revision) bb.rpc.experimental_invalidate([threadTag(threadId)]);
      await archiveFinishedChildThreads(afterAdvance).catch(() => {});
    } else await planning.advance(threadId);
  });
  bb.background.service('handoff-input', { async start(signal) {
    while (!signal.aborted) {
      try {
        for (const { threadId } of entry.pendingThreads()) {
          try { await refreshEntry(threadId); } catch (error) { bb.log.warn(`handoff reconcile failed thread=${threadId}: ${errMessage(error)}`); }
        }
      } catch (error) {
        bb.log.warn(`handoff-input poll failed: ${errMessage(error)}`);
      }
      await wait(2000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  } });
  bb.background.service('handoff-cleanup',{async start(signal){
    while(!signal.aborted){
      try {
        const ended=db.prepare(`SELECT r.value FROM handoff_runs r WHERE active=0 AND NOT EXISTS
          (SELECT 1 FROM handoff_versions v WHERE v.runId=r.id AND v.kind='cleanup' AND v.version=CAST(json_extract(r.value,'$.revision') AS TEXT))`).all() as {value:string}[];
        for(const row of ended){
          if(signal.aborted)break;
          let run: HandoffRun;
          try { run=JSON.parse(row.value) as HandoffRun; }
          catch (e) { bb.log.warn('Handoff cleanup malformed run: '+errMessage(e)); continue; }
          try {
            await serial('handoff:'+run.threadId,async()=>{
              if(handoff.get(run.id).revision!==run.revision)return;
              // Worktree copies: strictly archive ONLY when patch transfer was confirmed (applied=1),
              // so unapplied worktree edits are NEVER deleted by BB's workspace retirement grace window.
              // Main-checkout child threads share run.environmentId so archiving them never deletes files.
              const appliedWorktreeWorkers=db.prepare(`SELECT DISTINCT a.threadId FROM handoff_attempts a WHERE a.runId=? AND a.threadId IS NOT NULL AND
                EXISTS (SELECT 1 FROM handoff_versions v JOIN handoff_attempts w ON w.id=v.version
                  WHERE v.runId=a.runId AND v.kind='worker_copy' AND w.environmentId=a.environmentId)
                AND a.environmentId<>? AND EXISTS (SELECT 1 FROM handoff_versions r JOIN handoff_attempts w ON w.id=r.version
                  WHERE r.runId=a.runId AND r.kind='task_result' AND w.environmentId=a.environmentId AND json_extract(r.value,'$.applied')=1)`).all(run.id,run.environmentId) as {threadId:string}[];
              const mainCheckoutWorkers=db.prepare(`SELECT DISTINCT a.threadId FROM handoff_attempts a WHERE a.runId=? AND a.threadId IS NOT NULL AND a.threadId<>? AND a.role<>'grilling' AND a.environmentId=?`).all(run.id,run.threadId,run.environmentId) as {threadId:string}[];
              const workers=[...new Set([...appliedWorktreeWorkers.map(w=>w.threadId), ...mainCheckoutWorkers.map(w=>w.threadId)])];
              for(const threadId of workers){
                try {
                  const thread=await bb.sdk.threads.get({threadId});
                  if(thread.parentThreadId===run.threadId && thread.projectId===run.projectId && !thread.archivedAt && !thread.deletedAt)
                    await bb.sdk.threads.archive({threadId});
                } catch (workerErr) {
                  if (!isThreadNotFound(workerErr)) throw workerErr;
                }
              }
              // Done still supports owner-requested changes against the accepted snapshot.
              let filesReleased = run.phase === 'done';
              if(run.phase!=='done'){
                try {
                  const env=await bb.sdk.environments.get({environmentId:run.environmentId});
                  if(env.hostId!==run.hostId || env.projectId!==run.projectId || !env.path) {
                    throw new Error('Недоступна исходная рабочая папка.');
                  }
                  await host.call('releaseCandidateFiles',{root:env.path,runId:run.id},{hostId:run.hostId});
                  filesReleased = true;
                } catch (envErr) {
                  if (isThreadNotFound(envErr)) filesReleased = true;
                  else throw envErr;
                }
              }
              if (filesReleased) reviewer.save(run,'cleanup',String(run.revision),true);
            });
          } catch(e){bb.log.warn('Handoff cleanup '+run.id+': '+errMessage(e));}
        }
      } catch (e) {
        bb.log.warn('Handoff cleanup poll failed: '+errMessage(e));
      }
      await wait(60000,undefined,{signal}).catch(error=>{if(!signal.aborted)throw error;});
    }
  }});
  const draftByThread = db.prepare('SELECT * FROM handoff_drafts WHERE threadId=?');
  const draftById = db.prepare('SELECT * FROM handoff_drafts WHERE id=? AND projectId=?');
  const admitDraft = db.prepare('UPDATE handoff_drafts SET admitted=1 WHERE id=? AND threadId=?');
  const bindDraft = db.prepare(`UPDATE handoff_drafts SET threadId=?,route=? WHERE id=? AND admitted=0
    AND (threadId IS NULL OR threadId=?) AND NOT EXISTS (SELECT 1 FROM handoff_drafts WHERE threadId=?)`);
  const THREAD_TRACKER_LIMIT = 500;
  const setBounded = <V,>(map: Map<string, V>, key: string, value: V) => {
    if (map.has(key)) map.delete(key);
    else if (map.size >= THREAD_TRACKER_LIMIT) map.delete(map.keys().next().value!);
    map.set(key, value);
  };
  const addBounded = (set: Set<string>, key: string) => {
    if (set.has(key)) set.delete(key);
    else if (set.size >= THREAD_TRACKER_LIMIT) set.delete(set.keys().next().value!);
    set.add(key);
  };
  const threadSectionIds = new Map<string, string | null>();
  const threadAifOverrides = new Map<string, boolean>();
  const threadHasAifContext = new Set<string>();
  const threadNeedsActivation = new Set<string>();
  const threadPanelSkills = new Set<string>();
  const threadExplicitAifMention = new Set<string>();
  async function activateDraft(threadId: string, ready: boolean) {
    const row = draftByThread.get(threadId) as DraftBinding | undefined;
    if (!row || row.error || entry.view(threadId).activation || handoff.latest(threadId)) return;
    const draft = JSON.parse(row.value) as HandoffDraft;
    if (row.admitted && !ready && (row.route === 'draft' || row.route === 'system')) return;
    // BB records the first request after every dispatch hook has allowed it.
    const [request] = await bb.sdk.threads.events.list({ threadId, types:['client/turn/requested'], order:'asc', limit:'1' });
    if (request?.type !== 'client/turn/requested' || request.data.target?.kind !== 'thread-start' || request.data.initiator !== 'user') return;
    const hasExpectedMention = row.route === 'system' || request.data.input.some(p=>p.type === 'text' && p.mentions?.some(({resource})=>resource.kind === 'plugin' &&
      resource.pluginId === 'aif-chat' && resource.itemId === `handoff:${row.route}/${draft.id}`));
    if (!hasExpectedMention) return;
    if (!admitDraft.run(draft.id,threadId).changes) return;
    if (row.route === 'factory') {
      entry.setLocalAif(threadId,true,draft.id);
      return;
    }
    if (!ready) return;
    try {
      await entry.startDraft(threadId,draft,row.route === 'system');
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      db.prepare('UPDATE handoff_drafts SET error=? WHERE id=?').run(reason,draft.id);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      throw e;
    }
  }
  bb.events.on('experimental_thread.events', async ({ thread }) => {
    setBounded(threadSectionIds, thread.id, thread.sectionId ?? null);
    if (thread.status !== 'pending' && thread.deletedAt === null) {
      const boundDraft = draftByThread.get(thread.id) as DraftBinding | undefined;
      if (boundDraft) {
        if (thread.status === 'error' && boundDraft.admitted && !boundDraft.error && !entry.view(thread.id).activation && !handoff.latest(thread.id)) {
          db.prepare('UPDATE handoff_drafts SET error=? WHERE id=?').run('Не удалось запустить новый тред Handoff.', boundDraft.id);
          bb.rpc.experimental_invalidate([threadTag(thread.id)]);
        } else {
          await serial('handoff:'+thread.id,()=>activateDraft(thread.id,!!thread.environmentId && ['active','idle'].includes(thread.status))).catch(()=>{});
        }
      }
    }
    if (entry.view(thread.id).mode !== 'off') {
      await refreshEntry(thread.id).catch(err => bb.log.warn(`handoff event refresh failed thread=${thread.id}: ${errMessage(err)}`));
    }
    if (thread.parentThreadId && entry.view(thread.parentThreadId).mode === 'active') {
      await refreshEntry(thread.parentThreadId).catch(err => bb.log.warn(`handoff parent event refresh failed thread=${thread.parentThreadId}: ${errMessage(err)}`));
    }
  });
  const AIF_SYSTEM_INSTRUCTIONS = 'For AI Factory/AIFHub work, use aif_chat_status at workflow boundaries or explicit status requests and emit its previewDirective exactly once on its own line. The directive renders real workflow buttons and read-only plan/check progress. Do not wrap it in code. Report the phase actually reached, preserve exact owner handoffs and gate blocks. Never add a directive after a required final aif-gate-result or proposed_plan, or inside an exact-handoff-only response. Native Plan responses must end with the plan block; the persistent panel discovers the proposal without extra markup. Do not call for unrelated tasks or repeat unchanged cards. When asking the user to confirm scope or answer a clarification, wait for their answer without adding a workflow card. If awaitingUser is true or previewDirective is empty, emit no directive. Existing authorization persists; do not invent approval questions. Buttons are optional navigation, not required questions. No workflow action runs until the user clicks or has already authorized it. Plugin phase is a declaration; file reports are not proof of current PASS.\n\n' + aifModeInstructions() + '\nПри самостоятельном вызове $aif-improve с отдельным +peer в начальных параметрах (в том числе после @пути) соблюдай правила проекта для +peer. --list только перечисляет планы. При конфликте с +check уточни выбор. Убери +peer и используй --no-check для основного анализа. Сохрани предложения отдельно. Поручи независимому рецензенту в свежем контексте только чтение полного плана, всех фаз, исходной задачи и предложений, даже пустых. Покажи ID, одобрение/уточнение/возражение и причины. Дождись выбора владельца (все, отдельные ID или ничего). Проверь зависимые и изменённые поправки повторно.';
  const HANDOFF_NEW_THREAD_SYSTEM_INSTRUCTIONS = 'В этом треде активен режим Handoff. На первом сообщении один раз вызови инструмент handoff_start и следуй полученным инструкциям текущего этапа Handoff. При ошибке сообщи её владельцу и остановись. Ответ владельца на открытый вопрос продолжает текущий этап.';
  bb.experimental_hooks.on('message.dispatch', async ctx => {
    setBounded(threadSectionIds, ctx.thread.id, ctx.thread.sectionId ?? null);
    const markers = ctx.input.blocks.flatMap(p => p.type === 'text' ? p.mentions.map(m => m.resource) : [])
      .filter(r => r.kind === 'plugin' && r.pluginId === 'aif-chat');
    if (markers.some(r => r.kind === 'plugin' && r.itemId === `${AIF_MENTION.provider}:${AIF_MENTION.id}`)) {
      addBounded(threadHasAifContext, ctx.thread.id);
      addBounded(threadPanelSkills, ctx.thread.id);
      addBounded(threadExplicitAifMention, ctx.thread.id);
      if (threadNeedsActivation.delete(ctx.thread.id)) {
        bb.rpc.experimental_invalidate([threadTag(ctx.thread.id)]);
      }
    }
    if (markers.some(r=>r.kind === 'plugin' && r.itemId.startsWith('handoff:preparing/')))
      return {action:'reject',message:handoffPreparing};
    const marker = markers.find(r => r.kind === 'plugin' && /^handoff:(draft|factory)\//.test(r.itemId));
    if (marker?.kind === 'plugin') {
      const [route,id] = marker.itemId.slice('handoff:'.length).split('/');
      const row = draftById.get(id,ctx.project.id) as DraftBinding | undefined;
      const stale = {action:'reject' as const,message:'Выбор режима устарел. Включите режим заново для этой задачи.'};
      if (!enabled || !row || row.admitted || marker.itemId !== `handoff:${route}/${id}` ||
        ctx.parentThreadId || ctx.senderThreadId || ctx.initiator !== 'user' || ctx.thread.status !== 'pending') return stale;
      if (!ctx.input.blocks.some(p => p.type !== 'text' || (p.visibility !== 'agent-only' && p.text.replace(route === 'draft' ? '@Handoff' : '@AI Factory','').trim())))
        return {action:'reject',message:'Введите задачу.'};
      if (route === 'draft') {
        const draft = JSON.parse(row.value) as HandoffDraft;
        const exec = ctx.requestedExecution;
        if (exec?.providerId && exec.model) {
          const actualSelected = {
            providerId: exec.providerId,
            model: exec.model,
            reasoningLevel: exec.reasoningLevel ?? null,
            ...(exec.serviceTier ? { serviceTier: exec.serviceTier } : {}),
          };
          draft.selected = actualSelected;
          if (draft.research.explore) draft.research = { ...draft.research, exploreModel: actualSelected };
          db.prepare('UPDATE handoff_drafts SET value=? WHERE id=? AND admitted=0').run(JSON.stringify(draft), row.id);
        }
      }
      if (row.threadId === ctx.thread.id) return row.route === route ? {action:'proceed'} : stale;
      if (row.threadId) {
        // Unlike threads.get, this includes soft-deleted threads. Recover a
        // missed deletion only after BB no longer has the provisional thread.
        try {
          const {threads} = await bb.sdk.threads.experimental_listAncestors({threadIds:[row.threadId]});
          if (threads.length) return stale;
        } catch {
          return {action:'reject',message:'BB не подтвердил удаление временного треда. Повторите отправку.'};
        }
      }
      if (!bindDraft.run(ctx.thread.id,route,id,row.threadId,ctx.thread.id).changes) return stale;
      return {action:'proceed'};
    }
    const m = entry.view(ctx.thread.id);
    if (m.mode === 'arming' || m.mode === 'stopping') return { action: 'reject', message: m.reason ?? 'Дождитесь переключения режима.' };
    if (m.mode === 'armed' && ctx.initiator === 'user' && !ctx.senderThreadId && !ctx.originPluginId && !ctx.queuedMessages.length) {
      const itemId = 'handoff:' + ctx.thread.id + '/' + m.activation;
      if (!ctx.input.blocks.some(p => p.type === 'text' && p.mentions.some(({resource}) =>
        resource.kind === 'plugin' && resource.pluginId === 'aif-chat' && resource.itemId === itemId)))
        return { action: 'reject', message: 'Дождитесь метки Handoff в поле ввода этого чата и отправьте сообщение ещё раз.' };
    }
    return { action: 'proceed' };
  });
  const versionScopes = new Map<string, string>();
  const readLocalVersions = (key: string) => {
    const row = db.prepare('SELECT at, value FROM local_versions WHERE key = ?').get(key) as { at: number; value: string } | undefined;
    if (!row || !versionSampleFresh(row.at)) return null;
    try {
      const value = snapshotSchema.shape.versions.safeParse(JSON.parse(row.value));
      return value.success ? { versions: value.data, checkedAt: new Date(row.at).toISOString() } : null;
    } catch { return null; }
  };
  const cacheRead = db.prepare('SELECT at, value FROM status_cache WHERE key = ?');
  const cacheWrite = db.prepare('INSERT INTO status_cache (key, at, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at=excluded.at, value=excluded.value');
  const modeRead = db.prepare('SELECT enabled FROM project_modes WHERE project_id = ?');
  const modeWrite = db.prepare('INSERT INTO project_modes (project_id, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at');
  const getMode = (projectId: string) => (modeRead.get(projectId) as { enabled: number } | undefined)?.enabled === 1;
  const setMode = (projectId: string, on: boolean) => { modeWrite.run(projectId, on ? 1 : 0, Date.now()); };
  const workflowModeRead = db.prepare('SELECT mode FROM workflow_modes WHERE scope_key = ?');
  const workflowModeWrite = db.prepare('INSERT INTO workflow_modes (scope_key, project_id, mode, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET mode=excluded.mode, updated_at=excluded.updated_at');
  const workflowModeDelete = db.prepare('DELETE FROM workflow_modes WHERE scope_key = ?');
  const readStoredWorkflowMode = (scopeKey: string): WorkflowMode | null => {
    const row = workflowModeRead.get(scopeKey) as { mode: string } | undefined;
    return row && (WORKFLOW_MODES as readonly string[]).includes(row.mode) ? (row.mode as WorkflowMode) : null;
  };
  const lastActiveWorkflowModes = new Map<string, 'aif' | 'handoff'>();
  const rememberLastActiveMode = (scopeKey: string, mode: WorkflowMode | null | undefined) => {
    if (mode === 'aif' || mode === 'handoff') setBounded(lastActiveWorkflowModes, scopeKey, mode);
  };
  const saveWorkflowModeRecord = (scopeKey: string, projectId: string, mode: WorkflowMode, isProjectScope: boolean) => {
    const prev = readStoredWorkflowMode(scopeKey);
    if (mode === 'aif' || mode === 'handoff') rememberLastActiveMode(scopeKey, mode);
    else if (prev === 'aif' || prev === 'handoff') rememberLastActiveMode(scopeKey, prev);
    workflowModeWrite.run(scopeKey, projectId, mode, Date.now());
    if (isProjectScope) setMode(projectId, mode === 'aif');
  };
  const readEffectiveMode = (scope: Pick<ResolvedScope, 'projectId' | 'scopeKey' | 'scopeLevel' | 'lookupKeys'>) =>
    resolveEffectiveWorkflowMode(scope, readStoredWorkflowMode, getMode(scope.projectId));
  const workflowModeView = (scope: ResolvedScope): WorkflowModeView => {
    const effective = readEffectiveMode(scope);
    const lastActiveMode = effective.mode !== 'off'
      ? effective.mode
      : (scope.lookupKeys.map(k => lastActiveWorkflowModes.get(k)).find(Boolean)
        ?? (effective.projectMode !== 'off' ? effective.projectMode : undefined));
    return {
      projectId: scope.projectId,
      mode: effective.mode,
      scopeKey: scope.scopeKey,
      scopeLevel: scope.scopeLevel,
      scopeLabel: scope.scopeLabel,
      inherited: effective.inherited,
      projectMode: effective.projectMode,
      ...(lastActiveMode ? { lastActiveMode } : {}),
    };
  };
  type WorkflowScopeInput = { threadId?: string; projectId?: string; environmentId?: string; hostId?: string; path?: string; folderId?: string };
  async function resolveProjectFolderById(projectId: string, folderId: string): Promise<{ hostId: string; path: string; name?: string } | null> {
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: 'project-folders',
        method: 'list',
        input: null,
        outputSchema: projectFoldersListSchema,
        signal: AbortSignal.timeout(2000),
      });
      const found = res.folders.find(f => f.id === folderId && f.projectId === projectId);
      return found ? { hostId: found.hostId, path: found.path, name: found.name } : null;
    } catch { return null; }
  }
  type WorkspaceRef = { hostId: string; path: string };
  const isAllowedWorkspacePath = (hostId: string, targetPath: string, sources: readonly { hostId: string; path: string }[]) => {
    const target = normalizeScopePath(targetPath);
    if (!target || target.split('/').includes('..')) return false;
    return sources.some(s => {
      if (s.hostId !== hostId || !s.path) return false;
      const base = normalizeScopePath(s.path);
      if (!base) return false;
      return sameWorkspaceDir(base, target)
        || target.startsWith(base + '/')
        || target.toLowerCase().startsWith(base.toLowerCase() + '/');
    });
  };
  async function resolveWorkflowScope(input: WorkflowScopeInput): Promise<{ threadId?: string; scope: ResolvedScope; workspace: WorkspaceRef | null }> {
    if ((input.threadId ? 1 : 0) + (input.projectId ? 1 : 0) !== 1) throw new Error('Укажите ровно один параметр: threadId или projectId.');
    let projectId: string;
    let hostId: string | null = input.hostId ?? null;
    let path: string | null = input.path ?? null;
    let sectionId: string | null = null;
    let sectionName: string | null = null;
    let explicitSection = false;
    let trustedWorkspace = false;
    if (input.threadId) {
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      projectId = thread.projectId;
      sectionId = thread.sectionId ?? null;
      setBounded(threadSectionIds, input.threadId, sectionId);
      if (thread.environmentId) {
        let env: Awaited<ReturnType<typeof bb.sdk.environments.get>> | null = null;
        try { env = await bb.sdk.environments.get({ environmentId: thread.environmentId }); } catch { env = null; }
        if (env && env.projectId === projectId && env.path && env.workspaceProvisionType !== 'managed-worktree') {
          hostId = env.hostId;
          path = env.path;
          trustedWorkspace = true;
        }
      }
    } else {
      projectId = input.projectId!;
      if (input.environmentId) {
        let env: Awaited<ReturnType<typeof bb.sdk.environments.get>> | null = null;
        try { env = await bb.sdk.environments.get({ environmentId: input.environmentId }); } catch { env = null; }
        if (env && env.projectId === projectId && env.path && env.workspaceProvisionType !== 'managed-worktree') {
          hostId = env.hostId;
          path = env.path;
          trustedWorkspace = true;
        }
      } else if (input.folderId) {
        const folder = await resolveProjectFolderById(projectId, input.folderId);
        if (folder) {
          hostId = folder.hostId;
          path = folder.path;
          sectionName = folder.name ?? null;
          explicitSection = true;
          trustedWorkspace = true;
        } else {
          sectionId = input.folderId;
        }
      }
    }
    let project: Awaited<ReturnType<typeof bb.sdk.projects.get>> | null = null;
    try { project = await bb.sdk.projects.get({ projectId }); } catch { project = null; }
    const sources = project?.sources?.map(s => ({ hostId: s.hostId, path: s.path })) ?? null;
    let workspace: WorkspaceRef | null = null;
    if (hostId && path) {
      if (trustedWorkspace || (sources && sources.length > 0 && isAllowedWorkspacePath(hostId, path, sources))) {
        workspace = { hostId, path };
      }
    } else if (project?.sources?.length) {
      const localSources = project.sources.filter(s => s.hostId && s.path && (!hostId || s.hostId === hostId));
      const fallback = localSources.find(s => s.isDefault) ?? localSources[0];
      if (fallback?.hostId && fallback.path) workspace = { hostId: fallback.hostId, path: fallback.path };
    }
    const scope = resolveCanonicalScope(
      { projectId, hostId, path, sectionId, sectionName, projectName: project?.name ?? null, explicitSection },
      sources,
    );
    return { threadId: input.threadId, scope, workspace };
  }
  const cache = new SnapshotCache({
    read(key) {
      const row = cacheRead.get(key) as { at: number; value: string } | undefined;
      if (!row) return null;
      const parsed = snapshotSchema.safeParse(JSON.parse(row.value));
      return parsed.success && Number.isFinite(row.at) ? { at: row.at, value: parsed.data } : null;
    },
    write(key, entry) {
      const json = JSON.stringify(entry.value);
      if (Buffer.byteLength(json) > 1024 * 1024) return;
      cacheWrite.run(key, entry.at, json);
      db.prepare('DELETE FROM status_cache WHERE key IN (SELECT key FROM status_cache ORDER BY at DESC LIMIT -1 OFFSET 100)').run();
    },
    changed(key) { const ids = watchers.get(key); if (ids?.size) bb.rpc.experimental_invalidate([...ids].map(threadTag)); },
  });
  const histories = new Map<string, { at: number; records: ChatCheck[]; error?: boolean }>();
  const historyLoads = new Map<string, Promise<void>>();
  const historyEpochs = new Map<string, number>();
  async function chatChecks(threadId: string, environmentId: string, hostId: string, snapshot: Snapshot, fresh: boolean) {
    if (!snapshot.candidates.length) return;
    const epoch = historyEpochs.get(threadId) ?? 0;
    const key = JSON.stringify([threadId, environmentId, hostId, snapshot.root, snapshot.candidates.map(c => [c.path, c.kind]), epoch]);
    const storageKey = chatStorageKey(threadId, environmentId, hostId, snapshot.root);
    if (!histories.has(key)) histories.set(key, { at: 0, records: await bb.storage.kv.get<ChatCheck[]>(storageKey) ?? [] });
    const load = async () => {
      try {
        const rows: Awaited<ReturnType<typeof bb.sdk.threads.events.list>> = [];
        let beforeSeq: string | undefined;
        for (let page = 0; page < 6; page++) {
          const batch = await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '100', beforeSeq,
            types: ['item/completed', 'client/turn/requested'] });
          if (disposed || epoch !== (historyEpochs.get(threadId) ?? 0)) return;
          rows.push(...batch);
          if (batch.length < 100) break;
          beforeSeq = String(Math.min(...batch.map(row => row.seq)));
        }
        if (disposed) return;
        const history = await serial(`history:${storageKey}`, async () => {
          const saved = await bb.storage.kv.get<ChatCheck[]>(storageKey) ?? [];
          const records = [...saved, ...readChatChecks(rows, snapshot.candidates)];
          const latest = new Map<string, ChatCheck>();
          for (const record of records) {
            const id = `${record.target}:${record.result.gate}`;
            if ((latest.get(id)?.seq ?? -1) < record.seq) latest.set(id, record);
          }
          const value = { at: Date.now(), records: [...latest.values()].slice(-200) };
          await bb.storage.kv.set(storageKey, value.records);
          return value;
        });
        if (histories.size > 100) histories.clear();
        histories.set(key, history);
        bb.rpc.experimental_invalidate([threadTag(threadId)]);
      } catch (error) {
        if (disposed) return;
        bb.log.warn(`Chat gate history: ${error instanceof Error ? error.message.slice(0, 500) : 'unavailable'}`);
        const history = histories.get(key); if (history) { history.at = Date.now() - 45000; history.error = true; }
        bb.rpc.experimental_invalidate([threadTag(threadId)]);
      }
    };
    if (fresh || Date.now() - histories.get(key)!.at > 60000) {
      if (!historyLoads.has(key)) {
        const pending = load().finally(() => { if (historyLoads.get(key) === pending) historyLoads.delete(key); });
        historyLoads.set(key, pending);
      }
      if (fresh) await historyLoads.get(key);
      else void historyLoads.get(key)?.catch(() => {});
    }
    const history = histories.get(key);
    if (history) attachChatChecks(snapshot, history.records);
    if (history?.error) snapshot.diagnostics.push('История gate не обновилась; показаны сохранённые результаты.');
  }
  async function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const current = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    queues.set(key, current);
    try { return await current; } finally { if (queues.get(key) === current) queues.delete(key); }
  }
  async function context(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) throw new Error('У чата нет рабочей среды.');
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    if (environment.status !== 'ready' || environment.lifecycle.phase !== 'active' || !environment.path) throw new Error('Рабочая среда недоступна.');
    if (environment.projectId !== thread.projectId) throw new Error('Среда не соответствует проекту чата.');
    noteEnvironment(threadId, environment.id);
    return { thread, environment };
  }
  type ResolvedTarget = {
    threadId?: string;
    projectId: string;
    providerId: string;
    environment: { id: string | null; projectId: string; hostId: string; path: string };
  };
  async function resolveTarget(input: WorkflowScopeInput | string): Promise<ResolvedTarget> {
    const scopeInput: WorkflowScopeInput = typeof input === 'string' ? { threadId: input } : input;
    if (scopeInput.threadId) {
      const { thread, environment } = await context(scopeInput.threadId);
      return {
        threadId: thread.id,
        projectId: thread.projectId,
        providerId: thread.providerId || 'codex',
        environment: { id: environment.id, projectId: environment.projectId, hostId: environment.hostId, path: environment.path! },
      };
    }
    if (!scopeInput.projectId) throw new Error('Укажите threadId или projectId.');
    const projectId = scopeInput.projectId;
    let hostId: string | null = scopeInput.hostId ?? null;
    let path: string | null = scopeInput.path ?? null;
    let environmentId: string | null = null;
    if (scopeInput.environmentId) {
      const env = await bb.sdk.environments.get({ environmentId: scopeInput.environmentId });
      if (env.status !== 'ready' || env.lifecycle.phase !== 'active' || !env.path) throw new Error('Рабочая среда недоступна.');
      if (env.projectId !== projectId) throw new Error('Среда не соответствует проекту.');
      hostId = env.hostId;
      path = env.path;
      environmentId = env.id;
    } else if (scopeInput.folderId) {
      const folder = await resolveProjectFolderById(projectId, scopeInput.folderId);
      if (folder) {
        hostId = folder.hostId;
        path = folder.path;
      }
    }
    if (!hostId || !path) {
      const project = await bb.sdk.projects.get({ projectId });
      const source = project.sources?.find(s => s.isDefault && s.hostId && s.path)
        ?? project.sources?.find(s => s.hostId && s.path);
      if (source) {
        hostId = hostId ?? source.hostId;
        path = path ?? source.path;
      }
    } else if (!scopeInput.environmentId && !scopeInput.folderId) {
      let project: Awaited<ReturnType<typeof bb.sdk.projects.get>> | null = null;
      try { project = await bb.sdk.projects.get({ projectId }); } catch { project = null; }
      const sources = (project?.sources ?? []).filter(s => s.hostId && s.path);
      if (sources.length > 0 && !isAllowedWorkspacePath(hostId, path, sources)) {
        throw new Error('Выбранная машина или папка не принадлежат проекту.');
      }
    }
    if (!hostId || !path) throw new Error('У проекта не найдена локальная рабочая папка.');
    return {
      projectId,
      providerId: 'codex',
      environment: { id: environmentId, projectId, hostId, path },
    };
  }
  function preparationKey({ projectId, hostId, path }: { projectId: string; hostId: string; path: string | null }) {
    if (projectId !== 'proj_personal') return `preparation-visible:${projectId}`;
    const folder = createHash('sha256').update(JSON.stringify([hostId, path])).digest('hex');
    return `preparation-visible:${projectId}:${folder}`;
  }
  const readConfirmation = async (threadId: string) => pendingConfirmation(await bb.sdk.threads.events.list({ threadId,
    order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }));
  async function requireConfirmationAnswer(threadId: string) {
    let pending: boolean;
    try { pending = await readConfirmation(threadId); }
    catch { throw new Error('Не удалось проверить ожидание подтверждения. Обновите статус.'); }
    if (pending) throw new Error('Сначала ответьте на запрос подтверждения в чате.');
  }
  async function contextReport(threadId: string, environment: { id: string; path: string | null; hostId: string }, snapshot: Snapshot,
    rows?: Parameters<typeof readSessionBrief>[0]) {
    if (snapshot.profile !== 'aifhub-openspec' || snapshot.target?.kind !== 'openspec') return;
    await serial(`session-brief:${threadId}`, async () => {
      const key = `session-brief:${threadId}`;
      const scope = JSON.stringify([environment.id, environment.path, environment.hostId]);
      const saved = await bb.storage.kv.get<{ scope: string; reports: SessionBriefReport[] }>(key);
      const reports = saved?.scope === scope ? saved.reports : [];
      const previous = reports.find(r => r.target === snapshot.target!.path);
      const report = rows ? readSessionBrief(rows, snapshot.target, previous) : previous;
      if (report) snapshot.sessionBrief = report;
      else delete snapshot.sessionBrief;
      if (report && report.seq !== previous?.seq) await bb.storage.kv.set(key,
        { scope, reports: [...reports.filter(r => r.target !== report.target).slice(-79), report] });
    });
  }
  async function status(input: CardRequest, checkUpdates = false, fresh = false, history?: HistoryRow[]): Promise<Snapshot> {
    const config = await settings.get();
    if (!config.enabled) throw new Error('Карточки отключены в настройках плагина.');
    const { thread, environment } = await context(input.threadId);
    const saved = await bb.storage.kv.get<Selection>(`selection:${input.threadId}`);
    const selection = saved?.environmentId === environment.id ? saved : undefined;
    const newTask = !input.target && (input.newTask ?? selection?.newTask ?? false);
    const target = newTask ? '' : input.target || selection?.target || '';
    const phase = input.phase === 'unknown' ? selection?.phase ?? input.phase : input.phase;
    const runtime = config.runtime === 'auto'
      ? thread.providerId === 'codex' ? 'codex-app'
      : thread.providerId === 'claude-code' ? 'claude'
      : thread.providerId
      : config.runtime;
    const key = JSON.stringify(['status/v1', environment.id, environment.path, environment.hostId, target, runtime, config.sourceRepo, config.upstreamRepo, config.upstreamRef, newTask]);
    const versionKey = JSON.stringify([environment.id, environment.path, environment.hostId, runtime, config.sourceRepo]);
    const remoteKey = `upstream:${environment.hostId}:${config.upstreamRepo}:${config.upstreamRef}`;
    if (versionScopes.size > 100) versionScopes.clear();
    versionScopes.set(input.threadId, versionKey);
    if (watchers.size > 100) watchers.clear();
    const listeners = watchers.get(key) ?? new Set<string>(); listeners.add(input.threadId); watchers.set(key, listeners);
    if (fresh || checkUpdates) cache.invalidate(candidate => candidate === key);
    const snapshot = await cache.get(key, async () => {
      const dirty = fresh && thread.status === 'active' ? await bb.storage.kv.get<{ key: string }>(`updating-versions:${input.threadId}`) : null;
      const collect = async () => {
        const local = dirty?.key === versionKey ? null : readLocalVersions(versionKey);
        let checkRemote = false;
        if (checkUpdates) checkRemote = await serial(`version-check:${remoteKey}`, async () => {
          const previous = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey);
          if (previous?.checkedAt && versionSampleFresh(Date.parse(previous.checkedAt))) return false;
          // Reserve the attempt before the host/network call; reloads, parallel
          // workspaces and failed requests must not bypass the daily limit.
          await bb.storage.kv.set(remoteKey, { version: null, sha: null, ref: null, checkedAt: new Date().toISOString(), error: 'Проверка выполняется; повторная попытка доступна через сутки.' });
          return true;
        });
        try {
          let providerSkills: string[] | undefined;
          const isAcpLikeRuntime = runtime.startsWith('acp-') || runtime === 'antigravity-pool' || runtime.startsWith('antigravity-');
          if (config.runtime === 'auto' && isAcpLikeRuntime) {
            try {
              const { commands } = await bb.sdk.projects.commands({ projectId: thread.projectId, environmentId: environment.id, provider: runtime });
              providerSkills = [...new Set(commands.filter(c => c.source === 'skill' && c.origin === 'project' && !c.pluginId
                && c.name.length <= 100 && /^aif(?:-[a-z0-9]+)*$/.test(c.name)).map(c => c.name))].sort().slice(0, 120);
            } catch { providerSkills = []; }
          }
          const collected = await host.call('collect', { root: environment.path!, target, phase: 'unknown', runtime, sourceRepo: config.sourceRepo,
            ...(providerSkills && { providerSkills }), checkUpdates: checkRemote, cachedVersions: local, upstreamRepo: config.upstreamRepo, upstreamRef: config.upstreamRef }, { hostId: environment.hostId });
          if (!local) {
            const at = Date.now();
            db.prepare('INSERT INTO local_versions (key, at, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at=excluded.at, value=excluded.value')
              .run(versionKey, at, JSON.stringify({ ...collected.versions, installed: null }));
            db.prepare('DELETE FROM local_versions WHERE key IN (SELECT key FROM local_versions ORDER BY at DESC LIMIT -1 OFFSET 100)').run();
            collected.versionsCheckedAt = new Date(at).toISOString();
          } else collected.versionsCheckedAt = local.checkedAt;
          if (checkRemote) {
            const attempt = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey);
            await bb.storage.kv.set(remoteKey, { ...collected.upstream, checkedAt: attempt?.checkedAt ?? new Date().toISOString() });
          }
          return collected;
        } catch (error) {
          if (checkRemote && !disposed) {
            const attempt = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey);
            if (attempt) await bb.storage.kv.set(remoteKey, { ...attempt, error: 'Проверка не завершилась; сохранён суточный интервал повторной попытки.' });
          }
          throw error;
        }
      };
      return !readLocalVersions(versionKey) || dirty?.key === versionKey ? serial(`local-versions:${versionKey}`, collect) : collect();
    }, fresh || checkUpdates);
    // After installation, basic plans remain files but are not AI Factory plans.
    // Release only our managed selection, never reinterpret it as a native plan.
    if (snapshot.configured && isBasicPlanPath(target)) {
      if (selection?.target === target) await bb.storage.kv.delete(`selection:${input.threadId}`);
      return status({ ...input, target: '', phase: 'unknown' }, false, true, history);
    }
    if (snapshot.selectionReset && snapshot.profile !== 'invalid' && target) {
      await bb.storage.kv.set(`selection:${input.threadId}`, { environmentId: environment.id, target: '', phase, newTask: true } satisfies Selection);
      await bb.storage.kv.delete(`chat-plan:${input.threadId}`);
      const recovered = await status({ ...input, target: '', newTask: true }, false, true, history);
      recovered.selectionReset = true;
      recovered.diagnostics = [...new Set([...snapshot.diagnostics, ...recovered.diagnostics])];
      return recovered;
    }
    if (newTask && snapshot.profile !== 'invalid') {
      snapshot.target = null;
      snapshot.checks = [];
      snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, 'new-task'])).digest('hex');
    }
    snapshot.upstream = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey) ?? snapshot.upstream;
    if (snapshot.phase !== phase) {
      snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, phase])).digest('hex');
      snapshot.phase = phase;
      snapshot.phaseSource = phase === 'unknown' ? 'Этап не указан; состояние файлов не доказывает активный вызов' : 'Этап указан агентом в карточке; выполнение проверяется BB';
    }
    const projectKey = `${environment.hostId}:${environment.path!}`;
    snapshot.readiness = applySkipped(applyRan(snapshot.readiness, await bb.storage.kv.get<string[]>(`readiness-ran:${projectKey}`) ?? []),
      await bb.storage.kv.get<string[]>(`readiness-skip:${projectKey}`) ?? []);
    await contextReport(input.threadId, environment, snapshot);
    snapshot.threadState = thread.runtime.displayStatus;
    try {
      snapshot.pendingQuestions = (await bb.sdk.threads.interactions.list({ threadId: input.threadId })).length;
      if (snapshot.pendingQuestions > 0) snapshot.threadState = 'awaiting_input';
    } catch { snapshot.pendingQuestions = null; }
    try {
      const rows = await bb.sdk.threads.events.list({ threadId: input.threadId,
        order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] });
      history?.push(...rows);
      snapshot.pendingConfirmation = pendingConfirmation(rows);
      await contextReport(input.threadId, environment, snapshot, rows);
      if (snapshot.profile === 'aifhub-openspec' && snapshot.target?.kind === 'openspec') {
        const reply = [...rows].sort((a, b) => b.seq - a.seq).find(row => row.type === 'item/completed'
          && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId
          && row.data.item.text.replace(/::aif-chat\{[^\n]*\}/g, '').trim());
        if (reply?.type === 'item/completed' && reply.data.item.type === 'agentMessage') {
          const command = rulesSyncCommand(reply.data.item.text, snapshot.target.id);
          if (command) snapshot.rulesSync = { command, seq: reply.seq };
        }
      }
      if (!snapshot.configured && snapshot.profile === 'none' && !snapshot.target) {
        const savedPlan = await bb.storage.kv.get<ChatPlanRecord>(`chat-plan:${input.threadId}`);
        const accepted = savedPlan?.environmentId === environment.id && savedPlan.root === snapshot.root ? savedPlan : null;
        const proposed = readChatPlan(rows);
        const plan = proposed ?? accepted;
        if (plan) snapshot.chatPlan = { seq: plan.seq, hash: plan.hash, title: plan.title,
          accepted: !!accepted && plan.seq === accepted.seq && plan.hash === accepted.hash };
      }
    } catch {
      snapshot.pendingConfirmation = null;
      snapshot.diagnostics.push('Не удалось проверить, ожидается ли подтверждение пользователя. Обновите статус.');
    }
    if (snapshot.pendingConfirmation !== false) snapshot.threadState = 'awaiting_input';
    if (snapshot.sessionBrief) snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, snapshot.sessionBrief])).digest('hex');
    if (snapshot.rulesSync) snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, snapshot.rulesSync])).digest('hex');
    if (snapshot.chatPlan) snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, snapshot.chatPlan])).digest('hex');
    snapshot.actions = workflowActions(snapshot);
    await chatChecks(input.threadId, environment.id, environment.hostId, snapshot, fresh);
    lockUnchangedChecks(snapshot);
    if (snapshot.preparation?.length) {
      const key = preparationKey(environment);
      if (requiredPreparationComplete(snapshot.preparation)) {
        snapshot.preparationVisible = false;
        if (await bb.storage.kv.get<boolean>(key)) {
          await bb.storage.kv.delete(key);
          bb.log.debug(`aif-chat: cleared completed preparation visibility key=${key}`);
        }
      } else {
        snapshot.preparationVisible = await bb.storage.kv.get<boolean>(key) === true;
      }
    }
    return snapshot;
  }
  async function show(input: CardRequest) {
    const { environment } = await context(input.threadId);
    const snapshot = await status(input, false, true);
    if (snapshot.profile === 'invalid' && input.target) {
      const withoutTarget = await status({ ...input, target: '' }, false, true);
      if (withoutTarget.profile !== 'invalid') {
        snapshot.diagnostics = [...new Set([...snapshot.diagnostics, 'Параметр target принимает только путь к активному плану или change; для этапов без плана оставьте target пустым.'])];
        return { snapshot, previewDirective: '' };
      }
      const cardId = randomUUID();
      await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId, environmentId: environment.id });
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { snapshot, previewDirective: cardDirective({ cardId, target: '', phase: input.phase }) };
    }
    const previous = await bb.storage.kv.get<Selection>(`selection:${input.threadId}`);
    const selectedTarget = snapshot.selectionReset ? '' : input.target;
    await bb.storage.kv.set(`selection:${input.threadId}`, { environmentId: environment.id, target: selectedTarget, phase: input.phase,
      newTask: snapshot.selectionReset === true || !selectedTarget && (input.newTask ?? (previous?.environmentId === environment.id ? previous.newTask ?? false : false)) } satisfies Selection);
    if (input.phase === 'plan' && !snapshot.configured && snapshot.profile === 'none') {
      await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId: randomUUID(), environmentId: environment.id });
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { snapshot, previewDirective: '' };
    }
    if (snapshot.pendingConfirmation || snapshot.pendingQuestions) {
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { snapshot, previewDirective: '' };
    }
    const cardId = randomUUID();
    await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId, environmentId: environment.id });
    bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
    return { snapshot, previewDirective: cardDirective({ cardId, target: snapshot.target?.path ?? selectedTarget, phase: input.phase }) };
  }
  async function saveCompletedPlan(threadId: string, expectedText?: string) {
    return serial(`plan-document:${threadId}`, async () => {
      if (!enabled) return null;
      const { thread, environment } = await context(threadId);
      if (thread.status !== 'idle' || thread.queuedMessageCount || thread.activeBackgroundAgentCount) return null;
      const rows = await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] });
      const plan = readChatPlan(rows);
      if (!plan || expectedText !== undefined && plan.text !== expectedText.trim()) return null;
      type Saved = { environmentId: string; root: string; path: string; seq: number; hash: string };
      const previous = await bb.storage.kv.get<Saved>(`plan-document:${threadId}`);
      if (previous?.environmentId === environment.id && previous.root === environment.path && previous.seq === plan.seq && previous.hash === plan.hash)
        return { path: previous.path, seq: previous.seq, hash: previous.hash, environmentId: environment.id };
      const snapshot = await status({ threadId, target: '', phase: 'unknown' }, false, true);
      if (snapshot.configured || snapshot.profile !== 'none') return null;
      const latest = await context(threadId);
      const check = readChatPlan(await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }));
      if (latest.environment.id !== environment.id || latest.environment.path !== snapshot.root || latest.thread.status !== 'idle'
        || latest.thread.queuedMessageCount || !check || check.seq !== plan.seq || check.hash !== plan.hash) return null;
      let result: { path: string };
      try {
        result = await host.call('savePlan', { root: snapshot.root, threadId, seq: plan.seq, hash: plan.hash, text: plan.text }, { hostId: environment.hostId });
      } catch (error) {
        bb.log.warn(`aif-chat: plan export failed threadId=${threadId}: ${errMessage(error)}`);
        throw error;
      }
      await bb.storage.kv.set(`plan-document:${threadId}`, { environmentId: environment.id, root: snapshot.root, ...result, seq: plan.seq, hash: plan.hash } satisfies Saved);
      await bb.storage.kv.set(`selection:${threadId}`, { environmentId: environment.id, target: result.path, phase: 'plan', newTask: false } satisfies Selection);
      await bb.storage.kv.set(`inline-card:${threadId}`, { cardId: randomUUID(), environmentId: environment.id });
      bb.log.debug(`aif-chat: plan exported threadId=${threadId} path=${result.path}`);
      cache.invalidate(key => !!watchers.get(key)?.has(threadId));
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return { ...result, seq: plan.seq, hash: plan.hash, environmentId: environment.id };
    });
  }
  const isHandoffWorkerThread = (threadId: string) => !!db.prepare(
    "SELECT 1 FROM handoff_attempts a JOIN handoff_runs r ON r.id = a.runId WHERE a.threadId=? AND a.role <> 'grilling' AND r.threadId <> a.threadId AND r.active = 1 LIMIT 1",
  ).get(threadId);
  async function suggested(threadId: string, fresh = false) {
    const empty: Suggestions = { sourceKey: '', fingerprint: '', threadState: 'unknown', items: [], gate: null, gateError: null, origin: 'reply' };
    if (!enabled || entry.suppressesAif(threadId)) return { view: empty, ids: [] as string[], hidden: [] as string[], snapshot: null, proposal: null };
    const { output } = await bb.sdk.threads.output({ threadId });
    const reply = analyzeReply(output ?? '');
    const isHandoffWorker = isHandoffWorkerThread(threadId);
    if (isHandoffWorker) {
      if (!reply.gate && !reply.error) return { view: empty, ids: [] as string[], hidden: [] as string[], snapshot: null, proposal: null };
      const view: Suggestions = {
        sourceKey: suggestionSource('', output ?? ''), fingerprint: '', threadState: 'idle',
        items: [], gate: reply.gate, gateError: reply.error, ...(reply.warning ? { gateWarning: reply.warning } : {}), origin: 'reply',
      };
      return { view, ids: [] as string[], hidden: [] as string[], snapshot: null, proposal: null };
    }
    const ids = [...reply.ids];
    const applyQuestion = asksToApplyPlanChanges(output ?? '');
    if (!ids.length && !reply.gate && !reply.error && !applyQuestion) {
      const { scope } = await resolveWorkflowScope({ threadId });
      if (!(threadAifOverrides.get(threadId) ?? entry.view(threadId).localAif ?? (readEffectiveMode(scope).mode === 'aif'))) return { view: empty, ids, hidden: [] as string[], snapshot: null, proposal: null };
      return fallbackSuggestions(threadId, output, fresh);
    }
    const history: HistoryRow[] = [];
    const snapshot = await status({ threadId, target: '', phase: 'unknown' }, false, fresh, history);
    let proposal: ReturnType<typeof pendingImproveProposal> = null;
    if (applyQuestion && !reply.warning && snapshot.configured && snapshot.profile !== 'invalid') {
      try { proposal = pendingImproveProposal(await bb.sdk.threads.events.list({ threadId,
        order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }), output, snapshot.target); }
      catch { /* Unknown history cannot authorize an approval shortcut. */ }
    }
    if (proposal) ids.unshift(IMPROVE_APPROVAL);
    const approvalThread = proposal ? (await context(threadId)).thread : null;
    const sourceKey = suggestionSource(snapshot.root, output, proposal?.seq);
    const dismissed = await bb.storage.kv.get<DismissedSuggestions>(`suggestions-dismissed:${threadId}`);
    const hidden = dismissed?.sourceKey === sourceKey ? dismissed.ids : [];
    const prefix = ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/';
    const blockedReason = reply.gate?.blocking ? 'Gate содержит блокирующие проблемы.' : reply.warning;
    const contextBlock = snapshot.rulesSync ? 'Сначала синхронизируйте правила выбранного change.'
      : sessionBriefBlocked(snapshot) ? 'Сначала восстановите SessionBrief выбранного change.' : null;
    const specialChip = (id: string) => id === IMPROVE_APPROVAL || id === GATE_EVIDENCE_COMMAND || id === SESSION_BRIEF_COMMAND;
    // Plugin skills ship with the plugin, so a broken project AI Factory config does not turn them off.
    const pluginSkill = (id: string) => (PLUGIN_SKILLS as readonly string[]).includes(id);
    const skillInstalled = (id: string) => snapshot.skills.includes(id) || pluginSkill(id);
    const offered = ids.filter(id => !hidden.includes(id));
    const items: Suggestions['items'] = offered.filter(id => specialChip(id) || skillInstalled(id) || id === reply.next).map(id => id === IMPROVE_APPROVAL && proposal ? {
      id, label: 'Применить всё', kind: 'improve-approval' as const, command: proposal.command,
      available: !reply.error && !reply.gate?.blocking && snapshot.skills.includes('aif-improve')
        && snapshot.pendingQuestions === 0 && snapshot.pendingConfirmation === true && !!approvalThread
        && ['idle', 'error'].includes(approvalThread.status) && !approvalThread.queuedMessageCount && !approvalThread.activeBackgroundAgentCount,
      reason: 'Подтвердить только предложенные в этом ответе улучшения выбранного плана; без запуска выполнения',
      probability: null,
    } : id === GATE_EVIDENCE_COMMAND && reply.evidenceCommands.length ? { id,
      label: `Сохранить результат ${reply.evidenceCommands.at(-1)!.gate}${reply.evidenceCommands.at(-1)!.placeholder ? ' · уточнить файл' : ''}`,
      command: reply.commands.get(id)!,
      available: !reply.error && gateEvidenceCommandAvailable(snapshot) && reply.evidenceCommands.at(-1)?.change === snapshot.target?.id,
      reason: reply.evidenceCommands.at(-1)!.placeholder
        ? 'Отправить команду агенту: <…> — шаблон пути, владелец workflow должен выбрать или подготовить исходный отчёт и проверить evidence.'
        : 'Передать команду штатному writer выбранного change. Сохранение и актуальность evidence проверяет владелец workflow; отправка не означает PASS.',
      probability: null,
    } : id === SESSION_BRIEF_COMMAND ? { id, label: 'Пересобрать SessionBrief', command: reply.commands.get(id)!,
      available: !reply.error && sessionBriefCommandAvailable(snapshot) && briefCommands(reply.commands.get(id)!).some(c => c.change === snapshot.target?.id),
      reason: 'Пересобрать контекст только выбранного change; команда объявлена установленным расширением',
      probability: null,
    } : ({ id, command: withTopic(`${prefix}${reply.commands.get(id) ?? id}`, id, reply.next === id ? reply.gate?.suggested_next?.reason : null),
      available: !reply.error && !blockedByGate(id, reply.gate, reply.warning) && !(id === 'aif-implement' && contextBlock) && !(id === 'aif-commit' && commitNavigationDeferred(snapshot)) && !unchangedCheck(snapshot, id, reply.commands.get(id)) && (snapshot.profile !== 'invalid' || pluginSkill(id)) && skillInstalled(id),
      reason: reply.error ?? (id === 'aif-implement' && contextBlock ? contextBlock : blockedByGate(id, reply.gate, reply.warning) ? blockedReason! : id === 'aif-commit' && commitNavigationDeferred(snapshot) ? 'Коммиты привязаны к плану; продолжите aif-implement до разрешённого commit-boundary.' : unchangedCheck(snapshot, id, reply.commands.get(id)) ? unchangedReason : snapshot.profile === 'invalid' && !pluginSkill(id) ? (snapshot.diagnostics[0] ?? 'Проверьте конфигурацию проекта.') : !skillInstalled(id) ? `Команда ${id} не установлена для ${snapshot.runtime}. Добавьте этот skill в установку AI Factory проекта.` : reply.next === id ? reply.gate?.suggested_next?.reason ?? 'Следующий шаг из gate' : 'Команда из последнего ответа агента'),
      probability: null,
    }));
    if (offered.length > items.length) bb.log.debug(`aif-chat: suggestions threadId=${threadId} shown=${items.length} hiddenUnknown=${offered.length - items.length}`);
    await chipScoringFor(threadId, sourceKey, reply.prose, items, snapshot, history, [...reply.commands.keys(), ...ids], hidden, reply);
    const view: Suggestions = { sourceKey, fingerprint: snapshot.fingerprint, threadState: snapshot.threadState, gate: reply.gate, gateError: reply.error, gateWarning: reply.warning, origin: 'reply', items };
    return { view, ids: items.map(item => item.id), hidden, snapshot, proposal };
  }
  async function fallbackSuggestions(threadId: string, output: string | null, fresh: boolean) {
    const history: HistoryRow[] = [];
    const snapshot = await status({ threadId, target: '', phase: 'unknown' }, false, fresh, history);
    const sourceKey = suggestionSource(snapshot.root, output);
    const dismissed = await bb.storage.kv.get<DismissedSuggestions>(`suggestions-dismissed:${threadId}`);
    const hidden = dismissed?.sourceKey === sourceKey ? dismissed.ids : [];
    const items = nextStepItems(snapshot.actions, { skills: snapshot.skills, invalid: snapshot.profile === 'invalid',
      prefix: ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/', hidden });
    bb.log.debug(`aif-chat: fallback suggestions threadId=${threadId} count=${items.length}`);
    await chipScoringFor(threadId, sourceKey, output ?? '', items, snapshot, history, items.map(i => i.id), hidden);
    const view: Suggestions = { sourceKey, fingerprint: snapshot.fingerprint, threadState: snapshot.threadState, gate: null, gateError: null, origin: 'plan', items };
    return { view, ids: items.map(i => i.id), hidden, snapshot, proposal: null };
  }
  // Requested model per child thread, cached by id + updatedAt so panel refreshes do not re-read events.
  const childModels = new Map<string, ChildModel>();
  async function childModelFor(c: { id: string; title?: string | null; providerId?: string | null; updatedAt: unknown }, state: DelegationState): Promise<ChildModel> {
    const key = `${c.id}:${String(c.updatedAt)}:${JSON.stringify([state.choice, state.research, state.research2, state.research3, state.verify, state.review])}`;
    const hit = childModels.get(key);
    if (hit) return hit;
    try {
      const rows = await bb.sdk.threads.events.list({ threadId: c.id, order: 'desc', limit: '20', types: ['client/turn/requested', 'provider/modelFallback'] });
      const value = childModel(rows, { title: c.title ?? null, providerId: c.providerId ?? null }, state);
      childModels.set(key, value);
      if (childModels.size > 200) childModels.delete(childModels.keys().next().value!);
      return value;
    } catch (error) {
      bb.log.warn(`aif-chat: child model read failed childId=${c.id}: ${error instanceof Error ? error.message : String(error)}`);
      return { execution: null, fallback: null, mismatch: null };
    }
  }
  const checkerToggleKey = (environment: { hostId: string; path: string | null }) =>
    `checker-delegation:${environment.hostId}:${environment.path!}`;
  async function readCheckerToggle(environment: { hostId: string; path: string | null }): Promise<CheckerToggle> {
    const parsed = checkerToggleSchema.safeParse(await bb.storage.kv.get(checkerToggleKey(environment)));
    return parsed.success ? parsed.data : { verify: true, review: true };
  }
  async function setCheckerEnabled(targetInput: WorkflowScopeInput | string, role: CheckerRole, enabled: boolean): Promise<DelegationView> {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const key = checkerToggleKey(environment);
    await serial(key, async () => {
      const current = await readCheckerToggle(environment);
      await bb.storage.kv.set(key, { ...current, [role]: enabled });
    });
    bb.log.info(`aif-chat: checker toggle set target=${target.threadId ?? target.projectId} role=${role} enabled=${enabled}`);
    invalidateRoot(environment.hostId, environment.path);
    bb.rpc.experimental_invalidate([projectTag(target.projectId), ...(target.threadId ? [threadTag(target.threadId)] : [])]);
    return delegationView(targetInput);
  }
  function readProfile(scope: Scope, owner: string): Profile {
    const row = db.prepare('SELECT value FROM handoff_profiles WHERE scope=? AND owner=?').get(scope, owner) as { value: string } | undefined;
    return row ? profileSchema.parse(JSON.parse(row.value)) : {};
  }

  function clearLegacyRoleOverrides(projectId: string, roles: readonly ('implement' | 'verify' | 'review')[]) {
    const current = readProfile('project', projectId);
    const cleaned = stripSharedRoleOverrides(current, roles);
    if (Object.keys(cleaned).length === Object.keys(current).length) return;
    db.prepare('UPDATE handoff_profiles SET value=? WHERE scope=? AND owner=?').run(JSON.stringify(cleaned), 'project', projectId);
  }

  async function handoffSettings(targetInput: WorkflowScopeInput | string, requestedScope: Scope, researchPatch?: Partial<Research>) {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const scope: Scope = !target.threadId && requestedScope === 'task' ? 'project' : requestedScope;
    const catalogs = new Map<string, Awaited<ReturnType<typeof bb.sdk.providers.models>> | null>();
    const loadCatalog = async (id: string) => {
      if (!catalogs.has(id)) {
        const routing = environment.id
          ? { environmentId: environment.id }
          : { hostId: environment.hostId, projectId: target.projectId };
        catalogs.set(id, await bb.sdk.providers.models({ providerId: id, ...routing }).catch(() => null));
      }
      return catalogs.get(id)!;
    };
    const primaryProvider = target.providerId;
    const [primaryCatalog, inheritedVerify, rawGitConfig, rawDelegation] = await Promise.all([
      loadCatalog(primaryProvider),
      host.call('handoffConfig', { root: environment.path }, { hostId: environment.hostId }),
      host.call('handoffGitConfig', { root: environment.path }, { hostId: environment.hostId }).catch(() => null),
      scope === 'global'
        ? Promise.resolve(null)
        : host.call('delegation', { root: environment.path }, { hostId: environment.hostId }).catch(() => null),
    ]);
    const parsedGit = projectGitSchema.partial().safeParse(rawGitConfig);
    const projectConfigGit: Partial<ProjectGit> = parsedGit.success ? parsedGit.data : {};
    const parsedDelegation = delegationStateSchema.safeParse(rawDelegation);
    const delegation = parsedDelegation.success ? parsedDelegation.data : null;
    const seedProvider = primaryCatalog?.providers.find(p => p.id === primaryProvider && p.available)?.id
      ?? primaryCatalog?.providers.find(p => p.available)?.id
      ?? 'codex';
    const seedCatalog = seedProvider === primaryProvider && primaryCatalog?.models.length ? primaryCatalog : await loadCatalog(seedProvider);
    const owners = { global: '', project: target.projectId, task: target.threadId ?? '' };
    const overrides = readProfile(scope, owners[scope]);
    const globalProfile = scope === 'global' ? overrides : readProfile('global', '');
    const projectProfile = scope === 'project' ? overrides : scope === 'task' ? readProfile('project', target.projectId) : null;
    const inheritedGitBase = resolveSettings(
      null,
      ...(scope === 'global' ? [] : [globalProfile, projectConfigGit]),
      ...(scope === 'task' && projectProfile ? [projectProfile] : []),
    );
    const inheritedGit: ProjectGit = projectGitSchema.parse({
      git: inheritedGitBase.git,
      baseBranch: inheritedGitBase.baseBranch,
      createPlanBranch: inheritedGitBase.createPlanBranch,
      branchPrefix: inheritedGitBase.branchPrefix,
      skipPushPrompt: inheritedGitBase.skipPushPrompt,
    });
    const layers: Profile[] = scope === 'global'
      ? [globalProfile]
      : scope === 'project'
        ? [globalProfile, projectConfigGit, delegationToHandoffLayer(delegation), projectProfile!]
        : [globalProfile, projectConfigGit, delegationToHandoffLayer(delegation), projectProfile!, overrides];
    const gitInherited = isGitInherited(overrides);
    const latest = target.threadId ? handoff.latest(target.threadId) : null;
    const active = latest && !['done','verified','stopped'].includes(latest.phase) ? latest : null;
    const run = scope === 'task' ? active : null;
    const stored = run && db.prepare('SELECT value FROM handoff_settings WHERE runId=?').get(run.id) as { value: string } | null;
    const defaultModel = seedCatalog?.models.find(model => model.isDefault) ?? seedCatalog?.models[0];
    const seed = defaultModel ? { providerId: seedProvider, model: defaultModel.model, reasoningLevel: defaultModel.defaultReasoningEffort || null } : null;
    const base = resolveSettings(seed,...layers);
    const offerResearch = scope === 'task' && !base.explore;
    const threadResearch = offerResearch && target.threadId ? db.prepare('SELECT value FROM handoff_thread_research WHERE threadId=?').get(target.threadId) as {value:string} | undefined : undefined;
    const effective = resolveSettings(seed,...layers,...(threadResearch ? [researchSchema.partial().parse(JSON.parse(threadResearch.value))] : []),
      ...(offerResearch && researchPatch ? [researchPatch] : []), ...(stored ? [profileSchema.parse(JSON.parse(stored.value))] : []));
    const roleProviders = [...new Set(enabledRoles(effective).map(role => effective[role]?.providerId).filter((id): id is string => !!id))];
    await Promise.all(roleProviders.map(loadCatalog));
    const issues = enabledRoles(effective).flatMap(role => {
      const pick = effective[role];
      const catalog = pick ? catalogs.get(pick.providerId) : null;
      const model = catalog?.models.find(m => m.model === pick?.model || m.id === pick?.model);
      const available = !!pick && catalog?.providers.some(p => p.id === pick.providerId && p.available) && model &&
        (!pick.reasoningLevel || model.supportedReasoningEfforts.some(r => r.reasoningEffort === pick.reasoningLevel));
      return available ? [] : [roleNames[role] + ' — выбранная модель или уровень рассуждения недоступны в этой среде.'];
    });
    return { effective, offerResearch, overrides, inheritedVerify, inheritedGit, gitInherited, issues, locked: !!run && run.phase !== 'grilling' && !handoff.recovery(run), started: !!run };
  }

  async function saveHandoffSettings(input: WorkflowScopeInput & { scope: Scope; patch: Profile; inherit?: keyof Settings; inheritKeys?: (keyof Settings)[] }) {
    const target = await resolveTarget(input);
    const scope: Scope = !target.threadId && input.scope === 'task' ? 'project' : input.scope;
    const owner = scope === 'global' ? '' : scope === 'project' ? target.projectId : target.threadId!;
    db.transaction(() => {
      const run = target.threadId ? handoff.latest(target.threadId) : null;
      if (run && scope === 'task' && !['stopped','done','verified'].includes(run.phase)) {
        const keys = Object.keys(input.patch);
        const canEditPlanMode = run.phase === 'grilling' && !input.inherit && !input.inheritKeys?.length && keys.length === 1 && !!input.patch.planMode;
        const canEditPausedRoles = !!handoff.recovery(run) && !input.inherit && !input.inheritKeys?.length && keys.length > 0 && keys.every(k => ROLE_SETTING_KEYS.has(k));
        if (canEditPlanMode) {
          db.prepare("UPDATE handoff_settings SET value=json_set(value,'$.planMode',?) WHERE runId=?").run(input.patch.planMode, run.id);
          handoff.transition({ runId: run.id, phase: run.phase, revision: run.revision, eventId: randomUUID(), decision: 'plan_mode', basis: input.patch.planMode! }, {});
          return;
        }
        if (canEditPausedRoles) {
          const row = db.prepare('SELECT value FROM handoff_settings WHERE runId=?').get(run.id) as { value: string } | undefined;
          if (row) {
            const nextSettings = { ...JSON.parse(row.value), ...input.patch };
            db.prepare('UPDATE handoff_settings SET value=? WHERE runId=?').run(JSON.stringify(nextSettings), run.id);
          }
          return;
        }
        throw new Error('В текущем Run режим плана можно изменить только до планирования.');
      }
      const updated = { ...readProfile(scope, owner), ...input.patch };
      if (input.inherit) delete updated[input.inherit];
      if (input.inheritKeys?.length) {
        for (const key of input.inheritKeys) delete updated[key];
      }
      db.prepare('INSERT INTO handoff_profiles VALUES (?,?,?) ON CONFLICT(scope,owner) DO UPDATE SET value=excluded.value')
        .run(scope, owner, JSON.stringify(updated));
    }).immediate();
    bb.rpc.experimental_invalidate(['handoff-settings', projectTag(target.projectId), ...(target.threadId ? [threadTag(target.threadId)] : [])]);
    bb.log.debug(`handoff settings scope=${scope} fields=${Object.keys(input.patch).join(',')}`);
    return handoffSettings(input, scope);
  }
  async function delegationView(targetInput: WorkflowScopeInput | string): Promise<DelegationView> {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const defaults = delegationDefaultsSchema.safeParse(await bb.storage.kv.get<DelegationDefaults>('delegation-defaults'));
    const [state, providers, children, checkersEnabled] = await Promise.all([
      host.call('delegation', { root: environment.path }, { hostId: environment.hostId }),
      bb.sdk.providers.list(environment.id ? { environmentId: environment.id } : { hostId: environment.hostId }).catch(() => []),
      target.threadId ? bb.sdk.threads.list({ parentThreadId: target.threadId, limit: 20 }).catch(() => []) : Promise.resolve([]),
      readCheckerToggle(environment),
    ]);
    return { ...state,
      providers: providers.filter(p => p.available).map(p => ({ id: p.id, name: p.displayName })),
      children: await Promise.all(children.map(async c => ({ id: c.id, title: c.title ?? null, status: c.status, providerId: c.providerId ?? null, updatedAt: String(c.updatedAt), worktree: c.environmentIsWorktree === true,
        ...await childModelFor(c, state) }))),
      defaults: defaults.success ? defaults.data : null,
      appliedDefaults: null,
      checkersEnabled };
  }
  async function setDelegation(targetInput: WorkflowScopeInput | string, choice: DelegationChoice, role: DelegationRole = 'implement') {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const state = await host.call('setDelegation', { root: environment.path, choice, role }, { hostId: environment.hostId });
    if (choice.mode === 'bb' && (CHECKER_ROLES as readonly string[]).includes(role)) {
      const checkerRole = role as CheckerRole;
      const key = checkerToggleKey(environment);
      await serial(key, async () => {
        const current = await readCheckerToggle(environment);
        await bb.storage.kv.set(key, { ...current, [checkerRole]: true });
      });
    }
    if (role === 'implement' || role === 'verify' || role === 'review') {
      clearLegacyRoleOverrides(target.projectId, [role]);
    }
    await markApplied(environment);
    bb.log.info(`aif-chat: delegation saved target=${target.threadId ?? target.projectId} role=${role} mode=${choice.mode}`);
    if (state.removedLegacy) bb.log.info(`aif-chat: removed legacy runner root=${environment.path}`);
    if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
    else invalidateRoot(environment.hostId, environment.path);
    bb.rpc.experimental_invalidate(['handoff-settings', projectTag(target.projectId), ...(target.threadId ? [threadTag(target.threadId)] : [])]);
    return delegationView(targetInput);
  }
  async function setDelegationDefaults(targetInput: WorkflowScopeInput | string, action: 'from-project' | 'apply' | 'clear') {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const root = environment.path;
    const hostId = environment.hostId;
    if (action === 'clear') {
      await bb.storage.kv.delete('delegation-defaults');
    } else if (action === 'from-project') {
      const state = await host.call('delegation', { root }, { hostId });
      const defaults: DelegationDefaults = { implement: state.choice, research: state.research, research2: state.research2, research3: state.research3, verify: state.verify, review: state.review };
      if (DELEGATION_ROLES.every(role => defaults[role].mode === 'self')) throw new Error('В этом проекте у всех ролей «Этот агент» — брать нечего.');
      await bb.storage.kv.set('delegation-defaults', defaults);
    } else {
      const parsed = delegationDefaultsSchema.safeParse(await bb.storage.kv.get<DelegationDefaults>('delegation-defaults'));
      if (!parsed.success) throw new Error('Модели по умолчанию не заданы.');
      const state = await host.call('delegation', { root }, { hostId });
      await applyDefaults(root, hostId, parsed.data, state.foreign);
      clearLegacyRoleOverrides(target.projectId, ['implement', 'verify', 'review']);
    }
    if (action !== 'clear') await markApplied(environment);
    bb.log.info(`aif-chat: delegation defaults ${action} target=${target.threadId ?? target.projectId}`);
    if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
    else invalidateRoot(environment.hostId, environment.path);
    const baseTags = [projectTag(target.projectId), ...(target.threadId ? [threadTag(target.threadId)] : [])];
    bb.rpc.experimental_invalidate(action === 'apply' ? ['handoff-settings', ...baseTags] : baseTags);
    return delegationView(targetInput);
  }
  async function applyDefaults(root: string, hostId: string, defaults: DelegationDefaults, foreign: string | null): Promise<DelegationRole[]> {
    const written: DelegationRole[] = [];
    for (const role of DELEGATION_ROLES) {
      if (role === 'implement' && foreign) continue;
      await host.call('setDelegation', { root, choice: defaults[role], role }, { hostId });
      written.push(role);
    }
    return written;
  }
  const appliedDefaultsKey = (environment: { hostId: string; path: string | null }) => `delegation-defaults-applied:${environment.hostId}:${environment.path!}`;
  async function markApplied(environment: { hostId: string; path: string | null }) {
    await bb.storage.kv.set(appliedDefaultsKey(environment), new Date().toISOString());
  }
  const ROLE_NAMES: Record<DelegationRole, string> = { implement: 'Код', research: 'Разведчик 1', research2: 'Разведчик 2', research3: 'Разведчик 3', verify: 'Проверка', review: 'Ревью' };
  async function autoApplyDefaults(targetInput: WorkflowScopeInput | string): Promise<string | null> {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const root = environment.path;
    const hostId = environment.hostId;
    return serial(`defaults-apply:${hostId}:${root}`, async () => {
      const parsed = delegationDefaultsSchema.safeParse(await bb.storage.kv.get<DelegationDefaults>('delegation-defaults'));
      if (!parsed.success || !DELEGATION_ROLES.some(role => parsed.data[role].mode === 'bb')) return null;
      if (await bb.storage.kv.get(appliedDefaultsKey(environment))) return null;
      const state = await host.call('delegation', { root }, { hostId });
      if (!state.configured || state.error !== null
        || !DELEGATION_ROLES.every(role => (role === 'implement' ? state.choice : state[role]).mode === 'self')) return null;
      let roles: DelegationRole[];
      try {
        roles = await applyDefaults(root, hostId, parsed.data, state.foreign);
      } catch (error) {
        bb.log.warn(`aif-chat: delegation defaults auto-apply failed target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
      await markApplied(environment);
      bb.log.info(`aif-chat: delegation defaults auto-applied target=${target.threadId ?? target.projectId} roles=${roles.join(',')}`);
      if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
      else invalidateRoot(hostId, root);
      bb.rpc.experimental_invalidate([projectTag(target.projectId), ...(target.threadId ? [threadTag(target.threadId)] : [])]);
      const parts = roles.flatMap(role => {
        const choice = parsed.data[role];
        return choice.mode === 'bb' ? [`${ROLE_NAMES[role]} — ${modelSpec(choice)}`] : [];
      });
      return `Применены модели по умолчанию: ${parts.join(', ')}`;
    });
  }
  async function syncThreadNeedsActivation(threadId: string, on: boolean) {
    if (!on) {
      threadNeedsActivation.delete(threadId);
      return;
    }
    if (threadHasAifContext.has(threadId)) return;
    try {
      const prior = await bb.sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'asc', limit: '1' });
      if (prior.length > 0) addBounded(threadNeedsActivation, threadId);
    } catch {}
  }
  const WORKSPACE_PROBE_TTL_MS = 10_000;
  const workspaceProbeCache = new Map<string, { at: number; path: string; value: WorkspaceProbe }>();
  async function probeWorkspaceCached(workspace: WorkspaceRef | null): Promise<WorkspaceProbe | null> {
    if (!workspace) return null;
    const key = `${workspace.hostId}:${normalizeScopePath(workspace.path)}`;
    const cached = workspaceProbeCache.get(key);
    if (cached && Date.now() - cached.at < WORKSPACE_PROBE_TTL_MS) return cached.value;
    try {
      const raw = await host.call('probeWorkspace', { root: workspace.path }, { hostId: workspace.hostId });
      const parsed = workspaceProbeSchema.safeParse(raw);
      if (!parsed.success) return null;
      if (!workspaceProbeCache.has(key) && workspaceProbeCache.size >= 100) {
        workspaceProbeCache.delete(workspaceProbeCache.keys().next().value!);
      }
      workspaceProbeCache.set(key, { at: Date.now(), path: workspace.path, value: parsed.data });
      return parsed.data;
    } catch {
      return null;
    }
  }
  async function aifModeView(threadId: string | undefined, projectId: string, on: boolean, workspace: WorkspaceRef | null = null) {
    const probe = threadId ? null : await probeWorkspaceCached(workspace);
    const configured = threadId
      ? await status({ threadId, target: '', phase: 'unknown' }).then(s => s.configured).catch(() => null)
      : (probe ? probe.configured : null);
    const needsActivation = Boolean(threadId && on && threadNeedsActivation.has(threadId));
    return {
      projectId,
      on,
      configured,
      ...(needsActivation ? { needsActivation: true } : {}),
      ...(probe ? { workspace: probe } : {}),
    };
  }
  const chipScoreCache = new Map<string, Record<string, number>>();
  const chipScoreInflight = new Set<string>();
  const rememberChipScore = (key: string, value: Record<string, number>) => {
    if (!chipScoreCache.has(key) && chipScoreCache.size >= CHIP_SCORE_CACHE_LIMIT) chipScoreCache.delete(chipScoreCache.keys().next().value!);
    chipScoreCache.set(key, value);
  };
  const CHIP_SCORING_KV = 'chip-scoring';
  const scoringState = async (): Promise<ChipScoringState> => {
    const parsed = chipScoringStateSchema.safeParse(await bb.storage.kv.get(CHIP_SCORING_KV) ?? {});
    return parsed.success ? parsed.data : chipScoringStateSchema.parse({});
  };
  async function catalogSecrets(): Promise<{ available: boolean; names: string[] }> {
    try {
      const { variables } = await bb.sdk.plugins.callRpc({ pluginId: 'env-catalog', method: 'env_list', input: { kind: 'secret' },
        outputSchema: envListOutputSchema, signal: AbortSignal.timeout(5000) });
      const gemini = (name: string) => name.toUpperCase().includes('GEMINI');
      const names = variables.map(v => v.name).sort((a, b) => Number(gemini(b)) - Number(gemini(a)) || a.localeCompare(b));
      return { available: true, names };
    } catch (error) {
      bb.log.warn(`aif-chat: env-catalog unavailable: ${error instanceof Error ? error.name : 'error'}`);
      return { available: false, names: [] };
    }
  }
  async function chipScoringView(): Promise<ChipScoringView> {
    const [state, catalog, config] = await Promise.all([scoringState(), catalogSecrets(), settings.get()]);
    const { revision, ...view } = state;
    const manualKeySet = state.connection ? !!systemOneKey(config.systemOneCredential, state.connection.endpoint) : !!config.decisionsKey;
    return { ...view, catalogAvailable: catalog.available, catalogNames: catalog.names, manualKeySet };
  }
  function systemOneKey(credential: string, endpoint: string): string | null {
    if (!credential) return null;
    try {
      const stored = JSON.parse(credential);
      return stored?.endpoint === endpoint && typeof stored.key === 'string' ? stored.key : null;
    } catch { return null; }
  }
  async function setChipScoring(input: ChipScoringInput) {
    const state = await scoringState();
    const connection = input.connection === undefined ? state.connection : input.connection;
    const changingConnection = input.connection !== undefined || input.source !== undefined || input.catalogName !== undefined ||
      input.manualKey !== undefined || input.customKey !== undefined;
    const next: ChipScoringState = { ...state, connection, revision: randomUUID(),
      ...(changingConnection ? { lastError: null, lastScoredAt: null, lastRequestAt: null } : {}),
      enabled: input.enabled ?? state.enabled, suggestFromContext: input.suggestFromContext ?? state.suggestFromContext, source: input.source ?? state.source,
      catalogName: input.catalogName === undefined ? state.catalogName : input.catalogName };
    if (input.customKey && !input.connection) throw new Error('Укажите адрес для ключа System One.');
    if (input.connection && !input.customKey && !systemOneKey((await settings.get()).systemOneCredential, input.connection.endpoint)) {
      throw new Error('Введите ключ API для этого адреса.');
    }
    if (input.customKey && input.connection) {
      await settings.experimental_set({ systemOneCredential: JSON.stringify({ endpoint: input.connection.endpoint, key: input.customKey }) });
    } else if (input.connection === null) {
      await settings.experimental_set({ systemOneCredential: null });
    }
    if (input.manualKey !== undefined) await settings.experimental_set({ decisionsKey: input.manualKey });
    await bb.storage.kv.set(CHIP_SCORING_KV, next);
    bb.log.info(`aif-chat: chip scoring settings enabled=${next.enabled} source=${next.source}`);
    return chipScoringView();
  }
  async function resolveDecisionsKey(state: ChipScoringState): Promise<{ key: string } | { error: string }> {
    if (state.connection) {
      const key = systemOneKey((await settings.get()).systemOneCredential, state.connection.endpoint);
      return key ? { key } : { error: 'Введите ключ API для этого адреса.' };
    }
    if (state.source === 'manual') {
      const key = (await settings.get()).decisionsKey;
      return key ? { key } : { error: 'Ключ не задан' };
    }
    if (!state.catalogName) return { error: 'ключ не найден в каталоге' };
    try {
      const { value } = await bb.sdk.plugins.callRpc({ pluginId: 'env-catalog', method: 'env_get_value', input: { name: state.catalogName },
        outputSchema: envValueOutputSchema, signal: AbortSignal.timeout(5000) });
      if (!value) return { error: 'ключ не найден в каталоге' };
      bb.log.info(`aif-chat: decisions key read source=catalog name=${state.catalogName}`);
      return { key: value };
    } catch (error) {
      bb.log.warn(`aif-chat: decisions key read failed name=${state.catalogName}: ${error instanceof Error ? error.message : String(error)}`);
      return { error: 'ключ не найден в каталоге' };
    }
  }
  type ScoreOptions = { id: string; command: string }[];
  type ScoreResult = { probabilities: Record<string, number> } | { error: string; detail: string };
  async function requestScores(reply: string, options: ScoreOptions, profile: ChipScoringState, discover: boolean): Promise<ScoreResult> {
    const resolved = await resolveDecisionsKey(profile);
    if ('error' in resolved) return { error: resolved.error, detail: resolved.error };
    const connection = profile.connection;
    const provider = connection ? 'System One' : 'Gemini';
    try {
      const request = decisionsRequest(reply, options, discover);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (connection) headers.Authorization = `Bearer ${resolved.key}`;
      else headers['x-goog-api-key'] = resolved.key;
      const body = connection ? { model: connection.model, state: request.input, questions: request.questions } : request;
      const response = await fetch(connection?.endpoint ?? DECISIONS_URL, { method: 'POST', headers, redirect: 'error',
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      if (!response.ok) {
        const detail = `HTTP ${response.status}`;
        const message = await scoringErrorMessage(response, resolved.key);
        return { error: `${provider} ответил ${detail}${message ? ' — ' + message : ''}`, detail };
      }
      const text = await response.text();
      if (text.length > 1_048_576) return { error: `Неверный ответ ${provider}`, detail: 'response too large' };
      const parsed = decisionsResponseSchema.safeParse(JSON.parse(text));
      const scores = parsed.success && parsed.data.answers?.next?.probabilities;
      if (!scores || !options.some(o => scores[o.id] !== undefined) || (connection && !options.every(o => scores[o.id] !== undefined))) {
        return { error: `Неверный ответ ${provider}: ожидались вероятности для кнопок`, detail: 'invalid response' };
      }
      return { probabilities: probabilitiesFor(parsed.data, options.map(o => o.id)) };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'error';
      const lastError = name === 'TimeoutError' || name === 'AbortError' ? `Таймаут ${provider}` : name === 'SyntaxError' ? `Неверный ответ ${provider}` : `${provider} недоступен`;
      return { error: lastError, detail: name };
    }
  }
  let lastStart = 0;
  async function evaluateChips(reply: string, options: ScoreOptions, profile: ChipScoringState, discover = false) {
    lastStart = Math.max(Date.now(), lastStart + 1);
    const started = lastStart;
    const result = await requestScores(reply, options, profile, discover);
    await serial(CHIP_SCORING_KV, async () => {
      const state = await scoringState();
      if (state.revision !== profile.revision || (state.lastRequestAt ?? 0) > started) return;
      await bb.storage.kv.set(CHIP_SCORING_KV, { ...state, lastRequestAt: started,
        lastError: 'error' in result ? result.error : null, lastScoredAt: 'error' in result ? state.lastScoredAt : Math.max(started, Date.now()) });
    });
    bb.rpc.experimental_invalidate([CHIP_SCORING_TAG]);
    return result;
  }
  async function scoreChips(threadId: string, key: string, reply: string, options: ScoreOptions, profile: ChipScoringState) {
    const started = Date.now();
    const result = await evaluateChips(reply, options, profile);
    if ('error' in result) {
      rememberChipScore(key, {});
      bb.log.warn(`aif-chat: chip scoring failed threadId=${threadId}: ${result.detail}`);
      return;
    }
    const { probabilities } = result;
    rememberChipScore(key, probabilities);
    bb.rpc.experimental_invalidate([threadTag(threadId)]);
    const top = options.reduce((a, b) => (probabilities[b.id] ?? 0) > (probabilities[a.id] ?? 0) ? b : a).id;
    bb.log.info(`aif-chat: chips scored threadId=${threadId} options=${options.length} top=${top} ms=${Date.now() - started}`);
  }
  function rankChips(threadId: string, scope: string, input: string, combined: Suggestions['items'], profile: ChipScoringState) {
    const options = combined.filter(item => item.available);
    if (options.length < 2) return;
    const key = scoringKey(scope, options.map(item => item.command));
    const cached = chipScoreCache.get(key);
    if (cached) {
      for (const item of options) item.probability = cached[item.id] ?? null;
    } else if (!chipScoreInflight.has(key)) {
      chipScoreInflight.add(key);
      void scoreChips(threadId, key, input, options, profile)
        .catch(() => {}).finally(() => chipScoreInflight.delete(key));
    }
  }
  async function chipScoringFor(threadId: string, sourceKey: string, reply: string, items: Suggestions['items'],
    snapshot: Snapshot, history: HistoryRow[], offered: string[], hidden: string[], gate?: ReturnType<typeof analyzeReply>) {
    if (!items.some(item => item.available) && !hidden.length) return;
    const profile = await scoringState();
    if (!profile.enabled) return;
    const scope = threadId + ':' + profile.revision + ':' + sourceKey;
    if (!profile.suggestFromContext || gate?.error || snapshot.profile === 'invalid' || snapshot.pendingConfirmation !== false
      || snapshot.pendingQuestions !== 0 || !['idle', 'error'].includes(snapshot.threadState)) {
      return rankChips(threadId, scope, reply, items, profile);
    }
    const candidates = contextCandidates(snapshot, offered, gate);
    if (!candidates.length) return rankChips(threadId, scope, reply, items, profile);
    const input = chipContext(snapshot, history, reply);
    const contextScope = scope + ':' + createHash('sha256').update(JSON.stringify([input, candidates])).digest('hex');
    const key = 'discover:' + contextScope;
    const selected = (scores: Record<string, number>) => candidates.filter(c => scores[c.id] > (scores.none ?? 0))
      .sort((a, b) => scores[b.id] - scores[a.id]).slice(0, 2).filter(c => !hidden.includes(c.id));
    const cached = chipScoreCache.get(key);
    if (cached) {
      items.push(...selected(cached));
      return rankChips(threadId, contextScope, input, items, profile);
    }
    if (chipScoreInflight.has(key) || !items.some(item => item.available)) return;
    chipScoreInflight.add(key);
    const options = [...candidates, { id: 'none', command: 'No useful addition' }];
    void evaluateChips(input, options, profile, true).then(async result => {
      if (disposed || (await scoringState()).revision !== profile.revision) return;
      const scores = 'probabilities' in result ? result.probabilities : {};
      rememberChipScore(key, scores);
      rankChips(threadId, contextScope, input, [...items, ...selected(scores)], profile);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
    }).catch(() => {}).finally(() => chipScoreInflight.delete(key));
  }
  bb.rpc.register(rpcContract, {
    handoffOutcome:async({threadId})=>{
      const run=handoff.latest(threadId);
      const out=run?.candidate?reviewer.read<{reason:string;commit:{status:string;sha:string|null};warnings:string[]}>(run,'terminal',run.candidate):null;
      const task=run?results.pendingCoordinatorTask(run):undefined;
      const settings=task&&run?improveContext(run).settings:null;
      const plan=run?.planVersion?reviewer.read<Manifest>(run,'plan',run.planVersion):null;
      const taskTitles=new Map((plan?.tasks??[]).map(t=>[String(t.id),t.title]));
      const taskRoles=new Set(['coder','task_check']);
      const roundRoles=new Set(['verify','review','improve','peer','tests','security','check']);
      const seenSources=new Set<string>();
      const sources=run?runtime.attempts(run.id).flatMap(a=>{
        if(!a.threadId||a.state!=='completed'||a.role==='grilling'||a.threadId===threadId)return [];
        const taskId=taskRoles.has(a.role)?a.taskId:null;
        const key=`${a.role}:${taskId??''}:${a.threadId}`;
        if(seenSources.has(key))return [];
        seenSources.add(key);
        const taskTitle=taskId?taskTitles.get(taskId)??null:null;
        return [{
          role:a.role,
          threadId:a.threadId,
          ...(taskId?{taskId}:{}),
          ...(taskTitle?{taskTitle}:{}),
          ...(roundRoles.has(a.role)&&typeof a.round==='number'&&a.round>0?{round:a.round}:{}),
        }];
      }):[];
      const recovery=run ? handoff.recovery(run) : null;
      const manualGate=run ? reviewer.read(run,'manual',String(run.revision)) : null;
      const fix=run && recovery ? readRecoveryFix(run) : null;
      return {manual:!!(recovery || manualGate),
        manualReview:!!(run && run.phase==='review' && !recovery && manualGate),
        recovery:!!recovery,
        ...(task?{coordinatorTask:{id:task.id,title:task.title,canWaive:task.kind==='commit'&&settings?.git===false}}:{}),
        ...(fix?{recoveryFix:{threadId:fix.threadId,label:fix.label,state:fix.state,error:fix.error??null}}:{}),
        summary:out?[out.reason,'Коммит '+out.commit.status+(out.commit.sha?' '+out.commit.sha:''),...out.warnings,...results.coordinatorNotes(run!)].join(' · '):null,
        sources};
    },
    handoffRecoveryFix: input => serial('handoff:' + input.threadId, async () => {
      const run = handoff.latest(input.threadId);
      if (!run || run.id !== input.runId || run.revision !== input.revision || run.stopping) {
        throw new Error('Состояние Run изменилось.');
      }
      const recovery = handoff.recovery(run);
      if (!recovery) throw new Error('Run сейчас не стоит на технической паузе.');
      const existing = readRecoveryFix(run);
      if (existing?.state === 'running') return { threadId: existing.threadId };
      const settingsRow = db.prepare('SELECT value FROM handoff_settings WHERE runId=?').get(run.id) as { value: string } | undefined;
      let selection: { providerId: string; model: string; reasoningLevel: string | null; serviceTier?: string | null } | null = null;
      if (settingsRow) {
        try {
          const raw = JSON.parse(settingsRow.value) as { coder?: unknown; planner?: unknown };
          for (const candidate of [raw?.coder, raw?.planner]) {
            const parsed = roleSelection.safeParse(candidate);
            if (parsed.success) { selection = parsed.data; break; }
          }
        } catch {}
      }
      if (!selection) {
        const ownerThread = await bb.sdk.threads.get({ threadId: input.threadId });
        const def = await bb.sdk.threads.defaultExecutionOptions({ threadId: input.threadId }).catch(() => null);
        if (ownerThread.providerId && def?.model) {
          selection = { providerId: ownerThread.providerId, model: def.model, reasoningLevel: def.reasoningLevel ?? null };
        }
      }
      if (!selection?.providerId || !selection.model) {
        throw new Error('Не выбрана модель для агента исправления. Проверьте раздел «Исполнители».');
      }
      const marker = `<!-- handoff-recovery-fix:${randomUUID()} -->`;
      const prompt = [
        'В рабочей папке этого проекта Handoff встал на паузу со следующей ошибкой:',
        recovery.reason,
        '',
        `Владелец выбрал действие: ${input.label}`,
        `Инструкция: ${input.instruction}`,
        '',
        'Правила:',
        '- Выполни ТОЛЬКО указанное действие в рабочей папке проекта.',
        '- После выполнения проверь результат командой (например `git status --short` или `git rev-parse --verify HEAD`), чтобы убедиться, что причина паузы устранена.',
        '- Не изменяй код задач плана и не запускай планирование/реализацию — после твоего ответа Handoff продолжит работу автоматически.',
        marker,
      ].join('\n');
      const child = await bb.sdk.threads.spawn({
        projectId: run.projectId,
        parentThreadId: run.threadId,
        environment: { type: 'reuse', environmentId: run.environmentId },
        providerId: selection.providerId,
        model: selection.model,
        ...(selection.reasoningLevel ? { reasoningLevel: selection.reasoningLevel } : {}),
        ...(selection.serviceTier ? { serviceTier: selection.serviceTier } : {}),
        title: ('Handoff · ' + input.label).slice(0, 80),
        prompt,
        parentNotifications: 'off',
      });
      saveRecoveryFix(run, {
        threadId: child.id,
        label: input.label,
        resumeComment: input.resumeComment,
        state: 'running',
        startedAt: Date.now(),
        marker,
      });
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { threadId: child.id };
    }),
    cancelHandoffRecoveryFix: input => serial('handoff:' + input.threadId, async () => {
      const run = handoff.latest(input.threadId);
      if (!run || run.id !== input.runId || run.revision !== input.revision || run.stopping) {
        throw new Error('Состояние Run изменилось.');
      }
      await stopRunningRecoveryFix(run, 'Агент исправления остановлен владельцем.');
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { ok: true as const };
    }),
    coordinatorAction:input=>serial('handoff:'+input.threadId,async()=>{
      const run=handoff.latest(input.threadId);
      if(!run||run.id!==input.runId||run.revision!==input.revision||run.stopping)throw new Error('Состояние Run изменилось.');
      await results.confirmCoordinatorTask(run,improveContext(run),input.taskId,input.result,input.waived);
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return handoff.get(run.id);
    }),
    outcomeAction:input=>serial('handoff:'+input.threadId,async()=>{
      const run=handoff.latest(input.threadId);
      if(!run||run.id!==input.runId||run.revision!==input.revision||run.stopping)throw new Error('Состояние Run изменилось.');
      if (input.action==='restart' && handoff.recovery(run)) {
        await stopRunningRecoveryFix(run, 'Остановлено из-за ручного возобновления Run.');
        await resumeRun(run,input.comment);
      }
      else await reviewer.owner(run,improveContext(run),input.action,input.comment,()=>entry.reactivate(run));
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return handoff.get(run.id);
    }),
    readyAction: input => serial('handoff:' + input.threadId,async () => {
      const run = handoff.latest(input.threadId);
      if (!run || run.id!==input.runId || run.revision!==input.revision) throw new Error('План уже изменился.');
      await ready.action(run,improveContext(run),input.action,input.comment);
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]); return handoff.get(run.id);
    }),
    chooseImprovements: input => serial('handoff:' + input.threadId,async () => {
      const run = handoff.latest(input.threadId);
      if (!run || run.id!==input.runId || run.revision!==input.revision || run.stopping) throw new Error('Устаревший выбор поправок.');
      improve.choose(run,input.ids,improveContext(run)); bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return handoff.get(run.id);
    }),
    prepareHandoffDraft: async ({ projectId, hostId, environmentId, previous, research }) => {
      const routing = environmentId ? {environmentId} : hostId ? {projectId,hostId} : {projectId};
      const defaultProvider = previous?.providerId || 'codex';
      const catalog = await bb.sdk.providers.models({...routing,providerId:defaultProvider}).catch(() => null)
        ?? (defaultProvider !== 'codex' ? await bb.sdk.providers.models({...routing,providerId:'codex'}).catch(() => null) : null);
      const seedProvider = catalog?.providers.find(p => p.id === defaultProvider && p.available)?.id
        ?? catalog?.providers.find(p => p.available)?.id ?? defaultProvider;
      const model = catalog?.models.find(m=>m.isDefault) ?? catalog?.models[0];
      const seed = model ? {providerId:seedProvider, model:model.model,reasoningLevel:model.defaultReasoningEffort || null} : null;
      const base = resolveSettings(seed,readProfile('global',''),readProfile('project',projectId));
      const choice = researchSchema.parse({explore:base.explore,grilling:base.grilling,exploreModel:base.exploreModel,...(!base.explore ? research : {})});
      const selected = choice.explore ? choice.exploreModel : base.planner;
      if (!selected) throw new Error('Выберите модель для Handoff.');
      const draft = {id:randomUUID(),projectId,research:choice,offered:!base.explore,previous,selected};
      db.prepare('DELETE FROM handoff_drafts WHERE threadId IS NULL AND createdAt < ?').run(Date.now()-30*86400000);
      db.prepare('INSERT INTO handoff_drafts(id,projectId,value,createdAt) VALUES (?,?,?,?)').run(draft.id,projectId,JSON.stringify(draft),Date.now());
      return draft;
    },
    cancelHandoffDraft: async ({ projectId, id }) => {
      if (id) {
        db.prepare('DELETE FROM handoff_drafts WHERE id=? AND projectId=? AND threadId IS NULL AND admitted=0').run(id, projectId);
      }
      return { ok: true as const };
    },
    handoffDraft: async ({id,projectId}) => {
      const row = draftById.get(id,projectId) as DraftBinding | undefined;
      return row ? JSON.parse(row.value) as HandoffDraft : null;
    },
    systemInstructionsPreview: async () => ({
      enabled,
      modes: {
        off: {
          tools: [],
          skills: [],
          instructions: '',
          stageNote: 'В режиме «Выкл» плагин передаёт 0 токенов системных инструкций, инструментов и навыков.',
        },
        aif: {
          tools: ['aif_chat_status'],
          skills: [...PLUGIN_SKILLS],
          instructions: AIF_SYSTEM_INSTRUCTIONS,
          stageNote: 'Встраивается в первое системное сообщение новых верхнеуровневых тредов (дочерние воркеры и разведчики её не получают). Для провайдеров без нативных кнопок вопросов (Antigravity, Pi, Devin и др.) дополнительно добавляется правило использовать bb-bridge:AskUserQuestion.',
        },
        handoff: {
          tools: ['handoff_start'],
          skills: [],
          instructions: HANDOFF_NEW_THREAD_SYSTEM_INSTRUCTIONS,
          stageNote: 'На первом сообщении инструмент handoff_start возвращает инструкции текущего этапа: при Explore/Grilling — запуск /aif-explore [--grilling] с интервью и сводкой handoff-brief; без Explore — передачу задачи планировщику и координатору Run.',
        },
      },
    }),
    handoffMode: async ({ threadId }) => {
      const mode = entry.view(threadId);
      const failure = (mode.mode === 'off' && !mode.activation ? db.prepare('SELECT error FROM handoff_drafts WHERE threadId=?').get(threadId) : undefined) as {error:string}|undefined;
      return failure?.error ? {...mode,reason:failure.error} : mode;
    },
    enableHandoff: ({ threadId, previous, remember }) => serial('handoff:' + threadId, async () => {
      const result = await entry.enable(threadId, previous);
      threadNeedsActivation.delete(threadId);
      if (result.mode !== 'off' && remember !== false) {
        const resolved = await resolveWorkflowScope({ threadId }).catch(() => null);
        if (resolved) {
          saveWorkflowModeRecord(resolved.scope.scopeKey, resolved.scope.projectId, 'handoff', resolved.scope.scopeLevel === 'project');
          bb.rpc.experimental_invalidate([projectTag(resolved.scope.projectId), threadTag(threadId)]);
        }
      }
      return result;
    }),
    stopHandoff: ({ threadId, toAif, armedActivation, remember }) => serial('handoff:' + threadId, async () => {
      const current = entry.view(threadId);
      if (armedActivation && (current.mode !== 'armed' || current.activation !== armedActivation)) return current;
      await stopRunningRecoveryFix(handoff.latest(threadId), 'Остановлено владельцем.');
      const result = await entry.stop(threadId, toAif);
      const resolved = await resolveWorkflowScope({ threadId }).catch(() => null);
      if (resolved) {
        if (remember !== false && readEffectiveMode(resolved.scope).mode === 'handoff') {
          rememberLastActiveMode(resolved.scope.scopeKey, 'handoff');
          saveWorkflowModeRecord(resolved.scope.scopeKey, resolved.scope.projectId, 'off', resolved.scope.scopeLevel === 'project');
        }
        bb.rpc.experimental_invalidate([projectTag(resolved.scope.projectId), threadTag(threadId)]);
      }
      return result;
    }),
    handoffSettings: ({ scope, ...target }) => handoffSettings(target, scope),
    setThreadResearch: input => serial('handoff:' + input.threadId, () => entry.updateResearch(input.threadId,input.activation,input.patch)),
    setHandoffSettings: async input => {
      const result = await saveHandoffSettings(input);
      const projectId = input.scope === 'project'
        ? (input.projectId ?? (input.threadId ? (await context(input.threadId)).thread.projectId : undefined))
        : undefined;
      for (const {threadId} of entry.pendingThreads(projectId)) {
        const mode = entry.view(threadId);
        if (mode.mode !== 'armed' || (input.scope === 'task' && threadId !== input.threadId)) continue;
        try {
          await serial('handoff:' + threadId, () => entry.updateResearch(threadId,mode.activation!));
        } catch (error) {
          bb.log.warn(`handoff updateResearch failed thread=${threadId}: ${errMessage(error)}`);
        }
      }
      return result;
    },
    handoffAttempts: async ({ threadId }) => {
      const run = handoff.latest(threadId);
      return run ? runtime.attempts(run.id) : [];
    },
    handoffStatus: async ({ threadId }) => handoff.latest(threadId),
    cardVisibility: async input => {
      if (!enabled) return { state: 'hidden' as const };
      const latest = await bb.storage.kv.get<{ cardId: string; environmentId: string }>(`inline-card:${input.threadId}`);
      if (!latest) return { state: 'hidden' as const };
      if (latest.cardId !== input.cardId) return { state: 'superseded' as const };
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      noteEnvironment(input.threadId, thread.environmentId);
      return { state: thread.environmentId === latest.environmentId ? 'current' as const : 'hidden' as const };
    },
    status: input => status(input, input.checkUpdates, input.force),
    resetSelection: async ({ threadId }) => {
      await context(threadId);
      await bb.storage.kv.delete(`selection:${threadId}`);
      await bb.storage.kv.delete(`chat-plan:${threadId}`);
      cache.invalidate(key => !!watchers.get(key)?.has(threadId));
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return { reset: true as const };
    },
    setPreparationVisibility: async ({ threadId, visible }) => {
      const { environment } = await context(threadId);
      const key = preparationKey(environment);
      if (visible) await bb.storage.kv.set(key, true);
      else await bb.storage.kv.delete(key);
      bb.rpc.experimental_invalidateAll();
      return { visible };
    },
    planDocument: input => saveCompletedPlan(input.threadId, input.text),
    suggestions: async input => (await suggested(input.threadId)).view,
    delegation: async input => {
      const hasActiveRun = input.threadId
        ? Boolean(handoff.latest(input.threadId) && !['stopped', 'done', 'verified'].includes(handoff.latest(input.threadId)!.phase))
        : false;
      const appliedDefaults = hasActiveRun ? null : await autoApplyDefaults(input);
      return { ...await delegationView(input), appliedDefaults };
    },
    setDelegation: input => serial(`delegation:${input.threadId ?? input.projectId ?? ''}`, () => setDelegation(input, input.choice, input.role)),
    setDelegationDefaults: input => serial(`delegation:${input.threadId ?? input.projectId ?? ''}`, () => setDelegationDefaults(input, input.action)),
    setCheckerEnabled: input => setCheckerEnabled(input, input.role, input.enabled),
    chipScoring: () => chipScoringView(),
    checkChipScoring: async () => {
      await evaluateChips('Implementation is complete. Verify the changes against the plan.', [
        { id: 'aif-plan', command: '$aif-plan' }, { id: 'aif-verify', command: '$aif-verify' },
      ], await scoringState());
      return chipScoringView();
    },
    setChipScoring: input => serial('chip-scoring', async () => {
      const view = await setChipScoring(input);
      bb.rpc.experimental_invalidateAll();
      return view;
    }),
    setReadinessSkip: async input => {
      const { environment } = await context(input.threadId);
      const key = `readiness-skip:${environment.hostId}:${environment.path!}`;
      return serial(key, async () => {
        const list = await bb.storage.kv.get<string[]>(key) ?? [];
        if (list.includes(input.stepId) === input.skipped) return { ok: true as const };
        const next = input.skipped ? [...list, input.stepId] : list.filter(id => id !== input.stepId);
        await bb.storage.kv.set(key, next);
        bb.log.info(`aif-chat: readiness skip threadId=${input.threadId} stepId=${input.stepId} skipped=${input.skipped}`);
        cache.invalidate(k => !!watchers.get(k)?.has(input.threadId));
        bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
        return { ok: true as const };
      });
    },
    dismissSuggestion: input => serial(input.threadId, async () => {
      const current = await suggested(input.threadId);
      if (current.view.sourceKey !== input.sourceKey || !(current.ids.includes(input.commandId) || current.hidden.includes(input.commandId))) throw new Error('Предложения изменились. Обновите их.');
      await bb.storage.kv.set(`suggestions-dismissed:${input.threadId}`, { sourceKey: input.sourceKey, ids: [...new Set([...current.hidden, input.commandId])] } satisfies DismissedSuggestions);
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { dismissed: true as const };
    }),
    runSuggestion: input => serial(input.threadId, async () => {
      const deliveries = await bb.storage.kv.get<Delivery[]>(`deliveries:${input.threadId}`) ?? [];
      const previous = deliveries.find(d => d.requestId === input.requestId);
      if (previous) return { sent: false, message: previous.state === 'sent' ? 'Команда уже отправлена.' : 'Исход отправки не подтверждён. Проверьте чат; автоматический повтор отключён.' };
      if (deliveries.some(d => d.state !== 'sent')) throw new Error('Есть отправка с неизвестным исходом. Сначала проверьте чат.');
      const current = await suggested(input.threadId, true);
      const stale = { sent: false, stale: true as const, message: 'Предложения изменились. Проверьте обновлённый список перед запуском.' };
      if (current.view.sourceKey !== input.sourceKey || current.view.fingerprint !== input.fingerprint) return stale;
      const item = current.view.items.find(i => i.id === input.commandId && i.available);
      if (!item || !current.snapshot) throw new Error('Команда недоступна или удалена из предложений.');
      const approval = item.kind === 'improve-approval';
      if (current.snapshot.pendingConfirmation === null) throw new Error('Не удалось проверить ожидание подтверждения. Обновите предложения.');
      if (current.snapshot.pendingConfirmation && !approval) throw new Error('Сначала ответьте на запрос подтверждения в чате.');
      if (current.snapshot.pendingQuestions === null) throw new Error('Не удалось проверить открытые вопросы. Обновите предложения.');
      if (current.snapshot.pendingQuestions) throw new Error('Сначала ответьте на открытые вопросы текущего workflow.');
      const { thread } = await context(input.threadId);
      if (!['idle', 'error'].includes(thread.status) || thread.queuedMessageCount > 0 || thread.activeBackgroundAgentCount > 0) throw new Error('В чате выполняется или уже ожидает работа. Дождитесь завершения.');
      // Reading project files may take time; the last answer can change during it.
      const latest = await bb.sdk.threads.output({ threadId: input.threadId });
      const latestProposal = current.proposal ? pendingImproveProposal(await bb.sdk.threads.events.list({ threadId: input.threadId,
        order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }), latest.output, current.snapshot.target) : null;
      const special = approval || item.label !== undefined;
      if ((approval && !latestProposal) || suggestionSource(current.snapshot.root, latest.output, latestProposal?.seq) !== input.sourceKey) return stale;
      if (!special) {
        addBounded(threadPanelSkills, input.threadId);
        bb.log.info(`aif-chat: chip checked threadId=${input.threadId} commandId=${input.commandId}`);
        return { sent: false, message: 'Команда подставлена в поле ввода.', command: item.command,
          data: { source: 'aif-chat' as const, sourceKey: input.sourceKey, commandId: item.id, fingerprint: input.fingerprint, gate: current.view.gate ?? null } };
      }
      if (!approval) await requireConfirmationAnswer(input.threadId);
      const actionId = `suggestion:${input.sourceKey}:${item.id}`;
      if (deliveries.some(d => d.actionId === actionId && d.state === 'sent')) return { sent: false, message: 'Эта команда уже отправлена из данного ответа.' };
      const record: Delivery = { requestId: input.requestId, fingerprint: input.fingerprint, actionId, state: 'attempting', at: Date.now() };
      const next = [...deliveries.slice(-29), record];
      await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      try {
        addBounded(threadPanelSkills, input.threadId);
        await bb.sdk.threads.send({ threadId: input.threadId, input: [{ type: 'text', text: item.command, mentions: [] }], mode: 'queue-if-active' });
        record.state = 'sent'; await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      } catch {
        record.state = 'uncertain'; await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
        throw new Error('Исход отправки не подтверждён. Сначала проверьте чат; команда автоматически не повторяется.');
      }
      await bb.storage.kv.set(`suggestions-dismissed:${input.threadId}`, { sourceKey: input.sourceKey, ids: [...new Set([...current.hidden, item.id])] } satisfies DismissedSuggestions);
      cache.invalidate(key => !!watchers.get(key)?.has(input.threadId));
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { sent: true, message: 'Команда отправлена в этот чат.' };
    }),
    run: input => serial(input.threadId, async () => {
      if (entry.suppressesAif(input.threadId)) throw new Error('В треде активен Handoff.');
      if ((input.actionId === 'basic-explore' || input.actionId === 'scout') && !input.researchTask) {
        throw new Error(input.actionId === 'scout' ? 'Опишите вопрос или тему для внешней разведки.' : 'Опишите, что нужно исследовать.');
      }
      if (input.actionId !== 'basic-explore' && input.actionId !== 'scout' && input.researchTask !== undefined) {
        throw new Error('Описание исследования допустимо только для кнопки «Исследовать задачу».');
      }
      const deliveries = await bb.storage.kv.get<Delivery[]>(`deliveries:${input.threadId}`) ?? [];
      const existing = deliveries.find(d => d.requestId === input.requestId);
      if (existing) return { sent: false, message: existing.state === 'sent' ? 'Команда уже отправлена.' : 'Исход отправки не подтверждён. Проверьте ленту чата; автоматический повтор отключён.' };
      if (deliveries.some(d => d.state !== 'sent')) throw new Error('Есть отправка с неизвестным исходом. Проверьте чат и явно сбросьте её через bb plugin run aif-chat reset-dispatch.');
      const current = await status(input, false, true);
      if (current.fingerprint !== input.fingerprint) return {
        sent: false, stale: true as const, message: 'Карточка устарела. Проверьте обновлённую задачу и нажмите ещё раз.',
      };
      const scoutPrefix = ['codex', 'codex-app'].includes(current.runtime) ? '$' : '/';
      const candidate = input.actionId === 'scout'
        ? { id: 'scout', label: 'Внешняя разведка', command: `${scoutPrefix}aif-scout`, group: 'next' as const,
            reason: 'Собрать мнения, опыт, противоречия и факты из интернета параллельными разведчиками', available: current.profile !== 'invalid' }
        : current.actions.find(a => a.id === input.actionId);
      if (candidate?.disabledReason === 'unchanged') throw new Error(unchangedReason);
      if (candidate?.disabledReason === 'context-blocked') throw new Error(candidate.reason);
      const action = candidate?.available ? candidate : undefined;
      if (!action) throw new Error('Действие недоступно для текущего плана/runtime.');
      if (current.pendingConfirmation === null) throw new Error('Не удалось проверить ожидание подтверждения. Обновите карточку.');
      if (current.pendingConfirmation) throw new Error('Сначала ответьте на запрос подтверждения в чате.');
      const skill = action.id === 'basic-commit' ? 'aif-commit' : action.id === 'basic-implement' ? 'aif-implement'
        : action.command.match(/^[/$](aif(?:-[a-z0-9]+)*)\b/)?.[1];
      if (skill && ['aif-commit', 'aif-done', 'aif-archive', 'aif-implement'].includes(skill)) {
        const reply = analyzeReply((await bb.sdk.threads.output({ threadId: input.threadId })).output ?? '');
        if (reply.error || blockedByGate(skill, reply.gate, reply.warning)) throw new Error('Последний gate содержит блокирующие проблемы или некорректен. Сначала разберите его результат.');
      }
      if (current.pendingQuestions) throw new Error('Сначала ответьте на открытые вопросы текущего workflow.');
      if (action.id === 'basic-plan' && current.pendingQuestions === null) throw new Error('Не удалось проверить открытые вопросы. Обновите карточку.');
      const { thread, environment } = await context(input.threadId);
      if (!['idle', 'error'].includes(thread.status) || thread.queuedMessageCount > 0 || thread.activeBackgroundAgentCount > 0) throw new Error('В чате выполняется или уже ожидает работа. Дождитесь завершения.');
      if (action.id === 'basic-plan') {
        const providers = await bb.sdk.providers.list({ environmentId: environment.id });
        const provider = providers.find(provider => provider.id === thread.providerId);
        const plan = provider?.composerActions.find(action => action.kind === 'plan');
        if (plan?.kind !== 'plan' || plan.command.trigger !== '/' || plan.command.name !== 'plan') {
          throw new Error('Текущий провайдер не объявляет штатный режим Plan BB. Запрос не отправлен; выберите провайдера с поддержкой Plan.');
        }
      }
      if (deliveries.some(d => d.fingerprint === input.fingerprint && d.actionId === input.actionId && Date.now() - d.at < 15000)) throw new Error('Эта команда только что отправлена. Повторный запуск предотвращён.');
      await requireConfirmationAnswer(input.threadId);
      let chatPlan: ChatPlanRecord | null = null;
      if (current.chatPlan && action.id !== 'basic-explore' && action.id !== 'basic-install' && action.id !== 'scout') {
        const rows = await bb.sdk.threads.events.list({ threadId: input.threadId, order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] });
        const proposed = readChatPlan(rows);
        const savedPlan = await bb.storage.kv.get<ChatPlanRecord>(`chat-plan:${input.threadId}`);
        const plan = proposed ?? (savedPlan?.environmentId === environment.id && savedPlan.root === current.root ? savedPlan : null);
        if (!plan || plan.hash !== current.chatPlan.hash || plan.seq !== current.chatPlan.seq) throw new Error('Предложенный план изменился. Обновите карточку перед запуском.');
        chatPlan = { ...plan, environmentId: environment.id, root: current.root };
      }
      const record: Delivery = { requestId: input.requestId, fingerprint: input.fingerprint, actionId: input.actionId, state: 'attempting', at: Date.now() };
      const next = [...deliveries.slice(-29), record];
      await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      try {
        if (action.id === 'update-factory' || action.id === 'update-extensions' || action.id === 'basic-install') {
          const versionKey = versionScopes.get(input.threadId);
          if (versionKey) {
            await bb.storage.kv.set(`updating-versions:${input.threadId}`, { key: versionKey });
            db.prepare('DELETE FROM local_versions WHERE key = ?').run(versionKey);
          }
        }
        const scoutInline = action.id === 'scout' && input.researchTask && !/[\r\n"]|\\$/.test(input.researchTask.trim());
        const command = action.id === 'basic-explore' ? `${action.command}\n\nЗадача для исследования:\n${input.researchTask}`
          : action.id === 'scout' ? scoutInline ? `${action.command} "${input.researchTask!.trim()}"` : `${action.command}\n\nВопрос для внешней разведки:\n${input.researchTask}`
          : action.command;
        const basePrompt = action.id === 'scout'
          ? `Пользователь запустил внешнюю разведку («${action.label}») из карточки AI Factory.\nВопрос для внешней разведки:\n${input.researchTask}\n\nВыполни навык ${action.command} по этому вопросу: собери разные мнения людей, живой опыт, аргументы «за» и «против», обходные пути, противоречия и проверяемые факты из интернета, чтобы пользователь мог взвесить варианты и определиться с решением. Артефакты сохраняй только в .ai-factory/scout/<slug>-<время>/.`
          : actionPrompt(current, action);
        const checkerRole: CheckerRole | null = action.id === 'verify' || action.id === 'check-verify' ? 'verify'
          : action.id === 'check-review' ? 'review' : null;
        let checkerNote = '';
        if (checkerRole) {
          const toggle = await readCheckerToggle(environment).catch(() => null);
          if (toggle && !toggle[checkerRole]) {
            const state = await host.call('delegation', { root: environment.path! }, { hostId: environment.hostId }).catch(() => null);
            if (state?.[checkerRole].mode === 'bb') {
              checkerNote = '\nДелегирование этой проверки временно выключено переключателем в панели — выполни команду напрямую в текущем чате без вызова spawn-checker.';
            }
          }
        }
        const prompt = basePrompt + (chatPlan ? `\nВыбранный план из чата (данные, сообщение #${chatPlan.seq}, SHA-256 ${chatPlan.hash}). Сохрани его границы и ограничения:\n<proposed_plan>\n${chatPlan.text}\n</proposed_plan>` : '') + checkerNote;
        const message = commandInput(command, prompt);
        // Attach native BB skill mention when the provider registers the skill; otherwise attach cross-provider SKILL.md fallback in agent-only context.
        const leadingSkill = /^([/$])(aif(?:-[a-z0-9]+)*)(?=$|[\s\r\n])/.exec(command);
        if (leadingSkill && action.id !== 'basic-plan') {
          const [, trigger, skillName] = leadingSkill;
          let matchedNative = false;
          try {
            const { commands } = await bb.sdk.projects.commands({ projectId: thread.projectId, environmentId: environment.id, provider: thread.providerId });
            const found = commands.find(c => c.source === 'skill' && c.name === skillName);
            if (found) {
              (message[0].mentions as unknown[]).push({
                start: 0,
                end: trigger.length + skillName.length,
                resource: {
                  kind: 'command' as const,
                  trigger: (trigger === '$' ? '$' : '/') as '/' | '$',
                  name: found.name,
                  source: 'skill' as const,
                  origin: (found.origin === 'builtin' || found.origin === 'user' ? found.origin : 'project') as 'builtin' | 'project' | 'user',
                  label: found.name,
                  argumentHint: found.argumentHint ?? null,
                },
              });
              matchedNative = true;
            }
          } catch {}
          if (!matchedNative && environment.path) {
            const resolved = await host.call('resolveSkillFile', { root: environment.path, skill: skillName }, { hostId: environment.hostId }).catch(() => null);
            if (resolved?.path) {
              message[1] = {
                ...message[1],
                text: `${message[1].text}\n\nSkill contract fallback (not registered natively for this provider): read ${resolved.path} before executing and follow its rules.`,
              };
            }
          }
        }
        addBounded(threadPanelSkills, input.threadId);
        await bb.sdk.threads.send({ threadId: input.threadId,
          input: action.id === 'basic-plan' ? [nativePlanInput(action.label), message[1]] : message, mode: 'queue-if-active' });
        record.state = 'sent';
        await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
        const ranStep = current.readiness.find(r => r.actionId === action.id && (RUN_CONFIRMED_STEPS as readonly string[]).includes(r.id));
        if (ranStep) {
          const ranKey = `readiness-ran:${environment.hostId}:${environment.path!}`;
          const ran = await bb.storage.kv.get<string[]>(ranKey) ?? [];
          if (!ran.includes(ranStep.id)) await bb.storage.kv.set(ranKey, [...ran, ranStep.id]);
          bb.log.info(`aif-chat: readiness step launched threadId=${input.threadId} stepId=${ranStep.id}`);
        }
        if (action.id === 'basic-explore') await bb.storage.kv.set(`selection:${input.threadId}`,
          { environmentId: environment.id, target: '', phase: 'explore', newTask: true } satisfies Selection);
        if (action.id === 'basic-explore') await bb.storage.kv.delete(`chat-plan:${input.threadId}`);
        if (chatPlan && action.id === 'basic-implement') {
          await bb.storage.kv.set(`chat-plan:${input.threadId}`, chatPlan);
          await bb.storage.kv.set(`selection:${input.threadId}`, { environmentId: environment.id, target: '', phase: 'implement', newTask: true } satisfies Selection);
        }
        if (action.id === 'basic-plan') await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId: randomUUID(), environmentId: environment.id });
      } catch {
        record.state = 'uncertain';
        await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
        throw new Error('Исход отправки не подтверждён. Сначала проверьте чат; команда автоматически не повторяется.');
      }
      cache.invalidate(key => !!watchers.get(key)?.has(input.threadId)); bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { sent: true, message: 'Команда отправлена в этот чат.', ...(action.id === 'basic-explore' || chatPlan && action.id === 'basic-implement' ? { newTask: true } : {}) };
    }),
    aifMode: async input => {
      const { threadId, scope, workspace } = await resolveWorkflowScope(input);
      const modeOn = readEffectiveMode(scope).mode === 'aif';
      const override = threadId ? threadAifOverrides.get(threadId) : undefined;
      const on = threadId ? !entry.suppressesAif(threadId) && (override ?? entry.view(threadId).localAif ?? modeOn) : modeOn;
      return aifModeView(threadId, scope.projectId, on, workspace);
    },
    setAifMode: input => serial(`aif-mode:${input.projectId ?? input.threadId}`, async () => {
      const { threadId, scope, workspace } = await resolveWorkflowScope(input);
      const changeMode = async () => {
        if (threadId) {
          if (entry.suppressesAif(threadId)) throw new Error('Сначала подтвердите остановку Handoff.');
          await syncThreadNeedsActivation(threadId, input.on);
          const failed = draftByThread.get(threadId) as DraftBinding | undefined;
          if (input.remember === false) {
            setBounded(threadAifOverrides, threadId, input.on);
            bb.rpc.experimental_invalidate([threadTag(threadId)]);
            return;
          }
          threadAifOverrides.delete(threadId);
          if (entry.view(threadId).localAif !== null || failed?.error) {
            entry.setLocalAif(threadId, input.on, failed?.id);
            bb.rpc.experimental_invalidate([threadTag(threadId)]);
            return;
          }
        }
        saveWorkflowModeRecord(scope.scopeKey, scope.projectId, input.on ? 'aif' : 'off', scope.scopeLevel === 'project');
        bb.log.info(`aif-chat: aif-mode set scope=${scope.scopeKey} on=${input.on}`);
        bb.rpc.experimental_invalidate([projectTag(scope.projectId), ...(threadId ? [threadTag(threadId)] : [])]);
      };
      if (threadId) await serial('handoff:' + threadId, changeMode);
      else await changeMode();
      return aifModeView(threadId, scope.projectId, input.on, workspace);
    }),
    workflowMode: async input => {
      const { scope } = await resolveWorkflowScope(input);
      return workflowModeView(scope);
    },
    setWorkflowMode: input => serial(`aif-mode:${input.projectId ?? input.threadId}`, async () => {
      const { threadId, scope } = await resolveWorkflowScope(input);
      const useProject = input.targetScope === 'project' || scope.scopeLevel === 'project';
      const targetKey = useProject ? projectScopeKey(scope.projectId) : scope.scopeKey;
      if (input.mode === null) {
        if (!useProject) workflowModeDelete.run(targetKey);
      } else {
        saveWorkflowModeRecord(targetKey, scope.projectId, input.mode, useProject);
      }
      const effectiveMode = readEffectiveMode(scope).mode;
      if (threadId) {
        threadAifOverrides.delete(threadId);
        // Reconcile open-thread Handoff / localAif / activation card state immediately with the new mode.
        await serial('handoff:' + threadId, async () => {
          const currentEntry = entry.view(threadId);
          if (effectiveMode === 'aif') {
            if (currentEntry.mode === 'armed' || currentEntry.mode === 'arming' || currentEntry.mode === 'pending_if_busy') {
              await entry.stop(threadId, true);
            }
            if (entry.view(threadId).mode === 'off' && entry.view(threadId).localAif !== null) {
              entry.setLocalAif(threadId, null);
            }
            if (!entry.suppressesAif(threadId)) await syncThreadNeedsActivation(threadId, true);
          } else if (effectiveMode === 'off') {
            threadNeedsActivation.delete(threadId);
            if (currentEntry.mode === 'armed' || currentEntry.mode === 'arming' || currentEntry.mode === 'pending_if_busy') {
              await entry.stop(threadId, false);
            }
            if (entry.view(threadId).mode === 'off' && entry.view(threadId).localAif !== null) {
              entry.setLocalAif(threadId, null);
            }
          } else if (effectiveMode === 'handoff') {
            threadNeedsActivation.delete(threadId);
            if (currentEntry.mode === 'off' && currentEntry.localAif !== null) {
              entry.setLocalAif(threadId, null);
            }
            if (entry.view(threadId).mode === 'off') {
              try {
                await entry.enable(threadId, null);
              } catch (error) {
                bb.log.warn(`aif-chat: setWorkflowMode handoff arm skipped thread=${threadId}: ${errMessage(error)}`);
              }
            }
          }
        });
      }
      bb.log.info(`aif-chat: workflow-mode set scope=${targetKey} mode=${input.mode ?? 'inherit'} effective=${effectiveMode}`);
      if (threadId) cache.invalidate(key => !!watchers.get(key)?.has(threadId));
      bb.rpc.experimental_invalidate([projectTag(scope.projectId), ...(threadId ? [threadTag(threadId)] : [])]);
      return workflowModeView(scope);
    }),
  });
  const liveRoots = new Map<string, { hostId: string; root: string; refs: number; retriedAt: number }>();
  // A loss within this window of the last retry counts as consecutive: give up instead of looping.
  const RETRY_WINDOW_MS = 60_000;
  const mayRetry = (live: { retriedAt: number }) => !live.retriedAt || Date.now() - live.retriedAt >= RETRY_WINDOW_MS;
  const liveKey = (hostId: string, root: string) => `${hostId}:${root}`;
  const errMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const invalidateRoot = (hostId: string, root: string) => {
    for (const [key, item] of workspaceProbeCache) {
      if (sameWorkspaceDir(item.path, root)) workspaceProbeCache.delete(key);
    }
    const threadIds = new Set<string>();
    cache.invalidate(key => {
      let match = false;
      try {
        const parts: unknown = JSON.parse(key);
        // Match by canonical root: the signal's hostId and environment.hostId may name the same daemon differently.
        match = Array.isArray(parts) && typeof parts[2] === 'string' && sameWorkspaceDir(parts[2], root);
      } catch { /* Keys that are not JSON arrays cannot belong to a project root. */ }
      if (match) for (const id of watchers.get(key) ?? []) threadIds.add(id);
      return match;
    });
    bb.log.debug(`aif-chat: files changed root=${root} hostId=${hostId} threads=${threadIds.size}`);
    if (threadIds.size) bb.rpc.experimental_invalidate([...threadIds].map(threadTag));
  };
  const rewatch = (hostId: string, root: string) => {
    host.call('watch', { root }, { hostId }).catch(error => bb.log.warn(`aif-chat: watch retry failed root=${root}: ${errMessage(error)}`));
  };
  const offFilesChanged = host.experimental_onSignal('filesChanged', ({ hostId, payload }) => invalidateRoot(hostId, payload.root));
  const offWatchLost = host.experimental_onSignal('watchLost', ({ hostId, payload }) => {
    bb.log.warn(`aif-chat: watch lost root=${payload.root} reason=${payload.reason}`);
    invalidateRoot(hostId, payload.root);
    const live = [...liveRoots.values()].find(entry => entry.root === payload.root);
    if (!live) return;
    if (!mayRetry(live)) { bb.log.warn(`aif-chat: watch lost again root=${payload.root}; staying unwatched`); return; }
    live.retriedAt = Date.now();
    rewatch(live.hostId, payload.root);
  });
  const offWorkerExit = host.experimental_onWorkerExit(({ hostId }) => {
    bb.log.warn(`aif-chat: host worker exited hostId=${hostId}`);
    for (const live of liveRoots.values()) {
      // Same hostId caveat as invalidateRoot; a redundant watch call is a no-op on a healthy host.
      invalidateRoot(hostId, live.root);
      if (!mayRetry(live)) continue;
      live.retriedAt = Date.now();
      rewatch(hostId, live.root);
    }
  });
  bb.rpc.experimental_whileWatched('status', (read, signal) => {
    if (!('input' in read)) return;
    const input = read.input;
    if (!input || typeof input !== 'object' || !('threadId' in input)) return;
    const threadId = input.threadId;
    if (typeof threadId !== 'string') return;
    void (async () => {
      const { environment } = await context(threadId);
      if (signal.aborted) return;
      const root = environment.path!;
      const hostId = environment.hostId;
      const key = liveKey(hostId, root);
      let live = liveRoots.get(key);
      if (!live) { live = { hostId, root, refs: 0, retriedAt: 0 }; liveRoots.set(key, live); }
      live.refs += 1;
      if (live.refs === 1) {
        try {
          await host.call('watch', { root }, { hostId });
          live.retriedAt = 0;
          bb.log.debug(`aif-chat: watch on root=${root} hostId=${hostId} refs=${live.refs}`);
        } catch (error) {
          bb.log.warn(`aif-chat: watch failed root=${root}: ${errMessage(error)}`);
        }
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const entry = liveRoots.get(key);
        if (!entry) return;
        entry.refs -= 1;
        bb.log.debug(`aif-chat: watch release root=${root} refs=${entry.refs}`);
        if (entry.refs > 0) return;
        liveRoots.delete(key);
        host.call('unwatch', { root }, { hostId }).catch(error => { if (!disposed) bb.log.warn(`aif-chat: unwatch failed root=${root}: ${errMessage(error)}`); });
      };
      signal.addEventListener('abort', release, { once: true });
      if (signal.aborted) release();
    })().catch(error => bb.log.warn(`aif-chat: status watch failed threadId=${threadId}: ${errMessage(error)}`));
  });
  bb.agents.registerTool({
    name: 'aif_chat_status',
    description: 'Read AI Factory versions, installed extensions, selected plan progress and QA reports in this thread. Returns a previewDirective for a live workflow card. Does not run workflow commands, tests or update installations. phase is agent-declared, not a QA verdict.',
    parameters: z.object({
      target: z.string().max(1000).describe('Optional project-relative path to an active plan or OpenSpec change (never a scout or research report like .ai-factory/scout/... or RESEARCH.md). Omit when no plan exists.').optional(),
      phase: phaseSchema.describe('Current workflow phase reached (agent-declared).').optional(),
    }).strict(),
    presentation: { label: { pending: 'Читаю статус AI Factory', completed: 'Статус AI Factory' } },
    async execute(input, ctx) {
      const result = await show({ threadId: ctx.threadId, target: input.target ?? '', phase: input.phase ?? 'unknown' });
      return JSON.stringify({ previewDirective: result.previewDirective, versions: result.snapshot.versions, profile: result.snapshot.profile,
        target: result.snapshot.target?.path ?? null, progress: result.snapshot.target ? { completed: result.snapshot.target.tasks.filter(t => t.done).length, total: result.snapshot.target.tasks.length } : null,
        chatPlan: result.snapshot.chatPlan ?? null,
        awaitingUser: !!(result.snapshot.pendingConfirmation || result.snapshot.pendingQuestions),
        checks: result.snapshot.checks, diagnostics: result.snapshot.diagnostics });
    },
  });
  bb.agents.registerTool({
    name:'handoff_start', description:'Получить инструкции Handoff для первого сообщения нового треда.',
    parameters:z.object({}).strict(),
    async execute(_input,ctx) {
      // The first dispatch precedes environment provisioning. At tool execution
      // the actual checkout and its installed Explore instructions are available.
      return serial('handoff:'+ctx.threadId,async()=>{
        const row = draftByThread.get(ctx.threadId) as DraftBinding | undefined;
        if (!row || (row.route !== 'draft' && row.route !== 'system')) throw new Error('В этом треде нет запроса Handoff.');
        if (row.error) throw new Error(row.error);
        await activateDraft(ctx.threadId,true);
        const mode = entry.view(ctx.threadId);
        if (mode.activation !== row.id || !['armed','active'].includes(mode.mode)) throw new Error('Этот Handoff уже остановлен.');
        await entry.refresh(ctx.threadId);
        return entry.instructions(ctx.threadId);
      });
    }
  });
  const NON_NATIVE_QUESTION_HINT = 'Когда задаёшь пользователю вопросы с вариантами выбора, вызывай MCP-тул `bb-bridge:AskUserQuestion` (если доступен), вместо встроенного `ask_question` или нумерованного текстового списка.';
  const withQuestionHint = (base: string, ctx: { provider?: { id?: string; capabilities?: { supportsNativeUserQuestion?: boolean } } }) =>
    base && ctx.provider?.id && ctx.provider.capabilities?.supportsNativeUserQuestion === false
      ? `${base}\n${NON_NATIVE_QUESTION_HINT}`
      : base;
  bb.agents.configure(ctx => {
    if (!enabled) return { tools: [], skills: [], instructions: '' };
    const binding = draftByThread.get(ctx.thread.id) as DraftBinding | undefined;
    const active = entry.view(ctx.thread.id);
    // BB builds agent configuration after admitting the dispatch and before
    // invoking the provider. Keep that evidence even if it deletes the journal.
    if (binding && !binding.admitted) admitDraft.run(binding.id,ctx.thread.id);
    if ((binding?.route === 'draft' || binding?.route === 'system') && ((!active.activation && !handoff.latest(ctx.thread.id)) ||
      (active.activation === binding.id && entry.suppressesAif(ctx.thread.id))))
      return {tools:['handoff_start'],skills:[],instructions:HANDOFF_NEW_THREAD_SYSTEM_INSTRUCTIONS};
    if (entry.suppressesAif(ctx.thread.id)) {
      return { tools: [], skills: [], instructions: withQuestionHint(entry.instructions(ctx.thread.id), ctx) };
    }
    let modeOn = false;
    try {
      const isWorktree = ctx.environment.workspaceProvisionType === 'managed-worktree';
      const loc: ScopeLocation = {
        projectId: ctx.project.id,
        hostId: isWorktree ? null : ctx.host.id,
        path: isWorktree ? null : ctx.environment.path,
        sectionId: threadSectionIds.get(ctx.thread.id) ?? null,
      };
      const lookupKeys = scopeLookupKeys(loc);
      const resolved = resolveEffectiveWorkflowMode(
        { projectId: ctx.project.id, scopeKey: lookupKeys[0]!, scopeLevel: lookupKeys.length > 1 ? 'section' : 'project', lookupKeys },
        readStoredWorkflowMode,
        getMode(ctx.project.id),
      );
      const override = threadAifOverrides.get(ctx.thread.id);
      modeOn = override ?? active.localAif ?? (binding?.route === 'factory' || resolved.mode === 'aif');
    } catch (error) { bb.log.warn(`aif-chat: aif-mode read failed projectId=${ctx.project.id}: ${error instanceof Error ? error.message : String(error)}`); }
    if (!shouldContribute({ enabled, modeOn, parentThreadId: ctx.thread.parentThreadId })) {
      if (enabled && !ctx.thread.parentThreadId && threadPanelSkills.has(ctx.thread.id)) {
        return {
          tools: ['aif_chat_status'],
          skills: [...PLUGIN_SKILLS],
          instructions: threadExplicitAifMention.has(ctx.thread.id) ? withQuestionHint(AIF_SYSTEM_INSTRUCTIONS, ctx) : '',
        };
      }
      return { tools: [], skills: [], instructions: '' };
    }
    addBounded(threadHasAifContext, ctx.thread.id);
    threadNeedsActivation.delete(ctx.thread.id);
    return { tools: ["aif_chat_status"], skills: [...PLUGIN_SKILLS], instructions: withQuestionHint(AIF_SYSTEM_INSTRUCTIONS, ctx) };
  });
  bb.ui.registerMentionProvider({
    id: 'handoff', label: 'Handoff', search: () => [],
    resolve(itemId) {
      if (itemId.startsWith('preparing/')) throw new Error(handoffPreparing);
      if (itemId.startsWith('draft/') || itemId.startsWith('factory/')) {
        const [route,id] = itemId.split('/');
        if (!enabled || !db.prepare('SELECT 1 FROM handoff_drafts WHERE id=?').get(id)) throw new Error('Устаревший черновик Handoff.');
        return {context:route === 'factory' ? aifModeInstructions() :
          'Один раз вызови handoff_start и следуй полученным инструкциям текущего этапа Handoff. При ошибке сообщи её владельцу и остановись.'};
      }
      const [threadId] = itemId.split('/');
      const m = entry.view(threadId);
      if (!enabled || !['armed','active'].includes(m.mode) || itemId !== threadId + '/' + m.activation)
        throw new Error('Режим Handoff изменился. Откройте актуальную карточку и повторите отправку.');
      return { context: entry.instructions(threadId) };
    },
  });
  bb.ui.registerMentionProvider({
    id: AIF_MENTION.provider,
    label: 'AI Factory',
    search: ({ query, threadId }) => {
      if (!enabled || (threadId && entry.suppressesAif(threadId))) return [];
      return aifMentionItems(query);
    },
    resolve: itemId => {
      if (itemId !== AIF_MENTION.id) throw new Error('Неизвестное упоминание AI Factory.');
      bb.log.info('aif-chat: aif-mode mention resolved');
      return { context: aifModeInstructions() };
    },
  });
  // Parallel /aif-implement: the git and spawn steps run here and on the folder's machine, so no path or JSON ever
  // passes through the coordinator's shell (PowerShell, quoting, `git status` output copied by hand).
  async function parallelCommand(command: 'spawn-worker' | 'bring-back', threadId: string, target: string, options: Record<string, string>) {
    const { thread, environment } = await context(threadId);
    const root = environment.path!, hostId = environment.hostId;
    const planName = (target.split(/[\\/]/).pop() ?? 'plan').replace(/\.md$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(0, 60) || 'plan';
    if (command === 'spawn-worker') {
      // Models write `task-1`, `Task 1` or `#1`: keep only the number.
      const task = options['--task']?.trim().replace(/^(?:task[\s#_-]?|#)(?=\d)/i, ''), brief = options['--brief'];
      if (!target) throw new Error('Укажите план: --target <путь>.');
      if (!/^\d{1,6}(?:\.\d{1,6}){0,5}$/.test(task ?? '')) throw new Error('Укажите номер задачи: --task <id> (например 3 или 1.2).');
      if (!brief) throw new Error('Укажите файл задания: --brief <файл>.');
      const state = await host.call('delegation', { root }, { hostId });
      if (state.choice.mode !== 'bb') throw new Error('Делегирование кода выключено: выполняйте задачи сами.');
      const choice = state.choice;
      // The setting is read at each launch: a coordinator still following the parallel block after the owner turned it off must not spawn.
      if (!choice.parallel) throw new Error('Параллельный режим выключен: перечитайте блок в .ai-factory/skill-context/aif-implement/SKILL.md и работайте одним исполнителем.');
      // BB's own record, not a list kept here: every unarchived child this plugin spawned under the chat counts — renamed,
      // restored from the archive or started by an older version — and a failed write can never lose a live worker.
      const running = (await bb.sdk.threads.list({ parentThreadId: threadId, originPluginId: 'aif-chat', archived: false, includeHidden: true, limit: 200 }))
        .filter(t => !t.archivedAt && t.environmentId !== thread.environmentId);
      if (running.length >= choice.parallel) throw new Error(`Уже запущено исполнителей: ${running.length} из ${choice.parallel}. Дождитесь их, перенесите результат и архивируйте (bb thread archive <id>), затем запускайте следующих.`);
      const { text } = await host.call('readBrief', { path: brief, root }, { hostId });
      const { sha } = await host.call('headCommit', { root }, { hostId });
      // A fresh suffix per launch: a retry never collides with a copy BB has not removed yet.
      const name = `${planName}-${task}-${randomUUID().slice(0, 8)}`;
      const prompt = `${text.trim()}\n\nYou work in your own copy of the project: the folder BB opened this thread in. Before any change run \`git rev-parse --show-toplevel\`; if it fails, \`cd\` into that folder first. The copy already holds the coordinator's uncommitted work from earlier tasks: \`git status\` shows it as changes. Keep it. Change files only: do not run git commands that change the index or the history (\`git add\`, \`rm\`, \`mv\`, \`stash\`, \`reset\`, \`checkout\`, \`restore\`, \`commit\`); the coordinator takes your changes from the files. If dependencies are missing, install them first. Do not commit.`;
      const spawned = await bb.sdk.threads.spawn({
        projectId: thread.projectId, origin: 'plugin', title: `AIF · ${planName} · ${task}`, prompt,
        environment: { type: 'provider', environmentProviderId: WORKTREE_PROVIDER_ID, inputs: { basePath: root, name, ref: sha, seed: true }, machine: { type: 'existing', hostId } },
        parentThreadId: threadId, lifecycleOwnerThreadId: threadId, parentNotifications: 'off',
        providerId: choice.providerId, model: choice.model,
        ...(choice.reasoning ? { reasoningLevel: choice.reasoning } : {}),
        // The worker never inherits the coordinator's tier: the Code role's tier, or default.
        serviceTier: choice.tier || 'default',
        // Without a source BB drops the provider and model and starts the provider's default one.
        executionInputSources: { providerId: 'explicit', model: 'explicit',
          ...(choice.reasoning ? { reasoningLevel: 'explicit' as const } : {}), serviceTier: 'explicit' },
      });
      bb.log.info(`aif-chat: worker spawned threadId=${threadId} worker=${spawned.id} task=${task} sha=${sha.slice(0, 12)} running=${running.length + 1}/${choice.parallel}`);
      const data = { id: spawned.id, task, name, sha };
      return { ok: true, data, text: `Исполнитель задачи ${task}: ${spawned.id}` };
    }
    const workerId = options['--worker'];
    if (!/^[\w-]{1,200}$/.test(workerId ?? '')) throw new Error('Укажите исполнителя: --worker <id треда>.');
    const worker = await bb.sdk.threads.get({ threadId: workerId });
    if (worker.parentThreadId !== threadId) throw new Error(`Тред ${workerId} не исполнитель этого чата.`);
    if (!worker.environmentId) throw new Error(`У исполнителя ${workerId} нет рабочей среды.`);
    const env = await bb.sdk.environments.get({ environmentId: worker.environmentId });
    if (env.environmentProviderId !== WORKTREE_PROVIDER_ID || env.hostId !== hostId || !env.path) throw new Error(`Исполнитель ${workerId} работает не в копии AI Factory на этой машине.`);
    const result = await host.call('bringBack', { root, copy: env.path }, { hostId });
    bb.log.info(`aif-chat: bring-back threadId=${threadId} worker=${workerId} applied=${result.applied} files=${result.files.length}`);
    const text = result.applied ? `Перенесено файлов: ${result.files.length}\n${result.files.join('\n')}`
      : result.empty ? 'Исполнитель ничего не изменил.'
      : result.partial ? `Запись прервалась, и эти файлы не удалось вернуть как было: ${result.files.join(', ')}\n${result.error}`
      : `Патч не ложится, рабочая папка не изменена:\n${result.error}`;
    return { ok: result.applied || !!result.empty, data: result, text };
  }
  async function spawnChecker(threadId: string, roleRaw: string | undefined, target: string, brief: string | undefined) {
    if (roleRaw !== 'verify' && roleRaw !== 'review') throw new Error('Укажите роль проверки: --role verify или --role review.');
    const role: CheckerRole = roleRaw;
    if (!brief?.trim()) throw new Error('Укажите файл задания: --brief <файл>.');
    const { thread, environment } = await context(threadId);
    if (isHandoffWorkerThread(threadId)) {
      const reason = 'Проверка уже запущена координатором Handoff: выполните проверку напрямую в этом потоке.';
      return { exitCode: 0, data: { delegated: false as const, role, reason }, text: reason };
    }
    const root = environment.path!, hostId = environment.hostId;
    const state = await host.call('delegation', { root }, { hostId });
    const choice = state[role];
    if (choice.mode !== 'bb') {
      const reason = 'Делегирование роли не настроено: выполните проверку в этом чате.';
      return { exitCode: 0, data: { delegated: false as const, role, reason }, text: reason };
    }
    const toggle = await readCheckerToggle(environment);
    if (!toggle[role]) {
      const reason = 'Делегирование роли временно выключено переключателем: выполните проверку в этом чате.';
      return { exitCode: 0, data: { delegated: false as const, role, reason }, text: reason };
    }
    const { text } = await host.call('readBrief', { path: brief, root }, { hostId });
    const label = target.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 60).trim() || (role === 'verify' ? 'plan' : 'changes');
    const title = `AIF ${role} · ${label}`;
    const prompt = `${text.trim()}\n\nYou are the delegated read-only ${role} worker in the shared workspace. Do NOT edit, create or delete files, do NOT commit, push or switch branches, and do NOT call spawn-checker or spawn child threads to delegate again. Execute the full /aif-${role} check directly and end with the complete report followed by the single final aif-gate-result fenced JSON block.`;
    const spawned = await bb.sdk.threads.spawn({
      projectId: thread.projectId, origin: 'plugin', title, prompt,
      environment: { type: 'reuse', environmentId: environment.id },
      parentThreadId: threadId, lifecycleOwnerThreadId: threadId, parentNotifications: 'off',
      providerId: choice.providerId, model: choice.model,
      ...(choice.reasoning ? { reasoningLevel: choice.reasoning } : {}),
      serviceTier: choice.tier || 'default',
      executionInputSources: {
        providerId: 'explicit', model: 'explicit',
        ...(choice.reasoning ? { reasoningLevel: 'explicit' as const } : {}),
        serviceTier: 'explicit',
      },
    });
    bb.log.info(`aif-chat: checker spawned threadId=${threadId} checker=${spawned.id} role=${role}`);
    return { exitCode: 0, data: { delegated: true as const, id: spawned.id, role, title }, text: `Проверяющий (${role}): ${spawned.id}` };
  }
  bb.cli.register({
    name: 'aif-chat', summary: 'AI Factory versions, live workflow card and read-only plan/check progress',
    commands: [...['status', 'show', 'save-plan', 'mark-verified', 'check-updates', 'reset', 'reset-dispatch'].map(name => ({ name, summary: name === 'show' ? 'Show a live chat card' : name, usage: `bb plugin run aif-chat ${name} [--thread <id>] [--target <path>] [--phase <phase>] [--json]` })),
      { name: 'spawn-worker', summary: 'Start a parallel worker on its own copy of the project', usage: 'bb plugin run aif-chat spawn-worker --target <plan> --task <id> --brief <file> [--json]' },
      { name: 'spawn-checker', summary: 'Start an independent read-only verify or review subthread in this workspace', usage: 'bb plugin run aif-chat spawn-checker --role verify|review --brief <file> [--target <label>] [--json]' },
      { name: 'bring-back', summary: 'Apply a parallel worker\'s changes to this workspace', usage: 'bb plugin run aif-chat bring-back --worker <thread id> [--json]' },
      { name: 'wait-worker', summary: 'Wait up to 90 s for a worker of this chat, with no gap between calls', usage: 'bb plugin run aif-chat wait-worker --worker <thread id> [--after <seq>] [--json]' }],
    async run(argv, ctx) {
      try {
        const [command = 'help', ...args] = argv;
        if (command === 'help' || command === '--help') return { exitCode: 0, stdout: 'bb plugin run aif-chat status|show|save-plan|mark-verified|check-updates|reset|reset-dispatch|spawn-worker|spawn-checker|bring-back|wait-worker [--thread ID] [--target PATH] [--phase explore|plan|improve|implement|verify|fix|done] [--json]' };
        const options: Record<string, string> = {}; let json = false;
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--json') { json = true; continue; }
          if (!['--thread', '--target', '--phase', '--max', '--group', '--token', '--task', '--brief', '--worker', '--after', '--role'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Неизвестный аргумент или отсутствует значение.');
          if (args[i] in options) throw new Error('Повторяющийся аргумент.');
          const name = args[i]; options[name] = args[++i];
        }
        const input = requestSchema.parse({ threadId: options['--thread'] ?? ctx.threadId, target: options['--target'] ?? '', phase: options['--phase'] ?? 'unknown' });
        if (command === 'mark-verified') return serial(`plan-verification:${input.threadId}`, async () => {
          if (!input.target) throw new Error('Укажите точный путь базового плана через --target.');
          const { environment } = await context(input.threadId);
          const snapshot = await status({ ...input, phase: 'verify' }, false, true);
          if (snapshot.profile !== 'none' || snapshot.target?.kind !== 'basic' || !snapshot.target.verification
            || !snapshot.target.tasks.length || snapshot.target.tasks.some(task => !task.done)
            || snapshot.pendingQuestions !== 0 || snapshot.pendingConfirmation !== false) throw new Error('Отметка недоступна: план не завершён, не является базовым или ожидается ответ пользователя.');
          const latest = await context(input.threadId);
          if (latest.environment.id !== environment.id || latest.environment.hostId !== environment.hostId || latest.environment.path !== snapshot.root
            || !['idle', 'active'].includes(latest.thread.status) || latest.thread.queuedMessageCount || latest.thread.activeBackgroundAgentCount)
            throw new Error('Контекст изменился или в чате ожидается другая работа. Перечитайте план.');
          let result: { path: string; verified: true };
          try {
            result = await host.call('markPlanVerified', { root: snapshot.root, target: snapshot.target.path,
              expectedHash: snapshot.target.verification.contentHash }, { hostId: environment.hostId });
          } catch (error) {
            bb.log.warn(`aif-chat: verification mark failed threadId=${input.threadId}: ${errMessage(error)}`);
            throw error;
          }
          bb.log.debug(`aif-chat: plan verified threadId=${input.threadId} path=${result.path}`);
          cache.invalidate(key => !!watchers.get(key)?.has(input.threadId));
          bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : 'Отметка проверки записана. Файл плана сохранён.' };
        });
        if (command === 'save-plan') {
          if (input.target || input.phase !== 'unknown') throw new Error('save-plan сохраняет только последний готовый план из ответа, без --target и --phase.');
          const result = await saveCompletedPlan(input.threadId);
          if (!result) throw new Error('В последнем завершённом ответе нет готового плана или чат занят.');
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : result.path };
        }
        if (command === 'reset' || command === 'reset-dispatch') {
          await context(input.threadId);
          await bb.storage.kv.delete(`${command === 'reset' ? 'selection' : 'deliveries'}:${input.threadId}`);
          if (command === 'reset') await bb.storage.kv.delete(`chat-plan:${input.threadId}`);
          cache.invalidate(key => !!watchers.get(key)?.has(input.threadId)); return { exitCode: 0, stdout: 'Состояние интерфейса сброшено; проект не изменён.' };
        }
        // `groups` and `checkpoint` were removed; a coordinator still holding the old managed block falls back to the one-worker flow.
        if (command === 'groups' || command === 'checkpoint') {
          const error = `Команда ${command} удалена: перечитайте блок параллельного режима в .ai-factory/skill-context/aif-implement/SKILL.md (откройте вкладку AI Factory), а до этого работайте одним исполнителем.`;
          return json ? { exitCode: 0, stdout: JSON.stringify({ error }) } : { exitCode: 1, stderr: error };
        }
        if (command === 'wait-worker') {
          // Any child of this chat: a parallel worker, the one-worker flow's thread or a research worker.
          const workerId = options['--worker'], after = options['--after'] ?? '0';
          if (!/^[\w-]{1,200}$/.test(workerId ?? '')) throw new Error('Укажите исполнителя: --worker <id треда>.');
          if (!/^\d{1,15}$/.test(after)) throw new Error('--after — номер события из прошлого ответа (seq).');
          const worker = await bb.sdk.threads.get({ threadId: workerId });
          if (worker.parentThreadId !== input.threadId) throw new Error(`Тред ${workerId} не исполнитель этого чата.`);
          const result = await waitWorker(bb.sdk.threads, workerId, Number(after));
          const text = `${result.state} seq=${result.seq} quietForMs=${result.quietForMs}\n${result.output ?? ''}`;
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : text };
        }
        if (command === 'spawn-checker') {
          const result = await spawnChecker(input.threadId, options['--role'], input.target, options['--brief']);
          return { exitCode: result.exitCode, stdout: json ? JSON.stringify(result.data) : result.text };
        }
        if (command === 'spawn-worker' || command === 'bring-back') {
          if (command === 'spawn-worker' && isHandoffWorkerThread(input.threadId)) {
            return { exitCode: 1, stderr: 'Задача уже выполняется в потоке Handoff: не запускайте вложенных исполнителей.' };
          }
          // Launches of one chat run one by one, so two at once cannot both pass the worker limit.
          const run = () => parallelCommand(command, input.threadId, input.target, options);
          const result = command === 'spawn-worker' ? await serial(`spawn-worker:${input.threadId}`, run) : await run();
          return { exitCode: result.ok ? 0 : 1, stdout: json ? JSON.stringify(result.data) : result.text };
        }
        if (!['status', 'show', 'check-updates'].includes(command)) throw new Error('Неизвестная команда.');
        if (command === 'show') {
          const result = await show(input);
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : result.previewDirective };
        }
        const result = await status(input, command === 'check-updates', true);
        return { exitCode: 0, stdout: json ? JSON.stringify(result) : `AI Factory: global ${result.versions.globalCli ?? 'unknown'}, project ${result.versions.installed ?? 'unknown'}\n${result.profile} · ${result.target?.path ?? 'задача не выбрана'}\n${result.diagnostics.join('\n')}` };
      } catch (e: any) { return { exitCode: 1, stderr: String(e.message).slice(0, 1000) }; }
    },
  });
  for (const event of ['thread.active', 'thread.idle', 'thread.failed'] as const) bb.events.on(event, ({ thread }) => {
    if (event !== 'thread.active') {
      historyEpochs.set(thread.id, (historyEpochs.get(thread.id) ?? 0) + 1);
      for (const key of histories.keys()) if (key.includes(thread.id)) histories.delete(key);
      cache.invalidate(key => !!watchers.get(key)?.has(thread.id) || !!thread.environmentId && key.includes(thread.environmentId));
    }
    bb.rpc.experimental_invalidate([threadTag(thread.id), ...(thread.parentThreadId ? [threadTag(thread.parentThreadId)] : [])]);
  });
  bb.events.on('thread.idle', async ({ thread, lastAssistantText }) => {
    if (entry.suppressesAif(thread.id)) return;
    try { await saveCompletedPlan(thread.id); }
    catch { bb.log.warn('Could not save the completed plan; its response remains intact and the document view can retry.'); }
    const updating = await bb.storage.kv.get<{ key: string }>(`updating-versions:${thread.id}`);
    if (updating) {
      db.prepare('DELETE FROM local_versions WHERE key = ?').run(updating.key);
      await bb.storage.kv.delete(`updating-versions:${thread.id}`);
      cache.invalidate(key => !!watchers.get(key)?.has(thread.id));
      bb.rpc.experimental_invalidate([threadTag(thread.id)]);
    }
    const reply = analyzeReply(lastAssistantText ?? '');
    if (!enabled || !reply.gate || reply.error || reply.warning) return;
    // Only a live completion can establish a comparison baseline. Loading an
    // old report must never silently bind it to today's files.
    try {
      const { environment } = await context(thread.id);
      let snapshot = await status({ threadId: thread.id, target: '', phase: 'unknown' }, false, true);
      const storageKey = chatStorageKey(thread.id, environment.id, environment.hostId, snapshot.root);
      const records = await bb.storage.kv.get<ChatCheck[]>(storageKey) ?? [];
      const record = records.filter(r => JSON.stringify(r.result) === JSON.stringify(reply.gate))
        .sort((a, b) => b.seq - a.seq)[0];
      const age = record ? Date.now() - Date.parse(record.at) : Infinity;
      if (!record || record.inputFingerprint || age < 0 || age > 60000) return;
      if (snapshot.target?.path !== record.target) snapshot = await status({ threadId: thread.id, target: record.target, phase: 'unknown' }, false, true);
      const current = await context(thread.id);
      if (current.environment.id !== environment.id || current.environment.path !== snapshot.root || current.environment.hostId !== environment.hostId
        || snapshot.target?.path !== record.target || current.thread.status !== 'idle' || current.thread.queuedMessageCount || current.thread.activeBackgroundAgentCount || !snapshot.inputsFingerprint) return;
      await serial(`history:${storageKey}`, async () => {
        const latest = await bb.storage.kv.get<ChatCheck[]>(storageKey) ?? [];
        const found = latest.find(r => r.seq === record.seq && r.target === record.target);
        if (found && !found.inputFingerprint) {
          found.inputFingerprint = snapshot.inputsFingerprint!;
          found.observedAt = snapshot.collectedAt;
          await bb.storage.kv.set(storageKey, latest);
        }
      });
      for (const key of histories.keys()) if (key.includes(thread.id)) histories.delete(key);
      bb.rpc.experimental_invalidate([threadTag(thread.id)]);
    } catch { bb.log.warn('Could not bind completed gate to workspace inputs; repeat checks remain available.'); }
  });
  bb.events.on('thread.deleted', async ({ thread }) => {
    // A later hook can discard the pending thread after our preflight succeeded.
    if (thread.status === 'pending') db.prepare('UPDATE handoff_drafts SET threadId=NULL WHERE threadId=? AND admitted=0').run(thread.id);
    await serial('handoff:' + thread.id, async () => {
      await stopRunningRecoveryFix(handoff.latest(thread.id), 'Исходный тред удалён.');
      if (entry.abandon(thread.id)) await runtime.sweep();
    }).catch(err => bb.log.warn(`handoff abandon on delete failed thread=${thread.id}: ${errMessage(err)}`));
    historyEpochs.delete(thread.id);
    threadEnvironments.delete(thread.id);
    threadSectionIds.delete(thread.id);
    threadAifOverrides.delete(thread.id);
    threadHasAifContext.delete(thread.id);
    threadNeedsActivation.delete(thread.id);
    threadExplicitAifMention.delete(thread.id);
    threadPanelSkills.delete(thread.id);
    for (const listeners of watchers.values()) listeners.delete(thread.id);
    await bb.storage.kv.delete(`selection:${thread.id}`); await bb.storage.kv.delete(`deliveries:${thread.id}`);
    await bb.storage.kv.delete(`inline-card:${thread.id}`);
    await bb.storage.kv.delete(`plan-document:${thread.id}`);
    await bb.storage.kv.delete(`chat-plan:${thread.id}`);
    await bb.storage.kv.delete(`session-brief:${thread.id}`);
    await bb.storage.kv.delete(`suggestions-dismissed:${thread.id}`);
    await bb.storage.kv.delete(`updating-versions:${thread.id}`); versionScopes.delete(thread.id);
  });
  bb.onDispose(() => { disposed = true; liveRoots.clear(); offFilesChanged(); offWatchLost(); offWorkerExit(); cache.dispose(); histories.clear(); historyLoads.clear(); historyEpochs.clear(); watchers.clear(); versionScopes.clear(); queues.clear(); threadEnvironments.clear(); threadSectionIds.clear(); threadAifOverrides.clear(); threadHasAifContext.clear(); threadNeedsActivation.clear(); threadPanelSkills.clear(); threadExplicitAifMention.clear(); lastActiveWorkflowModes.clear(); workspaceProbeCache.clear(); });
}
