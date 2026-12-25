import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../src/host.ts";
import { readDelegation } from "../src/handoff/delegation.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import {
  getBranchIsolationMetadata,
  setHandoffHostClient,
  type BranchIsolationErrorWithMetadata,
} from "../lib/handoff-core/seam/host-client.ts";
import { getProjectConfig } from "../lib/handoff-core/seam/host-config.ts";
import { setHandoffRuntimeSettingsResolver } from "../lib/handoff-core/seam/settings-overlay.ts";
import { existsSync as hostExistsSync, readFileSync as hostReadFileSync } from "../lib/handoff-core/seam/host-fs.ts";
import {
  BranchIsolationError,
  assertCurrentBranch,
  assertWorkingTreeClean,
  branchExists,
  buildBranchName,
  ensureFeatureBranch,
  ensureTaskWorktree,
  getCurrentBranch,
  getGitStatus,
  getHeadCommitSha,
  isGitRepo,
  restorePersistedBranch,
} from "../lib/handoff-core/seam/host-git.ts";
import {
  join as hostJoin,
  relative as hostRelative,
  resolve as hostResolve,
} from "../lib/handoff-core/seam/host-path.ts";
import {
  getCanonicalPlanPath,
  syncPlanTextToCanonicalFile,
} from "../lib/handoff-core/seam/host-plan-file.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

function runGitLocal(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  runGitLocal(repoDir, ["init", "-b", "main"]);
  runGitLocal(repoDir, ["config", "user.name", "Test User"]);
  runGitLocal(repoDir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "tracked.txt"), "initial\n", "utf8");
  runGitLocal(repoDir, ["add", "."]);
  runGitLocal(repoDir, ["commit", "-m", "initial commit"]);
  return repoDir;
}

