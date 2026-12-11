import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mergeBranchToBase } from '../git-merge.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function makeRepoWithOrigin(t: test.TestContext): { repoDir: string; originDir: string; baseTmp: string } {
  const baseTmp = mkdtempSync(path.join(tmpdir(), 'aif-git-merge-'));
  t.after(() => rmSync(baseTmp, { recursive: true, force: true }));
  const originDir = path.join(baseTmp, 'origin.git');
  const repoDir = path.join(baseTmp, 'repo');

  // A plain clone must check out main regardless of the machine's default branch.
  execFileSync('git', ['init', '--bare', '-b', 'main', originDir], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  // The conflict test checks the restored file's exact LF bytes.
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'commit.gpgsign', 'false']);
  git(repoDir, ['remote', 'add', 'origin', originDir]);

  writeFileSync(path.join(repoDir, 'README.md'), 'initial\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '--no-verify', '-m', 'init']);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  return { repoDir, originDir, baseTmp };
}

test('mergeBranchToBase merges feature branch into main and pushes to origin, tolerating untracked files', async t => {
  const { repoDir, originDir } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/demo']);
  writeFileSync(path.join(repoDir, 'feature.txt'), 'hello\n', 'utf8');
  git(repoDir, ['add', 'feature.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: demo']);
  // Stray untracked file should not block merging committed work
  writeFileSync(path.join(repoDir, 'AGENTS.md.ssd-2026-11-24'), 'untracked note\n', 'utf8');

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, true);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.equal(res.sourceBranch, 'feature/demo');
  assert.equal(res.baseBranch, 'main');
  assert.ok(res.mergeCommitSha);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), res.mergeCommitSha);
  assert.equal(existsSync(path.join(repoDir, 'AGENTS.md.ssd-2026-11-24')), true);
});

test('mergeBranchToBase refuses when tracked files have uncommitted changes', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/dirty']);
  writeFileSync(path.join(repoDir, 'feature.txt'), 'committed\n', 'utf8');
  git(repoDir, ['add', 'feature.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: committed']);
  writeFileSync(path.join(repoDir, 'README.md'), 'modified tracked file\n', 'utf8');

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.match(res.error ?? '', /README\.md/);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'feature/dirty');
});

test('mergeBranchToBase aborts cleanly and restores source branch on merge conflict', async t => {
  const { repoDir } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/conflict']);
  writeFileSync(path.join(repoDir, 'README.md'), 'from feature\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: edit readme']);

  git(repoDir, ['checkout', 'main']);
  writeFileSync(path.join(repoDir, 'README.md'), 'from main\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '--no-verify', '-m', 'main: edit readme']);

  git(repoDir, ['checkout', 'feature/conflict']);
  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.match(res.error ?? '', /Конфликт слияния/);
  assert.equal(git(repoDir, ['branch', '--show-current']), 'feature/conflict');
  assert.equal(readFileSync(path.join(repoDir, 'README.md'), 'utf8'), 'from feature\n');
});

test('mergeBranchToBase merges from linked worktree when baseBranch is checked out in main checkout', async t => {
  const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
  const wtDir = path.join(baseTmp, 'wt-task');
  git(repoDir, ['worktree', 'add', '-b', 'feature/wt-task', wtDir, 'main']);
  writeFileSync(path.join(wtDir, 'wt.txt'), 'worktree change\n', 'utf8');
  git(wtDir, ['add', 'wt.txt']);
  git(wtDir, ['commit', '--no-verify', '-m', 'feat: worktree change']);

  const res = await mergeBranchToBase({ root: wtDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, true);
  assert.equal(res.checkedOutBaseBranch, false);
  assert.equal(existsSync(path.join(repoDir, 'wt.txt')), true);
  assert.equal(git(originDir, ['rev-parse', 'refs/heads/main']), res.mergeCommitSha);
});

test('mergeBranchToBase preserves local merge and reports pushError when origin is missing', async t => {
  const baseTmp = mkdtempSync(path.join(tmpdir(), 'aif-git-no-origin-'));
  t.after(() => rmSync(baseTmp, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main', baseTmp], { stdio: 'ignore' });
  git(baseTmp, ['config', 'user.name', 'Test User']);
  git(baseTmp, ['config', 'user.email', 'test@example.com']);
  git(baseTmp, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(baseTmp, 'a.txt'), '1\n', 'utf8');
  git(baseTmp, ['add', 'a.txt']);
  git(baseTmp, ['commit', '--no-verify', '-m', 'init']);
  git(baseTmp, ['checkout', '-b', 'feature/local']);
  writeFileSync(path.join(baseTmp, 'b.txt'), '2\n', 'utf8');
  git(baseTmp, ['add', 'b.txt']);
  git(baseTmp, ['commit', '--no-verify', '-m', 'local work']);

  const res = await mergeBranchToBase({ root: baseTmp, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, false);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.match(res.pushError ?? '', /origin/i);
  assert.equal(git(baseTmp, ['branch', '--show-current']), 'main');
});

test('mergeBranchToBase preserves local merge and reports pushError when non-force push to origin is rejected', async t => {
  const { repoDir, originDir, baseTmp } = makeRepoWithOrigin(t);
  git(repoDir, ['checkout', '-b', 'feature/diverged']);
  writeFileSync(path.join(repoDir, 'diverged.txt'), 'feature commit\n', 'utf8');
  git(repoDir, ['add', 'diverged.txt']);
  git(repoDir, ['commit', '--no-verify', '-m', 'feat: diverged']);

  // Advance origin/main from a separate clone so non-force push from repoDir is rejected
  const otherClone = path.join(baseTmp, 'other-clone');
  execFileSync('git', ['clone', originDir, otherClone], { stdio: 'ignore' });
  git(otherClone, ['config', 'user.name', 'Other User']);
  git(otherClone, ['config', 'user.email', 'other@example.com']);
  git(otherClone, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(otherClone, 'upstream.txt'), 'upstream advance\n', 'utf8');
  git(otherClone, ['add', 'upstream.txt']);
  git(otherClone, ['commit', '--no-verify', '-m', 'chore: upstream advance']);
  git(otherClone, ['push', 'origin', 'main']);

  const res = await mergeBranchToBase({ root: repoDir, baseBranch: 'main', push: true });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.pushed, false);
  assert.equal(res.checkedOutBaseBranch, true);
  assert.ok(res.mergeCommitSha);
  assert.ok(res.pushError && res.pushError.length > 0, 'expected non-empty pushError on rejected non-force push');
  assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
  assert.equal(existsSync(path.join(repoDir, 'diverged.txt')), true);
});
