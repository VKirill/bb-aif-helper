import { Input } from '@/components/ui/input';
import { useIsCompactViewport } from '@/components/ui/hooks/use-compact-viewport';
import { GIT_SETTING_KEYS, type Research, profileSchema, roleNames, type ModelRole, type Settings, type Profile, type Scope } from './handoff-settings.ts';
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { definePluginApp, useRpc, experimental_useRpcQuery, experimental_useThreadContextKind, Markdown, experimental_FileLink as FileLink, useComposer, useBbNavigate, experimental_useAppPanel, experimental_ProviderModelPicker as ProviderModelPicker, type ExperimentalProviderModelPickerValue as PickerValue, type PluginMessageDirectiveProps, type ExperimentalThreadContextCardProps, type ExperimentalThreadTabProps, type ExperimentalCodeFenceRendererProps, type PluginComposerApi, type PluginNewThreadPanelProps } from '@get-bb/plugin-sdk/app';
import { rpcContract, type ChipScoringInput, type ChipScoringView, type DelegationView, type HandoffDraft, type WorkflowModeView } from './contract.ts';
import { CHECKER_ROLES, phaseSchema, cardIdSchema, RESEARCH_TASK_MAX_LENGTH, type CheckerRole, type DelegationChoice, type DelegationRole, type Snapshot, type Phase, type Action, type ReadinessStep, type Suggestions } from './model.ts';
import { readinessComplete, readinessCoreComplete, nextReadinessStep, readinessHelp, type SkippableStepId } from './readiness.ts';
import { parseReplyGate } from './gate.ts';
import { handoffGrillingQuickActions, handoffRecoveryGuidance } from './lib/handoff-recovery.ts';
import { checkHelp, rowActions, supplementaryChecks, toolHelp } from './check-actions.ts';
import { updateInVersionDetails, VERSION_TTL } from './versions.ts';
import { contextSetupInDetails } from './workflow.ts';
import { STANDALONE_CHIP_COMMANDS, chipDraft, compactSuggestionLabel, isCommandDraft, suggestionTooltip } from './suggestions.ts';
import { AIF_MENTION, type WorkflowMode } from './aif-mode.ts';
import { isBasicPlanPath, usesBasicWorkflow, isCompletedPlan, preThreadInstallPrompt, preThreadBootstrapPlanPrompt } from './basic-workflow.ts';
import { mountPlanPresentation } from './plan-presentation.ts';
import { sessionBriefBlocked } from './session-brief.ts';
import { preparationCommands, preparationHelp, requiredPreparationComplete } from './project-preparation.ts';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { Callout, Disclosure, DisclosureRow, FlagToggleRow, Hint, NumberStepper, RowHint, Section, SegmentedControl, StatusDot, SurfaceProvider, useSurface, type Tone } from '@/components/aif/layout';
import './aif-chat.css';

const phaseNames: Record<Phase, string> = { unknown: 'Контекст задачи', explore: 'Исследование', plan: 'Планирование', improve: 'Уточнение плана', implement: 'Выполнение плана', verify: 'Проверка', fix: 'Исправление замечаний', done: 'Финализация' };
const profileNames: Record<Snapshot['profile'], string> = { none: 'Нет установки', upstream: 'AI Factory', 'aifhub-classic': 'AIFHub · classic', 'aifhub-openspec': 'AIFHub · OpenSpec', 'aifhub-ultra': 'AIFHub · legacy ultra', invalid: 'Проверьте конфигурацию' };
const checkLabels = { notrun: 'Нет отчёта', 'reported-pass': 'PASS в отчёте', warn: 'С замечаниями', fail: 'Ошибка', unknown: 'Не подтверждено' };
const checkIcons = { notrun: 'Minus', 'reported-pass': 'CircleCheck', warn: 'AlertTriangle', fail: 'CircleX', unknown: 'CircleQuestion' };

const actionIcons: Record<string, string> = {
  commit: 'GitBranch', fix: 'ToolCase', 'fix-new': 'ToolCase', 'fix-findings': 'ToolCase', 'execute-fix': 'ToolCase',
  verify: 'CircleCheck', 'check-verify': 'ListTodo', implement: 'Play', 'implement-proposed': 'Play',
  explore: 'Search', scout: 'Search', plan: 'ListTodo', improve: 'Edit', 'apply-improvements': 'Check',
  done: 'Archive', 'ultra-receipt': 'FileText', sync: 'FolderSync', 'context-sync': 'FolderSync', 'rules-sync': 'FolderSync',
  'context-compile': 'FileText', 'setup-context': 'Settings', analyze: 'Search', init: 'Download',
  install: 'Download', 'install-factory': 'Download', 'update-factory': 'PackageReceive', 'update-extensions': 'Puzzle',
  'check-rules': 'FileText', 'rules-check': 'FileText', 'check-security': 'SecurityCheck', 'security-checklist': 'SecurityCheck',
  'check-review': 'GitPullRequest', review: 'GitPullRequest', 'check-mode': 'Settings', mode: 'Settings',
  'check-worktree': 'FolderGit', 'check-coupling': 'Workflow', 'qa-prepare': 'ListView', qa: 'ListView',
  'qa-run': 'ListTodo', 'qa-check': 'ListTodo', quality: 'CircleCheck', 'quality-setup': 'Settings',
  ci: 'Workflow', 'ci-setup': 'Settings',
};
function ActionIcon({ id, command = '' }: { id: string; command?: string }) {
  const skill = command.match(/(?:^|[\s$/])aif-([a-z][a-z0-9-]*)\b/)?.[1];
  if (id.startsWith('prep-')) return <Icon name={preparationCommands[id.slice(5)]?.icon ?? 'Settings'} className="aif-button-icon" aria-hidden="true" />;
  return <Icon name={actionIcons[id.replace(/^basic-/, '')] ?? actionIcons[skill ?? ''] ?? 'ArrowRight'} className="aif-button-icon" aria-hidden="true" />;
}