function setupHostEnv(t: test.TestContext) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-git-iso-"));
  const repoDir = createTempGitRepo(tmpRoot);
  const sqlite = new Database(":memory:");
  const harness = experimental_createHostEntryHarness(hostEntry, {
    experimental_watch: () => ({ dispose: async () => {} }),
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  bindProject({
    projectId: "proj-git-iso",
    hostId: "host-local",
    rootPath: repoDir,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
  });

  setHandoffHostClient({
    call: async (method, input, options) => {
      assert.ok(options?.hostId, `expected hostId for ${method}`);
      return harness.experimental_call(method as never, input as never) as Promise<never>;
    },
  });

  t.after(async () => {
    setHandoffHostClient(null);
    unbindDb();
    sqlite.close();
    await harness.experimental_dispose();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  return { tmpRoot, repoDir, harness };
}

test("ensureFeatureBranch creates branch in full config and skips when create_branches=false (fast)", async (t) => {
  const { repoDir, harness } = setupHostEnv(t);

  assert.equal(await isGitRepo(repoDir), true);
  assert.equal(await getCurrentBranch(repoDir), "main");
  assert.ok(await getHeadCommitSha(repoDir));

  // Fast / disabled branch creation: git.create_branches: false
  fs.mkdirSync(path.join(repoDir, ".ai-factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".ai-factory", "config.yaml"),
    [
      "git:",
      "  enabled: true",
      "  base_branch: main",
      "  create_branches: false",
      "  branch_prefix: feat/",
      "task_defaults:",
      "  plannerMode: fast",
      "",
    ].join("\n"),
    "utf8",
  );
  runGitLocal(repoDir, ["add", "-f", ".ai-factory/config.yaml"]);
  runGitLocal(repoDir, ["commit", "-m", "add fast config"]);

  const fastResult = await ensureFeatureBranch({
    projectRoot: repoDir,
    taskId: "task-fast-1",
    title: "Fast Mode Skip",
  });
  assert.equal(fastResult.action, "skipped");
  assert.equal(fastResult.branchName, null);
  assert.equal(fastResult.reason, "git.create_branches=false");
  assert.equal(await getCurrentBranch(repoDir), "main");

  // Full branch isolation: git.create_branches: true
  fs.writeFileSync(
    path.join(repoDir, ".ai-factory", "config.yaml"),
    [
      "git:",
      "  enabled: true",
      "  base_branch: main",
      "  create_branches: true",
      "  branch_prefix: feat/",
      "task_defaults:",
      "  plannerMode: full",
      "",
    ].join("\n"),
    "utf8",
  );
  runGitLocal(repoDir, ["add", "-f", ".ai-factory/config.yaml"]);
  runGitLocal(repoDir, ["commit", "-m", "enable full branch creation"]);

  const expectedBranch = buildBranchName("feat/", "Add Parity Suite", "task-123456");
  const fullResult = await ensureFeatureBranch({
    projectRoot: repoDir,
    taskId: "task-123456",
    title: "Add Parity Suite",
  });
  assert.equal(fullResult.action, "created");
  assert.equal(fullResult.branchName, expectedBranch);
  assert.equal(await branchExists(repoDir, expectedBranch), true);
  assert.equal(await getCurrentBranch(repoDir), expectedBranch);

  // Direct hwa* RPC call on existing branch switches / confirms switched
  runGitLocal(repoDir, ["checkout", "main"]);
  const rpcSwitch = await harness.experimental_call("hwaEnsureFeatureBranch", {
    projectRoot: repoDir,
    taskId: "task-123456",
    title: "Add Parity Suite",
    switchOnly: true,
  });
  assert.equal(rpcSwitch.ok, true);
  if (rpcSwitch.ok) {
    assert.equal(rpcSwitch.value.action, "switched");
    assert.equal(rpcSwitch.value.branchName, expectedBranch);
  }
  assert.equal(await getCurrentBranch(repoDir), expectedBranch);
});

test("restorePersistedBranch, assertCurrentBranch, assertWorkingTreeClean reconstruct BranchIsolationError with dirtyFiles", async (t) => {
  const { repoDir } = setupHostEnv(t);

  const created = await ensureFeatureBranch({
    projectRoot: repoDir,
    taskId: "task-restore-1",
    title: "Isolated Work",
  });
  assert.equal(created.action, "created");
  const featureBranch = created.branchName!;

  // 1. branch_drift: switch HEAD away from expected branch
  runGitLocal(repoDir, ["checkout", "main"]);
  await assert.rejects(
    () => assertCurrentBranch(repoDir, featureBranch),
    (err: unknown) => {
      assert.ok(err instanceof BranchIsolationError, "must be instanceof BranchIsolationError");
      assert.equal(err.kind, "branch_drift");
      assert.equal(err.branchName, featureBranch);
      const meta = getBranchIsolationMetadata(err);
      assert.equal(meta?.actualBranch, "main");
      return true;
    },
  );

  // 2. dirty_worktree: unstaged + staged + untracked files
  fs.writeFileSync(path.join(repoDir, "tracked.txt"), "modified unstaged\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "staged.txt"), "new staged\n", "utf8");
  runGitLocal(repoDir, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(repoDir, "untracked.txt"), "new untracked\n", "utf8");

  const status = await getGitStatus(repoDir);
  assert.equal(status.isRepo, true);
  assert.equal(status.branch, "main");
  assert.ok(status.dirtyFiles.some((f) => f.path === "tracked.txt" && f.unstaged));
  assert.ok(status.dirtyFiles.some((f) => f.path === "staged.txt" && f.staged));
  assert.ok(status.dirtyFiles.some((f) => f.path === "untracked.txt" && f.untracked));

  await assert.rejects(
    () => assertWorkingTreeClean(repoDir, featureBranch),
    (err: unknown) => {
      assert.ok(err instanceof BranchIsolationError, "must be instanceof BranchIsolationError");
      assert.equal(err.kind, "dirty_worktree");
      const withMeta = err as BranchIsolationErrorWithMetadata;
      assert.ok(Array.isArray(withMeta.dirtyFiles) && withMeta.dirtyFiles.length >= 3);
      const meta = getBranchIsolationMetadata(err);
      assert.ok(meta && meta.dirtyFiles.length >= 3);
      assert.equal(meta.actualBranch, "main");
      assert.ok(meta.dirtyFiles.some((f) => f.path === "tracked.txt" && f.unstaged));
      assert.ok(meta.dirtyFiles.some((f) => f.path === "untracked.txt" && f.untracked));
      return true;
    },
  );

  await assert.rejects(
    () =>
      restorePersistedBranch({
        projectRoot: repoDir,
        taskId: "task-restore-1",
        persistedBranchName: featureBranch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof BranchIsolationError);
      assert.equal(err.kind, "dirty_worktree");
      const meta = getBranchIsolationMetadata(err);
      assert.ok(meta && meta.dirtyFiles.length >= 3);
      return true;
    },
  );

  // Clean working tree -> restorePersistedBranch succeeds
  runGitLocal(repoDir, ["reset", "--hard", "HEAD"]);
  runGitLocal(repoDir, ["clean", "-fd"]);
  await restorePersistedBranch({
    projectRoot: repoDir,
    taskId: "task-restore-1",
    persistedBranchName: featureBranch,
  });
  assert.equal(await getCurrentBranch(repoDir), featureBranch);

  // 3. branch_missing: delete persisted branch and attempt restore
  runGitLocal(repoDir, ["checkout", "main"]);
  runGitLocal(repoDir, ["branch", "-D", featureBranch]);
  await assert.rejects(
    () =>
      restorePersistedBranch({
        projectRoot: repoDir,
        taskId: "task-restore-1",
        persistedBranchName: featureBranch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof BranchIsolationError, "must be instanceof BranchIsolationError");
      assert.equal(err.kind, "branch_missing");
      assert.equal(err.branchName, featureBranch);
      assert.equal(getBranchIsolationMetadata(err)?.actualBranch, "main");
      return true;
    },
  );
});

test("getProjectConfig reads .ai-factory/config.yaml and syncPlanTextToCanonicalFile writes canonical plan", async (t) => {
  const { repoDir, harness } = setupHostEnv(t);

  fs.mkdirSync(path.join(repoDir, ".ai-factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".ai-factory", "config.yaml"),
    [
      "paths:",
      "  plan: .ai-factory/PLAN.md",
      "  fix_plan: .ai-factory/FIX_PLAN.md",
      "language:",
      "  ui: ru",
      "  artifacts: ru",
      "  technical_terms: keep",
      "git:",
      "  enabled: true",
      "  base_branch: main",
      "  create_branches: true",
      "  branch_prefix: aif/",
      "task_defaults:",
      "  plannerMode: full",
      "  maxReviewIterations: 4",
      "",
    ].join("\n"),
    "utf8",
  );

  const cfg = await getProjectConfig(repoDir);
  assert.equal(cfg.language.ui, "ru");
  assert.equal(cfg.language.artifacts, "ru");
  assert.equal(cfg.language.technical_terms, "keep");
  assert.equal(cfg.git.branch_prefix, "aif/");
  assert.equal(cfg.task_defaults.plannerMode, "full");
  assert.equal(cfg.task_defaults.maxReviewIterations, 4);

  const rpcCfg = await harness.experimental_call("hwaGetProjectConfig", {
    projectRoot: repoDir,
  });
  assert.equal(rpcCfg.ok, true);
  if (rpcCfg.ok) {
    assert.equal(rpcCfg.value.language.artifacts, "ru");
  }

  const canonicalPlan = await getCanonicalPlanPath({ projectRoot: repoDir, isFix: false });
  assert.equal(canonicalPlan, path.resolve(repoDir, ".ai-factory/PLAN.md"));

  const canonicalFixPlan = await getCanonicalPlanPath({ projectRoot: repoDir, isFix: true });
  assert.equal(canonicalFixPlan, path.resolve(repoDir, ".ai-factory/FIX_PLAN.md"));

  const syncedPath = await syncPlanTextToCanonicalFile({
    projectRoot: repoDir,
    isFix: false,
    planText: "# Canonical Plan\n\n- [ ] Step 1",
  });
  assert.equal(syncedPath, canonicalPlan);
  assert.equal(await hostExistsSync(canonicalPlan), true);
  assert.equal(
    await hostReadFileSync(canonicalPlan, "utf8"),
    "# Canonical Plan\n\n- [ ] Step 1\n",
  );
});

test("Handoff UI Git overrides overlay getProjectConfig and ensureFeatureBranch over config.yaml", async (t) => {
  const { repoDir } = setupHostEnv(t);
  t.after(() => setHandoffRuntimeSettingsResolver(null));

  fs.mkdirSync(path.join(repoDir, ".ai-factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".ai-factory", "config.yaml"),
    [
      "git:",
      "  enabled: true",
      "  base_branch: main",
      "  create_branches: true",
      "  branch_prefix: aif/",
      "  skip_push_after_commit: true",
      "",
    ].join("\n"),
    "utf8",
  );
  runGitLocal(repoDir, ["add", "-f", ".ai-factory/config.yaml"]);
  runGitLocal(repoDir, ["commit", "-m", "add config.yaml"]);

  // 1. Custom prefix + commit_and_push overrides config.yaml
  setHandoffRuntimeSettingsResolver({
    resolveGitOverride: () => ({
      enabled: true,
      base_branch: "main",
      branch_prefix: "custom/",
      create_branches: true,
      skip_push_after_commit: false,
      commitMode: "commit_and_push",
    }),
  });
  const cfg = await getProjectConfig(repoDir);
  assert.equal(cfg.git.branch_prefix, "custom/");
  assert.equal(cfg.git.skip_push_after_commit, false);

  const created = await ensureFeatureBranch({
    projectRoot: repoDir,
    taskId: "task-override-1",
    title: "Overlay Test",
  });
  assert.equal(created.action, "created");
  assert.ok(created.branchName?.startsWith("custom/overlay-test-"));

  // 2. create_branches: false skips branch creation
  setHandoffRuntimeSettingsResolver({
    resolveGitOverride: () => ({
      enabled: true,
      base_branch: "main",
      branch_prefix: "custom/",
      create_branches: false,
      skip_push_after_commit: true,
      commitMode: "none",
    }),
  });
  const skipped = await ensureFeatureBranch({
    projectRoot: repoDir,
    taskId: "task-override-2",
    title: "No Branch",
  });
  assert.equal(skipped.action, "skipped");
  assert.equal(skipped.reason, "git.create_branches=false");
});

test("hwaFileExists and hwaReadTextFile block path traversal and symlinks outside projectRoot", async (t) => {
  const { tmpRoot, repoDir, harness } = setupHostEnv(t);

  const outsideDir = path.join(tmpRoot, "outside-dir");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideSecret = path.join(tmpRoot, "outside-secret.txt");
  const outsideDirSecret = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET_VALUE\n", "utf8");
  fs.writeFileSync(outsideDirSecret, "DIR_SECRET_VALUE\n", "utf8");

  const insideFile = path.join(repoDir, "inside.txt");
  fs.writeFileSync(insideFile, "hello inside\n", "utf8");

  // Directory symlink / Windows junction pointing outside projectRoot works on all 3 OSes.
  const dirEscape = path.join(repoDir, "escape-dir");
  fs.symlinkSync(outsideDir, dirEscape, process.platform === "win32" ? "junction" : "dir");
  const dirEscapeTarget = path.join(dirEscape, "secret.txt");

  const escapePaths = [
    "../outside-secret.txt",
    "../etc/passwd",
    "/etc/passwd",
    outsideSecret,
    dirEscapeTarget,
  ];
  try {
    const symlinkEscape = path.join(repoDir, "escape-link.txt");
    fs.symlinkSync(outsideSecret, symlinkEscape, "file");
    escapePaths.push(symlinkEscape);
  } catch (err) {
    if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
      throw err;
    }
  }

  // Legitimate inside file works
  assert.deepEqual(
    await harness.experimental_call("hwaFileExists", {
      projectRoot: repoDir,
      targetPath: insideFile,
    }),
    { ok: true, value: true },
  );
  assert.deepEqual(
    await harness.experimental_call("hwaReadTextFile", {
      projectRoot: repoDir,
      targetPath: insideFile,
    }),
    { ok: true, value: "hello inside\n" },
  );

  // Traversal relative path `../outside-secret.txt`, `/etc/passwd`, and symlinks outside root -> false / null
  for (const escapePath of escapePaths) {
    assert.deepEqual(
      await harness.experimental_call("hwaFileExists", {
        projectRoot: repoDir,
        targetPath: escapePath,
      }),
      { ok: true, value: false },
      `hwaFileExists must reject ${escapePath}`,
    );
    assert.deepEqual(
      await harness.experimental_call("hwaReadTextFile", {
        projectRoot: repoDir,
        targetPath: escapePath,
      }),
      { ok: true, value: null },
      `hwaReadTextFile must reject ${escapePath}`,
    );
  }

  // Server proxy host-fs rejects symlink inside projectRoot pointing outside
  assert.equal(await hostExistsSync(dirEscapeTarget), false);
  await assert.rejects(
    () => hostReadFileSync(dirEscapeTarget, "utf8"),
    (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
  );
});

test("seam/host-path selects win32 vs posix by root format and rejects relative roots", () => {
  assert.equal(
    hostResolve("C:\\repo", ".ai-factory", "PLAN.md"),
    "C:\\repo\\.ai-factory\\PLAN.md",
  );
  assert.equal(hostJoin("C:\\repo", "src", "index.ts"), "C:\\repo\\src\\index.ts");
  assert.equal(
    hostResolve("\\\\server\\share\\repo", ".ai-factory", "PLAN.md"),
    "\\\\server\\share\\repo\\.ai-factory\\PLAN.md",
  );
  assert.equal(
    hostRelative("C:\\repo", "C:\\repo\\src\\main.ts"),
    "src\\main.ts",
  );

  assert.equal(
    hostResolve("/repo", ".ai-factory", "PLAN.md"),
    "/repo/.ai-factory/PLAN.md",
  );
  assert.equal(hostJoin("/repo", "src", "index.ts"), "/repo/src/index.ts");

  assert.throws(() => hostResolve("relative/repo", "a"), /absolute first argument/);
  assert.throws(() => hostJoin("relative/repo", "a"), /absolute first argument/);
  assert.throws(() => hostResolve("", "a"), /absolute first argument/);
});

test("readDelegation with readOnly: true performs zero writes and leaves .ai-factory/ mtimes untouched", async (t) => {
  const { repoDir, harness } = setupHostEnv(t);

  const skillDir = path.join(repoDir, ".ai-factory", "skill-context", "aif-implement");
  const globalDir = path.join(repoDir, ".ai-factory", "skill-context");
  fs.mkdirSync(skillDir, { recursive: true });

  const configPath = path.join(repoDir, ".ai-factory.json");
  const implementSkillPath = path.join(skillDir, "SKILL.md");
  const globalContextPath = path.join(globalDir, "global-skill-context.md");

  fs.writeFileSync(
    configPath,
    JSON.stringify({ phases: { implement: { agent: "bb", model: "openai/gpt-5" } } }, null, 2),
    "utf8",
  );
  const staleImplement = [
    "# aif-implement",
    "<!-- bb-aif-helper:delegation:start -->",
    "stale block that would normally be rewritten",
    "<!-- bb-aif-helper:delegation:end -->",
    "",
  ].join("\n");
  const staleGlobal = [
    "# global",
    "<!-- bb-aif-helper:research:start -->",
    "<!-- research-model: openai/gpt-5 -->",
    "stale research instructions",
    "<!-- bb-aif-helper:research:end -->",
    "",
  ].join("\n");
  fs.writeFileSync(implementSkillPath, staleImplement, "utf8");
  fs.writeFileSync(globalContextPath, staleGlobal, "utf8");

  // Backdate mtimes deterministically so even a same-millisecond write would change mtimeMs.
  const past = new Date(Date.now() - 60_000);
  for (const file of [configPath, implementSkillPath, globalContextPath]) {
    fs.utimesSync(file, past, past);
  }
  const mtimesBefore = {
    config: fs.statSync(configPath).mtimeMs,
    implement: fs.statSync(implementSkillPath).mtimeMs,
    global: fs.statSync(globalContextPath).mtimeMs,
  };

  // Direct call with readOnly: true
  const directState = await readDelegation(repoDir, { readOnly: true });
  assert.equal(directState.choice.mode, "bb");
  assert.equal(fs.statSync(configPath).mtimeMs, mtimesBefore.config);
  assert.equal(fs.statSync(implementSkillPath).mtimeMs, mtimesBefore.implement);
  assert.equal(fs.statSync(globalContextPath).mtimeMs, mtimesBefore.global);
  assert.equal(fs.readFileSync(implementSkillPath, "utf8"), staleImplement);

  // Host RPC call('delegation', { root, readOnly: true })
  const rpcState = await harness.experimental_call("delegation", {
    root: repoDir,
    readOnly: true,
  });
  assert.equal(rpcState.choice.mode, "bb");
  assert.equal(fs.statSync(configPath).mtimeMs, mtimesBefore.config);
  assert.equal(fs.statSync(implementSkillPath).mtimeMs, mtimesBefore.implement);
  assert.equal(fs.statSync(globalContextPath).mtimeMs, mtimesBefore.global);
  assert.equal(fs.readFileSync(implementSkillPath, "utf8"), staleImplement);
  assert.equal(fs.readFileSync(globalContextPath, "utf8"), staleGlobal);

  // Positive control: without readOnly: true, the stale block IS refreshed
  await harness.experimental_call("delegation", { root: repoDir });
  assert.notEqual(fs.readFileSync(implementSkillPath, "utf8"), staleImplement);
});

test("ensureFeatureBranch creates branch directly when base_branch is checked out in another worktree", async (t) => {
  const { tmpRoot, repoDir } = setupHostEnv(t);

  // Set up a bare origin and push initial main
  const originDir = path.join(tmpRoot, "origin.git");
  runGitLocal(tmpRoot, ["init", "--bare", originDir]);
  runGitLocal(repoDir, ["remote", "add", "origin", originDir]);
  runGitLocal(repoDir, ["push", "-u", "origin", "main"]);

  // Advance local main in repoDir ahead of origin/main while repoDir holds `main`
  fs.writeFileSync(path.join(repoDir, "local-main.txt"), "local-ahead\n", "utf8");
  runGitLocal(repoDir, ["add", "local-main.txt"]);
  runGitLocal(repoDir, ["commit", "-m", "local main ahead of origin"]);
  const localMainSha = runGitLocal(repoDir, ["rev-parse", "main"]);

  // Create a sibling BB-style worktree on a different branch while repoDir stays on `main`
  const wtDir = path.join(tmpRoot, "wt-task");
  runGitLocal(repoDir, ["worktree", "add", "-b", "bb/thr-1", wtDir, "main"]);
  bindProject({
    projectId: "proj-git-iso-wt",
    hostId: "host-local",
    rootPath: wtDir,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
  });

  // Case 1: local main is ahead of origin/main -> branches directly from local main without checking it out
  const createdLocal = await ensureFeatureBranch({
    projectRoot: wtDir,
    taskId: "task-wt-1",
    title: "Branch From Busy Local Main",
    gitOverride: {
      enabled: true,
      base_branch: "main",
      create_branches: true,
      branch_prefix: "feat/",
      strict_base_update: false,
    },
  });
  assert.equal(createdLocal.action, "created");
  assert.ok(createdLocal.branchName?.startsWith("feat/"));
  assert.equal(await getCurrentBranch(wtDir), createdLocal.branchName);
  assert.equal(runGitLocal(wtDir, ["rev-parse", "HEAD"]), localMainSha);
  assert.equal(runGitLocal(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");

  // Case 2: push local main and advance origin/main from another clone -> strict_base_update picks origin/main
  runGitLocal(repoDir, ["push", "origin", "main"]);
  const otherClone = path.join(tmpRoot, "other-clone");
  runGitLocal(tmpRoot, ["clone", "-b", "main", originDir, otherClone]);
  runGitLocal(otherClone, ["config", "user.name", "Other User"]);
  runGitLocal(otherClone, ["config", "user.email", "other@example.com"]);
  fs.writeFileSync(path.join(otherClone, "remote-main.txt"), "remote-ahead\n", "utf8");
  runGitLocal(otherClone, ["add", "remote-main.txt"]);
  runGitLocal(otherClone, ["commit", "-m", "remote main ahead"]);
  runGitLocal(otherClone, ["push", "origin", "main"]);
  const remoteMainSha = runGitLocal(otherClone, ["rev-parse", "main"]);

  const createdRemote = await ensureFeatureBranch({
    projectRoot: wtDir,
    taskId: "task-wt-2",
    title: "Branch From Busy Remote Main",
    gitOverride: {
      enabled: true,
      base_branch: "main",
      create_branches: true,
      branch_prefix: "feat/",
      strict_base_update: true,
    },
  });
  assert.equal(createdRemote.action, "created");
  assert.equal(runGitLocal(wtDir, ["rev-parse", "HEAD"]), remoteMainSha);
  assert.equal(runGitLocal(repoDir, ["rev-parse", "HEAD"]), localMainSha);

  // Must NOT set upstream tracking to origin/main (--no-track)
  assert.throws(
    () => runGitLocal(wtDir, ["config", "--get", `branch.${createdRemote.branchName}.merge`]),
    "feature branch must not track origin/main",
  );

  // Case 3: narrow single-branch remote.origin.fetch still updates refs/remotes/origin/main
  runGitLocal(repoDir, ["config", "remote.origin.fetch", "+refs/heads/unrelated:refs/remotes/origin/unrelated"]);
  fs.writeFileSync(path.join(otherClone, "narrow-fetch.txt"), "narrow\n", "utf8");
  runGitLocal(otherClone, ["add", "narrow-fetch.txt"]);
  runGitLocal(otherClone, ["commit", "-m", "remote advance under narrow fetch refspec"]);
  runGitLocal(otherClone, ["push", "origin", "main"]);
  const narrowRemoteSha = runGitLocal(otherClone, ["rev-parse", "main"]);

  const createdNarrow = await ensureFeatureBranch({
    projectRoot: wtDir,
    taskId: "task-wt-3",
    title: "Narrow Fetch Refspec",
    gitOverride: {
      enabled: true,
      base_branch: "main",
      create_branches: true,
      branch_prefix: "feat/",
      strict_base_update: true,
    },
  });
  assert.equal(createdNarrow.action, "created");
  assert.equal(runGitLocal(wtDir, ["rev-parse", "HEAD"]), narrowRemoteSha);
  assert.throws(() =>
    runGitLocal(wtDir, ["config", "--get", `branch.${createdNarrow.branchName}.merge`]),
  );

  // Case 4: ensureTaskWorktree when base_branch is checked out in another worktree
  const taskWtPath = path.join(tmpRoot, "wt-subtask");
  const createdTaskWt = await ensureTaskWorktree({
    projectRoot: wtDir,
    taskId: "task-wt-4",
    title: "Subtask Worktree Busy Base",
    explicitWorktreePath: taskWtPath,
    gitOverride: {
      enabled: true,
      base_branch: "main",
      create_branches: true,
      branch_prefix: "feat/",
      strict_base_update: true,
    },
  });
  assert.equal(createdTaskWt.action, "created");
  assert.equal(runGitLocal(taskWtPath, ["rev-parse", "HEAD"]), narrowRemoteSha);
  assert.throws(() =>
    runGitLocal(taskWtPath, ["config", "--get", `branch.${createdTaskWt.branchName}.merge`]),
  );

  // Case 5: diverged local main vs origin/main
  fs.writeFileSync(path.join(repoDir, "diverge.txt"), "diverged\n", "utf8");
  runGitLocal(repoDir, ["add", "diverge.txt"]);
  runGitLocal(repoDir, ["commit", "-m", "diverge local main"]);
  const divergedLocalSha = runGitLocal(repoDir, ["rev-parse", "main"]);

  await assert.rejects(
    () =>
      ensureFeatureBranch({
        projectRoot: wtDir,
        taskId: "task-wt-5",
        title: "Diverged Strict",
        gitOverride: {
          enabled: true,
          base_branch: "main",
          create_branches: true,
          branch_prefix: "feat/",
          strict_base_update: true,
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof BranchIsolationError);
      assert.equal(err.kind, "base_update_failed");
      assert.match(err.message, /fast-forward check for main/);
      return true;
    },
  );

  const createdDivergedNonStrict = await ensureFeatureBranch({
    projectRoot: wtDir,
    taskId: "task-wt-6",
    title: "Diverged Non Strict",
    gitOverride: {
      enabled: true,
      base_branch: "main",
      create_branches: true,
      branch_prefix: "feat/",
      strict_base_update: false,
    },
  });
  assert.equal(createdDivergedNonStrict.action, "created");
  assert.equal(runGitLocal(wtDir, ["rev-parse", "HEAD"]), divergedLocalSha);

  // Case 6: missing origin remote -> fails under strict_base_update=true, falls back to local main when false
  runGitLocal(repoDir, ["remote", "remove", "origin"]);
  await assert.rejects(
    () =>
      ensureFeatureBranch({
        projectRoot: wtDir,
        taskId: "task-wt-7",
        title: "No Origin Strict",
        gitOverride: {
          enabled: true,
          base_branch: "main",
          create_branches: true,
          branch_prefix: "feat/",
          strict_base_update: true,
        },
      }),
    (err: unknown) => err instanceof BranchIsolationError && err.kind === "base_update_failed",
  );

  const createdNoOrigin = await ensureFeatureBranch({
    projectRoot: wtDir,
    taskId: "task-wt-8",
    title: "No Origin Non Strict",
    gitOverride: {
      enabled: true,
      base_branch: "main",
      create_branches: true,
      branch_prefix: "feat/",
      strict_base_update: false,
    },
  });
  assert.equal(createdNoOrigin.action, "created");
  assert.equal(runGitLocal(wtDir, ["rev-parse", "HEAD"]), divergedLocalSha);
});

test("ensureFeatureBranch does not overwrite gitignored local file when branching from busy base", async (t) => {
  const { tmpRoot, repoDir } = setupHostEnv(t);

  const originDir = path.join(tmpRoot, "origin.git");
  runGitLocal(tmpRoot, ["init", "--bare", originDir]);
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "settings.local\n", "utf8");
  runGitLocal(repoDir, ["add", ".gitignore"]);
  runGitLocal(repoDir, ["commit", "-m", "ignore settings.local"]);
  runGitLocal(repoDir, ["remote", "add", "origin", originDir]);
  runGitLocal(repoDir, ["push", "-u", "origin", "main"]);

  // Sibling worktree holds a different branch while repoDir stays on `main`
  const wtDir = path.join(tmpRoot, "wt-ignore");
  runGitLocal(repoDir, ["worktree", "add", "-b", "bb/task", wtDir, "main"]);
  bindProject({
    projectId: "proj-git-iso-ignore",
    hostId: "host-local",
    rootPath: wtDir,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
  });

  // Write local gitignored data in wtDir
  const localIgnoredPath = path.join(wtDir, "settings.local");
  fs.writeFileSync(localIgnoredPath, "local-secret-value\n", "utf8");

  // Force-add conflicting file on main and push to origin
  fs.writeFileSync(path.join(repoDir, "settings.local"), "from-main-value\n", "utf8");
  runGitLocal(repoDir, ["add", "-f", "settings.local"]);
  runGitLocal(repoDir, ["commit", "-m", "force-add settings.local on main"]);
  runGitLocal(repoDir, ["push", "origin", "main"]);

  await assert.rejects(
    () =>
      ensureFeatureBranch({
        projectRoot: wtDir,
        taskId: "task-wt-ignore",
        title: "Preserve Ignored File",
        gitOverride: {
          enabled: true,
          base_branch: "main",
          create_branches: true,
          branch_prefix: "feat/",
          strict_base_update: true,
        },
      }),
    (err: unknown) => err instanceof BranchIsolationError && err.kind === "create_failed",
  );
  assert.equal(fs.readFileSync(localIgnoredPath, "utf8"), "local-secret-value\n");
});

test("restorePersistedBranch honors gitOverride.enabled=true when config.yaml has git.enabled=false", async (t) => {
  const { repoDir } = setupHostEnv(t);

  // Commit .ai-factory/config.yaml with git.enabled: false so working tree stays clean
  const aifDir = path.join(repoDir, ".ai-factory");
  fs.mkdirSync(aifDir, { recursive: true });
  fs.writeFileSync(
    path.join(aifDir, "config.yaml"),
    "git:\n  enabled: false\n  base_branch: main\n  create_branches: false\n",
    "utf8",
  );
  runGitLocal(repoDir, ["add", "-f", ".ai-factory/config.yaml"]);
  runGitLocal(repoDir, ["commit", "-m", "disable git in config.yaml"]);
  runGitLocal(repoDir, ["checkout", "-b", "worktree/feat-override"]);
  runGitLocal(repoDir, ["checkout", "main"]);

  // Without gitOverride -> fails with git_disabled_with_persisted_branch
  await assert.rejects(
    () =>
      restorePersistedBranch({
        projectRoot: repoDir,
        taskId: "task-restore-override",
        persistedBranchName: "worktree/feat-override",
      }),
    (err: unknown) =>
      err instanceof BranchIsolationError && err.kind === "git_disabled_with_persisted_branch",
  );

  // With gitOverride.enabled=true -> switches back to persisted branch cleanly
  await restorePersistedBranch({
    projectRoot: repoDir,
    taskId: "task-restore-override",
    persistedBranchName: "worktree/feat-override",
    gitOverride: { enabled: true },
  });
  assert.equal(await getCurrentBranch(repoDir), "worktree/feat-override");
});
