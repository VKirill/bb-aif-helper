import { documentSchema, planOptions, destinationSchema, manifestSchema, evidenceSchema } from './handoff-plan-model.ts';
import { profileSchema, projectGitSchema, researchSchema, selection as roleSelection, scopeSchema, settingsSchema, settingsView } from './handoff-settings.ts';
import type { defineRpcContract as DefineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { CHECKER_ROLES, checkerToggleSchema, delegationChoiceSchema, delegationDefaultsSchema, delegationRoleSchema, delegationStateSchema, systemOneConnectionSchema } from './model.ts';
import { handoffRunSchema, requestSchema, runSchema, snapshotSchema, hostInputSchema, suggestionRequestSchema, suggestionActionSchema, suggestionsSchema, gateResultSchema, cardVisibilitySchema } from './model.ts';
import { SKIPPABLE_STEPS } from './readiness.ts';
import { WORKFLOW_MODES } from './aif-mode.ts';
import { CHIP_SCORING_TAG, projectTag, threadTag } from './live-updates.ts';
// The app bundle cannot import the server SDK at runtime; defineRpcContract is an identity helper.
const defineRpcContract: typeof DefineRpcContract = contract => contract;
export const delegationViewSchema = delegationStateSchema.extend({
  providers: z.array(z.object({ id: z.string(), name: z.string() })),
  children: z.array(z.object({ id: z.string(), title: z.string().nullable(), status: z.string(), providerId: z.string().nullable(), updatedAt: z.string(), worktree: z.boolean(),
    execution: z.object({ model: z.string(), reasoning: z.string().nullable() }).nullable(),
    fallback: z.object({ from: z.string(), to: z.string(), reason: z.string() }).nullable(),
    mismatch: z.string().nullable() })),
  defaults: delegationDefaultsSchema.nullable(),
  appliedDefaults: z.string().nullable(),
  checkersEnabled: checkerToggleSchema,
});
export const workspaceProbeSchema = z.object({
  exists: z.boolean(),
  configured: z.boolean(),
  isEmpty: z.boolean(),
  hasGit: z.boolean(),
  hasGitHead: z.boolean(),
});
export type WorkspaceProbe = z.infer<typeof workspaceProbeSchema>;
export const aifModeViewSchema = z.object({
  projectId: z.string(),
  on: z.boolean(),
  configured: z.boolean().nullable(),
  needsActivation: z.boolean().optional(),
  workspace: workspaceProbeSchema.nullable().optional(),
});
export const workflowModeSchema = z.enum(WORKFLOW_MODES);
export const workflowModeScopeInput = z.object({
  threadId: z.string().min(1).max(200).optional(),
  projectId: z.string().min(1).max(200).optional(),
  environmentId: z.string().min(1).max(200).optional(),
  hostId: z.string().min(1).max(200).optional(),
  path: z.string().min(1).max(4096).optional(),
  folderId: z.string().min(1).max(200).optional(),
}).strict();
export const workflowModeViewSchema = z.object({
  projectId: z.string(),
  mode: workflowModeSchema,
  scopeKey: z.string(),
  scopeLevel: z.enum(['project', 'section']),
  scopeLabel: z.string().nullable(),
  inherited: z.boolean(),
  projectMode: workflowModeSchema,
  lastActiveMode: z.enum(['aif', 'handoff']).optional(),
});
export type WorkflowModeView = z.infer<typeof workflowModeViewSchema>;
export type DelegationView = z.infer<typeof delegationViewSchema>;
export const chipScoringViewSchema = z.object({
  connection: systemOneConnectionSchema.nullable(),
  enabled: z.boolean(), suggestFromContext: z.boolean().default(false), source: z.enum(['catalog', 'manual']), catalogName: z.string().nullable(),
  catalogAvailable: z.boolean(), catalogNames: z.array(z.string()), manualKeySet: z.boolean(),
  lastError: z.string().nullable(), lastScoredAt: z.number().nullable(), lastRequestAt: z.number().nullable().default(null),
});
export type ChipScoringView = z.infer<typeof chipScoringViewSchema>;
const chipScoringInput = z.object({
  enabled: z.boolean().optional(), suggestFromContext: z.boolean().optional(), source: z.enum(['catalog', 'manual']).optional(),
  catalogName: z.string().max(200).nullable().optional(), manualKey: z.string().max(500).nullable().optional(),
  connection: systemOneConnectionSchema.nullable().optional(), customKey: z.string().trim().min(1).max(4096).optional(),
}).strict();
export type ChipScoringInput = z.infer<typeof chipScoringInput>;
const rootInput = z.object({ root: z.string().min(1).max(4096) }).strict();
const rootPlan = z.object({ root: z.string().min(1), options: planOptions });
const runFolder = z.object({root:z.string(),runId:z.string().uuid()});
const proofSource=z.object({snapshot:z.string().optional()});
const proofSchema=z.array(z.union([
  proofSource.extend({diff:z.string()}),
  proofSource.extend({transfer:z.string()}),
  proofSource.extend({before:z.string(),after:z.string()}),
]));
export const hostContract = defineRpcContract({
  reviewHelper:{input:z.object({root:z.string(),operation:z.enum(['prepare','finish']),payload:z.string()}),output:z.string()},
  saveTaskReport:{input:runFolder.extend({file:z.string()}),output:z.object({file:z.string(),hash:z.string()})},
  commitCandidate:{input:runFolder.extend({base:z.string(),candidate:z.string(),branch:z.string().min(1),proof:proofSchema}),output:z.object({status:z.enum(['committed','no_changes']),sha:z.string().nullable()})},
  releaseCandidateFiles:{input:runFolder,output:z.object({released:z.literal(true)})},
  captureCandidate:{input:runFolder.extend({git:z.boolean(),exclude:z.array(z.string()),branch:z.string().nullable().optional()}),output:z.object({id:z.string(),head:z.string().nullable()})},
  candidateDiff:{input:runFolder.extend({base:z.string(),candidate:z.string()}),output:z.object({files:z.array(z.string()),deleted:z.array(z.string()),diff:z.string(),base:z.string(),candidate:z.string()})},
  preparePatch:{input:runFolder.extend({worker:z.string(),attempt:z.string(),sha:z.string(),exclude:z.array(z.string())}),output:z.object({id:z.string(),files:z.array(z.string())})},
  applyPatch:{input:runFolder.extend({id:z.string(),recover:z.boolean()}),output:z.object({applied:z.literal(true)})},
  checkpointGroup: { input:z.object({root:z.string(),docs:z.array(documentSchema),branch:z.string().min(1),accepted:z.object({runId:z.string().uuid(),base:z.string(),candidate:z.string(),proof:proofSchema}).optional()}),output:z.object({sha:z.string()}) },
  planDestination: { input: rootPlan, output: destinationSchema },
  resolveExistingPlan: {
    input: rootPlan.extend({ ref: z.string().min(1) }),
    output: z.union([
      z.object({ found: z.literal(false), reason: z.string().optional() }),
      z.object({ found: z.literal(true), destination: destinationSchema, mode: planOptions.shape.mode, slug: planOptions.shape.slug, manifest: manifestSchema }),
    ]),
  },
  preparePlanBranch: { input: rootPlan.extend({ destination: destinationSchema }), output: z.object({ ok: z.literal(true) }) },
  loadManifest: { input: rootPlan.extend({ entry: z.string(), evidence: evidenceSchema }), output: manifestSchema },
  updatePlanBundle: { input: rootPlan.extend({ entry:z.string(), evidence:evidenceSchema, before:manifestSchema, after:z.array(documentSchema) }), output:manifestSchema },
  handoffEntryFacts: { input: z.object({ root: z.string().min(1), gitEnabled: z.boolean(), baseBranch: z.string().optional(), inspectExplore: z.boolean().optional() }), output: z.object({ explore: z.boolean().optional(), grilling: z.boolean(), branch: z.string().nullable(), gitError: z.string().nullable().optional() }) },
  handoffConfig: { input: z.object({ root: z.string().min(1) }), output: z.enum(['normal','strict','lenient']), experimental_retryable: true },
  handoffGitConfig: { input: z.object({ root: z.string().min(1) }), output: projectGitSchema.partial(), experimental_retryable: true },
  resolveSkillFile: { input: z.object({ root: z.string().min(1).max(4096), skill: z.string().regex(/^aif(?:-[a-z0-9]+)*$/) }).strict(),
    output: z.object({ path: z.string().nullable() }), experimental_retryable: true },
  collect: { input: hostInputSchema, output: snapshotSchema, experimental_retryable: true },
  probeWorkspace: { input: rootInput, output: workspaceProbeSchema, experimental_retryable: true },
  delegation: { input: z.object({ root: z.string().min(1).max(4096) }).strict(), output: delegationStateSchema, experimental_retryable: true },
  setDelegation: { input: z.object({ root: z.string().min(1).max(4096), choice: delegationChoiceSchema, role: delegationRoleSchema.optional() }).strict(), output: delegationStateSchema },
  watch: { input: z.object({ root: z.string().min(1).max(4096) }).strict(), output: z.object({ ok: z.literal(true) }) },
  unwatch: { input: z.object({ root: z.string().min(1).max(4096) }).strict(), output: z.object({ ok: z.literal(true) }) },
  savePlan: { input: z.object({ root: z.string().min(1).max(4096), threadId: z.string().regex(/^[\w-]{1,200}$/),
    seq: z.number().int().nonnegative(), hash: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().min(1).max(96000) }).strict(),
    output: z.object({ path: z.string() }), experimental_retryable: true },
  markPlanVerified: { input: z.object({ root: z.string().min(1).max(4096), target: z.string().min(1).max(1000), expectedHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    output: z.object({ path: z.string(), verified: z.literal(true) }), experimental_retryable: false },
  createWorktree: { input: z.object({ basePath: z.string().min(1).max(4096), name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/), ref: z.string().max(200).optional(), seed: z.boolean().optional() }).strict(),
    output: z.object({ root: z.string(), path: z.string(), sha: z.string() }), experimental_retryable: false },
  removeWorktree: { input: z.object({ basePath: z.string().min(1).max(4096), root: z.string().min(1).max(4096) }).strict(),
    output: z.object({ removed: z.literal(true) }), experimental_retryable: true },
  headCommit: { input: rootInput, output: z.object({ sha: z.string() }), experimental_retryable: true },
  bringBack: { input: z.object({ root: z.string().min(1).max(4096), copy: z.string().min(1).max(4096) }).strict(),
    output: z.object({ applied: z.boolean(), empty: z.boolean().optional(), partial: z.boolean().optional(), files: z.array(z.string()), error: z.string().optional() }), experimental_retryable: false },
  readBrief: { input: z.object({ path: z.string().min(1).max(4096), root: z.string().min(1).max(4096).optional() }).strict(), output: z.object({ text: z.string() }), experimental_retryable: true },
});
const dispatchResult = z.object({ sent: z.boolean(), message: z.string(), stale: z.literal(true).optional() });

export const hostSignals = {
  filesChanged: { payload: z.object({ root: z.string() }) },
  watchLost: { payload: z.object({ root: z.string(), reason: z.string().max(500) }) },
};
export const handoffModeView = z.object({
  mode: z.enum(['off','pending_if_busy','arming','armed','active','stopping']), activation: z.string().nullable(),
  interview: z.boolean().optional(),
  research: researchSchema.extend({ offered: z.boolean(), environmentId: z.string() }).optional(),
  reason: z.string().nullable(), planner: roleSelection.nullable(), previous: roleSelection.nullable(), localAif: z.boolean().nullable(),
});

const draftView = z.object({
  id: z.string().uuid(), projectId: z.string(), research: researchSchema, offered: z.boolean(),
  previous: roleSelection.nullable(), selected: roleSelection,
});
export type HandoffDraft = z.infer<typeof draftView>;
export const systemInstructionModePreviewSchema = z.object({
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  instructions: z.string(),
  stageNote: z.string().optional(),
});
export const systemInstructionsPreviewSchema = z.object({
  enabled: z.boolean(),
  modes: z.object({
    off: systemInstructionModePreviewSchema,
    aif: systemInstructionModePreviewSchema,
    handoff: systemInstructionModePreviewSchema,
  }),
});

export const rpcContract = defineRpcContract({
  handoffOutcome:{input:suggestionRequestSchema,output:z.object({manual:z.boolean(),manualReview:z.boolean().optional(),recovery:z.boolean().optional(),summary:z.string().nullable(),coordinatorTask:z.object({id:z.number().int().positive(),title:z.string(),canWaive:z.boolean()}).optional(),recoveryFix:z.object({threadId:z.string(),label:z.string(),state:z.enum(['running','failed']),error:z.string().nullable()}).optional(),sources:z.array(z.object({role:z.string(),threadId:z.string(),taskId:z.string().nullable().optional(),taskTitle:z.string().nullable().optional(),round:z.number().int().nullable().optional()}))}),tags:input=>[threadTag(input.threadId)]},
  handoffRecoveryFix:{input:z.object({threadId:z.string().min(1),runId:z.string().min(1),revision:z.number().int(),label:z.string().trim().min(1).max(200),instruction:z.string().trim().min(1).max(2000),resumeComment:z.string().trim().min(1).max(1000)}),output:z.object({threadId:z.string()})},
  cancelHandoffRecoveryFix:{input:z.object({threadId:z.string().min(1),runId:z.string().min(1),revision:z.number().int()}),output:z.object({ok:z.literal(true)})},
  coordinatorAction:{input:z.object({threadId:z.string(),runId:z.string(),revision:z.number().int(),taskId:z.number().int().positive(),
    result:z.string().trim().min(1).max(4000),waived:z.boolean()}),output:handoffRunSchema},
  outcomeAction:{input:z.object({threadId:z.string(),runId:z.string(),revision:z.number().int(),action:z.enum(['approve_done','request_changes','restart','reverify']),comment:z.string()}),output:handoffRunSchema},
  readyAction: { input:z.object({ threadId:z.string(),runId:z.string(),revision:z.number().int(),action:z.enum(['start_implementation','request_replanning','fast_fix']),comment:z.string() }),output:handoffRunSchema },
  chooseImprovements: { input:z.object({ threadId:z.string(),runId:z.string(),revision:z.number().int(),ids:z.union([z.literal('all'),z.array(z.string())]) }),output:handoffRunSchema },
  prepareHandoffDraft: {input:z.object({projectId:z.string().min(1),hostId:z.string().optional(),environmentId:z.string().optional(),
    previous:roleSelection.nullable(),research:researchSchema.partial().optional(),system:z.boolean().optional()}),output:draftView},
  cancelHandoffDraft: {input:z.object({projectId:z.string().min(1),id:z.string().optional()}),output:z.object({ok:z.literal(true)})},
  handoffDraft: {input:z.object({projectId:z.string(),id:z.string()}),output:draftView.nullable()},
  systemInstructionsPreview: { input: z.object({}).strict(), output: systemInstructionsPreviewSchema, experimental_retryable: true,
    tags: () => ['system-instructions'] },
  handoffMode: { input: suggestionRequestSchema, output: handoffModeView, tags: input => [threadTag(input.threadId)] },
  setThreadResearch: { input: suggestionRequestSchema.extend({ activation: z.string(), patch: researchSchema.partial() }), output: handoffModeView },
  enableHandoff: { input: suggestionRequestSchema.extend({ previous: roleSelection.nullable(), remember: z.boolean().optional() }), output: handoffModeView },
  stopHandoff: { input: suggestionRequestSchema.extend({ toAif: z.boolean(), armedActivation: z.string().optional(), remember: z.boolean().optional() }), output: handoffModeView },
  handoffSettings: { input: workflowModeScopeInput.extend({ scope: scopeSchema }).strict(), output: settingsView,
    tags: input => ['handoff-settings', ...(input.threadId ? [threadTag(input.threadId)] : input.projectId ? [projectTag(input.projectId)] : [])] },
  setHandoffSettings: { input: workflowModeScopeInput.extend({ scope: scopeSchema, patch: profileSchema, inherit: settingsSchema.keyof().optional(), inheritKeys: z.array(settingsSchema.keyof()).optional() }).strict(), output: settingsView },
  handoffAttempts: { input: suggestionRequestSchema, output: z.array(z.object({
    id: z.string(), role: z.string(), taskId: z.string().nullable(), round: z.number(), state: z.string(), reason: z.string().nullable(),
    threadId: z.string().nullable(), requestId: z.string().nullable(), turnId: z.string().nullable(), sessionId: z.string().nullable(),
    requested: z.string(), effective: z.string().nullable(), reportedModel: z.string().nullable(), fallback: z.string().nullable(),
  })), tags: input => [threadTag(input.threadId)] },
  handoffStatus: { input: suggestionRequestSchema, output: handoffRunSchema.nullable(), tags: input => [threadTag(input.threadId)] },
  planDocument: { input: z.object({ threadId: z.string().min(1).max(200), text: z.string().min(1).max(96000) }).strict(),
    output: z.object({ path: z.string(), seq: z.number(), hash: z.string(), environmentId: z.string() }).nullable() },
  status: { input: requestSchema.extend({ checkUpdates: z.boolean().default(false), force: z.boolean().default(false) }), output: snapshotSchema,
    tags: input => [threadTag(input.threadId)] },
  resetSelection: { input: z.object({ threadId: z.string().min(1).max(200) }).strict(), output: z.object({ reset: z.literal(true) }) },
  setPreparationVisibility: { input: requestSchema.pick({ threadId: true }).extend({ visible: z.boolean() }),
    output: z.object({ visible: z.boolean() }) },
  cardVisibility: { input: cardVisibilitySchema, output: z.object({ state: z.enum(['current', 'superseded', 'hidden']) }),
    tags: input => [threadTag(input.threadId)] },
  run: { input: runSchema, output: dispatchResult.extend({ newTask: z.boolean().optional() }) },
  suggestions: { input: suggestionRequestSchema, output: suggestionsSchema,
    tags: input => [threadTag(input.threadId)] },
  dismissSuggestion: { input: suggestionActionSchema, output: z.object({ dismissed: z.literal(true) }) },
  delegation: { input: workflowModeScopeInput, output: delegationViewSchema,
    tags: input => [...(input.threadId ? [threadTag(input.threadId)] : input.projectId ? [projectTag(input.projectId)] : [])] },
  setDelegation: { input: workflowModeScopeInput.extend({ choice: delegationChoiceSchema, role: delegationRoleSchema.optional() }).strict(), output: delegationViewSchema },
  setDelegationDefaults: { input: workflowModeScopeInput.extend({ action: z.enum(['from-project', 'apply', 'clear']) }).strict(), output: delegationViewSchema },
  setCheckerEnabled: {
    input: workflowModeScopeInput.extend({ role: z.enum(CHECKER_ROLES), enabled: z.boolean() }).strict(),
    output: delegationViewSchema,
  },
  chipScoring: { input: z.object({}).strict(), output: chipScoringViewSchema,
    tags: () => [CHIP_SCORING_TAG] },
  setChipScoring: { input: chipScoringInput, output: chipScoringViewSchema },
  checkChipScoring: { input: z.object({}).strict(), output: chipScoringViewSchema, experimental_retryable: false },
  setReadinessSkip: { input: z.object({ threadId: z.string().min(1).max(200), stepId: z.enum(SKIPPABLE_STEPS), skipped: z.boolean() }).strict(), output: z.object({ ok: z.literal(true) }) },
  runSuggestion: { input: suggestionActionSchema.extend({ fingerprint: z.string().length(64), requestId: z.string().uuid() }), output: dispatchResult.extend({
    command: z.string().optional(),
    data: z.object({ source: z.literal('aif-chat'), sourceKey: z.string(), commandId: z.string(), fingerprint: z.string(), gate: gateResultSchema.nullable() }).optional() }) },
  aifMode: { input: workflowModeScopeInput, output: aifModeViewSchema, experimental_retryable: true,
    tags: (input, output) => [projectTag(output.projectId), ...(input.threadId ? [threadTag(input.threadId)] : [])] },
  setAifMode: { input: workflowModeScopeInput.extend({ on: z.boolean(), remember: z.boolean().optional() }).strict(), output: aifModeViewSchema },
  workflowMode: { input: workflowModeScopeInput, output: workflowModeViewSchema, experimental_retryable: true,
    tags: (input, output) => [projectTag(output.projectId), ...(input.threadId ? [threadTag(input.threadId)] : [])] },
  setWorkflowMode: { input: workflowModeScopeInput.extend({ mode: workflowModeSchema.nullable(), targetScope: z.enum(['auto', 'project', 'section']).optional() }).strict(), output: workflowModeViewSchema },
});
