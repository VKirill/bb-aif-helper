import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 8 << 20;

export interface MergeToBaseInput {
  root: string;
  sourceBranch?: string;
  baseBranch: string;
  push?: boolean;
}

export interface MergeToBaseResult {
  ok: boolean;
  merged: boolean;
  pushed: boolean;
  alreadyUpToDate?: boolean;
  checkedOutBaseBranch?: boolean;
  sourceBranch: string;
  baseBranch: string;
  mergeCommitSha: string | null;
  pushError?: string | null;
  error?: string | null;
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error((stderr || stdout || error.message).trim().slice(0, 1500)));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await runGit(cwd, args)).trim();
  } catch {
    return null;
  }
}

function parseTrackedDirtyPaths(porcelainZ: string): string[] {
  if (!porcelainZ) return [];
  const dirty: string[] = [];
  const records = porcelainZ.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0]!;
    const y = rec[1]!;
    const filePath = rec.slice(3);
    if (!filePath) continue;
    if ((x === '?' && y === '?') || (x === '!' && y === '!')) continue;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
    dirty.push(filePath);
  }
  return dirty;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
}

function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const rawLine of porcelain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null };
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}

async function trackedDirtyFiles(cwd: string): Promise<string[]> {
  const out = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all']);
  return parseTrackedDirtyPaths(out);
}

async function assertValidBranchRef(cwd: string, branch: string, label: string): Promise<void> {
  const ok = await tryGit(cwd, ['check-ref-format', '--branch', branch]);
  if (!ok) {
    throw new Error(`Недопустимое имя ${label}: «${branch}».`);
  }
}

async function findRemoteOrigin(cwd: string): Promise<boolean> {
  const url = await tryGit(cwd, ['remote', 'get-url', 'origin']);
  return Boolean(url);
}

