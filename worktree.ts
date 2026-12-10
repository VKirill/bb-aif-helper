import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Copies for parallel /aif-implement workers. The base folder may be a project root, a section folder with its
// own repository, or a subfolder of a larger repository: the copy forks the whole repository and the worker's
// folder is the same subfolder inside it. BB core forks only a project root that is itself a git checkout.

const run = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await run('git', ['-C', cwd, ...args], { timeout: 120_000, maxBuffer: 4 << 20 })).stdout.trim();
const present = (p: string) => lstat(p).then(() => true, () => false);

/**
 * Deletes a file or folder and checks it is gone. On Windows Node's `rm` can return without an error and leave a
 * file whose path has non-ASCII characters (`раздел\a.txt`); `unlink` and `rmdir` delete it. A file another process
 * holds open stays visible for a moment, so the check waits up to about two seconds.
 */
export async function removePath(p: string): Promise<void> {
  await rm(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  const walk = async (q: string): Promise<void> => {
    const info = await lstat(q).catch(() => null);
    if (!info) return;
    if (info.isDirectory()) {
      for (const entry of await readdir(q).catch(() => [] as string[])) await walk(path.join(q, entry));
      await rmdir(q).catch(() => undefined);
    } else await unlink(q).catch(() => undefined);
  };
  for (let i = 0; i < 10 && await present(p); i++) {
    await walk(p);
    if (await present(p)) await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (await present(p)) throw new Error(`Не удалось удалить ${p}: его держит другой процесс`);
}

/** Every copy lives here, so removal never touches a folder this plugin did not make. */
export const worktreesRoot = () => path.join(homedir(), '.bb-aif-helper', 'worktrees');
export const WORKTREE_NAME = /^(?!\.\.?$)[A-Za-z0-9._-]{1,120}$/;
const caseFoldPath = (p: string) => process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
/** True for a path inside a copy made here: such a folder belongs to a parallel worker. */
export function insideWorktrees(p: string): boolean {
  const inside = path.relative(caseFoldPath(worktreesRoot()), caseFoldPath(path.resolve(p)));
  return !!inside && inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside);
}

export type CreatedWorktree = { root: string; path: string; sha: string; reused?: boolean };

/** In a copy's own git folder: the tree of its last bring-back, or of the coordinator's work it was seeded with. */
export const BROUGHT_BACK = 'aif-brought-back';
/** In a copy's own git folder: marker written only after createWorktree completes cleanly. */
export const WORKTREE_READY = 'aif-worktree-ready';
/** In a copy's own git folder: owner pathKey written right after git worktree add. */
export const WORKTREE_OWNER = 'aif-worktree-owner';
/** Inside a newly reserved directory before `git worktree add` runs: owner pathKey proof. */
export const WORKTREE_RESERVE_OWNER = '.aif-worktree-owner';
const MAX_MARKER_BYTES = 1024;

type DirIdentity = {
  dev: string;
  ino: string;
  birthtimeNs?: string;
};

type LegacyCleanupRecord = {
  root: string;
  basePath: string;
  dirIdentity: DirIdentity;
  gitUnregistered: boolean;
  markerKey?: string;
  gitCommonDir?: string;
  /** Identity of `gitCommonDir` when it was saved: a new clone at the same path has another one. */
  gitCommonDirIdentity?: DirIdentity;
  gitAdminDir?: string;
};

type PathKeyRecord = {
  pathKey: string;
  root: string;
  basePath: string;
  path: string;
  sha: string;
  ready: boolean;
  gitUnregistered?: boolean;
  legacyCleanup?: boolean;
  dirIdentity?: DirIdentity;
  gitCommonDir?: string;
  /** Identity of `gitCommonDir` when it was saved: a new clone at the same path has another one. */
  gitCommonDirIdentity?: DirIdentity;
  gitAdminDir?: string;
  name?: string;
  ref?: string | null;
  seed?: boolean;
};

const pathKeyQueues = new Map<string, Promise<unknown>>();

function serializeByPathKey<T>(pathKey: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!pathKey) return fn();
  const prev = pathKeyQueues.get(pathKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(() => undefined, () => undefined);
  pathKeyQueues.set(pathKey, tail);
  void tail.then(() => {
    if (pathKeyQueues.get(pathKey) === tail) pathKeyQueues.delete(pathKey);
  });
  return next;
}

function pathKeyFile(pathKey: string): string {
  const hash = createHash('sha256').update(pathKey).digest('hex');
  return path.join(worktreesRoot(), '.path-keys', `${hash}.json`);
}

function repoDirForTop(top: string): string {
  const repoKey = `${path.basename(top)}-${createHash('sha256').update(top).digest('hex').slice(0, 8)}`;
  return path.join(worktreesRoot(), repoKey);
}

function worktreeDirName(name: string, pathKey: string | undefined): string {
  if (!pathKey) return name;
  const suffix = createHash('sha256').update(pathKey).digest('hex').slice(0, 12);
  return `${name}-${suffix}`;
}

async function resolveCanonicalPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const direct = await realpath(resolved).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (direct) return direct;
  const suffix: string[] = [path.basename(resolved)];
  let parent = path.dirname(resolved);
  while (true) {
    const canonicalParent = await realpath(parent).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (canonicalParent) {
      return path.join(canonicalParent, ...suffix);
    }
    const nextParent = path.dirname(parent);
    if (nextParent === parent) {
      return resolved;
    }
    suffix.unshift(path.basename(parent));
    parent = nextParent;
  }
}

async function pathExistsLstat(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

async function hasGitEntry(root: string): Promise<boolean> {
  return pathExistsLstat(path.join(root, '.git'));
}

function isValidDirIdentity(value: unknown): value is DirIdentity {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<DirIdentity>;
  return (
    typeof candidate.dev === 'string' &&
    candidate.dev.length > 0 &&
    typeof candidate.ino === 'string' &&
    candidate.ino.length > 0 &&
    (candidate.birthtimeNs === undefined || typeof candidate.birthtimeNs === 'string')
  );
}

function identityFromStats(info: BigIntStats): DirIdentity {
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    ...(info.birthtimeNs > 0n ? { birthtimeNs: info.birthtimeNs.toString() } : {}),
  };
}

