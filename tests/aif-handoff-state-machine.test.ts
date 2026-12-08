import test from "node:test";
import assert from "node:assert/strict";
import type { Task, TaskEvent, TaskStatus } from "../lib/handoff-core/shared/types.ts";
import {
  applyHumanTaskEvent,
  CLEAN_STATE_RESET,
  HUMAN_ACTIONS_BY_STATUS,
  resolveTaskAction,
  resolveTaskPermissions,
} from "../lib/handoff-core/shared/stateMachine.ts";

function makeTask(status: TaskStatus): Task {
  return {
    id: "t-1",
    projectId: "p-1",
    title: "Task",
    description: "",
    autoMode: true,
    executionOwner: "ai",
    ownershipRevision: 0,
    assignees: [],
    isFix: false,
    plannerMode: "full",
    planPath: ".ai-factory/PLAN.md",
    planDocs: false,
    planTests: false,
    skipReview: false,
    useSubagents: true,
    runPlanImprove: false,
    runPostVerify: false,
    autoQa: false,
    autoQaCheck: false,
    qaChangeSummary: null,
    qaTestPlan: null,
    qaTestCases: null,
    qaStatus: "idle",
    qaCheckReport: null,
    qaCheckStatus: "idle",
    qaCheckPlaywrightConfigured: null,
    status,
    priority: 0,
    position: 1000,
    plan: null,
    implementationLog: null,
    reviewComments: null,
    agentActivityLog: null,
    blockedReason: null,
    blockedFromStatus: null,
    retryAfter: null,
    retryCount: 0,
    roadmapAlias: null,
    tags: [],
    reworkRequested: false,
    reviewIterationCount: 0,
    maxReviewIterations: 3,
    manualReviewRequired: false,
    autoReviewState: null,
    paused: false,
    lastHeartbeatAt: null,
    lastSyncedAt: null,
    runtimeProfileId: null,
    modelOverride: null,
    runtimeOptions: null,
    sessionId: null,
    scheduledAt: null,
    branchName: null,
    worktreePath: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("CLEAN_STATE_RESET exposes canonical reset defaults", () => {
  assert.deepEqual(CLEAN_STATE_RESET, {
    blockedReason: null,
    blockedFromStatus: null,
    retryAfter: null,
    retryCount: 0,
    reworkRequested: false,
    reviewIterationCount: 0,
    manualReviewRequired: false,
    autoReviewState: null,
    scheduledAt: null,
  });
});

test("start_ai transitions backlog -> planning and rejects non-backlog statuses", () => {
  const allowed = applyHumanTaskEvent(makeTask("backlog"), "start_ai");
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.deepEqual(allowed.patch, { ...CLEAN_STATE_RESET, status: "planning" });
  }

  for (const status of [
    "planning",
    "improve",
    "plan_ready",
    "implementing",
    "review",
    "verify",
    "blocked_external",
    "done",
    "verified",
  ] as const) {
    const denied = applyHumanTaskEvent(makeTask(status), "start_ai");
    assert.equal(denied.ok, false, `start_ai must be denied from ${status}`);
  }
});

test("accept_existing_plan transitions backlog -> plan_ready with clean state reset", () => {
  const result = applyHumanTaskEvent(makeTask("backlog"), "accept_existing_plan");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.patch, { ...CLEAN_STATE_RESET, status: "plan_ready" });
  }

  const denied = applyHumanTaskEvent(makeTask("planning"), "accept_existing_plan");
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.code, "action_not_allowed");
  }
});

test("keeps improve and verify as coordinator-only statuses in legacy mode", () => {
  assert.equal(applyHumanTaskEvent(makeTask("improve"), "start_implementation").ok, false);
  assert.equal(applyHumanTaskEvent(makeTask("verify"), "approve_done").ok, false);
});

test("start_implementation succeeds when autoMode=false and fails when autoMode=true", () => {
  const manual = applyHumanTaskEvent(
    { ...makeTask("plan_ready"), autoMode: false },
    "start_implementation",
  );
  assert.equal(manual.ok, true);
  if (manual.ok) {
    assert.deepEqual(manual.patch, { ...CLEAN_STATE_RESET, status: "implementing" });
  }

  const auto = applyHumanTaskEvent(
    { ...makeTask("plan_ready"), autoMode: true },
    "start_implementation",
  );
  assert.equal(auto.ok, false);
  if (!auto.ok) {
    assert.equal(auto.code, "action_not_allowed");
    assert.match(auto.error, /autoMode=true/);
  }

  const wrongStatus = applyHumanTaskEvent(
    { ...makeTask("backlog"), autoMode: false },
    "start_implementation",
  );
  assert.equal(wrongStatus.ok, false);
});