async function pushBaseBranch(cwd: string, baseBranch: string): Promise<{ pushed: boolean; pushError: string | null }> {
  const hasOrigin = await findRemoteOrigin(cwd);
  if (!hasOrigin) {
    return { pushed: false, pushError: 'Удалённый репозиторий origin не настроен — слияние выполнено только локально.' };
  }
  try {
    await runGit(cwd, ['push', 'origin', baseBranch]);
    return { pushed: true, pushError: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { pushed: false, pushError: msg || 'Не удалось выполнить git push.' };
  }
}

/**
 * Safely merges `sourceBranch` (default: current branch of `root`) into `baseBranch`
 * without `--force`, handling both regular checkouts and linked worktrees where `baseBranch`
 * is checked out in another worktree. Optionally pushes `baseBranch` to `origin`.
 */
export async function mergeBranchToBase(input: MergeToBaseInput): Promise<MergeToBaseResult> {
  const baseBranch = input.baseBranch.trim();
  const shouldPush = input.push !== false;

  const info = await stat(input.root).catch(() => null);
  if (!info?.isDirectory()) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch: input.sourceBranch?.trim() ?? '',
      baseBranch,
      mergeCommitSha: null,
      error: `Рабочая папка недоступна: ${input.root}`,
    };
  }

  const inside = await tryGit(input.root, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch: input.sourceBranch?.trim() ?? '',
      baseBranch,
      mergeCommitSha: null,
      error: 'Текущая папка не является git-репозиторием.',
    };
  }

  const currentBranch = await tryGit(input.root, ['branch', '--show-current']);
  const sourceBranch = (input.sourceBranch?.trim() || currentBranch || '').trim();
  if (!sourceBranch) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch: '',
      baseBranch,
      mergeCommitSha: null,
      error: 'Не удалось определить текущую ветку (detached HEAD).',
    };
  }

  try {
    await assertValidBranchRef(input.root, sourceBranch, 'исходной ветки');
    await assertValidBranchRef(input.root, baseBranch, 'целевой ветки');
  } catch (err) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (sourceBranch === baseBranch) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Ветка уже находится на ${baseBranch}.`,
    };
  }

  const sourceExists = await tryGit(input.root, ['rev-parse', '--verify', `refs/heads/${sourceBranch}`]);
  if (!sourceExists) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Локальная ветка «${sourceBranch}» не найдена.`,
    };
  }

  let baseExists = Boolean(await tryGit(input.root, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]));
  if (!baseExists) {
    const remoteBase = await tryGit(input.root, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`]);
    if (remoteBase) {
      await runGit(input.root, ['branch', '--track', baseBranch, `origin/${baseBranch}`]);
      baseExists = true;
    }
  }
  if (!baseExists) {
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Целевая ветка «${baseBranch}» не найдена ни локально, ни на origin.`,
    };
  }

  const sourceDirty = await trackedDirtyFiles(input.root);
  if (sourceDirty.length > 0) {
    const sample = sourceDirty.slice(0, 4).join(', ');
    const more = sourceDirty.length > 4 ? ` и ещё ${sourceDirty.length - 4}` : '';
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Есть незакоммиченные правки в отслеживаемых файлах (${sample}${more}). Сначала сделайте коммит.`,
    };
  }

  const aheadRaw = await tryGit(input.root, ['rev-list', '--count', `refs/heads/${baseBranch}..refs/heads/${sourceBranch}`]);
  const aheadCount = aheadRaw ? Number.parseInt(aheadRaw, 10) : 0;
  if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
    const baseSha = await tryGit(input.root, ['rev-parse', `refs/heads/${baseBranch}`]);
    let pushed = false;
    let pushError: string | null = null;
    if (shouldPush) {
      const remoteAheadRaw = await tryGit(input.root, ['rev-list', '--count', `refs/remotes/origin/${baseBranch}..refs/heads/${baseBranch}`]);
      const remoteAhead = remoteAheadRaw ? Number.parseInt(remoteAheadRaw, 10) : 0;
      if (Number.isFinite(remoteAhead) && remoteAhead > 0) {
        const pushRes = await pushBaseBranch(input.root, baseBranch);
        pushed = pushRes.pushed;
        pushError = pushRes.pushError;
      }
    }
    return {
      ok: true,
      merged: false,
      pushed,
      alreadyUpToDate: true,
      sourceBranch,
      baseBranch,
      mergeCommitSha: baseSha,
      pushError,
      error: null,
    };
  }

  const worktreesRaw = await tryGit(input.root, ['worktree', 'list', '--porcelain']);
  const worktrees = worktreesRaw ? parseWorktreeList(worktreesRaw) : [];
  const rootTop = await tryGit(input.root, ['rev-parse', '--show-toplevel']);
  const normalizedRootTop = rootTop ? path.resolve(rootTop) : path.resolve(input.root);

  const baseWorktree = worktrees.find(
    wt => wt.branch === baseBranch && path.resolve(wt.path) !== normalizedRootTop,
  );

  if (baseWorktree) {
    const baseDirty = await trackedDirtyFiles(baseWorktree.path);
    if (baseDirty.length > 0) {
      const sample = baseDirty.slice(0, 4).join(', ');
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `В рабочей копии ветки ${baseBranch} (${baseWorktree.path}) есть незакоммиченные изменения: ${sample}.`,
      };
    }

    try {
      await runGit(baseWorktree.path, ['merge', '--no-edit', sourceBranch]);
    } catch (err) {
      await tryGit(baseWorktree.path, ['merge', '--abort']);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        merged: false,
        pushed: false,
        sourceBranch,
        baseBranch,
        mergeCommitSha: null,
        error: `Конфликт слияния ${sourceBranch} → ${baseBranch}; состояние восстановлено. ${msg}`.trim(),
      };
    }

    const mergeCommitSha = await tryGit(baseWorktree.path, ['rev-parse', 'HEAD']);
    const pushRes = shouldPush ? await pushBaseBranch(baseWorktree.path, baseBranch) : { pushed: false, pushError: null };
    return {
      ok: true,
      merged: true,
      pushed: pushRes.pushed,
      checkedOutBaseBranch: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha,
      pushError: pushRes.pushError,
      error: null,
    };
  }

  // Merge in current checkout: checkout baseBranch -> merge sourceBranch -> push
  try {
    await runGit(input.root, ['checkout', baseBranch]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Не удалось переключиться на ветку ${baseBranch}: ${msg}`,
    };
  }

  try {
    await runGit(input.root, ['merge', '--no-edit', sourceBranch]);
  } catch (err) {
    await tryGit(input.root, ['merge', '--abort']);
    if (currentBranch) {
      await tryGit(input.root, ['checkout', currentBranch]);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      merged: false,
      pushed: false,
      sourceBranch,
      baseBranch,
      mergeCommitSha: null,
      error: `Конфликт слияния ${sourceBranch} → ${baseBranch}; возвращена ветка ${sourceBranch}. ${msg}`.trim(),
    };
  }

  const mergeCommitSha = await tryGit(input.root, ['rev-parse', 'HEAD']);
  const pushRes = shouldPush ? await pushBaseBranch(input.root, baseBranch) : { pushed: false, pushError: null };
  return {
    ok: true,
    merged: true,
    pushed: pushRes.pushed,
    checkedOutBaseBranch: true,
    sourceBranch,
    baseBranch,
    mergeCommitSha,
    pushError: pushRes.pushError,
    error: null,
  };
}