async function readDirIdentity(target: string): Promise<DirIdentity> {
  const info = await lstat(target, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Копия ${target} не является каталогом`);
  }
  return identityFromStats(info);
}

function sameDirIdentity(info: BigIntStats, expected: DirIdentity): boolean {
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  if (info.dev.toString() !== expected.dev || info.ino.toString() !== expected.ino) return false;
  if (expected.birthtimeNs && info.birthtimeNs > 0n && info.birthtimeNs.toString() !== expected.birthtimeNs) {
    return false;
  }
  return true;
}

function sameIdentityValue(a: DirIdentity, b: DirIdentity): boolean {
  if (a.dev !== b.dev || a.ino !== b.ino) return false;
  if (a.birthtimeNs && b.birthtimeNs && a.birthtimeNs !== b.birthtimeNs) return false;
  return true;
}

async function matchesDirIdentity(target: string, expected: DirIdentity): Promise<boolean> {
  const info = await lstat(target, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  return info ? sameDirIdentity(info, expected) : false;
}

async function readPathKeyRecord(pathKey: string): Promise<PathKeyRecord | null> {
  const file = pathKeyFile(pathKey);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Повреждённая запись pathKey ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const candidate = parsed as Partial<PathKeyRecord>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    candidate.pathKey !== pathKey ||
    typeof candidate.root !== 'string' ||
    !candidate.root ||
    typeof candidate.basePath !== 'string' ||
    typeof candidate.path !== 'string' ||
    typeof candidate.sha !== 'string' ||
    typeof candidate.ready !== 'boolean' ||
    (candidate.gitUnregistered !== undefined && typeof candidate.gitUnregistered !== 'boolean') ||
    (candidate.legacyCleanup !== undefined && typeof candidate.legacyCleanup !== 'boolean') ||
    (candidate.dirIdentity !== undefined && !isValidDirIdentity(candidate.dirIdentity)) ||
    (candidate.gitCommonDir !== undefined && (typeof candidate.gitCommonDir !== 'string' || !candidate.gitCommonDir)) ||
    (candidate.gitCommonDirIdentity !== undefined && !isValidDirIdentity(candidate.gitCommonDirIdentity)) ||
    (candidate.gitAdminDir !== undefined && (typeof candidate.gitAdminDir !== 'string' || !candidate.gitAdminDir)) ||
    (candidate.name !== undefined && typeof candidate.name !== 'string') ||
    (candidate.ref !== undefined && candidate.ref !== null && typeof candidate.ref !== 'string') ||
    (candidate.seed !== undefined && typeof candidate.seed !== 'boolean')
  ) {
    throw new Error(`Повреждённая запись pathKey ${file}: неверный формат метаданных`);
  }

  return {
    pathKey,
    root: candidate.root,
    basePath: candidate.basePath,
    path: candidate.path,
    sha: candidate.sha,
    ready: candidate.ready,
    ...(candidate.gitUnregistered !== undefined ? { gitUnregistered: candidate.gitUnregistered } : {}),
    ...(candidate.legacyCleanup !== undefined ? { legacyCleanup: candidate.legacyCleanup } : {}),
    ...(candidate.dirIdentity !== undefined ? { dirIdentity: candidate.dirIdentity } : {}),
    ...(candidate.gitCommonDir !== undefined ? { gitCommonDir: candidate.gitCommonDir } : {}),
    ...(candidate.gitCommonDirIdentity !== undefined ? { gitCommonDirIdentity: candidate.gitCommonDirIdentity } : {}),
    ...(candidate.gitAdminDir !== undefined ? { gitAdminDir: candidate.gitAdminDir } : {}),
    ...(candidate.name !== undefined ? { name: candidate.name } : {}),
    ...(candidate.ref !== undefined ? { ref: candidate.ref } : {}),
    ...(candidate.seed !== undefined ? { seed: candidate.seed } : {}),
  };
}

async function writePathKeyRecord(record: PathKeyRecord): Promise<void> {
  const file = pathKeyFile(record.pathKey);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.tmp-${path.basename(file)}-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(tmpFile, JSON.stringify(record), 'utf8');
    await rename(tmpFile, file);
  } catch (cause) {
    await unlink(tmpFile).catch(() => undefined);
    throw cause;
  }
}

async function removePathKeyRecord(pathKey: string | undefined): Promise<void> {
  if (!pathKey) return;
  await unlink(pathKeyFile(pathKey)).catch((err: NodeJS.ErrnoException) => {
    if (err?.code !== 'ENOENT') throw err;
  });
}

async function removeOwnedMarkerRecord(
  markerKey: string | undefined,
  root: string,
  identity: DirIdentity,
): Promise<void> {
  if (!markerKey) return;
  const record = await readPathKeyRecord(markerKey).catch(() => null);
  if (!record?.dirIdentity) return;
  if (!sameIdentityValue(record.dirIdentity, identity)) return;
  const canonicalRecordRoot = await resolveCanonicalPath(record.root).catch(() => null);
  const canonicalTargetRoot = await resolveCanonicalPath(root).catch(() => null);
  if (!canonicalRecordRoot || !canonicalTargetRoot) return;
  if (caseFoldPath(canonicalRecordRoot) !== caseFoldPath(canonicalTargetRoot)) return;
  await removePathKeyRecord(markerKey);
}

async function legacyCleanupFile(targetRoot: string): Promise<string> {
  const resolved = path.resolve(targetRoot);
  const canonicalParent = await resolveCanonicalPath(path.dirname(resolved));
  const canonicalKey = caseFoldPath(path.join(canonicalParent, path.basename(resolved)));
  const hash = createHash('sha256').update(canonicalKey).digest('hex');
  return path.join(worktreesRoot(), '.legacy-cleanup', `${hash}.json`);
}

async function readLegacyCleanupRecord(targetRoot: string): Promise<LegacyCleanupRecord | null> {
  const file = await legacyCleanupFile(targetRoot);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Повреждённая запись очистки ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const candidate = parsed as Partial<LegacyCleanupRecord>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof candidate.root !== 'string' ||
    !candidate.root ||
    typeof candidate.basePath !== 'string' ||
    !isValidDirIdentity(candidate.dirIdentity) ||
    typeof candidate.gitUnregistered !== 'boolean' ||
    (candidate.markerKey !== undefined && typeof candidate.markerKey !== 'string') ||
    (candidate.gitCommonDir !== undefined && (typeof candidate.gitCommonDir !== 'string' || !candidate.gitCommonDir)) ||
    (candidate.gitCommonDirIdentity !== undefined && !isValidDirIdentity(candidate.gitCommonDirIdentity)) ||
    (candidate.gitAdminDir !== undefined && (typeof candidate.gitAdminDir !== 'string' || !candidate.gitAdminDir))
  ) {
    throw new Error(`Повреждённая запись очистки ${file}: неверный формат метаданных`);
  }

  return {
    root: candidate.root,
    basePath: candidate.basePath,
    dirIdentity: candidate.dirIdentity,
    gitUnregistered: candidate.gitUnregistered,
    ...(candidate.markerKey !== undefined ? { markerKey: candidate.markerKey } : {}),
    ...(candidate.gitCommonDir !== undefined ? { gitCommonDir: candidate.gitCommonDir } : {}),
    ...(candidate.gitCommonDirIdentity !== undefined ? { gitCommonDirIdentity: candidate.gitCommonDirIdentity } : {}),
    ...(candidate.gitAdminDir !== undefined ? { gitAdminDir: candidate.gitAdminDir } : {}),
  };
}

async function writeLegacyCleanupRecord(record: LegacyCleanupRecord): Promise<void> {
  const file = await legacyCleanupFile(record.root);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.tmp-${path.basename(file)}-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(tmpFile, JSON.stringify(record), 'utf8');
    await rename(tmpFile, file);
  } catch (cause) {
    await unlink(tmpFile).catch(() => undefined);
    throw cause;
  }
}

async function removeLegacyCleanupRecord(targetRoot: string): Promise<void> {
  const file = await legacyCleanupFile(targetRoot);
  await unlink(file).catch((err: NodeJS.ErrnoException) => {
    if (err?.code !== 'ENOENT') throw err;
  });
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<{ status: 'missing' } | { status: 'invalid' } | { status: 'ok'; content: string }> {
  const info = await lstat(filePath).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!info) return { status: 'missing' };
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    return { status: 'invalid' };
  }

  // O_NONBLOCK: a named pipe swapped in after lstat must not block open(); the handle check below rejects it.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, flags).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return 'missing' as const;
    if (err?.code === 'ELOOP' || err?.code === 'EISDIR') return 'invalid' as const;
    throw err;
  });
  if (handle === 'missing') return { status: 'missing' };
  if (handle === 'invalid') return { status: 'invalid' };

  try {
    const statInfo = await handle.stat();
    if (!statInfo.isFile() || statInfo.size > maxBytes) {
      return { status: 'invalid' };
    }
    const buf = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead > maxBytes) {
      return { status: 'invalid' };
    }
    return { status: 'ok', content: buf.subarray(0, bytesRead).toString('utf8').trim() };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readGitMarker(root: string, markerName: string): Promise<string | null> {
  if (!(await hasGitEntry(root))) return null;
  const rawMarkerPath = await git(root, ['rev-parse', '--git-path', markerName]);
  if (!rawMarkerPath) {
    throw new Error(`Не удалось определить путь метки ${markerName} для ${root}`);
  }
  const markerPath = path.resolve(root, rawMarkerPath);
  const result = await readBoundedRegularFile(markerPath, MAX_MARKER_BYTES);
  if (result.status === 'missing') return null;
  if (result.status === 'invalid') {
    throw new Error(`Метка ${markerName} копии ${root} не является обычным файлом`);
  }
  return result.content;
}

async function readReadyMarker(root: string): Promise<string | null> {
  return readGitMarker(root, WORKTREE_READY);
}

async function readOwnerMarker(root: string): Promise<string | null> {
  return readGitMarker(root, WORKTREE_OWNER);
}

async function readReserveOwnerMarker(root: string): Promise<{ value: string; exclusive: boolean } | null> {
  const rootInfo = await lstat(root).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null;
  if (await hasGitEntry(root)) return null;

  const entries = await readdir(root).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  });
  if (!entries || entries.length !== 1 || entries[0] !== WORKTREE_RESERVE_OWNER) return null;

  const result = await readBoundedRegularFile(path.join(root, WORKTREE_RESERVE_OWNER), MAX_MARKER_BYTES);
  if (result.status !== 'ok' || !result.content) return null;
  return { value: result.content, exclusive: true };
}

async function assertDirectChildWorktreeRoot(targetRoot: string, expectedRepoDir?: string): Promise<void> {
  const resolvedTarget = path.resolve(targetRoot);
  const targetInfo = await lstat(resolvedTarget).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (targetInfo?.isSymbolicLink()) {
    throw new Error(`${targetRoot} не копия AI Factory`);
  }

  const wtRoot = await resolveCanonicalPath(worktreesRoot());
  const canonicalTarget = await resolveCanonicalPath(resolvedTarget);
  const rel = path.relative(caseFoldPath(wtRoot), caseFoldPath(canonicalTarget));
  if (!rel || path.isAbsolute(rel)) {
    throw new Error(`${targetRoot} не копия AI Factory`);
  }
  const parts = rel.split(path.sep);
  // Expect exact `<repoDir>/<worktreeDir>` child under worktreesRoot() (`..demo-1a2b3c4d` is allowed; `.`, `..`, `.path-keys`, `.legacy-cleanup` are not).
  if (
    parts.length !== 2 ||
    !parts[0] ||
    !parts[1] ||
    parts[0] === '.' ||
    parts[0] === '..' ||
    parts[0] === '.path-keys' ||
    parts[0] === '.legacy-cleanup' ||
    parts[1] === '.' ||
    parts[1] === '..'
  ) {
    throw new Error(`${targetRoot} не копия AI Factory`);
  }
  if (expectedRepoDir) {
    const canonicalExpectedRepo = await resolveCanonicalPath(expectedRepoDir);
    if (caseFoldPath(path.dirname(canonicalTarget)) !== caseFoldPath(canonicalExpectedRepo)) {
      throw new Error(`${targetRoot} не копия AI Factory`);
    }
  }
}

async function expectedRepoDirForBasePath(basePath: string | undefined): Promise<string | undefined> {
  if (!basePath) return undefined;
  const top = await git(basePath, ['rev-parse', '--show-toplevel']).catch(() => null);
  return top ? repoDirForTop(top) : undefined;
}

async function assertWorkerPathInsideCopy(verifiedRoot: string, expectedWorker: string): Promise<string> {
  const resolvedRoot = path.resolve(verifiedRoot);
  const resolvedExpected = path.resolve(expectedWorker);
  const rootInfo = await lstat(resolvedRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Корень копии ${resolvedRoot} не является каталогом`);
  }
  const relWorker = path.relative(resolvedRoot, resolvedExpected);
  if (relWorker === '..' || relWorker.startsWith('..' + path.sep) || path.isAbsolute(relWorker)) {
    throw new Error(`Папка исполнителя ${resolvedExpected} выходит за пределы копии ${resolvedRoot}`);
  }
  if (relWorker) {
    let cursor = resolvedRoot;
    for (const segment of relWorker.split(path.sep)) {
      cursor = path.join(cursor, segment);
      const segInfo = await lstat(cursor);
      if (segInfo.isSymbolicLink() || !segInfo.isDirectory()) {
        throw new Error(`Папка исполнителя ${resolvedExpected} выходит за пределы копии ${resolvedRoot}`);
      }
    }
  }
  const canonicalRoot = await realpath(resolvedRoot);
  const canonicalWorker = await realpath(resolvedExpected);
  const canonicalExpected = relWorker ? path.resolve(canonicalRoot, relWorker) : canonicalRoot;
  if (caseFoldPath(canonicalWorker) !== caseFoldPath(canonicalExpected)) {
    throw new Error(`Папка исполнителя ${resolvedExpected} не совпадает с фактическим путём внутри копии ${resolvedRoot}`);
  }
  return resolvedExpected;
}

async function sameRegisteredPath(a: string, b: string): Promise<boolean> {
  const canonicalA = await resolveCanonicalPath(a);
  const canonicalB = await resolveCanonicalPath(b);
  if (canonicalA === canonicalB) return true;
  if (process.platform === 'win32') {
    return canonicalA.toLowerCase() === canonicalB.toLowerCase();
  }
  if (canonicalA.toLowerCase() !== canonicalB.toLowerCase()) return false;
  const [statA, statB] = await Promise.all([
    lstat(canonicalA, { bigint: true }).catch(() => null),
    lstat(canonicalB, { bigint: true }).catch(() => null),
  ]);
  return Boolean(statA && statB && statA.dev === statB.dev && statA.ino === statB.ino);
}

async function assertAdminDirChildOfCommon(common: string, adminDir: string): Promise<string> {
  const canonicalAdminRoot = await resolveCanonicalPath(path.join(common, 'worktrees'));
  const resolvedAdmin = path.resolve(adminDir);
  const info = await lstat(resolvedAdmin).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (info?.isSymbolicLink()) {
    throw new Error(`Недопустимый git-каталог копии: ${adminDir}`);
  }
  const canonicalAdmin = await resolveCanonicalPath(resolvedAdmin);
  const base = path.basename(canonicalAdmin);
  if (!base || base === '.' || base === '..') {
    throw new Error(`Недопустимый git-каталог копии: ${adminDir}`);
  }
  if (!(await sameRegisteredPath(path.dirname(canonicalAdmin), canonicalAdminRoot))) {
    throw new Error(`Недопустимый git-каталог копии: ${adminDir}`);
  }
  return canonicalAdmin;
}

async function isSymbolicRef(top: string, ref: string): Promise<boolean> {
  const symbolic = await git(top, ['rev-parse', '--symbolic-full-name', ref]).catch(() => '');
  return symbolic.length > 0;
}

async function confirmLegacyWorktreeOwnership(targetRoot: string, basePath: string | undefined): Promise<boolean> {
  if (!basePath) return false;
  if (!(await hasGitEntry(targetRoot))) return false;
  const worktreeCommon = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!worktreeCommon) return false;
  const canonicalWorktreeCommon = await resolveCanonicalPath(worktreeCommon);
  const listOutput = (await run('git', ['--git-dir', worktreeCommon, 'worktree', 'list', '--porcelain'], {
    timeout: 120_000,
    maxBuffer: 4 << 20,
  })).stdout;
  const registeredRoots = listOutput
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length));
  if (registeredRoots.length < 2) return false;

  const canonicalRegistered = await Promise.all(registeredRoots.map(entry => resolveCanonicalPath(entry)));
  const canonicalTargetRoot = await resolveCanonicalPath(targetRoot);
  let isRegisteredLinkedWorktree = false;
  for (const entry of canonicalRegistered.slice(1)) {
    if (await sameRegisteredPath(entry, canonicalTargetRoot)) {
      isRegisteredLinkedWorktree = true;
      break;
    }
  }
  if (!isRegisteredLinkedWorktree) return false;

  const baseExists = await pathExistsLstat(basePath);
  if (baseExists) {
    const baseCommon = await git(basePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => null);
    if (!baseCommon) return false;
    const canonicalBaseCommon = await resolveCanonicalPath(baseCommon);
    if (!(await sameRegisteredPath(canonicalBaseCommon, canonicalWorktreeCommon))) return false;
    const baseTop = await git(basePath, ['rev-parse', '--show-toplevel']).catch(() => null);
    if (!baseTop) return false;
    const canonicalExpectedRepo = await resolveCanonicalPath(repoDirForTop(baseTop));
    return caseFoldPath(path.dirname(canonicalTargetRoot)) === caseFoldPath(canonicalExpectedRepo);
  }

  const mainTop = registeredRoots[0];
  const canonicalExpectedRepo = await resolveCanonicalPath(repoDirForTop(mainTop));
  if (caseFoldPath(path.dirname(canonicalTargetRoot)) !== caseFoldPath(canonicalExpectedRepo)) {
    return false;
  }
  const canonicalMainTop = await resolveCanonicalPath(mainTop);
  const canonicalBasePath = await resolveCanonicalPath(basePath);
  const relBase = path.relative(caseFoldPath(canonicalMainTop), caseFoldPath(canonicalBasePath));
  return !relBase || (relBase !== '..' && !relBase.startsWith('..' + path.sep) && !path.isAbsolute(relBase));
}

function parseWorktreeListPorcelain(listOutput: string): Array<{ worktree: string; locked: boolean }> {
  let currentWorktree: string | null = null;
  let currentLocked = false;
  const entries: Array<{ worktree: string; locked: boolean }> = [];
  for (const line of listOutput.split(/\r?\n/)) {
    if (!line) {
      if (currentWorktree) entries.push({ worktree: currentWorktree, locked: currentLocked });
      currentWorktree = null;
      currentLocked = false;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (currentWorktree) entries.push({ worktree: currentWorktree, locked: currentLocked });
      currentWorktree = line.slice('worktree '.length);
      currentLocked = false;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      currentLocked = true;
    }
  }
  if (currentWorktree) entries.push({ worktree: currentWorktree, locked: currentLocked });
  return entries;
}

async function listRegisteredWorktreesInGitDir(
  gitDirArg: { flag: '--git-dir' | '-C'; dir: string },
): Promise<Array<{ worktree: string; locked: boolean }>> {
  const listOutput = (await run('git', [gitDirArg.flag, gitDirArg.dir, 'worktree', 'list', '--porcelain'], {
    timeout: 120_000,
    maxBuffer: 4 << 20,
  })).stdout;
  return parseWorktreeListPorcelain(listOutput);
}