test("request_replanning and fast_fix only operate from plan_ready", () => {
  const replan = applyHumanTaskEvent(
    { ...makeTask("plan_ready"), autoMode: false },
    "request_replanning",
  );
  assert.equal(replan.ok, true);
  if (replan.ok) {
    assert.deepEqual(replan.patch, { ...CLEAN_STATE_RESET, status: "planning" });
  }
  assert.equal(applyHumanTaskEvent(makeTask("done"), "request_replanning").ok, false);

  const fastFix = applyHumanTaskEvent(
    { ...makeTask("plan_ready"), autoMode: false },
    "fast_fix",
  );
  assert.equal(fastFix.ok, true);
  if (fastFix.ok) {
    assert.deepEqual(fastFix.patch, { ...CLEAN_STATE_RESET, status: "plan_ready" });
  }
  assert.equal(applyHumanTaskEvent(makeTask("done"), "fast_fix").ok, false);
});

test("approve_done transitions done -> verified and clears review/autoReview state", () => {
  const task = makeTask("done");
  task.reviewIterationCount = 2;
  task.manualReviewRequired = true;
  task.autoReviewState = {
    strategy: "closure_first",
    iteration: 2,
    findings: [{ id: "finding-1", source: "code_review", text: "Manual review needed" }],
  };

  const result = applyHumanTaskEvent(task, "approve_done");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.patch, { ...CLEAN_STATE_RESET, status: "verified" });
  }

  assert.equal(applyHumanTaskEvent(makeTask("planning"), "approve_done").ok, false);
});

test("request_changes transitions done -> implementing with reworkRequested=true", () => {
  const task = makeTask("done");
  task.reviewIterationCount = 3;
  task.manualReviewRequired = true;
  task.retryCount = 2;
  task.autoReviewState = {
    strategy: "closure_first",
    iteration: 3,
    findings: [{ id: "finding-2", source: "review_gate", text: "Retry review loop" }],
  };

  const result = applyHumanTaskEvent(task, "request_changes");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.patch, {
      ...CLEAN_STATE_RESET,
      status: "implementing",
      reworkRequested: true,
    });
  }

  assert.equal(applyHumanTaskEvent(makeTask("plan_ready"), "request_changes").ok, false);
});

test("retry_from_blocked returns strictly to blockedFromStatus and handles missing status", () => {
  for (const blockedFromStatus of [
    "planning",
    "improve",
    "plan_ready",
    "implementing",
    "verify",
    "review",
  ] as const) {
    const blocked = {
      ...makeTask("blocked_external"),
      blockedFromStatus,
      blockedReason: "rate limit",
      retryAfter: "2026-01-01T01:00:00.000Z",
      retryCount: 2,
    };

    const result = applyHumanTaskEvent(blocked, "retry_from_blocked");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.patch, {
        ...CLEAN_STATE_RESET,
        status: blockedFromStatus,
      });
    }
  }

  const missing = applyHumanTaskEvent(makeTask("blocked_external"), "retry_from_blocked");
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, "blocked_status_missing");
  }

  assert.equal(applyHumanTaskEvent(makeTask("review"), "retry_from_blocked").ok, false);
});

test("returns unknown event error for unsupported event", () => {
  const result = applyHumanTaskEvent(makeTask("backlog"), "unsupported" as unknown as TaskEvent);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "action_not_allowed");
    assert.equal(result.error, "Unknown task event");
  }
});

