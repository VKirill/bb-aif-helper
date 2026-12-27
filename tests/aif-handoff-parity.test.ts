import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { getEnv } from "../lib/handoff-core/shared/env.ts";
import { findMonorepoRootFromUrl } from "../lib/handoff-core/shared/index.ts";
import { initProject } from "../lib/handoff-core/runtime/index.ts";
import {
  configureHandoffEnv,
  handoffEnvSource,
  resetHandoffEnv,
} from "../lib/handoff-core/seam/env-source.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HANDOFF_CORE_ROOT = path.join(REPO_ROOT, "lib", "handoff-core");
const LOCK_PATH = path.join(HANDOFF_CORE_ROOT, "UPSTREAM.lock.json");

interface UpstreamLockEntry {
  sourcePath: string;
  class: "V" | "A" | "S" | "N" | "R";
  upstreamSha256: string;
  patch?: string;
}

interface UpstreamLockFile {
  upstreamRepo: string;
  upstreamSha: string;
  files: Record<string, UpstreamLockEntry>;
}

const CORE_SUBDIRS = ["agent", "data", "runtime", "shared"] as const;

const PROXY_FILES = new Set([
  "lib/handoff-core/seam/host-git.ts",
  "lib/handoff-core/seam/host-config.ts",
  "lib/handoff-core/seam/host-plan-file.ts",
  "lib/handoff-core/seam/host-fs.ts",
]);

const ASYNC_PROXY_FUNCTIONS = new Set([
  // seam/host-git.ts
  "isGitRepo",
  "getCurrentBranch",
  "getHeadCommitSha",
  "countCommitsBetween",
  "branchExists",
  "workingTreeClean",
  "describeDirtyWorkingTree",
  "projectUsesSharedBranchIsolation",
  "projectSupportsTaskWorktrees",
  "assertWorkingTreeClean",
  "assertCurrentBranch",
  "validateBranchName",
  "ensureFeatureBranch",
  "restorePersistedBranch",
  "ensureTaskWorktree",
  "buildTaskWorktreePath",
  "getGitStatus",
  "getChangedFilesBetween",
  "verifyCommitPushed",
  // seam/host-config.ts
  "getProjectConfig",
  // seam/host-plan-file.ts
  "getCanonicalPlanPath",
  "syncPlanTextToCanonicalFile",
  // seam/host-fs.ts
  "existsSync",
  "readFileSync",
]);

// Host-executed modules + documented unreachable/utility locations from arch-01 §3.3 & §4.10.
const ALLOWED_NODE_FS_PATH_FILES = new Set([
  // Host-executed modules in shared/
  "lib/handoff-core/shared/gitIsolation.ts",
  "lib/handoff-core/shared/projectConfig.ts",
  "lib/handoff-core/shared/planFile.ts",
  // Benign load-time / unreachable verbatim shared/ files (arch-01 §3.3)
  "lib/handoff-core/shared/monorepoRoot.ts",
  "lib/handoff-core/shared/pathValidation.ts",
  "lib/handoff-core/shared/projectInit.ts",
  // Four documented unreachable server-side locations (arch-01 §4.10)
  "lib/handoff-core/agent/coordinator.ts",
  "lib/handoff-core/agent/queryAudit.ts",
  "lib/handoff-core/runtime/projectInit.ts",
  "lib/handoff-core/runtime/adapters/codex/subagentStrategy.ts",
]);

function toRepoRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
}

function listCoreTsFiles(): string[] {
  const result: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        result.push(toRepoRel(full));
      }
    }
  };
  for (const sub of CORE_SUBDIRS) {
    walk(path.join(HANDOFF_CORE_ROOT, sub));
  }
  return result.sort();
}

function sha256File(filePath: string): string {
  // Normalize CRLF -> LF so checkouts under Windows core.autocrlf=true still verify upstream content parity.
  const raw = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function loadProgram() {
  const configPath = path.join(REPO_ROOT, "tsconfig.json");
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(readResult.error, undefined, "tsconfig.json must parse cleanly");
  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, REPO_ROOT);
  assert.equal(parsed.errors.length, 0, "tsconfig.json options must parse without errors");
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });
  return { program, checker: program.getTypeChecker() };
}