async function findRegisteredEntry(
  entries: Array<{ worktree: string; locked: boolean }>,
  targetRoot: string,
): Promise<{ worktree: string; locked: boolean } | null> {
  if (entries.length < 2) return null;
  const canonicalTargetRoot = await resolveCanonicalPath(targetRoot);
  for (const entry of entries.slice(1)) {
    const canonicalEntry = await resolveCanonicalPath(entry.worktree);
    if (await sameRegisteredPath(canonicalEntry, canonicalTargetRoot)) {
      return entry;
    }
  }
  return null;
}

/** Reads the identity of a repository's shared git folder, saved next to its path in a cleanup record. */
async function readGitCommonDirIdentity(common: string): Promise<DirIdentity> {
  return readDirIdentity(await resolveCanonicalPath(common));
}

/**
 * A repository moved away and replaced by a new clone at the same path keeps the path of its git folder but not the
 * folder: the copy's registration and lock stay with the original, and the new clone knows nothing of them, so its
 * silence is no permission to delete. When the record saved the folder's identity, any git folder about to answer for
 * the copy must be that very folder; otherwise the copy and its record stay as they are.
 */
async function assertOriginalGitCommonDir(
  common: string,
  expected: DirIdentity | undefined,
  targetRoot: string,
): Promise<string> {
  if (!expected) return common;
  if (!(await matchesDirIdentity(common, expected))) {
    throw new Error(
      `Git-каталог ${common} не совпадает с сохранённым при создании копии ${targetRoot}: репозиторий заменён, копия и запись оставлены без изменений`,
    );
  }
  return common;
}

async function resolveCommonDirForCheck(
  targetRoot: string,
  basePath?: string,
  savedGitCommonDir?: string,
  allowCopyGitFallback = true,
  savedGitCommonDirIdentity?: DirIdentity,
): Promise<{ common: string; copyGitDir: string | null }> {
  // The git folder saved when the copy was made names the repository it was registered in; it wins over a section
  // folder that may since have been renamed or replaced, and over the mutable `.git` inside the copy.
  if (savedGitCommonDir && (await pathExistsLstat(savedGitCommonDir))) {
    const common = await resolveCanonicalPath(savedGitCommonDir);
    return { common: await assertOriginalGitCommonDir(common, savedGitCommonDirIdentity, targetRoot), copyGitDir: null };
  }
  if (basePath && (await pathExistsLstat(basePath))) {
    const common = await git(basePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!common) {
      throw new Error(`Не удалось определить общий git-каталог для ${basePath}`);
    }
    const canonical = await resolveCanonicalPath(common);
    return { common: await assertOriginalGitCommonDir(canonical, savedGitCommonDirIdentity, targetRoot), copyGitDir: null };
  }
  if (allowCopyGitFallback && (await hasGitEntry(targetRoot))) {
    const common = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const copyGitDir = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-dir']);
    if (!common) {
      throw new Error(`Не удалось определить общий git-каталог для ${targetRoot}`);
    }
    const canonical = await resolveCanonicalPath(common);
    return {
      common: await assertOriginalGitCommonDir(canonical, savedGitCommonDirIdentity, targetRoot),
      copyGitDir: copyGitDir ? await resolveCanonicalPath(copyGitDir) : null,
    };
  }
  throw new Error(`Не удалось проверить регистрацию копии ${targetRoot}: каталог и запись оставлены для повтора`);
}

async function isWorktreeRegisteredInBasePath(
  targetRoot: string,
  basePath: string | undefined,
  savedGitCommonDir?: string,
  allowCopyGitFallback = true,
  savedGitCommonDirIdentity?: DirIdentity,
): Promise<boolean> {
  const { common } = await resolveCommonDirForCheck(
    targetRoot,
    basePath,
    savedGitCommonDir,
    allowCopyGitFallback,
    savedGitCommonDirIdentity,
  );
  const entries = await listRegisteredWorktreesInGitDir({ flag: '--git-dir', dir: common });
  return (await findRegisteredEntry(entries, targetRoot)) !== null;
}

/**
 * Removes the git registration of exactly one copy: the admin folder in `<common>/worktrees/` whose `gitdir` file
 * points at `<targetRoot>/.git`. Unlike `git worktree prune`, registrations of other copies stay, even those whose
 * folders are unreachable for a while (an unmounted disk). A locked registration, or one whose copy still has its
 * `.git`, is refused. The registration is checked to be gone afterwards.
 */
async function unregisterWorktreePath(
  common: string,
  targetRoot: string,
  savedAdminDir?: string,
): Promise<void> {
  const canonicalTarget = await resolveCanonicalPath(targetRoot);
  if (savedAdminDir) {
    const validAdminDir = await assertAdminDirChildOfCommon(common, savedAdminDir);
    const info = await lstat(validAdminDir).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`Недопустимый git-каталог копии: ${savedAdminDir}`);
      }
      const gitdir = await readBoundedRegularFile(path.join(validAdminDir, 'gitdir'), 4096);
      if (gitdir.status === 'ok' && gitdir.content) {
        const linkedGit = path.resolve(validAdminDir, gitdir.content);
        if (!(await sameRegisteredPath(path.dirname(linkedGit), canonicalTarget))) {
          throw new Error(`Git-каталог ${savedAdminDir} не принадлежит копии ${targetRoot}`);
        }
        if (await pathExistsLstat(path.join(validAdminDir, 'locked'))) {
          throw new Error(`Копия ${targetRoot} заблокирована в git`);
        }
        if (await pathExistsLstat(linkedGit)) {
          throw new Error(`Копия ${targetRoot} ещё содержит .git: регистрация оставлена без изменений`);
        }
        await removePath(validAdminDir);
      } else {
        if (await pathExistsLstat(path.join(validAdminDir, 'locked'))) {
          throw new Error(`Копия ${targetRoot} заблокирована в git`);
        }
        if (gitdir.status === 'invalid') {
          throw new Error(`Недопустимый файл gitdir в ${validAdminDir}`);
        }
        await removePath(validAdminDir);
      }
    }
    const entries = await listRegisteredWorktreesInGitDir({ flag: '--git-dir', dir: common });
    if ((await findRegisteredEntry(entries, targetRoot)) !== null) {
      throw new Error(`Не удалось удалить копию ${targetRoot}: git сохранил регистрацию`);
    }
    return;
  }

  const adminRoot = path.join(common, 'worktrees');
  const names = await readdir(adminRoot).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [] as string[];
    throw err;
  });
  for (const name of names) {
    const adminDir = path.join(adminRoot, name);
    const info = await lstat(adminDir).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    const gitdir = await readBoundedRegularFile(path.join(adminDir, 'gitdir'), 4096);
    if (gitdir.status !== 'ok' || !gitdir.content) continue;
    // `worktree.useRelativePaths` writes the path relative to the admin folder; resolve covers both forms.
    const linkedGit = path.resolve(adminDir, gitdir.content);
    if (!(await sameRegisteredPath(path.dirname(linkedGit), canonicalTarget))) continue;
    if (await pathExistsLstat(path.join(adminDir, 'locked'))) {
      throw new Error(`Копия ${targetRoot} заблокирована в git`);
    }
    if (await pathExistsLstat(linkedGit)) {
      throw new Error(`Копия ${targetRoot} ещё содержит .git: регистрация оставлена без изменений`);
    }
    await removePath(adminDir);
  }
  const entries = await listRegisteredWorktreesInGitDir({ flag: '--git-dir', dir: common });
  if ((await findRegisteredEntry(entries, targetRoot)) !== null) {
    throw new Error(`Не удалось удалить копию ${targetRoot}: git сохранил регистрацию`);
  }
}

/** Removes only `targetRoot`'s registration in the repository of `basePath`; nothing to do when the base is gone. */
async function unregisterWorktreeFromBase(basePath: string | undefined, targetRoot: string): Promise<void> {
  if (!basePath || !(await pathExistsLstat(basePath))) return;
  const common = await git(basePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) {
    throw new Error(`Не удалось определить общий git-каталог для ${basePath}`);
  }
  await unregisterWorktreePath(common, targetRoot);
}

async function unregisterAfterRemoval(
  targetRoot: string,
  options: {
    basePath?: string;
    gitCommonDir?: string;
    gitCommonDirIdentity?: DirIdentity;
    gitAdminDir?: string;
    hasRecord: boolean;
  },
): Promise<void> {
  if (options.gitCommonDir && (await pathExistsLstat(options.gitCommonDir))) {
    const common = await assertOriginalGitCommonDir(
      await resolveCanonicalPath(options.gitCommonDir),
      options.gitCommonDirIdentity,
      targetRoot,
    );
    await unregisterWorktreePath(common, targetRoot, options.gitAdminDir);
    return;
  }
  if (options.basePath && (await pathExistsLstat(options.basePath))) {
    const rawCommon = await git(options.basePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!rawCommon) {
      throw new Error(`Не удалось определить общий git-каталог для ${options.basePath}`);
    }
    const common = await assertOriginalGitCommonDir(
      await resolveCanonicalPath(rawCommon),
      options.gitCommonDirIdentity,
      targetRoot,
    );
    await unregisterWorktreePath(common, targetRoot, options.gitAdminDir);
    return;
  }
  // Neither the saved git folder nor the section folder is reachable. A deleted repository and a disk that is only
  // offline look the same here, and in the second case the registration and its lock come back with the disk.
  // A missing copy folder does not prove the registration is gone, so a pathKey record stays for a retry.
  if (options.hasRecord) {
    throw new Error(
      `Не удалось проверить регистрацию копии ${targetRoot}: исходная папка и gitCommonDir недоступны, запись оставлена для повтора`,
    );
  }
}

const STAGING_DIR = /^\.stage-.+-[0-9a-f]{12}-[A-Za-z0-9]{6}$/;

/**
 * Final copy folders a pathKey could have made (`<repoDir>/<name>-<hash12>`), found without its record.
 * Staging folders (`.stage-<name>-<hash12>-<XXXXXX>`) carry a 6-character mkdtemp suffix and never match
 * `-<hash12>`, while valid worktree names starting with `.stage-` (such as `.stage-review`) are still found.
 */
async function findPathKeyCandidateRoots(pathKey: string): Promise<string[]> {
  const suffix = `-${createHash('sha256').update(pathKey).digest('hex').slice(0, 12)}`;
  const wtRoot = worktreesRoot();
  const repoDirs = await readdir(wtRoot).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return [] as string[];
    throw err;
  });
  const found: string[] = [];
  for (const repoName of repoDirs) {
    if (repoName === '.path-keys' || repoName === '.legacy-cleanup') continue;
    const repoDir = path.join(wtRoot, repoName);
    const info = await lstat(repoDir).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    for (const entry of await readdir(repoDir)) {
      if (!entry.endsWith(suffix) || STAGING_DIR.test(entry)) continue;
      const name = entry.slice(0, -suffix.length);
      if (name && WORKTREE_NAME.test(name)) found.push(path.join(repoDir, entry));
    }
  }
  return found;
}

async function isRegisteredLinkedWorktree(
  targetRoot: string,
  basePath?: string,
  savedGitCommonDir?: string,
  savedGitAdminDir?: string,
  savedGitCommonDirIdentity?: DirIdentity,
): Promise<{
  registered: boolean;
  common: string | null;
  gitDir: string | null;
  locked: boolean;
}> {
  const { common, copyGitDir } = await resolveCommonDirForCheck(
    targetRoot,
    basePath,
    savedGitCommonDir,
    true,
    savedGitCommonDirIdentity,
  );
  const entries = await listRegisteredWorktreesInGitDir({ flag: '--git-dir', dir: common });
  const match = await findRegisteredEntry(entries, targetRoot);

  const verifiedSavedAdminDir = savedGitAdminDir
    ? await assertAdminDirChildOfCommon(common, savedGitAdminDir)
    : null;

  let resolvedCopyGitDir: string | null = null;
  if (copyGitDir) {
    resolvedCopyGitDir = await assertAdminDirChildOfCommon(common, copyGitDir).catch(() => null);
  } else if (await hasGitEntry(targetRoot)) {
    const rawCopyCommon = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '');
    if (rawCopyCommon && (await sameRegisteredPath(rawCopyCommon, common))) {
      const rawCopyGitDir = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-dir']).catch(() => '');
      if (rawCopyGitDir) {
        resolvedCopyGitDir = await assertAdminDirChildOfCommon(common, rawCopyGitDir).catch(() => null);
      }
    }
  }

  const lockedInSavedAdmin = verifiedSavedAdminDir
    ? await pathExistsLstat(path.join(verifiedSavedAdminDir, 'locked'))
    : false;
  const lockedInCopyGit = resolvedCopyGitDir
    ? await pathExistsLstat(path.join(resolvedCopyGitDir, 'locked'))
    : false;
  if (verifiedSavedAdminDir) {
    const adminInfo = await lstat(verifiedSavedAdminDir).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (adminInfo) {
      if (adminInfo.isSymbolicLink() || !adminInfo.isDirectory()) {
        throw new Error(`Недопустимый git-каталог копии: ${savedGitAdminDir}`);
      }
      const gitdir = await readBoundedRegularFile(path.join(verifiedSavedAdminDir, 'gitdir'), 4096);
      if (gitdir.status === 'invalid') {
        throw new Error(`Недопустимый файл gitdir в ${verifiedSavedAdminDir}`);
      }
      if (gitdir.status === 'ok' && gitdir.content) {
        const canonicalTarget = await resolveCanonicalPath(targetRoot);
        const linkedGit = path.resolve(verifiedSavedAdminDir, gitdir.content);
        if (!(await sameRegisteredPath(path.dirname(linkedGit), canonicalTarget))) {
          if (lockedInSavedAdmin || lockedInCopyGit) {
            throw new Error(`Копия ${targetRoot} заблокирована в git`);
          }
          throw new Error(`Git-каталог ${savedGitAdminDir} не принадлежит копии ${targetRoot}`);
        }
      }
    }
  }

  const adminDir = verifiedSavedAdminDir ?? resolvedCopyGitDir;
  if (!match) {
    return { registered: false, common, gitDir: adminDir, locked: lockedInSavedAdmin || lockedInCopyGit };
  }
  return {
    registered: true,
    common,
    gitDir: adminDir,
    locked: match.locked || lockedInSavedAdmin || lockedInCopyGit,
  };
}