test("resolves assigned human-owner transitions including complete_review and request_review_changes", () => {
  const cases: Array<readonly [TaskStatus, TaskEvent, TaskStatus, boolean?]> = [
    ["backlog", "start_human_work", "planning"],
    ["planning", "mark_plan_ready", "plan_ready"],
    ["improve", "mark_plan_ready", "plan_ready"],
    ["plan_ready", "start_implementation", "implementing"],
    ["review", "complete_review", "done"],
    ["review", "request_review_changes", "implementing", true],
    ["verify", "fail_verification", "implementing", true],
    ["done", "approve_done", "verified"],
    ["done", "request_changes", "implementing", true],
  ];

  for (const [status, event, expectedStatus, expectedRework] of cases) {
    const task = {
      ...makeTask(status),
      executionOwner: "human" as const,
      assignees: [
        {
          participantId: "member-1",
          displayName: "Member",
          role: "member" as const,
          active: true,
        },
      ],
    };
    const result = resolveTaskAction(task, event, {
      participantsModeEnabled: true,
      actor: {
        kind: "participant",
        id: "member-1",
        displayNameSnapshot: "Member",
      },
      participantRole: "member",
      participantActive: true,
    });
    assert.equal(result.ok, true, `${status} -> ${event} should succeed`);
    if (result.ok) {
      assert.equal(result.patch.status, expectedStatus);
      if (expectedRework !== undefined) {
        assert.equal(result.patch.reworkRequested, expectedRework);
      }
    }
  }
});

test("complete_review and request_review_changes handle runPostVerify and invalid source statuses", () => {
  const adminContext = {
    participantsModeEnabled: true,
    actor: { kind: "participant" as const, id: "admin-1", displayNameSnapshot: "Admin" },
    participantRole: "admin" as const,
  };

  const reviewToVerify = resolveTaskAction(
    { ...makeTask("review"), executionOwner: "human", runPostVerify: true },
    "complete_review",
    adminContext,
  );
  assert.equal(reviewToVerify.ok, true);
  if (reviewToVerify.ok) {
    assert.equal(reviewToVerify.patch.status, "verify");
  }

  const reviewToDone = resolveTaskAction(
    { ...makeTask("review"), executionOwner: "human", runPostVerify: false },
    "complete_review",
    adminContext,
  );
  assert.equal(reviewToDone.ok, true);
  if (reviewToDone.ok) {
    assert.equal(reviewToDone.patch.status, "done");
  }

  const deniedComplete = resolveTaskAction(
    { ...makeTask("done"), executionOwner: "human" },
    "complete_review",
    adminContext,
  );
  assert.equal(deniedComplete.ok, false);
  if (!deniedComplete.ok) {
    assert.equal(deniedComplete.code, "action_not_allowed");
  }

  const deniedRework = resolveTaskAction(
    { ...makeTask("implementing"), executionOwner: "human" },
    "request_review_changes",
    adminContext,
  );
  assert.equal(deniedRework.ok, false);
  if (!deniedRework.ok) {
    assert.equal(deniedRework.code, "action_not_allowed");
  }
});

test("routes submit_implementation and pass_verification using skipReview and runPostVerify policy", () => {
  const adminContext = {
    participantsModeEnabled: true,
    actor: { kind: "participant" as const, id: "admin-1", displayNameSnapshot: "Admin" },
    participantRole: "admin" as const,
  };

  const submitCases: Array<readonly [{ skipReview: boolean; runPostVerify: boolean }, TaskStatus]> = [
    [{ skipReview: false, runPostVerify: false }, "review"],
    [{ skipReview: true, runPostVerify: false }, "done"],
    [{ skipReview: false, runPostVerify: true }, "verify"],
  ];
  for (const [flags, expectedStatus] of submitCases) {
    const result = resolveTaskAction(
      { ...makeTask("implementing"), ...flags, executionOwner: "human", assignees: [] },
      "submit_implementation",
      adminContext,
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.patch.status, expectedStatus);
    }
  }

  const verifyCases: Array<readonly [{ skipReview: boolean; runPostVerify: boolean }, TaskStatus]> = [
    [{ skipReview: false, runPostVerify: false }, "review"],
    [{ skipReview: true, runPostVerify: false }, "done"],
    [{ skipReview: false, runPostVerify: true }, "done"],
  ];
  for (const [flags, expectedStatus] of verifyCases) {
    const result = resolveTaskAction(
      { ...makeTask("verify"), ...flags, executionOwner: "human", assignees: [] },
      "pass_verification",
      adminContext,
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.patch.status, expectedStatus);
    }
  }
});