function ExplainedLabel({ label, help, prefix, detail }: { label: string; help?: string; prefix?: ReactNode; detail?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="aif-explained-label">
    <span className="aif-help-heading">
      {prefix}<strong>{label}</strong>
      {help && <button type="button" className="aif-help-toggle" aria-label={`Подробнее: ${label}`}
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        <span aria-hidden="true">?</span>
      </button>}
    </span>
    {help && <div className="aif-help-text" id={id} hidden={!open}>{help}{detail}</div>}
  </div>;
}

function CheckPanel({ checks, actions, renderAction, openReport }: {
  checks: Snapshot['checks']; actions: Action[]; renderAction: (action: Action) => ReactNode; openReport?: (path: string) => void;
}) {
  const blocking = checks.filter(check => check.chat?.result.blocking).length;
  const fromChat = checks.filter(check => check.chat).length;
  const filePasses = checks.filter(check => check.state === 'reported-pass').length;
  const setup = actions.filter(action => action.group === 'setup' && !action.id.startsWith('prep-'));
  const orderedChecks = [...checks].sort((a, b) => Number(!!b.chat?.result.blocking) - Number(!!a.chat?.result.blocking) || Number(b.required) - Number(a.required));

  return <details className="aif-checks aif-disclosure" open={blocking > 0 || undefined}>
    <summary>
      <span className="aif-check-summary">
        <Icon name="ChevronRight" className="aif-check-chevron size-3.5 shrink-0 text-muted-foreground transition-transform duration-200" aria-hidden="true" />
        <span>Что проверить</span>
        {blocking > 0 && <span className="aif-check-state" data-state="fail">Блокирующие · {blocking}</span>}
        {fromChat > 0 && <span className="aif-check-summary-count">Из чата · {fromChat}</span>}
        {filePasses > 0 && <span className="aif-check-summary-count">PASS в отчётах · {filePasses}</span>}
      </span>
    </summary>
    <div className="aif-disclosure-body">
      <ul className="aif-check-list">
        {orderedChecks.map(check => {
          const { chat } = check;
          const state = chat ? chat.result.status === 'pass' ? 'reported-pass' : chat.result.status : check.state;
          const label = chat ? `${chat.result.status.toUpperCase()} · из чата` : checkLabels[state];
          const action = actions.find(item => item.id === rowActions[check.id]);
          const reportPath = check.path;
          const hasDetails = chat || reportPath || (check.state !== 'notrun' && check.detail);

          return <li key={check.id} className="aif-check-row" data-blocking={chat?.result.blocking || undefined}>
            <div className="aif-check-head">
              <div className="aif-check-info">
                <ExplainedLabel label={check.label} help={checkHelp[check.id]} />
                <div className="aif-check-meta">
                  <span className="aif-check-state" data-state={state}>
                    <Icon name={checkIcons[state]} aria-hidden="true" />{label}
                  </span>
                  {check.required ? <small className="aif-check-required" title="Нужно для завершения">Обязательно</small>
                    : supplementaryChecks.has(check.id) && <small className="aif-check-optional">по выбору</small>}
                </div>
              </div>
              {(action || (reportPath && openReport)) && <div className="aif-check-controls">
                {action && renderAction(action)}
                {reportPath && openReport && <button type="button" className="aif-action aif-secondary" onClick={() => openReport(reportPath)}>
                  <Icon name="FileText" className="aif-button-icon" aria-hidden="true" />Отчёт
                </button>}
              </div>}
            </div>
            {chat && (chat.result.blocking || chat.result.blockers.length > 0) && <div className="aif-check-findings">
              {chat.result.blocking && <strong>Блокирует следующий этап</strong>}
              {chat.result.blockers.length > 0 && <ul>{chat.result.blockers.map(item =>
                <li key={item.id}><strong>{item.id}</strong> {item.summary}{item.file && <> <code>{item.file}</code></>}</li>,
              )}</ul>}
            </div>}
            {hasDetails && <details className="aif-check-report">
              <summary aria-label={`Детали проверки «${check.label}»`}>Детали</summary>
              {chat && <>
                <p><time dateTime={chat.at}>{new Date(chat.at).toLocaleString('ru')}</time> · сообщение #{chat.seq}</p>
                <p>{chat.freshness === 'unchanged' ? 'Файлы не изменились. Повторная проверка заблокирована.'
                  : chat.freshness === 'changed' ? 'Файлы изменились после фиксации результата. Можно проверить повторно.'
                  : 'Актуальность для текущих файлов не подтверждена.'}</p>
                {chat.result.suggested_next?.reason && <p>{chat.result.suggested_next.reason}</p>}
              </>}
              <p>{chat ? `Файловый отчёт: ${reportPath ? checkLabels[check.state] + '. ' + check.detail : 'не найден.'}` : check.detail}</p>
            </details>}
          </li>;
        })}
      </ul>
      {setup.length > 0 && <details className="aif-setup">
        <summary>Настройка инструментов</summary>
        <div className="aif-actions">{setup.map(renderAction)}</div>
      </details>}
    </div>
  </details>;
}

const unavailableSuffix = (a: Action) => a.disabledReason === 'unchanged' ? ' · без изменений' : a.disabledReason === 'requires-cli222' ? ' · нужен CLI 2.22+'
  : a.disabledReason === 'context-blocked' ? ' · контекст неактуален' : ' · не установлен';
const chipPercent = (p: number) => p > 0 && Math.round(p * 100) === 0 ? '<1%' : `${Math.round(p * 100)}%`;

/** Info mark: "?" in a circle, drawn inline so it never falls back to a host glyph. */
const InfoIcon = () => <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
  <circle cx="8" cy="8" r="6.75" /><path d="M6.2 6.1a1.9 1.9 0 0 1 3.7.6c0 1.3-1.9 1.6-1.9 2.8" /><circle cx="8" cy="11.6" r="0.4" fill="currentColor" />
</svg>;

/** Superscript «?» that toggles a plain-language description below its row. */
const HelpMark = ({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) =>
  <button type="button" className="ml-0.5 inline-flex -translate-y-1.5 cursor-pointer rounded-full border-0 bg-transparent p-0.5 align-top text-muted-foreground hover:text-foreground"
    aria-label={label} aria-expanded={open} onClick={onToggle}><InfoIcon /></button>;

function GateData({ code, status, Original }: ExperimentalCodeFenceRendererProps) {
  const parsed = status === 'closed' ? parseReplyGate(`\`\`\`aif-gate-result\n${code}\n\`\`\``) : null;
  const error = status === 'unclosed' ? 'Блок aif-gate-result не закрыт; результат не подтверждён.' : parsed?.error;
  const gate = parsed && !error ? parsed.gate : null;
  return <div className="aif-gate-data">
    {error && <p className="aif-error" role="alert">Некорректный gate: {error}</p>}
    <details><summary>Данные gate{gate ? ` · ${gate.gate} · ${gate.status.toUpperCase()}` : status === 'streaming' ? ' · формируются…' : ' · проверить JSON'}</summary>
      <Original />
    </details>
  </div>;
}

function PlanDocument({ code, status, message }: ExperimentalCodeFenceRendererProps) {
  const showWorkflow = experimental_useThreadContextKind() !== 'card';
  const rpc = useRpc<typeof rpcContract>();
  const [saved, setSaved] = useState<{ path: string; seq: number; hash: string; environmentId: string } | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  // A finished plan is saved once per text; a failed save is retried only by the button.
  const save = useCallback(async () => {
    const id = ++generation.current;
    if (status !== 'closed' || !code.trim()) { setSaved(null); return; }
    try {
      const value = await rpc.call('planDocument', { threadId: message.threadId, text: code.trim() });
      if (generation.current === id) { setSaved(value); setError(''); }
    } catch (e) { if (generation.current === id) { setSaved(null); setError(e instanceof Error ? e.message : String(e)); } }
  }, [rpc, message.threadId, code, status]);
  useEffect(() => { void save(); return () => { generation.current++; }; }, [save]);
  const state = status === 'streaming' ? 'Генерируется' : status === 'unclosed' ? 'Не завершён' : saved ? 'Сохранён' : 'Ожидает сохранения';
  return <section aria-label="Документ плана" data-aif-plan-document="true" className="aif-plan-document my-3 flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-sm text-foreground [overflow-wrap:anywhere]">
    <header className="flex flex-wrap items-center gap-2"><strong className="text-base font-semibold tracking-tight">План реализации</strong>
      <Badge variant={saved ? 'default' : 'secondary'} className="ml-auto">{state}</Badge></header>
    <Markdown content={code} className="aif-plan-markdown" />
    {saved && <p className="m-0 flex flex-wrap items-baseline gap-2 text-xs"><FileLink target={{ kind: 'workspace', environmentId: saved.environmentId, path: saved.path }}>Открыть файл плана</FileLink>
      <span className="text-muted-foreground">{saved.path}</span></p>}
    {status === 'unclosed' && <Callout tone="error">Генерация прервана. Неполный план не сохранён и не запускается.</Callout>}
    {error && <div className="flex flex-col gap-2"><Callout tone="error" role="alert">Не удалось сохранить план: {error}</Callout>
      <Button type="button" size="sm" variant="outline" className="w-fit" onClick={() => void save()}><ActionIcon id="verify" />Повторить сохранение</Button></div>}
    {showWorkflow && status === 'closed' && !saved && !error && <p className="m-0 text-xs text-muted-foreground">Действия появятся после завершения генерации и сохранения файла.</p>}
    {showWorkflow && saved && <div aria-label="Действия после плана"><WorkflowCard key={`${message.threadId}:${saved.path}`} threadId={message.threadId} initialTarget={saved.path} phase="plan" compact /></div>}
  </section>;
}

function WorkflowCard({ threadId, initialTarget = '', phase = 'unknown', openFile, compact = false, onOpenDetails, delegation = false, environmentId = null, inline = false }: {
  threadId: string; initialTarget?: string; phase?: Phase; openFile?: ((path: string) => boolean) | null; compact?: boolean; onOpenDetails?: () => void; delegation?: boolean; environmentId?: string | null; inline?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [target, setTarget] = useState(initialTarget);
  const [newTask, setNewTask] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [researchOpen, setResearchOpen] = useState(false);
  const [researchTask, setResearchTask] = useState('');
  const [researchError, setResearchError] = useState('');
  const [scoutOpen, setScoutOpen] = useState(false);
  const [scoutTask, setScoutTask] = useState('');
  const [scoutError, setScoutError] = useState('');
  const [actionError, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [resettingSelection, setResettingSelection] = useState(false);
  const [savingPreparation, setSavingPreparation] = useState(false);
  const [localPreparationVisible, setLocalPreparationVisible] = useState<boolean | null>(null);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [inlineTasksOpen, setInlineTasksOpen] = useState(false);
  const [readinessOpen, setReadinessOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const preparationId = useId();
  const updatesId = useId();
  const updatesDetails = useRef<HTMLDetailsElement>(null);
  const [network, setNetwork] = useState(false);
  const [showSettingHints, setShowSettingHints] = useState(false);
  const [view, setViewState] = useState<'nav' | 'settings'>(() => {
    if (!delegation) return 'nav';
    try { return window.sessionStorage.getItem(`aif-view:${threadId}`) === 'settings' ? 'settings' : 'nav'; } catch { return 'nav'; }
  });
  const setView = (v: 'nav' | 'settings') => {
    setViewState(v);
    try { window.sessionStorage.setItem(`aif-view:${threadId}`, v); } catch {}
  };
  const mounted = useRef(true);
  const sendingRef = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setTarget(initialTarget); setNewTask(false); setShowCompleted(false); setInlineTasksOpen(false); setResearchOpen(false); setResearchTask(''); setResearchError(''); setScoutOpen(false); setScoutTask(''); setScoutError(''); setLocalPreparationVisible(null); }, [initialTarget, threadId]);
  // BB's shared query cache: cards with the same input share one read; tag invalidation refreshes it, nothing polls.
  // A new task reads without the finished plan and phase; the server answers selectionReset for a plan that is gone.
  const statusInput = newTask ? { threadId, target: '', phase: 'unknown' as Phase, newTask: true } : { threadId, target, phase };
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'status', input: statusInput });
  const workflowModeQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'workflowMode',
    input: { threadId },
    enabled: delegation && view === 'settings' && !!threadId,
  });
  const activeMode: WorkflowMode = workflowModeQuery.data?.mode ?? 'off';
  // A failed read must not leave stale, still-clickable actions on screen.
  const [readFailed, setReadFailed] = useState('');
  useEffect(() => { setReadFailed(''); }, [query.data]);
  const failure = readFailed || (query.error ? query.error.message : '');
  const snapshot = failure ? null : query.data ?? null;
  const loading = query.isLoading;
  const error = actionError || failure;
  useEffect(() => {
    if (snapshot?.selectionReset) { setTarget(''); setNewTask(true); }
    else if (snapshot?.configured && isBasicPlanPath(target)) setTarget('');
  }, [snapshot, target]);
  // Explicit re-read past the server cache; the shared query then picks the fresh snapshot up.
  const refresh = useCallback(async (checkUpdates = false, force = false) => {
    try {
      if (checkUpdates || force) await rpc.call('status', { ...statusInput, checkUpdates, force });
      await query.refetch();
      if (mounted.current) { setError(''); setReadFailed(''); }
    } catch (e) { if (mounted.current) setReadFailed(e instanceof Error ? e.message : String(e)); }
  }, [rpc, query, threadId, target, phase, newTask]);
  const preparationComplete = requiredPreparationComplete(snapshot?.preparation);
  async function togglePreparation(visible: boolean) {
    if (preparationComplete) {
      setLocalPreparationVisible(visible);
      return;
    }
    setSavingPreparation(true);
    setError('');
    try {
      await rpc.call('setPreparationVisibility', { threadId, visible });
      if (mounted.current) await refresh();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setSavingPreparation(false);
    }
  }
  async function resetSelection() {
    setResettingSelection(true);
    setError('');
    setNotice('');
    try {
      await rpc.call('resetSelection', { threadId });
      if (mounted.current) {
        setTarget('');
        setNewTask(true);
        await rpc.call('status', { threadId, target: '', phase: 'unknown', newTask: true, force: true });
        await query.refetch();
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setResettingSelection(false);
    }
  }
  async function run(action: Action, task?: string) {
    if (!snapshot || sendingRef.current) return;
    sendingRef.current = true; setSending(true); setError(''); setNotice('');
    if (action.id === 'basic-explore') setResearchError('');
    if (action.id === 'scout') setScoutError('');
    let stale = false;
    try {
      const result = await rpc.call('run', { threadId, target: snapshot.target?.path ?? target, phase: snapshot.phase,
        fingerprint: snapshot.fingerprint, actionId: action.id, requestId: crypto.randomUUID(),
        ...(newTask ? { newTask: true } : {}), ...(task === undefined ? {} : { researchTask: task }) });
      stale = result.stale === true;
      if (mounted.current) {
        setNotice(result.message);
        if (result.sent && action.id === 'basic-explore') { setResearchOpen(false); setResearchTask(''); }
        if (result.sent && action.id === 'scout') { setScoutOpen(false); setScoutTask(''); }
        if (result.sent && result.newTask) { setTarget(''); setNewTask(true); }
      }
    } catch (e) { if (mounted.current) {
      const message = e instanceof Error ? e.message : String(e);
      // A failed research dispatch keeps the form and its draft; the error stays next to it.
      if (action.id === 'basic-explore') setResearchError(message);
      else if (action.id === 'scout') setScoutError(message);
      else setError(message);
    } }
    finally {
      if (stale && mounted.current) await refresh(false, true);
      sendingRef.current = false;
      if (mounted.current) { setSending(false); if (!stale) void refresh(); }
    }
  }
  const setReadinessSkip = async (stepId: SkippableStepId, skipped: boolean) => {
    try { await rpc.call('setReadinessSkip', { threadId, stepId, skipped }); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); return; }
    await refresh();
  };
  const busy = !!snapshot && (!['idle', 'error'].includes(snapshot.threadState) || !!snapshot.pendingQuestions || snapshot.pendingConfirmation !== false);
  const tasks = snapshot?.target?.tasks ?? [];
  const completed = tasks.filter(t => t.done).length;
  const hiddenPlans = snapshot?.candidates.filter(isCompletedPlan) ?? [];
  const visiblePlans = snapshot?.candidates.filter(c => showCompleted || !isCompletedPlan(c)) ?? [];
  const researchAction = snapshot?.actions.find(a => a.id === 'basic-explore');
  const scoutPrefix = snapshot && ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/';
  const scoutAction: Action | null = snapshot && snapshot.profile !== 'invalid' ? {
    id: 'scout', label: 'Внешняя разведка', command: `${scoutPrefix}aif-scout`, group: 'next',
    reason: 'Собрать мнения, опыт, противоречия и факты из интернета параллельными разведчиками', available: true,
  } : null;
  // After a finished plan the research button stands apart: it starts a new task instead of continuing this one.
  const newResearch = !!researchAction && (snapshot?.target?.kind === 'basic' && tasks.length > 0 && completed === tasks.length
    || !!snapshot?.chatPlan?.accepted && snapshot.phase === 'done');
  const nextVersionCheck = snapshot?.upstream.checkedAt ? Date.parse(snapshot.upstream.checkedAt) + VERSION_TTL : 0;
  // One primary action per card: the first "next" step. Everything else is outline.
  // In the tab the readiness block owns its steps' actions, so they never take primary styling there.
  const readinessActionIds = new Set(snapshot?.readiness.map(s => s.actionId) ?? []);
  const primaryId = snapshot && (snapshot.actions.find(a => a.group === 'next' && a.available)
    ?? snapshot.actions.find(a => a.group === 'maintenance' && a.available && a.id !== 'update-factory' && a.id !== 'update-extensions' && !contextSetupInDetails(snapshot, a.id) && !(delegation && readinessActionIds.has(a.id))))?.id;
  const stateText = snapshot ? snapshot.pendingQuestions ? `ожидаю ответы: ${snapshot.pendingQuestions}` : snapshot.pendingConfirmation ? 'ожидается подтверждение пользователя' : snapshot.pendingConfirmation === null ? 'ожидание подтверждения не проверено' : busy ? 'агент занят' : snapshot.threadState === 'error' ? 'ошибка выполнения BB' : 'агент свободен' : '';
  const renderAction = (a: Action) => {
    const disabled = sending || busy || !a.available;
    const waitReason = sending ? 'Команда отправляется' : busy ? stateText : '';
    const hint = [onOpenDetails && a.label, a.reason, onOpenDetails && waitReason && `Сейчас: ${waitReason}`, a.command].filter(Boolean).join('\n');
    return <Hint key={a.id} text={hint} direct={!!onOpenDetails}><Button type="button" size={onOpenDetails ? 'icon' : 'sm'} variant={a.id === primaryId ? 'default' : 'outline'}
      aria-label={onOpenDetails ? a.label : undefined}
      className={onOpenDetails ? 'aria-disabled:cursor-default aria-disabled:opacity-50' : 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left'}
      disabled={!onOpenDetails && disabled} aria-disabled={onOpenDetails && disabled ? true : undefined} onClick={() => {
        if (disabled) return;
        if (a.id === 'basic-explore') { setResearchOpen(true); setScoutOpen(false); setError(''); setNotice(''); }
        else if (a.id === 'scout') { setScoutOpen(true); setResearchOpen(false); setError(''); setNotice(''); }
        else void run(a);
      }}>
      <ActionIcon id={a.id} command={a.command} />{!onOpenDetails && <>{a.label}{!a.available && unavailableSuffix(a)}</>}</Button></Hint>;
  };
  const renderActions = (actions: Action[]) => actions.length ? <div className="flex flex-wrap gap-2">{actions.map(renderAction)}</div> : null;
  const stageLine = snapshot && <p className="m-0 flex flex-wrap items-center gap-2" title={snapshot.phaseSource}>
    <StatusDot tone={busy ? 'live' : snapshot.threadState === 'error' ? 'error' : 'idle'} />
    <span className="font-medium">{phaseNames[snapshot.phase]} <span className="font-normal text-muted-foreground">· {stateText}</span></span>
  </p>;
  const researchForm = researchOpen && researchAction && <form aria-label="Описание исследования" className="flex flex-col gap-2" onSubmit={event => {
    event.preventDefault();
    if (!researchTask.trim() || busy || sending || !researchAction.available) return;
    void run(researchAction, researchTask.trim());
  }}>
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">Что исследовать?
      <textarea autoFocus required maxLength={RESEARCH_TASK_MAX_LENGTH} rows={4} value={researchTask} disabled={sending || busy}
        placeholder="Опишите вопрос, проблему или укажите ссылку на задачу" onChange={event => setResearchTask(event.target.value)}
        className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50" />
    </label>
    <p className="m-0 text-xs text-muted-foreground">До {RESEARCH_TASK_MAX_LENGTH} символов. Исследование изучает задачу и код, не меняя файлы.</p>
    {researchError && <Callout tone="error" role="alert">{researchError}</Callout>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={!researchTask.trim() || sending || busy || !researchAction.available}><ActionIcon id="explore" />Начать исследование</Button>
      <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => { setResearchOpen(false); setResearchTask(''); setResearchError(''); }}>Отмена</Button>
    </div>
  </form>;
  if (onOpenDetails) {
    const plan = snapshot?.target;
    const title = plan?.kind === 'openspec' ? plan.id : plan?.title ?? snapshot?.chatPlan?.title;
    const steps = snapshot?.actions.filter(action => action.group === 'next') ?? [];
    const shortcuts = [...steps.filter(a => a.available), ...steps.filter(a => !a.available)].slice(0, 3);
    return <section aria-label="AI Factory workflow" className="flex min-w-0 flex-col items-start gap-1.5 text-sm">
      {snapshot && <>
        {stageLine}
        {title && <div className="flex w-full min-w-0 items-baseline justify-between gap-2 text-xs">
          <span className="truncate" title={title}>{title}</span>
          {tasks.length > 0 && <span className="shrink-0 text-muted-foreground tabular-nums">{completed}/{tasks.length} задач</span>}
        </div>}
        {!title && snapshot.profile !== 'invalid' && snapshot.candidates.length > 1 &&
          <p className="m-0 text-xs text-muted-foreground">Выберите план во вкладке AI Factory.</p>}
        {snapshot.profile === 'invalid' && <p className="m-0 text-xs text-destructive">Проверьте конфигурацию во вкладке AI Factory.</p>}
        {sessionBriefBlocked(snapshot) && <p className="m-0 text-xs text-destructive">Выполнение заблокировано · SessionBrief {snapshot.sessionBrief!.status}</p>}
        {!researchOpen && <div role="group" aria-label="Действия AI Factory" className="flex max-w-full flex-wrap gap-1">
          {shortcuts.map(renderAction)}
          <Hint direct text="Подробнее — выбор плана, проверки и настройки AI Factory"><Button type="button" size="icon" variant="ghost" aria-label="Подробнее" onClick={onOpenDetails}>
            <Icon name="ExternalLink" className="size-4" aria-hidden="true" />
          </Button></Hint>
        </div>}
        {researchForm}
      </>}
      {loading && !snapshot && <span role="status">Читаю статус…</span>}
      {error && <Callout tone="error" role="alert">{error}</Callout>}
      {failure && <Button size="sm" variant="outline" onClick={() => void refresh(false, true)}>Повторить</Button>}
      {notice && <span role="status" className="text-xs">{notice}</span>}
    </section>;
  }
  const preparation = snapshot?.preparation;
  const hasPreparation = !!preparation?.length;
  const preparationVisible = localPreparationVisible ?? snapshot?.preparationVisible === true;
  const updates = snapshot?.actions.filter(a => a.id === 'update-factory' || a.id === 'update-extensions') ?? [];
  const showUpdateIndicator = snapshot && updates.some(a => a.available && !updateInVersionDetails(snapshot, a.id));
  const required = preparation?.filter(step => !step.optional) ?? [];
  const optional = preparation?.filter(step => step.optional) ?? [];
  const nextSetupStep = required.find(step => step.state === 'missing')?.id;
  const renderSetupStep = (step: NonNullable<Snapshot['preparation']>[number], number?: number) => {
    const installed = step.id === 'install' && step.state === 'found';
    const actionId = step.id === 'install' ? installed ? 'update-factory' : 'basic-install'
      : step.id === 'describe' ? 'setup-context' : `prep-${step.id}`;
    const action = snapshot?.actions.find(item => item.id === actionId);
    const current = step.id === nextSetupStep;
    const showAction = !!action && (installed || step.optional || current || step.id === 'describe' && step.state === 'found');
    return <li key={step.id} className="aif-prep-step" data-state={step.state} aria-current={current ? 'step' : undefined}>
      <span className="aif-prep-mark" role="img" aria-label={step.state === 'found' ? 'Файлы найдены' : step.state === 'unknown' ? 'Не удалось проверить файлы' : 'Файлы не найдены'}>
        <Icon name={step.state === 'found' ? 'CircleCheck' : step.state === 'unknown' ? 'CircleQuestion' : 'Circle'} className="aif-button-icon" aria-hidden="true" />
      </span>
      <div>
        <ExplainedLabel label={installed ? 'AI Factory установлен' : step.label} help={preparationHelp[installed ? 'update' : step.id]}
          prefix={number !== undefined && <span className="aif-muted" aria-hidden="true">{number}.</span>}
          detail={<div className="aif-prep-paths">{step.paths.map(file => <code key={file}>{file}</code>)}</div>} />
        {showAction && <div className={current ? 'aif-prep-action aif-prep-current' : 'aif-prep-action'}>{renderAction(action)}</div>}
      </div>
    </li>;
  };
  const setupContent = preparation && <>
    <ol className="aif-prep-list">{required.map((step, index) => renderSetupStep(step, index + 1))}</ol>
    <details className="aif-prep-optional"><summary>Дополнительно</summary>
      <ul className="aif-prep-list">{optional.map(step => renderSetupStep(step))}</ul>
    </details>
  </>;
  const coreReady = !snapshot || !snapshot.readiness.length || readinessCoreComplete(snapshot.readiness);
  const openReadiness = () => {
    setView('settings');
    setReadinessOpen(true);
    // Wait for the settings view to render, then bring the highlighted block into view.
    requestAnimationFrame(() => document.getElementById('aif-readiness')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
  };
  const setupActions = snapshot?.actions.filter(a => a.group === 'setup' && (a.id === 'quality-setup' || a.id === 'ci-setup')) ?? [];
  const toolActions = snapshot?.actions.filter(a => a.group === 'setup' && toolHelp[a.id]) ?? [];
  const readinessDoneCount = snapshot?.readiness.filter(s => s.state === 'done').length ?? 0;
  const readinessTotalCount = snapshot?.readiness.length ?? 0;
  const versionLabel = snapshot ? (snapshot.versions.installed ?? snapshot.versions.globalCli) : null;
  const versionHint = snapshot ? [
    `CLI: ${snapshot.versions.globalCli ?? 'не найден'}`,
    `Проект: ${snapshot.versions.installed ?? 'не указан'}`,
    snapshot.extensions.length ? `Расширения: ${snapshot.extensions.map(e => `${e.name} ${e.installedVersion ?? e.recordedVersion ?? '?'}`).join(', ')}` : null,
    showUpdateIndicator ? 'Доступно обновление' : null,
  ].filter(Boolean).join(' · ') : '';
  const inlineStateText = snapshot
    ? snapshot.pendingQuestions
      ? `ожидаю ответы: ${snapshot.pendingQuestions}`
      : snapshot.pendingConfirmation
        ? 'ожидается подтверждение пользователя'
        : snapshot.pendingConfirmation === null
          ? 'ожидание подтверждения не проверено'
          : busy
            ? 'В работе'
            : snapshot.threadState === 'error'
              ? 'Ошибка'
              : 'Свободен'
    : '';
  const toggleUpdatesDetails = () => {
    const details = updatesDetails.current;
    if (!details) return;
    details.open = !details.open;
    if (details.open) details.querySelector('summary')?.focus();
  };
  const nextActions = snapshot ? [...snapshot.actions.filter(a => a.group === 'next' && !(newResearch && a.id === 'basic-explore')).slice(0, 3), ...(scoutAction ? [scoutAction] : [])] : [];
  const maintenanceItems = snapshot ? snapshot.actions.filter(a => a.group === 'maintenance' && !updates.includes(a) && !contextSetupInDetails(snapshot, a.id) && !(hasPreparation && (a.id === 'setup-context' || a.id === 'basic-install')) && !(delegation && a.id === 'setup-context')) : [];
  const toolsSummary = snapshot
    ? showUpdateIndicator
      ? 'Есть обновление'
      : [versionLabel, snapshot.extensions.length ? `${snapshot.extensions.length} расш.` : `${setupActions.length + toolActions.length} ком.`].filter(Boolean).join(' · ')
    : '';
  const settingsAttention = !!snapshot && (snapshot.profile === 'invalid' || !coreReady ||
    snapshot.actions.some(a => a.group === 'maintenance' && a.available && updateInVersionDetails(snapshot, a.id)));
  const versionsLine = snapshot && <dl className="aif-versions" aria-label="Версии AI Factory">
        <div><dt>CLI</dt><dd>{snapshot.versions.globalCli ?? 'не найден'}</dd></div>
        <div><dt>Проект</dt><dd>{snapshot.versions.installed ?? 'не указан'}</dd></div>
        {snapshot.versions.sourceVersion && <div><dt>Git</dt><dd>{snapshot.versions.sourceVersion}
          {snapshot.versions.sourceSha && <small>@{snapshot.versions.sourceSha.slice(0, 7)}</small>}
          {snapshot.versions.sourceDirty && <small>изменён</small>}</dd></div>}
        {snapshot.extensions.map(e => <div key={e.name} title={e.installedVersion ? 'Установленная версия расширения' : 'Записанная версия; установленные файлы не подтверждены'}>
          <dt>{e.name}</dt><dd>{e.installedVersion ?? e.recordedVersion ?? 'неизвестна'}{!e.installedVersion && <small>не подтверждена</small>}</dd>
        </div>)}
      </dl>;
  // The transcript card hides while the agent waits for the user; the tab and context card keep their state visible.
  if (inline && (loading && !snapshot || snapshot && (snapshot.pendingConfirmation || snapshot.pendingQuestions))) return null;
  const taskChecklist = tasks.length
    ? <ul className="m-0 flex list-none flex-col gap-1.5 p-0">{tasks.map((t, i) => <li key={`${t.id}-${i}`} className="grid grid-cols-[16px_minmax(0,1fr)] gap-2 text-xs">
        <span role="img" aria-label={t.outcome === 'skipped' ? 'Пропущена по плану' : t.done ? 'Выполнена по плану' : 'Не выполнена'} className="mt-px">
          <Icon name={t.outcome === 'skipped' ? 'Minus' : t.done ? 'CircleCheck' : 'Circle'} aria-hidden="true" className={cn('size-4', t.done ? 'text-primary' : 'text-muted-foreground')} /></span>
        <span className={t.done ? 'text-muted-foreground' : ''}>{t.title}{t.kind === 'commit' && <span className="text-muted-foreground"> · коммит</span>}{t.outcome === 'skipped' && <span className="text-muted-foreground"> · пропущено по плану</span>}</span></li>)}</ul>
    : <p className="m-0 text-xs text-muted-foreground">Чекбоксы задач не найдены; прогресс неизвестен.</p>;
  const scoutForm = scoutOpen && scoutAction && <form aria-label="Вопрос для внешней разведки" className="flex flex-col gap-2" onSubmit={event => {
    event.preventDefault();
    if (!scoutTask.trim() || busy || sending || !scoutAction.available) return;
    void run(scoutAction, scoutTask.trim());
  }}>
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">Что выяснить в интернете?
      <textarea autoFocus required maxLength={RESEARCH_TASK_MAX_LENGTH} rows={4} value={scoutTask} disabled={sending || busy}
        placeholder="Опишите вопрос, спорный выбор или тему, по которой нужно собрать мнения, опыт и факты" onChange={event => setScoutTask(event.target.value)}
        className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50" />
    </label>
    <p className="m-0 text-xs text-muted-foreground">До {RESEARCH_TASK_MAX_LENGTH} символов. Разведчики соберут мнения, опыт, противоречия и критерии выбора в .ai-factory/scout/.</p>
    {scoutError && <Callout tone="error" role="alert">{scoutError}</Callout>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={!scoutTask.trim() || sending || busy || !scoutAction.available}><ActionIcon id="scout" />Запустить разведку</Button>
      <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => { setScoutOpen(false); setScoutTask(''); setScoutError(''); }}>Отмена</Button>
    </div>
  </form>;
  const invalidCallout = snapshot?.profile === 'invalid' && <Callout tone="error" role="alert">
    <span className="flex flex-wrap items-center justify-between gap-2">
      <span>{snapshot.diagnostics[0] ?? 'Проверьте конфигурацию проекта.'}</span>
      {(!!target || snapshot.diagnostics.some(d => /выбранный план|несколько планов|target|артефакт/i.test(d))) && <Button type="button" size="sm" variant="outline" disabled={resettingSelection} onClick={() => void resetSelection()}>
        {resettingSelection ? 'Сбрасываю…' : 'Сбросить выбор'}
      </Button>}
    </span>
  </Callout>;
  const preparationSection = hasPreparation && <section id={preparationId} className="aif-preparation" aria-label="Подготовка проекта" hidden={!preparationVisible}>
    {preparationVisible && <><h3>Подготовка проекта</h3>{setupContent}</>}
  </section>;
  return <section aria-label="AI Factory workflow" className={cn(
    'aif-card @container/aif flex min-w-0 flex-col text-sm text-foreground break-words',
    !delegation && 'aif-card-inline',
    compact ? (delegation ? 'gap-3' : 'overflow-hidden') : !delegation ? 'my-2 overflow-hidden rounded-xl border border-border bg-card' : 'my-3 gap-4 rounded-xl border border-border bg-card p-4',
  )}>
    {delegation ? (
      <header className="sticky -top-2 z-10 -mx-1.5 -mt-2 flex min-h-8 flex-wrap items-center gap-2 border-b border-border bg-background/90 px-2.5 py-2.5 backdrop-blur sm:-top-3 sm:-mx-3 sm:-mt-3 sm:px-3 sm:py-3">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground"><FactoryIcon className="size-3.5" /></span>
        <strong className="text-base font-semibold tracking-tight whitespace-nowrap">AI Factory</strong>
        {snapshot && snapshot.profile !== 'upstream' && <Badge variant="secondary" className="min-w-0 truncate font-medium">{profileNames[snapshot.profile]}</Badge>}
        <div role="tablist" aria-label="Раздел панели" className="gap-0.5 rounded-lg bg-muted p-0.5 @max-md/aif:order-last @max-md/aif:basis-full @max-md/aif:grid @max-md/aif:grid-cols-2 @md/aif:ml-auto @md/aif:flex">
          {(['nav', 'settings'] as const).map(v => <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)}
            className={cn('h-8 cursor-pointer whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
              view === v ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}>
            {v === 'nav' ? 'Навигация' : 'Настройки'}{v === 'settings' && settingsAttention && <><span aria-hidden="true" className="ml-1 inline-block size-1.5 rounded-full bg-primary" /><span className="sr-only">, есть что проверить</span></>}
          </button>)}
        </div>
        <span className="flex items-center gap-2 @max-md/aif:ml-auto">
          {view === 'settings' && <Hint text={showSettingHints ? 'Скрыть подсказки' : 'Показать пояснения ко всем пунктам'}>
            <button type="button" aria-pressed={showSettingHints} aria-label="Показать подсказки к настройкам"
              onClick={() => setShowSettingHints(v => !v)}
              className={cn(
                'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                showSettingHints
                  ? 'h-7 border border-primary/30 bg-primary/10 px-2 text-xs font-medium text-primary'
                  : 'size-8 text-muted-foreground hover:bg-state-hover hover:text-foreground',
              )}>
              <InfoIcon />
              {showSettingHints && <span>Подсказки</span>}
            </button>
          </Hint>}
          {(hasPreparation || (snapshot?.readiness.length ?? 0) > 0) && <Hint text={snapshot?.readiness.length ? 'Перейти к шагам подготовки проекта' : preparationVisible ? 'Скрыть шаги подготовки проекта' : 'Показать шаги подготовки проекта'}><Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground"
            disabled={savingPreparation} aria-label={snapshot?.readiness.length ? 'Подготовка проекта' : preparationVisible ? 'Скрыть подготовку проекта' : 'Показать подготовку проекта'}
            aria-expanded={snapshot?.readiness.length ? (view === 'settings' && (!coreReady || readinessOpen)) : preparationVisible} aria-controls={snapshot?.readiness.length ? 'aif-readiness' : preparationId}
            onClick={() => {
              if (snapshot?.readiness.length) {
                if (view === 'settings' && coreReady && readinessOpen) { setReadinessOpen(false); return; }
                openReadiness();
              } else {
                void togglePreparation(!preparationVisible);
              }
            }}>
            <Icon name="ListTodo" className="size-4" aria-hidden="true" />
          </Button></Hint>}
          {snapshot && <Hint text={showUpdateIndicator ? 'Версии и расширения · доступно обновление' : 'Показать версии AI Factory и установленные расширения'}><Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground data-[update=true]:text-primary"
            aria-label="Версии и обновления" aria-expanded={toolsOpen} aria-controls={updatesId} data-update={showUpdateIndicator || undefined}
            onClick={() => {
              if (view !== 'settings') {
                setView('settings');
                setToolsOpen(true);
                requestAnimationFrame(() => document.getElementById(updatesId)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
              } else {
                setToolsOpen(v => !v);
              }
            }}><Icon name="PackageReceive" className="size-4" aria-hidden="true" /></Button></Hint>}
          <Hint text="Перечитать задачи и проверки; версии CLI/Git и GitHub кэшируются на сутки"><Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground" onClick={() => void refresh(false, true)}
            aria-label="Обновить статус AI Factory"><Icon name="RotateCcw" className="size-4" /></Button></Hint>
        </span>
      </header>
    ) : (
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 @md/aif:px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-[22px] shrink-0 place-items-center rounded-md bg-primary text-primary-foreground"><FactoryIcon className="size-3.5" /></span>
          <strong className="text-sm font-semibold tracking-tight whitespace-nowrap">AI Factory</strong>
          {snapshot && versionLabel && (
            <Hint text={versionHint}>
              <button
                type="button"
                aria-expanded={updatesOpen}
                aria-controls={updatesId}
                onClick={toggleUpdatesDetails}
                className={cn(
                  'cursor-pointer rounded border px-1.5 py-0.5 text-[11px] font-medium tabular-nums whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  showUpdateIndicator
                    ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                    : 'border-border bg-muted/60 text-muted-foreground hover:text-foreground',
                )}
              >
                {versionLabel}
              </button>
            </Hint>
          )}
          {snapshot && snapshot.profile !== 'upstream' && (
            <Badge variant="secondary" className="min-w-0 truncate px-1.5 py-0 text-[11px] font-medium">
              {profileNames[snapshot.profile]}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {snapshot && (
            <span
              title={stateText}
              className={cn(
                'inline-flex max-w-[14rem] items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
                busy
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  : snapshot.threadState === 'error'
                    ? 'bg-destructive/10 text-destructive'
                    : 'bg-muted text-muted-foreground',
              )}
            >
              <StatusDot tone={busy ? 'live' : snapshot.threadState === 'error' ? 'error' : 'idle'} />
              <span className="min-w-0 truncate">{inlineStateText}</span>
            </span>
          )}
          {hasPreparation && <Hint text={preparationVisible ? 'Скрыть шаги подготовки проекта' : 'Показать шаги подготовки проекта'}><Button type="button" variant="ghost" size="icon" className="size-7 text-muted-foreground"
            disabled={savingPreparation} aria-label={preparationVisible ? 'Скрыть подготовку проекта' : 'Показать подготовку проекта'}
            aria-expanded={preparationVisible} aria-controls={preparationId} onClick={() => void togglePreparation(!preparationVisible)}>
            <Icon name="ListTodo" className="size-3.5" aria-hidden="true" />
          </Button></Hint>}
          {snapshot && <Hint text={showUpdateIndicator ? 'Версии и расширения · доступно обновление' : 'Показать версии AI Factory и установленные расширения'}><Button type="button" variant="ghost" size="icon" className="size-7 text-muted-foreground data-[update=true]:text-primary"
            aria-label="Версии и обновления" aria-expanded={updatesOpen} aria-controls={updatesId} data-update={showUpdateIndicator || undefined}
            onClick={toggleUpdatesDetails}><Icon name="PackageReceive" className="size-3.5" aria-hidden="true" /></Button></Hint>}
          <Hint text="Перечитать задачи и проверки; версии CLI/Git и GitHub кэшируются на сутки"><Button type="button" variant="ghost" size="icon" className="size-7 text-muted-foreground" onClick={() => void refresh(false, true)}
            aria-label="Обновить статус AI Factory"><Icon name="RotateCcw" className="size-3.5" /></Button></Hint>
        </div>
      </header>
    )}
    {loading && (delegation
      ? <div role="status" aria-label="Читаю локальный статус…" className="h-24 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
      : <div className="px-3 py-2.5 @md/aif:px-3.5"><div role="status" aria-label="Читаю локальный статус…" className="h-20 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" /></div>)}
    {error && (delegation
      ? <Callout tone="error" role="alert">{error}</Callout>
      : <div className="px-3 pt-2.5 @md/aif:px-3.5"><Callout tone="error" role="alert">{error}</Callout></div>)}
    {notice && (delegation
      ? <Callout role="status">{notice}</Callout>
      : <div className="px-3 pt-2.5 @md/aif:px-3.5"><Callout role="status">{notice}</Callout></div>)}
    {snapshot && <>
      {delegation && view === 'nav' && <>
        {invalidCallout}
        {preparationSection}
        {!coreReady && !preparationVisible && <Section label="Подготовка проекта" highlight>
          <div className="flex min-w-0 items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="m-0 text-sm font-medium">Проект не подготовлен к AI Factory</p>
              <p className="m-0 text-xs text-muted-foreground">Основных шагов осталось: {snapshot.readiness.filter(s => !s.skippable && s.state !== 'done').length} из {snapshot.readiness.filter(s => !s.skippable).length}</p>
            </div>
            <Button type="button" size="sm" onClick={openReadiness}>Подготовить</Button>
          </div>
        </Section>}
        <Section
          label="Текущий этап"
          title="Сейчас"
          aside={snapshot.fixDefaults ? (
            <Hint text={`Fix: ${snapshot.fixDefaults.mode} · learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'} · настройки применяет aif-fix`}>
              <span
                aria-label={`Fix: ${snapshot.fixDefaults.mode}, learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'}`}
                className="inline-flex items-center rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground whitespace-nowrap"
              >
                Fix · {snapshot.fixDefaults.mode}{snapshot.fixDefaults.patch ? ' · patch' : ''}
                <span className="sr-only"> · learning patch: {snapshot.fixDefaults.patch ? 'включён' : 'выключен'}</span>
              </span>
            </Hint>
          ) : undefined}
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <p className="m-0 flex min-w-0 flex-wrap items-center gap-2" title={snapshot.phaseSource}>
              <StatusDot tone={busy ? 'live' : snapshot.threadState === 'error' ? 'error' : 'idle'} />
              <span className="font-medium">{phaseNames[snapshot.phase]} <span className="font-normal text-muted-foreground">· {stateText}</span></span>
            </p>
            {snapshot.target && (
              <span className="shrink-0 text-xs font-semibold tabular-nums text-primary">
                {completed}/{tasks.length}
              </span>
            )}
          </div>
          {usesBasicWorkflow(snapshot) && <p aria-label="Базовый workflow" className="m-0 text-xs text-muted-foreground">Без AI Factory доступен встроенный flow: исследование → Plan BB → выполнение → проверка → коммит. «Составить план» включает штатный режим Plan. Установка — отдельная кнопка.</p>}
          {sessionBriefBlocked(snapshot) && <div aria-label="Блокировка SessionBrief"><Callout tone="error" role="status">SessionBrief: {snapshot.sessionBrief!.status.toUpperCase()} · из чата. Выполнение остановлено. Синхронизируйте выбранный change, затем пересоберите SessionBrief. Актуальность контекста проверяет владелец workflow.</Callout></div>}
          {snapshot.candidates.length > 0 && (
            <select
              aria-label="Выбранный план или change"
              value={snapshot.target?.path ?? target}
              onChange={e => { setTarget(e.target.value); setNewTask(false); setNotice(''); }}
              className="h-8 w-full cursor-pointer rounded-md border border-input bg-muted/30 px-2.5 text-xs font-medium text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {!snapshot.target && <option value="">Выберите задачу</option>}
              {!showCompleted && snapshot.target && hiddenPlans.some(t => t.path === snapshot.target!.path) && <option value={snapshot.target.path} hidden>{snapshot.target.title} · завершён</option>}
              {visiblePlans.map(t => <option key={t.path} value={t.path} title={t.path}>{t.title}{t.progress ? ` · ${t.progress.completed}/${t.progress.total}` : ''}{t.closed ? ' · закрыт' : ''} · {t.kind}</option>)}
            </select>
          )}
          {hiddenPlans.length > 0 && <label htmlFor={`aif-show-completed-${threadId}`} className="flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox id={`aif-show-completed-${threadId}`} checked={showCompleted} onCheckedChange={v => setShowCompleted(v === true)} />Показать завершённые ({hiddenPlans.length})</label>}
          {snapshot.target && <div className="flex flex-col gap-1.5">
            {snapshot.candidates.length === 0 && <strong className="text-xs font-medium text-foreground">{snapshot.target.title}</strong>}
            {snapshot.target.verification?.verified && <p className="m-0 text-xs text-muted-foreground" title="Отметка владельца проверки в файле плана">План отмечен проверенным</p>}
            <Progress aria-label="Выполнение задач плана" value={tasks.length ? completed / tasks.length * 100 : 0} className="h-1 bg-muted" />
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <button
                type="button"
                aria-expanded={inlineTasksOpen}
                onClick={() => setInlineTasksOpen(v => !v)}
                className="inline-flex cursor-pointer items-center gap-1 rounded text-xs font-medium text-foreground outline-none hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Icon name="ChevronRight" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', inlineTasksOpen && 'rotate-90')} aria-hidden="true" />
                <span>Задачи плана · <span className="tabular-nums">{completed}/{tasks.length}</span></span>
              </button>
              {snapshot.target.settings && Object.values(snapshot.target.settings).some(Boolean) && (
                <span aria-label="Настройки плана" className="text-[11px] text-muted-foreground">
                  {[
                    snapshot.target.settings.commitStrategy,
                    snapshot.target.settings.methodology,
                    snapshot.target.settings.tddGranularity ? `TDD: ${snapshot.target.settings.tddGranularity}` : null,
                  ].filter(Boolean).join(' · ')}
                </span>
              )}
            </div>
            {inlineTasksOpen && (
              <div className="-mx-2.5 mt-1 border-t border-border bg-muted/30 px-2.5 py-2.5 @md/aif:-mx-4 @md/aif:px-4">
                {taskChecklist}
              </div>
            )}
          </div>}
          {snapshot.chatPlan && !snapshot.target && <div aria-label="План из чата" className="flex flex-col gap-1">
            <strong className="font-medium">{snapshot.chatPlan.title}</strong>
            <p className="m-0 text-xs text-muted-foreground">{snapshot.chatPlan.accepted ? 'Выполнение плана запрошено' : 'План предложен · ожидает запуска'} · сообщение #{snapshot.chatPlan.seq}. Прогресс задач и результаты проверок не подтверждены.</p>
          </div>}
          {renderActions(nextActions)}
          {newResearch && <div role="group" aria-label="Новая задача">{renderActions([researchAction!])}</div>}
          {researchForm}
          {scoutForm}
          {maintenanceItems.length > 0 && <div className="aif-maintenance" role="group" aria-label="Обновление и настройка AI Factory">{renderActions(maintenanceItems)}</div>}
        </Section>
      </>}

      {!delegation && (
        <div className="flex min-w-0 flex-col gap-2.5 px-3 py-2.5 @md/aif:px-3.5 @md/aif:py-3">
          {invalidCallout}
          {preparationSection}
          <div className="flex flex-col gap-2 @md/aif:flex-row @md/aif:items-center @md/aif:justify-between @md/aif:gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-[13px] font-semibold leading-snug text-foreground" title={snapshot.phaseSource}>
                {phaseNames[snapshot.phase]}
              </span>
              {snapshot.fixDefaults && (
                <Hint text={`Fix: ${snapshot.fixDefaults.mode} · learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'} · настройки применяет aif-fix`}>
                  <span
                    aria-label={`Fix: ${snapshot.fixDefaults.mode}, learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'}`}
                    className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground whitespace-nowrap"
                  >
                    Fix · {snapshot.fixDefaults.mode}{snapshot.fixDefaults.patch ? ' · patch' : ''}
                    <span className="sr-only"> · learning patch: {snapshot.fixDefaults.patch ? 'включён' : 'выключен'}</span>
                  </span>
                </Hint>
              )}
            </div>
            {snapshot.candidates.length > 0 && (
              <div className="flex min-w-0 items-center gap-1.5">
                <select
                  aria-label="Выбранный план или change"
                  value={snapshot.target?.path ?? target}
                  onChange={e => { setTarget(e.target.value); setNewTask(false); setNotice(''); }}
                  className="h-8 w-full @md/aif:w-auto @md/aif:max-w-[260px] cursor-pointer rounded-md border border-input bg-muted/30 px-2.5 text-xs font-medium text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {!snapshot.target && <option value="">Выберите задачу</option>}
                  {!showCompleted && snapshot.target && hiddenPlans.some(t => t.path === snapshot.target!.path) && (
                    <option value={snapshot.target.path} hidden>{snapshot.target.title} · завершён</option>
                  )}
                  {visiblePlans.map(t => (
                    <option key={t.path} value={t.path} title={t.path}>
                      {t.title}{t.progress ? ` · ${t.progress.completed}/${t.progress.total}` : ''}{t.closed ? ' · закрыт' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          {hiddenPlans.length > 0 && (
            <label htmlFor={`aif-show-completed-${threadId}`} className="flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox id={`aif-show-completed-${threadId}`} checked={showCompleted} onCheckedChange={v => setShowCompleted(v === true)} />
              Показать завершённые ({hiddenPlans.length})
            </label>
          )}
          {usesBasicWorkflow(snapshot) && <p aria-label="Базовый workflow" className="m-0 text-xs text-muted-foreground">Без AI Factory доступен встроенный flow: исследование → Plan BB → выполнение → проверка → коммит. «Составить план» включает штатный режим Plan. Установка — отдельная кнопка.</p>}
          {sessionBriefBlocked(snapshot) && <div aria-label="Блокировка SessionBrief"><Callout tone="error" role="status">SessionBrief: {snapshot.sessionBrief!.status.toUpperCase()} · из чата. Выполнение остановлено. Синхронизируйте выбранный change, затем пересоберите SessionBrief. Актуальность контекста проверяет владелец workflow.</Callout></div>}
          {snapshot.chatPlan && !snapshot.target && <div aria-label="План из чата" className="flex flex-col gap-1">
            <strong className="text-xs font-medium">{snapshot.chatPlan.title}</strong>
            <p className="m-0 text-xs text-muted-foreground">{snapshot.chatPlan.accepted ? 'Выполнение плана запрошено' : 'План предложен · ожидает запуска'} · сообщение #{snapshot.chatPlan.seq}. Прогресс задач и результаты проверок не подтверждены.</p>
          </div>}
          {snapshot.target && (
            <div className="flex flex-col gap-1.5">
              {snapshot.candidates.length === 0 && <strong className="text-xs font-medium text-foreground">{snapshot.target.title}</strong>}
              <Progress aria-label="Выполнение задач плана" value={tasks.length ? completed / tasks.length * 100 : 0} className="h-1 bg-muted" />
              {(snapshot.target.verification?.verified || (snapshot.target.settings && Object.values(snapshot.target.settings).some(Boolean))) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                  {snapshot.target.verification?.verified && <span title="Отметка владельца проверки в файле плана">План отмечен проверенным</span>}
                  {snapshot.target.settings && Object.values(snapshot.target.settings).some(Boolean) && (
                    <span aria-label="Настройки плана">
                      Коммиты: <code>{snapshot.target.settings.commitStrategy ?? 'не указано'}</code> · Метод: <code>{snapshot.target.settings.methodology ?? 'не указан'}</code>
                      {snapshot.target.settings.tddGranularity && <> · TDD: <code>{snapshot.target.settings.tddGranularity}</code></>}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
          {(snapshot.target || nextActions.length > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {snapshot.target ? (
                <button
                  type="button"
                  aria-expanded={inlineTasksOpen}
                  onClick={() => setInlineTasksOpen(v => !v)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Icon name="ChevronRight" className={cn('size-3.5 shrink-0 transition-transform duration-200', inlineTasksOpen && 'rotate-90')} aria-hidden="true" />
                  <span>Задачи плана · <span className="tabular-nums">{completed}/{tasks.length}</span></span>
                </button>
              ) : <span />}
              {nextActions.length > 0 && <div className="ml-auto">{renderActions(nextActions)}</div>}
            </div>
          )}
          {snapshot.target && inlineTasksOpen && (
            <div className="-mx-3 mt-0.5 border-t border-border bg-muted/30 px-3 py-2.5 @md/aif:-mx-3.5 @md/aif:px-3.5">
              {taskChecklist}
            </div>
          )}
          {newResearch && <div role="group" aria-label="Новая задача">{renderActions([researchAction!])}</div>}
          {researchForm}
          {scoutForm}
          {maintenanceItems.length > 0 && <div className="aif-maintenance" role="group" aria-label="Обновление и настройка AI Factory">{renderActions(maintenanceItems)}</div>}
          {!hasPreparation && snapshot.actions.some(a => contextSetupInDetails(snapshot, a.id)) && <Disclosure className="aif-context-setup" summary="Настройка контекста проекта">
            <p className="m-0 text-xs text-muted-foreground">Выполнение плана уже начато. Настройка контекста запускается отдельно и не продолжает выбранный план.</p>
            {renderActions(snapshot.actions.filter(a => contextSetupInDetails(snapshot, a.id)))}
          </Disclosure>}
        </div>
      )}

      {(!delegation || view === 'nav') && snapshot.configured && <WorkingSection threadId={threadId} compactInline={!delegation} />}

      {delegation && view === 'nav' && snapshot.configured && <CheckerToggleSection threadId={threadId} />}

      {(!delegation || view === 'nav') && snapshot.checks.length > 0 &&
        <CheckPanel checks={snapshot.checks} actions={snapshot.actions} renderAction={renderAction}
          openReport={openFile ? path => { if (!openFile(path)) setError('Просмотр файла недоступен в этой поверхности.'); } : undefined} />}

      {(() => {
        const versionsDetailsBody = <>
          {versionsLine}
          {renderActions(updates)}
          {snapshot.versionsCheckedAt && <p className="m-0 text-xs text-muted-foreground">Версии CLI/Git: снимок от {new Date(snapshot.versionsCheckedAt).toLocaleString('ru')}. Плановая проверка — раз в сутки.</p>}
          <dl className="m-0 grid grid-cols-[minmax(96px,1fr)_minmax(0,2fr)] gap-x-3 gap-y-2 text-xs [&_dd]:m-0 [&_dt]:text-muted-foreground [&_small]:block [&_small]:text-muted-foreground">
            <dt>Глобальный CLI</dt><dd>{snapshot.versions.globalCli ?? 'Не найден'}{snapshot.versions.globalSource && <small>{snapshot.versions.globalSource}</small>}</dd>
            <dt>Установка проекта</dt><dd>{snapshot.versions.installed ?? 'Не указана'} · {snapshot.runtime}</dd>
            <dt>Исходники Git</dt><dd>{snapshot.versions.sourceVersion ?? 'Checkout не задан'}{snapshot.versions.sourceSha && <small>{snapshot.versions.sourceSha}</small>}
              {snapshot.versions.sourceWorktreeVersion && snapshot.versions.sourceWorktreeVersion !== snapshot.versions.sourceVersion && <small>Рабочее дерево: {snapshot.versions.sourceWorktreeVersion}</small>}</dd>
            <dt>Git upstream</dt><dd>{snapshot.upstream.version ?? 'Не проверен'}{snapshot.upstream.ref && ` · ${snapshot.upstream.ref} @${snapshot.upstream.sha?.slice(0, 7)}`}
              {snapshot.upstream.checkedAt && <small>Проверено {new Date(snapshot.upstream.checkedAt).toLocaleString()}</small>}{snapshot.upstream.error && <small>{snapshot.upstream.error}</small>}</dd>
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            <Hint text={nextVersionCheck > Date.now() ? `Следующая проверка доступна ${new Date(nextVersionCheck).toLocaleString('ru')}` : 'Проверить upstream; результат сохраняется на сутки'}><Button type="button" variant="outline" size="sm" disabled={network || nextVersionCheck > Date.now()}
              onClick={async () => { setNetwork(true); try { await refresh(true); } finally { if (mounted.current) setNetwork(false); } }}><Icon name="RefreshCw" className="size-3.5" aria-hidden="true" />{network ? 'Проверяю GitHub…' : 'Проверить версию в GitHub'}</Button></Hint>
            {nextVersionCheck > Date.now() && <span className="text-xs text-muted-foreground">Следующая проверка GitHub — {new Date(nextVersionCheck).toLocaleString('ru')}.</span>}
          </div>
          {snapshot.extensions.length ? <ul className="m-0 flex list-none flex-col gap-3 p-0 text-xs">{snapshot.extensions.map(e => <li key={e.name}><strong className="font-medium">{e.name}</strong> {e.installedVersion ?? 'файлы отсутствуют'} <span className="text-muted-foreground">· {e.state}</span>
            <small className="block text-muted-foreground">Записано: {e.recordedVersion ?? 'не указано'} · {e.source}</small>{e.contributions.length > 0 && <small className="block text-muted-foreground">Настроенные injections: {e.contributions.join(', ')}. Это не подтверждение загрузки в текущую сессию.</small>}</li>)}</ul>
            : <p className="m-0 text-xs text-muted-foreground">Расширения не зарегистрированы в этом проекте.</p>}
        </>;
        return <>
          {delegation && view === 'settings' && <>
            {snapshot.readiness.length > 0 && !coreReady && (
              <ReadinessSection snapshot={snapshot} run={run} busy={busy} sending={sending} setReadinessSkip={setReadinessSkip} />
            )}
            <WorkflowModeSection threadId={threadId} showHints={showSettingHints} />
            {snapshot.configured && <DelegationSection threadId={threadId} environmentId={environmentId} busy={busy} showPlanner={activeMode === 'handoff'} showHints={showSettingHints} />}
            {snapshot.configured && <HandoffSettings threadId={threadId} environmentId={environmentId} activeMode={activeMode} showHints={showSettingHints} />}
            <Section label="Дополнительно" title="Дополнительно">
              <div className="flex min-w-0 flex-col divide-y divide-border">
                {snapshot.readiness.length > 0 && coreReady && (
                  <div id="aif-readiness" className="scroll-mt-4">
                    <DisclosureRow
                      title="Подготовка проекта"
                      summary={readinessComplete(snapshot.readiness) ? 'Готово' : `${readinessDoneCount} из ${readinessTotalCount}`}
                      summaryAccent={!readinessComplete(snapshot.readiness)}
                      hint="Шаги настройки AI Factory и окружения проекта"
                      showHint={showSettingHints}
                      open={readinessOpen}
                      onToggle={() => setReadinessOpen(v => !v)}
                    >
                      <ReadinessSection snapshot={snapshot} run={run} busy={busy} sending={sending} setReadinessSkip={setReadinessSkip} embedded />
                    </DisclosureRow>
                  </div>
                )}
                <ChipScoringRow showHints={showSettingHints} />
                <div id={updatesId} className="scroll-mt-4">
                  <DisclosureRow
                    title="Инструменты и версии"
                    summary={toolsSummary}
                    summaryAccent={Boolean(showUpdateIndicator)}
                    hint="Настройка проверок, редкие команды и версии CLI"
                    showHint={showSettingHints}
                    open={toolsOpen}
                    onToggle={() => setToolsOpen(v => !v)}
                  >
                    <div role="region" aria-label="Инструменты и версии" className="flex flex-col gap-3">
                      {setupActions.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <span className="text-xs font-medium text-muted-foreground">Настройка инструментов</span>
                          {renderActions(setupActions)}
                        </div>
                      )}
                      <ToolsSection actions={toolActions} renderAction={renderAction} embedded />
                      {versionsDetailsBody}
                    </div>
                  </DisclosureRow>
                </div>
              </div>
            </Section>
          </>}

          {!delegation && <details id={updatesId} ref={updatesDetails} className="aif-details group border-t border-border px-3 py-1.5 text-xs @md/aif:px-3.5" onToggle={event => setUpdatesOpen(event.currentTarget.open)}>
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              <Icon name="ChevronRight" className="size-3.5 shrink-0 transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
              <span>Версии и расширения{snapshot.extensions.length ? ` · ${snapshot.extensions.length}` : ''}</span>
            </summary>
            <div className="mt-2.5 flex flex-col gap-3 pb-1">
              {versionsDetailsBody}
            </div>
          </details>}
        </>;
      })()}
      {snapshot.diagnostics.length > 0 && (delegation
        ? <Disclosure className="aif-disclosure" summary={`Примечания · ${snapshot.diagnostics.length}`}>
            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-xs text-muted-foreground">{snapshot.diagnostics.map((d, i) => <li key={i}>{d}</li>)}</ul>
          </Disclosure>
        : <Disclosure className="border-t border-border px-3 py-1.5 text-xs @md/aif:px-3.5" summary={<span className="text-xs font-medium text-muted-foreground">{`Примечания · ${snapshot.diagnostics.length}`}</span>}>
            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-xs text-muted-foreground">{snapshot.diagnostics.map((d, i) => <li key={i}>{d}</li>)}</ul>
          </Disclosure>)}
      <footer className="aif-footer">
        <span className="aif-footer-source">
          <Icon name="Clock" className="aif-button-icon" aria-hidden="true" />
          <span>{snapshot.cache?.source === 'saved' ? 'Сохранённые данные' : snapshot.cache?.source === 'memory' ? 'Данные из кэша' : 'Локальный статус'}</span>
          <time dateTime={snapshot.collectedAt}>{new Date(snapshot.collectedAt).toLocaleTimeString()}</time>
        </span>
        {snapshot.cache?.refreshing && <span>Обновляются в фоне…</span>}
        {snapshot.cache?.refreshError && <span>Обновление не удалось. Нажмите ↻ для повторного чтения.</span>}
        {busy && <span>{snapshot.pendingConfirmation || snapshot.pendingQuestions ? 'Действия доступны после ответа пользователя' : 'Действия доступны после завершения работы'}</span>}
      </footer>
    </>}
  </section>;
}

const childStatus: Record<string, { label: string; tone: Tone }> = {
  pending: { label: 'в очереди', tone: 'idle' }, starting: { label: 'запускается', tone: 'live' }, active: { label: 'работает', tone: 'live' },
  stopping: { label: 'останавливается', tone: 'live' }, idle: { label: 'готово', tone: 'done' }, error: { label: 'ошибка', tone: 'error' },
};
const toPicker = (c: Extract<DelegationChoice, { mode: 'bb' }>): PickerValue =>
  ({ providerId: c.providerId, model: c.model, reasoningLevel: (c.reasoning ?? 'medium') as PickerValue['reasoningLevel'], ...(c.tier ? { serviceTier: c.tier as PickerValue['serviceTier'] } : {}) });
const fromPicker = (v: PickerValue): DelegationChoice =>
  ({ mode: 'bb', providerId: v.providerId, model: v.model, ...(v.reasoningLevel ? { reasoning: v.reasoningLevel } : {}), ...(v.serviceTier && v.serviceTier !== 'default' ? { tier: v.serviceTier } : {}) });
// Starting point for the picker; it immediately reconciles to a real model from the live catalog.
const pickerSeed: PickerValue = { providerId: 'codex', model: '', reasoningLevel: 'high' as PickerValue['reasoningLevel'] };

const roleText = {
  implement: { title: 'Код', group: 'Кто пишет код',
    saved: '/aif-implement будет передавать задачи выбранной модели.', self: 'Код снова пишет агент этого чата.',
    shortHint: 'Модель для выполнения задач плана (/aif-implement)',
    note: 'Хранится в .ai-factory.json → phases.implement. /aif-implement отдаёт каждую задачу дочернему треду на этой модели, затем сам проверяет diff и отмечает задачу в плане.' },
  research: { title: 'Разведчик 1', group: 'Кто исследует код',
    saved: 'Разведчики AI Factory будут запускаться дочерними тредами на выбранной модели.', self: 'Разведку снова делают встроенные помощники агента.',
    shortHint: 'Архитектура и затронутые модули',
    note: 'Работает в /aif-plan, /aif-fix, /aif-qa. Разведчик 1 — архитектура и затронутые модули; если навык просит одного разведчика, это он. Хранится в .ai-factory/skill-context/global-skill-context.md. Разведчики идут дочерними тредами параллельно, агент собирает их отчёты.' },
  research2: { title: 'Разведчик 2', group: 'Кто ищет шаблоны',
    saved: 'Разведчик 2 будет работать на выбранной модели.', self: 'Разведчик 2 снова работает как разведчик 1.',
    selfLabel: 'Как разведчик 1', selfBadge: 'как разведчик 1',
    shortHint: 'Шаблоны и соглашения в коде',
    note: 'Ищет шаблоны и соглашения в коде.' },
  research3: { title: 'Разведчик 3', group: 'Кто ищет связи',
    saved: 'Разведчик 3 будет работать на выбранной модели.', self: 'Разведчик 3 снова работает как разведчик 1.',
    selfLabel: 'Как разведчик 1', selfBadge: 'как разведчик 1',
    shortHint: 'Зависимости, связи и дополнительные углы поиска',
    note: 'Ищет зависимости и связи. Разведчик 3 берёт и всех следующих, если навык просит больше трёх.' },
  verify: { title: 'Проверка', group: 'Кто проверяет реализацию',
    saved: '/aif-verify будет запускаться в чистом субтреде на выбранной модели.', self: 'Проверку /aif-verify снова делает агент этого чата.',
    shortHint: 'Независимая проверка полноты по плану (/aif-verify)',
    note: 'Независимая проверка полноты реализации по плану (/aif-verify). Запускается в чистом субтреде в той же рабочей папке (без отдельной копии), затем отчёт и aif-gate-result возвращаются в этот чат. Хранится в .ai-factory/skill-context/aif-verify/SKILL.md.' },
  review: { title: 'Ревью', group: 'Кто делает code review',
    saved: '/aif-review будет запускаться в чистом субтреде на выбранной модели.', self: 'Code review (/aif-review) снова делает агент этого чата.',
    shortHint: 'Независимое code review изменений (/aif-review)',
    note: 'Независимое ревью коммита, ветки, PR или текущих изменений (/aif-review). Работает из кнопок панели и при ручном вводе команды в чате. Запускается в чистом субтреде в той же рабочей папке, затем отчёт и aif-gate-result возвращаются в этот чат. Хранится в .ai-factory/skill-context/aif-review/SKILL.md.' },
} as const satisfies Record<DelegationRole, { title: string; group: string; saved: string; self: string; shortHint: string; note: string; selfLabel?: string; selfBadge?: string }>;

const PARALLEL_HINT = 'Независимые задачи плана идут одновременно в отдельных копиях проекта';
const PLANNER_HINT = 'Модель для составления плана в режиме Handoff';

const toPlannerPicker = (p: NonNullable<Settings['planner']>): PickerValue => ({
  providerId: p.providerId,
  model: p.model,
  reasoningLevel: (p.reasoningLevel ?? 'medium') as PickerValue['reasoningLevel'],
  ...(p.serviceTier ? { serviceTier: p.serviceTier as PickerValue['serviceTier'] } : {}),
});

type SettingsTarget = { threadId?: string; projectId?: string; environmentId?: string; hostId?: string; path?: string; folderId?: string };
const resolveSettingsInput = (threadId?: string, target?: SettingsTarget): SettingsTarget =>
  target ?? (threadId ? { threadId } : {});
const pickerRouting = (environmentId: string | null, hostId?: string | null) =>
  environmentId ? { kind: 'environment' as const, environmentId } : hostId ? { kind: 'host' as const, hostId } : undefined;

function PlannerRow({ threadId, target, environmentId, hostId = null, busy, providerName, showHints = false }: {
  threadId?: string;
  target?: SettingsTarget;
  environmentId: string | null;
  hostId?: string | null;
  busy: boolean;
  providerName: (id: string | null) => string | null;
  showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const scopeInput = resolveSettingsInput(threadId, target);
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffSettings',
    input: { ...scopeInput, scope: 'project' },
  });
  const saved = query.data?.effective.planner ?? null;
  const savedKey = JSON.stringify(saved);
  const [editing, setEditing] = useState(false);
  const [pick, setPick] = useState<PickerValue | null>(saved ? toPlannerPicker(saved) : null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setPick(saved ? toPlannerPicker(saved) : null); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const nextPlanner: Settings['planner'] = pick?.model ? {
    providerId: pick.providerId,
    model: pick.model,
    reasoningLevel: pick.reasoningLevel ?? null,
    ...(pick.serviceTier && pick.serviceTier !== 'default' ? { serviceTier: pick.serviceTier } : {}),
  } : null;
  const dirty = !!nextPlanner && JSON.stringify(nextPlanner) !== savedKey;
  const locked = saving || Boolean(query.data?.locked) || Boolean(query.data?.started);
  const subtitle = query.isLoading && !query.data
    ? 'Загрузка…'
    : query.error
      ? 'Не удалось загрузить'
      : saved
        ? [providerName(saved.providerId), saved.model, saved.reasoningLevel, saved.serviceTier && saved.serviceTier !== 'default' ? saved.serviceTier : null].filter(Boolean).join(' · ')
        : 'Выбрать модель';

  async function save() {
    if (!nextPlanner || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await rpc.call('setHandoffSettings', { ...scopeInput, scope: 'project', patch: { planner: nextPlanner } });
      await query.refetch();
      if (mounted.current) {
        toast.success('Модель планировщика сохранена.');
        setEditing(false);
      }
    } catch (e) {
      if (mounted.current) setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  function cancel() {
    setPick(saved ? toPlannerPicker(saved) : null);
    setSaveError('');
    setEditing(false);
  }

  return <div className="flex min-w-0 flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
    <button type="button" aria-label="Изменить: Планировщик" aria-expanded={editing} disabled={locked || !query.data}
      onClick={() => {
        if (editing) { cancel(); return; }
        if (!pick) setPick(saved ? toPlannerPicker(saved) : pickerSeed);
        setEditing(true);
      }}
      className={cn('flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60')}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <RowHint hint={PLANNER_HINT} showHint={showHints}>
          <span className="w-fit text-sm font-medium leading-snug">Планировщик</span>
        </RowHint>
        <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
        {showHints && <span className="text-[11px] leading-snug text-primary/80">{PLANNER_HINT}</span>}
      </span>
      <Icon name="ChevronRight" className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200', editing && 'rotate-90')} />
    </button>
    {editing && <>
      {pick && <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">Провайдер и модель</span>
        <div className="aif-model-picker">
          <ProviderModelPicker value={pick} onChange={setPick} disabled={locked} align="start"
            routing={pickerRouting(environmentId, hostId)} className="max-w-full" />
        </div>
      </div>}
      {saveError && <Callout tone="error" role="alert">{saveError}</Callout>}
      <div className="flex flex-wrap gap-2">
        <Hint text={busy ? 'Дождитесь, пока агент закончит текущую работу' : 'Сохранить выбор в проекте'}><Button type="button" size="sm" disabled={locked || busy || !dirty} onClick={() => void save()}>{saving ? 'Сохраняю…' : 'Сохранить'}</Button></Hint>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={cancel}>Отменить</Button>
      </div>
    </>}
  </div>;
}

/** One-line role row; the «Этот агент / Другая модель» editor opens on click and saves through setDelegation. */
function ModelChoice({ role, saved, providerName, environmentId, hostId = null, busy, locked: lockedOuter, showHints = false, onSave }: {
  role: DelegationRole; saved: DelegationChoice; providerName: (id: string | null) => string | null; environmentId: string | null; hostId?: string | null; busy: boolean; locked: boolean; showHints?: boolean;
  onSave: (choice: DelegationChoice) => Promise<void>;
}) {
  const text: { title: string; group: string; saved: string; self: string; shortHint: string; note: string; selfLabel?: string; selfBadge?: string } = roleText[role];
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<'self' | 'bb'>(saved.mode);
  const [pick, setPick] = useState<PickerValue | null>(saved.mode === 'bb' ? toPicker(saved) : null);
  const [saving, setSaving] = useState(false);
  const savedKey = JSON.stringify(saved);
  useEffect(() => { setMode(saved.mode); setPick(saved.mode === 'bb' ? toPicker(saved) : null); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const picked: DelegationChoice | null = mode === 'self' ? { mode: 'self' } : pick?.model ? fromPicker(pick) : null;
  const choice: DelegationChoice | null = picked?.mode === 'bb' && role === 'implement' && saved.mode === 'bb' && saved.parallel ? { ...picked, parallel: saved.parallel } : picked;
  const dirty = !!choice && JSON.stringify(choice) !== savedKey;
  const locked = saving || lockedOuter;
  const savedLabel = saved.mode === 'bb' ? [providerName(saved.providerId), saved.model, saved.reasoning, saved.tier && saved.tier !== 'default' ? saved.tier : null].filter(Boolean).join(' · ') : text.selfBadge ?? 'агент этого чата';
  const parallel = saved.mode === 'bb' ? saved.parallel ?? null : null;
  async function save() {
    if (!choice) return;
    setSaving(true);
    try { await onSave(choice); toast.success(choice.mode === 'bb' ? text.saved : text.self); setEditing(false); }
    finally { setSaving(false); }
  }
  function cancel() {
    setMode(saved.mode); setPick(saved.mode === 'bb' ? toPicker(saved) : null); setEditing(false);
  }
  function setParallel(n: number | null) {
    if (saved.mode !== 'bb' || role !== 'implement' || locked || busy || (saved.parallel ?? null) === n) return;
    if (n === null) { const { parallel: _p, ...rest } = saved; void onSave(rest); return; }
    void onSave({ ...saved, parallel: n });
  }
  return <div className="flex min-w-0 flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
    <button type="button" aria-label={`Изменить: ${text.title}`} aria-expanded={editing} disabled={locked}
      onClick={() => (editing ? cancel() : setEditing(true))}
      className={cn('flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60')}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <RowHint hint={text.shortHint} showHint={showHints}>
          <span className="w-fit text-sm font-medium leading-snug">{text.title}</span>
        </RowHint>
        <span className="block truncate text-xs text-muted-foreground">{savedLabel}</span>
        {showHints && text.shortHint && <span className="text-[11px] leading-snug text-primary/80">{text.shortHint}</span>}
      </span>
      <Icon name="ChevronRight" className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200', editing && 'rotate-90')} />
    </button>
    {role === 'implement' && saved.mode === 'bb' && !editing && <div className="flex min-h-10 flex-col justify-center gap-1 pt-1">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <RowHint hint={PARALLEL_HINT} showHint={showHints}>
          <span className="shrink-0 whitespace-nowrap text-sm leading-snug">Параллельно</span>
        </RowHint>
        <SegmentedControl compact value={parallel ?? 1}
          options={[{ value: 1, label: 'Выкл' }, { value: 2, label: '2' }, { value: 3, label: '3' }, { value: 4, label: '4' }]}
          onChange={v => setParallel(v === 1 ? null : v)} ariaLabel="Параллельность" disabled={locked || busy} />
      </div>
      {showHints && <span className="text-[11px] leading-snug text-primary/80">{PARALLEL_HINT}</span>}
    </div>}
    {editing && <>
      <div role="radiogroup" aria-label={text.group} className="grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-0.5">
        {(['self', 'bb'] as const).map(m => <button key={m} type="button" role="radio" aria-checked={mode === m} disabled={locked}
          onClick={() => { setMode(m); if (m === 'bb' && !pick) setPick(pickerSeed); }}
          className={cn('h-8 cursor-pointer rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50',
            mode === m ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}>{m === 'self' ? text.selfLabel ?? 'Этот агент' : 'Другая модель'}</button>)}
      </div>
      {mode === 'bb' && pick && <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">Провайдер и модель</span>
        <div className="aif-model-picker">
          <ProviderModelPicker value={pick} onChange={setPick} disabled={locked} align="start"
            routing={pickerRouting(environmentId, hostId)} className="max-w-full" />
        </div>
      </div>}
      <div className="flex flex-wrap gap-2">
        <Hint text={busy ? 'Дождитесь, пока агент закончит текущую работу' : 'Сохранить выбор в проекте'}><Button type="button" size="sm" disabled={locked || busy || !dirty} onClick={() => void save()}>{saving ? 'Сохраняю…' : 'Сохранить'}</Button></Hint>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={cancel}>Отменить</Button>
      </div>
    </>}
  </div>;
}

const handoffSettingRow = 'flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2 text-sm';

const HANDOFF_CYCLE_KEYS = [
  'planMode', 'control',
  'explore', 'exploreModel', 'grilling',
  'improve', 'improveModel', 'improveLimit', 'peer', 'peerModel',
  'fixLimit', 'fixEscalateAfter', 'fixerModel', 'fixerStrongModel',
  'verifyLimit', 'reviewLimit', 'strict', 'check', 'checkModel', 'coupling', 'tests', 'testsModel', 'security', 'securityModel',
  'git', 'baseBranch', 'createPlanBranch', 'branchPrefix', 'skipPushPrompt',
] as const satisfies readonly (keyof Settings)[];

function formatModelSelection(current: Settings[ModelRole], emptyLabel = 'Выбрать модель'): string {
  if (!current) return emptyLabel;
  const providerLabel = current.providerId === 'codex'
    ? 'Codex'
    : current.providerId === 'claude-code'
      ? 'Claude Code'
      : current.providerId;
  return [
    providerLabel,
    current.model,
    current.reasoningLevel,
    current.serviceTier && current.serviceTier !== 'default' ? current.serviceTier : null,
  ].filter(Boolean).join(' · ');
}

function StageModelRow({
  label,
  value,
  emptyLabel,
  clearable = false,
  hint,
  showHints = false,
  open,
  disabled,
  environmentId,
  hostId = null,
  onToggle,
  onChange,
}: {
  label: string;
  value: Settings[ModelRole];
  emptyLabel?: string;
  clearable?: boolean;
  hint?: string;
  showHints?: boolean;
  open: boolean;
  disabled: boolean;
  environmentId: string | null;
  hostId?: string | null;
  onToggle: () => void;
  onChange: (next: Settings[ModelRole]) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 py-2">
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        disabled={disabled}
        onClick={onToggle}
        className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <RowHint hint={hint} showHint={showHints}>
            <span className="w-fit text-sm font-medium leading-snug">{label}</span>
          </RowHint>
          <span className="block truncate text-xs text-muted-foreground">{formatModelSelection(value, emptyLabel)}</span>
          {showHints && hint && <span className="text-[11px] leading-snug text-primary/80">{hint}</span>}
        </span>
        <Icon name="ChevronRight" className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="flex min-w-0 flex-col gap-1.5 pb-1">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="whitespace-nowrap text-xs text-muted-foreground">Провайдер и модель</span>
            {clearable && value && (
              <button
                type="button"
                disabled={disabled}
                title={emptyLabel ? `Сбросить: ${emptyLabel}` : 'Сбросить по умолчанию'}
                onClick={() => onChange(null)}
                className="shrink-0 whitespace-nowrap cursor-pointer text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50"
              >
                Сбросить
              </button>
            )}
          </div>
          <div className="aif-model-picker">
            <ProviderModelPicker
              className="max-w-full"
              align="start"
              disabled={disabled}
              value={value ? {
                providerId: value.providerId,
                model: value.model,
                reasoningLevel: value.reasoningLevel as PickerValue['reasoningLevel'],
                ...(value.serviceTier ? { serviceTier: value.serviceTier } : {}),
              } : pickerSeed}
              routing={pickerRouting(environmentId, hostId)}
              onChange={pick => onChange({
                providerId: pick.providerId,
                model: pick.model,
                reasoningLevel: pick.reasoningLevel ?? null,
                ...(pick.serviceTier ? { serviceTier: pick.serviceTier } : {}),
              })}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function HandoffSettings({
  threadId,
  target,
  environmentId,
  hostId = null,
  activeMode = 'handoff',
  showHints = false,
}: {
  threadId?: string;
  target?: SettingsTarget;
  environmentId: string | null;
  hostId?: string | null;
  activeMode?: WorkflowMode;
  showHints?: boolean;
}) {
  const [scope, setScope] = useState<Scope>('project');
  const scopeKey = threadId ?? target?.projectId ?? '';
  return <HandoffSettingsForm key={scope + scopeKey} {...{ threadId, target, environmentId, hostId, scope, activeMode, showHints }} setScope={setScope} />;
}

function ResearchControls({value, environmentId, thread = false, change}: {
  value: Research; environmentId: string | null; thread?: boolean; change: (patch: Partial<Research>) => void;
}) {
  const [help, setHelp] = useState(false);
  const [error, setError] = useState('');
  const exploreId = useId();
  const grillingId = useId();
  const current = value.exploreModel;
  return <div className="mt-1.5 flex min-w-0 flex-col divide-y divide-border/70 border-t border-border/70 pt-1">
    <div className="flex min-h-8 min-w-0 items-center justify-between gap-3 py-1">
      <label htmlFor={exploreId} className="cursor-pointer text-xs font-medium text-foreground">
        {thread ? 'Исследование для этого треда' : 'Включить Explore'}
      </label>
      <input
        id={exploreId}
        type="checkbox"
        className="size-4 shrink-0 cursor-pointer rounded accent-primary"
        checked={value.explore}
        onChange={e => change({ explore: e.target.checked })}
      />
    </div>
    {value.explore && <>
      {!thread && <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
        <span className="text-xs text-muted-foreground">Модель исследования</span>
        <div className="aif-model-picker aif-model-picker-inline">
          <ProviderModelPicker
            className="max-w-full"
            align="start"
            value={current ? { providerId: current.providerId, model: current.model, reasoningLevel: current.reasoningLevel as PickerValue['reasoningLevel'], ...(current.serviceTier ? { serviceTier: current.serviceTier } : {}) } : pickerSeed}
            routing={environmentId ? { kind: 'environment', environmentId } : undefined}
            onChange={pick => {
              setError('');
              change({ exploreModel: { providerId: pick.providerId, model: pick.model, reasoningLevel: pick.reasoningLevel ?? null, ...(pick.serviceTier ? { serviceTier: pick.serviceTier } : {}) } });
            }}
          />
        </div>
      </div>}
      {error && <Callout tone="error" role="alert">{error}</Callout>}
      <div className="flex min-w-0 flex-col py-1">
        <div className="flex min-h-7 min-w-0 items-center justify-between gap-3">
          <span className="inline-flex min-w-0 items-center gap-1">
            <label htmlFor={grillingId} className="cursor-pointer text-xs font-medium text-foreground">
              Прожарка (Grilling)
            </label>
            <button
              type="button"
              aria-label="Что такое Grilling?"
              aria-expanded={help}
              onClick={() => setHelp(v => !v)}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <InfoIcon />
            </button>
          </span>
          <input
            id={grillingId}
            type="checkbox"
            className="size-4 shrink-0 cursor-pointer rounded accent-primary"
            checked={value.grilling}
            onChange={e => change({ grilling: e.target.checked })}
          />
        </div>
        {help && (
          <p className="m-0 mt-1 rounded-md bg-muted/60 px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground">
            Исследователь задаёт уточняющие вопросы, разбирает спорные решения и фиксирует ответы для планировщика.
          </p>
        )}
      </div>
    </>}
  </div>;
}

function HandoffSettingsForm({
  threadId,
  target,
  environmentId,
  hostId = null,
  scope,
  setScope,
  activeMode = 'handoff',
  showHints = false,
}: {
  threadId?: string;
  target?: SettingsTarget;
  environmentId: string | null;
  hostId?: string | null;
  scope: Scope;
  setScope: (scope: Scope) => void;
  activeMode?: WorkflowMode;
  showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const scopeInput = resolveSettingsInput(threadId, target);
  const hasThread = Boolean(scopeInput.threadId);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffSettings', input: { ...scopeInput, scope } });
  const [patch, setPatch] = useState<Profile>({});
  const formId = useId();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [editRole, setEditRole] = useState<ModelRole | null>(null);
  const [cycleExpanded, setCycleExpanded] = useState(false);
  const [stagesOpen, setStagesOpen] = useState({ explore: false, improve: false, fix: false, checks: false, git: false });
  const data = query.data;
  const gitInherited = data?.gitInherited ?? true;
  const [gitCustom, setGitCustom] = useState(!gitInherited);
  useEffect(() => {
    setGitCustom(!gitInherited);
  }, [gitInherited]);

  const showCycleBody = activeMode === 'handoff' || cycleExpanded;
  const scopeSelect = showCycleBody ? (
    <select
      aria-label="Уровень настроек"
      className="h-7 max-w-full cursor-pointer rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      value={scope}
      disabled={saving}
      onChange={e => setScope(e.target.value as Scope)}
    >
      <option value="global">Общие</option>
      <option value="project">Проект</option>
      {hasThread && <option value="task">Текущий Run</option>}
    </select>
  ) : undefined;

  if (!data) {
    const loadingBody = <p role="status" className="m-0 text-xs text-muted-foreground">{query.error?.message ?? 'Загрузка настроек…'}</p>;
    return (
      <Section label="Цикл Handoff" title="Цикл Handoff" aside={scopeSelect}>
        {activeMode !== 'handoff' ? (
          <DisclosureRow
            title="Параметры цикла"
            summary={query.error ? 'Не загружено' : 'Загрузка…'}
            hint="Настройки автоматического цикла Handoff"
            showHint={showHints}
            open={cycleExpanded}
            onToggle={() => setCycleExpanded(v => !v)}
          >
            {loadingBody}
          </DisclosureRow>
        ) : loadingBody}
      </Section>
    );
  }

  const s = { ...data.effective, ...patch };
  const change = <K extends keyof Settings>(key: K, value: Settings[K]) => setPatch(current => ({ ...current, [key]: value }));
  const frozen = data.started;
  const clear = (keys: readonly (keyof Settings)[]) => {
    setPatch(current => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.includes(key as keyof Settings))));
  };
  const dirtyKeys = HANDOFF_CYCLE_KEYS.filter(
    key => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(data.effective[key]),
  );

  async function save(keys: readonly (keyof Settings)[]) {
    if (saving || !keys.length) return;
    setSaving(true);
    setError('');
    try {
      await rpc.call('setHandoffSettings', {
        ...scopeInput,
        scope,
        patch: profileSchema.parse(Object.fromEntries(keys.map(key => [key, patch[key]]))),
      });
      await query.refetch();
      clear(keys);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function switchGitToProject() {
    setGitCustom(false);
    clear(GIT_SETTING_KEYS);
    if (!gitInherited) {
      setSaving(true);
      setError('');
      try {
        await rpc.call('setHandoffSettings', {
          ...scopeInput,
          scope,
          patch: {},
          inheritKeys: [...GIT_SETTING_KEYS],
        });
        await query.refetch();
      } catch (e) {
        setGitCustom(!gitInherited);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    }
  }

  const toggleStage = (stage: keyof typeof stagesOpen) => {
    setStagesOpen(prev => ({ ...prev, [stage]: !prev[stage] }));
  };

  const modelRow = (role: ModelRole, customLabel?: string, opts?: { emptyLabel?: string; clearable?: boolean }) => (
    <StageModelRow
      label={customLabel ?? roleNames[role]}
      value={s[role]}
      emptyLabel={opts?.emptyLabel}
      clearable={opts?.clearable}
      hint={roleHelp[role]}
      showHints={showHints}
      open={editRole === role}
      disabled={frozen || saving}
      environmentId={environmentId}
      hostId={hostId}
      onToggle={() => setEditRole(prev => (prev === role ? null : role))}
      onChange={next => {
        setError('');
        change(role, next);
      }}
    />
  );

  const stepperRow = (key: 'improveLimit' | 'verifyLimit' | 'reviewLimit' | 'fixLimit' | 'fixEscalateAfter', label: string, min = 1) => (
    <div className="flex min-h-11 min-w-0 items-center justify-between gap-3 py-2">
      <span className="text-sm font-medium leading-snug">{label}</span>
      <NumberStepper label={label} value={s[key]} min={min} onChange={v => change(key, v)} disabled={frozen || saving} />
    </div>
  );

  const planModeLabel = s.planMode === 'fast' ? 'Lite' : s.planMode === 'ultra' ? 'Max' : 'Full';
  const controlLabel = s.control === 'manual' ? 'По шагам' : 'Авто';
  const gitModeInherited = !gitCustom;
  const gitSourceLabel = scope === 'global' ? 'По умолчанию' : 'Из проекта';
  const gitSourceDetail = scope === 'global'
    ? 'значения по умолчанию'
    : scope === 'task'
      ? 'наследуется от проекта'
      : 'из проекта / .ai-factory/config.yaml';
  const gitSummary = gitModeInherited
    ? (s.git ? `${gitSourceLabel} · ${s.baseBranch}` : `${gitSourceLabel} · выкл`)
    : (s.git ? `Свои · ${s.baseBranch}` : 'Свои · выкл');

  const cycleFormContent = (
    <form
      aria-label="Цикл Handoff"
      onSubmit={event => {
        event.preventDefault();
        if (dirtyKeys.length) void save(dirtyKeys);
      }}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="min-w-0 divide-y divide-border">
        <div className="flex min-h-11 min-w-0 flex-col justify-center gap-1 py-2.5 first:pt-0">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            <RowHint hint="Lite — быстро, Full — с проверками, Max — глубоко" showHint={showHints}>
              <span className="shrink-0 whitespace-nowrap text-sm font-medium leading-snug">Уровень</span>
            </RowHint>
            <SegmentedControl
              compact
              translate="no"
              value={s.planMode}
              options={[{ value: 'fast', label: 'Lite' }, { value: 'full', label: 'Full' }, { value: 'ultra', label: 'Max' }]}
              onChange={v => change('planMode', v)}
              ariaLabel="Уровень плана"
              disabled={data.locked || saving}
            />
          </div>
          {showHints && <span className="text-[11px] leading-snug text-primary/80">Lite — быстро, Full — с проверками, Max — глубоко</span>}
        </div>

        <div className="flex min-h-11 min-w-0 flex-col justify-center gap-1 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            <RowHint hint="Авто — ведёт цикл сам, По шагам — ждёт подтверждения" showHint={showHints}>
              <span className="shrink-0 whitespace-nowrap text-sm font-medium leading-snug">Управление</span>
            </RowHint>
            <SegmentedControl
              compact
              value={s.control}
              options={[{ value: 'automatic', label: 'Авто' }, { value: 'manual', label: 'По шагам' }]}
              onChange={v => change('control', v)}
              ariaLabel="Управление"
              disabled={frozen || saving}
            />
          </div>
          {showHints && <span className="text-[11px] leading-snug text-primary/80">Авто — ведёт цикл сам, По шагам — ждёт подтверждения</span>}
        </div>

        <DisclosureRow
          title="Explore"
          summary={s.explore ? (s.grilling ? 'Вкл · Прожарка' : 'Вкл') : 'Выкл'}
          summaryAccent={s.explore}
          hint="Изучает код и уточняет требования до плана"
          showHint={showHints}
          open={stagesOpen.explore}
          onToggle={() => toggleStage('explore')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            <FlagToggleRow
              id={formId + 'explore'}
              label="Включить этап исследования"
              checked={s.explore}
              disabled={frozen || saving}
              onChange={v => change('explore', v)}
            />
            {s.explore && (
              <>
                {modelRow('exploreModel', 'Модель исследования')}
                <FlagToggleRow
                  id={formId + 'grilling'}
                  label="Прожарка требований (Grilling)"
                  description="Исследователь задаёт уточняющие вопросы до составления плана"
                  checked={s.grilling}
                  disabled={frozen || saving}
                  onChange={v => change('grilling', v)}
                />
              </>
            )}
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Improve"
          summary={s.improve ? (s.peer ? `Вкл · ${s.improveLimit} · +peer` : `Вкл · ${s.improveLimit}`) : 'Выкл'}
          summaryAccent={s.improve}
          hint="Ищет пробелы и усиливает план до реализации"
          showHint={showHints}
          open={stagesOpen.improve}
          onToggle={() => toggleStage('improve')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            <FlagToggleRow
              id={formId + 'improve'}
              label="Включить Improve"
              description="После планирования агент ищет пробелы и уточняет план"
              checked={s.improve}
              disabled={frozen || saving}
              onChange={v => change('improve', v)}
            />
            {s.improve && (
              <>
                {modelRow('improveModel')}
                {stepperRow('improveLimit', 'Круги Improve')}
                <FlagToggleRow
                  id={formId + 'peer'}
                  label="Независимая проверка (+peer)"
                  description="Отдельный рецензент оценивает предложения Improve"
                  checked={s.peer}
                  disabled={frozen || saving}
                  onChange={v => change('peer', v)}
                />
                {s.peer && modelRow('peerModel')}
              </>
            )}
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Исправления"
          summary={s.fixLimit === 0
            ? 'Выкл'
            : s.fixerStrongModel
              ? `до ${s.fixLimit} · L1→L2 (${s.fixEscalateAfter})`
              : `до ${s.fixLimit} · L1`}
          hint="Автоисправление провалившихся проверок (L1 → L2)"
          showHint={showHints}
          open={stagesOpen.fix}
          onToggle={() => toggleStage('fix')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            {stepperRow('fixLimit', 'Повторы исправлений', 0)}
            {stepperRow('fixEscalateAfter', 'Попыток L1 до L2', 0)}
            <p className="m-0 py-2 text-xs text-muted-foreground">
              {s.fixLimit === 0
                ? 'Авто-фикс локальных проверок задач отключён (сразу пауза). Лестница L1 → L2 всё равно применяется при доработках Verify/Review.'
                : s.fixEscalateAfter === 0
                  ? `Все ${s.fixLimit} авто-исправлений идут сразу на Фиксер L2 (если выбран) через /aif-fix --fix-now.`
                  : s.fixEscalateAfter >= s.fixLimit
                    ? `Все ${s.fixLimit} авто-исправлений идут на Фиксер L1; в Verify/Review эскалация на L2 после ${s.fixEscalateAfter}-го раунда.`
                    : `Попытки 1–${s.fixEscalateAfter} → Фиксер L1, попытки ${s.fixEscalateAfter + 1}–${s.fixLimit} → Фиксер L2. Та же эскалация работает в Verify/Review.`}
            </p>
            {modelRow('fixerModel', undefined, { emptyLabel: 'Как Кодер', clearable: true })}
            {modelRow('fixerStrongModel', undefined, { emptyLabel: 'Не задан (использует L1 / Кодер)', clearable: true })}
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Проверки"
          summary={`${s.verifyLimit} / ${s.reviewLimit} · ${s.strict ? 'strict' : data.inheritedVerify}`}
          hint="Круги Verify/Review и флаги строгости"
          showHint={showHints}
          open={stagesOpen.checks}
          onToggle={() => toggleStage('checks')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            {stepperRow('verifyLimit', 'Круги Verify')}
            {stepperRow('reviewLimit', 'Круги Review')}
            <FlagToggleRow
              id={formId + 'strict'}
              label="Строгая верификация (--strict)"
              description="Останавливает цикл при любом предупреждении и непроверенном шаге"
              checked={s.strict}
              disabled={frozen || saving}
              onChange={v => change('strict', v)}
            />
            <FlagToggleRow
              id={formId + 'check'}
              label="Перепроверять замечания (+check)"
              description="Дополнительный проход отсеивает ложные срабатывания после ревью"
              checked={s.check}
              disabled={frozen || saving}
              onChange={v => change('check', v)}
            />
            {s.check && modelRow('checkModel')}
            <FlagToggleRow
              id={formId + 'coupling'}
              label="Связи между модулями (+coupling)"
              description="Ищет лишние зависимости и нарушения слоёв архитектуры"
              checked={s.coupling}
              disabled={frozen || saving}
              onChange={v => change('coupling', v)}
            />
            <FlagToggleRow
              id={formId + 'tests'}
              label="Проверять качество тестов"
              description="Отдельный рецензент оценивает пользу и полноту тестов"
              checked={s.tests}
              disabled={frozen || saving}
              onChange={v => change('tests', v)}
            />
            {s.tests && modelRow('testsModel')}
            <FlagToggleRow
              id={formId + 'security'}
              label="Проверять безопасность"
              description="Аудитор проверяет изменения на риски безопасности"
              checked={s.security}
              disabled={frozen || saving}
              onChange={v => change('security', v)}
            />
            {s.security && modelRow('securityModel')}
            {!s.strict && (
              <p className="m-0 py-2 text-xs text-muted-foreground">
                Режим Verify наследуется из проекта · {data.inheritedVerify}
              </p>
            )}
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Git"
          summary={gitSummary}
          hint="Ветка и правила коммитов (по умолчанию из config.yaml)"
          showHint={showHints}
          open={stagesOpen.git}
          onToggle={() => toggleStage('git')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            <div className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 py-2">
              <span className="shrink-0 whitespace-nowrap text-sm font-medium leading-snug">Параметры Git</span>
              <SegmentedControl
                compact
                value={gitCustom ? 'custom' : 'project'}
                options={[{ value: 'project', label: gitSourceLabel }, { value: 'custom', label: 'Свои' }]}
                onChange={v => {
                  if (v === 'custom') setGitCustom(true);
                  else void switchGitToProject();
                }}
                ariaLabel="Источник настроек Git"
                disabled={frozen || saving}
              />
            </div>
            {gitModeInherited ? (
              <p className="m-0 py-2 text-xs text-muted-foreground">
                {s.git
                  ? `Базовая ветка ${s.baseBranch} · ${s.createPlanBranch ? 'отдельная ветка для плана' : 'текущая ветка'} · ${s.skipPushPrompt ? 'без запроса push' : 'запрос push'} (${gitSourceDetail})`
                  : `Git отключён (${gitSourceDetail})`}
              </p>
            ) : (
              <>
                <FlagToggleRow
                  id={formId + 'git'}
                  label="Включить Git"
                  description="Использовать Git для веток и сравнения изменений"
                  checked={s.git}
                  disabled={frozen || saving}
                  onChange={v => change('git', v)}
                />
                {s.git && (
                  <>
                    <label className={handoffSettingRow}>
                      <span>Базовая ветка</span>
                      <Input
                        className="h-8 w-32 max-w-full"
                        required
                        disabled={frozen || saving}
                        value={s.baseBranch}
                        onChange={e => change('baseBranch', e.target.value)}
                      />
                    </label>
                    <FlagToggleRow
                      id={formId + 'createPlanBranch'}
                      label="Создавать ветку для плана"
                      description="Создавать отдельную ветку при планировании"
                      checked={s.createPlanBranch}
                      disabled={frozen || saving}
                      onChange={v => change('createPlanBranch', v)}
                    />
                    <label className={handoffSettingRow}>
                      <span>Префикс ветки</span>
                      <Input
                        className="h-8 w-32 max-w-full"
                        disabled={frozen || saving}
                        value={s.branchPrefix}
                        onChange={e => change('branchPrefix', e.target.value)}
                      />
                    </label>
                    <FlagToggleRow
                      id={formId + 'skipPushPrompt'}
                      label="Пропускать предложение push после коммита"
                      description="Не предлагать отправку локального коммита в удалённый репозиторий"
                      checked={s.skipPushPrompt}
                      disabled={frozen || saving}
                      onChange={v => change('skipPushPrompt', v)}
                    />
                  </>
                )}
              </>
            )}
          </div>
        </DisclosureRow>
      </div>

      {dirtyKeys.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="submit" disabled={saving || data.locked}>Сохранить</Button>
          <Button
            size="sm"
            type="button"
            variant="outline"
            disabled={saving}
            onClick={() => {
              setPatch({});
              setGitCustom(!gitInherited);
              setError('');
            }}
          >
            Отменить
          </Button>
        </div>
      )}

      {data.issues.map(issue => <Callout role="status" key={issue}>{issue}</Callout>)}
      {error && <Callout role="alert" tone="error">{error}</Callout>}
    </form>
  );

  return (
    <Section label="Цикл Handoff" title="Цикл Handoff" aside={scopeSelect}>
      {activeMode !== 'handoff' ? (
        <DisclosureRow
          title="Параметры цикла"
          summary={`${planModeLabel} · ${controlLabel} · ${s.git ? s.baseBranch : 'без Git'}`}
          hint="Настройки автоматического цикла Handoff"
          showHint={showHints}
          open={cycleExpanded}
          onToggle={() => setCycleExpanded(v => !v)}
        >
          {cycleFormContent}
        </DisclosureRow>
      ) : cycleFormContent}
    </Section>
  );
}
const roleHelp: Record<ModelRole, string> = {
  planner: 'Составляет план по задаче и результатам исследования.', coder: 'Выполняет задачи из утверждённого плана.',
  exploreModel: 'Уточняет задачу перед планированием.', improveModel: 'Ищет пробелы в плане и предлагает улучшения.',
  peerModel: 'Независимо проверяет предложенные улучшения.', verifier: 'Сверяет результат реализации с планом и проверками.',
  reviewer: 'Ищет ошибки и регрессии в изменённом коде.', checkModel: 'Перепроверяет замечания ревью по коду.',
  testsModel: 'Проверяет, нужны ли тесты и проверяют ли они требуемое поведение.', securityModel: 'Проверяет изменения на риски безопасности.',
  fixerModel: 'Исправляет первые провалы проверок задач и Verify/Review (по умолчанию — модель Кодера).',
  fixerStrongModel: 'Усиленная модель для эскалации повторных провалов после исчерпания попыток L1.',
};

function useDelegationView(target: string | SettingsTarget, notifyToast = false) {
  const input: SettingsTarget = typeof target === 'string' ? { threadId: target } : target;
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'delegation', input, enabled: !!(input.threadId || input.projectId) });
  // A write answers with the new view at once; the tagged read replaces it when it lands.
  const [written, setView] = useState<DelegationView | null>(null);
  const [actionError, setError] = useState('');
  const [applied, setApplied] = useState<string | null>(null);
  const appliedRef = useRef<string | null>(null);
  useEffect(() => { setView(null); }, [query.data]);
  useEffect(() => {
    if (!notifyToast) return;
    const next = query.data?.appliedDefaults;
    if (!next || appliedRef.current === next) return;
    appliedRef.current = next;
    setApplied(next);
    toast.success(next);
  }, [notifyToast, query.data?.appliedDefaults]);
  const view = written ?? query.data ?? null;
  const error = actionError || (query.error ? query.error.message : '');
  return { view, setView, error, setError, load: query.refetch, applied };
}

function DelegationSection({ threadId, target, environmentId, hostId = null, busy, showPlanner = false, showHints = false }: {
  threadId?: string; target?: SettingsTarget; environmentId: string | null; hostId?: string | null; busy: boolean; showPlanner?: boolean; showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const scopeInput = resolveSettingsInput(threadId, target);
  const { view, setView, error, setError, applied } = useDelegationView(scopeInput, true);
  const [scoutsOpen, setScoutsOpen] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return <Section label="Исполнители" title="Исполнители">
    {error ? <p className="m-0 text-xs text-muted-foreground">Настройка недоступна: {error}</p> : <div className="h-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none" aria-hidden="true" />}
  </Section>;
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  const save = (role: DelegationRole) => async (choice: DelegationChoice) => {
    setError('');
    try {
      const next = await rpc.call('setDelegation', { ...scopeInput, choice, role });
      if (mounted.current) setView(next);
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); throw e; }
  };
  const changeDefaults = async (action: 'from-project' | 'apply' | 'clear') => {
    setError('');
    try {
      const next = await rpc.call('setDelegationDefaults', { ...scopeInput, action });
      if (mounted.current) setView(next);
      toast.success(action === 'from-project' ? 'Умолчания взяты из этого проекта' : action === 'apply' ? 'Умолчания применены к этому проекту' : 'Умолчания очищены');
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
  };
  const scoutBbCount = [view.research, view.research2, view.research3].filter(c => c.mode === 'bb').length;
  const scoutSummary = scoutBbCount === 0
    ? 'агент этого чата'
    : scoutBbCount === 1
      ? '1 модель'
      : `${scoutBbCount} модели`;
  return <Section label="Исполнители" title="Исполнители">
    {applied && <Callout role="status">{applied}</Callout>}
    {view.foreign && <Callout>phases.implement в .ai-factory.json настроен на агента «{view.foreign}». Панель его не меняет.</Callout>}
    {view.error && <Callout tone="error">{view.error}</Callout>}
    <div className="flex min-w-0 flex-col divide-y divide-border">
      {showPlanner && <PlannerRow target={scopeInput} environmentId={environmentId} hostId={hostId} busy={busy} providerName={providerName} showHints={showHints} />}
      <ModelChoice role="implement" saved={view.choice} providerName={providerName} environmentId={environmentId} hostId={hostId} busy={busy} locked={!!view.foreign} showHints={showHints} onSave={save('implement')} />
      <DisclosureRow title="Разведчики" summary={scoutSummary} hint="Модели для веб- и код-разведки (/aif-plan, /aif-scout)" showHint={showHints} open={scoutsOpen} onToggle={() => setScoutsOpen(v => !v)}>
        <div className="flex min-w-0 flex-col divide-y divide-border">
          <ModelChoice role="research" saved={view.research} providerName={providerName} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('research')} />
          <ModelChoice role="research2" saved={view.research2} providerName={providerName} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('research2')} />
          <ModelChoice role="research3" saved={view.research3} providerName={providerName} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('research3')} />
        </div>
      </DisclosureRow>
      <ModelChoice role="verify" saved={view.verify} providerName={providerName} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('verify')} />
      <ModelChoice role="review" saved={view.review} providerName={providerName} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('review')} />
      <DefaultsSection view={view} busy={busy} showHints={showHints} onChange={changeDefaults} />
    </div>
    {error && <Callout tone="error" role="status">{error}</Callout>}
  </Section>;
}

type DefaultsAction = 'from-project' | 'apply' | 'clear';

/** Plugin-wide default executor models for new AI Factory projects; the owner picks them from a real project's settings. */
function DefaultsSection({ view, busy, showHints = false, onChange }: { view: DelegationView; busy: boolean; showHints?: boolean; onChange: (action: DefaultsAction) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  const label = (role: DelegationRole) => {
    const choice = view.defaults?.[role];
    if (!choice) return '';
    return choice.mode === 'bb' ? [providerName(choice.providerId), choice.model, choice.reasoning, choice.tier && choice.tier !== 'default' ? choice.tier : null].filter(Boolean).join(' · ') : (roleText[role] as { selfBadge?: string }).selfBadge ?? 'агент этого чата';
  };
  async function act(action: DefaultsAction) {
    if (pending || busy) return;
    setPending(true);
    try { await onChange(action); } finally { setPending(false); }
  }
  return <DisclosureRow title="По умолчанию" summary={view.defaults ? 'Заданы' : 'Не заданы'} summaryAccent={!!view.defaults}
    hint="Модели по умолчанию для новых проектов" showHint={showHints} open={open} onToggle={() => setOpen(v => !v)}>
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-muted-foreground">Применяются один раз в проекте с AI Factory, где у всех ролей «Этот агент». Дальше проект живёт своей настройкой.</p>
      {view.defaults && <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
        {(Object.keys(roleText) as DelegationRole[]).map(role => <li key={role}>{roleText[role].title} — {label(role)}</li>)}
      </ul>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={pending || busy} onClick={() => void act('from-project')}>Взять из этого проекта</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending || busy || !view.defaults} onClick={() => void act('apply')}>Применить к этому проекту</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending || busy || !view.defaults} onClick={() => void act('clear')}>Очистить</Button>
      </div>
    </div>
  </DisclosureRow>;
}

function useChipScoringView() {
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'chipScoring', input: {} });
  const [written, setView] = useState<ChipScoringView | null>(null);
  const [actionError, setError] = useState('');
  useEffect(() => { setView(null); }, [query.data]);
  const view = written ?? query.data ?? null;
  const error = actionError || (query.error ? query.error.message : '');
  return { view, setView, error, setError };
}

const CHIP_SCORING_HELP = 'Для расчёта процентов плагин отправляет выбранному сервису ответ агента и доступные команды. При подборе дополнительных кнопок сервис также получает недавнюю переписку и сведения о плане. Сообщения могут содержать пути и код проекта.';
const scoringField = 'h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring';

/** Plugin-wide scoring configuration. Saved credentials are never returned to the tab. */
function ChipScoringRow({ showHints = false }: { showHints?: boolean }) {
  const [open, setOpen] = useState(false);
  const scoring = useChipScoringView();
  const summary = scoring.view ? (scoring.view.enabled ? 'Вкл' : 'Выкл') : (scoring.error ? 'Ошибка' : '…');
  return (
    <DisclosureRow
      title="Оценка кнопок"
      summary={summary}
      summaryAccent={Boolean(scoring.view?.enabled)}
      hint="Проценты вероятности на кнопках-подсказках"
      showHint={showHints}
      open={open}
      onToggle={() => setOpen(v => !v)}
    >
      <div role="region" aria-label="Оценка кнопок">
        <ChipScoringContent state={scoring} />
      </div>
    </DisclosureRow>
  );
}

function ChipScoringContent({ state }: { state: ReturnType<typeof useChipScoringView> }) {
  const rpc = useRpc<typeof rpcContract>();
  const { view, setView, error, setError } = state;
  const [help, setHelp] = useState(false);
  const [writing, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const saving = writing || checking;
  const [manualKey, setManualKey] = useState('');
  const [draft, setDraft] = useState<{ endpoint: string; model: string; key: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return error
    ? <p className="m-0 text-xs text-muted-foreground">Настройка недоступна: {error}</p>
    : <div className="h-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none" aria-hidden="true" />;
  const source = view.catalogAvailable ? view.source : 'manual';
  const lastRequestAt = view.lastRequestAt ?? (view.lastError ? null : view.lastScoredAt);
  const check = async () => {
    setChecking(true); setError('');
    try {
      const next = await rpc.call('checkChipScoring', {});
      if (mounted.current) setView(next);
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (mounted.current) setChecking(false); }
  };
  const save = async (input: ChipScoringInput) => {
    if (saving) return false;
    setSaving(true); setError('');
    try {
      const next = await rpc.call('setChipScoring', input);
      if (mounted.current) setView(next);
      return true;
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); return false; }
    finally { if (mounted.current) setSaving(false); }
  };
  const radioClass = (on: boolean) => cn('h-8 cursor-pointer rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50',
    on ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground');
  return <>
    <div className="flex min-w-0 flex-col divide-y divide-border">
      <div className="flex min-h-11 flex-col justify-center gap-1 py-2.5 first:pt-0">
        <div className="flex items-center gap-2">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-sm font-medium">{view.connection ? 'System One' : 'Gemini Decisions'}<HelpMark label="Что отправляется для оценки" open={help} onToggle={() => setHelp(!help)} /></span>
            <span className="text-xs text-muted-foreground">Проценты вероятности на кнопках-подсказках</span>
          </span>
          <Button type="button" size="sm" variant={view.enabled ? 'default' : 'outline'} aria-pressed={view.enabled} disabled={saving || !!draft}
            onClick={() => void save({ enabled: !view.enabled })}>{view.enabled ? 'Вкл' : 'Выкл'}</Button>
        </div>
        {help && <p className="m-0 text-xs text-muted-foreground">{CHIP_SCORING_HELP}</p>}
      </div>
      {view.enabled && <label className="flex items-start gap-2 py-2.5 text-sm">
        <input type="checkbox" className="mt-1" checked={view.suggestFromContext} disabled={saving || !!draft}
          onChange={e => void save({ suggestFromContext: e.target.checked })} />
        <span>Предлагать кнопки из контекста
          <span className="block text-xs text-muted-foreground">Сервис получает недавние сообщения, сведения о плане и варианты установленных команд. Подбирает до двух дополнительных кнопок, затем оценивает весь список.</span>
        </span>
      </label>}
      <div className="flex flex-col items-start gap-2 py-2.5">
        {view.connection && <div className="break-all text-xs text-muted-foreground">{view.connection.model}<br />{view.connection.endpoint}</div>}
        {draft ? <form className="grid w-full gap-2 text-xs" onSubmit={async e => {
          e.preventDefault();
          const connection = { endpoint: draft.endpoint.trim(), model: draft.model.trim() };
          if (await save({ connection, enabled: true, ...(draft.key.trim() ? { customKey: draft.key.trim() } : {}) })) setDraft(null);
        }}>
          <label>Полный URL System One<input type="url" required placeholder="https://example.org/v1/systemone" value={draft.endpoint}
            className={scoringField} disabled={saving} onChange={e => setDraft({ ...draft, endpoint: e.target.value })} /></label>
          <label>ID модели<input required value={draft.model} className={scoringField} disabled={saving} onChange={e => setDraft({ ...draft, model: e.target.value })} /></label>
          <label>Ключ API System One<input type="password" autoComplete="off" value={draft.key} className={scoringField} disabled={saving}
            placeholder={view.connection?.endpoint === draft.endpoint.trim() && view.manualKeySet ? 'Ключ сохранён' : ''}
            required={view.connection?.endpoint !== draft.endpoint.trim() || !view.manualKeySet}
            onChange={e => setDraft({ ...draft, key: e.target.value })} /></label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={saving}>{view.enabled ? 'Сохранить подключение' : 'Сохранить и включить'}</Button>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setDraft(null)}>Отмена</Button>
          </div>
        </form> : <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={saving || (!view.connection && view.enabled && source === 'manual' && !!manualKey.trim())} onClick={() => void check()}>
            {checking ? 'Проверяю…' : 'Проверить'}</Button>
          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() =>
            setDraft({ endpoint: view.connection?.endpoint ?? '', model: view.connection?.model ?? '', key: '' })}>
            {view.connection ? 'Изменить подключение' : 'Свой API (System One)'}</Button>
          {view.connection && <Button type="button" size="sm" variant="outline" disabled={saving}
            onClick={() => void save({ connection: null, enabled: false })}>Отключить свой API</Button>}
        </div>}
      </div>
      {view.enabled && !view.connection && !draft && <>
        {view.catalogAvailable && <div className="py-2.5">
          <div role="radiogroup" aria-label="Источник ключа" className="grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-0.5">
            {(['catalog', 'manual'] as const).map(s => <button key={s} type="button" role="radio" aria-checked={source === s} disabled={saving}
              onClick={() => void save({ source: s })} className={radioClass(source === s)}>{s === 'catalog' ? 'Из Env Catalog' : 'Ввести вручную'}</button>)}
          </div>
        </div>}
        {source === 'catalog' ? <div className="py-2.5">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Ключ из Env Catalog
            <select aria-label="Ключ из Env Catalog" value={view.catalogName ?? ''} disabled={saving}
              onChange={e => void save({ catalogName: e.target.value || null })}
              className="h-9 w-full cursor-pointer rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring">
              <option value="">Выберите ключ</option>
              {view.catalogNames.map(n => <option key={n} value={n}>{n}</option>)}
            </select></label>
        </div> : <div className="flex flex-col gap-2 py-2.5">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Ключ Gemini API
            <input type="password" autoComplete="off" value={manualKey} disabled={saving}
              onChange={e => setManualKey(e.target.value)}
              className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring" /></label>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={saving || !manualKey.trim()}
              onClick={async () => { if (await save({ manualKey, ...(view.source !== source ? { source } : {}) })) setManualKey(''); }}>Сохранить</Button>
            {view.manualKeySet && <Button type="button" size="sm" variant="outline" disabled={saving}
              onClick={() => void save({ manualKey: null })}>Удалить ключ</Button>}
          </div>
        </div>}
      </>}
      {!draft && <div className="flex flex-col gap-1 py-2 text-xs text-muted-foreground" role="status" aria-live="polite">
        {view.enabled && (view.connection || source === 'manual') && view.manualKeySet && <span>Ключ задан</span>}
        {typeof lastRequestAt === 'number' && <span>Последний запрос · {new Date(lastRequestAt).toLocaleString('ru-RU')}</span>}
        {view.lastError ? <Callout tone="error">{view.lastError}</Callout>
          : lastRequestAt ? <span>Оценки кнопок получены</span> : <span>Запросов ещё не было</span>}
      </div>}
    </div>
    {error && <Callout tone="error" role="status">{error}</Callout>}
  </>;
}

const RECENT_DONE_WORKERS = 5;
const RUNNING_CHILD_STATUSES = new Set(['pending', 'starting', 'active', 'stopping']);

function activeWorkersLabel(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} активна`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} активны`;
  return `${n} активных`;
}

function WorkingSection({ threadId, compactInline = false }: { threadId: string; compactInline?: boolean }) {
  const navigate = useBbNavigate();
  const { view } = useDelegationView(threadId);
  const surface = useSurface();
  const [doneOpen, setDoneOpen] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  if (!view || view.children.length === 0) return null;
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  const activeChildren = view.children.filter(c => c.status !== 'idle');
  const runningCount = activeChildren.filter(c => RUNNING_CHILD_STATUSES.has(c.status)).length;
  const errorCount = activeChildren.filter(c => c.status === 'error').length;
  const doneChildren = view.children
    .filter(c => c.status === 'idle')
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  const visibleDone = showAllDone ? doneChildren : doneChildren.slice(0, RECENT_DONE_WORKERS);
  const remainingDone = doneChildren.length - visibleDone.length;

  const renderRow = (c: DelegationView['children'][number], muted = false) => {
    const st = childStatus[c.status] ?? { label: c.status, tone: 'idle' as const };
    const meta = [providerName(c.providerId), c.execution && [c.execution.model, c.execution.reasoning].filter(Boolean).join(' · '), st.label].filter(Boolean).join(' · ');
    return <li key={c.id} className={cn('grid min-h-10 grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-2.5 py-2 first:pt-0.5 last:pb-0.5', !compactInline && surface === 'card' && 'px-3')}>
      <StatusDot tone={st.tone} />
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn('truncate text-[13px] leading-snug', muted ? 'font-normal text-foreground/80' : 'font-medium text-foreground')}>{c.title || 'Без названия'}</span>
          {c.worktree && <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px] font-normal whitespace-nowrap">отдельная копия</Badge>}
        </span>
        <span className="block truncate text-[11px] text-muted-foreground" title="Модель, с которой BB запустил ход. Подмену провайдером BB видит только у Claude Code">
          {meta}
        </span>
        {c.fallback && <span className="block text-xs text-amber-600 dark:text-amber-400">⚠ Подмена: {c.fallback.from} → {c.fallback.to} ({c.fallback.reason === 'refusal' ? 'отказ модели' : 'провайдер'})</span>}
        {c.mismatch && <span className="block text-xs text-amber-600 dark:text-amber-400">⚠ {c.mismatch}</span>}
      </span>
      <Hint text="Открыть тред" direct>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Открыть: ${c.title || 'Без названия'}`}
          className="size-7 shrink-0 p-0 text-muted-foreground hover:text-foreground"
          onClick={() => navigate.toThread(c.id, { split: true })}
        >
          <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
        </Button>
      </Hint>
    </li>;
  };

  const content = (
    <div className="flex min-w-0 flex-col gap-1.5">
      {activeChildren.length > 0 && (
        <ul className={cn('m-0 flex list-none flex-col divide-y divide-border p-0', !compactInline && surface === 'card' && 'rounded-md border border-border')}>
          {activeChildren.map(c => renderRow(c, false))}
        </ul>
      )}
      {doneChildren.length > 0 && (
        <div className={cn('min-w-0', activeChildren.length > 0 && 'border-t border-border pt-1.5')}>
          <button
            type="button"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen(v => !v)}
            className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md py-1 text-left text-xs outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
              <Icon name="ChevronRight" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', doneOpen && 'rotate-90')} aria-hidden="true" />
              <span className="truncate">Завершённые задачи</span>
            </span>
            <span className="shrink-0 whitespace-nowrap font-medium text-primary tabular-nums">
              {doneChildren.length > RECENT_DONE_WORKERS
                ? (doneOpen ? (showAllDone ? `все ${doneChildren.length}` : `последние ${RECENT_DONE_WORKERS} из ${doneChildren.length}`) : `${doneChildren.length} · последние ${RECENT_DONE_WORKERS}`)
                : `${doneChildren.length}`}
            </span>
          </button>
          {doneOpen && (
            <div className="mt-1 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-1">
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {visibleDone.map(c => renderRow(c, true))}
              </ul>
              {doneChildren.length > RECENT_DONE_WORKERS && (
                <div className="mt-1 border-t border-border pt-1.5 pb-0.5 text-center">
                  <button
                    type="button"
                    onClick={() => setShowAllDone(v => !v)}
                    className="cursor-pointer text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {remainingDone > 0 ? `Показать ещё ${remainingDone}` : `Свернуть до последних ${RECENT_DONE_WORKERS}`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const aside = runningCount > 0
    ? <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary tabular-nums">{activeWorkersLabel(runningCount)}</span>
    : errorCount > 0
      ? <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-semibold text-destructive tabular-nums">{`${errorCount} с ошибкой`}</span>
      : <span className="text-[11px] text-muted-foreground">активных нет</span>;

  if (compactInline) {
    return <section aria-label="В работе" className="border-t border-border px-3 py-2.5 @md/aif:px-3.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="m-0 text-xs font-medium text-muted-foreground">В работе</h3>
        {aside}
      </div>
      {content}
    </section>;
  }
  return <Section label="В работе" title="В работе" aside={aside}>{content}</Section>;
}

/** Quick toggle on Navigation for configured independent checker roles (/aif-verify, /aif-review); flips only the server flag without clearing the saved model. */
function CheckerToggleSection({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const { view, setView, error, setError } = useDelegationView(threadId);
  const [savingRole, setSavingRole] = useState<CheckerRole | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return null;
  const activeRoles = CHECKER_ROLES.filter(role => view[role].mode === 'bb');
  if (activeRoles.length === 0) return null;
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  async function toggle(role: CheckerRole, enabled: boolean) {
    if (savingRole) return;
    setSavingRole(role);
    setError('');
    try {
      const next = await rpc.call('setCheckerEnabled', { threadId, role, enabled });
      if (mounted.current) setView(next);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setSavingRole(null);
    }
  }
  return <Section label="Независимые проверки" title="Независимые проверки">
    <div className="flex min-w-0 flex-col divide-y divide-border">
      {activeRoles.map(role => {
        const c = view[role];
        if (c.mode !== 'bb') return null;
        const on = view.checkersEnabled[role];
        const modelLabel = [providerName(c.providerId), c.model, c.reasoning].filter(Boolean).join(' · ');
        return <div key={role} className="flex min-h-11 items-center gap-2 py-2 first:pt-0 last:pb-0">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-sm font-medium">{roleText[role].title}</span>
            <span className={cn('block truncate text-xs text-muted-foreground', !on && 'opacity-60')}>{modelLabel}</span>
          </span>
          <button
            type="button"
            aria-pressed={on}
            aria-label={`Делегирование: ${roleText[role].title}`}
            disabled={savingRole !== null}
            onClick={() => void toggle(role, !on)}
            className={cn(
              'relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
              on ? 'bg-primary' : 'bg-muted-foreground/30',
            )}
          >
            <span className="sr-only">{on ? 'Вкл' : 'Выкл'}</span>
            <span
              aria-hidden="true"
              className={cn(
                'block size-[18px] rounded-full bg-background shadow-xs transition-transform',
                on ? 'translate-x-4' : 'translate-x-0',
              )}
            />
          </button>
        </div>;
      })}
    </div>
    {error && <Callout tone="error" role="status">{error}</Callout>}
  </Section>;
}

/** Optional AI Factory commands that are not part of readiness: docs, roadmap, rules, build, docker, archive. */
function ToolsSection({ actions, renderAction, embedded = false }: { actions: Action[]; renderAction: (action: Action) => ReactNode; embedded?: boolean }) {
  const [help, setHelp] = useState<string | null>(null);
  if (!actions.length) return null;
  const body = <>
    <p className="m-0 text-xs text-muted-foreground">По необходимости, в любом порядке. Кнопка отправляет команду в этот чат.</p>
    <ul className="m-0 flex list-none flex-col gap-2 p-0">{actions.map(a => <li key={a.id} className="flex flex-col gap-1">
      <span className="flex items-center">{renderAction(a)}<HelpMark label={`Что делает «${a.label}»`} open={help === a.id} onToggle={() => setHelp(help === a.id ? null : a.id)} /></span>
      {help === a.id && <p className="m-0 rounded-md bg-muted px-3 py-2 text-xs">{toolHelp[a.id]}</p>}
    </li>)}</ul>
  </>;
  if (embedded) {
    return (
      <div className="aif-tools flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Другие команды</span>
        {body}
      </div>
    );
  }
  return <Disclosure className="aif-tools" summary="Другие команды">{body}</Disclosure>;
}

function ReadinessSection({ snapshot, run, busy, sending, setReadinessSkip, embedded = false }: {
  snapshot: Snapshot; run: (action: Action) => void; busy: boolean; sending: boolean;
  setReadinessSkip: (stepId: SkippableStepId, skipped: boolean) => Promise<void>;
  embedded?: boolean;
}) {
  const [pendingSkip, setPendingSkip] = useState<string | null>(null);
  const [help, setHelp] = useState<string | null>(null);
  const steps = snapshot.readiness;
  const next = nextReadinessStep(steps);
  const actionFor = (s: ReadinessStep) => snapshot.actions.find(a => a.id === s.actionId);
  const iconFor = (s: ReadinessStep) => s.state === 'done' ? 'CircleCheck' : s.state === 'skipped' ? 'CircleDashed' : 'Circle';
  const stateLabel = (s: ReadinessStep) => s.state === 'done' ? 'Выполнен' : s.state === 'skipped' ? 'Пропущен' : 'Ожидает очереди';
  async function toggleSkip(s: ReadinessStep, skipped: boolean) {
    if (pendingSkip) return;
    setPendingSkip(s.id);
    try { await setReadinessSkip(s.id as SkippableStepId, skipped); }
    finally { setPendingSkip(null); }
  }
  function stepRow(s: ReadinessStep, n: number, isNext: boolean) {
    const action = s.state === 'todo' ? actionFor(s) : undefined;
    const small = 'h-7 px-2.5 text-xs';
    const toggleHelp = () => setHelp(help === s.id ? null : s.id);
    const skip = s.state === 'skipped'
      ? <Button type="button" size="sm" variant="ghost" className={cn(small, 'shrink-0 text-muted-foreground')} aria-label={`Вернуть: ${s.label}`} disabled={pendingSkip !== null} onClick={() => void toggleSkip(s, false)}>Вернуть</Button>
      : s.skippable && s.state === 'todo'
        ? <Button type="button" size="sm" variant="ghost" className={cn(small, 'shrink-0 text-muted-foreground')} aria-label={`Пропустить: ${s.label}`} disabled={pendingSkip !== null} onClick={() => void toggleSkip(s, true)}>Пропустить</Button>
        : null;
    return <li key={s.id} className="flex min-h-11 flex-col justify-center py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Icon name={iconFor(s)} aria-label={stateLabel(s)} className={cn('size-4 shrink-0', s.state === 'done' ? 'text-primary' : 'text-muted-foreground')} />
        <span className="min-w-[9rem] flex-1 text-sm">
          <button type="button" aria-expanded={help === s.id} onClick={toggleHelp}
            className={cn('cursor-pointer text-left [overflow-wrap:normal] break-words', s.state === 'todo' ? 'font-medium' : 'text-muted-foreground')}>
            <span className="mr-1.5 text-xs tabular-nums text-muted-foreground">{n}.</span>{s.label}
          </button>
          {readinessHelp[s.id] && <HelpMark label={`Что делает шаг «${s.label}»`} open={help === s.id} onToggle={toggleHelp} />}
        </span>
        {(skip || action) && <span className="ml-auto flex shrink-0 items-center gap-1">{skip}
        {action && <Hint text={`${action.reason}\n${action.command}`}><Button type="button" size="sm" variant={isNext ? 'default' : 'outline'} className={cn(small, 'shrink-0')}
          aria-label={`Запустить: ${s.label}`} disabled={sending || busy || !action.available} onClick={() => void run(action)}>Запустить</Button></Hint>}</span>}
      </div>
      {help === s.id && <div className="ml-6 rounded-md bg-muted px-3 py-2 text-xs">
        <p className="m-0">{readinessHelp[s.id]}</p>
        {s.state === 'todo' && s.missing.length > 0 && !s.anyOf && <p className="m-0 mt-1 break-words text-muted-foreground">Не найдено: {s.missing.join(', ')}</p>}
      </div>}
    </li>;
  }
  const numbered = steps.map((s, i) => ({ s, n: i + 1 }));
  const rows = (items: typeof numbered) => <ol className="m-0 flex list-none flex-col divide-y divide-border p-0">{items.map(({ s, n }) => stepRow(s, n, next?.id === s.id))}</ol>;
  if (readinessComplete(steps)) {
    if (embedded) return <div role="region" aria-label="Подготовка проекта">{rows(numbered)}</div>;
    return <div id="aif-readiness"><Disclosure summary="Проект готов к работе через AI Factory">{rows(numbered)}</Disclosure></div>;
  }
  const core = readinessCoreComplete(steps);
  const finished = numbered.filter(({ s }) => s.state !== 'todo');
  const doneCount = finished.filter(({ s }) => s.state === 'done').length, skippedCount = finished.length - doneCount;
  const content = <>
    <p className="m-0 text-xs text-muted-foreground">{core ? 'Основное готово. Остальные шаги — по желанию, их можно пропустить' : 'Первые три шага нужны, чтобы AI Factory заработал. Выполните их по порядку'}</p>
    {finished.length > 0 && <Disclosure className="aif-readiness-finished" summary={<span className="text-sm font-normal text-muted-foreground">
      Выполнено · {doneCount}{skippedCount ? ` · пропущено · ${skippedCount}` : ''}</span>}>{rows(finished)}</Disclosure>}
    {rows(numbered.filter(({ s }) => s.state === 'todo'))}
  </>;
  if (embedded) return <div role="region" aria-label="Подготовка проекта" className="flex flex-col gap-3">{content}</div>;
  return <Section id="aif-readiness" label="Подготовка проекта" title="Подготовка проекта" highlight={!core}>{content}</Section>;
}

function Directive(props: PluginMessageDirectiveProps) {
  if (experimental_useThreadContextKind() === 'card') return null;
  // Legacy directives have no identity; hide their historical output as well.
  const cardId = cardIdSchema.safeParse(props.attributes.card);
  if (!cardId.success) return null;
  const parsed = phaseSchema.safeParse(props.attributes.phase ?? 'unknown');
  if (!parsed.success || (props.attributes.target?.length ?? 0) > 1000) return <p className="aif-error">Некорректная карточка AI Factory.</p>;
  return <InlineCard key={`${props.message.threadId}:${cardId.data}`} cardId={cardId.data} threadId={props.message.threadId}
    initialTarget={props.attributes.target ?? ''} phase={parsed.data} openFile={props.openWorkspaceFile} />;
}
type InlineCardProps = { cardId: string; threadId: string; initialTarget: string; phase: Phase; openFile: PluginMessageDirectiveProps['openWorkspaceFile'] };
function InlineCard(props: InlineCardProps) {
  // Once superseded, the visibility query unmounts for good: an old card makes no further reads.
  const [superseded, setSuperseded] = useState(false);
  const retire = useCallback(() => setSuperseded(true), []);
  return superseded ? null : <CardVisibility {...props} onSuperseded={retire} />;
}
function CardVisibility({ cardId, threadId, initialTarget, phase, openFile, onSuperseded }: InlineCardProps & { onSuperseded: () => void }) {
  // A failed answer hides the card but keeps the query, so a later tag invalidation brings it back.
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'cardVisibility', input: { threadId, cardId } });
  const state = query.error ? null : query.data?.state;
  useEffect(() => { if (state === 'superseded') onSuperseded(); }, [state, onSuperseded]);
  return state === 'current' ? <WorkflowCard threadId={threadId} initialTarget={initialTarget} phase={phase} openFile={openFile} inline /> : null;
}
function ContextCard({ threadId }: ExperimentalThreadContextCardProps) {
  const panel = experimental_useAppPanel();
  return <WorkflowCard key={threadId} threadId={threadId}
    onOpenDetails={() => panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } })} />;
}
function WorkflowPanel({ threadId, environment }: ExperimentalThreadTabProps) { return <SurfaceProvider value="panel"><div className="aif-panel h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain bg-muted/40 @container/aif px-1.5 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-3 sm:pt-3"><WorkflowCard key={threadId} threadId={threadId} environmentId={environment?.id ?? null} compact delegation /></div></SurfaceProvider>; }
function SuggestedCommands() {
  const composer = useComposer();
  return composer.scope.kind === 'thread' ? <SuggestionBar key={composer.scope.threadId} threadId={composer.scope.threadId} composer={composer} composerBusy={composer.isRunning || composer.isSubmitting} /> : null;
}
function SuggestionBar({ threadId, composer, composerBusy }: { threadId: string; composer: PluginComposerApi; composerBusy: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'suggestions', input: { threadId } });
  const data: Suggestions | null = query.data ?? null;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState(false);
  const mounted = useRef(true);
  const operation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function act(id: string, dismiss: boolean) {
    if (!data || operation.current) return;
    operation.current = true; setWorking(true); setError(''); setNotice('');
    try {
      const input = { threadId, sourceKey: data.sourceKey, commandId: id };
      if (dismiss) await rpc.call('dismissSuggestion', input);
      else {
        const result = await rpc.call('runSuggestion', { ...input, fingerprint: data.fingerprint, requestId: crypto.randomUUID() });
        if (result.stale || !result.command) { if (mounted.current) setNotice(result.message); return; }
        const standalone = STANDALONE_CHIP_COMMANDS.has(id);
        const savedDraft = standalone && (composer.draft.text || composer.draft.mentions.length)
          ? { text: composer.draft.text, mentions: [...composer.draft.mentions] }
          : null;
        const next = chipDraft(composer.draft, result.command, id);
        const draft = { text: next.text, mentions: next.mentions };
        if (next.submit) {
          // BB's submit guard reads the rendered composer state as well as the current draft.
          flushSync(() => composer.replace(draft));
          try {
            await composer.submit({ experimental_mode: 'queue-if-active', experimental_data: result.data ?? null });
          } finally {
            if (savedDraft) composer.replace(savedDraft);
          }
        } else {
          composer.replace(draft);
          composer.focus();
        }
        await rpc.call('dismissSuggestion', input);
        if (mounted.current && !next.submit) setNotice(result.message);
      }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { await query.refetch(); operation.current = false; if (mounted.current) setWorking(false); }
  }
  const busy = composerBusy || !!data && !['idle', 'error'].includes(data.threadState);
  if (!data?.items.length && !data?.gate && !data?.gateError && !error && !notice) return null;
  return <section className="aif-suggestions" aria-label="Предложенные команды AI Factory">
    {(data?.gate || data?.gateError) && <details className={`group/gate aif-message-gate${data.gate?.blocking || data.gateError ? ' aif-message-gate-blocking' : ''}`} role="group" aria-label="Gate из последнего ответа">
      <summary className="aif-message-gate-summary">
        <span className="aif-message-gate-title">
          <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open/gate:rotate-90" aria-hidden="true" />
          {data.gate ? (
            <>
              <strong>{data.gate.gate} · {data.gate.status.toUpperCase()} в ответе</strong>
              {data.gate.blockers.length > 0 && <span className="aif-muted">· {data.gate.blockers.length} бл.</span>}
              {data.gate.affected_files.length > 0 && <span className="aif-muted">· {data.gate.affected_files.length} ф.</span>}
            </>
          ) : (
            <strong>Некорректный gate</strong>
          )}
        </span>
        <span className="aif-message-gate-status">
          {data.gate
            ? (!data.gateError && data.gate.blocking ? 'Блокирует следующий этап' : data.gateError || data.gateWarning ? 'Переход не подтверждён' : 'Не блокирует')
            : 'Ошибка формата'}
        </span>
      </summary>
      <div className="aif-message-gate-body">
      {data.gate && <>
        <p className="aif-muted aif-small">Заявленный результат из чата. Актуальность отчёта для текущих файлов проверяет владелец workflow.</p>
        {data.gate.blockers.length ? <details className="group min-w-0" open>
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs font-medium text-foreground outline-none hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
            <span>{data.gate.blocking ? 'Блокирующие проблемы' : 'Замечания из блока blockers'} · {data.gate.blockers.length}</span>
          </summary>
          <ul>{data.gate.blockers.map((b, i) => <li key={`${b.id}-${i}`}><strong>{b.id}</strong> <span className="aif-muted">· {b.severity}</span><p>{b.summary}</p>{b.file && <code>{b.file}</code>}</li>)}</ul>
        </details> : !data.gateError && <p className="aif-small">Блокирующих проблем нет.</p>}
        {data.gate.suggested_next?.reason && <p className="aif-small"><strong>{data.gate.suggested_next.command ? 'Следующий шаг: ' : 'Пояснение: '}</strong>{data.gate.suggested_next.reason}</p>}
        {!!data.gate.affected_files.length && <details className="group min-w-0">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
            <span>Затронутые файлы · {data.gate.affected_files.length}</span>
          </summary>
          <ul>{data.gate.affected_files.map((file, i) => <li key={i}><code>{file}</code></li>)}</ul>
        </details>}
      </>}
      {data.gateError && <p className="aif-error" role="alert">Некорректный gate: {data.gateError}</p>}
      {data.gateWarning && <p className="aif-muted aif-small" role="note">Формат ответа: {data.gateWarning}</p>}
      </div>
    </details>}
    {!!data?.items.length && (() => {
      const scored = data.items.some(i => typeof i.probability === 'number');
      const items = scored ? [...data.items].sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1)) : data.items;
      const topId = scored ? items[0].id : null;
      return <><span className="aif-suggestions-label">{items.some(i => i.fromContext) ? 'Предложенные команды' : data.origin === 'plan' ? 'Следующий шаг по плану' : 'Из ответа агента'}</span><div className="aif-suggestion-list">{items.map(item => {
        const pct = typeof item.probability === 'number' ? chipPercent(item.probability) : null;
        const text = item.label ?? compactSuggestionLabel(item.command);
        const label = `${pct ? `${pct} ` : ''}${text}`;
        // "Применить всё" answers the agent's own question: it may run while the thread waits for input, and the server sends it.
        const approval = item.kind === 'improve-approval';
        const enabled = !working && item.available && (approval ? !composerBusy && data.threadState === 'awaiting_input' : !busy);
        // Only a chip that can run takes the draft along; standalone chips (/aif-commit, /aif-archive, /aif-done)
        // and server-sent approvals never absorb the user's draft text.
        const takesDraft = enabled && !approval && !STANDALONE_CHIP_COMMANDS.has(item.id) && !composer.isEmpty;
        const tooltipText = suggestionTooltip(item, { busy, takesDraft });
        return <div className="aif-suggestion-entry" key={item.id}><div className={cn('aif-suggestion', item.id === topId && 'aif-suggestion-top')}>
          <Hint text={tooltipText} side="top" align="start" className="min-w-0">
            <button type="button" className="aif-suggestion-run" disabled={!enabled}
              aria-label={takesDraft ? `${label} + ваш текст из поля` : pct ? label : undefined}
              onClick={() => void act(item.id, false)}><ActionIcon id={approval ? 'apply-improvements' : item.id} command={item.command} />{pct && <span className="aif-suggestion-score">{pct}</span>}<span className="aif-suggestion-command">{text}</span></button>
          </Hint>
          <Hint text="Убрать из предложений этого ответа" side="top">
            <button type="button" className="aif-suggestion-dismiss" disabled={working} aria-label={`Удалить предложение ${text}`} onClick={() => void act(item.id, true)}>×</button>
          </Hint>
        </div>{!item.available && <p className="aif-suggestion-reason" role="note">{item.reason}</p>}</div>;
      })}</div></>;
    })()}
    {error && <p className="aif-error" role="alert">{error}</p>}
    {notice && <p className="aif-muted aif-small" role="status">{notice}</p>}
  </section>;
}
type DraftMention = PluginComposerApi['draft']['mentions'][number];
const isLocalFactoryPill = (m: DraftMention) =>
  m.kind === 'plugin' && m.pluginId === 'aif-chat' && m.provider === 'handoff' && m.id.startsWith('factory/');
const isAifPill = (m: DraftMention) =>
  isLocalFactoryPill(m) || (m.kind === 'plugin' && m.provider === AIF_MENTION.provider && m.id === AIF_MENTION.id);
const isPreparingHandoff = (m: DraftMention) =>
  m.kind === 'plugin' && m.pluginId === 'aif-chat' && m.provider === 'handoff' && m.id.startsWith('preparing/');
const isHandoffPill = (m: DraftMention) =>
  m.kind === 'plugin' && m.pluginId === 'aif-chat' && m.provider === 'handoff' && !isLocalFactoryPill(m) && !isPreparingHandoff(m);

/** Return a copy of a composer draft with matching pills removed and later mention spans shifted left. */
function stripDraftPills(current: Pick<PluginComposerApi['draft'], 'text' | 'mentions'>, matches = isAifPill) {
  const pills = current.mentions.filter(matches).sort((a, b) => a.from - b.from);
  if (!pills.length) return { text: current.text, mentions: current.mentions, changed: false };
  let text = '';
  let pos = 0;
  for (const m of pills) { text += current.text.slice(pos, m.from); pos = Math.max(pos, m.to); }
  text += current.text.slice(pos);
  const shift = (at: number) => pills.reduce((n, m) => n + (m.to <= at ? m.to - m.from : m.from < at ? at - m.from : 0), 0);
  return {
    text,
    mentions: current.mentions.filter(m => !matches(m)).map(m => ({ ...m, from: m.from - shift(m.from), to: m.to - shift(m.to) })),
    changed: true,
  };
}

/** Drop our mode pill(s) from the draft, shifting later mentions left. */
function removeModePills(composer: PluginComposerApi, matches = isAifPill) {
  composer.replace(current => {
    const stripped = stripDraftPills(current, matches);
    return stripped.changed ? { text: stripped.text, mentions: stripped.mentions } : current;
  });
}

function researchStage(research?: Pick<Research, 'explore' | 'grilling'>) {
  return research?.explore ? (research.grilling ? 'Explore + Grilling' : 'Explore') : 'Планирование';
}

type ScopeEnvHint = { environmentId?: string; hostId?: string; path?: string; folderId?: string };

function composerEnvHint(env: NonNullable<PluginComposerApi['selection']>['environment'] | undefined): ScopeEnvHint {
  if (!env) return {};
  if (env.type === 'reuse') return { environmentId: env.environmentId };
  if (env.type === 'host') {
    const path = env.workspace.type === 'unmanaged' && env.workspace.path ? env.workspace.path : undefined;
    return { ...(env.hostId ? { hostId: env.hostId } : {}), ...(path ? { path } : {}) };
  }
  if (env.type === 'provider') {
    const hostId = env.machine?.type === 'existing' ? env.machine.hostId : undefined;
    const inputs = env.inputs && typeof env.inputs === 'object' && !Array.isArray(env.inputs) ? env.inputs as Record<string, unknown> : null;
    const path = env.environmentProviderId === 'project-checkout' && typeof inputs?.path === 'string' && inputs.path ? inputs.path : undefined;
    const folderId = env.environmentProviderId === 'section' && typeof inputs?.folderId === 'string' && inputs.folderId ? inputs.folderId : undefined;
    return { ...(hostId ? { hostId } : {}), ...(path ? { path } : {}), ...(folderId ? { folderId } : {}) };
  }
  return {};
}

const aifModeInput = (threadId: string | null, projectId: string | null, hint: ScopeEnvHint = {}) =>
  threadId ? { threadId } : projectId ? { projectId, ...hint } : {};

const newThreadEnvHints = new Map<string, ScopeEnvHint>();
const newThreadEnvListeners = new Set<() => void>();
function setNewThreadEnvHint(projectId: string, hint: ScopeEnvHint) {
  const prev = newThreadEnvHints.get(projectId);
  if (JSON.stringify(prev ?? {}) === JSON.stringify(hint)) return;
  newThreadEnvHints.set(projectId, hint);
  for (const listener of newThreadEnvListeners) listener();
}

function WorkflowModeSection({ threadId, target, showHints = false }: { threadId?: string; target?: SettingsTarget; showHints?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const scopeInput = resolveSettingsInput(threadId, target);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'workflowMode', input: scopeInput, enabled: !!(scopeInput.threadId || scopeInput.projectId) });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const data = query.data;
  if (!data) return null;
  const scopeTitle = data.scopeLevel === 'section'
    ? (data.scopeLabel ? `Раздел «${data.scopeLabel}»` : 'Текущий раздел')
    : (data.scopeLabel ? `Проект «${data.scopeLabel}»` : 'Текущий проект');
  const modes: { value: WorkflowMode; label: string; hint: string }[] = [
    { value: 'off', label: 'Выкл', hint: 'обычный чат без автовыбора' },
    { value: 'aif', label: 'AI Factory', hint: 'ручное ведение задач (/aif-plan → /aif-implement)' },
    { value: 'handoff', label: 'Handoff', hint: 'новые треды стартуют в Handoff' },
  ];
  async function choose(mode: WorkflowMode | null) {
    if (saving) return;
    setSaving(true); setError('');
    try {
      await rpc.call('setWorkflowMode', { ...scopeInput, mode });
      await query.refetch();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  }
  const activeShortHint = modes.find(m => m.value === data.mode)?.hint ?? '';
  const scopeLine = data.scopeLevel === 'section' && data.inherited
    ? `${scopeTitle} · наследуется от проекта (${modes.find(m => m.value === data.projectMode)?.label ?? data.projectMode})`
    : `${scopeTitle} · ${activeShortHint}`;
  const resetAction = data.scopeLevel === 'section' && !data.inherited
    ? <button type="button" disabled={saving} onClick={() => void choose(null)}
        className="cursor-pointer text-xs font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50">Как в проекте</button>
    : undefined;
  return <Section label="Режим работы" title="Режим работы" aside={resetAction}>
    <SegmentedControl value={data.mode} translate="no"
      options={[{ value: 'off', label: 'Выкл' }, { value: 'aif', label: 'AI Factory' }, { value: 'handoff', label: 'Handoff' }]}
      onChange={m => void choose(m)} ariaLabel="Режим работы по умолчанию" disabled={saving} />
    <p className="m-0 text-xs text-muted-foreground">{scopeLine}</p>
    {showHints && <p className="m-0 text-[11px] leading-snug text-primary/80">Режим запоминается для проекта или раздела и подставляется в новые треды.</p>}
    {error && <Callout tone="error" role="alert">{error}</Callout>}
  </Section>;
}

/** Composer action: toggles the project-wide AI Factory mode; opens the tab when the project has no AI Factory. */
function FactoryIcon({ className = 'size-4' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" aria-hidden="true">
    <path d="M3 21V11l5 3V11l5 3V11l5 3V4h3v17z" /><path d="M7 18h2M12 18h2" />
  </svg>;
}

function newHandoffId(composer: PluginComposerApi) {
  const marker = composer.draft.mentions.find(isHandoffPill);
  return marker?.kind === 'plugin' && marker.id.startsWith('draft/') ? marker.id.slice(6) : '';
}

// The banner and toolbar are separate slots of the same draft.
const newHandoffChanges = new Map<string,{operation?: string; draft?: HandoffDraft; selection?: Promise<void>; wake?: () => void; autoScope?: string; autoArmedScope?: string}>();
const newHandoffListeners = new Set<() => void>();
function emitNewHandoff() {
  for (const listener of newHandoffListeners) listener();
}
function useNewHandoff(composer: PluginComposerApi) {
  const rpc = useRpc<typeof rpcContract>();
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const mentionId = newHandoffId(composer);
  const key = composer.key;
  const snapshot = composer.draft;
  const submitting = composer.isSubmitting;
  const ownOperation = useRef<string | undefined>(undefined);
  const [, setVersion] = useState(0);
  useEffect(() => {
    const onChange = () => setVersion(v => v + 1);
    newHandoffListeners.add(onChange);
    return () => { newHandoffListeners.delete(onChange); };
  }, []);
  const cached = newHandoffChanges.get(key)?.draft;
  const activeOp = newHandoffChanges.get(key)?.operation;
  const id = cached?.projectId === projectId ? cached.id : mentionId;
  const query = experimental_useRpcQuery({contract:rpcContract,method:'handoffDraft',input:{projectId:projectId ?? '',id:mentionId},enabled:!!projectId && !!mentionId && cached?.id !== mentionId});
  const draft = cached?.projectId === projectId ? cached
    : query.data?.projectId === projectId && query.data?.id === mentionId ? query.data : null;
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  useEffect(() => {
    if (!projectId) return;
    const unsubscribe = composer.onSubmitted(() => {
      const changes = newHandoffChanges.get(key);
      newHandoffChanges.delete(key);
      changes?.wake?.();
      composer.setInputLock?.(false);
      emitNewHandoff();
    });
    return () => {
      unsubscribe();
      const changes = newHandoffChanges.get(key);
      if (!changes?.operation || changes.operation !== ownOperation.current) return;
      const operation = changes.operation;
      delete changes.operation;
      changes.wake?.();
      composer.setInputLock?.(false);
      removeModePills(composer,m=>isPreparingHandoff(m) && m.kind === 'plugin' && m.id === operation);
    };
  }, [composer,key,projectId]);
  useEffect(() => {
    if (!projectId || submitting) return;
    const changes = newHandoffChanges.get(key);
    changes?.wake?.();
    if (snapshot.mentions.some(m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id !== activeOp)) {
      removeModePills(composer, m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id !== activeOp);
    }
    const stripped = stripDraftPills(snapshot, m => isHandoffPill(m) || isPreparingHandoff(m));
    const hasContent = !!stripped.text.trim() || !!snapshot.attachments.length;
    if (activeOp) {
      const prepMarker = snapshot.mentions.find(isPreparingHandoff);
      if (hasContent && (!prepMarker || prepMarker.kind !== 'plugin' || prepMarker.id !== activeOp)) {
        const label = 'Подготовка Handoff';
        const head = '@' + label;
        composer.replace(current => {
          if (current.mentions.some(m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id === activeOp)
            && !current.mentions.some(isHandoffPill)) return current;
          const clean = stripDraftPills(current, m => isHandoffPill(m) || isPreparingHandoff(m));
          return {
            text: head + clean.text,
            mentions: [
              { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: activeOp, label, from: 0, to: head.length },
              ...clean.mentions.map(m => ({ ...m, from: m.from + head.length, to: m.to + head.length })),
            ],
          };
        });
      } else if (!hasContent && (prepMarker || snapshot.mentions.some(isHandoffPill))) {
        removeModePills(composer, m => isHandoffPill(m) || isPreparingHandoff(m));
      }
      return;
    }
    const expectedId = draft ? 'draft/' + draft.id : '';
    const needed = !!expectedId && hasContent;
    const marker = snapshot.mentions.find(isHandoffPill);
    if (marker && (!needed || marker.kind !== 'plugin' || marker.id !== expectedId)) {
      // Keep a restored mention while its draft query is still loading.
      if (!mentionId || cached?.projectId === projectId || !query.isLoading) {
        if (needed) {
          composer.replace(current => {
            if (current.mentions.some(m => isHandoffPill(m) && m.kind === 'plugin' && m.id === expectedId)) return current;
            const clean = stripDraftPills(current, isHandoffPill);
            return {
              text: '@Handoff' + clean.text,
              mentions: [
                { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: expectedId, label: 'Handoff', from: 0, to: 8 },
                ...clean.mentions.map(m => ({ ...m, from: m.from + 8, to: m.to + 8 })),
              ],
            };
          });
        } else {
          removeModePills(composer, isHandoffPill);
        }
      }
    } else if (needed && !marker) {
      composer.replace(current => {
        if (current.mentions.some(m => isHandoffPill(m) && m.kind === 'plugin' && m.id === expectedId)) return current;
        return {
          text: '@Handoff' + current.text,
          mentions: [
            { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: expectedId, label: 'Handoff', from: 0, to: 8 },
            ...current.mentions.map(m => ({ ...m, from: m.from + 8, to: m.to + 8 })),
          ],
        };
      });
    }
  }, [activeOp, cached?.projectId, composer, draft, key, mentionId, projectId, query.isLoading, snapshot, submitting]);
  async function change(on: boolean, research?: Partial<Research>, toAif = false) {
    if (!projectId || busy || composer.isSubmitting) return false;
    const changes = newHandoffChanges.get(key) ?? {};
    if (draft && !changes.draft) changes.draft = draft;
    const prevDraftId = id;
    const operation = 'preparing/'+crypto.randomUUID();
    changes.wake?.();
    changes.operation = operation;
    ownOperation.current = operation;
    newHandoffChanges.set(key,changes);
    emitNewHandoff();
    const isOwner = () => newHandoffChanges.get(key)?.operation === operation &&
      composer.scope.kind === 'new-thread' && composer.scope.projectId === projectId;
    async function isCurrent() {
      // A refused native submit may temporarily clear and then restore the draft.
      while (isOwner() && composer.isSubmitting) await new Promise<void>(resolve=>{changes.wake = resolve;});
      const currentCached = newHandoffChanges.get(key)?.draft;
      const currentId = currentCached?.projectId === projectId ? currentCached.id : newHandoffId(composer);
      return isOwner() && currentId === prevDraftId;
    }
    setBusy(true); setError('');
    composer.setInputLock?.(true);
    try {
      if (!on) {
        if (!prevDraftId) return false;
        await rpc.call('cancelHandoffDraft',{projectId,id:prevDraftId}).catch(() => {});
        if (!await isCurrent()) return false;
        removeModePills(composer, m => isHandoffPill(m) || isPreparingHandoff(m));
        if (toAif) removeModePills(composer,isAifPill);
        delete changes.draft;
        return true;
      }
      const selected = composer.selection;
      if (!selected?.providerId) throw new Error('Выберите провайдера и модель для Handoff.');
      const previous = draft?.previous ?? (selected.model ? {providerId:selected.providerId,model:selected.model,reasoningLevel:selected.reasoningLevel ?? null,...(selected.serviceTier?{serviceTier:selected.serviceTier}:{})} : null);
      const envHint = composerEnvHint(selected.environment);
      const next = await rpc.call('prepareHandoffDraft',{projectId,previous,
        ...(envHint.environmentId ? {environmentId:envHint.environmentId} : envHint.hostId ? {hostId:envHint.hostId} : {}),
        ...(research ? {research:{...draft?.research,...research}} : {})});
      if (!await isCurrent()) return false;
      changes.draft = next;
      removeModePills(composer,isAifPill);
      return true;
    } catch (e) {
      if (isOwner()) setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (changes.operation === operation) {
        delete changes.operation;
        delete changes.wake;
        composer.setInputLock?.(false);
      }
      if (ownOperation.current === operation) ownOperation.current = undefined;
      removeModePills(composer,m=>isPreparingHandoff(m) && m.kind === 'plugin' && m.id === operation);
      emitNewHandoff();
      setBusy(false);
    }
  }
  return {on:!!projectId && !!id,draft,busy,error,change};
}

function NewHandoffCard() {
  const composer = useComposer();
  const compact = useIsCompactViewport();
  const {on,draft,busy,error,change} = useNewHandoff(composer);
  if (!on) return null;
  const environment = composer.selection?.environment;
  return <section aria-label="Run Handoff" className={cn('flex min-w-0 flex-col gap-1 rounded-xl border border-primary/25 bg-card text-sm shadow-xs', compact ? 'px-2.5 py-1.5' : 'px-3 py-2.5')} aria-live="polite">
    <div className="flex min-w-0 items-center gap-2">
      <span className="grid size-5 shrink-0 place-items-center rounded-md text-white" style={{ background: '#8B2D8B' }}>
        <HandoffIcon className="size-3" />
      </span>
      <strong className="truncate text-[13px] font-semibold leading-snug text-foreground">
        {draft ? 'Handoff · ' + researchStage(draft.research) : 'Handoff'}
      </strong>
    </div>
    {draft?.offered && <fieldset className="m-0 min-w-0 border-0 p-0" disabled={busy}>
      <ResearchControls thread value={draft.research} environmentId={environment?.type === 'reuse' ? environment.environmentId : null}
        change={patch=>void change(true,patch)} /></fieldset>}
    {error && <Callout tone="error" role="alert">{error}</Callout>}
  </section>;
}
function HandoffIcon({ className = 'size-4' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    <path d="M5 20.8v-2.5c-1.3-1.6-2-3.1-2-5.3V7.5a1 1 0 0 1 2 0V5a1 1 0 0 1 2 0v.8a1 1 0 0 1 2 0v7.4l.7-1.7c.5-1.3 2.1-.7 1.8.6l-1 4.3c-.2 1-.7 1.9-1.4 2.6v1.8Z" />
    <path transform="translate(24 0) scale(-1 1)" d="M5 20.8v-2.5c-1.3-1.6-2-3.1-2-5.3V7.5a1 1 0 0 1 2 0V5a1 1 0 0 1 2 0v.8a1 1 0 0 1 2 0v7.4l.7-1.7c.5-1.3 2.1-.7 1.8.6l-1 4.3c-.2 1-.7 1.9-1.4 2.6v1.8Z" />
  </svg>;
}

function AifActivationCard() {
  const composer = useComposer();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : '';
  const aifQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'aifMode', input: { threadId }, enabled: !!threadId });
  const handoffQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffMode', input: { threadId }, enabled: !!threadId });
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const view = aifQuery.data;
  const handoffOn = !!handoffQuery.data && handoffQuery.data.mode !== 'off';
  useEffect(() => {
    if (!view?.needsActivation) { setDismissed(false); setError(''); }
  }, [view?.needsActivation, threadId]);
  if (!threadId || !view?.on || !view.needsActivation || handoffOn || dismissed) return null;

  const mentionPill = { kind: 'plugin' as const, pluginId: 'aif-chat', provider: AIF_MENTION.provider, id: AIF_MENTION.id, label: AIF_MENTION.label };
  const prefix = '@' + AIF_MENTION.label;

  async function startPlan() {
    if (busy || composer.isRunning || composer.isSubmitting) return;
    setBusy(true);
    setError('');
    try {
      const raw = composer.draft.text;
      const leadTrim = raw.length - raw.trimStart().length;
      const existing = raw.trim();
      const base = `${prefix} Подгрузи контекст проекта (DESCRIPTION.md, ARCHITECTURE.md) и составь план (/aif-plan) по текущему разговору.`;
      const head = existing ? `${base}\n\n` : base;
      const prompt = existing ? `${head}${existing}` : base;
      const rebased = existing
        ? composer.draft.mentions
            .filter(m => !isAifPill(m))
            .map(m => ({ ...m, from: m.from - leadTrim + head.length, to: m.to - leadTrim + head.length }))
            .filter(m => m.from >= head.length && m.to <= prompt.length && m.from < m.to)
        : [];
      flushSync(() => composer.replace({
        text: prompt,
        mentions: [{ ...mentionPill, from: 0, to: prefix.length }, ...rebased],
      }));
      await composer.submit({ experimental_mode: 'queue-if-active' });
      setDismissed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function attachForNextMessage() {
    composer.replace(current => {
      if (current.mentions.some(isAifPill)) return current;
      const spacer = current.text && !current.text.startsWith(' ') ? ' ' : '';
      const head = prefix + (spacer || ' ');
      return {
        text: head + current.text,
        mentions: [
          { ...mentionPill, from: 0, to: prefix.length },
          ...current.mentions.map(m => ({ ...m, from: m.from + head.length, to: m.to + head.length })),
        ],
      };
    });
    setDismissed(true);
    composer.focus();
  }

  return (
    <section
      aria-label="Активация AI Factory"
      className="flex flex-col gap-2 rounded-xl border border-orange-500/40 bg-orange-500/10 p-3 text-sm"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md text-white" style={{ background: '#EA580C' }}>
            <FactoryIcon className="size-3.5" />
          </span>
          <strong className="text-sm font-semibold leading-snug text-foreground">AI Factory подключён к треду</strong>
        </div>
        <button
          type="button"
          aria-label="Скрыть карточку активации"
          onClick={() => setDismissed(true)}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">
        Подгрузит контекст проекта (DESCRIPTION.md, ARCHITECTURE.md) и переведёт текущий разговор в рабочий процесс.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || composer.isRunning || composer.isSubmitting}
          onClick={() => void startPlan()}
          style={{ background: '#EA580C', color: '#fff' }}
          className="hover:brightness-110"
        >
          Сделать план (/aif-plan)
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={attachForNextMessage}>
          С текстом
        </Button>
      </div>
      {error && <Callout tone="error" role="alert">{error}</Callout>}
    </section>
  );
}

function NewThreadSetupCard() {
  const composer = useComposer();
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const envHint = projectId ? composerEnvHint(composer.selection?.environment) : {};
  const envHintKey = JSON.stringify(envHint);
  const modeInput = aifModeInput(null, projectId, envHint);
  const aifQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'aifMode', input: modeInput, enabled: !!projectId });
  const workflowQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'workflowMode', input: modeInput, enabled: !!projectId });
  const fresh = useNewHandoff(composer);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handoffOn = fresh.on;
  const aifOn = !!aifQuery.data?.on && !handoffOn;
  const active = aifOn || handoffOn;
  const workspace = aifQuery.data?.workspace ?? null;
  const configured = aifQuery.data?.configured ?? workspace?.configured ?? null;
  const missingAif = configured === false;
  const missingGitForHandoff = handoffOn && !!workspace && !workspace.hasGitHead;
  const needsSetup = active && (missingAif || missingGitForHandoff);

  useEffect(() => {
    setDismissed(false);
    setError('');
  }, [projectId, envHintKey, needsSetup]);

  if (!projectId || !needsSetup || dismissed) return null;

  const isEmpty = workspace?.isEmpty === true;
  const scopeNoun = workflowQuery.data?.scopeLevel === 'section' ? 'этом разделе' : 'этом проекте';
  const onlyMissingGit = !missingAif && missingGitForHandoff;

  async function submitPrompt(prompt: string) {
    if (busy || fresh.busy || composer.isRunning || composer.isSubmitting) return;
    setBusy(true);
    setError('');
    try {
      if (fresh.on) await fresh.change(false);
      const mentionPill = { kind: 'plugin' as const, pluginId: 'aif-chat', provider: AIF_MENTION.provider, id: AIF_MENTION.id, label: AIF_MENTION.label };
      const prefix = '@' + AIF_MENTION.label;
      flushSync(() => composer.replace({
        text: `${prefix} ${prompt}`,
        mentions: [{ ...mentionPill, from: 0, to: prefix.length }],
      }));
      await composer.submit({ experimental_mode: 'queue-if-active' });
      setDismissed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function installOnly() {
    const prompt = onlyMissingGit
      ? 'Пользователь хочет подготовить Git-репозиторий для работы Handoff в текущем разделе: если Git ещё не инициализирован — выполни `git init` и добавь базовый `.gitignore`; затем проверь файлы и сделай базовый начальный коммит (`chore: init repository`), чтобы появился валидный `HEAD`. Не удаляй и не перезаписывай пользовательские файлы.'
      : preThreadInstallPrompt({
        providerId: composer.selection?.providerId,
        isEmpty,
        hasGit: workspace?.hasGit,
        hasGitHead: workspace?.hasGitHead,
      });
    await submitPrompt(prompt);
  }

  async function bootstrapAndPlan() {
    const clean = stripDraftPills(composer.draft, m => isHandoffPill(m) || isPreparingHandoff(m) || isAifPill(m));
    const idea = clean.text.trim();
    if (!idea) {
      setError('Опишите идею нового проекта в поле ввода ниже или нажмите «Только установить AI Factory».');
      composer.focus();
      return;
    }
    await submitPrompt(preThreadBootstrapPlanPrompt({
      idea,
      providerId: composer.selection?.providerId,
      hasGit: workspace?.hasGit,
      hasGitHead: workspace?.hasGitHead,
    }));
  }

  const heading = onlyMissingGit
    ? 'Для Handoff нужен первый коммит Git'
    : isEmpty
      ? 'Новый пустой раздел · AI Factory не настроен'
      : `AI Factory не установлен в ${scopeNoun}`;

  const description = onlyMissingGit
    ? `В ${scopeNoun} уже есть AI Factory, но ещё нет коммита Git (HEAD) — без него Handoff не сможет создавать ветки и worktree.`
    : isEmpty
      ? `В папке ещё нет файлов проекта${workspace?.hasGitHead === false ? ' и первого коммита Git' : ''}. Опишите идею в поле ввода — агент инициализирует Git и AI Factory, создаст DESCRIPTION.md / ARCHITECTURE.md по задаче и подготовит первый план.`
      : `В папке нет .ai-factory.json — команды /aif-plan, /aif-implement и Handoff заработают после установки.${missingGitForHandoff ? ' Также потребуется первый коммит Git для Handoff.' : ''}`;

  return (
    <section
      aria-label="Установка AI Factory"
      className="flex flex-col gap-2 rounded-xl border border-orange-500/40 bg-orange-500/10 p-3 text-sm"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md text-white" style={{ background: handoffOn ? '#8B2D8B' : '#EA580C' }}>
            {handoffOn ? <HandoffIcon className="size-3.5" /> : <FactoryIcon className="size-3.5" />}
          </span>
          <strong className="text-sm font-semibold leading-snug text-foreground">{heading}</strong>
        </div>
        <button
          type="button"
          aria-label="Скрыть карточку установки"
          onClick={() => setDismissed(true)}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{description}</p>
      <div className="flex flex-wrap items-center gap-2">
        {isEmpty && !onlyMissingGit ? (
          <>
            <Button
              type="button"
              size="sm"
              disabled={busy || fresh.busy || composer.isRunning || composer.isSubmitting}
              onClick={() => void bootstrapAndPlan()}
              style={{ background: '#EA580C', color: '#fff' }}
              className="hover:brightness-110"
            >
              Инициализировать и спланировать
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || fresh.busy || composer.isRunning || composer.isSubmitting}
              onClick={() => void installOnly()}
            >
              Только установить AI Factory
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              disabled={busy || fresh.busy || composer.isRunning || composer.isSubmitting}
              onClick={() => void installOnly()}
              style={{ background: onlyMissingGit ? '#8B2D8B' : '#EA580C', color: '#fff' }}
              className="hover:brightness-110"
            >
              {onlyMissingGit ? 'Подготовить Git-коммит' : 'Установить AI Factory'}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setDismissed(true)}>
              Без установки
            </Button>
          </>
        )}
      </div>
      {error && <Callout tone="error" role="alert">{error}</Callout>}
    </section>
  );
}

function ComposerRunCard() {
  return useComposer().scope.kind === 'new-thread'
    ? <><NewHandoffCard /><NewThreadSetupCard /></>
    : <><HandoffRunCard /><AifActivationCard /></>;
}

const handoffStageLabels: Record<string, string> = {
  grilling: 'Исследование',
  planning: phaseNames.plan,
  improving: 'Улучшение плана',
  plan_ready: 'План готов',
  implementing: 'Реализация',
  verify: 'Проверка',
  review: 'Ревью',
  done: 'Готово',
  verified: 'Завершено',
};

const handoffRoleLabels: Record<string, string> = {
  planner: 'Планировщик',
  coder: 'Исполнитель',
  task_check: 'Проверка задачи',
  improve: 'Улучшение плана',
  peer: 'Второе мнение',
  verify: 'Проверяющий',
  review: 'Ревьюер',
  tests: 'Тесты',
  security: 'Безопасность',
  fast_fix: 'Правка плана',
  formatter: 'Форматирование плана',
  check: 'Проверка',
};

const handoffSourceRoleLabels: Record<string, string> = {
  planner: 'Планировщик',
  coder: 'Код',
  task_check: 'Проверка задачи',
  improve: 'Улучшение плана',
  peer: 'Второе мнение',
  verify: 'Проверка',
  review: 'Ревью',
  tests: 'Тесты',
  security: 'Безопасность',
  fast_fix: 'Правка плана',
  formatter: 'Форматирование плана',
  check: 'Сверка',
};

type HandoffSourceItem = {
  role: string;
  threadId: string;
  taskId?: string | null;
  taskTitle?: string | null;
  round?: number | null;
};

function handoffSourcePresentation(
  source: HandoffSourceItem,
  index: number,
  all: HandoffSourceItem[],
): { label: string; title: string } {
  const roleCount = all.filter(item => item.role === source.role && (item.taskId ?? null) === (source.taskId ?? null)).length;
  const roleOccurrence = all.slice(0, index + 1).filter(item => item.role === source.role && (item.taskId ?? null) === (source.taskId ?? null)).length;
  let label: string;
  if (source.role === 'coder' && source.taskId) {
    label = `Задача ${source.taskId} · Код`;
    if (roleCount > 1) label += ` #${roleOccurrence}`;
  } else if (source.role === 'task_check' && source.taskId) {
    label = `Задача ${source.taskId} · Проверка`;
    if (roleCount > 1) label += ` #${roleOccurrence}`;
  } else {
    const base = handoffSourceRoleLabels[source.role] ?? handoffRoleLabels[source.role] ?? source.role;
    const roundNum = typeof source.round === 'number' && source.round > 0 ? source.round : roleOccurrence;
    const showNumber = roleCount > 1 || (typeof source.round === 'number' && source.round > 1);
    label = showNumber ? `${base} #${roundNum}` : base;
  }
  const titleParts = [
    source.taskId && source.taskTitle ? `Задача ${source.taskId}: ${source.taskTitle}` : label,
    `Открыть тред (${source.threadId})`,
  ];
  return { label, title: titleParts.join(' · ') };
}

function handoffAttemptModel(attempt: { reportedModel?: string | null; effective?: string | null; requested?: string | null }): string | null {
  if (attempt.reportedModel) return attempt.reportedModel;
  for (const raw of [attempt.effective, attempt.requested]) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { model?: unknown };
      if (typeof parsed?.model === 'string' && parsed.model.trim()) return parsed.model.trim();
    } catch {}
  }
  return null;
}

function handoffPipelineStep(phase: string): number {
  if (phase === 'grilling') return 0;
  if (phase === 'planning' || phase === 'improving' || phase === 'plan_ready') return 1;
  if (phase === 'implementing') return 2;
  if (phase === 'verify') return 3;
  if (phase === 'review') return 4;
  return 5;
}

function handoffActivityHint(phase: string, activeCount: number, taskId: string | null): string | null {
  switch (phase) {
    case 'planning':
      return 'Планировщик составляет план в фоне — отвечать не нужно, следующий этап запустится сам.';
    case 'improving':
      return 'Координатор проверяет и улучшает план в фоне.';
    case 'plan_ready':
      return 'План готов — передаю задачи в работу.';
    case 'implementing':
      return activeCount > 1
        ? `Выполняются задачи параллельно (${activeCount}) в фоне.`
        : taskId
          ? `Выполняется задача ${taskId} в фоновом треде.`
          : 'Выполняются задачи плана в фоновом треде.';
    case 'verify':
      return 'Независимая проверка кода и тестов по плану в фоне.';
    case 'review':
      return 'Независимое ревью изменений в фоне.';
    default:
      return null;
  }
}

function HandoffRunCard() {
  const navigate=useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const compact = useIsCompactViewport();
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const [savingResearch,setSavingResearch] = useState(false);
  const [repeating,setRepeating] = useState(false);
  const [fixingRecovery,setFixingRecovery] = useState(false);
  const [ids,setIds] = useState('');
  const [outcomeComment,setOutcomeComment] = useState('');
  const [coordinatorComment,setCoordinatorComment] = useState('');
  const [readyComment,setReadyComment] = useState('');
  const [confirmDestructiveId,setConfirmDestructiveId] = useState<string | null>(null);
  const [error,setError] = useState('');
  const composer = useComposer();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : '';
  useEffect(() => {
    setExpandedOverride(null);
    setOutcomeComment('');
    setCoordinatorComment('');
    setReadyComment('');
    setIds('');
    setConfirmDestructiveId(null);
    setError('');
  }, [threadId]);
  const input = { threadId };
  const modeQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffMode', input, enabled: !!threadId });
  const mode = modeQuery.data;
  const run = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffStatus', input, enabled: !!threadId }).data;
  const draft = composer.draft;
  useEffect(() => {
    if (!mode) return;
    const id = threadId + '/' + mode.activation;
    const marker = draft.mentions.find(isHandoffPill);
    const content = marker ? draft.text.slice(0,marker.from) + draft.text.slice(marker.to) : draft.text;
    // Inject once on the first message that starts Handoff in an already-open thread
    // (resumed sessions keep their initial system prompt); never on subsequent turns.
    const needed = mode.mode === 'armed' && (!!content.trim() || !!draft.attachments.length);
    if (marker && (!needed || marker.kind !== 'plugin' || marker.id !== id)) {
      removeModePills(composer, isHandoffPill);
    } else if (needed && !marker) {
      composer.replace(current => ({
        text: '@Handoff' + current.text,
        mentions: [{kind:'plugin',pluginId:'aif-chat',provider:'handoff',id,label:'Handoff',from:0,to:8},
          ...current.mentions.map(m => ({...m,from:m.from+8,to:m.to+8}))],
      }));
    }
  }, [composer, draft, mode, threadId]);
  // A finished run still needs its owner's decision until the result is approved.
  const current = mode?.mode === 'active' || mode?.mode === 'stopping' || (mode?.mode === 'off' && run?.phase === 'done') ? run : null;
  const outcome = experimental_useRpcQuery({contract:rpcContract,method:'handoffOutcome',input,enabled:!!current}).data;
  const attempts = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffAttempts', input, enabled: !!current }).data;
  const settings = experimental_useRpcQuery({contract:rpcContract,method:'handoffSettings',input:{threadId,scope:'task'},enabled:current?.phase==='plan_ready'}).data;
  if (mode?.mode === 'off' && mode.reason && !current) return <p role="alert">{mode.reason}</p>;
  if (!mode || (mode.mode === 'off' && !current)) return null;
  const stage = current
    ? (current.phase === 'grilling' && mode.research ? researchStage(mode.research) : (handoffStageLabels[current.phase] ?? current.phase))
    : mode.research && mode.mode === 'armed'
      ? researchStage(mode.research)
      : undefined;
  const expanded = expandedOverride !== null ? expandedOverride : !compact;
  const activeWorkers = (attempts ?? []).filter(a => ['sent', 'reserved', 'uncertain'].includes(a.state));
  const needsDecision = !!(current && (
    current.phase === 'done'
    || outcome?.manual
    || (current.phase === 'implementing' && outcome?.coordinatorTask)
    || (current.phase === 'plan_ready' && settings?.effective.control === 'manual')
    || (current.phase === 'improving' && current.question)
  ));
  const recoveryFixRunning = outcome?.recoveryFix?.state === 'running';
  const isRunningInBg = !!(current && !current.stopping && (
    recoveryFixRunning || (!needsDecision && (
      activeWorkers.length > 0 || ['planning', 'improving', 'plan_ready', 'implementing', 'verify', 'review'].includes(current.phase)
    ))
  ));
  const statusPill = current?.stopping
    ? { label: 'Останавливается…', tone: 'muted' as const, pulse: false }
    : recoveryFixRunning
      ? { label: 'Исправляет в фоне', tone: 'live' as const, pulse: true }
      : needsDecision
        ? { label: current?.phase === 'done' ? 'Готово' : 'Нужно решение', tone: 'accent' as const, pulse: false }
        : isRunningInBg
          ? { label: activeWorkers.length > 1 ? `В фоне: ${activeWorkers.length}` : 'Работает в фоне', tone: 'live' as const, pulse: true }
          : current?.phase === 'grilling' && current.question
            ? { label: 'Ждёт ответа', tone: 'muted' as const, pulse: false }
            : current?.taskId
              ? { label: `Задача ${current.taskId}`, tone: 'muted' as const, pulse: false }
              : null;
  const stepIndex = current ? handoffPipelineStep(current.phase) : -1;
  const showExploreStep = !!(current && (current.phase === 'grilling' || mode.research?.explore !== false));
  const pipelineSteps = current ? [
    ...(showExploreStep ? [{ idx: 0, label: 'Исследование' }] : []),
    { idx: 1, label: 'План' },
    { idx: 2, label: 'Код' },
    { idx: 3, label: 'Проверка' },
    { idx: 4, label: 'Ревью' },
    { idx: 5, label: 'Готово' },
  ] : [];
  const activityHint = current && !current.stopping && !needsDecision && !current.reason && !current.question
    ? handoffActivityHint(current.phase, activeWorkers.length, current.taskId ?? null)
    : null;
  return <section aria-label="Run Handoff" className={cn('flex min-w-0 flex-col rounded-xl border border-primary/25 bg-card text-sm shadow-xs', compact ? 'gap-1.5 px-2.5 py-1.5' : 'gap-1.5 px-3 py-2.5')} aria-live="polite">
    <div className="flex min-w-0 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-5 shrink-0 place-items-center rounded-md text-white" style={{ background: '#8B2D8B' }}>
          <HandoffIcon className="size-3" />
        </span>
        <strong className="truncate text-[13px] font-semibold leading-snug text-foreground">
          {stage ? 'Handoff · ' + stage : 'Handoff'}
        </strong>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {!compact && current && ['verify', 'review'].includes(current.phase) && (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
            Verify {current.verifyRound}/{current.verifyLimit} · Review {current.reviewRound}/{current.reviewLimit}
          </span>
        )}
        {statusPill && (
          <span className={cn(
            'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums',
            statusPill.tone === 'live'
              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
              : statusPill.tone === 'accent'
                ? 'bg-primary/15 text-primary'
                : 'bg-muted text-muted-foreground',
          )}>
            {statusPill.pulse && <span className="inline-block size-1.5 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden="true" />}
            {statusPill.label}
          </span>
        )}
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? 'Свернуть панель Handoff' : 'Развернуть панель Handoff'}
          onClick={() => setExpandedOverride(prev => !(prev !== null ? prev : !compact))}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
    {expanded && <div className={cn('flex min-w-0 flex-col gap-1.5', compact ? 'max-h-[38dvh] overflow-y-auto overscroll-contain pt-0.5' : 'max-h-[40dvh] overflow-y-auto overscroll-contain')}>
    {mode.reason && <span className="break-words text-xs text-muted-foreground">{mode.reason}</span>}
    {mode.mode === 'armed' && mode.research?.offered && <fieldset className="m-0 grid min-w-0 border-0 p-0" disabled={savingResearch}>
      <ResearchControls thread value={mode.research} environmentId={mode.research.environmentId} change={async patch => {
        if (savingResearch || !mode.activation) return;
        setSavingResearch(true); setError('');
        try { await rpc.call('setThreadResearch',{threadId,activation:mode.activation,patch}); await modeQuery.refetch(); }
        catch (e) { setError(e instanceof Error ? e.message : String(e)); }
        finally { setSavingResearch(false); }
      }} /></fieldset>}
    {mode.mode === 'armed' && error && <Callout tone="error" role="alert">{error}</Callout>}
    {mode.mode === 'armed' && <span className="text-xs text-muted-foreground">{mode.research?.explore === false ? 'Отправьте задачу для планирования.' : 'Отправьте задачу для исследования.'}</span>}
    {current && <>
      {pipelineSteps.length > 0 && (
        <ol aria-label="Этапы Handoff" className="m-0 flex list-none flex-wrap items-center gap-1 p-0 text-[11px]">
          {pipelineSteps.map((step, i) => {
            const done = step.idx < stepIndex || current.phase === 'verified';
            const activeStep = step.idx === stepIndex && current.phase !== 'verified';
            return <Fragment key={step.idx}>
              {i > 0 && <span className="text-muted-foreground/40 select-none" aria-hidden="true">→</span>}
              <li
                aria-current={activeStep ? 'step' : undefined}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 leading-tight',
                  activeStep
                    ? 'bg-primary/15 font-medium text-primary'
                    : done
                      ? 'text-muted-foreground'
                      : 'text-muted-foreground/50',
                )}
              >
                {done && <span aria-hidden="true">✓</span>}
                {activeStep && isRunningInBg && <span className="inline-block size-1.5 animate-pulse rounded-full bg-primary motion-reduce:animate-none" aria-hidden="true" />}
                <span>{step.label}</span>
              </li>
            </Fragment>;
          })}
        </ol>
      )}
      {activityHint && <p className="m-0 text-xs text-muted-foreground">{activityHint}</p>}
      {current.taskId && !activityHint?.includes(`задача ${current.taskId}`) && <small className="text-xs font-medium text-muted-foreground">Задача {current.taskId}</small>}
      {current.reason && !(['done', 'verified'].includes(current.phase) && outcome?.summary?.startsWith(current.reason)) && <span className="break-words text-xs text-muted-foreground">{current.reason}</span>}
      {current.phase === 'grilling' && !current.question && !outcome?.manual && (() => {
        const quickActions = handoffGrillingQuickActions(current.reason);
        if (!quickActions.length) return null;
        return (
          <div role="group" aria-label="Быстрые ответы для интервью" className="flex flex-wrap items-center gap-1.5">
            {quickActions.map(action => (
              <button
                key={action.id}
                type="button"
                disabled={fixingRecovery}
                onClick={async () => {
                  if (fixingRecovery) return;
                  setFixingRecovery(true);
                  setError('');
                  const savedDraft = composer.draft.text || composer.draft.mentions.length
                    ? { text: composer.draft.text, mentions: composer.draft.mentions }
                    : null;
                  try {
                    flushSync(() => composer.replace({ text: action.prompt, mentions: [] }));
                    await composer.submit({ experimental_mode: 'queue-if-active' });
                  } catch (e) {
                    setError(e instanceof Error ? e.message : String(e));
                  } finally {
                    if (savedDraft) composer.replace(savedDraft);
                    setFixingRecovery(false);
                  }
                }}
                className={cn(
                  'inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors disabled:pointer-events-none disabled:opacity-50',
                  action.recommended
                    ? 'border-primary/45 bg-card font-medium text-foreground hover:bg-primary/10'
                    : 'border-border/80 bg-card text-foreground hover:bg-muted',
                )}
              >
                <span className="truncate">{action.label}</span>
                {action.recommended && (
                  <span className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                    Рекомендуемый
                  </span>
                )}
              </button>
            ))}
          </div>
        );
      })()}
      {current.phase === 'grilling' && !current.question && !outcome?.manual && error && <Callout tone="error" role="alert">{error}</Callout>}
      {current.question && (
        current.phase === 'grilling'
          ? <span className="text-xs text-muted-foreground">Ответьте на вопросы исследования выше, чтобы перейти к планированию.</span>
          : <p className="m-0 break-words text-xs text-foreground">{current.question}</p>
      )}
      {activeWorkers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {activeWorkers.map(a => {
            const roleLabel = handoffRoleLabels[a.role] ?? a.role;
            const taskSuffix = a.taskId ? ` · Задача ${a.taskId}` : '';
            const modelName = handoffAttemptModel(a);
            const label = `${roleLabel}${taskSuffix}${modelName ? ' · ' + modelName : ''}`;
            const statusText = a.reason ? ` · ${a.reason}` : !a.threadId ? ' · ожидает запуска' : '';
            const dotClass = a.reason
              ? 'bg-amber-500'
              : 'animate-pulse bg-emerald-500 motion-reduce:animate-none';
            return a.threadId ? (
              <button
                key={a.id}
                type="button"
                title={`Открыть фоновый тред ${a.threadId}`}
                onClick={() => navigate.toThread(a.threadId!, { split: true })}
                className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-muted/50 px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-muted"
              >
                <span className={cn('inline-block size-1.5 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
                <span className="truncate font-medium">{label}</span>
                {statusText && <span className="truncate text-muted-foreground">{statusText}</span>}
                <Icon name="ExternalLink" className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            ) : (
              <span
                key={a.id}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs text-muted-foreground"
              >
                <span className={cn('inline-block size-1.5 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
                <span className="truncate">{label}{statusText}</span>
              </span>
            );
          })}
        </div>
      )}
      {['done','verified'].includes(current.phase) && outcome?.summary && <p className="m-0 break-words text-xs text-muted-foreground">{outcome.summary}</p>}
      {outcome && (current.phase==='done'||outcome.manual) && (() => {
        const guidance = current.phase !== 'done' && outcome.manual
          ? handoffRecoveryGuidance(current.reason, current.phase, current.taskId, { isRecovery: outcome.recovery })
          : null;
        return <div className="flex flex-col gap-2">
          {outcome.recoveryFix?.state === 'running' ? (
            <div className="flex flex-col gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/8 p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <span className="inline-block size-1.5 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden="true" />
                  Агент выполняет: {outcome.recoveryFix.label}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => navigate.toThread(outcome.recoveryFix!.threadId, { split: true })}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card px-2 py-0.5 text-xs text-foreground hover:bg-muted"
                  >
                    <span>Открыть тред</span>
                    <Icon name="ExternalLink" className="size-3 text-muted-foreground" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={fixingRecovery}
                    onClick={async () => {
                      if (fixingRecovery) return;
                      setFixingRecovery(true);
                      setError('');
                      try {
                        await rpc.call('cancelHandoffRecoveryFix', { threadId, runId: current.id, revision: current.revision });
                      } catch (e) {
                        setError(e instanceof Error ? e.message : String(e));
                      } finally {
                        setFixingRecovery(false);
                      }
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-destructive/40 bg-card px-2 py-0.5 text-xs text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
                  >
                    Остановить агента
                  </button>
                </div>
              </div>
              <p className="m-0 text-xs text-muted-foreground">
                После завершения Handoff автоматически продолжит работу с текущего этапа.
              </p>
            </div>
          ) : guidance && (
            <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/35 p-2">
              {outcome.recoveryFix?.state === 'failed' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-2 py-1 text-xs text-destructive">
                  <span>{outcome.recoveryFix.error ?? 'Агент не смог завершить исправление.'}</span>
                  <button
                    type="button"
                    onClick={() => navigate.toThread(outcome.recoveryFix!.threadId, { split: true })}
                    className="inline-flex cursor-pointer items-center gap-1 underline"
                  >
                    Открыть тред
                  </button>
                </div>
              )}
              <p className="m-0 text-xs leading-snug text-muted-foreground">{guidance.hint}</p>
              <div role="group" aria-label="Варианты продолжения" className="flex flex-wrap items-center gap-1.5">
                {guidance.options.map(opt => {
                  const selected = opt.mode === 'fill_comment' && outcomeComment.trim() === opt.comment.trim();
                  const awaitingConfirm = !!opt.destructive && confirmDestructiveId === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={fixingRecovery}
                      aria-pressed={opt.mode === 'fill_comment' ? selected : undefined}
                      onClick={async () => {
                        if (fixingRecovery) return;
                        if (opt.mode === 'fill_comment') {
                          setConfirmDestructiveId(null);
                          setOutcomeComment(opt.comment);
                          setError('');
                          return;
                        }
                        if (opt.destructive && confirmDestructiveId !== opt.id) {
                          setConfirmDestructiveId(opt.id);
                          setError('');
                          return;
                        }
                        setConfirmDestructiveId(null);
                        setFixingRecovery(true);
                        setError('');
                        try {
                          if (opt.mode === 'agent_fix' && opt.instruction) {
                            await rpc.call('handoffRecoveryFix', {
                              threadId,
                              runId: current.id,
                              revision: current.revision,
                              label: opt.label,
                              instruction: opt.instruction,
                              resumeComment: opt.comment,
                            });
                          } else {
                            await rpc.call('outcomeAction', {
                              threadId,
                              runId: current.id,
                              revision: current.revision,
                              action: opt.mode === 'reverify' ? 'reverify' : 'restart',
                              comment: opt.comment,
                            });
                          }
                          setOutcomeComment('');
                        } catch (e) {
                          setError(e instanceof Error ? e.message : String(e));
                        } finally {
                          setFixingRecovery(false);
                        }
                      }}
                      className={cn(
                        'inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors disabled:pointer-events-none disabled:opacity-50',
                        awaitingConfirm
                          ? 'border-destructive bg-destructive/15 font-medium text-destructive hover:bg-destructive/20'
                          : selected
                            ? 'border-primary bg-primary/12 font-medium text-foreground'
                            : opt.recommended
                              ? 'border-primary/45 bg-card font-medium text-foreground hover:bg-primary/10'
                              : 'border-border/80 bg-card text-foreground hover:bg-muted',
                      )}
                    >
                      <span className="truncate">{awaitingConfirm ? `Подтвердить: ${opt.label}` : opt.label}</span>
                      {opt.recommended && !awaitingConfirm && (
                        <span className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                          Рекомендуемый
                        </span>
                      )}
                    </button>
                  );
                })}
                {confirmDestructiveId && (
                  <button
                    type="button"
                    onClick={() => setConfirmDestructiveId(null)}
                    className="inline-flex cursor-pointer items-center rounded-md border border-border/70 px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
                  >
                    Отмена
                  </button>
                )}
              </div>
            </div>
          )}
          {!recoveryFixRunning && <>
          <Input
            aria-label="Описание исправления"
            placeholder={guidance ? guidance.placeholder : 'Task N и описание исправления'}
            value={outcomeComment}
            onChange={event=>setOutcomeComment(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {(current.phase==='done'?['approve_done','request_changes'] as const:outcome?.manualReview?['restart','approve_done'] as const:['restart'] as const).map(action=>
              <Button key={action} size="sm" variant={(action==='approve_done' && current.phase==='done') || (action==='restart' && !!outcomeComment.trim()) ? 'default' : 'outline'} disabled={fixingRecovery || (action!=='approve_done'&&!outcomeComment.trim())} onClick={async()=>{
                if (fixingRecovery) return;
                setFixingRecovery(true);
                try{await rpc.call('outcomeAction',{threadId,runId:current.id,revision:current.revision,action,comment:outcomeComment});setOutcomeComment('');setConfirmDestructiveId(null);setError('');}
                catch(e){setError(e instanceof Error?e.message:String(e));}
                finally{setFixingRecovery(false);}
              }}>{{approve_done:current.phase==='review'?'Принять без доработки':'Подтвердить результат',request_changes:'Запросить изменения',restart:'Возобновить после разбора'}[action]}</Button>)}
            {current.phase === 'done' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={repeating}
                onClick={async () => {
                  if (repeating) return;
                  const selected = composer.selection;
                  if (!selected?.providerId) {
                    setError('Для повтора цикла Handoff выберите провайдера и модель в поле ввода.');
                    return;
                  }
                  setRepeating(true);
                  setError('');
                  try {
                    await rpc.call('outcomeAction', { threadId, runId: current.id, revision: current.revision, action: 'approve_done', comment: '' });
                    try {
                      await rpc.call('enableHandoff', {
                        threadId,
                        previous: selected.model ? {
                          providerId: selected.providerId,
                          model: selected.model,
                          reasoningLevel: selected.reasoningLevel ?? null,
                          ...(selected.serviceTier ? { serviceTier: selected.serviceTier } : {}),
                        } : null,
                      });
                    } catch (e) {
                      const msg = e instanceof Error ? e.message : String(e);
                      toast.error(`Результат подтверждён, но не удалось запустить новый цикл Handoff: ${msg}`);
                    }
                    setOutcomeComment('');
                    await modeQuery.refetch();
                  } catch (e) {
                    setError(e instanceof Error ? e.message : String(e));
                  } finally {
                    setRepeating(false);
                  }
                }}
              >
                Повторить цикл Handoff
              </Button>
            )}
          </div>
          </>}
          {error && <span role="alert">{error}</span>}
        </div>;
      })()}
      {current.phase==='implementing' && outcome?.coordinatorTask && <div className="flex flex-col gap-1.5">
        <p className="m-0 text-xs">Task {outcome.coordinatorTask.id} · {outcome.coordinatorTask.title}</p>
        <Input aria-label="Результат действия владельца" value={coordinatorComment} onChange={event=>setCoordinatorComment(event.target.value)} />
        <div className="flex flex-wrap items-center gap-1.5">
        {(outcome.coordinatorTask.canWaive?[false,true]:[false]).map(waived=>
          <Button key={String(waived)} size="sm" variant="outline" disabled={fixingRecovery || !coordinatorComment.trim()} onClick={async()=>{
            if (fixingRecovery) return;
            setFixingRecovery(true);
            try{
              await rpc.call('coordinatorAction',{threadId,runId:current.id,revision:current.revision,taskId:outcome.coordinatorTask!.id,result:coordinatorComment,waived});
              setCoordinatorComment('');setError('');
            }catch(e){setError(e instanceof Error?e.message:String(e));}
            finally{setFixingRecovery(false);}
          }}>{waived?'Продолжить без коммита':'Подтвердить выполненное действие'}</Button>)}
        </div>
        {error && <span role="alert">{error}</span>}
      </div>}
      {current.phase==='plan_ready' && settings?.effective.control==='manual' && <div className="flex flex-col gap-1.5">
        <Input aria-label="Комментарий к плану" value={readyComment} onChange={event=>setReadyComment(event.target.value)} />
        <div className="flex flex-wrap items-center gap-1.5">
        {([['start_implementation','Начать реализацию'],['request_replanning','Вернуть на планирование'],['fast_fix','Исправить план']] as const).map(([action,label])=>
          <Button key={action} size="sm" variant="outline" disabled={fixingRecovery || (action!=='start_implementation' && !readyComment.trim())} onClick={async()=>{
            if (fixingRecovery) return;
            setFixingRecovery(true);
            try { await rpc.call('readyAction',{threadId,runId:current.id,revision:current.revision,action,comment:readyComment}); setReadyComment('');setError(''); }
            catch(e){setError(e instanceof Error?e.message:String(e));}
            finally{setFixingRecovery(false);}
          }}>{label}</Button>)}
        </div>
        {error && <span role="alert">{error}</span>}
      </div>}
      {current.phase === 'improving' && current.question && <div className="flex flex-col gap-1.5">
        <Input aria-label="ID поправок" value={ids} onChange={event => setIds(event.target.value)} />
        <div className="flex flex-wrap items-center gap-1.5">
        {(['Все','Выбранные ID','Ничего'] as const).map(label => <Button key={label} size="sm" variant="outline" disabled={fixingRecovery || (label==='Выбранные ID' && !ids.trim())} onClick={async () => {
          if (fixingRecovery) return;
          setFixingRecovery(true);
          try { await rpc.call('chooseImprovements',{threadId,runId:current.id,revision:current.revision,ids:label==='Все'?'all':label==='Ничего'?[]:ids.trim().split(/[,\s]+/)}); setError(''); }
          catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          finally { setFixingRecovery(false); }
        }}>{label}</Button>)}
        </div>
        {error && <span role="alert">{error}</span>}
      </div>}
      <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5 text-xs text-muted-foreground">
        {(() => {
          const workerSources = (outcome?.sources ?? []).filter(s => s.threadId !== threadId && s.role !== 'grilling');
          return workerSources.length > 0 && <details className="group min-w-0">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
              <span>Отчёты исполнителей · {workerSources.length}</span>
            </summary>
            <ol aria-label="Хронология исполнителей" className="m-0 flex list-none flex-wrap items-center gap-1 pt-1.5 pl-5">
              {workerSources.map((s, i) => {
                const { label, title } = handoffSourcePresentation(s, i, workerSources);
                return <Fragment key={`${s.role}:${s.taskId ?? ''}:${s.threadId}:${i}`}>
                  {i > 0 && <span className="text-[11px] text-muted-foreground/45 select-none" aria-hidden="true">→</span>}
                  <li className="min-w-0 max-w-full">
                    <button
                      type="button"
                      title={title}
                      onClick={() => navigate.toThread(s.threadId, { split: true })}
                      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-left text-[11px] font-medium text-foreground transition-colors hover:border-border hover:bg-muted"
                    >
                      <span className="truncate">{label}</span>
                      <Icon name="ExternalLink" className="size-2.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
                    </button>
                  </li>
                </Fragment>;
              })}
            </ol>
          </details>;
        })()}
        <details className="group min-w-0">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
            <span>Данные запуска</span>
          </summary>
          <div className="grid gap-1 break-all pt-1 pl-5 text-[11px] text-muted-foreground">
            <span>ID запуска · <code className="text-foreground/80">{current.id}</code></span>
            {current.planVersion && <span>Версия плана · <code className="text-foreground/80">{current.planVersion}</code></span>}
            {current.candidate && <span>Кандидат · <code className="text-foreground/80">{current.candidate}</code></span>}
          </div>
        </details>
      </div>
    </>}
    </div>}
  </section>;
}

function InlineModeButtons() {
  return <AifModeAction />;
}

function AifModeAction() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const envHint = projectId ? composerEnvHint(composer.selection?.environment) : {};
  const envHintKey = JSON.stringify(envHint);
  useEffect(() => {
    if (projectId) setNewThreadEnvHint(projectId, envHint);
  }, [projectId, envHintKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const modeInput = aifModeInput(threadId, projectId, envHint);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'aifMode', input: modeInput, enabled: !!threadId || !!projectId });
  const workflowQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'workflowMode', input: modeInput, enabled: !!threadId || !!projectId });
  const workflowView: WorkflowModeView | null = threadId || projectId ? workflowQuery.data ?? null : null;
  const [written, setView] = useState<{ on: boolean; configured: boolean | null; projectId: string; needsActivation?: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [actionError, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setView(null); }, [query.data, workflowView?.mode]);
  const view = threadId || projectId ? written ?? query.data ?? null : null;
  const error = actionError || (query.error ? query.error.message : '');
  const handoff = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffMode', input: { threadId: threadId ?? '' }, enabled: !!threadId });
  const fresh = useNewHandoff(composer);
  const localFactory = !!projectId && composer.draft.mentions.some(isLocalFactoryPill);
  const mode = handoff.data;
  const [confirm, setConfirm] = useState(false);
  const hasProvider = !!composer.selection?.providerId;
  useEffect(() => {
    if (!projectId || threadId || !workflowView || workflowQuery.isFetching || workflowView.projectId !== projectId) return;
    if (composer.isSubmitting || fresh.busy) return;
    const key = composer.key;
    const changes = newHandoffChanges.get(key) ?? {};
    const autoKey = `${workflowView.scopeKey}:${workflowView.mode}`;
    if (changes.autoScope === autoKey) return;
    if (workflowView.mode === 'handoff') {
      if (!hasProvider || localFactory) return;
      changes.autoScope = autoKey;
      newHandoffChanges.set(key, changes);
      if (fresh.on && fresh.draft?.projectId === projectId) return;
      changes.autoArmedScope = autoKey;
      void fresh.change(true).then(ok => {
        if (!ok) {
          const cur = newHandoffChanges.get(key);
          if (cur?.autoArmedScope === autoKey) delete cur.autoArmedScope;
        }
      });
      return;
    }
    const hadAuto = !!changes.autoArmedScope && changes.autoArmedScope !== autoKey;
    changes.autoScope = autoKey;
    delete changes.autoArmedScope;
    newHandoffChanges.set(key, changes);
    if (hadAuto && fresh.on) void fresh.change(false);
  }, [composer.isSubmitting, composer.key, fresh, hasProvider, localFactory, projectId, threadId, workflowQuery.isFetching, workflowView]);
  const rememberMode = (nextMode: WorkflowMode) =>
    rpc.call('setWorkflowMode', { ...modeInput, mode: nextMode }).catch(() => {});
  const markManualDraftScope = () => {
    if (!projectId) return;
    const changes = newHandoffChanges.get(composer.key) ?? {};
    if (workflowView?.scopeKey) changes.autoScope = `${workflowView.scopeKey}:${workflowView.mode}`;
    delete changes.autoArmedScope;
    newHandoffChanges.set(composer.key, changes);
  };
  useEffect(() => {
    if (threadId && mode && mode.mode !== 'off') removeModePills(composer);
  }, [composer, mode, threadId]);
  async function enableHandoffNow() {
    if (pending) return;
    if (!threadId) {
      markManualDraftScope();
      const ok = await fresh.change(true);
      if (ok) void rememberMode('handoff');
      return;
    }
    const selected = composer.selection;
    if (!selected?.providerId) { setError('Для Handoff нужен открытый тред с выбранным провайдером.'); return; }
    setPending(true); setError('');
    try {
      await rpc.call('enableHandoff', {
        threadId,
        previous: selected.model ? { providerId: selected.providerId, model: selected.model, reasoningLevel: selected.reasoningLevel ?? null, ...(selected.serviceTier ? { serviceTier: selected.serviceTier } : {}) } : null,
      });
      await handoff.refetch();
      await workflowQuery.refetch();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setPending(false); }
  }
  async function stopHandoff(toAif: boolean) {
    if (!threadId) {
      markManualDraftScope();
      if (fresh.on && await fresh.change(false, undefined, toAif)) {
        setConfirm(false);
        await rememberMode(toAif ? 'aif' : 'off');
        await workflowQuery.refetch();
      }
      return;
    }
    setPending(true); setError('');
    try {
      await rpc.call('stopHandoff', { threadId, toAif, remember: true });
      if (toAif) await rememberMode('aif');
      setConfirm(false);
      await handoff.refetch();
      await query.refetch();
      await workflowQuery.refetch();
    }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setPending(false); }
  }
  async function setAifEnabled(on: boolean) {
    if (pending || fresh.busy || !view) return;
    if (!on && localFactory) { removeModePills(composer, isLocalFactoryPill); return; }
    if (on && threadId && view.configured === false) {
      panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } });
      return;
    }
    const input = threadId
      ? { threadId, on }
      : projectId
        ? { projectId, ...envHint, on }
        : null;
    if (!input) return;
    markManualDraftScope();
    setPending(true); setError('');
    try {
      const next = await rpc.call('setAifMode', input);
      if (!mounted.current) return;
      setView(next);
      if (threadId && !next.on) removeModePills(composer);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (mounted.current) setError(message);
    } finally { if (mounted.current) setPending(false); }
  }
  const handoffOn = threadId ? !!mode && mode.mode !== 'off' : fresh.on;
  const factoryOn = (localFactory || !!view?.on) && !handoffOn;
  const currentMode: WorkflowMode = handoffOn ? 'handoff' : factoryOn ? 'aif' : 'off';
  const isOn = currentMode !== 'off';
  const preferredActiveMode: 'aif' | 'handoff' =
    workflowView?.mode === 'handoff'
      ? 'handoff'
      : workflowView?.mode === 'aif'
        ? 'aif'
        : workflowView?.lastActiveMode === 'handoff'
          ? 'handoff'
          : 'aif';

  async function toggleMode() {
    if (pending || fresh.busy) return;
    if (handoffOn) {
      if (threadId && mode?.mode === 'active') { setConfirm(true); return; }
      await stopHandoff(false);
      return;
    }
    if (factoryOn) {
      await setAifEnabled(false);
      return;
    }
    if (preferredActiveMode === 'handoff') {
      await enableHandoffNow();
      return;
    }
    await setAifEnabled(true);
  }

  // On touch, losing editor focus can collapse BB's toolbar before the native click.
  const keepComposerFocus = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'touch') event.preventDefault();
  };
  const scopeNoun = workflowView?.scopeLevel === 'section' ? 'этого раздела' : 'проекта';
  const needsAifView = !handoffOn && preferredActiveMode === 'aif';
  const triggerDisabled = pending || fresh.busy || (!threadId && !projectId)
    || (needsAifView && !view)
    || (!!threadId && mode?.mode === 'stopping');
  const buttonStyle = currentMode === 'aif'
    ? { background: '#EA580C', color: '#fff' }
    : currentMode === 'handoff'
      ? { background: '#8B2D8B', color: '#fff' }
      : undefined;
  const showHandoffIcon = currentMode === 'handoff' || (currentMode === 'off' && preferredActiveMode === 'handoff');
  const triggerTitle = error
    || mode?.reason
    || (!threadId && !projectId ? 'Сначала выберите проект' : '')
    || (threadId && view?.configured === false && preferredActiveMode === 'aif' ? 'В проекте нет AI Factory — откройте вкладку, чтобы установить' : '')
    || (currentMode === 'aif'
      ? `AI Factory включён (${scopeNoun}) — нажмите, чтобы выключить`
      : currentMode === 'handoff'
        ? `Handoff включён (${scopeNoun}) — нажмите, чтобы выключить`
        : preferredActiveMode === 'handoff'
          ? `Включить Handoff (${scopeNoun}) · сейчас 0 токенов инструкции`
          : `Включить AI Factory (${scopeNoun}) · сейчас 0 токенов инструкции`);

  return <>
    <button
      type="button"
      aria-label="Режим работы AI Factory"
      aria-pressed={isOn}
      data-mode={currentMode}
      title={triggerTitle}
      disabled={triggerDisabled}
      onPointerDown={keepComposerFocus}
      onClick={() => void toggleMode()}
      style={buttonStyle}
      className={cn(
        'aif-mode-button grid size-7 cursor-pointer place-items-center rounded-md outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50',
        isOn ? 'hover:brightness-110' : 'text-muted-foreground hover:bg-state-hover hover:text-foreground',
      )}
    >
      {showHandoffIcon ? <HandoffIcon className="size-4" /> : <FactoryIcon className="size-4" />}
    </button>
    {(actionError || fresh.error) && <span role="alert" className="text-xs">{actionError || fresh.error}</span>}
    {confirm && <Dialog open={confirm} onOpenChange={setConfirm}><DialogContent>
      <DialogTitle>Остановить активный Handoff?</DialogTitle>
      <DialogFooter>
        <Button variant="outline" onClick={() => setConfirm(false)}>Продолжить Handoff</Button>
        <Button disabled={pending || fresh.busy} onClick={() => void stopHandoff(false)}>Остановить Handoff</Button>
      </DialogFooter>
    </DialogContent></Dialog>}
  </>;
}

/** Composer banner (invisible): a typed `@AI Factory` never stays in a `/aif-…` command, where its text would become arguments. */
function AifPillStripper() {
  const composer = useComposer();
  const strip = isCommandDraft(composer.draft) && composer.draft.mentions.some(isAifPill);
  useEffect(() => { if (strip) removeModePills(composer); }, [composer, strip]);
  return null;
}

/** Pre-thread settings panel registered in the New thread right side panel Actions list. */
function NewThreadWorkflowPanel({ projectId }: PluginNewThreadPanelProps) {
  const [showHints, setShowHints] = useState(false);
  const [, setHintVersion] = useState(0);
  useEffect(() => {
    const onHint = () => setHintVersion(v => v + 1);
    newThreadEnvListeners.add(onHint);
    return () => { newThreadEnvListeners.delete(onHint); };
  }, []);
  const hint: ScopeEnvHint = projectId ? (newThreadEnvHints.get(projectId) ?? {}) : {};
  const target: SettingsTarget = projectId ? { projectId, ...hint } : {};
  const workflowQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'workflowMode',
    input: target,
    enabled: !!projectId,
  });
  const activeMode: WorkflowMode = workflowQuery.data?.mode ?? 'off';
  return (
    <SurfaceProvider value="panel">
      <div className="aif-panel h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain bg-muted/40 @container/aif px-1.5 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-3 sm:pt-3">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex min-w-0 items-center gap-2">
              <FactoryIcon className="size-4 shrink-0 text-primary" />
              <strong className="truncate text-sm font-semibold text-foreground">AI Factory · Настройки</strong>
            </div>
            <button
              type="button"
              aria-label="Показать подсказки к настройкам"
              aria-pressed={showHints}
              onClick={() => setShowHints(v => !v)}
              className={cn(
                'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-xs font-semibold transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                showHints ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
            >
              ?
            </button>
          </div>
          {!projectId ? (
            <Section label="AI Factory" title="Выберите проект">
              <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                Выберите проект в окне нового треда, чтобы посмотреть и настроить режим работы, исполнителей и цикл Handoff до старта чата.
              </p>
            </Section>
          ) : (
            <>
              <WorkflowModeSection target={target} showHints={showHints} />
              <DelegationSection
                target={target}
                environmentId={hint.environmentId ?? null}
                hostId={hint.hostId ?? null}
                busy={false}
                showPlanner={activeMode === 'handoff'}
                showHints={showHints}
              />
              <HandoffSettings
                target={target}
                environmentId={hint.environmentId ?? null}
                hostId={hint.hostId ?? null}
                activeMode={activeMode}
                showHints={showHints}
              />
              <Section label="Дополнительно" title="Дополнительно">
                <ChipScoringRow showHints={showHints} />
              </Section>
            </>
          )}
        </div>
      </div>
    </SurfaceProvider>
  );
}

/** Plugin settings page section: previews exact tools, skills and system instructions injected per mode. */
function SystemInstructionsSection() {
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'systemInstructionsPreview', input: {} });
  const [mode, setMode] = useState<WorkflowMode>('aif');
  const data = query.data;
  if (query.error) {
    return <Callout tone="error" role="alert">{query.error.message}</Callout>;
  }
  if (!data) {
    return <p className="m-0 text-xs text-muted-foreground">Загружаю системные инструкции…</p>;
  }
  const selected = data.modes[mode];
  const hasInstructions = selected.instructions.trim().length > 0;
  return <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
    {!data.enabled && (
      <Callout tone="info">
        Переключатель «Карточки AI Factory в чате» выключен — плагин сейчас передаёт 0 токенов системных инструкций, инструментов и навыков во всех режимах.
      </Callout>
    )}
    <SegmentedControl
      value={mode}
      translate="no"
      options={[
        { value: 'aif', label: 'AI Factory' },
        { value: 'handoff', label: 'Handoff' },
        { value: 'off', label: 'Выкл' },
      ]}
      onChange={setMode}
      ariaLabel="Режим системной инструкции"
    />
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Badge variant="outline" className="font-normal">
        Инструменты: {selected.tools.length ? selected.tools.join(', ') : 'нет'}
      </Badge>
      <Badge variant="outline" className="font-normal">
        Навыки: {selected.skills.length ? selected.skills.join(', ') : 'нет'}
      </Badge>
      <Badge variant={hasInstructions ? 'secondary' : 'outline'} className="font-normal">
        {hasInstructions ? `${selected.instructions.length} симв.` : '0 токенов'}
      </Badge>
    </div>
    {selected.stageNote && (
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{selected.stageNote}</p>
    )}
    {hasInstructions ? (
      <pre className="m-0 max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
        {selected.instructions}
      </pre>
    ) : (
      <p className="m-0 rounded-lg border border-dashed border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
        Пусто — ничего не добавляется в системное сообщение (0 токенов).
      </p>
    )}
  </div>;
}

export default definePluginApp(app => {
  app.slots.experimental_codeFenceRenderer({ id: 'gate-data', languages: ['aif-gate-result'], component: GateData });
  app.slots.experimental_codeFenceRenderer({ id: 'plan-document', languages: ['aif-plan'], component: PlanDocument });
  app.contentScripts.register({ id: 'plan-presentation', mount: mountPlanPresentation });
  app.composer.customize({ id: 'suggested-commands', scopes: ['thread'], banners: [{ id: 'commands', chrome: 'bare', component: SuggestedCommands }] });
  app.composer.customize({ id: 'aif-mode', scopes: ['new-thread', 'thread'], actions: [{ id: 'aif-mode', component: InlineModeButtons }], banners: [{ id: 'handoff-run', chrome: 'bare', component: ComposerRunCard }] });
  app.composer.customize({ id: 'aif-mode-pill', scopes: ['new-thread', 'thread'], banners: [{ id: 'aif-pill', chrome: 'bare', component: AifPillStripper }] });
  app.slots.messageDirective({ id: 'aif-chat', component: Directive });
  app.slots.settingsSection({
    id: 'system-instructions',
    title: 'Системные инструкции при старте сессии',
    description: 'Что плагин встраивает в первое системное сообщение агента в зависимости от выбранного режима.',
    component: SystemInstructionsSection,
  });
  app.slots.experimental_threadContextCardSection({ id: 'workflow', title: 'AI Factory', group: '9_aif', order: 10, component: ContextCard });
  app.experimental_icons.register({ name: 'aif-factory', component: FactoryIcon });
  app.slots.experimental_tab({ id: 'workflow', context: { kind: 'thread' }, availability: 'fixed', title: 'AI Factory', icon: 'aif-factory', layout: 'flush', component: WorkflowPanel });
  app.slots.experimental_newThreadPanelAction({
    id: 'workflow',
    title: 'AI Factory',
    icon: 'aif-factory',
    layout: 'flush',
    component: NewThreadWorkflowPanel,
  });
  app.slots.experimental_threadAction({
    id: 'open-workflow', title: 'AI Factory', icon: 'aif-factory', group: '0_aif', placement: 'header',
    item: ({ experimental_panel }) => ({
      label: 'AI Factory', icon: 'aif-factory', detail: 'Версии, workflow и прогресс проверок',
      run: () => { experimental_panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } }); },
    }),
  });
});