const POSIX_BOUND_CLEANUP_SCRIPT = [
  'import errno, os, stat, sys',
  'parent_path, target_name, exp_dev, exp_ino, exp_birth = sys.argv[1:6]',
  'NOFOLLOW_DIR = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)',
  'if not (os.open in os.supports_dir_fd and os.stat in os.supports_dir_fd and os.stat in os.supports_follow_symlinks and os.unlink in os.supports_dir_fd and os.rmdir in os.supports_dir_fd and os.scandir in os.supports_fd):',
  '  sys.stderr.write("UNSUPPORTED_DIR_FD\\n")',
  '  sys.exit(42)',
  'def same_identity(st, dev_s, ino_s, birth_s):',
  '  if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):',
  '    return False',
  '  if str(st.st_dev) != dev_s or str(st.st_ino) != ino_s:',
  '    return False',
  '  if birth_s and hasattr(st, "st_birthtime"):',
  '    birth_ns = int(round(st.st_birthtime * 1_000_000_000))',
  '    if abs(birth_ns - int(birth_s)) > 10_000:',
  '      return False',
  '  return True',
  'def clean_dir(dir_fd):',
  '  with os.scandir(dir_fd) as it:',
  '    entries = list(it)',
  '  for entry in entries:',
  '    if entry.name in (".", ".."):',
  '      continue',
  '    try:',
  '      est = os.stat(entry.name, dir_fd=dir_fd, follow_symlinks=False)',
  '    except FileNotFoundError:',
  '      continue',
  '    if stat.S_ISLNK(est.st_mode):',
  '      os.unlink(entry.name, dir_fd=dir_fd)',
  '    elif stat.S_ISDIR(est.st_mode):',
  '      sub_fd = os.open(entry.name, NOFOLLOW_DIR, dir_fd=dir_fd)',
  '      try:',
  '        subst = os.fstat(sub_fd)',
  '        if str(subst.st_dev) != str(est.st_dev) or str(subst.st_ino) != str(est.st_ino):',
  '          sys.stderr.write("REPLACED_DIR\\n")',
  '          sys.exit(43)',
  '        clean_dir(sub_fd)',
  '        cur = os.stat(entry.name, dir_fd=dir_fd, follow_symlinks=False)',
  '        if str(cur.st_dev) != str(est.st_dev) or str(cur.st_ino) != str(est.st_ino) or stat.S_ISLNK(cur.st_mode) or not stat.S_ISDIR(cur.st_mode):',
  '          sys.stderr.write("REPLACED_DIR\\n")',
  '          sys.exit(43)',
  '        os.rmdir(entry.name, dir_fd=dir_fd)',
  '      finally:',
  '        os.close(sub_fd)',
  '    else:',
  '      os.unlink(entry.name, dir_fd=dir_fd)',
  'try:',
  '  parent_fd = os.open(parent_path, NOFOLLOW_DIR)',
  'except FileNotFoundError:',
  '  sys.exit(0)',
  'try:',
  '  try:',
  '    root_fd = os.open(target_name, NOFOLLOW_DIR, dir_fd=parent_fd)',
  '  except FileNotFoundError:',
  '    sys.exit(0)',
  '  except OSError as e:',
  '    if e.errno in (errno.ELOOP, errno.ENOTDIR):',
  '      sys.stderr.write("REPLACED_DIR\\n")',
  '      sys.exit(43)',
  '    raise',
  '  try:',
  '    rst = os.fstat(root_fd)',
  '    if not same_identity(rst, exp_dev, exp_ino, exp_birth):',
  '      sys.stderr.write("REPLACED_DIR\\n")',
  '      sys.exit(43)',
  '    clean_dir(root_fd)',
  '    cur = os.stat(target_name, dir_fd=parent_fd, follow_symlinks=False)',
  '    if not same_identity(cur, exp_dev, exp_ino, exp_birth):',
  '      sys.stderr.write("REPLACED_DIR\\n")',
  '      sys.exit(43)',
  '    os.rmdir(target_name, dir_fd=parent_fd)',
  '  finally:',
  '    os.close(root_fd)',
  'finally:',
  '  os.close(parent_fd)',
].join('\n');

const WINDOWS_BOUND_CLEANUP_SCRIPT = `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

public static class AifBoundCleanup {
  private const uint FILE_LIST_DIRECTORY = 0x00000001;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080;
  private const uint DELETE = 0x00010000;
  private const uint FILE_SHARE_READ = 0x00000001;
  private const uint FILE_SHARE_WRITE = 0x00000002;
  private const uint OPEN_EXISTING = 3;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  private const uint FILE_ATTRIBUTE_READONLY = 0x00000001;
  private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  private const int FileDispositionInfo = 4;

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION {
    public uint dwFileAttributes;
    public FILETIME ftCreationTime;
    public FILETIME ftLastAccessTime;
    public FILETIME ftLastWriteTime;
    public uint dwVolumeSerialNumber;
    public uint nFileSizeHigh;
    public uint nFileSizeLow;
    public uint nNumberOfLinks;
    public uint nFileIndexHigh;
    public uint nFileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WIN32_FIND_DATAW {
    public uint dwFileAttributes;
    public FILETIME ftCreationTime;
    public FILETIME ftLastAccessTime;
    public FILETIME ftLastWriteTime;
    public uint nFileSizeHigh;
    public uint nFileSizeLow;
    public uint dwReserved0;
    public uint dwReserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string cFileName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
    public string cAlternateFileName;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_DISPOSITION_INFO {
    [MarshalAs(UnmanagedType.Bool)]
    public bool DeleteFile;
  }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateFileW(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
    uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(IntPtr hFile, int FileInformationClass, ref FILE_DISPOSITION_INFO lpFileInformation, int dwBufferSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr FindFirstFileW(string lpFileName, out WIN32_FIND_DATAW lpFindFileData);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATAW lpFindFileData);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool FindClose(IntPtr hFindFile);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool DeleteFileW(string lpFileName);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool RemoveDirectoryW(string lpPathName);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool SetFileAttributesW(string lpFileName, uint dwFileAttributes);

  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  private static string ToExtendedPath(string p) {
    string full = Path.GetFullPath(p);
    if (full.StartsWith("\\\\\\\\?\\\\")) return full;
    if (full.StartsWith("\\\\\\\\")) return "\\\\\\\\?\\\\UNC\\\\" + full.Substring(2);
    return "\\\\\\\\?\\\\" + full;
  }

  private static IntPtr OpenLockedDirectory(string extPath, out BY_HANDLE_FILE_INFORMATION info) {
    IntPtr handle = CreateFileW(
      extPath,
      FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | DELETE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero);
    if (handle == INVALID_HANDLE_VALUE) {
      int err = Marshal.GetLastWin32Error();
      if (err == 2 || err == 3) {
        info = new BY_HANDLE_FILE_INFORMATION();
        return IntPtr.Zero;
      }
      throw new Win32Exception(err);
    }
    if (!GetFileInformationByHandle(handle, out info)) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(handle);
      throw new Win32Exception(err);
    }
    return handle;
  }

  private static void MarkDeleteAndClose(IntPtr handle) {
    try {
      var disp = new FILE_DISPOSITION_INFO { DeleteFile = true };
      if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref disp, Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)))) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }
    } finally {
      CloseHandle(handle);
    }
  }

  private static void CleanOpenDir(string extDirPath) {
    WIN32_FIND_DATAW data;
    IntPtr find = FindFirstFileW(extDirPath.TrimEnd('\\\\') + "\\\\*", out data);
    if (find == INVALID_HANDLE_VALUE) {
      int err = Marshal.GetLastWin32Error();
      if (err == 2 || err == 18) return;
      throw new Win32Exception(err);
    }
    try {
      do {
        if (data.cFileName == "." || data.cFileName == "..") continue;
        string childPath = extDirPath.TrimEnd('\\\\') + "\\\\" + data.cFileName;
        bool isReparse = (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        bool isDir = (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if (isReparse) {
          bool ok = isDir ? RemoveDirectoryW(childPath) : DeleteFileW(childPath);
          if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
        } else if (isDir) {
          BY_HANDLE_FILE_INFORMATION childInfo;
          IntPtr childHandle = OpenLockedDirectory(childPath, out childInfo);
          if (childHandle == IntPtr.Zero) continue;
          try {
            if ((childInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                (childInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
              throw new InvalidOperationException("REPLACED_DIR");
            }
            CleanOpenDir(childPath);
          } catch {
            CloseHandle(childHandle);
            throw;
          }
          MarkDeleteAndClose(childHandle);
        } else {
          if (!DeleteFileW(childPath)) {
            int err = Marshal.GetLastWin32Error();
            if (err == 5 && (data.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0) {
              SetFileAttributesW(childPath, FILE_ATTRIBUTE_NORMAL);
              if (!DeleteFileW(childPath)) throw new Win32Exception(Marshal.GetLastWin32Error());
            } else if (err != 2) {
              throw new Win32Exception(err);
            }
          }
        }
      } while (FindNextFileW(find, out data));
      int nextErr = Marshal.GetLastWin32Error();
      if (nextErr != 18 && nextErr != 0) throw new Win32Exception(nextErr);
    } finally {
      FindClose(find);
    }
  }

  public static int RemoveVerifiedRoot(string targetPath, string expDev, string expIno, string expBirthNs) {
    string extRoot = ToExtendedPath(targetPath);
    BY_HANDLE_FILE_INFORMATION info;
    IntPtr rootHandle = OpenLockedDirectory(extRoot, out info);
    if (rootHandle == IntPtr.Zero) return 0;
    try {
      if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
          (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        CloseHandle(rootHandle);
        return 43;
      }
      string devStr = info.dwVolumeSerialNumber.ToString();
      ulong inoVal = ((ulong)info.nFileIndexHigh << 32) | info.nFileIndexLow;
      if (devStr != expDev || inoVal.ToString() != expIno) {
        CloseHandle(rootHandle);
        return 43;
      }
      if (!string.IsNullOrEmpty(expBirthNs)) {
        long fileTime = ((long)info.ftCreationTime.dwHighDateTime << 32) | info.ftCreationTime.dwLowDateTime;
        long unixNs = (fileTime - 116444736000000000L) * 100L;
        long expectedNs = long.Parse(expBirthNs);
        if (unixNs > 0 && Math.Abs(unixNs - expectedNs) > 10000L) {
          CloseHandle(rootHandle);
          return 43;
        }
      }
      CleanOpenDir(extRoot);
    } catch (Exception ex) {
      CloseHandle(rootHandle);
      if (ex is InvalidOperationException && ex.Message == "REPLACED_DIR") return 43;
      throw;
    }
    MarkDeleteAndClose(rootHandle);
    return 0;
  }
}
'@
# Windows PowerShell 5.1's Add-Type/CodeDOM launcher can fail before compiling under the hosted Windows runner.
# Call the same .NET Framework compiler directly, with explicit paths inside this invocation's private temp folder.
$compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
$sourceFile = Join-Path $PSScriptRoot 'cleanup.cs'
$assemblyFile = Join-Path $PSScriptRoot 'cleanup.dll'
[IO.File]::WriteAllText($sourceFile, $source, [Text.Encoding]::UTF8)
$diagnostics = & $compiler /nologo /target:library "/out:$assemblyFile" $sourceFile
if ($LASTEXITCODE -ne 0) {
  throw "Windows cleanup helper compilation failed (exit $LASTEXITCODE): $diagnostics"
}
[void][Reflection.Assembly]::LoadFrom($assemblyFile)
$rc = [AifBoundCleanup]::RemoveVerifiedRoot($env:AIF_CLEAN_TARGET, $env:AIF_CLEAN_DEV, $env:AIF_CLEAN_INO, $env:AIF_CLEAN_BIRTH)
exit $rc
`;