function unwrapTransparentParents(node: ts.Node): { child: ts.Node; parent: ts.Node | undefined } {
  let cur: ts.Node = node;
  let parent = cur.parent;
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isTypeAssertionExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isSatisfiesExpression(parent))
  ) {
    cur = parent;
    parent = cur.parent;
  }
  return { child: cur, parent };
}

function findEnclosingFunction(node: ts.Node): ts.SignatureDeclaration | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function isAsyncFunction(fn: ts.SignatureDeclaration | undefined): boolean {
  if (!fn) return false;
  return (ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async) !== 0;
}

function isHandledAsyncCall(callExpr: ts.CallExpression): boolean {
  const { child, parent } = unwrapTransparentParents(callExpr);
  if (!parent) return false;

  if (ts.isAwaitExpression(parent)) {
    return true;
  }

  if (ts.isReturnStatement(parent)) {
    return isAsyncFunction(findEnclosingFunction(parent));
  }

  if (ts.isArrowFunction(parent) && parent.body === child) {
    return isAsyncFunction(parent);
  }

  // Also allow Promise combinators (e.g. Promise.all([...])) if awaited or returned.
  if (
    ts.isArrayLiteralExpression(parent) &&
    parent.parent &&
    ts.isCallExpression(parent.parent) &&
    ts.isPropertyAccessExpression(parent.parent.expression) &&
    ts.isIdentifier(parent.parent.expression.expression) &&
    parent.parent.expression.expression.text === "Promise"
  ) {
    return isHandledAsyncCall(parent.parent);
  }

  return false;
}

function containsDirectAwait(node: ts.Node): ts.AwaitExpression | null {
  let found: ts.AwaitExpression | null = null;
  const visit = (cur: ts.Node): void => {
    if (found) return;
    if (ts.isAwaitExpression(cur)) {
      found = cur;
      return;
    }
    if (ts.isFunctionLike(cur)) {
      return;
    }
    ts.forEachChild(cur, visit);
  };
  ts.forEachChild(node, visit);
  return found;
}

function isNodeFsOrPathSpecifier(specifier: string): boolean {
  return (
    specifier === "node:fs" ||
    specifier === "node:fs/promises" ||
    specifier === "fs" ||
    specifier === "fs/promises" ||
    specifier === "node:path" ||
    specifier === "node:path/posix" ||
    specifier === "node:path/win32" ||
    specifier === "path" ||
    specifier === "path/posix" ||
    specifier === "path/win32"
  );
}

test("UPSTREAM.lock.json class V files match upstreamSha256 byte-for-byte", () => {
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8")) as UpstreamLockFile;
  assert.ok(lock.upstreamSha, "upstreamSha must be set");

  const requiredClassV = [
    "runtime/languagePolicy.ts",
    "shared/stateMachine.ts",
    "agent/errorClassifier.ts",
    "agent/stageErrorHandler.ts",
  ];
  for (const rel of requiredClassV) {
    const entry = lock.files[rel];
    assert.ok(entry, `UPSTREAM.lock.json must contain ${rel}`);
    assert.equal(entry.class, "V", `${rel} must remain class V`);
  }

  assert.equal(
    lock.files["agent/subagentQuery.ts"]?.class,
    "N",
    "agent/subagentQuery.ts must be class N",
  );
  assert.equal(
    lock.files["agent/subagentQuery.ts"]?.patch,
    "agent-subagentQuery.patch",
    "agent/subagentQuery.ts must reference agent-subagentQuery.patch",
  );
  assert.equal(
    lock.files["runtime/types.ts"]?.class,
    "N",
    "runtime/types.ts must be class N",
  );
  assert.equal(
    lock.files["runtime/types.ts"]?.patch,
    "runtime-types.patch",
    "runtime/types.ts must reference runtime-types.patch",
  );

  let verifiedV = 0;
  for (const [rel, entry] of Object.entries(lock.files)) {
    const abs = path.join(HANDOFF_CORE_ROOT, rel);
    assert.ok(fs.existsSync(abs), `Locked file missing on disk: ${rel}`);

    if (entry.class === "V") {
      const actualSha = sha256File(abs);
      assert.equal(
        actualSha,
        entry.upstreamSha256,
        `Class V file ${rel} drifted from upstreamSha256`,
      );
      verifiedV += 1;
    }

    if (entry.patch) {
      const patchPath = path.join(HANDOFF_CORE_ROOT, "patches", entry.patch);
      assert.ok(fs.existsSync(patchPath), `Patch file missing for ${rel}: ${entry.patch}`);
      assert.ok(fs.statSync(patchPath).size > 0, `Patch file is empty: ${entry.patch}`);
    }
  }

  assert.ok(verifiedV >= 60, `Expected >= 60 class V files, verified ${verifiedV}`);
});

