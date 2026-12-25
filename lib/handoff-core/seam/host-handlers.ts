import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExperimentalHostRpcHandlers } from "@get-bb/plugin-sdk";
import {
  assertCurrentBranch,
  assertWorkingTreeClean,
  branchExists,
  buildTaskWorktreePath,
  countCommitsBetween,
  describeDirtyWorkingTree,
  ensureFeatureBranch,
  ensureTaskWorktree,
  getCurrentBranch,
  getHeadCommitSha,
  isBranchIsolationError,
  isGitRepo,
  projectSupportsTaskWorktrees,
  projectUsesSharedBranchIsolation,
  restorePersistedBranch,
  validateBranchName,
  workingTreeClean,
} from "../shared/gitIsolation.js";
import { getProjectConfig } from "../shared/projectConfig.js";
import { getCanonicalPlanPath } from "../shared/planFile.js";
import { writeHandoffLog } from "./log-sink.js";
import { createCommitReceiptStripper } from "../../../src/plans/markdown-fences.js";
import type {
  DirtyFileEntry,
  HwaError,
  HwaHostContract,
  HwaMethodName,
  HwaResult,
  HwaVerifyCommitPushedResult,
} from "./host-contract.js";

const GIT_STATUS_TIMEOUT_MS = 30_000;
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PLAN_RAW_FILE_BYTES = 64 * 1024 * 1024;

function readMarkdownPlanWithoutReceiptsSync(realTarget: string, rawSize: number): string {
  if (rawSize > MAX_PLAN_RAW_FILE_BYTES) {
    throw new Error(`File exceeds 2 MiB limit (${rawSize} bytes).`);
  }
  const fd = openSync(realTarget, "r");
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder("utf-8");
  const stripper = createCommitReceiptStripper(MAX_TEXT_FILE_BYTES);
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
      const slice = bytesRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, bytesRead);
      if (!stripper.push(decoder.decode(slice, { stream: true }))) {
        throw new Error(`File exceeds 2 MiB limit (${rawSize} bytes).`);
      }
    }
  } finally {
    closeSync(fd);
  }
  const tail = decoder.decode();
  if (tail && !stripper.push(tail)) {
    throw new Error(`File exceeds 2 MiB limit (${rawSize} bytes).`);
  }
  const res = stripper.finish();
  if (res.unterminatedReceipt) {
    throw new Error("Malformed plan: unterminated aif:commit-receipt block.");
  }
  if (res.exceeded) {
    throw new Error(`File exceeds 2 MiB limit (${rawSize} bytes).`);
  }
  return res.text;
}

/**
 * Disable interactive Git credential/terminal prompts for the duration of a synchronous host call.
 */