const isAsciiPath = (p: string) => /^[\x20-\x7e]+$/.test(p);

/**
 * Creates a temporary directory for PowerShell `.ps1` scripts and `Add-Type` compilation.
 * Windows PowerShell 5.1's `Add-Type` invokes `csc.exe` via `TEMP`/`TMP` using the active ANSI code page;
 * a temp path with non-ASCII letters (e.g. Cyrillic `ё`) makes `Add-Type` fail with `Win32Exception`.
 * Prefer an ASCII-only writable directory when `tmpdir()` contains non-ASCII characters.
 */
async function createPowerShellTempDir(): Promise<string> {
  const defaultTmp = tmpdir();
  const candidates: string[] = [];
  if (isAsciiPath(defaultTmp)) {
    candidates.push(defaultTmp);
  } else {
    for (const candidate of [
      process.env.RUNNER_TEMP,
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : undefined,
      path.join(homedir(), '.bb-aif-helper', 'ps-tmp'),
      process.env.PUBLIC ? path.join(process.env.PUBLIC, 'aif-ps-tmp') : undefined,
      process.env.SystemRoot ? path.join(process.env.SystemRoot, 'Temp') : undefined,
    ]) {
      if (candidate && isAsciiPath(candidate) && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
    candidates.push(defaultTmp);
  }
  let lastErr: unknown;
  for (const base of candidates) {
    try {
      await mkdir(base, { recursive: true });
      return await mkdtemp(path.join(base, 'aif-ps-'));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function buildPowerShellEnv(extra: Record<string, string>, psTmpDir: string): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(temp|tmp|tmpdir)$/i.test(k)) continue;
    childEnv[k] = v;
  }
  return { ...childEnv, ...extra, TEMP: psTmpDir, TMP: psTmpDir, TMPDIR: psTmpDir };
}

/**
 * Runs a PowerShell script from a temporary `.ps1` file. `-Command -` reads stdin line by line, and Windows PowerShell 5.1
 * may skip a multi-line block (`try { } catch { }`, a here-string) that is not followed by an empty line; `-File` runs the
 * whole script and returns its `exit` code. Paths and values go through environment variables, never the command line.
 */
async function runPowerShellScript(
  script: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ code: number | null; stderr: string }> {
  const dir = await createPowerShellTempDir();
  const file = path.join(dir, 'script.ps1');
  try {
    // BOM: Windows PowerShell 5.1 reads a file without it in the ANSI code page.
    await writeFile(file, `\uFEFF${script}`, 'utf8');
    try {
      const res = await run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
        { timeout: timeoutMs, maxBuffer: 4 << 20, env: buildPowerShellEnv(env, dir) },
      );
      return { code: 0, stderr: res.stderr };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw err;
      const code = typeof (err as { code?: unknown })?.code === 'number' ? (err as { code: number }).code : null;
      return { code, stderr: String((err as { stderr?: unknown })?.stderr ?? err) };
    }
  } finally {
    await removePath(dir).catch(() => undefined);
  }
}

class DirectoryReplacedError extends Error {
  constructor(dirPath: string) {
    super(`Каталог копии ${dirPath} был заменён при очистке`);
  }
}

class UnboundCleanupError extends Error {
  constructor(dirPath: string, detail: string) {
    super(`Не удалось гарантировать безопасную очистку ${dirPath}: ${detail}`);
  }
}

async function removeDirectoryOnce(dirPath: string, expectedIdentity: DirIdentity): Promise<void> {
  const preInfo = await lstat(dirPath, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!preInfo) return;
  if (!sameDirIdentity(preInfo, expectedIdentity)) {
    throw new DirectoryReplacedError(dirPath);
  }

  if (process.platform === 'win32') {
    const child = await runPowerShellScript(
      WINDOWS_BOUND_CLEANUP_SCRIPT,
      {
        AIF_CLEAN_TARGET: path.resolve(dirPath),
        AIF_CLEAN_DEV: expectedIdentity.dev,
        AIF_CLEAN_INO: expectedIdentity.ino,
        AIF_CLEAN_BIRTH: expectedIdentity.birthtimeNs ?? '',
      },
      120_000,
    ).catch((err: NodeJS.ErrnoException): never => {
      if (err?.code === 'ENOENT') throw new UnboundCleanupError(dirPath, 'powershell.exe недоступен');
      throw err;
    });
    if (child.code === 43) throw new DirectoryReplacedError(dirPath);
    if (child.code !== 0) {
      throw new Error(child.stderr.trim() || `Не удалось очистить ${dirPath} (код ${child.code})`);
    }
    return;
  }

  const resolvedTarget = path.resolve(dirPath);
  const canonicalParent = await realpath(path.dirname(resolvedTarget)).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!canonicalParent) return;
  const targetName = path.basename(resolvedTarget);

  try {
    await run(
      'python3',
      [
        '-c',
        POSIX_BOUND_CLEANUP_SCRIPT,
        canonicalParent,
        targetName,
        expectedIdentity.dev,
        expectedIdentity.ino,
        expectedIdentity.birthtimeNs ?? '',
      ],
      { timeout: 120_000, maxBuffer: 4 << 20 },
    );
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const stderr = String((err as { stderr?: unknown })?.stderr ?? '');
    if (code === 'ENOENT') {
      throw new UnboundCleanupError(dirPath, 'python3 недоступен');
    }
    if (code === 42 || stderr.includes('UNSUPPORTED_DIR_FD')) {
      throw new UnboundCleanupError(dirPath, 'не поддерживается удаление по дескриптору каталога');
    }
    if (code === 43 || stderr.includes('REPLACED_DIR')) {
      throw new DirectoryReplacedError(dirPath);
    }
    throw err;
  }
}