test("UPSTREAM.lock.json patches parse cleanly with git apply and round-trip to upstreamSha256", () => {
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8")) as UpstreamLockFile;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aif-patch-parity-"));
  const failures: string[] = [];
  let verifiedPatches = 0;

  try {
    for (const [rel, entry] of Object.entries(lock.files)) {
      if (!entry.patch) continue;
      const patchPath = path.join(HANDOFF_CORE_ROOT, "patches", entry.patch);
      const localAbs = path.join(HANDOFF_CORE_ROOT, rel);

      // 1. Validate raw patch file parses cleanly with standard `git apply --numstat`.
      try {
        execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "apply", "--numstat", patchPath], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const msg = err instanceof Error ? (err as { stderr?: string }).stderr || err.message : String(err);
        failures.push(`${entry.patch} (${rel}): git apply --numstat failed: ${msg.trim()}`);
        continue;
      }

      // 2. Rewrite only the two file header paths for temp-dir reverse/forward verification.
      const rawPatch = fs.readFileSync(patchPath, "utf8").replace(/\r\n/g, "\n");
      const lines = rawPatch.split("\n");
      let sawMinus = false;
      let sawPlus = false;
      const normalizedLines = lines.map((line) => {
        if (!sawMinus && line.startsWith("--- ")) {
          sawMinus = true;
          return `--- a/${rel}`;
        }
        if (sawMinus && !sawPlus && line.startsWith("+++ ")) {
          sawPlus = true;
          return `+++ b/${rel}`;
        }
        return line;
      });
      const normalizedPatch = normalizedLines.join("\n");

      const workFile = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(workFile), { recursive: true });
      const localBytes = fs.readFileSync(localAbs, "utf8").replace(/\r\n/g, "\n");
      fs.writeFileSync(workFile, localBytes, "utf8");

      const tempPatch = path.join(tmpDir, `${entry.patch}.norm`);
      fs.writeFileSync(tempPatch, normalizedPatch, "utf8");

      try {
        execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "apply", "--reverse", "--whitespace=nowarn", tempPatch], {
          cwd: tmpDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const msg = err instanceof Error ? (err as { stderr?: string }).stderr || err.message : String(err);
        failures.push(`${entry.patch} (${rel}): reverse apply failed against vendored file: ${msg.trim()}`);
        continue;
      }

      const reconstructedSha = sha256File(workFile);
      if (reconstructedSha !== entry.upstreamSha256) {
        failures.push(
          `${entry.patch} (${rel}): reverse-applied sha256 ${reconstructedSha} !== upstreamSha256 ${entry.upstreamSha256}`,
        );
        continue;
      }

      // 3. Forward apply must reproduce the vendored file byte-for-byte (LF line endings).
      try {
        execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "apply", "--whitespace=nowarn", tempPatch], {
          cwd: tmpDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const msg = err instanceof Error ? (err as { stderr?: string }).stderr || err.message : String(err);
        failures.push(`${entry.patch} (${rel}): forward apply failed: ${msg.trim()}`);
        continue;
      }

      const forwardBytes = fs.readFileSync(workFile, "utf8").replace(/\r\n/g, "\n");
      if (forwardBytes !== localBytes) {
        failures.push(`${entry.patch} (${rel}): forward-applied file differs from vendored file`);
        continue;
      }

      verifiedPatches += 1;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.deepEqual(failures, [], `Vendored handoff-core patches failed parity check:\n${failures.join("\n")}`);
  assert.ok(verifiedPatches >= 20, `Expected >= 20 verified patches, got ${verifiedPatches}`);
});