export function withNonInteractiveGit<T>(fn: () => T): T {
  const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
  const prevGcm = process.env.GCM_INTERACTIVE;
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.GCM_INTERACTIVE = "never";
  try {
    return fn();
  } finally {
    if (prevPrompt === undefined) {
      delete process.env.GIT_TERMINAL_PROMPT;
    } else {
      process.env.GIT_TERMINAL_PROMPT = prevPrompt;
    }
    if (prevGcm === undefined) {
      delete process.env.GCM_INTERACTIVE;
    } else {
      process.env.GCM_INTERACTIVE = prevGcm;
    }
  }
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all` into structured entries.
 */
export function parsePorcelainDirtyFiles(projectRoot: string): DirtyFileEntry[] {
  if (!projectRoot || !isAbsolute(projectRoot) || !existsSync(projectRoot)) {
    return [];
  }

  let stdout = "";
  try {
    stdout = execFileSync(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      {
        cwd: projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_STATUS_TIMEOUT_MS,
      },
    );
  } catch {
    return [];
  }

  if (!stdout) return [];

  const entries: DirtyFileEntry[] = [];
  // Do not trim: leading space on the first `XY path` entry is meaningful.
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record || record.length < 4) continue;

    const x = record[0]!;
    const y = record[1]!;
    const filePath = record.slice(3);
    if (!filePath) continue;
    if (x === "!" && y === "!") continue;

    // Under `-z`, renames/copies emit `XY new_path\0old_path\0`.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }

    if (x === "?" && y === "?") {
      entries.push({
        path: filePath,
        staged: false,
        unstaged: false,
        untracked: true,
      });
      continue;
    }

    entries.push({
      path: filePath,
      staged: x !== " " && x !== "?",
      unstaged: y !== " " && y !== "?",
      untracked: false,
    });
  }

  return entries;
}

function assertAbsoluteProjectRoot(projectRoot: string): void {
  if (!projectRoot || !isAbsolute(projectRoot)) {
    throw new Error(`projectRoot must be an absolute path: ${projectRoot}`);
  }
}

function safeGetCurrentBranch(projectRoot: string): string | null {
  try {
    if (!projectRoot || !isAbsolute(projectRoot) || !existsSync(projectRoot)) {
      return null;
    }
    return getCurrentBranch(projectRoot);
  } catch {
    return null;
  }
}

function readGitConfigValue(projectRoot: string, key: string): string | null {
  try {
    const out = execFileSync("git", ["config", "--get", key], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_STATUS_TIMEOUT_MS,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function verifyCommitPushedOnHost(
  projectRoot: string,
  expectedSha: string,
  branchName?: string | null,
): HwaVerifyCommitPushedResult {
  assertAbsoluteProjectRoot(projectRoot);
  if (!/^[0-9a-f]{7,64}$/i.test(expectedSha)) {
    return {
      pushed: false,
      remote: null,
      remoteBranch: null,
      remoteSha: null,
      reason: "Invalid commit SHA for push verification.",
    };
  }
  if (!isGitRepo(projectRoot)) {
    return {
      pushed: false,
      remote: null,
      remoteBranch: null,
      remoteSha: null,
      reason: "Target directory is not a git repository.",
    };
  }
  const localBranch = (branchName?.trim() || safeGetCurrentBranch(projectRoot) || "").trim();
  if (!localBranch) {
    return {
      pushed: false,
      remote: null,
      remoteBranch: null,
      remoteSha: null,
      reason: "Detached HEAD: cannot determine target remote branch for push verification.",
    };
  }

  const pushRemote =
    readGitConfigValue(projectRoot, `branch.${localBranch}.pushRemote`) ||
    readGitConfigValue(projectRoot, "remote.pushDefault");
  const branchRemote = readGitConfigValue(projectRoot, `branch.${localBranch}.remote`);
  const branchMerge = readGitConfigValue(projectRoot, `branch.${localBranch}.merge`);

  let remote = pushRemote || branchRemote;
  if (!remote) {
    try {
      const remotes = execFileSync("git", ["remote"], {
        cwd: projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_STATUS_TIMEOUT_MS,
      })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (remotes.includes("origin")) {
        remote = "origin";
      }
    } catch {
      remote = null;
    }
  }
  if (!remote) {
    return {
      pushed: false,
      remote: null,
      remoteBranch: null,
      remoteSha: null,
      reason: `No configured git push remote for branch "${localBranch}".`,
    };
  }

  const sameNameRef = `refs/heads/${localBranch}`;
  const candidateRefs: string[] = [sameNameRef];
  if (!pushRemote && branchRemote && branchMerge) {
    const upstreamRef = branchMerge.startsWith("refs/heads/")
      ? branchMerge
      : `refs/heads/${branchMerge.replace(/^refs\/remotes\/[^/]+\//, "")}`;
    if (upstreamRef && upstreamRef !== sameNameRef) {
      candidateRefs.push(upstreamRef);
    }
  }

  let lsRemoteOut = "";
  try {
    lsRemoteOut = execFileSync("git", ["ls-remote", "--heads", "--", remote, ...candidateRefs], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_STATUS_TIMEOUT_MS,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      pushed: false,
      remote,
      remoteBranch: sameNameRef,
      remoteSha: null,
      reason: `Failed to query remote "${remote}" for "${sameNameRef}": ${detail.slice(0, 200)}`,
    };
  }

  const remoteShasByRef = new Map<string, string>();
  for (const line of lsRemoteOut.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/);
    if (sha && ref && candidateRefs.includes(ref) && !remoteShasByRef.has(ref)) {
      remoteShasByRef.set(ref, sha);
    }
  }

  for (const candidateRef of candidateRefs) {
    const remoteSha = remoteShasByRef.get(candidateRef);
    if (!remoteSha) continue;
    if (remoteSha === expectedSha) {
      return {
        pushed: true,
        remote,
        remoteBranch: candidateRef,
        remoteSha,
        reason: null,
      };
    }
    if (!/^[0-9a-f]{40,64}$/i.test(remoteSha)) continue;
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", expectedSha, remoteSha], {
        cwd: projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_STATUS_TIMEOUT_MS,
      });
      return {
        pushed: true,
        remote,
        remoteBranch: candidateRef,
        remoteSha,
        reason: null,
      };
    } catch {
      // Check any remaining candidate refs before failing.
    }
  }

  const primarySha = remoteShasByRef.get(sameNameRef) ?? null;
  if (primarySha) {
    return {
      pushed: false,
      remote,
      remoteBranch: sameNameRef,
      remoteSha: primarySha,
      reason: `Remote "${remote}" ${sameNameRef} is at ${primarySha.slice(0, 12)}, expected ${expectedSha.slice(0, 12)}.`,
    };
  }
  const checkedRef = candidateRefs[1] ?? sameNameRef;
  const fallbackSha = remoteShasByRef.get(checkedRef) ?? null;
  return {
    pushed: false,
    remote,
    remoteBranch: sameNameRef,
    remoteSha: fallbackSha,
    reason: fallbackSha
      ? `Remote branch "${sameNameRef}" was not found on remote "${remote}" (upstream "${checkedRef}" is at ${fallbackSha.slice(0, 12)}, expected ${expectedSha.slice(0, 12)}).`
      : `Remote branch "${sameNameRef}" was not found on remote "${remote}".`,
  };
}

function isStrictlyInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (!rel || rel === ".") return false;
  if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
  return !isAbsolute(rel);
}

function resolveContainedPath(projectRoot: string, targetPath: string): string | null {
  assertAbsoluteProjectRoot(projectRoot);
  const realRoot = realpathSync(projectRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`projectRoot must be an existing directory: ${projectRoot}`);
  }

  const candidate = resolve(realRoot, targetPath);
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return null;
  }

  return isStrictlyInsideRoot(realRoot, realTarget) ? realTarget : null;
}

function assertNoSymlinkSegmentsUnderRealRoot(
  realRoot: string,
  relPath: string,
  rawCanonical: string,
): void {
  const parts = relPath.split(/[\\/]+/);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part === "." || part === "..") {
      throw new Error(`Invalid plan path segment in: ${rawCanonical}`);
    }
    cur = resolve(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Plan path must not traverse symbolic links: ${rawCanonical}`);
    }
    const isLast = i === parts.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new Error(`Plan path ancestor is not a directory: ${rawCanonical}`);
    }
    if (isLast && st.isDirectory()) {
      throw new Error(`Plan path points to a directory: ${rawCanonical}`);
    }
  }
}

function resolveContainedCanonicalPlanTarget(input: {
  projectRoot: string;
  isFix: boolean;
  planPath?: string | null;
}): { canonicalPath: string; realRoot: string; relFromRoot: string; realTargetPath: string } {
  assertAbsoluteProjectRoot(input.projectRoot);
  if (input.planPath?.includes("\0")) {
    throw new Error("Plan path must not contain NUL bytes");
  }
  const realRoot = realpathSync(input.projectRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`projectRoot must be an existing directory: ${input.projectRoot}`);
  }

  const resolvedInputRoot = resolve(input.projectRoot);
  const canonicalPath = getCanonicalPlanPath({
    projectRoot: input.projectRoot,
    isFix: input.isFix,
    planPath: input.planPath ?? undefined,
  });
  if (canonicalPath.includes("\0")) {
    throw new Error("Plan path must not contain NUL bytes");
  }

  const relFromRoot = relative(resolvedInputRoot, canonicalPath);
  if (
    !relFromRoot ||
    relFromRoot === "." ||
    relFromRoot === ".." ||
    relFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(relFromRoot)
  ) {
    throw new Error(`Plan path escapes projectRoot: ${canonicalPath}`);
  }

  const realTargetPath = resolve(realRoot, relFromRoot);
  if (!isStrictlyInsideRoot(realRoot, realTargetPath)) {
    throw new Error(`Plan path escapes projectRoot: ${canonicalPath}`);
  }

  assertNoSymlinkSegmentsUnderRealRoot(realRoot, relFromRoot, canonicalPath);
  return { canonicalPath, realRoot, relFromRoot, realTargetPath };
}

function toHwaError(err: unknown): HwaError {
  if (isBranchIsolationError(err)) {
    const rawActual = (err as { actualBranch?: unknown }).actualBranch;
    const actualBranch =
      typeof rawActual === "string" || rawActual === null
        ? rawActual
        : safeGetCurrentBranch(err.projectRoot);
    return {
      type: "branch_isolation",
      kind: err.kind,
      message: err.message,
      branchName: err.branchName,
      actualBranch,
      projectRoot: err.projectRoot,
      dirtyFiles: parsePorcelainDirtyFiles(err.projectRoot),
    };
  }

  if (err instanceof Error) {
    return {
      type: "error",
      name: err.name || "Error",
      message: err.message,
    };
  }

  return {
    type: "error",
    name: "Error",
    message: String(err),
  };
}

function runGuarded<T>(method: HwaMethodName, fn: () => T): HwaResult<T> {
  const startedAt = Date.now();
  try {
    const value = withNonInteractiveGit(fn);
    writeHandoffLog("debug", "[handoff:host]", method, {
      elapsedMs: Date.now() - startedAt,
      outcome: "ok",
    });
    return { ok: true, value };
  } catch (err) {
    const error = withNonInteractiveGit(() => toHwaError(err));
    writeHandoffLog("debug", "[handoff:host]", method, {
      elapsedMs: Date.now() - startedAt,
      outcome: error.type,
      ...(error.type === "branch_isolation" ? { kind: error.kind } : { name: error.name }),
    });
    return { ok: false, error };
  }
}

export const hwaHandlers: ExperimentalHostRpcHandlers<HwaHostContract> = {
  hwaIsGitRepo: (input) =>
    runGuarded("hwaIsGitRepo", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return isGitRepo(input.projectRoot);
    }),

  hwaGetCurrentBranch: (input) =>
    runGuarded("hwaGetCurrentBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return getCurrentBranch(input.projectRoot);
    }),

  hwaGetHeadCommitSha: (input) =>
    runGuarded("hwaGetHeadCommitSha", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return getHeadCommitSha(input.projectRoot);
    }),

  hwaCountCommitsBetween: (input) =>
    runGuarded("hwaCountCommitsBetween", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return countCommitsBetween(input.projectRoot, input.baseSha, input.headSha);
    }),

  hwaBranchExists: (input) =>
    runGuarded("hwaBranchExists", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return branchExists(input.projectRoot, input.branchName);
    }),

  hwaWorkingTreeClean: (input) =>
    runGuarded("hwaWorkingTreeClean", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return workingTreeClean(input.projectRoot);
    }),

  hwaDescribeDirtyWorkingTree: (input) =>
    runGuarded("hwaDescribeDirtyWorkingTree", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return describeDirtyWorkingTree(input.projectRoot);
    }),

  hwaProjectUsesSharedBranchIsolation: (input) =>
    runGuarded("hwaProjectUsesSharedBranchIsolation", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return projectUsesSharedBranchIsolation(input.projectRoot, input.gitOverride);
    }),

  hwaProjectSupportsTaskWorktrees: (input) =>
    runGuarded("hwaProjectSupportsTaskWorktrees", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return projectSupportsTaskWorktrees(input.projectRoot, input.gitOverride);
    }),

  hwaAssertWorkingTreeClean: (input) =>
    runGuarded("hwaAssertWorkingTreeClean", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      assertWorkingTreeClean(input.projectRoot, input.branchName);
      return null;
    }),

  hwaAssertCurrentBranch: (input) =>
    runGuarded("hwaAssertCurrentBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      assertCurrentBranch(input.projectRoot, input.expected);
      return null;
    }),

  hwaValidateBranchName: (input) =>
    runGuarded("hwaValidateBranchName", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      validateBranchName(input.projectRoot, input.branchName);
      return null;
    }),

  hwaEnsureFeatureBranch: (input) =>
    runGuarded("hwaEnsureFeatureBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      const res = ensureFeatureBranch(input);
      return {
        action: res.action,
        branchName: res.branchName,
        reason: res.reason ?? null,
      };
    }),

  hwaRestorePersistedBranch: (input) =>
    runGuarded("hwaRestorePersistedBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      restorePersistedBranch(input);
      return null;
    }),

  hwaEnsureTaskWorktree: (input) =>
    runGuarded("hwaEnsureTaskWorktree", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      const res = ensureTaskWorktree(input);
      return {
        action: res.action,
        branchName: res.branchName,
        worktreePath: res.worktreePath,
        reason: res.reason ?? null,
      };
    }),

  hwaBuildTaskWorktreePath: (input) =>
    runGuarded("hwaBuildTaskWorktreePath", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return buildTaskWorktreePath(input.projectRoot, input.branchName, input.taskId);
    }),

  hwaGetProjectConfig: (input) =>
    runGuarded("hwaGetProjectConfig", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      const cfg = getProjectConfig(input.projectRoot);
      // AI Factory 2.22+ allows `workflow.plan_id_format: sequential`, which AI Factory itself
      // force-disables in Handoff mode (HANDOFF_BRANCH_PREPARED=1) in favor of `slug`.
      // Normalize unknown enum values so host RPC output validation never rejects valid project configs.
      const rawPlanIdFormat = cfg.workflow.plan_id_format as string;
      const planIdFormat: "slug" | "timestamp" | "uuid" =
        rawPlanIdFormat === "slug" || rawPlanIdFormat === "timestamp" || rawPlanIdFormat === "uuid"
          ? rawPlanIdFormat
          : "slug";
      const rawVerifyMode = cfg.workflow.verify_mode as string;
      const verifyMode: "strict" | "normal" | "lenient" =
        rawVerifyMode === "strict" || rawVerifyMode === "normal" || rawVerifyMode === "lenient"
          ? rawVerifyMode
          : "normal";
      return {
        ...cfg,
        workflow: {
          auto_create_dirs: typeof cfg.workflow.auto_create_dirs === "boolean" ? cfg.workflow.auto_create_dirs : true,
          plan_id_format: planIdFormat,
          analyze_updates_architecture:
            typeof cfg.workflow.analyze_updates_architecture === "boolean"
              ? cfg.workflow.analyze_updates_architecture
              : true,
          architecture_updates_roadmap:
            typeof cfg.workflow.architecture_updates_roadmap === "boolean"
              ? cfg.workflow.architecture_updates_roadmap
              : true,
          verify_mode: verifyMode,
        },
        task_defaults: {
          autoMode: cfg.task_defaults.autoMode ?? null,
          plannerMode: cfg.task_defaults.plannerMode ?? null,
          skipReview: cfg.task_defaults.skipReview ?? null,
          useSubagents: cfg.task_defaults.useSubagents ?? null,
          planTests: cfg.task_defaults.planTests ?? null,
          maxReviewIterations: cfg.task_defaults.maxReviewIterations ?? null,
        },
      };
    }),

  hwaGetCanonicalPlanPath: (input) =>
    runGuarded("hwaGetCanonicalPlanPath", () => {
      return resolveContainedCanonicalPlanTarget(input).canonicalPath;
    }),

  hwaSyncPlanText: (input) =>
    runGuarded("hwaSyncPlanText", () => {
      const { canonicalPath, realRoot, relFromRoot, realTargetPath } =
        resolveContainedCanonicalPlanTarget(input);
      mkdirSync(dirname(realTargetPath), { recursive: true });
      assertNoSymlinkSegmentsUnderRealRoot(realRoot, relFromRoot, canonicalPath);
      const normalized = (input.planText ?? "").trimEnd();
      const tmp = `${realTargetPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, `${normalized}\n`, { encoding: "utf8", flag: "wx" });
        renameSync(tmp, realTargetPath);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          // Best-effort temp file cleanup
        }
        throw err;
      }
      return canonicalPath;
    }),

  hwaFileExists: (input) =>
    runGuarded("hwaFileExists", () => {
      const realTarget = resolveContainedPath(input.projectRoot, input.targetPath);
      if (!realTarget) return false;
      return existsSync(realTarget);
    }),

  hwaReadTextFile: (input) =>
    runGuarded("hwaReadTextFile", () => {
      const realTarget = resolveContainedPath(input.projectRoot, input.targetPath);
      if (!realTarget) return null;
      const st = statSync(realTarget);
      if (!st.isFile()) return null;
      if (st.size > MAX_TEXT_FILE_BYTES) {
        if (realTarget.toLowerCase().endsWith(".md")) {
          return readMarkdownPlanWithoutReceiptsSync(realTarget, st.size);
        }
        throw new Error(`File exceeds 2 MiB limit (${st.size} bytes).`);
      }
      return readFileSync(realTarget, "utf8");
    }),

  hwaGitStatus: (input) =>
    runGuarded("hwaGitStatus", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      if (!isGitRepo(input.projectRoot)) {
        return {
          isRepo: false,
          branch: null,
          headSha: null,
          dirtyFiles: [],
        };
      }
      return {
        isRepo: true,
        branch: getCurrentBranch(input.projectRoot),
        headSha: getHeadCommitSha(input.projectRoot),
        dirtyFiles: parsePorcelainDirtyFiles(input.projectRoot),
      };
    }),

  hwaGitChangedFiles: (input) =>
    runGuarded("hwaGitChangedFiles", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      if (!isGitRepo(input.projectRoot)) {
        return [];
      }
      const stdout = execFileSync(
        "git",
        ["diff", "--name-only", "-z", input.baseSha, input.headSha],
        {
          cwd: input.projectRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: GIT_STATUS_TIMEOUT_MS,
        },
      );
      return stdout.split("\0").filter(Boolean);
    }),

  hwaVerifyCommitPushed: (input) =>
    runGuarded("hwaVerifyCommitPushed", () =>
      verifyCommitPushedOnHost(input.projectRoot, input.expectedSha, input.branchName),
    ),
};