async function removeDirectorySafely(dirPath: string, expectedIdentity: DirIdentity): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt++) {
    const info = await lstat(dirPath, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!info) return;
    if (!sameDirIdentity(info, expectedIdentity)) {
      throw new DirectoryReplacedError(dirPath);
    }
    try {
      await removeDirectoryOnce(dirPath, expectedIdentity);
      if (!(await present(dirPath))) return;
    } catch (err) {
      if (err instanceof DirectoryReplacedError || err instanceof UnboundCleanupError) {
        throw err;
      }
      lastError = err;
    }
    if (await present(dirPath)) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  const finalInfo = await lstat(dirPath, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!finalInfo) return;
  if (!sameDirIdentity(finalInfo, expectedIdentity)) {
    throw new DirectoryReplacedError(dirPath);
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(`Не удалось удалить ${dirPath}: его держит другой процесс`);
}

async function deleteExistingWorktree(
  targetRoot: string,
  options: {
    basePath?: string;
    expectedDirIdentity: DirIdentity;
    requireRegistered?: boolean;
    gitCommonDir?: string;
    gitCommonDirIdentity?: DirIdentity;
    gitAdminDir?: string;
    allowUncheckedReserve?: boolean;
  },
): Promise<{ common: string | null }> {
  const rootInfo = await lstat(targetRoot, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootInfo) return { common: null };
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Копия ${targetRoot} была заменена или не является каталогом`);
  }
  const expectedIdentity = options.expectedDirIdentity;
  if (!sameDirIdentity(rootInfo, expectedIdentity)) {
    throw new Error(`Каталог копии ${targetRoot} был заменён`);
  }

  if (
    options.allowUncheckedReserve &&
    !(await hasGitEntry(targetRoot)) &&
    !(options.basePath && (await pathExistsLstat(options.basePath))) &&
    !(options.gitCommonDir && (await pathExistsLstat(options.gitCommonDir)))
  ) {
    const reserve = await readReserveOwnerMarker(targetRoot);
    if (reserve?.exclusive) {
      await removeDirectorySafely(targetRoot, expectedIdentity);
      return { common: null };
    }
  }

  const reg = await isRegisteredLinkedWorktree(
    targetRoot,
    options.basePath,
    options.gitCommonDir,
    options.gitAdminDir,
    options.gitCommonDirIdentity,
  );
  if (options.requireRegistered && !reg.registered) {
    throw new Error(`Копия ${targetRoot} не зарегистрирована как рабочая копия git`);
  }
  if (reg.locked) {
    throw new Error(`Копия ${targetRoot} заблокирована в git`);
  }

  await removeDirectorySafely(targetRoot, expectedIdentity);

  if (reg.registered && reg.common) {
    await unregisterWorktreePath(reg.common, targetRoot, options.gitAdminDir ?? reg.gitDir ?? undefined);
  }
  return { common: reg.common };
}

/**
 * A git index copied to a temporary file keeps its modification time: git trusts a file's cached stat only when the
 * file is older than the index, so a fresh time would hide an edit made in the same second that kept the size.
 */
export async function copyIndex(from: string, to: string) {
  const info = await stat(from);
  await copyFile(from, to);
  await utimes(to, info.atime, info.mtime);
}

/**
 * Gives a fresh copy the coordinator's uncommitted work: changed, new (not ignored) and deleted files, so a worker
 * sees the results of earlier tasks without a commit. The tree is built in a temporary index, so the coordinator's
 * index stays as it was. The copy's index and files become exactly that tree (the work shows as staged changes),
 * and the tree is recorded, so bring-back moves only what the worker changed on top of it.
 */
async function seed(top: string, root: string, sha: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'aif-seed-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
  const inTemp = (args: string[]) => run('git', ['-C', top, ...args], { timeout: 120_000, maxBuffer: 4 << 20, env });
  try {
    if ((await git(top, ['ls-files', '-u'])).length) throw new Error('В рабочей папке не разрешён конфликт слияния: разрешите его до запуска исполнителей');
    const dirty = await dirtySubmodules(top);
    if (dirty.length) throw new Error(`Незакоммиченные изменения внутри подмодуля ${dirty.join(', ')}: копия исполнителя их не получит. Закоммитьте их в подмодуле или сделайте эту задачу сами`);
    // The temporary index starts as a copy of the coordinator's own: what it staged by hand (a force-added ignored
    // file, a case-only rename, a removal from the index) is part of its work too.
    const index = await git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    await copyIndex(index, env.GIT_INDEX_FILE).catch(() => inTemp(['read-tree', sha]));
    await inTemp(['-c', 'core.fsmonitor=false', 'add', '-A']);
    const tree = (await inTemp(['write-tree'])).stdout.trim();
    // --reset, not a two-tree merge: the fresh copy has nothing to keep, and a merge refuses a case-only rename on a
    // case-insensitive disk (`hello.txt` "would be overwritten" by itself).
    await git(root, ['read-tree', '--reset', '-u', tree]);
    await writeFile(await git(root, ['rev-parse', '--path-format=absolute', '--git-path', BROUGHT_BACK]), `${tree}\n`);
  } finally { await removePath(dir).catch(() => undefined); }
}

/**
 * Checked-out submodules (nested ones too) with uncommitted edits or new files. A copy carries a submodule only as
 * its commit, so the worker would test other code. Each submodule is asked itself, with flags that override its own
 * `ignore` and `status.showUntrackedFiles`; `--no-optional-locks` keeps the coordinator's index untouched.
 */
async function dirtySubmodules(repo: string, prefix = ''): Promise<string[]> {
  // The whole index is listed: no buffer cap, so a repository with hundreds of thousands of files launches as before.
  const entries = (await run('git', ['-C', repo, 'ls-files', '-s', '-z'], { timeout: 120_000, maxBuffer: Infinity })).stdout.split('\0');
  const subs = entries.flatMap(entry => { const tab = entry.indexOf('\t'); return entry.startsWith('160000 ') && tab >= 0 ? [entry.slice(tab + 1)] : []; });
  // A repository inside the folder that the index does not list (a `submodule add` taken back out of the index, a plain
  // nested clone) reaches the copy only as a commit too: git lists it as one untracked entry ending in `/`.
  const untracked = (await run('git', ['-C', repo, 'ls-files', '-o', '--exclude-standard', '-z'], { timeout: 120_000, maxBuffer: Infinity })).stdout.split('\0');
  subs.push(...untracked.filter(rel => rel.endsWith('/')).map(rel => rel.slice(0, -1)));
  const found: string[] = [];
  for (const rel of subs) {
    const sub = path.join(repo, rel);
    // A submodule never checked out is an empty folder: git there would answer for the parent repository.
    if (!(await present(path.join(sub, '.git')))) continue;
    // `dirty`: a nested submodule moved to another commit, staged or not, is this submodule's uncommitted change; edits
    // inside the nested one are found by the recursion below.
    const changes = (await run('git', ['--no-optional-locks', '-C', sub, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=dirty'], { timeout: 120_000, maxBuffer: Infinity })).stdout;
    if (changes) found.push(prefix + rel);
    found.push(...await dirtySubmodules(sub, `${prefix}${rel}/`));
  }
  return found;
}

const WINDOWS_EXCLUSIVE_MOVE_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  [System.IO.Directory]::Move($env:AIF_MOVE_SRC, $env:AIF_MOVE_DST)
  exit 0
} catch {
  if (Test-Path -LiteralPath $env:AIF_MOVE_DST) {
    exit 17
  }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

export async function moveExclusiveDir(src: string, dst: string): Promise<void> {
  if (await pathExistsLstat(dst)) {
    throw new Error(`Копия ${dst} уже существует`);
  }
  const failMove = (reason: string, cause?: unknown): never => {
    throw new Error(
      `Не удалось атомарно перенести каталог копии в ${dst}: ${reason}; создание прервано`,
      cause !== undefined ? { cause } : undefined,
    );
  };

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const py = process.platform === 'darwin'
      ? [
          'import ctypes, ctypes.util, errno, os, sys',
          'src, dst = sys.argv[1], sys.argv[2]',
          'libc = ctypes.CDLL(ctypes.util.find_library("c") or None, use_errno=True)',
          'fn = getattr(libc, "renamex_np", None)',
          'if fn is None:',
          '  sys.exit(42)',
          'fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]',
          'fn.restype = ctypes.c_int',
          'rc = fn(os.fsencode(src), os.fsencode(dst), 4)',
          'if rc != 0:',
          '  err = ctypes.get_errno()',
          '  if err == errno.EEXIST:',
          '    sys.exit(17)',
          '  if err in (errno.ENOSYS, getattr(errno, "ENOTSUP", -1)):',
          '    sys.exit(42)',
          '  raise OSError(err, os.strerror(err))',
        ].join('\n')
      : [
          'import ctypes, ctypes.util, errno, os, sys',
          'src, dst = sys.argv[1], sys.argv[2]',
          'libc = ctypes.CDLL(ctypes.util.find_library("c") or None, use_errno=True)',
          'fn = getattr(libc, "renameat2", None)',
          'if fn is None:',
          '  sys.exit(42)',
          'fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]',
          'fn.restype = ctypes.c_int',
          'rc = fn(-100, os.fsencode(src), -100, os.fsencode(dst), 1)',
          'if rc != 0:',
          '  err = ctypes.get_errno()',
          '  if err == errno.EEXIST:',
          '    sys.exit(17)',
          '  if err in (errno.ENOSYS, errno.EINVAL, getattr(errno, "ENOTSUP", -1)):',
          '    sys.exit(42)',
          '  raise OSError(err, os.strerror(err))',
        ].join('\n');
    try {
      await run('python3', ['-c', py, src, dst], { timeout: 30_000 });
      return;
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      const stderr = String((err as { stderr?: unknown })?.stderr ?? '').trim();
      if (code === 17) throw new Error(`Копия ${dst} уже существует`);
      if (code === 'ENOENT') failMove('python3 недоступен', err);
      if (code === 42) failMove('не поддерживается атомарный неперезаписывающий перенос', err);
      failMove(stderr || (err instanceof Error ? err.message : String(err)), err);
    }
  }

  if (process.platform === 'win32') {
    const child = await runPowerShellScript(
      WINDOWS_EXCLUSIVE_MOVE_SCRIPT,
      { AIF_MOVE_SRC: path.resolve(src), AIF_MOVE_DST: path.resolve(dst) },
      30_000,
    ).catch((err: unknown): never => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return failMove('powershell.exe недоступен', err);
      return failMove(err instanceof Error ? err.message : String(err), err);
    });
    if (child.code === 17) throw new Error(`Копия ${dst} уже существует`);
    if (child.code !== 0) {
      failMove(child.stderr.trim() || `код ${child.code}`);
    }
    return;
  }

  failMove(`неподдерживаемая платформа ${process.platform}`);
}

async function confirmInterruptedOwnership(
  targetRoot: string,
  record: PathKeyRecord | null,
): Promise<boolean> {
  if (!record?.dirIdentity) return false;
  return await matchesDirIdentity(targetRoot, record.dirIdentity);
}

export async function createWorktree(input: {
  basePath: string;
  name: string;
  ref?: string;
  seed?: boolean;
  pathKey?: string;
}): Promise<CreatedWorktree> {
  if (input.name === '.' || input.name === '..' || !WORKTREE_NAME.test(input.name)) {
    throw new Error(`Недопустимое имя копии: ${input.name}`);
  }
  if (!path.isAbsolute(input.basePath)) throw new Error(`Нужен абсолютный путь: ${input.basePath}`);
  if (input.ref?.startsWith('-')) throw new Error(`Недопустимая ссылка: ${input.ref}`);
  const pathKey = input.pathKey?.trim() || undefined;
  if (input.pathKey !== undefined && !pathKey) throw new Error('Недопустимый pathKey копии');

  return serializeByPathKey(pathKey, async () => {
    const top = await git(input.basePath, ['rev-parse', '--show-toplevel']).catch(() => {
      throw new Error(`${input.basePath} не в git-репозитории`);
    });
    const rawInputCommon = await git(input.basePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!rawInputCommon) {
      throw new Error(`Не удалось определить общий git-каталог для ${input.basePath}`);
    }
    const inputGitCommonDir = await resolveCanonicalPath(rawInputCommon);
    const inputGitCommonDirIdentity = await readGitCommonDirIdentity(inputGitCommonDir);
    // `git` trims its answer; a section name may start with a space, so the prefix is read untrimmed.
    const prefix = (await run('git', ['-C', input.basePath, 'rev-parse', '--show-prefix'], { timeout: 120_000 })).stdout.replace(/\r?\n$/, '');
    const repoDir = repoDirForTop(top);
    const root = path.join(repoDir, worktreeDirName(input.name, pathKey));
    await assertDirectChildWorktreeRoot(root, repoDir);
    const worker = path.resolve(root, prefix);
    const canonicalInputBase = await resolveCanonicalPath(input.basePath);

    if (pathKey) {
      const existing = await readPathKeyRecord(pathKey);
      if (existing) {
        const existingRepoDir = await expectedRepoDirForBasePath(existing.basePath);
        await assertDirectChildWorktreeRoot(existing.root, existingRepoDir);
        const existingPresent = await pathExistsLstat(existing.root);
        if (existingPresent && existing.gitUnregistered) {
          if (!existing.dirIdentity || !(await matchesDirIdentity(existing.root, existing.dirIdentity))) {
            throw new Error(`Копия ${existing.root} уже существует`);
          }
          if (
            await isWorktreeRegisteredInBasePath(
              existing.root,
              existing.basePath,
              existing.gitCommonDir,
              true,
              existing.gitCommonDirIdentity,
            )
          ) {
            throw new Error(`Копия ${existing.root} всё ещё зарегистрирована в git`);
          }
          await removeDirectorySafely(existing.root, existing.dirIdentity);
          await unregisterAfterRemoval(existing.root, {
            basePath: existing.basePath,
            gitCommonDir: existing.gitCommonDir,
            gitCommonDirIdentity: existing.gitCommonDirIdentity,
            gitAdminDir: existing.gitAdminDir,
            hasRecord: true,
          });
          await removePathKeyRecord(pathKey);
        } else if (existingPresent && existing.legacyCleanup) {
          throw new Error(`Копия ${existing.root} уже существует`);
        } else {
          const readyValue = existingPresent ? await readReadyMarker(existing.root) : null;
          const ownerValue = existingPresent ? await readOwnerMarker(existing.root) : null;
          const reserveMarker = existingPresent ? await readReserveOwnerMarker(existing.root) : null;

          if (
            (readyValue !== null && readyValue !== pathKey) ||
            (ownerValue !== null && ownerValue !== pathKey) ||
            (reserveMarker !== null && reserveMarker.value !== pathKey)
          ) {
            throw new Error(`Копия ${existing.root} принадлежит другому pathKey`);
          }

          if (existingPresent && readyValue === pathKey) {
            if (!existing.dirIdentity || !(await matchesDirIdentity(existing.root, existing.dirIdentity))) {
              throw new Error(`Каталог копии ${existing.root} был заменён`);
            }
            if (caseFoldPath(path.resolve(existing.root)) !== caseFoldPath(path.resolve(root))) {
              throw new Error(`Параметры готовой копии ${existing.root} не совпадают: указано другое имя или репозиторий`);
            }
            const canonicalExistingBase = await resolveCanonicalPath(existing.basePath);
            if (caseFoldPath(canonicalExistingBase) !== caseFoldPath(canonicalInputBase)) {
              throw new Error(`Параметры готовой копии ${existing.root} не совпадают: указана другая рабочая папка`);
            }
            if (existing.name !== undefined && existing.name !== input.name) {
              throw new Error(`Параметры готовой копии ${existing.root} не совпадают: указано другое имя копии`);
            }
            if (existing.ref !== undefined) {
              if ((input.ref ?? null) !== existing.ref) {
                throw new Error(`Параметры готовой копии ${existing.root} не совпадают: указана другая ссылка`);
              }
            } else if (input.ref) {
              const requestedSha = await git(top, ['rev-parse', '--verify', `${input.ref}^{commit}`]);
              if (existing.sha !== requestedSha && !(await isSymbolicRef(top, input.ref))) {
                throw new Error(`Параметры готовой копии ${existing.root} не совпадают: указан другой коммит`);
              }
            }
            if (existing.seed !== undefined && Boolean(input.seed) !== existing.seed) {
              throw new Error(`Параметры готовой копии ${existing.root} не совпадают: изменился режим переноса изменений`);
            }

            const expectedExistingWorker = path.resolve(existing.root, prefix);
            if (caseFoldPath(path.resolve(existing.path)) !== caseFoldPath(expectedExistingWorker)) {
              throw new Error(`Папка исполнителя ${existing.path} не совпадает с ожидаемым путём ${expectedExistingWorker}`);
            }
            const verifiedWorker = await assertWorkerPathInsideCopy(existing.root, expectedExistingWorker);
            if (
              !(await isWorktreeRegisteredInBasePath(
                existing.root,
                existing.basePath,
                existing.gitCommonDir,
                true,
                existing.gitCommonDirIdentity,
              ))
            ) {
              throw new Error(`Копия ${existing.root} не зарегистрирована в исходном репозитории`);
            }
            if (!existing.ready) {
              let reusedCommonDir = existing.gitCommonDir;
              let reusedCommonDirIdentity = existing.gitCommonDirIdentity;
              let reusedAdminDir = existing.gitAdminDir;
              if (!reusedCommonDir) {
                const rawCommon = await git(existing.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '');
                if (rawCommon) reusedCommonDir = await resolveCanonicalPath(rawCommon);
              }
              if (reusedCommonDir && !reusedCommonDirIdentity) {
                reusedCommonDirIdentity = await readGitCommonDirIdentity(reusedCommonDir);
              }
              if (!reusedAdminDir) {
                const rawAdmin = await git(existing.root, ['rev-parse', '--path-format=absolute', '--git-dir']).catch(() => '');
                if (rawAdmin) {
                  reusedAdminDir = reusedCommonDir
                    ? await assertAdminDirChildOfCommon(reusedCommonDir, rawAdmin).catch(() => undefined)
                    : await resolveCanonicalPath(rawAdmin);
                }
              }
              await writePathKeyRecord({
                pathKey,
                root: existing.root,
                basePath: existing.basePath,
                path: verifiedWorker,
                sha: existing.sha,
                ready: true,
                dirIdentity: existing.dirIdentity,
                ...(reusedCommonDir ? { gitCommonDir: reusedCommonDir } : {}),
                ...(reusedCommonDirIdentity ? { gitCommonDirIdentity: reusedCommonDirIdentity } : {}),
                ...(reusedAdminDir ? { gitAdminDir: reusedAdminDir } : {}),
                name: existing.name ?? input.name,
                ref: existing.ref !== undefined ? existing.ref : (input.ref ?? null),
                seed: existing.seed !== undefined ? existing.seed : Boolean(input.seed),
              });
            }
            return { root: existing.root, path: verifiedWorker, sha: existing.sha, reused: true };
          }

          let deletedCommon: string | null = null;
          const isUnstartedReserve = Boolean(
            existingPresent &&
            !existing.ready &&
            !existing.gitCommonDir &&
            reserveMarker?.exclusive &&
            reserveMarker.value === pathKey,
          );
          if (existingPresent) {
            // Only an attempt whose record still says ready: false may be wiped and recreated. A record that
            // says ready: true without a matching ready marker contradicts itself: the copy may hold the
            // worker's uncommitted files, so the directory is kept and the caller gets an error instead.
            if (existing.ready) {
              throw new Error(
                `Копия ${existing.root} записана как готовая, но метки готовности нет: каталог оставлен без изменений, чтобы не потерять незакоммиченные файлы`,
              );
            }
            const confirmedExistingOwner = await confirmInterruptedOwnership(existing.root, existing);
            if (!confirmedExistingOwner || !existing.dirIdentity) {
              throw new Error(`Копия ${existing.root} уже существует`);
            }
            const deleted = await deleteExistingWorktree(existing.root, {
              basePath: existing.basePath,
              expectedDirIdentity: existing.dirIdentity,
              gitCommonDir: existing.gitCommonDir,
              gitCommonDirIdentity: existing.gitCommonDirIdentity,
              gitAdminDir: existing.gitAdminDir,
              allowUncheckedReserve: isUnstartedReserve,
            });
            deletedCommon = deleted.common;
          }
          if (!(isUnstartedReserve && !(await pathExistsLstat(existing.basePath)))) {
            await unregisterAfterRemoval(existing.root, {
              basePath: existing.basePath,
              gitCommonDir: existing.gitCommonDir ?? deletedCommon ?? undefined,
              gitCommonDirIdentity: existing.gitCommonDirIdentity,
              gitAdminDir: existing.gitAdminDir,
              hasRecord: true,
            });
          }
          await removePathKeyRecord(pathKey);
        }
      }

      if (await pathExistsLstat(root)) {
        throw new Error(`Копия ${root} уже существует: нет записи pathKey с идентификатором каталога, каталог оставлен без изменений`);
      }
    }

    const sha = await git(top, ['rev-parse', '--verify', `${input.ref || 'HEAD'}^{commit}`]);
    await mkdir(path.dirname(root), { recursive: true });
    let createdDirIdentity: DirIdentity;
    if (pathKey) {
      // Create a staging directory, persist its dirIdentity and ownership marker, and only then
      // move it exclusively to the final path so no empty directory can exist without ownership proof.
      const stageRoot = await mkdtemp(path.join(path.dirname(root), `.stage-${worktreeDirName(input.name, pathKey)}-`));
      let stageIdentity: DirIdentity | undefined;
      let stageMoved = false;
      try {
        stageIdentity = await readDirIdentity(stageRoot);
        await writeFile(path.join(stageRoot, WORKTREE_RESERVE_OWNER), `${pathKey}\n`, 'utf8');
        await writePathKeyRecord({
          pathKey,
          root,
          basePath: input.basePath,
          path: worker,
          sha,
          ready: false,
          dirIdentity: stageIdentity,
          name: input.name,
          ref: input.ref ?? null,
          seed: Boolean(input.seed),
        });
        await moveExclusiveDir(stageRoot, root);
        stageMoved = true;
      } catch (cause) {
        if (!stageMoved) {
          if (stageIdentity) {
            await removeDirectorySafely(stageRoot, stageIdentity).catch(() => undefined);
          }
          if (!stageIdentity || !(await matchesDirIdentity(root, stageIdentity).catch(() => false))) {
            await removePathKeyRecord(pathKey).catch(() => undefined);
          }
        }
        throw cause;
      }
      createdDirIdentity = stageIdentity;
    } else {
      await mkdir(root).catch((cause: NodeJS.ErrnoException) => {
        throw cause.code === 'EEXIST' ? new Error(`Копия ${root} уже существует`) : cause;
      });
      createdDirIdentity = await readDirIdentity(root);
    }

    // A copy that fails before completion is removed; if cleanup itself fails, keep the pathKey record
    // so a subsequent removeWorktree({ pathKey }) can retry, and surface the cleanup error.
    let createdGitCommonDir: string | undefined;
    let createdGitCommonDirIdentity: DirIdentity | undefined;
    let createdGitAdminDir: string | undefined;
    const discard = async (): Promise<void> => {
      const deleted = await deleteExistingWorktree(root, {
        basePath: input.basePath,
        expectedDirIdentity: createdDirIdentity,
        gitCommonDir: createdGitCommonDir ?? inputGitCommonDir,
        gitCommonDirIdentity: createdGitCommonDirIdentity ?? inputGitCommonDirIdentity,
        gitAdminDir: createdGitAdminDir,
        allowUncheckedReserve: !createdGitCommonDir,
      });
      await unregisterAfterRemoval(root, {
        basePath: input.basePath,
        gitCommonDir: createdGitCommonDir ?? deleted.common ?? inputGitCommonDir,
        gitCommonDirIdentity: createdGitCommonDirIdentity ?? inputGitCommonDirIdentity,
        gitAdminDir: createdGitAdminDir,
        hasRecord: Boolean(pathKey),
      });
      await removePathKeyRecord(pathKey);
    };
    const runDiscard = async (primaryError: unknown): Promise<never> => {
      try {
        await discard();
      } catch (cleanupErr) {
        const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
        const cleanupMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        throw new Error(`${primaryMsg}; не удалось очистить ${root}: ${cleanupMsg}`, { cause: cleanupErr });
      }
      throw primaryError;
    };

    try {
      const reserveOwnerPath = path.join(root, WORKTREE_RESERVE_OWNER);
      // A copy deleted earlier without git may still be registered and would block `worktree add` for this name;
      // only that one registration is cleared, other copies' registrations stay.
      await unregisterWorktreeFromBase(input.basePath, root).catch(() => undefined);
      if (pathKey) {
        await unlink(reserveOwnerPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code !== 'ENOENT') throw err;
        });
      }
      await git(top, ['worktree', 'add', '--detach', root, sha]);
      if (pathKey) {
        const ownerPath = await git(root, ['rev-parse', '--path-format=absolute', '--git-path', WORKTREE_OWNER]);
        await writeFile(ownerPath, `${pathKey}\n`, 'utf8');
        const rawCommon = await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
        const rawAdmin = await git(root, ['rev-parse', '--path-format=absolute', '--git-dir']);
        if (!rawCommon || !rawAdmin) {
          throw new Error(`Не удалось определить git-каталог копии ${root}`);
        }
        createdGitCommonDir = await resolveCanonicalPath(rawCommon);
        createdGitCommonDirIdentity = await readGitCommonDirIdentity(createdGitCommonDir);
        createdGitAdminDir = await assertAdminDirChildOfCommon(createdGitCommonDir, rawAdmin);
        await writePathKeyRecord({
          pathKey,
          root,
          basePath: input.basePath,
          path: worker,
          sha,
          ready: false,
          dirIdentity: createdDirIdentity,
          gitCommonDir: createdGitCommonDir,
          gitCommonDirIdentity: createdGitCommonDirIdentity,
          gitAdminDir: createdGitAdminDir,
          name: input.name,
          ref: input.ref ?? null,
          seed: Boolean(input.seed),
        });
      }
      if (input.seed) await seed(top, root, sha);
      // git prints the prefix with `/` and a trailing slash; resolve gives the machine's own separators without it.
      if (!(await stat(worker).then(s => s.isDirectory(), () => false))) {
        throw new Error(input.seed
          ? `Папки ${prefix} нет ни в коммите ${sha.slice(0, 12)}, ни среди незакоммиченных файлов: в ней нет ни одного файла, который видит git`
          : `Папки ${prefix} нет в коммите ${sha.slice(0, 12)}: закоммитьте раздел перед запуском исполнителей`);
      }
      const verifiedWorker = await assertWorkerPathInsideCopy(root, worker);
      const readyPath = await git(root, ['rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY]);
      await writeFile(readyPath, `${pathKey ?? 'ready'}\n`, 'utf8');
      if (pathKey) {
        await writePathKeyRecord({
          pathKey,
          root,
          basePath: input.basePath,
          path: verifiedWorker,
          sha,
          ready: true,
          dirIdentity: createdDirIdentity,
          ...(createdGitCommonDir ? { gitCommonDir: createdGitCommonDir } : {}),
          ...(createdGitCommonDirIdentity ? { gitCommonDirIdentity: createdGitCommonDirIdentity } : {}),
          ...(createdGitAdminDir ? { gitAdminDir: createdGitAdminDir } : {}),
          name: input.name,
          ref: input.ref ?? null,
          seed: Boolean(input.seed),
        });
      }
      return { root, path: verifiedWorker, sha };
    } catch (cause) {
      return await runDiscard(cause);
    }
  });
}

/** Removes a copy made by createWorktree; a copy that is already gone counts as removed. */
export async function removeWorktree(input: {
  basePath?: string;
  root?: string;
  pathKey?: string;
}): Promise<{ removed: true }> {
  const rawPathKey = input.pathKey;
  const pathKey = rawPathKey?.trim() || undefined;
  if (rawPathKey !== undefined && !pathKey) {
    throw new Error('Недопустимый pathKey копии');
  }
  return serializeByPathKey(pathKey, async () => {
    if (pathKey) {
      const record = await readPathKeyRecord(pathKey);
      let targetRoot: string;
      let targetBasePath = input.basePath ?? record?.basePath;

      if (record) {
        if (input.root && caseFoldPath(path.resolve(input.root)) !== caseFoldPath(path.resolve(record.root))) {
          throw new Error(`Копия ${input.root} не принадлежит pathKey ${pathKey}`);
        }
        targetRoot = path.resolve(record.root);
      } else if (input.root && input.basePath) {
        targetRoot = path.resolve(input.root);
      } else if (input.root) {
        throw new Error(`Нет записи pathKey ${pathKey}: для удаления копии ${input.root} нужно указать и basePath, и root`);
      } else {
        // A ready copy can outlive its record. Without the record there is no saved directory identity, so an
        // existing folder of this pathKey cannot be proven ours: it stays as is and removal is not reported.
        const leftovers = await findPathKeyCandidateRoots(pathKey);
        if (leftovers.length > 0) {
          throw new Error(
            `Нет записи pathKey ${pathKey}, но каталог копии ${leftovers.join(', ')} существует: принадлежность не подтверждена, каталог оставлен без изменений; для удаления укажите basePath и root`,
          );
        }
        return { removed: true };
      }
      // Without a saved directory identity, git registration proves only what sits at the path now, not that
      // it is this attempt's copy; such removal is allowed only for an explicit legacy { basePath, root } pair.
      const explicitLegacyPair = Boolean(input.basePath && input.root);

      const expectedRepoDir = await expectedRepoDirForBasePath(targetBasePath);
      await assertDirectChildWorktreeRoot(targetRoot, expectedRepoDir);

      if (!(await pathExistsLstat(targetRoot))) {
        await unregisterAfterRemoval(targetRoot, {
          basePath: targetBasePath,
          gitCommonDir: record?.gitCommonDir,
          gitCommonDirIdentity: record?.gitCommonDirIdentity,
          gitAdminDir: record?.gitAdminDir,
          hasRecord: Boolean(record),
        });
        await removePathKeyRecord(pathKey);
        return { removed: true };
      }

      if (record?.gitUnregistered) {
        if (!record.dirIdentity || !(await matchesDirIdentity(targetRoot, record.dirIdentity))) {
          throw new Error(`Не удалось подтвердить принадлежность копии ${targetRoot}`);
        }
        if (
          await isWorktreeRegisteredInBasePath(
            targetRoot,
            targetBasePath,
            record.gitCommonDir,
            true,
            record.gitCommonDirIdentity,
          )
        ) {
          throw new Error(`Копия ${targetRoot} всё ещё зарегистрирована в git`);
        }
        await removeDirectorySafely(targetRoot, record.dirIdentity);
        await unregisterAfterRemoval(targetRoot, {
          basePath: targetBasePath,
          gitCommonDir: record.gitCommonDir,
          gitCommonDirIdentity: record.gitCommonDirIdentity,
          gitAdminDir: record.gitAdminDir,
          hasRecord: true,
        });
        await removePathKeyRecord(pathKey);
        return { removed: true };
      }

      if (record?.legacyCleanup) {
        if (!record.dirIdentity || !(await matchesDirIdentity(targetRoot, record.dirIdentity))) {
          throw new Error(`Не удалось подтвердить принадлежность копии ${targetRoot}`);
        }
        const stillRegistered = await isWorktreeRegisteredInBasePath(
          targetRoot,
          targetBasePath,
          record.gitCommonDir,
          true,
          record.gitCommonDirIdentity,
        );
        if (!stillRegistered) {
          await removeDirectorySafely(targetRoot, record.dirIdentity);
          await unregisterAfterRemoval(targetRoot, {
            basePath: targetBasePath,
            gitCommonDir: record.gitCommonDir,
            gitCommonDirIdentity: record.gitCommonDirIdentity,
            gitAdminDir: record.gitAdminDir,
            hasRecord: true,
          });
          await removePathKeyRecord(pathKey);
          return { removed: true };
        }
        const deleted = await deleteExistingWorktree(targetRoot, {
          basePath: targetBasePath,
          expectedDirIdentity: record.dirIdentity,
          requireRegistered: true,
          gitCommonDir: record.gitCommonDir,
          gitCommonDirIdentity: record.gitCommonDirIdentity,
          gitAdminDir: record.gitAdminDir,
        });
        await unregisterAfterRemoval(targetRoot, {
          basePath: targetBasePath,
          gitCommonDir: record.gitCommonDir ?? deleted.common ?? undefined,
          gitCommonDirIdentity: record.gitCommonDirIdentity,
          gitAdminDir: record.gitAdminDir,
          hasRecord: true,
        });
        await removePathKeyRecord(pathKey);
        return { removed: true };
      }

      let readyValue: string | null = null;
      let ownerValue: string | null = null;
      try {
        readyValue = await readReadyMarker(targetRoot);
        ownerValue = await readOwnerMarker(targetRoot);
      } catch (markerErr) {
        const hasAuthoritativeRepo =
          Boolean(targetBasePath && (await pathExistsLstat(targetBasePath))) ||
          Boolean(record?.gitCommonDir && (await pathExistsLstat(record.gitCommonDir)));
        if (
          record?.dirIdentity &&
          hasAuthoritativeRepo &&
          (await matchesDirIdentity(targetRoot, record.dirIdentity)) &&
          !(await isWorktreeRegisteredInBasePath(
            targetRoot,
            targetBasePath,
            record.gitCommonDir,
            false,
            record.gitCommonDirIdentity,
          ))
        ) {
          await removeDirectorySafely(targetRoot, record.dirIdentity);
          await unregisterAfterRemoval(targetRoot, {
            basePath: targetBasePath,
            gitCommonDir: record.gitCommonDir,
            gitCommonDirIdentity: record.gitCommonDirIdentity,
            gitAdminDir: record.gitAdminDir,
            hasRecord: true,
          });
          await removePathKeyRecord(pathKey);
          return { removed: true };
        }
        throw markerErr;
      }

      const reserveMarker = await readReserveOwnerMarker(targetRoot);
      const foreignMarker =
        (readyValue !== null && readyValue !== pathKey && readyValue !== 'ready') ||
        (ownerValue !== null && ownerValue !== pathKey) ||
        (reserveMarker !== null && reserveMarker.value !== pathKey);
      if (foreignMarker) {
        throw new Error(`Копия ${targetRoot} принадлежит другому pathKey`);
      }

      let confirmedOwner = false;
      let legacyOwned = false;
      let confirmedIdentity: DirIdentity | undefined;
      if (record?.dirIdentity) {
        if (record.ready) {
          // A ready worktree must carry matching ownership markers and preserve its directory identity;
          // only if a partial git removal already removed `.git` does it rely on the saved identity.
          const identityMatches = await matchesDirIdentity(targetRoot, record.dirIdentity);
          confirmedOwner =
            identityMatches &&
            (readyValue === pathKey ||
              ownerValue === pathKey ||
              !(await hasGitEntry(targetRoot)));
        } else {
          confirmedOwner = await confirmInterruptedOwnership(targetRoot, record);
        }
        if (confirmedOwner) confirmedIdentity = record.dirIdentity;
      } else {
        if (!explicitLegacyPair) {
          throw new Error(
            `Не удалось подтвердить принадлежность копии ${targetRoot}: в записи pathKey нет идентификатора каталога; каталог оставлен без изменений, для удаления укажите basePath и root`,
          );
        }
        legacyOwned =
          reserveMarker === null &&
          await confirmLegacyWorktreeOwnership(targetRoot, targetBasePath);
        confirmedOwner = legacyOwned;
      }

      if (!confirmedOwner) {
        throw new Error(`Не удалось подтвердить принадлежность копии ${targetRoot}`);
      }

      let legacyGitCommonDir: string | undefined;
      let legacyGitCommonDirIdentity: DirIdentity | undefined;
      let legacyGitAdminDir: string | undefined;
      if (legacyOwned) {
        const legacyIdentity = await readDirIdentity(targetRoot);
        const legacySha = await git(targetRoot, ['rev-parse', 'HEAD']).catch(() => '');
        const rawCommon = targetBasePath && (await pathExistsLstat(targetBasePath))
          ? await git(targetBasePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
          : await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
        const rawAdmin = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-dir']);
        if (!rawCommon || !rawAdmin) {
          throw new Error(`Не удалось определить git-каталог копии ${targetRoot}`);
        }
        legacyGitCommonDir = await resolveCanonicalPath(rawCommon);
        legacyGitCommonDirIdentity = await readGitCommonDirIdentity(legacyGitCommonDir);
        legacyGitAdminDir = await assertAdminDirChildOfCommon(legacyGitCommonDir, rawAdmin);
        await writePathKeyRecord({
          pathKey,
          root: targetRoot,
          basePath: targetBasePath ?? input.basePath ?? '',
          path: targetRoot,
          sha: legacySha,
          ready: false,
          legacyCleanup: true,
          dirIdentity: legacyIdentity,
          gitCommonDir: legacyGitCommonDir,
          gitCommonDirIdentity: legacyGitCommonDirIdentity,
          gitAdminDir: legacyGitAdminDir,
        });
        confirmedIdentity = legacyIdentity;
      }

      if (!confirmedIdentity) {
        throw new Error(`Не удалось подтвердить принадлежность копии ${targetRoot}`);
      }

      const isUnstartedReserve = Boolean(
        record &&
        !record.ready &&
        !record.gitCommonDir &&
        reserveMarker?.exclusive &&
        reserveMarker.value === pathKey,
      );
      const deleted = await deleteExistingWorktree(targetRoot, {
        basePath: targetBasePath,
        expectedDirIdentity: confirmedIdentity,
        requireRegistered: legacyOwned,
        gitCommonDir: legacyGitCommonDir ?? record?.gitCommonDir,
        gitCommonDirIdentity: legacyGitCommonDirIdentity ?? record?.gitCommonDirIdentity,
        gitAdminDir: legacyGitAdminDir ?? record?.gitAdminDir,
        allowUncheckedReserve: isUnstartedReserve,
      });
      if (!(isUnstartedReserve && !(targetBasePath && (await pathExistsLstat(targetBasePath))))) {
        await unregisterAfterRemoval(targetRoot, {
          basePath: targetBasePath,
          gitCommonDir: legacyGitCommonDir ?? record?.gitCommonDir ?? deleted.common ?? undefined,
          gitCommonDirIdentity: legacyGitCommonDirIdentity ?? record?.gitCommonDirIdentity,
          gitAdminDir: legacyGitAdminDir ?? record?.gitAdminDir,
          hasRecord: Boolean(record) || legacyOwned,
        });
      }
      await removePathKeyRecord(pathKey);
      return { removed: true };
    }

    if (!input.root || !input.basePath) {
      throw new Error('Нужно указать pathKey или пару basePath и root для удаления копии');
    }
    const targetRoot = path.resolve(input.root);
    const targetBasePath = input.basePath;
    const expectedRepoDir = await expectedRepoDirForBasePath(targetBasePath);
    await assertDirectChildWorktreeRoot(targetRoot, expectedRepoDir);

    const legacyRecord = await readLegacyCleanupRecord(targetRoot);
    if (!(await pathExistsLstat(targetRoot))) {
      await unregisterAfterRemoval(targetRoot, {
        basePath: targetBasePath,
        gitCommonDir: legacyRecord?.gitCommonDir,
        gitCommonDirIdentity: legacyRecord?.gitCommonDirIdentity,
        gitAdminDir: legacyRecord?.gitAdminDir,
        hasRecord: Boolean(legacyRecord),
      });
      await removeLegacyCleanupRecord(targetRoot);
      if (legacyRecord) {
        await removeOwnedMarkerRecord(legacyRecord.markerKey, targetRoot, legacyRecord.dirIdentity);
      }
      return { removed: true };
    }

    if (legacyRecord) {
      if (!(await matchesDirIdentity(targetRoot, legacyRecord.dirIdentity))) {
        throw new Error(`Каталог ${targetRoot} не совпадает с сохранённой записью очистки; каталог и запись оставлены без изменений`);
      }
      const reg = await isRegisteredLinkedWorktree(
        targetRoot,
        targetBasePath,
        legacyRecord.gitCommonDir,
        legacyRecord.gitAdminDir,
        legacyRecord.gitCommonDirIdentity,
      );
      if (reg.registered) {
        if (legacyRecord.gitUnregistered) {
          throw new Error(`Копия ${targetRoot} всё ещё зарегистрирована в git`);
        }
        // An earlier attempt may have deleted `.git` and stopped on a busy file. The copy then proves itself by the
        // saved directory identity (checked above) and by its registration in the original repository; the lock is
        // read there too, inside deleteExistingWorktree. With `.git` still present, ownership is checked through it.
        const gitFilePresent = await hasGitEntry(targetRoot);
        const ownershipConfirmed = gitFilePresent
          ? await confirmLegacyWorktreeOwnership(targetRoot, targetBasePath)
          : Boolean(reg.common);
        if (!ownershipConfirmed) {
          throw new Error(`Не удалось подтвердить принадлежность копии ${targetRoot}`);
        }
        await deleteExistingWorktree(targetRoot, {
          basePath: targetBasePath,
          expectedDirIdentity: legacyRecord.dirIdentity,
          requireRegistered: true,
          gitCommonDir: legacyRecord.gitCommonDir,
          gitCommonDirIdentity: legacyRecord.gitCommonDirIdentity,
          gitAdminDir: legacyRecord.gitAdminDir,
        });
      } else {
        if (reg.locked) {
          throw new Error(`Копия ${targetRoot} заблокирована в git`);
        }
        await removeDirectorySafely(targetRoot, legacyRecord.dirIdentity);
      }
      await unregisterAfterRemoval(targetRoot, {
        basePath: targetBasePath,
        gitCommonDir: legacyRecord.gitCommonDir ?? reg.common ?? undefined,
        gitCommonDirIdentity: legacyRecord.gitCommonDirIdentity,
        gitAdminDir: legacyRecord.gitAdminDir,
        hasRecord: true,
      });
      await removeLegacyCleanupRecord(targetRoot);
      await removeOwnedMarkerRecord(legacyRecord.markerKey, targetRoot, legacyRecord.dirIdentity);
      return { removed: true };
    }

    const confirmedLegacy = await confirmLegacyWorktreeOwnership(targetRoot, targetBasePath);
    if (!confirmedLegacy) {
      throw new Error(`Не удалось подтвердить принадлежность копии ${targetRoot}`);
    }

    const legacyIdentity = await readDirIdentity(targetRoot);
    const readyValue = await readReadyMarker(targetRoot);
    const ownerValue = await readOwnerMarker(targetRoot);
    const markerKey = readyValue && readyValue !== 'ready'
      ? readyValue
      : ownerValue && ownerValue !== 'ready'
        ? ownerValue
        : undefined;
    const rawLegacyCommon = (await pathExistsLstat(targetBasePath))
      ? await git(targetBasePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      : await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const rawLegacyAdmin = await git(targetRoot, ['rev-parse', '--path-format=absolute', '--git-dir']);
    if (!rawLegacyCommon || !rawLegacyAdmin) {
      throw new Error(`Не удалось определить git-каталог копии ${targetRoot}`);
    }
    const legacyGitCommonDir = await resolveCanonicalPath(rawLegacyCommon);
    const legacyGitCommonDirIdentity = await readGitCommonDirIdentity(legacyGitCommonDir);
    const legacyGitAdminDir = await assertAdminDirChildOfCommon(legacyGitCommonDir, rawLegacyAdmin);
    const newLegacyRecord: LegacyCleanupRecord = {
      root: targetRoot,
      basePath: targetBasePath,
      dirIdentity: legacyIdentity,
      gitUnregistered: false,
      gitCommonDir: legacyGitCommonDir,
      gitCommonDirIdentity: legacyGitCommonDirIdentity,
      gitAdminDir: legacyGitAdminDir,
      ...(markerKey ? { markerKey } : {}),
    };
    await writeLegacyCleanupRecord(newLegacyRecord);

    await deleteExistingWorktree(targetRoot, {
      basePath: targetBasePath,
      expectedDirIdentity: legacyIdentity,
      requireRegistered: true,
      gitCommonDir: legacyGitCommonDir,
      gitCommonDirIdentity: legacyGitCommonDirIdentity,
      gitAdminDir: legacyGitAdminDir,
    });
    await unregisterAfterRemoval(targetRoot, {
      basePath: targetBasePath,
      gitCommonDir: legacyGitCommonDir,
      gitCommonDirIdentity: legacyGitCommonDirIdentity,
      gitAdminDir: legacyGitAdminDir,
      hasRecord: true,
    });
    await removeLegacyCleanupRecord(targetRoot);
    await removeOwnedMarkerRecord(markerKey, targetRoot, legacyIdentity);
    return { removed: true };
  });
}