test("AST audit: async host proxy calls are awaited, transactions have no await, and server files avoid node:fs/node:path", () => {
  const { program, checker } = loadProgram();
  const coreFiles = listCoreTsFiles();
  assert.ok(coreFiles.length > 0, "handoff-core files must be discovered");

  const missingAwaitViolations: string[] = [];
  const transactionAwaitViolations: string[] = [];
  const forbiddenFsPathImports: string[] = [];
  let proxyCallsChecked = 0;
  let transactionsChecked = 0;

  for (const relPath of coreFiles) {
    const absPath = path.join(REPO_ROOT, relPath);
    const sf = program.getSourceFile(absPath);
    assert.ok(sf, `TypeScript program must include ${relPath}`);

    const lineOf = (pos: number): number =>
      sf.getLineAndCharacterOfPosition(pos).line + 1;

    const visit = (node: ts.Node): void => {
      // 1. Check imports/requires of node:fs / node:path
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (isNodeFsOrPathSpecifier(spec) && !ALLOWED_NODE_FS_PATH_FILES.has(relPath)) {
          forbiddenFsPathImports.push(`${relPath}:${lineOf(node.getStart(sf))} import "${spec}"`);
        }
      } else if (ts.isCallExpression(node)) {
        if (
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0]!)
        ) {
          const spec = node.arguments[0]!.text;
          if (isNodeFsOrPathSpecifier(spec) && !ALLOWED_NODE_FS_PATH_FILES.has(relPath)) {
            forbiddenFsPathImports.push(`${relPath}:${lineOf(node.getStart(sf))} dynamic "${spec}"`);
          }
        }

        // 2. Check async host proxy calls for await/return in async
        const sig = checker.getResolvedSignature(node);
        const decl = sig?.getDeclaration();
        if (decl) {
          const declRel = toRepoRel(decl.getSourceFile().fileName);
          if (PROXY_FILES.has(declRel)) {
            const sym = checker.getSymbolAtLocation(node.expression);
            const resolvedSym =
              sym && (sym.flags & ts.SymbolFlags.Alias) !== 0
                ? checker.getAliasedSymbol(sym)
                : sym;
            const fnName =
              resolvedSym?.getName() ??
              (ts.isIdentifier(node.expression)
                ? node.expression.text
                : ts.isPropertyAccessExpression(node.expression)
                  ? node.expression.name.text
                  : "");

            if (ASYNC_PROXY_FUNCTIONS.has(fnName)) {
              proxyCallsChecked += 1;
              if (!isHandledAsyncCall(node)) {
                missingAwaitViolations.push(
                  `${relPath}:${lineOf(node.getStart(sf))} ${fnName}()`,
                );
              }
            }
          }
        }

        // 3. Check getDb().transaction(...) and guardTaskAttemptWrite(...) have no async/await
        const isTransactionCall =
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "transaction";
        const isGuardWriteCall =
          ts.isIdentifier(node.expression) &&
          node.expression.text === "guardTaskAttemptWrite";

        if (isTransactionCall || isGuardWriteCall) {
          const cbArg = isTransactionCall ? node.arguments[0] : node.arguments[1];
          if (cbArg && (ts.isArrowFunction(cbArg) || ts.isFunctionExpression(cbArg))) {
            transactionsChecked += 1;
            if (isAsyncFunction(cbArg)) {
              transactionAwaitViolations.push(
                `${relPath}:${lineOf(cbArg.getStart(sf))} async transaction callback`,
              );
            }
            const directAwait = containsDirectAwait(cbArg.body);
            if (directAwait) {
              transactionAwaitViolations.push(
                `${relPath}:${lineOf(directAwait.getStart(sf))} await inside transaction`,
              );
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  assert.ok(proxyCallsChecked > 20, `Expected > 20 proxy calls inspected, got ${proxyCallsChecked}`);
  assert.ok(transactionsChecked > 10, `Expected > 10 transaction callbacks inspected, got ${transactionsChecked}`);

  assert.deepEqual(
    missingAwaitViolations,
    [],
    `Found unawaited host proxy calls:\n${missingAwaitViolations.join("\n")}`,
  );
  assert.deepEqual(
    transactionAwaitViolations,
    [],
    `Found async/await inside SQLite transaction:\n${transactionAwaitViolations.join("\n")}`,
  );
  assert.deepEqual(
    forbiddenFsPathImports,
    [],
    `Found unauthorized node:fs/node:path imports in server handoff-core files:\n${forbiddenFsPathImports.join("\n")}`,
  );
});

test("handoffEnvSource pins BB invariants and cannot be overridden", () => {
  resetHandoffEnv();
  try {
    const source = handoffEnvSource();
    assert.equal(source.AIF_AGENT_ATTEMPT_RECOVERY_ENABLED, "true");
    assert.equal(source.AIF_GITHUB_ENABLED, "false");
    assert.equal(source.PARTICIPANTS_MODE_ENABLED, "false");
    assert.equal(source.AGENT_QUERY_AUDIT_ENABLED, "false");
    assert.equal(source.AGENT_INACTIVITY_TIMEOUT_MS, String(20 * 60 * 1000));
    assert.equal(source.AGENT_COMMAND_SILENCE_TIMEOUT_MS, String(60 * 60 * 1000));

    const defaultParsed = getEnv();
    assert.equal(defaultParsed.AGENT_INACTIVITY_TIMEOUT_MS, 20 * 60 * 1000);
    assert.equal(defaultParsed.AGENT_COMMAND_SILENCE_TIMEOUT_MS, 60 * 60 * 1000);

    configureHandoffEnv({
      AIF_AGENT_ATTEMPT_RECOVERY_ENABLED: "false",
      AIF_GITHUB_ENABLED: "true",
      PARTICIPANTS_MODE_ENABLED: "true",
      AGENT_QUERY_AUDIT_ENABLED: "true",
      POLL_INTERVAL_MS: "15000",
      AGENT_INACTIVITY_TIMEOUT_MS: 900_000,
      AGENT_COMMAND_SILENCE_TIMEOUT_MS: 1_800_000,
    });

    const afterOverride = handoffEnvSource();
    assert.equal(afterOverride.AIF_AGENT_ATTEMPT_RECOVERY_ENABLED, "true");
    assert.equal(afterOverride.AIF_GITHUB_ENABLED, "false");
    assert.equal(afterOverride.PARTICIPANTS_MODE_ENABLED, "false");
    assert.equal(afterOverride.AGENT_QUERY_AUDIT_ENABLED, "false");
    assert.equal(afterOverride.POLL_INTERVAL_MS, "15000");
    assert.equal(afterOverride.AGENT_INACTIVITY_TIMEOUT_MS, "900000");
    assert.equal(afterOverride.AGENT_COMMAND_SILENCE_TIMEOUT_MS, "1800000");

    const parsed = getEnv();
    assert.equal(parsed.AIF_AGENT_ATTEMPT_RECOVERY_ENABLED, true);
    assert.equal(parsed.AIF_GITHUB_PROJECT_CLONE_ENABLED, false);
    assert.equal(parsed.AIF_GITHUB_ISSUE_PR_ENABLED, false);
    assert.equal(parsed.PARTICIPANTS_MODE_ENABLED, false);
    assert.equal(parsed.AGENT_QUERY_AUDIT_ENABLED, false);
    assert.equal(parsed.POLL_INTERVAL_MS, 15000);
    assert.equal(parsed.AGENT_INACTIVITY_TIMEOUT_MS, 900_000);
    assert.equal(parsed.AGENT_COMMAND_SILENCE_TIMEOUT_MS, 1_800_000);
  } finally {
    resetHandoffEnv();
  }
});

test("server.ts and host.ts dependency graphs are CJS-safe (no top-level await or unsafe import.meta)", () => {
  assert.ok(findMonorepoRootFromUrl(undefined).length > 0);
  assert.deepEqual(
    initProject({ projectRoot: REPO_ROOT, registry: { listRuntimes: () => [] } as never }),
    { ok: true },
  );

  const { program } = loadProgram();
  const compilerOptions = program.getCompilerOptions();

  const collectReachableRepoFiles = (entryRel: string): Set<string> => {
    const visited = new Set<string>();
    const queue = [path.join(REPO_ROOT, entryRel)];

    while (queue.length > 0) {
      const absPath = queue.shift()!;
      const relPath = toRepoRel(absPath);
      if (visited.has(relPath)) continue;
      const sf = program.getSourceFile(absPath);
      if (!sf || sf.isDeclarationFile) continue;
      visited.add(relPath);

      const enqueueSpecifier = (specifier: string): void => {
        const resolved = ts.resolveModuleName(specifier, absPath, compilerOptions, ts.sys)
          .resolvedModule?.resolvedFileName;
        if (!resolved || resolved.includes("node_modules")) return;
        const resolvedRel = toRepoRel(resolved);
        if (!visited.has(resolvedRel)) {
          queue.push(resolved);
        }
      };

      const walkImports = (node: ts.Node): void => {
        if (
          ts.isImportDeclaration(node) &&
          !node.importClause?.isTypeOnly &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          enqueueSpecifier(node.moduleSpecifier.text);
        } else if (
          ts.isExportDeclaration(node) &&
          !node.isTypeOnly &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          enqueueSpecifier(node.moduleSpecifier.text);
        }
        ts.forEachChild(node, walkImports);
      };
      walkImports(sf);
    }

    return visited;
  };

  const { bb } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const serverReachable = collectReachableRepoFiles(bb.server);
  const hostReachable = collectReachableRepoFiles(bb.host);
  assert.ok(serverReachable.size > 10, "server.ts must resolve its local module graph");
  assert.ok(hostReachable.size > 5, "host.ts must resolve its local module graph");

  // Neither entry may pull in upstream CLI/local-fs files that break CJS bundles.
  assert.equal(serverReachable.has("lib/handoff-core/data/normalizeBacklogPositions.ts"), false);
  assert.equal(serverReachable.has("lib/handoff-core/runtime/projectInit.ts"), false);
  assert.equal(hostReachable.has("lib/handoff-core/data/normalizeBacklogPositions.ts"), false);
  assert.equal(hostReachable.has("lib/handoff-core/runtime/projectInit.ts"), false);

  const allReachable = new Set([...serverReachable, ...hostReachable]);
  const topLevelAwaitViolations: string[] = [];
  const unsafeImportMetaViolations: string[] = [];

  for (const relPath of allReachable) {
    const sf = program.getSourceFile(path.join(REPO_ROOT, relPath));
    assert.ok(sf, `Expected SourceFile for ${relPath}`);
    const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

    const topAwait = containsDirectAwait(sf);
    if (topAwait) {
      topLevelAwaitViolations.push(`${relPath}:${lineOf(topAwait.getStart(sf))}`);
    }

    const checkImportMeta = (node: ts.Node): void => {
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        // Only hooks.ts passes import.meta.url into our CJS-safe findMonorepoRootFromUrl wrapper.
        const isSafeHooksCall =
          relPath === "lib/handoff-core/agent/hooks.ts" &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name.text === "url" &&
          ts.isCallExpression(node.parent.parent) &&
          ts.isIdentifier(node.parent.parent.expression) &&
          node.parent.parent.expression.text === "findMonorepoRootFromUrl";
        if (!isSafeHooksCall) {
          unsafeImportMetaViolations.push(`${relPath}:${lineOf(node.getStart(sf))}`);
        }
      }
      ts.forEachChild(node, checkImportMeta);
    };
    checkImportMeta(sf);
  }

  assert.deepEqual(
    topLevelAwaitViolations,
    [],
    `Found top-level await in CJS-bundled entry graph:\n${topLevelAwaitViolations.join("\n")}`,
  );
  assert.deepEqual(
    unsafeImportMetaViolations,
    [],
    `Found unguarded import.meta usage in CJS-bundled entry graph:\n${unsafeImportMetaViolations.join("\n")}`,
  );
});