test("enforces participant authorization and AI handoff boundaries", () => {
  const humanPlanning = {
    ...makeTask("planning"),
    executionOwner: "human" as const,
    assignees: [],
  };

  const unassignedMember = resolveTaskAction(humanPlanning, "mark_plan_ready", {
    participantsModeEnabled: true,
    actor: { kind: "participant", id: "member-1", displayNameSnapshot: "Member" },
    participantRole: "member",
  });
  assert.equal(unassignedMember.ok, false);
  if (!unassignedMember.ok) {
    assert.equal(unassignedMember.code, "assignment_required");
  }

  const inactiveMember = resolveTaskAction(humanPlanning, "mark_plan_ready", {
    participantsModeEnabled: true,
    actor: { kind: "participant", id: "member-1", displayNameSnapshot: "Member" },
    participantRole: "member",
    participantActive: false,
  });
  assert.equal(inactiveMember.ok, false);
  if (!inactiveMember.ok) {
    assert.equal(inactiveMember.code, "actor_not_authorized");
  }

  const memberOnAiTask = resolveTaskAction(makeTask("backlog"), "start_ai", {
    participantsModeEnabled: true,
    actor: { kind: "participant", id: "member-1", displayNameSnapshot: "Member" },
    participantRole: "member",
  });
  assert.equal(memberOnAiTask.ok, false);
  if (!memberOnAiTask.ok) {
    assert.equal(memberOnAiTask.code, "actor_not_authorized");
  }

  const adminOnHuman = resolveTaskAction(humanPlanning, "mark_plan_ready", {
    participantsModeEnabled: true,
    actor: { kind: "participant", id: "admin-1", displayNameSnapshot: "Admin" },
    participantRole: "admin",
  });
  assert.equal(adminOnHuman.ok, true);

  for (const aiOnlyEvent of [
    "start_ai",
    "accept_existing_plan",
    "request_replanning",
    "fast_fix",
  ] as const) {
    const blocked = resolveTaskAction(
      { ...makeTask("backlog"), executionOwner: "human", assignees: [] },
      aiOnlyEvent,
      {
        participantsModeEnabled: true,
        actor: { kind: "participant", id: "admin-1", displayNameSnapshot: "Admin" },
        participantRole: "admin",
      },
    );
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.code, "ai_handoff_required");
    }
  }
});

test("resolveTaskPermissions derives role-aware and legacy permissions accurately", () => {
  const humanBacklog = {
    ...makeTask("backlog"),
    executionOwner: "human" as const,
    assignees: [],
  };

  const memberPermissions = resolveTaskPermissions(humanBacklog, {
    participantsModeEnabled: true,
    actor: { kind: "participant", id: "member-1", displayNameSnapshot: "Member" },
    participantRole: "member",
  });
  assert.deepEqual(memberPermissions, {
    canAssign: false,
    canHandoff: false,
    canSelfAssign: true,
    canAct: false,
    canComment: true,
    permittedActions: [],
  });

  const adminPermissions = resolveTaskPermissions(humanBacklog, {
    participantsModeEnabled: true,
    actor: { kind: "participant", id: "admin-1", displayNameSnapshot: "Admin" },
    participantRole: "admin",
  });
  assert.equal(adminPermissions.canAssign, true);
  assert.equal(adminPermissions.canHandoff, true);
  assert.equal(adminPermissions.canSelfAssign, false);
  assert.equal(adminPermissions.canAct, true);
  assert.ok(adminPermissions.permittedActions.includes("start_human_work"));

  const legacyPermissions = resolveTaskPermissions(
    { ...makeTask("plan_ready"), autoMode: false },
    {
      participantsModeEnabled: false,
      actor: { kind: "anonymous", id: null, displayNameSnapshot: null },
    },
  );
  assert.equal(legacyPermissions.canAssign, true);
  assert.equal(legacyPermissions.canHandoff, true);
  assert.equal(legacyPermissions.canSelfAssign, false);
  assert.equal(legacyPermissions.canAct, true);
  assert.equal(legacyPermissions.canComment, true);
  assert.deepEqual(legacyPermissions.permittedActions, [
    "start_implementation",
    "request_replanning",
    "fast_fix",
  ]);
  assert.deepEqual(HUMAN_ACTIONS_BY_STATUS.plan_ready, [
    "start_implementation",
    "request_replanning",
    "fast_fix",
  ]);
});

test("preserves disabled-mode anonymous compatibility even when executionOwner=human", () => {
  const task = {
    ...makeTask("backlog"),
    executionOwner: "human" as const,
    assignees: [],
  };
  const result = resolveTaskAction(task, "start_ai", {
    participantsModeEnabled: false,
    actor: { kind: "anonymous", id: null, displayNameSnapshot: null },
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.patch.status, "planning");
  }
});
