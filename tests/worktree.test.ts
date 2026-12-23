import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
// On Windows rmSync can silently keep a file whose path has Cyrillic in it; tests delete files with unlinkSync.
import { openSync, ftruncateSync, writeSync, closeSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, renameSync, rmSync, unlinkSync, chmodSync, statSync, readdirSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorktree, removeWorktree, worktreesRoot } from '../src/workspace/worktree.ts';
import { bringBack } from '../src/workspace/parallel-git.ts';

/**
 * Overwrites an existing file in place. Git for Windows marks a worktree's `.git` file hidden, and opening a hidden file
 * with the `w` flag fails with EPERM; `r+` opens the existing file, so truncate and write instead.
 */
function overwriteExisting(file: string, content: string): void {
  const fd = openSync(file, 'r+');
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, content, 0, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const sandbox = realpathSync(mkdtempSync(path.join(tmpdir(), 'aif-wt-')));
// os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
process.env.HOME = process.env.USERPROFILE = path.join(sandbox, 'home');
const repo = path.join(sandbox, 'repo');
// Windows runners check out with core.autocrlf=true; the flow must work with it, so text is compared without CR.
const text = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
mkdirSync(path.join(repo, 'plugins', 'section'), { recursive: true });
writeFileSync(path.join(repo, 'plugins', 'section', 'a.txt'), 'A\n');
git('init', '-q'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

test('a section inside a larger repository gets a copy of the repository and its own subfolder', async () => {
  const made = await createWorktree({ basePath: path.join(repo, 'plugins', 'section'), name: 'plan-1' });
  assert(made.root.startsWith(worktreesRoot() + path.sep));
  // No trailing separator on any OS: git prints the prefix as `plugins/section/`.
  assert.equal(made.path, path.join(made.root, 'plugins', 'section'));
  assert.ok(!/[\\/]$/.test(made.path), made.path);
  assert.equal(text(path.join(made.path, 'a.txt')), 'A\n');
  assert.equal(made.sha, git('rev-parse', 'HEAD'));
  await assert.rejects(createWorktree({ basePath: repo, name: 'plan-1' }), /уже существует/);
  assert.deepEqual(await removeWorktree({ basePath: repo, root: made.root }), { removed: true });
  assert.equal(existsSync(made.root), false);
  assert.deepEqual(await removeWorktree({ basePath: repo, root: made.root }), { removed: true });
});

test('a repository root is copied at the requested commit; foreign folders and bad names are refused', async () => {
  const first = git('rev-parse', 'HEAD');
  writeFileSync(path.join(repo, 'b.txt'), 'B\n');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'b');
  const made = await createWorktree({ basePath: repo, name: 'plan-2', ref: first });
  assert.equal(made.path, made.root);
  assert.equal(existsSync(path.join(made.path, 'b.txt')), false);
  await removeWorktree({ basePath: repo, root: made.root });
  await assert.rejects(removeWorktree({ basePath: repo, root: repo }), /не копия AI Factory/);
  await assert.rejects(createWorktree({ basePath: repo, name: '../x' }), /Недопустимое имя/);
  await assert.rejects(createWorktree({ basePath: sandbox, name: 'plan-3' }), /не в git-репозитории/);
  await assert.rejects(createWorktree({ basePath: 'repo', name: 'plan-3' }), /абсолютный путь/);
  await assert.rejects(createWorktree({ basePath: repo, name: 'plan-3', ref: '--output=x' }), /Недопустимая ссылка/);
  await assert.rejects(removeWorktree({ basePath: repo, root: worktreesRoot() }), /не копия AI Factory/);
  await assert.rejects(removeWorktree({ basePath: repo, root: path.join(worktreesRoot(), '..', 'x') }), /не копия AI Factory/);
});

test('a copy survives a failing checkout hook cleanly, and is removed even after its base folder is renamed', async () => {
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  // A repository named `..odd`: its copies live in `..odd-<hash>`, which is still inside the copies folder.
  const odd = path.join(sandbox, '..odd');
  mkdirSync(path.join(odd, 'sec'), { recursive: true });
  writeFileSync(path.join(odd, 'sec', 'a.txt'), 'A\n');
  sh(odd, 'init', '-q'); sh(odd, 'add', '-A'); sh(odd, 'commit', '-qm', 'init');
  const hooks = path.join(sandbox, 'hooks'); mkdirSync(hooks, { recursive: true });
  writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  sh(odd, 'config', 'core.hooksPath', hooks);
  await assert.rejects(createWorktree({ basePath: path.join(odd, 'sec'), name: 'hooked' }));
  assert.equal(sh(odd, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'no copy stays registered');
  sh(odd, 'config', '--unset', 'core.hooksPath');
  const made = await createWorktree({ basePath: path.join(odd, 'sec'), name: 'hooked' });
  // A section that is not in the requested commit yet: no copy is left behind.
  const first = sh(odd, 'rev-parse', 'HEAD');
  mkdirSync(path.join(odd, 'later'));
  writeFileSync(path.join(odd, 'later', 'b.txt'), 'B\n');
  sh(odd, 'add', '-A'); sh(odd, 'commit', '-qm', 'later');
  await assert.rejects(createWorktree({ basePath: path.join(odd, 'later'), name: 'early', ref: first }), /нет в коммите/);
  assert.equal(sh(odd, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 2);
  renameSync(path.join(odd, 'sec'), path.join(odd, 'sec-renamed'));
  await removeWorktree({ basePath: path.join(odd, 'sec'), root: made.root });
  assert.equal(existsSync(made.root), false);
  sh(odd, 'add', '-A'); sh(odd, 'commit', '-qm', 'rename');
  // Two launches with one name: exactly one copy, and the losing launch does not remove the winner's.
  const results = await Promise.allSettled([1, 2].map(() => createWorktree({ basePath: path.join(odd, 'sec-renamed'), name: 'race' })));
  const won = results.filter(r => r.status === 'fulfilled') as PromiseFulfilledResult<{ root: string; path: string }>[];
  assert.equal(won.length, 1, JSON.stringify(results.map(r => r.status === "rejected" ? String(r.reason) : "ok")));
  assert.equal(existsSync(path.join(won[0].value.path, 'a.txt')), true);
  // A copy deleted without git, while its base folder was renamed, does not block the next launch with that name.
  const { removePath } = await import('../src/workspace/worktree.ts');
  await removePath(won[0].value.root);
  // Windows may finish a delete a while after rmSync returns, while a scanner or indexer still holds a handle.
  for (let i = 0; i < 300 && existsSync(won[0].value.root); i++) await new Promise(resolve => setTimeout(resolve, 100));
  const again = await createWorktree({ basePath: path.join(odd, 'sec-renamed'), name: 'race' });
  await removeWorktree({ basePath: path.join(odd, 'sec-renamed'), root: again.root });
});

test('bringing results back: a conflicting patch changes nothing and earlier results survive', async () => {
  const top = path.join(sandbox, 'apply-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(top, 'sec'), { recursive: true });
  writeFileSync(path.join(top, 'sec', 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(top, 'sec', 'b.txt'), 'b\n');
  // Same contents at the root: with diff.relative a patch made in `sec/` would name the root file instead.
  writeFileSync(path.join(top, 'a.txt'), 'one\ntwo\nthree\n');
  sh(top, 'init', '-q'); sh(top, 'config', 'diff.relative', 'true'); sh(top, 'config', 'diff.noprefix', 'true'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'sec');
  const sha = sh(top, 'rev-parse', 'HEAD');
  const [one, two] = [await createWorktree({ basePath: base, name: 'apply-1', ref: sha }), await createWorktree({ basePath: base, name: 'apply-2', ref: sha })];
  writeFileSync(path.join(one.path, 'a.txt'), 'one\nTASK1\nthree\n');
  writeFileSync(path.join(one.path, 'logo.bin'), Buffer.from([0, 255, 1, 254, 0]));
  writeFileSync(path.join(two.path, 'a.txt'), 'one\nTASK2\nthree\n');
  writeFileSync(path.join(two.path, 'b.txt'), 'b changed\n');
  writeFileSync(path.join(two.path, 'new.txt'), 'new\n');
  // A worker's real edit of an instruction file travels like any other file.
  mkdirSync(path.join(one.path, '.ai-factory', 'skill-context'), { recursive: true });
  writeFileSync(path.join(one.path, '.ai-factory', 'skill-context', 'notes.md'), 'owner text\n');
  assert.deepEqual((await bringBack({ root: base, copy: one.path })).applied, true);
  assert.equal(text(path.join(base, '.ai-factory', 'skill-context', 'notes.md')), 'owner text\n');
  assert.equal(text(path.join(base, 'a.txt')), 'one\nTASK1\nthree\n');
  assert.equal(text(path.join(top, 'a.txt')), 'one\ntwo\nthree\n', 'the root file with the same contents is untouched');
  assert.deepEqual([...readFileSync(path.join(base, 'logo.bin'))], [0, 255, 1, 254, 0]);
  const snapshot = () => [sh(top, 'status', '--porcelain=v1', '-uall'), sh(top, 'ls-files', '-s'), sh(top, 'diff', '--binary'),
    readFileSync(path.join(base, 'a.txt'), 'utf8'), readFileSync(path.join(base, 'b.txt'), 'utf8')];
  const before = snapshot();
  const refused = await bringBack({ root: base, copy: two.path });
  assert.equal(refused.applied, false);
  // A conflict, not an empty transfer; git's own text depends on its language, so it is not matched.
  assert.deepEqual([refused.empty, refused.files.length > 0, !!refused.error], [false, true, true]);
  assert.deepEqual(snapshot(), before);
  assert.equal(sh(top, 'diff', '--name-only', '--diff-filter=U'), '');
  assert.equal(existsSync(path.join(base, 'new.txt')), false);
  for (const made of [one, two]) await removeWorktree({ basePath: base, root: made.root });
  assert.equal(existsSync(one.root) || existsSync(two.root), false);
});

test('bring-back carries renames, deletions and awkward names, and refuses a folder that is not a copy', async () => {
  const top = path.join(sandbox, 'names repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(top, 'раздел'), { recursive: true });
  writeFileSync(path.join(top, 'раздел', 'old.txt'), 'old\n');
  writeFileSync(path.join(top, 'раздел', 'gone.txt'), 'gone\n');
  sh(top, 'init', '-q'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'раздел');
  const copy = await createWorktree({ basePath: base, name: 'names-1' });
  sh(copy.path, 'mv', 'old.txt', 'new name.txt');
  unlinkSync(path.join(copy.path, 'gone.txt'));
  writeFileSync(path.join(copy.path, 'todo[1].txt'), 'bracket\n');
  // `"` cannot be in a Windows file name; a `'` and Cyrillic can.
  const quoted = process.platform === 'win32' ? "it's тест.txt" : "it's \"quoted\" тест.txt";
  writeFileSync(path.join(copy.path, quoted), 'q\n');
  const result = await bringBack({ root: base, copy: copy.path });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(existsSync(path.join(base, 'old.txt')) || existsSync(path.join(base, 'gone.txt')), false);
  for (const f of ['new name.txt', 'todo[1].txt', quoted]) assert.equal(existsSync(path.join(base, f)), true, f);
  const twice = sh(top, 'status', '--porcelain');
  assert.equal((await bringBack({ root: base, copy: copy.path })).empty, true, 'a second bring-back has nothing new to bring');
  assert.equal(sh(top, 'status', '--porcelain'), twice);
  await assert.rejects(bringBack({ root: base, copy: top }), /не копия AI Factory/);
  await removeWorktree({ basePath: base, root: copy.root });
});

test('bring-back puts files back when writing fails, brings a worker\'s fix again, and a copy never refreshes the plugin blocks', async (t) => {
  const { insideWorktrees } = await import('../src/workspace/worktree.ts');
  const { readDelegation, writeDelegation, CONTEXT_PATH } = await import('../src/handoff/delegation.ts');
  const top = path.join(sandbox, 'resume repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(top, 'locked'), { recursive: true });
  writeFileSync(path.join(top, 'a.txt'), 'a\n');
  writeFileSync(path.join(top, 'locked', 'z.txt'), 'z\n');
  writeFileSync(path.join(top, 'z.txt'), 'last\n');
  writeFileSync(path.join(top, '.ai-factory.json'), '{}\n');
  sh(top, 'init', '-q'); sh(top, 'config', 'core.autocrlf', 'false'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  await writeDelegation(top, { mode: 'bb', providerId: 'codex', model: 'm', parallel: 2 });
  sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'delegation');
  const copy = await createWorktree({ basePath: top, name: 'resume-1' });
  assert.equal(insideWorktrees(copy.path), true);
  // An old block in the copy stays as it is: reading the copy's settings does not rewrite it.
  const block = path.join(copy.path, CONTEXT_PATH);
  writeFileSync(block, readFileSync(block, 'utf8').replace('bring-back --worker', 'OLD --worker'));
  await readDelegation(copy.path);
  assert.ok(readFileSync(block, 'utf8').includes('OLD --worker'));
  sh(copy.path, 'checkout', '--', CONTEXT_PATH);
  writeFileSync(path.join(copy.path, 'a.txt'), 'A\n');
  writeFileSync(path.join(copy.path, 'locked', 'z.txt'), 'Z\n');
  writeFileSync(path.join(copy.path, 'z.txt'), 'LAST\n');
  const { chmodSync } = await import('node:fs');
  if (process.platform === 'win32' || process.getuid?.() === 0) { t.diagnostic('read-only folders need a POSIX non-root user'); }
  else {
    chmodSync(path.join(top, 'locked'), 0o555);
    try {
      const stopped = await bringBack({ root: top, copy: copy.path });
      assert.equal(stopped.applied, false);
      assert.equal((stopped as { partial?: boolean }).partial, undefined, JSON.stringify(stopped));
    } finally { chmodSync(path.join(top, 'locked'), 0o755); }
    // git apply had removed or rewritten files before it failed; they are back as they were.
    assert.equal(text(path.join(top, 'a.txt')), 'a\n');
    assert.equal(text(path.join(top, 'z.txt')), 'last\n');
    assert.equal(sh(top, 'status', '--porcelain'), '');
  }
  const again = await bringBack({ root: top, copy: copy.path });
  assert.equal(again.applied, true, JSON.stringify(again));
  assert.equal(text(path.join(top, 'a.txt')), 'A\n');
  assert.equal(text(path.join(top, 'locked', 'z.txt')), 'Z\n');
  assert.equal(text(path.join(top, 'z.txt')), 'LAST\n');
  // The worker is asked to fix its work: the next bring-back carries just the fix.
  writeFileSync(path.join(copy.path, 'a.txt'), 'A fixed\n');
  const fix = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([fix.applied, fix.files], [true, ['a.txt']]);
  assert.equal(text(path.join(top, 'a.txt')), 'A fixed\n');
  assert.equal((await bringBack({ root: top, copy: copy.path })).empty, true);
  await removeWorktree({ basePath: top, root: copy.root });
});

test('a brief saved by Windows PowerShell 5.1 (UTF-16 with BOM) is read; other bytes are refused', async () => {
  const { readBrief } = await import('../src/workspace/parallel-git.ts');
  const file = path.join(sandbox, 'brief ё.md');
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Задача 2\r\n', 'utf16le')]));
  assert.equal((await readBrief({ path: file })).text, 'Задача 2\r\n');
  writeFileSync(file, Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('Задача 3')]));
  assert.equal((await readBrief({ path: file })).text, 'Задача 3');
  writeFileSync(file, Buffer.from([0xd0, 0x00, 0xff, 0x41]));
  await assert.rejects(readBrief({ path: file }), /UTF-8/);
  await assert.rejects(readBrief({ path: 'brief.md' }), /абсолютный путь/);
});

test('bring-back ignores the project diff.context setting', async () => {
  const top = path.join(sandbox, 'context repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(top, { recursive: true });
  writeFileSync(path.join(top, 'three.txt'), 'one\ntwo\nthree\n');
  sh(top, 'init', '-q'); sh(top, 'config', 'diff.context', '0'); sh(top, 'config', 'core.autocrlf', 'false'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const copy = await createWorktree({ basePath: top, name: 'context-1' });
  writeFileSync(path.join(copy.path, 'three.txt'), 'one\nTWO\nthree\n');
  const result = await bringBack({ root: top, copy: copy.path });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(text(path.join(top, 'three.txt')), 'one\nTWO\nthree\n');
  await removeWorktree({ basePath: top, root: copy.root });
});

test('removePath deletes files and folders with Cyrillic and spaces in the path, and says when it cannot', async () => {
  const { removePath } = await import('../src/workspace/worktree.ts');
  const dir = path.join(sandbox, 'удаление ё', 'раздел');
  mkdirSync(path.join(dir, 'вложенная папка'), { recursive: true });
  writeFileSync(path.join(dir, 'файл.txt'), 'x');
  writeFileSync(path.join(dir, 'вложенная папка', 'ещё.txt'), 'y');
  await removePath(path.join(dir, 'файл.txt'));
  assert.equal(existsSync(path.join(dir, 'файл.txt')), false);
  await removePath(dir);
  assert.equal(existsSync(dir), false);
  await removePath(dir); // already gone is fine
});

test('bring-back: a submodule move is refused, a renamed section still comes back, whitespace and an unwritable receipt', async () => {
  const top = path.join(sandbox, 'moves repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(path.join(top, 'sec'), { recursive: true });
  writeFileSync(path.join(top, 'sec', 'a.md'), 'line\n');
  sh(top, 'init', '-q'); sh(top, 'config', 'core.autocrlf', 'false'); sh(top, 'config', 'apply.whitespace', 'fix');
  sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'sec');
  // A Markdown hard line break (two trailing spaces) survives apply.whitespace=fix.
  const zero = await createWorktree({ basePath: base, name: 'moves-0' });
  writeFileSync(path.join(zero.path, 'a.md'), 'line  \nnext\n');
  assert.equal((await bringBack({ root: base, copy: zero.path })).applied, true);
  assert.equal(text(path.join(base, 'a.md')), 'line  \nnext\n');
  await removeWorktree({ basePath: top, root: zero.root });
  sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'break');
  // The worker renames the very folder this chat works in: refused, nothing changes.
  const one = await createWorktree({ basePath: base, name: 'moves-1' });
  renameSync(one.path, path.join(one.root, 'moved'));
  const moved = await bringBack({ root: base, copy: one.path });
  assert.equal(moved.applied, false);
  assert.match(moved.error ?? '', /переименовал или удалил папку sec\//);
  assert.equal(existsSync(path.join(base, 'a.md')), true);
  // Done by hand, as the message says: the rest of this test runs from the repository root.
  await removeWorktree({ basePath: top, root: one.root });
  renameSync(base, path.join(top, 'moved'));
  sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'moved');
  // A submodule in the worker's copy moved to another commit: refused with a reason.
  const sub = path.join(sandbox, 'moves sub');
  mkdirSync(sub, { recursive: true });
  sh(sub, 'init', '-q');
  for (const n of ['A', 'B']) { writeFileSync(path.join(sub, 'f.txt'), n); sh(sub, 'add', '-A'); sh(sub, 'commit', '-qm', n); }
  sh(top, 'submodule', 'add', '-q', sub, 'mod'); sh(top, 'commit', '-qm', 'submodule');
  const two = await createWorktree({ basePath: top, name: 'moves-2' });
  sh(two.path, 'submodule', 'update', '-q', '--init');
  sh(path.join(two.path, 'mod'), 'checkout', '-q', 'HEAD~1');
  sh(two.path, 'config', 'submodule.mod.ignore', 'all'); // hidden from a plain diff, still refused
  writeFileSync(path.join(two.path, 'moved', 'a.md'), 'also\n');
  const refused = await bringBack({ root: top, copy: two.path });
  assert.equal(refused.applied, false);
  assert.match(refused.error ?? '', /подмодуль: mod/);
  await removeWorktree({ basePath: top, root: two.root });
  // Tracked edits inside a checked-out submodule (another repository) are refused, not reported as brought back.
  const four = await createWorktree({ basePath: top, name: 'moves-4' });
  sh(four.path, 'submodule', 'update', '-q', '--init');
  writeFileSync(path.join(four.path, 'mod', 'f.txt'), 'edited inside the submodule');
  writeFileSync(path.join(four.path, 'moved', 'a.md'), 'parent edit\n');
  const inside = await bringBack({ root: top, copy: four.path });
  assert.equal(inside.applied, false);
  assert.match(inside.error ?? '', /внутри подмодуля[\s\S]*"mod\/f\.txt"/);
  assert.notEqual(text(path.join(top, 'moved', 'a.md')), 'parent edit\n', 'nothing is brought back');
  // A new file inside the submodule is a change a patch cannot carry either (a source file the parent now imports,
  // or build output): refused with the file named; once the worker's copy no longer has it, the parent edit comes back.
  writeFileSync(path.join(four.path, 'mod', 'f.txt'), 'B');
  mkdirSync(path.join(four.path, 'mod', 'dist'), { recursive: true });
  writeFileSync(path.join(four.path, 'mod', 'dist', 'index.js'), 'built');
  const added = await bringBack({ root: top, copy: four.path });
  assert.equal(added.applied, false);
  assert.match(added.error ?? '', /"mod\/dist\/index\.js"/);
  unlinkSync(path.join(four.path, 'mod', 'dist', 'index.js'));
  const back = await bringBack({ root: top, copy: four.path });
  assert.deepEqual([back.applied, back.files], [true, ['moved/a.md']]);
  assert.equal(text(path.join(top, 'moved', 'a.md')), 'parent edit\n');
  await removeWorktree({ basePath: top, root: four.root });
  sh(top, 'checkout', '-q', '--', 'moved/a.md');
  // A submodule the copy never checked out: a file the worker put in its empty folder is skipped by the parent's
  // `add -A` (the path is a gitlink), so it is refused by name instead of a transfer that leaves it behind.
  const six = await createWorktree({ basePath: top, name: 'moves-6' });
  mkdirSync(path.join(six.path, 'mod', 'gen'), { recursive: true });
  writeFileSync(path.join(six.path, 'mod', 'gen', 'generated.mjs'), 'export const x = 1;\n');
  writeFileSync(path.join(six.path, 'moved', 'a.md'), 'imports mod/gen/generated.mjs\n');
  const unchecked = await bringBack({ root: top, copy: six.path });
  assert.equal(unchecked.applied, false);
  assert.match(unchecked.error ?? '', /внутри подмодуля[\s\S]*"mod\/gen\/generated\.mjs"/);
  assert.notEqual(text(path.join(top, 'moved', 'a.md')), 'imports mod/gen/generated.mjs\n', 'nothing is brought back');
  // Build output there is refused too, even when the coordinator's submodule ignores it: no patch can carry it, and a
  // tracked file under an ignored path would otherwise be dropped silently. Once removed, the parent edit comes back.
  rmSync(path.join(six.path, 'mod', 'gen'), { recursive: true });
  const exclude = path.resolve(top, 'mod', sh(path.join(top, 'mod'), 'rev-parse', '--git-path', 'info/exclude'));
  mkdirSync(path.dirname(exclude), { recursive: true });
  writeFileSync(exclude, 'dist/\n');
  mkdirSync(path.join(six.path, 'mod', 'dist'), { recursive: true });
  writeFileSync(path.join(six.path, 'mod', 'dist', 'generated.mjs'), 'built\n');
  const built = await bringBack({ root: top, copy: six.path });
  assert.equal(built.applied, false);
  assert.match(built.error ?? '', /"mod\/dist\/generated\.mjs"/);
  rmSync(path.join(six.path, 'mod', 'dist'), { recursive: true });
  const parent = await bringBack({ root: top, copy: six.path });
  assert.deepEqual([parent.applied, parent.files], [true, ['moved/a.md']], parent.error);
  sh(top, 'checkout', '-q', '--', 'moved/a.md');
  // A folder that cannot be read refuses instead of hiding what is inside it (root reads everything; Windows has no modes).
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    mkdirSync(path.join(six.path, 'mod', 'locked'));
    writeFileSync(path.join(six.path, 'mod', 'locked', 'x.mjs'), 'x\n');
    chmodSync(path.join(six.path, 'mod', 'locked'), 0o311);
    writeFileSync(path.join(six.path, 'moved', 'a.md'), 'second edit\n');
    await assert.rejects(bringBack({ root: top, copy: six.path }), /Не удалось прочитать/);
    chmodSync(path.join(six.path, 'mod', 'locked'), 0o755);
    rmSync(path.join(six.path, 'mod', 'locked'), { recursive: true });
    assert.notEqual(text(path.join(top, 'moved', 'a.md')), 'second edit\n', 'nothing is brought back');
  }
  // The submodule folder replaced by a symlink is itself the change; nothing outside the copy is listed.
  if (process.platform !== 'win32') {
    const outside = mkdtempSync(path.join(tmpdir(), 'aif-outside-'));
    sh(outside, 'init', '-q'); // another git checkout: its files must not be reported as the worker's
    writeFileSync(path.join(outside, 'external-only.txt'), 'x');
    rmSync(path.join(six.path, 'mod'), { recursive: true });
    symlinkSync(outside, path.join(six.path, 'mod'));
    const linked = await bringBack({ root: top, copy: six.path });
    assert.equal(linked.applied, false);
    assert.match(linked.error ?? '', /внутри подмодуля[\s\S]*"mod"/);
    assert.doesNotMatch(linked.error ?? '', /external-only/);
    rmSync(outside, { recursive: true, force: true });
  }
  rmSync(exclude, { force: true });
  await removeWorktree({ basePath: top, root: six.root });
  // A nested submodule that its parent marks `ignore = all`: an edit two levels down is still found.
  const inner = path.join(sandbox, 'moves inner');
  mkdirSync(inner, { recursive: true }); sh(inner, 'init', '-q');
  writeFileSync(path.join(inner, 'g.txt'), 'G'); sh(inner, 'add', '-A'); sh(inner, 'commit', '-qm', 'G');
  sh(sub, 'submodule', 'add', '-q', inner, 'inner');
  sh(sub, 'config', '-f', '.gitmodules', 'submodule.inner.ignore', 'all'); sh(sub, 'add', '-A'); sh(sub, 'commit', '-qm', 'nested');
  sh(path.join(top, 'mod'), 'pull', '-q', 'origin', 'HEAD'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'nested submodule');
  const five = await createWorktree({ basePath: top, name: 'moves-5' });
  sh(five.path, 'submodule', 'update', '-q', '--init', '--recursive');
  writeFileSync(path.join(five.path, 'mod', 'inner', 'g.txt'), 'edited two levels down');
  writeFileSync(path.join(five.path, 'moved', 'a.md'), 'parent edit\n');
  assert.match((await bringBack({ root: top, copy: five.path })).error ?? '', /"mod\/inner\/g\.txt"/);
  await removeWorktree({ basePath: top, root: five.root });
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const { chmodSync } = await import('node:fs');
    const three = await createWorktree({ basePath: top, name: 'moves-3' });
    writeFileSync(path.join(three.path, 'moved', 'a.md'), 'changed\n');
    const mark = sh(three.path, 'rev-parse', '--path-format=absolute', '--git-path', 'aif-brought-back');
    writeFileSync(mark, ''); chmodSync(mark, 0o444);
    try { await assert.rejects(bringBack({ root: top, copy: three.path }), /недоступна для записи/); }
    finally { chmodSync(mark, 0o644); }
    assert.equal(text(path.join(top, 'moved', 'a.md')), 'line  \nnext\n', 'nothing changed before the refusal');
    await removeWorktree({ basePath: top, root: three.root });
  }
});

test('bring-back keeps the chat folder: a later move out of it is undone, a deletion next to a new file is fine', async () => {
  const top = path.join(sandbox, 'folder repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(path.join(top, 'sec'), { recursive: true });
  writeFileSync(path.join(top, 'sec', 'a.txt'), 'a\n');
  sh(top, 'init', '-q'); sh(top, 'config', 'core.autocrlf', 'false'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'sec');
  // Two workers: one adds b.txt, the other deletes a.txt. Together the folder stays, so both come back.
  const [one, two] = [await createWorktree({ basePath: base, name: 'folder-1' }), await createWorktree({ basePath: base, name: 'folder-2' })];
  writeFileSync(path.join(one.path, 'b.txt'), 'b\n');
  unlinkSync(path.join(two.path, 'a.txt'));
  assert.equal((await bringBack({ root: base, copy: one.path })).applied, true);
  assert.equal((await bringBack({ root: base, copy: two.path })).applied, true);
  assert.deepEqual([existsSync(path.join(base, 'a.txt')), existsSync(path.join(base, 'b.txt'))], [false, true]);
  // The first worker then moves b.txt out of the folder: that would empty it, so it is undone and refused.
  renameSync(path.join(one.path, 'b.txt'), path.join(one.root, 'b.txt'));
  if (process.platform !== 'win32') chmodSync(base, 0o700);
  const folder = statSync(base);
  const out = await bringBack({ root: base, copy: one.path });
  if (process.platform !== 'win32') {
    assert.equal(statSync(base).ino, folder.ino, 'the refused patch did not recreate the folder');
    assert.equal(statSync(base).mode & 0o777, 0o700);
  }
  assert.equal(out.applied, false);
  assert.match(out.error ?? '', /переименовал или удалил папку sec\//);
  assert.equal(text(path.join(base, 'b.txt')), 'b\n', 'nothing was touched');
  assert.equal(existsSync(path.join(top, 'b.txt')), false);
  // An untracked file the owner keeps in the folder keeps it alive: then the move is fine.
  writeFileSync(path.join(base, 'notes.local'), 'mine\n');
  assert.equal((await bringBack({ root: base, copy: one.path })).applied, true);
  assert.equal(existsSync(path.join(top, 'b.txt')), true);
  for (const made of [one, two]) await removeWorktree({ basePath: base, root: made.root });
});

test('bring-back keeps the chat folder: renaming its only file keeps its permissions, an empty subfolder, an untouched empty folder', async () => {
  const top = path.join(sandbox, 'keep repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(path.join(top, 'sec'), { recursive: true });
  writeFileSync(path.join(top, 'sec', 'old.txt'), 'a\n');
  writeFileSync(path.join(top, 'root.txt'), 'r\n');
  sh(top, 'init', '-q'); sh(top, 'config', 'core.autocrlf', 'false'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'sec');
  // Renaming the only file: git may make the folder again, and it gets the chat folder's permissions back.
  if (process.platform !== 'win32') chmodSync(base, 0o700);
  const one = await createWorktree({ basePath: base, name: 'keep-1' });
  renameSync(path.join(one.path, 'old.txt'), path.join(one.path, 'new.txt'));
  assert.equal((await bringBack({ root: base, copy: one.path })).applied, true);
  assert.deepEqual(readdirSync(base), ['new.txt']);
  if (process.platform !== 'win32') assert.equal(statSync(base).mode & 0o777, 0o700, 'the folder keeps its permissions');
  sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'renamed');
  // The owner has emptied the folder on disk; a worker that only edits a root file did not remove it.
  const three = await createWorktree({ basePath: base, name: 'keep-3' });
  unlinkSync(path.join(base, 'new.txt'));
  writeFileSync(path.join(three.root, 'root.txt'), 'r2\n');
  assert.equal((await bringBack({ root: base, copy: three.path })).applied, true);
  assert.equal(text(path.join(top, 'root.txt')), 'r2\n');
  sh(top, 'checkout', '--', 'sec'); sh(top, 'commit', '-qam', 'root');
  // An empty subfolder the patch does not touch keeps the folder: moving the file out is fine.
  mkdirSync(path.join(base, 'empty'));
  const two = await createWorktree({ basePath: base, name: 'keep-2' });
  renameSync(path.join(two.path, 'new.txt'), path.join(two.root, 'moved.txt'));
  assert.equal((await bringBack({ root: base, copy: two.path })).applied, true);
  assert.equal(existsSync(path.join(top, 'moved.txt')), true);
  for (const made of [one, two, three]) await removeWorktree({ basePath: base, root: made.root });
});


test('a seeded copy holds the coordinator\'s uncommitted work, and bring-back returns only the worker\'s changes', async () => {
  const top = path.join(sandbox, 'seed repo ё');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(top, 'sec'), { recursive: true });
  writeFileSync(path.join(top, 'sec', 'done.txt'), 'old\n');
  writeFileSync(path.join(top, 'sec', 'gone.txt'), 'gone\n');
  writeFileSync(path.join(top, 'sec', 'staged.txt'), 's0\n');
  writeFileSync(path.join(top, '.gitignore'), 'node_modules/\n');
  sh(top, 'init', '-q'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'sec');
  // Results of earlier tasks, never committed: an edit, a new file in a new folder, a deletion, a staged edit.
  writeFileSync(path.join(base, 'done.txt'), 'task 1\n');
  mkdirSync(path.join(base, 'новая папка'), { recursive: true });
  writeFileSync(path.join(base, 'новая папка', 'файл [1].txt'), 'new\n');
  unlinkSync(path.join(base, 'gone.txt'));
  writeFileSync(path.join(base, 'staged.txt'), 's1\n'); sh(top, 'add', 'sec/staged.txt');
  mkdirSync(path.join(base, 'node_modules'), { recursive: true });
  writeFileSync(path.join(base, 'node_modules', 'x.js'), 'ignored\n');
  const index = () => sh(top, 'ls-files', '-s');
  const before = [index(), sh(top, 'status', '--porcelain=v1', '-uall'), sh(top, 'rev-parse', 'HEAD')];
  const copy = await createWorktree({ basePath: base, name: 'seed-1', seed: true });
  assert.deepEqual([index(), sh(top, 'status', '--porcelain=v1', '-uall'), sh(top, 'rev-parse', 'HEAD')], before, 'the coordinator\'s workspace and index are untouched');
  assert.equal(text(path.join(copy.path, 'done.txt')), 'task 1\n');
  assert.equal(text(path.join(copy.path, 'новая папка', 'файл [1].txt')), 'new\n');
  assert.equal(text(path.join(copy.path, 'staged.txt')), 's1\n');
  assert.equal(existsSync(path.join(copy.path, 'gone.txt')), false);
  assert.equal(existsSync(path.join(copy.path, 'node_modules')), false, 'ignored files stay out');
  // The copy's index holds the work (staged), so what the worker stages lands on top of it.
  assert.equal(sh(copy.root, 'diff', '--name-only'), '', 'files and index of the copy agree');
  assert.equal(sh(copy.root, 'rev-parse', 'HEAD'), before[2]);
  // Nothing done by the worker: nothing comes back, the coordinator's work is not echoed.
  assert.deepEqual(await bringBack({ root: base, copy: copy.path }), { applied: false, empty: true, files: [] });
  writeFileSync(path.join(copy.path, 'done.txt'), 'task 1\ntask 2\n');
  writeFileSync(path.join(copy.path, 'worker.txt'), 'w\n');
  const back = await bringBack({ root: base, copy: copy.path });
  assert.deepEqual([back.applied, [...back.files].sort()], [true, ['sec/done.txt', 'sec/worker.txt']]);
  assert.equal(text(path.join(base, 'done.txt')), 'task 1\ntask 2\n');
  assert.equal(text(path.join(base, 'новая папка', 'файл [1].txt')), 'new\n');
  assert.equal(sh(top, 'diff', '--cached', '--name-only'), 'sec/staged.txt', 'the coordinator\'s staged edit stays staged');
  await removeWorktree({ basePath: base, root: copy.root });
});

test('a seeded copy works for a section that exists only as uncommitted files; without seed it is refused', async () => {
  const top = path.join(sandbox, 'seed-new-section');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(top, { recursive: true });
  writeFileSync(path.join(top, 'root.txt'), 'r\n');
  sh(top, 'init', '-q'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const base = path.join(top, 'fresh');
  mkdirSync(base); writeFileSync(path.join(base, 'a.txt'), 'a\n');
  await assert.rejects(createWorktree({ basePath: base, name: 'fresh-1' }), /Папки fresh\/ нет в коммите/);
  const copy = await createWorktree({ basePath: base, name: 'fresh-2', seed: true });
  assert.equal(text(path.join(copy.path, 'a.txt')), 'a\n');
  await removeWorktree({ basePath: base, root: copy.root });
});

test('review of e497ba0: an ignore rule, a force-added file, a submodule the copy never checked out', async () => {
  const top = path.join(sandbox, 'seed-review');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' }).trim();
  const lib = path.join(sandbox, 'seed-review-lib');
  mkdirSync(lib, { recursive: true }); writeFileSync(path.join(lib, 'l.txt'), 'A\n');
  sh(lib, 'init', '-q'); sh(lib, 'add', '-A'); sh(lib, 'commit', '-qm', 'A');
  writeFileSync(path.join(lib, 'l.txt'), 'B\n'); sh(lib, 'commit', '-qam', 'B');
  const libB = sh(lib, 'rev-parse', 'HEAD'); // no branch name: init.defaultBranch may be main or master
  mkdirSync(top, { recursive: true });
  writeFileSync(path.join(top, '.gitignore'), '*.env\n');
  sh(top, 'init', '-q'); sh(top, 'submodule', 'add', '-q', lib, 'lib'); sh(path.join(top, 'lib'), 'checkout', '-q', 'HEAD~1');
  sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  // Coordinator's work: an untracked file, a force-added ignored file, a submodule moved without a commit.
  writeFileSync(path.join(top, 'local.txt'), 'mine\n');
  writeFileSync(path.join(top, 'config.env'), 'KEY=1\n'); sh(top, 'add', '-f', 'config.env');
  sh(path.join(top, 'lib'), 'checkout', '-q', libB);
  const copy = await createWorktree({ basePath: top, name: 'seed-review-1', seed: true });
  assert.equal(text(path.join(copy.path, 'config.env')), 'KEY=1\n', 'a force-added file is part of the work');
  // The worker ignores the coordinator's file and adds its own: only its own file comes back.
  writeFileSync(path.join(copy.path, '.gitignore'), '*.env\nlocal.txt\n');
  writeFileSync(path.join(copy.path, 'worker.txt'), 'w\n');
  const back = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([back.error, back.applied, [...back.files].sort()], [undefined, true, ['.gitignore', 'worker.txt']]);
  assert.equal(text(path.join(top, 'local.txt')), 'mine\n', 'the coordinator\'s file survives');
  await removeWorktree({ basePath: top, root: copy.root });
});

test('review of 9f6867b, 8fa0a42 and af77a9d: a coordinator\'s case-only rename, gc between bring-backs, a lost seed is refused', async () => {
  const top = path.join(sandbox, 'seed-review-2');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(top, { recursive: true });
  writeFileSync(path.join(top, 'Hello.txt'), 'h\n');
  writeFileSync(path.join(top, 'Keep.txt'), 'k\n');
  sh(top, 'init', '-q'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  writeFileSync(path.join(top, 'previous.txt'), 'p\n');
  // A case-insensitive disk (Windows, macOS): the coordinator has staged a case-only rename.
  writeFileSync(path.join(top, 'Probe.tmp'), ''); const folds = existsSync(path.join(top, 'probe.tmp')); unlinkSync(path.join(top, 'Probe.tmp'));
  if (folds) sh(top, 'mv', 'Hello.txt', 'hello.txt');
  const copy = await createWorktree({ basePath: top, name: 'seed-review-2', seed: true });
  if (folds) assert.ok(readdirSync(copy.path).includes('hello.txt'), 'the coordinator\'s case-only rename reaches the copy');
  writeFileSync(path.join(copy.path, 'other.txt'), 'o\n');
  const back = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([back.error, back.applied, back.files], [undefined, true, ['other.txt']]);
  // A git the worker left running holds the copy's index: refused before anything changes, then a normal retry.
  writeFileSync(path.join(copy.path, 'locked.txt'), 'l\n');
  const lock = sh(copy.root, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
  writeFileSync(lock, '');
  const locked = await bringBack({ root: top, copy: copy.path });
  unlinkSync(lock);
  assert.match(locked.error ?? '', /Индекс копии исполнителя занят/);
  assert.equal(existsSync(path.join(top, 'locked.txt')), false, 'nothing changed');
  const retried = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([retried.error, retried.applied, retried.files], [undefined, true, ['locked.txt']]);
  // A refused transfer (the coordinator has the same new file) keeps the baseline: gc does not prune it, and a file the
  // worker later ignores is not deleted on retry.
  writeFileSync(path.join(copy.path, 'collision.txt'), 'w\n');
  writeFileSync(path.join(top, 'collision.txt'), 'c\n');
  const collided = await bringBack({ root: top, copy: copy.path });
  assert.equal(collided.applied, false);
  assert.deepEqual([collided.empty, collided.files.includes('collision.txt'), !!collided.error], [false, true, true]);
  unlinkSync(path.join(top, 'collision.txt'));
  writeFileSync(path.join(copy.path, '.gitignore'), 'previous.txt\n');
  sh(top, 'gc', '-q', '--prune=now');
  const afterRefusal = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([afterRefusal.error, afterRefusal.applied, [...afterRefusal.files].sort()], [undefined, true, ['.gitignore', 'collision.txt']]);
  assert.equal(text(path.join(top, 'previous.txt')), 'p\n', 'the coordinator\'s file survives the retry');
  // gc in the coordinator's folder between two bring-backs keeps the baseline of the worker's fix.
  writeFileSync(path.join(copy.path, 'other.txt'), 'o fixed\n');
  sh(top, 'gc', '-q', '--prune=now');
  const fix = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([fix.error, fix.applied, fix.files], [undefined, true, ['other.txt']]);
  assert.equal(text(path.join(top, 'other.txt')), 'o fixed\n');
  // A receipt naming a tree git no longer has: refused, the coordinator's own work is not sent back as the worker's.
  const mark = sh(copy.root, 'rev-parse', '--path-format=absolute', '--git-path', 'aif-brought-back');
  writeFileSync(mark, 'f'.repeat(40) + '\n');
  writeFileSync(path.join(copy.path, 'more.txt'), 'm\n');
  assert.match((await bringBack({ root: top, copy: copy.path })).error ?? '', /Базовое состояние копии исполнителя потеряно/);
  assert.equal(existsSync(path.join(top, 'more.txt')), false);
  await removeWorktree({ basePath: top, root: copy.root });
});


test('review of 71dce6b: a submodule below a folder — unreadable, symlinked or huge, never a silent transfer', async () => {
  const top = path.join(sandbox, 'deep-sub');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' }).trim();
  const lib = path.join(sandbox, 'deep-sub-lib');
  mkdirSync(lib, { recursive: true }); writeFileSync(path.join(lib, 'l.txt'), 'A\n');
  sh(lib, 'init', '-q'); sh(lib, 'add', '-A'); sh(lib, 'commit', '-qm', 'A');
  mkdirSync(top, { recursive: true }); writeFileSync(path.join(top, 'p.txt'), 'parent\n');
  sh(top, 'init', '-q'); sh(top, 'submodule', 'add', '-q', lib, 'deps/mod'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  const copy = await createWorktree({ basePath: top, name: 'deep-1', seed: true });
  writeFileSync(path.join(copy.path, 'p.txt'), 'parent edit\n');
  const unchanged = () => assert.equal(readFileSync(path.join(top, 'p.txt'), 'utf8'), 'parent\n', 'nothing is brought back');
  // A folder above the submodule that cannot be read refuses instead of reading as "no submodule there".
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    writeFileSync(path.join(copy.path, 'deps', 'mod', 'generated.js'), 'x\n');
    chmodSync(path.join(copy.path, 'deps'), 0o600);
    await assert.rejects(bringBack({ root: top, copy: copy.path }), /Не удалось прочитать/);
    chmodSync(path.join(copy.path, 'deps'), 0o755);
    unlinkSync(path.join(copy.path, 'deps', 'mod', 'generated.js'));
    unchanged();
  }
  // A symlink in place of a folder above the submodule is the change itself; nothing behind it is listed.
  if (process.platform !== 'win32') {
    const outside = mkdtempSync(path.join(tmpdir(), 'aif-outside-'));
    mkdirSync(path.join(outside, 'mod')); writeFileSync(path.join(outside, 'mod', 'external-only.txt'), 'x');
    renameSync(path.join(copy.path, 'deps'), path.join(copy.path, 'deps-real'));
    symlinkSync(outside, path.join(copy.path, 'deps'));
    const linked = await bringBack({ root: top, copy: copy.path });
    assert.equal(linked.applied, false);
    assert.match(linked.error ?? '', /внутри подмодуля[\s\S]*"deps"/);
    assert.doesNotMatch(linked.error ?? '', /external-only/);
    unlinkSync(path.join(copy.path, 'deps')); renameSync(path.join(copy.path, 'deps-real'), path.join(copy.path, 'deps'));
    rmSync(outside, { recursive: true, force: true });
    unchanged();
  }
  // Very many files are listed without overflowing the stack and refused by count.
  const many = path.join(copy.path, 'deps', 'mod');
  for (let i = 0; i < 130_000; i++) writeFileSync(path.join(many, `f${i}`), '');
  const huge = await bringBack({ root: top, copy: copy.path });
  assert.equal(huge.applied, false);
  assert.match(huge.error ?? '', /и ещё 129992/);
  unchanged();
  rmSync(many, { recursive: true }); mkdirSync(many);
  const back = await bringBack({ root: top, copy: copy.path });
  assert.deepEqual([back.applied, back.files], [true, ['p.txt']], back.error);
  await removeWorktree({ basePath: top, root: copy.root });
});

test('a seeded copy is refused while the coordinator has uncommitted edits inside a submodule, naming it', async () => {
  const top = path.join(sandbox, 'seed-submodule-edit');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' }).trim();
  const lib = path.join(sandbox, 'seed-submodule-edit-lib');
  mkdirSync(lib, { recursive: true }); writeFileSync(path.join(lib, 'l.txt'), 'committed\n');
  sh(lib, 'init', '-q'); sh(lib, 'add', '-A'); sh(lib, 'commit', '-qm', 'A');
  mkdirSync(top, { recursive: true });
  sh(top, 'init', '-q'); sh(top, 'submodule', 'add', '-q', lib, 'vendor/lib'); sh(top, 'commit', '-qm', 'init');
  // A clean submodule never blocks a copy.
  const clean = await createWorktree({ basePath: top, name: 'seed-submodule-clean', seed: true });
  await removeWorktree({ basePath: top, root: clean.root });
  // The worker would test the committed text, not this edit: refused, and no copy is left behind.
  writeFileSync(path.join(top, 'vendor', 'lib', 'l.txt'), 'edited by the coordinator\n');
  sh(top, 'config', 'submodule.vendor/lib.ignore', 'all'); // hidden from a plain status, still found
  await assert.rejects(createWorktree({ basePath: top, name: 'seed-submodule-edit', seed: true }), /подмодул[а-я]* vendor\/lib/);
  assert.equal(existsSync(path.join(worktreesRoot(), path.basename(path.dirname(clean.root)), 'seed-submodule-edit')), false);
  // A new file inside the submodule is such an edit too.
  sh(path.join(top, 'vendor', 'lib'), 'checkout', '-q', '--', 'l.txt');
  writeFileSync(path.join(top, 'vendor', 'lib', 'new.ts'), 'export {}\n');
  await assert.rejects(createWorktree({ basePath: top, name: 'seed-submodule-new', seed: true }), /vendor\/lib/);
  // ... even when the submodule hides untracked files from its status.
  sh(path.join(top, 'vendor', 'lib'), 'config', 'status.showUntrackedFiles', 'no');
  await assert.rejects(createWorktree({ basePath: top, name: 'seed-submodule-hidden', seed: true }), /vendor\/lib/);
  unlinkSync(path.join(top, 'vendor', 'lib', 'new.ts'));
  // A staged rename with spaces in the parent does not break the check, and the check leaves the index as it was.
  writeFileSync(path.join(top, '1 draft.md'), 'd\n'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'draft');
  sh(top, 'mv', '1 draft.md', '2 draft.md');
  const indexFile = path.join(top, '.git', 'index');
  const before = readFileSync(indexFile);
  const later = new Date(Date.now() + 5000); utimesSync(path.join(top, 'vendor', 'lib', 'l.txt'), later, later);
  const renamed = await createWorktree({ basePath: top, name: 'seed-submodule-rename', seed: true });
  assert.ok(existsSync(path.join(renamed.path, '2 draft.md')));
  assert.ok(readFileSync(indexFile).equals(before), 'the coordinator\'s index is not rewritten');
  await removeWorktree({ basePath: top, root: renamed.root });
});

test('a seeded copy is refused while a nested submodule sits on a commit its parent submodule has not committed', async () => {
  const top = path.join(sandbox, 'seed-nested-gitlink');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' }).trim();
  const inner = path.join(sandbox, 'seed-nested-gitlink-inner'), lib = path.join(sandbox, 'seed-nested-gitlink-lib');
  mkdirSync(inner, { recursive: true }); writeFileSync(path.join(inner, 'i.txt'), 'A\n');
  sh(inner, 'init', '-q'); sh(inner, 'add', '-A'); sh(inner, 'commit', '-qm', 'A');
  mkdirSync(lib, { recursive: true }); sh(lib, 'init', '-q'); sh(lib, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'inner'); sh(lib, 'commit', '-qm', 'lib');
  mkdirSync(top, { recursive: true }); sh(top, 'init', '-q'); sh(top, 'submodule', 'add', '-q', lib, 'lib'); sh(top, 'commit', '-qm', 'init');
  sh(top, 'submodule', 'update', '-q', '--init', '--recursive');
  // The coordinator moves the nested submodule to a newer commit and stages it in lib, without committing lib.
  const nested = path.join(top, 'lib', 'inner');
  writeFileSync(path.join(nested, 'i.txt'), 'B\n'); sh(nested, 'commit', '-qam', 'B');
  sh(path.join(top, 'lib'), 'add', 'inner');
  await assert.rejects(createWorktree({ basePath: top, name: 'seed-nested-staged', seed: true }), /подмодул[а-я]* lib/);
  // Unstaged, the move is the same uncommitted change.
  sh(path.join(top, 'lib'), 'reset', '-q', 'inner');
  await assert.rejects(createWorktree({ basePath: top, name: 'seed-nested-unstaged', seed: true }), /подмодул[а-я]* lib/);
});

test('a seeded copy is refused for an edit inside a just-added submodule taken back out of the index', async () => {
  const top = path.join(sandbox, 'seed-unstaged-submodule');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' }).trim();
  const lib = path.join(sandbox, 'seed-unstaged-submodule-lib');
  mkdirSync(lib, { recursive: true }); writeFileSync(path.join(lib, 'l.txt'), 'committed\n');
  sh(lib, 'init', '-q'); sh(lib, 'add', '-A'); sh(lib, 'commit', '-qm', 'A');
  mkdirSync(top, { recursive: true }); writeFileSync(path.join(top, 'a.txt'), 'a\n');
  sh(top, 'init', '-q'); sh(top, 'add', '-A'); sh(top, 'commit', '-qm', 'init');
  sh(top, 'submodule', 'add', '-q', lib, 'vendor/lib'); sh(top, 'restore', '--staged', '.');
  writeFileSync(path.join(top, 'vendor', 'lib', 'l.txt'), 'edited by the coordinator\n');
  await assert.rejects(createWorktree({ basePath: top, name: 'seed-unstaged-edit', seed: true }), /подмодул[а-я]* vendor\/lib/);
});

test('pathKey idempotency: reuses ready copy, serializes parallel attempts, recreates incomplete copy, and removes by pathKey alone', async (t) => {
  const { WORKTREE_READY } = await import('../src/workspace/worktree.ts');
  const pkRepo = path.join(sandbox, 'pathkey-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(pkRepo, 'sub'), { recursive: true });
  writeFileSync(path.join(pkRepo, 'sub', 'item.txt'), 'v1\n');
  sh(pkRepo, 'init', '-q'); sh(pkRepo, 'add', '-A'); sh(pkRepo, 'commit', '-qm', 'init');
  const base = path.join(pkRepo, 'sub');

  // 1. Parallel calls with the same pathKey serialize: first creates, second reuses without EEXIST
  const [first, second] = await Promise.all([
    createWorktree({ basePath: base, name: 'pk-same', pathKey: 'pk-serial-1' }),
    createWorktree({ basePath: base, name: 'pk-same', pathKey: 'pk-serial-1' }),
  ]);
  assert.equal(first.root, second.root);
  assert.equal(first.path, second.path);
  assert.equal(first.sha, second.sha);
  assert.equal([Boolean(first.reused), Boolean(second.reused)].filter(Boolean).length, 1);

  // Write a marker file inside the copy and call createWorktree again with the same pathKey: preserves ready copy
  writeFileSync(path.join(first.path, 'preserved.txt'), 'keep-me\n');
  const third = await createWorktree({ basePath: base, name: 'pk-same', pathKey: 'pk-serial-1' });
  assert.equal(third.reused, true);
  assert.equal(text(path.join(third.path, 'preserved.txt')), 'keep-me\n');

  // 2. Remove by pathKey alone (no basePath, no root) deletes the copy and returns { removed: true }
  assert.deepEqual(await removeWorktree({ pathKey: 'pk-serial-1' }), { removed: true });
  assert.equal(existsSync(first.root), false);
  // Idempotent second remove for missing pathKey
  assert.deepEqual(await removeWorktree({ pathKey: 'pk-serial-1' }), { removed: true });

  // 3a. A copy whose record says ready: true but whose ready marker is gone is never wiped on retry:
  // the worker's uncommitted files survive and the retry reports the contradiction instead.
  const { createHash } = await import('node:crypto');
  const interrupted = await createWorktree({ basePath: base, name: 'pk-interrupted', pathKey: 'pk-interrupted-1' });
  writeFileSync(path.join(interrupted.path, 'stale.txt'), 'stale\n');
  const readyMarkerPath = sh(interrupted.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
  unlinkSync(readyMarkerPath);
  await assert.rejects(
    createWorktree({ basePath: base, name: 'pk-interrupted', pathKey: 'pk-interrupted-1' }),
    /записана как готовая, но метки готовности нет/,
  );
  assert.equal(text(path.join(interrupted.path, 'stale.txt')), 'stale\n', 'uncommitted file survives the refused retry');
  await assert.rejects(
    createWorktree({ basePath: base, name: 'pk-interrupted', pathKey: 'pk-interrupted-1' }),
    /записана как готовая, но метки готовности нет/,
  );
  assert.equal(text(path.join(interrupted.path, 'stale.txt')), 'stale\n', 'uncommitted file survives a second retry');

  // 3b. Only a record that still says ready: false (an attempt that never completed) is wiped and recreated.
  const interruptedRecordFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update('pk-interrupted-1').digest('hex')}.json`);
  const interruptedRecord = JSON.parse(readFileSync(interruptedRecordFile, 'utf8')) as Record<string, unknown>;
  assert.equal(interruptedRecord.ready, true);
  writeFileSync(interruptedRecordFile, JSON.stringify({ ...interruptedRecord, ready: false }), 'utf8');
  const recreated = await createWorktree({ basePath: base, name: 'pk-interrupted', pathKey: 'pk-interrupted-1' });
  assert.equal(Boolean(recreated.reused), false);
  assert.equal(existsSync(path.join(recreated.path, 'stale.txt')), false);
  assert.equal(text(path.join(recreated.path, 'item.txt')), 'v1\n');

  // 4. Legacy { basePath, root } removal remains compatible even for copies created with pathKey
  assert.deepEqual(await removeWorktree({ basePath: base, root: recreated.root }), { removed: true });
  assert.equal(existsSync(recreated.root), false);

  // 5. Real filesystem deletion error is never swallowed
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const lockedCopy = await createWorktree({ basePath: base, name: 'pk-locked', pathKey: 'pk-locked-1' });
    const lockDir = path.join(lockedCopy.root, 'locked-dir');
    mkdirSync(lockDir);
    writeFileSync(path.join(lockDir, 'cant-delete.txt'), 'x');
    chmodSync(lockDir, 0o555);
    chmodSync(lockedCopy.root, 0o555);
    try {
      await assert.rejects(removeWorktree({ pathKey: 'pk-locked-1' }));
    } finally {
      chmodSync(lockedCopy.root, 0o755);
      chmodSync(lockDir, 0o755);
      await removeWorktree({ pathKey: 'pk-locked-1' });
    }
  } else {
    t.diagnostic('read-only deletion error check skipped on Windows/root');
  }
});

test('pathKey isolation, dot-name rejection, ownership boundary, and strict ENOENT record handling', async (t) => {
  const { createHash } = await import('node:crypto');
  const { WORKTREE_READY, WORKTREE_OWNER } = await import('../src/workspace/worktree.ts');
  const isoRepo = path.join(sandbox, 'iso-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(isoRepo, 'sub'), { recursive: true });
  writeFileSync(path.join(isoRepo, 'sub', 'a.txt'), 'A\n');
  sh(isoRepo, 'init', '-q'); sh(isoRepo, 'add', '-A'); sh(isoRepo, 'commit', '-qm', 'init');
  const base = path.join(isoRepo, 'sub');

  // 1. `.` and `..` names are rejected; removeWorktree rejects repo dir, nested subdirs, .path-keys, and symlinks
  await assert.rejects(createWorktree({ basePath: base, name: '.' }), /Недопустимое имя/);
  await assert.rejects(createWorktree({ basePath: base, name: '..' }), /Недопустимое имя/);
  await assert.rejects(createWorktree({ basePath: base, name: '.', pathKey: 'pk-dot' }), /Недопустимое имя/);
  await assert.rejects(createWorktree({ basePath: base, name: '..', pathKey: 'pk-dotdot' }), /Недопустимое имя/);

  // 2. Two distinct pathKeys with the exact same `name` get separate directories and never interfere
  const [copyA, copyB] = await Promise.all([
    createWorktree({ basePath: base, name: 'shared-name', pathKey: 'pk-iso-a' }),
    createWorktree({ basePath: base, name: 'shared-name', pathKey: 'pk-iso-b' }),
  ]);
  assert.notEqual(copyA.root, copyB.root);
  assert.equal(path.dirname(copyA.root), path.dirname(copyB.root));
  writeFileSync(path.join(copyA.path, 'owner.txt'), 'A\n');
  writeFileSync(path.join(copyB.path, 'owner.txt'), 'B\n');

  // Direct-child boundary checks: repo parent dir, nested subdirs, .path-keys, and symlinks are refused
  await assert.rejects(removeWorktree({ basePath: base, root: path.dirname(copyA.root) }), /не копия AI Factory/);
  await assert.rejects(removeWorktree({ basePath: base, root: copyA.path }), /не копия AI Factory/);
  const pkHashA = createHash('sha256').update('pk-iso-a').digest('hex');
  const pkFileA = path.join(worktreesRoot(), '.path-keys', `${pkHashA}.json`);
  await assert.rejects(removeWorktree({ basePath: base, root: pkFileA }), /не копия AI Factory/);

  if (process.platform !== 'win32') {
    const linkTarget = mkdtempSync(path.join(sandbox, 'sym-target-'));
    const symWorktree = path.join(path.dirname(copyA.root), 'sym-wt');
    symlinkSync(linkTarget, symWorktree);
    await assert.rejects(removeWorktree({ basePath: base, root: symWorktree }), /не копия AI Factory/);
    assert.equal(existsSync(linkTarget), true);
    unlinkSync(symWorktree);
    rmSync(linkTarget, { recursive: true, force: true });
  }

  // 3. Passed `root` must not bypass `pathKey` ownership check on remove
  await assert.rejects(
    removeWorktree({ basePath: base, pathKey: 'pk-iso-a', root: copyB.root }),
    /не принадлежит pathKey/,
  );
  assert.equal(existsSync(copyB.root), true);
  assert.equal(text(path.join(copyB.path, 'owner.txt')), 'B\n');

  // Remove copyA, then simulate a late retry passing copyB.root under pk-iso-a: copyB and its record survive untouched
  assert.deepEqual(await removeWorktree({ basePath: base, pathKey: 'pk-iso-a', root: copyA.root }), { removed: true });
  assert.equal(existsSync(copyA.root), false);
  assert.equal(existsSync(pkFileA), false);

  await assert.rejects(
    removeWorktree({ basePath: base, pathKey: 'pk-iso-a', root: copyB.root }),
    /принадлежит другому pathKey/,
  );
  assert.equal(existsSync(copyB.root), true);
  const pkHashB = createHash('sha256').update('pk-iso-b').digest('hex');
  const pkFileB = path.join(worktreesRoot(), '.path-keys', `${pkHashB}.json`);
  assert.equal(existsSync(pkFileB), true);
  const reusedB = await createWorktree({ basePath: base, name: 'shared-name', pathKey: 'pk-iso-b' });
  assert.equal(reusedB.reused, true);
  assert.equal(text(path.join(reusedB.path, 'owner.txt')), 'B\n');

  // Unowned directory at expected pathKey root without matching marker is neither deleted on remove nor clobbered on create
  const pkUnownedHash = createHash('sha256').update('pk-unowned').digest('hex').slice(0, 12);
  const unownedDir = path.join(path.dirname(copyB.root), `unowned-${pkUnownedHash}`);
  mkdirSync(unownedDir, { recursive: true });
  writeFileSync(path.join(unownedDir, 'precious.txt'), 'keep\n');
  await assert.rejects(
    removeWorktree({ basePath: base, pathKey: 'pk-unowned', root: unownedDir }),
    /Не удалось подтвердить принадлежность/,
  );
  assert.equal(text(path.join(unownedDir, 'precious.txt')), 'keep\n');
  await assert.rejects(createWorktree({ basePath: base, name: 'unowned', pathKey: 'pk-unowned' }), /уже существует/);
  assert.equal(text(path.join(unownedDir, 'precious.txt')), 'keep\n');
  rmSync(unownedDir, { recursive: true, force: true });

  // Foreign marker inside copyB prevents pk-iso-b from reusing or deleting it if tampered
  const readyPathB = sh(copyB.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
  const ownerPathB = sh(copyB.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_OWNER);
  writeFileSync(readyPathB, 'pk-foreign\n');
  writeFileSync(ownerPathB, 'pk-foreign\n');
  await assert.rejects(createWorktree({ basePath: base, name: 'shared-name', pathKey: 'pk-iso-b' }), /принадлежит другому pathKey/);
  await assert.rejects(
    removeWorktree({ basePath: base, pathKey: 'pk-iso-b', root: copyB.root }),
    /принадлежит другому pathKey/,
  );
  assert.equal(existsSync(copyB.root), true, 'foreign marker leaves directory untouched');
  writeFileSync(readyPathB, 'pk-iso-b\n');
  writeFileSync(ownerPathB, 'pk-iso-b\n');
  await removeWorktree({ basePath: base, pathKey: 'pk-iso-b' });
  assert.equal(existsSync(copyB.root), false);

  // 4. Corrupted JSON or permission error in .path-keys throws an error instead of returning { removed: true }
  const copyCorrupt = await createWorktree({ basePath: base, name: 'corrupt-rec', pathKey: 'pk-corrupt' });
  const pkFileCorrupt = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update('pk-corrupt').digest('hex')}.json`);
  const savedRecord = readFileSync(pkFileCorrupt, 'utf8');
  writeFileSync(pkFileCorrupt, '{not-valid-json', 'utf8');
  await assert.rejects(removeWorktree({ pathKey: 'pk-corrupt' }), /Повреждённая запись pathKey/);
  await assert.rejects(createWorktree({ basePath: base, name: 'corrupt-rec', pathKey: 'pk-corrupt' }), /Повреждённая запись pathKey/);
  assert.equal(existsSync(copyCorrupt.root), true);

  writeFileSync(pkFileCorrupt, JSON.stringify({ pathKey: 'wrong-key', root: copyCorrupt.root, basePath: base, path: copyCorrupt.path, sha: copyCorrupt.sha, ready: true }), 'utf8');
  await assert.rejects(removeWorktree({ pathKey: 'pk-corrupt' }), /Повреждённая запись pathKey/);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    writeFileSync(pkFileCorrupt, savedRecord, 'utf8');
    chmodSync(pkFileCorrupt, 0o000);
    try {
      await assert.rejects(removeWorktree({ pathKey: 'pk-corrupt' }), /EACCES|permission/i);
      assert.equal(existsSync(copyCorrupt.root), true);
    } finally {
      chmodSync(pkFileCorrupt, 0o644);
    }
  } else {
    t.diagnostic('unreadable pathKey EACCES check skipped on Windows/root');
  }

  writeFileSync(pkFileCorrupt, savedRecord, 'utf8');
  await removeWorktree({ pathKey: 'pk-corrupt' });
  assert.equal(existsSync(copyCorrupt.root), false);
});

test('rework safeguards: moved branch ref reuse, pre-git ownership persistence, legacy removal with pathKey, worker path verification, and git rev-parse error handling', async () => {
  const { createHash } = await import('node:crypto');
  const { WORKTREE_OWNER, WORKTREE_READY } = await import('../src/workspace/worktree.ts');
  const rwRepo = path.join(sandbox, 'rework-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(rwRepo, 'sub'), { recursive: true });
  writeFileSync(path.join(rwRepo, 'sub', 'a.txt'), 'v1\n');
  sh(rwRepo, 'init', '-q'); sh(rwRepo, 'add', '-A'); sh(rwRepo, 'commit', '-qm', 'c1');
  const branchName = sh(rwRepo, 'rev-parse', '--abbrev-ref', 'HEAD');
  const sha1 = sh(rwRepo, 'rev-parse', 'HEAD');
  const base = path.join(rwRepo, 'sub');

  // 1. Ready copy with branch ref is preserved and returns saved sha even after branch moves; incompatible params fail without deleting
  const pkBranch = 'pk-branch-move';
  const readyCopy = await createWorktree({ basePath: base, name: 'branch-wt', ref: branchName, pathKey: pkBranch });
  assert.equal(readyCopy.sha, sha1);
  writeFileSync(path.join(readyCopy.path, 'worker-wip.txt'), 'unsaved-work\n');
  writeFileSync(path.join(base, 'a.txt'), 'v2\n');
  sh(rwRepo, 'add', '-A'); sh(rwRepo, 'commit', '-qm', 'c2');
  const sha2 = sh(rwRepo, 'rev-parse', 'HEAD');
  assert.notEqual(sha1, sha2);

  const reusedMoved = await createWorktree({ basePath: base, name: 'branch-wt', ref: branchName, pathKey: pkBranch });
  assert.equal(reusedMoved.reused, true);
  assert.equal(reusedMoved.sha, sha1);
  assert.equal(text(path.join(reusedMoved.path, 'worker-wip.txt')), 'unsaved-work\n');

  await assert.rejects(createWorktree({ basePath: base, name: 'branch-wt', ref: sha2, pathKey: pkBranch }), /не совпадают/);
  await assert.rejects(createWorktree({ basePath: base, name: 'other-wt', ref: branchName, pathKey: pkBranch }), /не совпадают/);
  await assert.rejects(createWorktree({ basePath: rwRepo, name: 'branch-wt', ref: branchName, pathKey: pkBranch }), /не совпадают/);
  assert.equal(existsSync(readyCopy.root), true);
  assert.equal(text(path.join(readyCopy.path, 'worker-wip.txt')), 'unsaved-work\n');

  // 2. Worker path validation: corrupted existing.path or symlink escape fails without deleting the ready copy
  const pkFileBranch = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkBranch).digest('hex')}.json`);
  const originalBranchRecord = readFileSync(pkFileBranch, 'utf8');
  const parsedBranchRecord = JSON.parse(originalBranchRecord) as Record<string, unknown>;
  writeFileSync(pkFileBranch, JSON.stringify({ ...parsedBranchRecord, path: base }), 'utf8');
  await assert.rejects(createWorktree({ basePath: base, name: 'branch-wt', ref: branchName, pathKey: pkBranch }), /не совпадает с ожидаемым путём/);
  assert.equal(existsSync(readyCopy.root), true);
  writeFileSync(pkFileBranch, originalBranchRecord, 'utf8');

  if (process.platform !== 'win32') {
    const escapedTarget = mkdtempSync(path.join(sandbox, 'escape-target-'));
    const backupSub = path.join(readyCopy.root, 'sub-backup');
    renameSync(readyCopy.path, backupSub);
    symlinkSync(escapedTarget, readyCopy.path);
    await assert.rejects(createWorktree({ basePath: base, name: 'branch-wt', ref: branchName, pathKey: pkBranch }), /выходит за пределы копии|не совпадает/);
    assert.equal(existsSync(readyCopy.root), true);
    unlinkSync(readyCopy.path);
    renameSync(backupSub, readyCopy.path);
    rmSync(escapedTarget, { recursive: true, force: true });
  }

  // 3. readGitMarker failure (corrupt .git pointer) preserves record and directory and rejects removeWorktree
  const gitFileInCopy = path.join(readyCopy.root, '.git');
  const savedGitPointer = readFileSync(gitFileInCopy, 'utf8');
  overwriteExisting(gitFileInCopy, 'gitdir: /nonexistent-bb-git-dir\n');
  await assert.rejects(removeWorktree({ pathKey: pkBranch }));
  assert.equal(existsSync(readyCopy.root), true);
  assert.equal(existsSync(pkFileBranch), true);
  overwriteExisting(gitFileInCopy, savedGitPointer);
  assert.deepEqual(await removeWorktree({ pathKey: pkBranch }), { removed: true });
  assert.equal(existsSync(readyCopy.root), false);

  // 4. Ownership confirmation is persisted BEFORE git worktree add; crash between git worktree add and WORKTREE_OWNER recovers & cleans
  const pkPreGit = 'pk-pre-git';
  const pkFilePreGit = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkPreGit).digest('hex')}.json`);
  if (process.platform !== 'win32') {
    const hooksDir = path.join(sandbox, 'pre-git-hooks');
    mkdirSync(hooksDir, { recursive: true });
    const hookSawRecord = path.join(sandbox, 'hook-saw-record.txt');
    writeFileSync(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\nif [ -f "${pkFilePreGit}" ]; then echo yes > "${hookSawRecord}"; else echo no > "${hookSawRecord}"; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    sh(rwRepo, 'config', 'core.hooksPath', hooksDir);
    const preGitCopy = await createWorktree({ basePath: base, name: 'pre-git-wt', pathKey: pkPreGit });
    sh(rwRepo, 'config', '--unset', 'core.hooksPath');
    assert.equal(text(hookSawRecord), 'yes\n', 'pathKey record exists before git worktree add runs');
    assert.equal(existsSync(preGitCopy.path), true);
  } else {
    await createWorktree({ basePath: base, name: 'pre-git-wt', pathKey: pkPreGit });
  }
  const preGitCopyRoot = JSON.parse(readFileSync(pkFilePreGit, 'utf8')).root as string;

  // Simulate crash right after git worktree add and before writing WORKTREE_OWNER / WORKTREE_READY
  const ownerPreGit = sh(preGitCopyRoot, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_OWNER);
  const readyPreGit = sh(preGitCopyRoot, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
  unlinkSync(ownerPreGit);
  unlinkSync(readyPreGit);
  const preGitRec = JSON.parse(readFileSync(pkFilePreGit, 'utf8')) as Record<string, unknown>;
  writeFileSync(pkFilePreGit, JSON.stringify({ ...preGitRec, ready: false }), 'utf8');

  // Retry createWorktree recovers cleanly
  const recovered = await createWorktree({ basePath: base, name: 'pre-git-wt', pathKey: pkPreGit });
  assert.equal(Boolean(recovered.reused), false);
  assert.equal(existsSync(recovered.path), true);

  // Simulate the exact same post-git / pre-owner crash again, then verify removeWorktree removes directory AND git registration
  const ownerPreGit2 = sh(recovered.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_OWNER);
  const readyPreGit2 = sh(recovered.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
  unlinkSync(ownerPreGit2);
  unlinkSync(readyPreGit2);
  const preGitRec2 = JSON.parse(readFileSync(pkFilePreGit, 'utf8')) as Record<string, unknown>;
  writeFileSync(pkFilePreGit, JSON.stringify({ ...preGitRec2, ready: false }), 'utf8');

  assert.deepEqual(await removeWorktree({ pathKey: pkPreGit }), { removed: true });
  assert.equal(existsSync(recovered.root), false);
  assert.equal(existsSync(pkFilePreGit), false);
  assert.equal(sh(rwRepo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1);

  // 5. Legacy pre-0.51 copy (no pathKey record, no markers) is confirmed by { basePath, root } + git registration even when pathKey is passed
  const legacyCopy = await createWorktree({ basePath: base, name: 'legacy-wt' });
  const legacyReady = sh(legacyCopy.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
  unlinkSync(legacyReady);
  await assert.rejects(
    removeWorktree({ basePath: repo, root: legacyCopy.root, pathKey: 'pk-wrong-repo' }),
    /не копия AI Factory/,
  );
  assert.equal(existsSync(legacyCopy.root), true);
  assert.deepEqual(await removeWorktree({ basePath: base, root: legacyCopy.root, pathKey: 'pk-legacy-cleanup' }), { removed: true });
  assert.equal(existsSync(legacyCopy.root), false);
  assert.equal(sh(rwRepo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1);
});

test('review round 3 regressions: git lock preserves files, discard surfaces errors & retains pathKey, reservation proof, deleted branch reuse, and markerless ownership refusal', async (t) => {
  const { createHash } = await import('node:crypto');
  const { WORKTREE_RESERVE_OWNER } = await import('../src/workspace/worktree.ts');
  const r3Repo = path.join(sandbox, 'review-r3-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(r3Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r3Repo, 'sub', 'a.txt'), 'v1\n');
  sh(r3Repo, 'init', '-q'); sh(r3Repo, 'add', '-A'); sh(r3Repo, 'commit', '-qm', 'c1');
  const base = path.join(r3Repo, 'sub');

  // 1. [614cae1f7483] Locked worktree: Git refuses removal BEFORE deleting any uncommitted files or registration
  const lockedCopy = await createWorktree({ basePath: base, name: 'locked-wt', pathKey: 'pk-git-locked' });
  const wipFile = path.join(lockedCopy.path, 'uncommitted-wip.txt');
  writeFileSync(wipFile, 'must-survive\n');
  sh(r3Repo, 'worktree', 'lock', '--reason', 'active worker', lockedCopy.root);
  await assert.rejects(removeWorktree({ pathKey: 'pk-git-locked' }));
  await assert.rejects(removeWorktree({ basePath: base, root: lockedCopy.root }));
  assert.equal(text(wipFile), 'must-survive\n', 'uncommitted file remains intact when Git refuses removal');
  assert.equal(
    sh(r3Repo, 'worktree', 'list', '--porcelain').split('\n').some(l => l.startsWith('worktree ') && l.endsWith(path.basename(lockedCopy.root))),
    true,
    'locked worktree stays registered in Git',
  );
  sh(r3Repo, 'worktree', 'unlock', lockedCopy.root);
  assert.deepEqual(await removeWorktree({ pathKey: 'pk-git-locked' }), { removed: true });
  assert.equal(existsSync(lockedCopy.root), false);

  // 2. [0de1cc415fa1] Ready worktree retry works even after source branch is renamed or deleted
  sh(r3Repo, 'checkout', '-qb', 'ephemeral-branch');
  writeFileSync(path.join(base, 'a.txt'), 'branch-commit\n');
  sh(r3Repo, 'add', '-A'); sh(r3Repo, 'commit', '-qm', 'c-branch');
  const branchSha = sh(r3Repo, 'rev-parse', 'HEAD');
  sh(r3Repo, 'checkout', '-q', '-');
  const pkDeletedBranch = 'pk-deleted-branch';
  const branchCopy = await createWorktree({ basePath: base, name: 'del-branch-wt', ref: 'ephemeral-branch', pathKey: pkDeletedBranch });
  assert.equal(branchCopy.sha, branchSha);
  writeFileSync(path.join(branchCopy.path, 'local-edit.txt'), 'keep\n');
  sh(r3Repo, 'branch', '-D', 'ephemeral-branch');
  const retriedAfterDelete = await createWorktree({ basePath: base, name: 'del-branch-wt', ref: 'ephemeral-branch', pathKey: pkDeletedBranch });
  assert.equal(retriedAfterDelete.reused, true);
  assert.equal(retriedAfterDelete.sha, branchSha);
  assert.equal(text(path.join(retriedAfterDelete.path, 'local-edit.txt')), 'keep\n');
  await assert.rejects(createWorktree({ basePath: base, name: 'del-branch-wt', ref: 'HEAD', pathKey: pkDeletedBranch }), /не совпадают/);
  await removeWorktree({ pathKey: pkDeletedBranch });

  // 3. [01ba6527c9d6] Directory reservation with durable ownership proof: requires saved dirIdentity; markers alone are never sufficient
  const pkRes = 'pk-reserve-proof';
  const pkResHash = createHash('sha256').update(pkRes).digest('hex');
  const pkResFile = path.join(worktreesRoot(), '.path-keys', `${pkResHash}.json`);
  const resSuffix = pkResHash.slice(0, 12);
  const tempCopy = await createWorktree({ basePath: base, name: 'res-wt', pathKey: pkRes });
  const resRoot = tempCopy.root;
  const resRecord = JSON.parse(readFileSync(pkResFile, 'utf8')) as Record<string, unknown>;
  await removeWorktree({ pathKey: pkRes });
  // Case 3a: reservation directory + record WITHOUT dirIdentity refuses cleanup; WITH matching dirIdentity cleans up cleanly
  mkdirSync(resRoot, { recursive: true });
  writeFileSync(path.join(resRoot, WORKTREE_RESERVE_OWNER), `${pkRes}\n`, 'utf8');
  mkdirSync(path.dirname(pkResFile), { recursive: true });
  const { dirIdentity: _prevDirId, ...preDirRecord } = resRecord;
  writeFileSync(pkResFile, JSON.stringify({ ...preDirRecord, ready: false }), 'utf8');
  await assert.rejects(removeWorktree({ pathKey: pkRes }), /Не удалось подтвердить принадлежность/);
  assert.equal(existsSync(resRoot), true);
  const resStat = statSync(resRoot, { bigint: true });
  writeFileSync(
    pkResFile,
    JSON.stringify({
      ...preDirRecord,
      ready: false,
      dirIdentity: {
        dev: resStat.dev.toString(),
        ino: resStat.ino.toString(),
        ...(resStat.birthtimeNs > 0n ? { birthtimeNs: resStat.birthtimeNs.toString() } : {}),
      },
    }),
    'utf8',
  );
  assert.deepEqual(await removeWorktree({ pathKey: pkRes }), { removed: true });
  assert.equal(existsSync(resRoot), false);
  assert.equal(existsSync(pkResFile), false);
  // Case 3b: reservation directory with WORKTREE_RESERVE_OWNER but NO pathKey record refuses createWorktree and leaves dir intact
  assert.ok(resRoot.endsWith(`res-wt-${resSuffix}`));
  mkdirSync(resRoot, { recursive: true });
  writeFileSync(path.join(resRoot, WORKTREE_RESERVE_OWNER), `${pkRes}\n`, 'utf8');
  await assert.rejects(createWorktree({ basePath: base, name: 'res-wt', pathKey: pkRes }), /нет записи pathKey с идентификатором каталога/);
  assert.equal(existsSync(pkResFile), false);
  assert.equal(text(path.join(resRoot, WORKTREE_RESERVE_OWNER)), `${pkRes}\n`);
  rmSync(resRoot, { recursive: true, force: true });

  // 4. [7b465b6dacee] Saved record alone never permits deleting an unowned replacement directory (ready or interrupted)
  const pkReplaced = 'pk-replaced-dir';
  const pkReplacedFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkReplaced).digest('hex')}.json`);
  const originalCopy = await createWorktree({ basePath: base, name: 'replaced-wt', pathKey: pkReplaced });
  const savedReadyRecord = readFileSync(pkReplacedFile, 'utf8');
  const movedAside = path.join(sandbox, 'moved-aside-wt');
  renameSync(originalCopy.root, movedAside);
  mkdirSync(originalCopy.root, { recursive: true });
  writeFileSync(path.join(originalCopy.root, 'foreign-user-file.txt'), 'do-not-delete\n');
  // Ready record with missing markers: refuse both removeWorktree and createWorktree
  await assert.rejects(removeWorktree({ pathKey: pkReplaced }), /Не удалось подтвердить принадлежность/);
  await assert.rejects(createWorktree({ basePath: base, name: 'replaced-wt', pathKey: pkReplaced }), /записана как готовая, но метки готовности нет/);
  assert.equal(text(path.join(originalCopy.root, 'foreign-user-file.txt')), 'do-not-delete\n');
  // Interrupted record (ready: false) with non-empty foreign folder: refuse both removeWorktree and createWorktree
  const parsedReadyRecord = JSON.parse(savedReadyRecord) as Record<string, unknown>;
  writeFileSync(pkReplacedFile, JSON.stringify({ ...parsedReadyRecord, ready: false }), 'utf8');
  await assert.rejects(removeWorktree({ pathKey: pkReplaced }), /Не удалось подтвердить принадлежность/);
  await assert.rejects(createWorktree({ basePath: base, name: 'replaced-wt', pathKey: pkReplaced }), /уже существует/);
  assert.equal(text(path.join(originalCopy.root, 'foreign-user-file.txt')), 'do-not-delete\n');
  // Restore original copy to clean up git registration properly
  rmSync(originalCopy.root, { recursive: true, force: true });
  renameSync(movedAside, originalCopy.root);
  writeFileSync(pkReplacedFile, savedReadyRecord, 'utf8');
  await removeWorktree({ pathKey: pkReplaced });

  // 5. [9d97d7d68f57] discard surfaces cleanup errors and retains pathKey record for retry
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const pkDiscard = 'pk-discard-fail';
    const pkDiscardHash = createHash('sha256').update(pkDiscard).digest('hex');
    const pkDiscardFile = path.join(worktreesRoot(), '.path-keys', `${pkDiscardHash}.json`);
    const hooksDir = path.join(sandbox, 'discard-fail-hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(
      path.join(hooksDir, 'post-checkout'),
      '#!/bin/sh\nmkdir -p stuck-dir\necho x > stuck-dir/f.txt\nchmod 555 stuck-dir\nchmod 555 .\nexit 1\n',
      { mode: 0o755 },
    );
    sh(r3Repo, 'config', 'core.hooksPath', hooksDir);
    try {
      await assert.rejects(
        createWorktree({ basePath: base, name: 'discard-wt', pathKey: pkDiscard }),
        /не удалось очистить/,
      );
    } finally {
      sh(r3Repo, 'config', '--unset', 'core.hooksPath');
    }
    assert.equal(existsSync(pkDiscardFile), true, 'pathKey record stays on disk when discard fails');
    const retained = JSON.parse(readFileSync(pkDiscardFile, 'utf8')) as { root: string; ready: boolean };
    assert.equal(retained.ready, false);
    assert.equal(existsSync(retained.root), true);
    chmodSync(retained.root, 0o755);
    chmodSync(path.join(retained.root, 'stuck-dir'), 0o755);
    assert.deepEqual(await removeWorktree({ pathKey: pkDiscard }), { removed: true });
    assert.equal(existsSync(retained.root), false);
    assert.equal(existsSync(pkDiscardFile), false);
    assert.equal(sh(r3Repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1);
  } else {
    t.diagnostic('discard cleanup failure check skipped on Windows/root');
  }
});

test('review round 4 regressions: legacy registration check, blank pathKey rejection, dirIdentity proof, symlink-safe discard, and repo .aif-worktree-owner file', async (t) => {
  const { createHash } = await import('node:crypto');
  const { lstatSync } = await import('node:fs');
  const { hostContract } = await import('../src/contract.ts');
  const { WORKTREE_RESERVE_OWNER } = await import('../src/workspace/worktree.ts');
  const r4Repo = path.join(sandbox, 'review-r4-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(r4Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r4Repo, 'sub', 'a.txt'), 'v1\n');
  // 1. [303fd131364c] Tracked .aif-worktree-owner file in source repo (foreign content + >1024 bytes) does not block reuse or removal
  writeFileSync(path.join(r4Repo, WORKTREE_RESERVE_OWNER), `foreign-owner-${'x'.repeat(2048)}\n`);
  sh(r4Repo, 'init', '-q'); sh(r4Repo, 'add', '-A'); sh(r4Repo, 'commit', '-qm', 'c1');
  const base = path.join(r4Repo, 'sub');

  const pkRepoOwnerFile = 'pk-repo-has-reserve-file';
  const createdWithRepoFile = await createWorktree({ basePath: base, name: 'owner-file-wt', pathKey: pkRepoOwnerFile });
  assert.equal(existsSync(path.join(createdWithRepoFile.root, WORKTREE_RESERVE_OWNER)), true);
  writeFileSync(path.join(createdWithRepoFile.path, 'wip.txt'), 'keep\n');
  const reusedWithRepoFile = await createWorktree({ basePath: base, name: 'owner-file-wt', pathKey: pkRepoOwnerFile });
  assert.equal(reusedWithRepoFile.reused, true);
  assert.equal(text(path.join(reusedWithRepoFile.path, 'wip.txt')), 'keep\n');
  assert.deepEqual(await removeWorktree({ pathKey: pkRepoOwnerFile }), { removed: true });
  assert.equal(existsSync(createdWithRepoFile.root), false);

  // 2. [acdc403b1194] Blank/whitespace pathKey is rejected instead of falling back to legacy removal
  const tmpCopyForBlank = await createWorktree({ basePath: base, name: 'blank-pk-wt', pathKey: 'pk-blank-setup' });
  const blankTargetRoot = tmpCopyForBlank.root;
  await removeWorktree({ pathKey: 'pk-blank-setup' });
  const standaloneRepo = path.join(path.dirname(blankTargetRoot), 'standalone-wt');
  mkdirSync(standaloneRepo, { recursive: true });
  writeFileSync(path.join(standaloneRepo, 'uncommitted.txt'), 'must-not-be-deleted\n');
  sh(standaloneRepo, 'init', '-q'); sh(standaloneRepo, 'add', 'uncommitted.txt'); sh(standaloneRepo, 'commit', '-qm', 'init');
  writeFileSync(path.join(standaloneRepo, 'uncommitted.txt'), 'dirty-wip\n');

  await assert.rejects(removeWorktree({ pathKey: '   ', root: standaloneRepo }), /Недопустимый pathKey/);
  await assert.rejects(removeWorktree({ pathKey: '', root: standaloneRepo, basePath: base }), /Недопустимый pathKey/);
  assert.equal(hostContract.removeWorktree.input.safeParse({ pathKey: '   ', root: standaloneRepo }).success, false);
  assert.equal(hostContract.removeWorktree.input.safeParse({ pathKey: '   ', root: standaloneRepo, basePath: base }).success, false);
  assert.equal(hostContract.createWorktree.input.safeParse({ basePath: base, name: 'x', pathKey: '   ' }).success, false);
  assert.equal(text(path.join(standaloneRepo, 'uncommitted.txt')), 'dirty-wip\n');

  // 3. [41871e19cc63] Legacy { basePath, root } removal checks registration BEFORE deleting any files
  await assert.rejects(removeWorktree({ basePath: base, root: standaloneRepo }), /Не удалось подтвердить принадлежность/);
  assert.equal(text(path.join(standaloneRepo, 'uncommitted.txt')), 'dirty-wip\n');
  rmSync(standaloneRepo, { recursive: true, force: true });

  // 4. [49f9792ed983] Incomplete pathKey attempt verifies saved dirIdentity and refuses a foreign linked worktree of the same repo
  const pkForeignWt = 'pk-foreign-linked-wt';
  const pkForeignHash = createHash('sha256').update(pkForeignWt).digest('hex');
  const pkForeignFile = path.join(worktreesRoot(), '.path-keys', `${pkForeignHash}.json`);
  const probeCopy = await createWorktree({ basePath: base, name: 'foreign-linked', pathKey: pkForeignWt });
  const savedProbeRecord = JSON.parse(readFileSync(pkForeignFile, 'utf8')) as { dirIdentity?: { dev: string; ino: string } } & Record<string, unknown>;
  assert.ok(savedProbeRecord.dirIdentity?.dev && savedProbeRecord.dirIdentity?.ino, 'dirIdentity is persisted on create');
  const savedStat = lstatSync(probeCopy.root, { bigint: true });
  assert.equal(savedProbeRecord.dirIdentity.ino, savedStat.ino.toString());
  await removeWorktree({ pathKey: pkForeignWt });

  // Place a foreign linked worktree of the SAME repository (without plugin markers) at probeCopy.root
  sh(r4Repo, 'worktree', 'add', '--detach', probeCopy.root, 'HEAD');
  writeFileSync(path.join(probeCopy.root, 'sub', 'foreign-wip.txt'), 'do-not-delete\n');
  mkdirSync(path.dirname(pkForeignFile), { recursive: true });
  writeFileSync(pkForeignFile, JSON.stringify({ ...savedProbeRecord, ready: false }), 'utf8');

  await assert.rejects(removeWorktree({ pathKey: pkForeignWt }), /Не удалось подтвердить принадлежность/);
  await assert.rejects(createWorktree({ basePath: base, name: 'foreign-linked', pathKey: pkForeignWt }), /уже существует/);
  assert.equal(text(path.join(probeCopy.root, 'sub', 'foreign-wip.txt')), 'do-not-delete\n');

  // Clean up the foreign linked worktree using git directly
  sh(r4Repo, 'worktree', 'remove', '--force', probeCopy.root);
  unlinkSync(pkForeignFile);

  // 5. [a5fb65126aa0] Cleanup after failed createWorktree aborts immediately if root is replaced by a symlink or another dir
  if (process.platform !== 'win32') {
    const outsideTarget = mkdtempSync(path.join(sandbox, 'symlink-discard-target-'));
    writeFileSync(path.join(outsideTarget, 'precious.txt'), 'must-survive\n');
    const pkSymDiscard = 'pk-sym-discard';
    const symHash = createHash('sha256').update(pkSymDiscard).digest('hex').slice(0, 12);
    const expectedSymRoot = path.join(path.dirname(probeCopy.root), `sym-discard-${symHash}`);
    const hooksDir = path.join(sandbox, 'sym-discard-hooks');
    mkdirSync(hooksDir, { recursive: true });
    // Replace the worktree directory with a symlink to `outsideTarget` during post-checkout and fail
    writeFileSync(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\nrm -rf "${expectedSymRoot}"\nln -s "${outsideTarget}" "${expectedSymRoot}"\nexit 1\n`,
      { mode: 0o755 },
    );
    sh(r4Repo, 'config', 'core.hooksPath', hooksDir);
    try {
      await assert.rejects(
        createWorktree({ basePath: base, name: 'sym-discard', pathKey: pkSymDiscard }),
        /не удалось очистить.*(?:заменена|заменён|не является каталогом)/,
      );
    } finally {
      sh(r4Repo, 'config', '--unset', 'core.hooksPath');
    }
    assert.equal(text(path.join(outsideTarget, 'precious.txt')), 'must-survive\n', 'symlink target files are never deleted');
    unlinkSync(expectedSymRoot);
    const pkSymFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkSymDiscard).digest('hex')}.json`);
    if (existsSync(pkSymFile)) unlinkSync(pkSymFile);
    rmSync(outsideTarget, { recursive: true, force: true });
  } else {
    t.diagnostic('symlink discard check skipped on Windows');
  }
});

test('review round 5 regressions: directory-bound cleanup, failed git check preservation, staging dirIdentity, legacy partial retry, and reuse dirIdentity check', async (t) => {
  const { createHash } = await import('node:crypto');
  const { lstatSync } = await import('node:fs');
  const r5Repo = path.join(sandbox, 'review-r5-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(r5Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r5Repo, 'sub', 'a.txt'), 'v1\n');
  sh(r5Repo, 'init', '-q'); sh(r5Repo, 'add', '-A'); sh(r5Repo, 'commit', '-qm', 'c1');
  const base = path.join(r5Repo, 'sub');

  // 1. [d6af94c7abbc] Empty directory at pathKey target is never treated as proof of ownership; staging persists dirIdentity before move
  const pkEmpty = 'pk-empty-not-owned';
  const pkEmptyHash = createHash('sha256').update(pkEmpty).digest('hex');
  const pkEmptyFile = path.join(worktreesRoot(), '.path-keys', `${pkEmptyHash}.json`);
  const probeEmpty = await createWorktree({ basePath: base, name: 'empty-wt', pathKey: pkEmpty });
  const savedEmptyRec = JSON.parse(readFileSync(pkEmptyFile, 'utf8')) as Record<string, unknown>;
  assert.ok(savedEmptyRec.dirIdentity, 'dirIdentity is persisted during create');
  await removeWorktree({ pathKey: pkEmpty });

  mkdirSync(probeEmpty.root, { recursive: true });
  mkdirSync(path.dirname(pkEmptyFile), { recursive: true });
  const { dirIdentity: _dropId, ...emptyRecNoId } = savedEmptyRec;
  writeFileSync(pkEmptyFile, JSON.stringify({ ...emptyRecNoId, ready: false }), 'utf8');
  await assert.rejects(removeWorktree({ pathKey: pkEmpty }), /Не удалось подтвердить принадлежность/);
  assert.equal(existsSync(probeEmpty.root), true, 'empty directory without dirIdentity/marker is not deleted');
  await assert.rejects(createWorktree({ basePath: base, name: 'empty-wt', pathKey: pkEmpty }), /уже существует/);
  assert.equal(existsSync(probeEmpty.root), true, 'empty directory is not overwritten by staging move');
  rmSync(probeEmpty.root, { recursive: true, force: true });
  unlinkSync(pkEmptyFile);

  // Also verify dirIdentity is already persisted in pathKey record before git worktree add runs
  if (process.platform !== 'win32') {
    const pkStage = 'pk-stage-id';
    const pkStageFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkStage).digest('hex')}.json`);
    const hooksDir = path.join(sandbox, 'r5-stage-hooks');
    mkdirSync(hooksDir, { recursive: true });
    const hookCheckFile = path.join(sandbox, 'r5-hook-dirid.txt');
    writeFileSync(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\ncat "${pkStageFile}" > "${hookCheckFile}"\nexit 0\n`,
      { mode: 0o755 },
    );
    sh(r5Repo, 'config', 'core.hooksPath', hooksDir);
    const stageCopy = await createWorktree({ basePath: base, name: 'stage-wt', pathKey: pkStage });
    sh(r5Repo, 'config', '--unset', 'core.hooksPath');
    const hookRec = JSON.parse(readFileSync(hookCheckFile, 'utf8')) as { dirIdentity?: { dev: string; ino: string } };
    const actualStat = lstatSync(stageCopy.root, { bigint: true });
    assert.equal(hookRec.dirIdentity?.dev, actualStat.dev.toString());
    assert.equal(hookRec.dirIdentity?.ino, actualStat.ino.toString());
    await removeWorktree({ pathKey: pkStage });
  }

  // 2. [cbd31e534355] reused: true requires matching dirIdentity even when WORKTREE_READY marker matches
  const pkReuseId = 'pk-reuse-dirid';
  const pkReuseFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkReuseId).digest('hex')}.json`);
  const origReuse = await createWorktree({ basePath: base, name: 'reuse-id-wt', pathKey: pkReuseId });
  const savedReuseRec = readFileSync(pkReuseFile, 'utf8');
  const asideReuse = path.join(sandbox, 'r5-reuse-aside');
  renameSync(origReuse.root, asideReuse);
  mkdirSync(path.join(origReuse.root, 'sub'), { recursive: true });
  writeFileSync(path.join(origReuse.root, '.git'), readFileSync(path.join(asideReuse, '.git'), 'utf8'), 'utf8');
  writeFileSync(path.join(origReuse.root, 'sub', 'foreign.txt'), 'do-not-reuse\n');

  await assert.rejects(
    createWorktree({ basePath: base, name: 'reuse-id-wt', pathKey: pkReuseId }),
    /был заменён/,
  );
  assert.equal(text(path.join(origReuse.root, 'sub', 'foreign.txt')), 'do-not-reuse\n');

  // Restore original directory, then verify missing dirIdentity in record also blocks reuse
  rmSync(origReuse.root, { recursive: true, force: true });
  renameSync(asideReuse, origReuse.root);
  const parsedReuseRec = JSON.parse(savedReuseRec) as Record<string, unknown>;
  const { dirIdentity: _strippedId, ...reuseRecNoId } = parsedReuseRec;
  writeFileSync(pkReuseFile, JSON.stringify(reuseRecNoId), 'utf8');
  await assert.rejects(
    createWorktree({ basePath: base, name: 'reuse-id-wt', pathKey: pkReuseId }),
    /был заменён/,
  );
  writeFileSync(pkReuseFile, savedReuseRec, 'utf8');
  await removeWorktree({ pathKey: pkReuseId });

  if (process.platform !== 'win32') {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const prevPath = process.env.PATH ?? '';

    // 3. [5e677f2eb155] If directory-bound cleanup cannot be guaranteed (python3 missing), stop without deleting anything
    const pkNoBound = 'pk-no-bound-cleanup';
    const pkNoBoundFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkNoBound).digest('hex')}.json`);
    const boundCopy = await createWorktree({ basePath: base, name: 'bound-wt', pathKey: pkNoBound });
    writeFileSync(path.join(boundCopy.path, 'keep.txt'), 'must-survive\n');
    // Unregister in git and mark gitUnregistered so removeDirectorySafely is triggered
    const boundCommon = sh(boundCopy.root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const boundGitDir = sh(boundCopy.root, 'rev-parse', '--path-format=absolute', '--git-dir');
    rmSync(boundGitDir, { recursive: true, force: true });
    sh(r5Repo, 'worktree', 'prune');
    const boundRec = JSON.parse(readFileSync(pkNoBoundFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(pkNoBoundFile, JSON.stringify({ ...boundRec, ready: false, gitUnregistered: true }), 'utf8');
    assert.ok(boundCommon);

    const gitOnlyBin = path.join(sandbox, 'r5-git-only-bin');
    mkdirSync(gitOnlyBin, { recursive: true });
    symlinkSync(realGit, path.join(gitOnlyBin, 'git'));
    process.env.PATH = gitOnlyBin;
    try {
      await assert.rejects(
        removeWorktree({ pathKey: pkNoBound }),
        /Не удалось гарантировать безопасную очистку/,
      );
      assert.equal(text(path.join(boundCopy.path, 'keep.txt')), 'must-survive\n');
      assert.equal(existsSync(pkNoBoundFile), true);
    } finally {
      process.env.PATH = prevPath;
    }
    assert.deepEqual(await removeWorktree({ pathKey: pkNoBound }), { removed: true });
    assert.equal(existsSync(boundCopy.root), false);

    // 4. [73ce88a7293f] Failed Git registration check preserves locked worktree, uncommitted files, and pathKey record
    const pkGitErr = 'pk-git-check-err';
    const pkGitErrFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkGitErr).digest('hex')}.json`);
    const gitErrCopy = await createWorktree({ basePath: base, name: 'git-err-wt', pathKey: pkGitErr });
    writeFileSync(path.join(gitErrCopy.path, 'wip.txt'), 'uncommitted-wip\n');
    sh(r5Repo, 'worktree', 'lock', '--reason', 'protected', gitErrCopy.root);

    const failListBin = path.join(sandbox, 'r5-fail-list-bin');
    mkdirSync(failListBin, { recursive: true });
    writeFileSync(
      path.join(failListBin, 'git'),
      `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "list" ]; then echo "simulated git worktree list error" >&2; exit 128; fi\ndone\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${failListBin}:${prevPath}`;
    try {
      await assert.rejects(removeWorktree({ pathKey: pkGitErr }));
      assert.equal(text(path.join(gitErrCopy.path, 'wip.txt')), 'uncommitted-wip\n');
      assert.equal(existsSync(pkGitErrFile), true);
    } finally {
      process.env.PATH = prevPath;
    }
    sh(r5Repo, 'worktree', 'unlock', gitErrCopy.root);
    assert.deepEqual(await removeWorktree({ pathKey: pkGitErr }), { removed: true });
    assert.equal(existsSync(gitErrCopy.root), false);

    // 5. Legacy worktree interrupted cleanup persists dirIdentity before deletion and retries safely only on identity match
    // 5a. Legacy worktree removed without pathKey ({ basePath, root }) when bound cleanup fails (python3 missing)
    const legacyNoPk = await createWorktree({ basePath: base, name: 'legacy-nopk' });
    unlinkSync(sh(legacyNoPk.root, 'rev-parse', '--path-format=absolute', '--git-path', 'aif-worktree-ready'));
    writeFileSync(path.join(legacyNoPk.path, 'leftover.txt'), 'left\n');
    process.env.PATH = gitOnlyBin;
    try {
      await assert.rejects(
        removeWorktree({ basePath: base, root: legacyNoPk.root }),
        /Не удалось гарантировать безопасную очистку/,
      );
    } finally {
      process.env.PATH = prevPath;
    }
    assert.equal(existsSync(legacyNoPk.root), true);

    // If directory is swapped before retry, retry refuses without deleting replacement
    const asideLegacy = path.join(sandbox, 'r5-legacy-aside');
    renameSync(legacyNoPk.root, asideLegacy);
    mkdirSync(legacyNoPk.root, { recursive: true });
    writeFileSync(path.join(legacyNoPk.root, 'foreign.txt'), 'keep\n');
    await assert.rejects(
      removeWorktree({ basePath: base, root: legacyNoPk.root }),
      /не совпадает с сохранённой записью очистки/,
    );
    assert.equal(text(path.join(legacyNoPk.root, 'foreign.txt')), 'keep\n');
    rmSync(legacyNoPk.root, { recursive: true, force: true });
    renameSync(asideLegacy, legacyNoPk.root);

    // Matching saved identity completes cleanup cleanly
    assert.deepEqual(await removeWorktree({ basePath: base, root: legacyNoPk.root }), { removed: true });
    assert.equal(existsSync(legacyNoPk.root), false);

    // 5b. Legacy worktree removed with pathKey when bound cleanup fails (python3 missing)
    const legacyWithPk = await createWorktree({ basePath: base, name: 'legacy-withpk' });
    unlinkSync(sh(legacyWithPk.root, 'rev-parse', '--path-format=absolute', '--git-path', 'aif-worktree-ready'));
    process.env.PATH = gitOnlyBin;
    try {
      await assert.rejects(
        removeWorktree({ basePath: base, root: legacyWithPk.root, pathKey: 'pk-legacy-partial' }),
        /Не удалось гарантировать безопасную очистку/,
      );
    } finally {
      process.env.PATH = prevPath;
    }
    assert.equal(existsSync(legacyWithPk.root), true);
    assert.deepEqual(await removeWorktree({ basePath: base, root: legacyWithPk.root, pathKey: 'pk-legacy-partial' }), { removed: true });
    assert.equal(existsSync(legacyWithPk.root), false);
  } else {
    t.diagnostic('POSIX PATH shim checks skipped on Windows');
  }
});

test('rework round 6 regressions: missing pathKey record refusal, unregistered reuse refusal, moveExclusiveDir, legacy gitUnregistered:false swap, markerKey identity guard, locked/normal removal, and bounded git markers', async (t) => {
  const { createHash } = await import('node:crypto');
  const { WORKTREE_READY, WORKTREE_OWNER, moveExclusiveDir } = await import('../src/workspace/worktree.ts');
  const r6Repo = path.join(sandbox, 'review-r6-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(r6Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r6Repo, 'sub', 'a.txt'), 'v1\n');
  sh(r6Repo, 'init', '-q'); sh(r6Repo, 'add', '-A'); sh(r6Repo, 'commit', '-qm', 'c1');
  const base = path.join(r6Repo, 'sub');

  // 1. Deleted pathKey record file while ready copy exists -> createWorktree throws; directory, identity, and files intact; no record written
  const pkMissingRec = 'pk-deleted-record-file';
  const pkMissingFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkMissingRec).digest('hex')}.json`);
  const copyMissingRec = await createWorktree({ basePath: base, name: 'missing-rec-wt', pathKey: pkMissingRec });
  writeFileSync(path.join(copyMissingRec.path, 'wip.txt'), 'preserve-me\n');
  const beforeMissingStat = statSync(copyMissingRec.root, { bigint: true });
  unlinkSync(pkMissingFile);
  await assert.rejects(
    createWorktree({ basePath: base, name: 'missing-rec-wt', pathKey: pkMissingRec }),
    /нет записи pathKey с идентификатором каталога/,
  );
  assert.equal(existsSync(pkMissingFile), false, 'no pathKey record file is written on refusal');
  const afterMissingStat = statSync(copyMissingRec.root, { bigint: true });
  assert.equal(afterMissingStat.dev, beforeMissingStat.dev);
  assert.equal(afterMissingStat.ino, beforeMissingStat.ino);
  assert.equal(text(path.join(copyMissingRec.path, 'wip.txt')), 'preserve-me\n');
  // Clean up via git-confirmed legacy path
  assert.deepEqual(await removeWorktree({ basePath: base, root: copyMissingRec.root }), { removed: true });
  assert.equal(existsSync(copyMissingRec.root), false);

  // 2. Reuse refused when source repo no longer registers the path (admin dir deleted, and also when gitdir points elsewhere)
  const pkUnregReuse = 'pk-unreg-reuse';
  const pkUnregReuseFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkUnregReuse).digest('hex')}.json`);
  const unregCopy = await createWorktree({ basePath: base, name: 'unreg-reuse-wt', pathKey: pkUnregReuse });
  writeFileSync(path.join(unregCopy.path, 'keep.txt'), 'keep\n');
  const savedUnregRecord = readFileSync(pkUnregReuseFile);
  const unregGitDir = sh(unregCopy.root, 'rev-parse', '--path-format=absolute', '--git-dir');
  // 2a. Admin dir still exists so readReadyMarker succeeds, but gitdir points to another path -> isWorktreeRegisteredInBasePath refuses
  const savedAdminGitdir = readFileSync(path.join(unregGitDir, 'gitdir'), 'utf8');
  writeFileSync(path.join(unregGitDir, 'gitdir'), path.join(sandbox, 'other-nonexistent-wt', '.git') + '\n', 'utf8');
  await assert.rejects(
    createWorktree({ basePath: base, name: 'unreg-reuse-wt', pathKey: pkUnregReuse }),
    /не зарегистрирована в исходном репозитории/,
  );
  assert.equal(text(path.join(unregCopy.path, 'keep.txt')), 'keep\n');
  assert.ok(readFileSync(pkUnregReuseFile).equals(savedUnregRecord));
  writeFileSync(path.join(unregGitDir, 'gitdir'), savedAdminGitdir, 'utf8');
  // 2b. Admin dir deleted completely -> createWorktree refuses and leaves directory & record untouched
  rmSync(unregGitDir, { recursive: true, force: true });
  await assert.rejects(
    createWorktree({ basePath: base, name: 'unreg-reuse-wt', pathKey: pkUnregReuse }),
  );
  assert.equal(text(path.join(unregCopy.path, 'keep.txt')), 'keep\n');
  assert.ok(readFileSync(pkUnregReuseFile).equals(savedUnregRecord));
  rmSync(unregCopy.root, { recursive: true, force: true });
  unlinkSync(pkUnregReuseFile);

  // 3. moveExclusiveDir throws "уже существует" when destination is an existing empty directory; both remain
  const moveTestDir = mkdtempSync(path.join(sandbox, 'move-excl-'));
  const moveSrc = path.join(moveTestDir, 'src');
  const moveDst = path.join(moveTestDir, 'dst');
  mkdirSync(moveSrc);
  writeFileSync(path.join(moveSrc, 'payload.txt'), 'ok\n');
  mkdirSync(moveDst);
  await assert.rejects(moveExclusiveDir(moveSrc, moveDst), /уже существует/);
  assert.equal(text(path.join(moveSrc, 'payload.txt')), 'ok\n');
  assert.equal(existsSync(moveDst), true);
  assert.deepEqual(readdirSync(moveDst), []);
  rmSync(moveTestDir, { recursive: true, force: true });

  // 4. Legacy { basePath, root } with gitUnregistered: false record replaced by a different copy registered in the same repo
  const legSwapOrig = await createWorktree({ basePath: base, name: 'leg-swap-wt' });
  const legSwapGitDir = sh(legSwapOrig.root, 'rev-parse', '--path-format=absolute', '--git-dir');
  sh(r6Repo, 'worktree', 'lock', legSwapOrig.root);
  await assert.rejects(removeWorktree({ basePath: base, root: legSwapOrig.root }), /заблокирована в git/);
  const legacyDir = path.join(worktreesRoot(), '.legacy-cleanup');
  const legacyFile = readdirSync(legacyDir)
    .map(name => path.join(legacyDir, name))
    .find(file => (JSON.parse(readFileSync(file, 'utf8')) as { root?: string }).root === legSwapOrig.root);
  assert.ok(legacyFile, 'legacy cleanup record exists for legSwapOrig.root');
  const legacyBytesBefore = readFileSync(legacyFile);
  assert.equal((JSON.parse(legacyBytesBefore.toString('utf8')) as { gitUnregistered: boolean }).gitUnregistered, false);
  sh(r6Repo, 'worktree', 'unlock', legSwapOrig.root);

  // Hold original directory aside on disk so OS cannot recycle its inode, unregister old copy, and register a new one at the exact same path
  const legAside = path.join(sandbox, 'r6-leg-aside');
  renameSync(legSwapOrig.root, legAside);
  rmSync(legSwapGitDir, { recursive: true, force: true });
  sh(r6Repo, 'worktree', 'prune');
  sh(r6Repo, 'worktree', 'add', '--detach', legSwapOrig.root, 'HEAD');
  writeFileSync(path.join(legSwapOrig.root, 'sub', 'new-copy.txt'), 'do-not-delete\n');

  await assert.rejects(
    removeWorktree({ basePath: base, root: legSwapOrig.root }),
    /не совпадает с сохранённой записью очистки/,
  );
  assert.equal(text(path.join(legSwapOrig.root, 'sub', 'new-copy.txt')), 'do-not-delete\n');
  assert.ok(readFileSync(legacyFile).equals(legacyBytesBefore), 'legacy record file remains byte-identical');
  sh(r6Repo, 'worktree', 'remove', '--force', legSwapOrig.root);
  rmSync(legAside, { recursive: true, force: true });
  unlinkSync(legacyFile);

  // 4b. Existing legacy record with gitUnregistered: true (written by earlier versions) still validates dirIdentity and cleans up when unregistered
  const legUnreg = await createWorktree({ basePath: base, name: 'leg-unreg-read' });
  const legUnregGitDir = sh(legUnreg.root, 'rev-parse', '--path-format=absolute', '--git-dir');
  sh(r6Repo, 'worktree', 'lock', legUnreg.root);
  await assert.rejects(removeWorktree({ basePath: base, root: legUnreg.root }), /заблокирована в git/);
  const legUnregFile = readdirSync(legacyDir)
    .map(name => path.join(legacyDir, name))
    .find(file => (JSON.parse(readFileSync(file, 'utf8')) as { root?: string }).root === legUnreg.root);
  assert.ok(legUnregFile);
  const legUnregParsed = JSON.parse(readFileSync(legUnregFile, 'utf8')) as Record<string, unknown>;
  writeFileSync(legUnregFile, JSON.stringify({ ...legUnregParsed, gitUnregistered: true }), 'utf8');
  sh(r6Repo, 'worktree', 'unlock', legUnreg.root);
  await assert.rejects(removeWorktree({ basePath: base, root: legUnreg.root }), /всё ещё зарегистрирована в git/);
  assert.equal(existsSync(legUnreg.root), true);
  rmSync(legUnregGitDir, { recursive: true, force: true });
  sh(r6Repo, 'worktree', 'prune');
  assert.deepEqual(await removeWorktree({ basePath: base, root: legUnreg.root }), { removed: true });
  assert.equal(existsSync(legUnreg.root), false);
  assert.equal(existsSync(legUnregFile), false);

  // 5. markerKey: legacy removal leaves pathKey record untouched when root or dirIdentity differs
  // 5a. Different root
  const mkTarget = await createWorktree({ basePath: base, name: 'mk-target', pathKey: 'pk-mk-target' });
  const mkOther = await createWorktree({ basePath: base, name: 'mk-other', pathKey: 'pk-mk-other' });
  assert.equal(existsSync(mkOther.root), true);
  const pkMkTargetFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update('pk-mk-target').digest('hex')}.json`);
  const pkMkOtherFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update('pk-mk-other').digest('hex')}.json`);
  writeFileSync(sh(mkTarget.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY), 'pk-mk-other\n', 'utf8');
  writeFileSync(sh(mkTarget.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_OWNER), 'pk-mk-other\n', 'utf8');
  const otherBytes = readFileSync(pkMkOtherFile);
  assert.deepEqual(await removeWorktree({ basePath: base, root: mkTarget.root }), { removed: true });
  assert.equal(existsSync(mkTarget.root), false);
  assert.ok(readFileSync(pkMkOtherFile).equals(otherBytes), 'foreign-root markerKey pathKey record stays unchanged');
  await removeWorktree({ pathKey: 'pk-mk-other' });
  if (existsSync(pkMkTargetFile)) unlinkSync(pkMkTargetFile);

  // 5b. Same root, different dirIdentity
  const mkSameRoot = await createWorktree({ basePath: base, name: 'mk-sameroot', pathKey: 'pk-mk-sameroot' });
  const pkSameRootFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update('pk-mk-sameroot').digest('hex')}.json`);
  const sameRootParsed = JSON.parse(readFileSync(pkSameRootFile, 'utf8')) as Record<string, unknown>;
  writeFileSync(
    pkSameRootFile,
    JSON.stringify({ ...sameRootParsed, dirIdentity: { dev: '999999999', ino: '999999999' } }),
    'utf8',
  );
  const sameRootBytes = readFileSync(pkSameRootFile);
  assert.deepEqual(await removeWorktree({ basePath: base, root: mkSameRoot.root }), { removed: true });
  assert.equal(existsSync(mkSameRoot.root), false);
  assert.ok(readFileSync(pkSameRootFile).equals(sameRootBytes), 'different-dirIdentity markerKey pathKey record stays unchanged');
  unlinkSync(pkSameRootFile);

  // 6. Locked worktree blocks deletion and preserves identity; normal registered removal cleans dir + git registration
  const lockCheckCopy = await createWorktree({ basePath: base, name: 'lock-check', pathKey: 'pk-lock-check' });
  writeFileSync(path.join(lockCheckCopy.path, 'wip.txt'), 'locked-wip\n');
  const lockedStat = statSync(lockCheckCopy.root, { bigint: true });
  sh(r6Repo, 'worktree', 'lock', '--reason', 'busy', lockCheckCopy.root);
  await assert.rejects(removeWorktree({ pathKey: 'pk-lock-check' }), /заблокирована в git/);
  assert.equal(statSync(lockCheckCopy.root, { bigint: true }).ino, lockedStat.ino);
  assert.equal(text(path.join(lockCheckCopy.path, 'wip.txt')), 'locked-wip\n');
  sh(r6Repo, 'worktree', 'unlock', lockCheckCopy.root);
  assert.deepEqual(await removeWorktree({ pathKey: 'pk-lock-check' }), { removed: true });
  assert.equal(existsSync(lockCheckCopy.root), false);
  assert.equal(
    sh(r6Repo, 'worktree', 'list', '--porcelain').split(/\r?\n/).some(line => line.endsWith(path.basename(lockCheckCopy.root))),
    false,
  );

  // 7. Bounded git marker check: oversize or symlink WORKTREE_READY throws and leaves copy & record untouched
  const markerCopy = await createWorktree({ basePath: base, name: 'marker-check', pathKey: 'pk-marker-check' });
  const markerReadyPath = sh(markerCopy.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
  const pkMarkerFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update('pk-marker-check').digest('hex')}.json`);
  const savedMarkerContent = readFileSync(markerReadyPath, 'utf8');
  writeFileSync(markerReadyPath, 'x'.repeat(2048), 'utf8');
  await assert.rejects(createWorktree({ basePath: base, name: 'marker-check', pathKey: 'pk-marker-check' }), /не является обычным файлом/);
  await assert.rejects(removeWorktree({ pathKey: 'pk-marker-check' }), /не является обычным файлом/);
  assert.equal(existsSync(markerCopy.root), true);
  assert.equal(existsSync(pkMarkerFile), true);
  if (process.platform !== 'win32') {
    const symTarget = path.join(sandbox, 'r6-marker-target.txt');
    writeFileSync(symTarget, 'pk-marker-check\n', 'utf8');
    unlinkSync(markerReadyPath);
    symlinkSync(symTarget, markerReadyPath);
    await assert.rejects(createWorktree({ basePath: base, name: 'marker-check', pathKey: 'pk-marker-check' }), /не является обычным файлом/);
    await assert.rejects(removeWorktree({ pathKey: 'pk-marker-check' }), /не является обычным файлом/);
    unlinkSync(markerReadyPath);
    rmSync(symTarget, { force: true });
  } else {
    t.diagnostic('symlink marker check skipped on Windows');
  }
  writeFileSync(markerReadyPath, savedMarkerContent, 'utf8');
  assert.deepEqual(await removeWorktree({ pathKey: 'pk-marker-check' }), { removed: true });
  assert.equal(existsSync(markerCopy.root), false);

  // 8. Markers alone never confirm ownership in removeWorktree({ pathKey }); ready:true without dirIdentity requires git-confirmed legacy path
  const pkNoIdRemove = 'pk-noid-remove';
  const pkNoIdFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkNoIdRemove).digest('hex')}.json`);
  const noIdCopy = await createWorktree({ basePath: base, name: 'noid-remove-wt', pathKey: pkNoIdRemove });
  const savedNoIdRec = JSON.parse(readFileSync(pkNoIdFile, 'utf8')) as Record<string, unknown>;
  const { dirIdentity: _dropNoId, ...noIdRec } = savedNoIdRec;
  // Unregistered standalone dir with matching marker & no dirIdentity -> refused
  const noIdGitDir = sh(noIdCopy.root, 'rev-parse', '--path-format=absolute', '--git-dir');
  const asideGitDir = path.join(sandbox, 'r6-noid-gitdir');
  renameSync(noIdGitDir, asideGitDir);
  // Point .git file to an independent git dir so readReadyMarker succeeds while source repo does NOT register it
  const fakeGitRepo = path.join(sandbox, 'r6-fake-gitdir');
  mkdirSync(fakeGitRepo, { recursive: true });
  sh(fakeGitRepo, 'init', '-q');
  writeFileSync(path.join(fakeGitRepo, '.git', WORKTREE_READY), `${pkNoIdRemove}\n`, 'utf8');
  writeFileSync(path.join(fakeGitRepo, '.git', WORKTREE_OWNER), `${pkNoIdRemove}\n`, 'utf8');
  const savedGitPtr = readFileSync(path.join(noIdCopy.root, '.git'), 'utf8');
  overwriteExisting(path.join(noIdCopy.root, '.git'), `gitdir: ${path.join(fakeGitRepo, '.git')}\n`);
  writeFileSync(pkNoIdFile, JSON.stringify(noIdRec), 'utf8');
  await assert.rejects(removeWorktree({ pathKey: pkNoIdRemove }), /Не удалось подтвердить принадлежность/);
  assert.equal(existsSync(noIdCopy.root), true);
  // Also refused when pathKey record is completely absent and not registered in source repo
  unlinkSync(pkNoIdFile);
  await assert.rejects(removeWorktree({ pathKey: pkNoIdRemove, root: noIdCopy.root, basePath: base }), /Не удалось подтвердить принадлежность/);
  assert.equal(existsSync(noIdCopy.root), true);
  // Restore real git registration and ready:true record without dirIdentity: pathKey alone is refused even though
  // git registers the path, because registration does not prove the directory belongs to this attempt.
  overwriteExisting(path.join(noIdCopy.root, '.git'), savedGitPtr);
  renameSync(asideGitDir, noIdGitDir);
  writeFileSync(pkNoIdFile, JSON.stringify(noIdRec), 'utf8');
  writeFileSync(path.join(noIdCopy.root, 'keep-noid.txt'), 'keep\n');
  await assert.rejects(removeWorktree({ pathKey: pkNoIdRemove }), /нет идентификатора каталога/);
  assert.equal(text(path.join(noIdCopy.root, 'keep-noid.txt')), 'keep\n', 'pathKey-only removal without dirIdentity leaves the copy intact');
  // pathKey + root without basePath is not an explicit legacy pair either.
  await assert.rejects(removeWorktree({ pathKey: pkNoIdRemove, root: noIdCopy.root }), /нет идентификатора каталога/);
  assert.equal(existsSync(noIdCopy.root), true);
  assert.equal(existsSync(pkNoIdFile), true);
  // Explicit { basePath, root } pair -> git-confirmed legacy path succeeds
  assert.deepEqual(await removeWorktree({ pathKey: pkNoIdRemove, basePath: base, root: noIdCopy.root }), { removed: true });
  assert.equal(existsSync(noIdCopy.root), false);
  assert.equal(existsSync(pkNoIdFile), false);
  rmSync(fakeGitRepo, { recursive: true, force: true });

  // 9. A foreign linked worktree registered later at the attempt's old path, without plugin markers, is never
  // adopted by a pathKey-only removal whose record lacks dirIdentity.
  const pkForeignReuse = 'pk-noid-foreign';
  const pkForeignReuseFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkForeignReuse).digest('hex')}.json`);
  const foreignReuseCopy = await createWorktree({ basePath: base, name: 'noid-foreign-wt', pathKey: pkForeignReuse });
  const foreignReuseRec = JSON.parse(readFileSync(pkForeignReuseFile, 'utf8')) as Record<string, unknown>;
  const { dirIdentity: _dropForeignId, ...foreignReuseNoId } = foreignReuseRec;
  sh(r6Repo, 'worktree', 'remove', '--force', foreignReuseCopy.root);
  assert.equal(existsSync(foreignReuseCopy.root), false);
  sh(r6Repo, 'worktree', 'add', '-q', '--detach', foreignReuseCopy.root, 'HEAD');
  writeFileSync(path.join(foreignReuseCopy.root, 'foreign-work.txt'), 'someone else\n');
  writeFileSync(pkForeignReuseFile, JSON.stringify(foreignReuseNoId), 'utf8');
  await assert.rejects(removeWorktree({ pathKey: pkForeignReuse }), /нет идентификатора каталога/);
  assert.equal(text(path.join(foreignReuseCopy.root, 'foreign-work.txt')), 'someone else\n', 'foreign worktree survives');
  unlinkSync(pkForeignReuseFile);
  sh(r6Repo, 'worktree', 'remove', '--force', foreignReuseCopy.root);
});

test('rework round 7 regressions: cleanup unregisters only its own copy, pathKey-only removal without a record keeps an existing folder, legacy retry after .git was deleted', async () => {
  const { createHash } = await import('node:crypto');
  const r7Repo = path.join(sandbox, 'review-r7-repo');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(path.join(r7Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r7Repo, 'sub', 'a.txt'), 'v1\n');
  sh(r7Repo, 'init', '-q'); sh(r7Repo, 'add', '-A'); sh(r7Repo, 'commit', '-qm', 'c1');
  const base = path.join(r7Repo, 'sub');
  // git prints `C:/…` on Windows; compare resolved, case-folded paths.
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
  };
  const registered = (root: string) => sh(r7Repo, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .some(line => norm(line.slice('worktree '.length)) === norm(root));

  // 1. A second unlocked copy whose folder is unreachable for a while (an unmounted disk) keeps its registration while
  // other copies are created and removed: no repository-wide `git worktree prune`.
  const offline = await createWorktree({ basePath: base, name: 'r7-offline' });
  const offlineAside = path.join(sandbox, 'r7-offline-aside');
  renameSync(offline.root, offlineAside);
  assert.equal(registered(offline.root), true, 'setup: the offline copy is registered');

  const byPathKey = await createWorktree({ basePath: base, name: 'r7-pk', pathKey: 'pk-r7-own-only' });
  assert.equal(registered(offline.root), true, 'creating another copy keeps the offline copy registered');
  assert.deepEqual(await removeWorktree({ pathKey: 'pk-r7-own-only' }), { removed: true });
  assert.equal(existsSync(byPathKey.root), false);
  assert.equal(registered(byPathKey.root), false, 'the removed copy is unregistered');
  assert.equal(registered(offline.root), true, 'pathKey removal keeps the offline copy registered');

  const legacyPair = await createWorktree({ basePath: base, name: 'r7-legacy' });
  assert.deepEqual(await removeWorktree({ basePath: base, root: legacyPair.root }), { removed: true });
  assert.equal(registered(legacyPair.root), false);
  assert.equal(registered(offline.root), true, 'legacy removal keeps the offline copy registered');

  // A copy whose folder is already gone: only its own registration is cleared.
  const gone = await createWorktree({ basePath: base, name: 'r7-gone' });
  const goneAside = path.join(sandbox, 'r7-gone-aside');
  renameSync(gone.root, goneAside);
  assert.deepEqual(await removeWorktree({ basePath: base, root: gone.root }), { removed: true });
  assert.equal(registered(gone.root), false, 'the missing copy is unregistered');
  assert.equal(registered(offline.root), true, 'removing a missing copy keeps the offline copy registered');
  rmSync(goneAside, { recursive: true, force: true });

  renameSync(offlineAside, offline.root);
  assert.deepEqual(await removeWorktree({ basePath: base, root: offline.root }), { removed: true });
  assert.equal(registered(offline.root), false);

  // 2. pathKey-only removal with no record: an existing folder of that pathKey is never reported as removed.
  const pkLost = 'pk-r7-lost-record';
  const pkLostFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkLost).digest('hex')}.json`);
  const lostCopy = await createWorktree({ basePath: base, name: 'r7-lost', pathKey: pkLost });
  writeFileSync(path.join(lostCopy.path, 'wip.txt'), 'keep-me\n');
  const lostBefore = statSync(lostCopy.root, { bigint: true });
  unlinkSync(pkLostFile);
  await assert.rejects(removeWorktree({ pathKey: pkLost }), /Нет записи pathKey .* существует: принадлежность не подтверждена, каталог оставлен без изменений/);
  await assert.rejects(removeWorktree({ pathKey: pkLost, basePath: base }), /принадлежность не подтверждена/);
  const lostAfter = statSync(lostCopy.root, { bigint: true });
  assert.equal(lostAfter.ino, lostBefore.ino, 'the folder is the same one');
  assert.equal(text(path.join(lostCopy.path, 'wip.txt')), 'keep-me\n', 'uncommitted files stay');
  assert.equal(registered(lostCopy.root), true, 'its registration stays');
  assert.equal(existsSync(pkLostFile), false, 'no record is written on refusal');
  // An explicit { basePath, root } pair removes it; then the pathKey has nothing left and counts as removed.
  assert.deepEqual(await removeWorktree({ basePath: base, root: lostCopy.root }), { removed: true });
  assert.equal(existsSync(lostCopy.root), false);
  assert.deepEqual(await removeWorktree({ pathKey: pkLost }), { removed: true });

  // 3. Legacy { basePath, root } retry after an earlier attempt deleted `.git` but stopped on a busy file: the saved
  // directory identity and the original repository's registration and lock decide, without the copy's `.git`.
  const partial = await createWorktree({ basePath: base, name: 'r7-partial' });
  sh(r7Repo, 'worktree', 'lock', partial.root);
  // The first attempt writes the cleanup record and stops on the lock.
  await assert.rejects(removeWorktree({ basePath: base, root: partial.root }), /заблокирована в git/);
  const legacyDir = path.join(worktreesRoot(), '.legacy-cleanup');
  const partialRecord = readdirSync(legacyDir)
    .map(name => path.join(legacyDir, name))
    .find(file => (JSON.parse(readFileSync(file, 'utf8')) as { root?: string }).root === partial.root);
  assert.ok(partialRecord, 'a cleanup record is saved for the partial copy');
  // Simulate a partial deletion: `.git` is gone, a busy file is left.
  unlinkSync(path.join(partial.root, '.git'));
  writeFileSync(path.join(partial.root, 'busy-left.txt'), 'left\n');
  assert.equal(registered(partial.root), true, 'setup: the original repository still registers the copy');
  // Still locked in the original repository: refused, files kept.
  await assert.rejects(removeWorktree({ basePath: base, root: partial.root }), /заблокирована в git/);
  assert.equal(text(path.join(partial.root, 'busy-left.txt')), 'left\n');
  assert.equal(registered(partial.root), true);
  // A different folder at the same path is refused by the saved identity.
  const partialAside = path.join(sandbox, 'r7-partial-aside');
  renameSync(partial.root, partialAside);
  mkdirSync(partial.root);
  writeFileSync(path.join(partial.root, 'foreign.txt'), 'foreign\n');
  sh(r7Repo, 'worktree', 'unlock', partial.root);
  await assert.rejects(removeWorktree({ basePath: base, root: partial.root }), /не совпадает с сохранённой записью очистки/);
  assert.equal(text(path.join(partial.root, 'foreign.txt')), 'foreign\n');
  rmSync(partial.root, { recursive: true, force: true });
  renameSync(partialAside, partial.root);
  // Unlocked, the same folder: cleanup finishes and removes only this registration.
  assert.deepEqual(await removeWorktree({ basePath: base, root: partial.root }), { removed: true });
  assert.equal(existsSync(partial.root), false);
  assert.equal(registered(partial.root), false, 'the registration is removed through the original repository');
  assert.equal(existsSync(partialRecord), false, 'the cleanup record is removed');
});

test('rework round 8 regressions: locked cleanup without .git or basePath, unregister error propagation, .stage-* candidate detection, and case-sensitive volume isolation', async (t) => {
  const { createHash } = await import('node:crypto');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const registered = (repoRoot: string, wtRoot: string) => sh(repoRoot, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .some(line => norm(line.slice('worktree '.length)) === norm(wtRoot));
  const legacyDir = path.join(worktreesRoot(), '.legacy-cleanup');
  const findLegacyRecord = (wtRoot: string) => existsSync(legacyDir)
    ? readdirSync(legacyDir)
      .map(name => path.join(legacyDir, name))
      .find(file => (JSON.parse(readFileSync(file, 'utf8')) as { root?: string }).root === wtRoot)
    : undefined;

  // 1. (b78ae9424b4b) Retry cleanup after .git deletion and basePath rename must still check git lock via saved gitCommonDir
  // 1a. pathKey copy
  const r8PkRepo = path.join(sandbox, 'r8-pk-repo');
  mkdirSync(path.join(r8PkRepo, 'sub'), { recursive: true });
  writeFileSync(path.join(r8PkRepo, 'sub', 'a.txt'), 'v1\n');
  sh(r8PkRepo, 'init', '-q'); sh(r8PkRepo, 'add', '-A'); sh(r8PkRepo, 'commit', '-qm', 'c1');
  const pkSub = path.join(r8PkRepo, 'sub');
  const pkSubRenamed = path.join(r8PkRepo, 'sub-renamed');
  const pkKey = 'pk-r8-locked-retry';
  const pkFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkKey).digest('hex')}.json`);
  const pkCopy = await createWorktree({ basePath: pkSub, name: 'r8-pk-wt', pathKey: pkKey });
  sh(r8PkRepo, 'worktree', 'lock', '--reason', 'busy', pkCopy.root);
  await assert.rejects(removeWorktree({ pathKey: pkKey }), /заблокирована в git/);
  unlinkSync(path.join(pkCopy.root, '.git'));
  writeFileSync(path.join(pkCopy.root, 'leftover.txt'), 'keep-locked\n');
  renameSync(pkSub, pkSubRenamed);
  await assert.rejects(removeWorktree({ pathKey: pkKey }), /заблокирована в git/);
  assert.equal(text(path.join(pkCopy.root, 'leftover.txt')), 'keep-locked\n');
  assert.equal(existsSync(pkFile), true);
  assert.equal(registered(r8PkRepo, pkCopy.root), true);
  sh(r8PkRepo, 'worktree', 'unlock', pkCopy.root);
  assert.deepEqual(await removeWorktree({ pathKey: pkKey }), { removed: true });
  assert.equal(existsSync(pkCopy.root), false);
  assert.equal(existsSync(pkFile), false);
  assert.equal(registered(r8PkRepo, pkCopy.root), false);

  // 1b. Legacy { basePath, root } pair (legacy cleanup record)
  const r8LegRepo = path.join(sandbox, 'r8-leg-repo');
  mkdirSync(path.join(r8LegRepo, 'sub'), { recursive: true });
  writeFileSync(path.join(r8LegRepo, 'sub', 'a.txt'), 'v1\n');
  sh(r8LegRepo, 'init', '-q'); sh(r8LegRepo, 'add', '-A'); sh(r8LegRepo, 'commit', '-qm', 'c1');
  const legSub = path.join(r8LegRepo, 'sub');
  const legSubRenamed = path.join(r8LegRepo, 'sub-renamed');
  const legCopy = await createWorktree({ basePath: legSub, name: 'r8-leg-wt' });
  sh(r8LegRepo, 'worktree', 'lock', '--reason', 'busy', legCopy.root);
  await assert.rejects(removeWorktree({ basePath: legSub, root: legCopy.root }), /заблокирована в git/);
  const legRecordFile = findLegacyRecord(legCopy.root);
  assert.ok(legRecordFile, 'legacy cleanup record saved on lock refusal');
  unlinkSync(path.join(legCopy.root, '.git'));
  writeFileSync(path.join(legCopy.root, 'leftover-leg.txt'), 'keep-leg-locked\n');
  renameSync(legSub, legSubRenamed);
  await assert.rejects(removeWorktree({ basePath: legSub, root: legCopy.root }), /заблокирована в git/);
  assert.equal(text(path.join(legCopy.root, 'leftover-leg.txt')), 'keep-leg-locked\n');
  assert.equal(existsSync(legRecordFile), true);
  assert.equal(registered(r8LegRepo, legCopy.root), true);
  sh(r8LegRepo, 'worktree', 'unlock', legCopy.root);
  assert.deepEqual(await removeWorktree({ basePath: legSub, root: legCopy.root }), { removed: true });
  assert.equal(existsSync(legCopy.root), false);
  assert.equal(existsSync(legRecordFile), false);
  assert.equal(registered(r8LegRepo, legCopy.root), false);

  // 1c. Record without gitCommonDir, no .git, base gone -> rejects and keeps files + record
  renameSync(legSubRenamed, legSub);
  const pkNoCommonKey = 'pk-r8-no-common';
  const pkNoCommonFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkNoCommonKey).digest('hex')}.json`);
  const noCommonCopy = await createWorktree({ basePath: legSub, name: 'r8-no-common', pathKey: pkNoCommonKey });
  const parsedNoCommon = JSON.parse(readFileSync(pkNoCommonFile, 'utf8')) as Record<string, unknown>;
  const { gitCommonDir: _dropCommon, gitAdminDir: _dropAdmin, ...strippedNoCommon } = parsedNoCommon;
  writeFileSync(pkNoCommonFile, JSON.stringify(strippedNoCommon), 'utf8');
  unlinkSync(path.join(noCommonCopy.root, '.git'));
  writeFileSync(path.join(noCommonCopy.root, 'leftover-nocommon.txt'), 'must-stay\n');
  renameSync(legSub, legSubRenamed);
  await assert.rejects(removeWorktree({ pathKey: pkNoCommonKey }), /Не удалось проверить регистрацию копии/);
  assert.equal(text(path.join(noCommonCopy.root, 'leftover-nocommon.txt')), 'must-stay\n');
  assert.equal(existsSync(pkNoCommonFile), true);
  renameSync(legSubRenamed, legSub);
  assert.deepEqual(await removeWorktree({ pathKey: pkNoCommonKey }), { removed: true });
  assert.equal(existsSync(noCommonCopy.root), false);
  assert.equal(existsSync(pkNoCommonFile), false);

  // 1d. Legacy record without gitCommonDir, no .git, base gone -> rejects and keeps files + record
  const legNoCommonCopy = await createWorktree({ basePath: legSub, name: 'r8-leg-no-common' });
  sh(r8LegRepo, 'worktree', 'lock', legNoCommonCopy.root);
  await assert.rejects(removeWorktree({ basePath: legSub, root: legNoCommonCopy.root }), /заблокирована в git/);
  const legNoCommonRecord = findLegacyRecord(legNoCommonCopy.root);
  assert.ok(legNoCommonRecord);
  const parsedLegNoCommon = JSON.parse(readFileSync(legNoCommonRecord, 'utf8')) as Record<string, unknown>;
  const { gitCommonDir: _dropLegCommon, gitAdminDir: _dropLegAdmin, ...strippedLegNoCommon } = parsedLegNoCommon;
  writeFileSync(legNoCommonRecord, JSON.stringify(strippedLegNoCommon), 'utf8');
  unlinkSync(path.join(legNoCommonCopy.root, '.git'));
  writeFileSync(path.join(legNoCommonCopy.root, 'leftover-leg-nocommon.txt'), 'must-stay-leg\n');
  renameSync(legSub, legSubRenamed);
  await assert.rejects(removeWorktree({ basePath: legSub, root: legNoCommonCopy.root }), /Не удалось проверить регистрацию копии/);
  assert.equal(text(path.join(legNoCommonCopy.root, 'leftover-leg-nocommon.txt')), 'must-stay-leg\n');
  assert.equal(existsSync(legNoCommonRecord), true);
  sh(r8LegRepo, 'worktree', 'unlock', legNoCommonCopy.root);
  renameSync(legSubRenamed, legSub);
  assert.deepEqual(await removeWorktree({ basePath: legSub, root: legNoCommonCopy.root }), { removed: true });
  assert.equal(existsSync(legNoCommonCopy.root), false);
  assert.equal(existsSync(legNoCommonRecord), false);

  // 2. (66df445f759f) Locked copy whose folder is already gone must fail unregister and keep record
  const r8GoneRepo = path.join(sandbox, 'r8-gone-repo');
  mkdirSync(path.join(r8GoneRepo, 'sub'), { recursive: true });
  writeFileSync(path.join(r8GoneRepo, 'sub', 'a.txt'), 'v1\n');
  sh(r8GoneRepo, 'init', '-q'); sh(r8GoneRepo, 'add', '-A'); sh(r8GoneRepo, 'commit', '-qm', 'c1');
  const goneBase = path.join(r8GoneRepo, 'sub');

  // 2a. pathKey variant
  const pkGoneKey = 'pk-r8-gone-locked';
  const pkGoneFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(pkGoneKey).digest('hex')}.json`);
  const gonePkCopy = await createWorktree({ basePath: goneBase, name: 'r8-gone-pk', pathKey: pkGoneKey });
  sh(r8GoneRepo, 'worktree', 'lock', '--reason', 'aside', gonePkCopy.root);
  const gonePkAside = path.join(sandbox, 'r8-gone-pk-aside');
  renameSync(gonePkCopy.root, gonePkAside);
  await assert.rejects(removeWorktree({ pathKey: pkGoneKey }), /заблокирована в git/);
  assert.equal(existsSync(pkGoneFile), true);
  assert.equal(registered(r8GoneRepo, gonePkCopy.root), true);
  sh(r8GoneRepo, 'worktree', 'unlock', gonePkCopy.root);
  assert.deepEqual(await removeWorktree({ pathKey: pkGoneKey }), { removed: true });
  assert.equal(existsSync(pkGoneFile), false);
  assert.equal(registered(r8GoneRepo, gonePkCopy.root), false);
  rmSync(gonePkAside, { recursive: true, force: true });

  // 2b. Legacy pair variant with base present and legacy record present from earlier refused attempt
  const goneLegCopy = await createWorktree({ basePath: goneBase, name: 'r8-gone-leg' });
  sh(r8GoneRepo, 'worktree', 'lock', '--reason', 'aside', goneLegCopy.root);
  await assert.rejects(removeWorktree({ basePath: goneBase, root: goneLegCopy.root }), /заблокирована в git/);
  const goneLegRecord = findLegacyRecord(goneLegCopy.root);
  assert.ok(goneLegRecord, 'legacy cleanup record exists before folder moves aside');
  const goneLegAside = path.join(sandbox, 'r8-gone-leg-aside');
  renameSync(goneLegCopy.root, goneLegAside);
  await assert.rejects(removeWorktree({ basePath: goneBase, root: goneLegCopy.root }), /заблокирована в git/);
  assert.equal(existsSync(goneLegRecord), true);
  assert.equal(registered(r8GoneRepo, goneLegCopy.root), true);
  sh(r8GoneRepo, 'worktree', 'unlock', goneLegCopy.root);
  assert.deepEqual(await removeWorktree({ basePath: goneBase, root: goneLegCopy.root }), { removed: true });
  assert.equal(existsSync(goneLegRecord), false);
  assert.equal(registered(r8GoneRepo, goneLegCopy.root), false);
  rmSync(goneLegAside, { recursive: true, force: true });

  // 3. (5dfa498efc50) Valid worktree named `.stage-review` without a pathKey record must still be detected and refused
  const stagePkKey = 'pk-r8-stage-review';
  const stagePkFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(stagePkKey).digest('hex')}.json`);
  const stageCopy = await createWorktree({ basePath: goneBase, name: '.stage-review', pathKey: stagePkKey });
  writeFileSync(path.join(stageCopy.path, 'wip.txt'), 'stage-wip\n');
  unlinkSync(stagePkFile);
  await assert.rejects(removeWorktree({ pathKey: stagePkKey }), /принадлежность не подтверждена/);
  assert.equal(text(path.join(stageCopy.path, 'wip.txt')), 'stage-wip\n');
  assert.deepEqual(await removeWorktree({ basePath: goneBase, root: stageCopy.root }), { removed: true });
  assert.equal(existsSync(stageCopy.root), false);

  // 4. (fc97687c181e) On a case-sensitive volume, removing `r8-task` with platform overridden to `darwin`
  // must keep unavailable `r8-Task` registered
  await t.test('case-sensitive volume keeps different-case registration when platform is darwin', async (st) => {
    const probeDir = mkdtempSync(path.join(sandbox, 'r8-cs-probe-'));
    writeFileSync(path.join(probeDir, 'probe-a'), 'a\n');
    const isCaseSensitive = !existsSync(path.join(probeDir, 'PROBE-A'));
    rmSync(probeDir, { recursive: true, force: true });
    if (!isCaseSensitive) {
      st.skip('sandbox volume is case-insensitive');
      return;
    }

    const r8CsRepo = path.join(sandbox, 'r8-cs-repo');
    mkdirSync(path.join(r8CsRepo, 'sub'), { recursive: true });
    writeFileSync(path.join(r8CsRepo, 'sub', 'a.txt'), 'v1\n');
    sh(r8CsRepo, 'init', '-q'); sh(r8CsRepo, 'add', '-A'); sh(r8CsRepo, 'commit', '-qm', 'c1');
    const csBase = path.join(r8CsRepo, 'sub');

    const upperCopy = await createWorktree({ basePath: csBase, name: 'r8-Task' });
    const lowerCopy = await createWorktree({ basePath: csBase, name: 'r8-task' });
    const upperAside = path.join(sandbox, 'r8-Task-aside');
    renameSync(upperCopy.root, upperAside);
    assert.equal(registered(r8CsRepo, upperCopy.root), true);
    assert.equal(registered(r8CsRepo, lowerCopy.root), true);

    const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      assert.deepEqual(await removeWorktree({ basePath: csBase, root: lowerCopy.root }), { removed: true });
    } finally {
      if (prevPlatform) {
        Object.defineProperty(process, 'platform', prevPlatform);
      }
    }

    assert.equal(existsSync(lowerCopy.root), false);
    assert.equal(registered(r8CsRepo, lowerCopy.root), false);
    assert.equal(registered(r8CsRepo, upperCopy.root), true, 'unavailable r8-Task registration stays intact');

    renameSync(upperAside, upperCopy.root);
    assert.deepEqual(await removeWorktree({ basePath: csBase, root: upperCopy.root }), { removed: true });
    assert.equal(registered(r8CsRepo, upperCopy.root), false);
  });
});

test('rework round 9 regressions: a missing copy folder with an unreachable source repository keeps the pathKey record until git confirms the registration and lock are gone', async () => {
  const { createHash } = await import('node:crypto');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const registered = (repoRoot: string, wtRoot: string) => sh(repoRoot, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .some(line => norm(line.slice('worktree '.length)) === norm(wtRoot));

  const r9Repo = path.join(sandbox, 'r9-offline-repo');
  mkdirSync(path.join(r9Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r9Repo, 'sub', 'a.txt'), 'v1\n');
  sh(r9Repo, 'init', '-q'); sh(r9Repo, 'add', '-A'); sh(r9Repo, 'commit', '-qm', 'c1');
  const base = path.join(r9Repo, 'sub');
  const key = 'pk-r9-source-offline';
  const recordFile = path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(key).digest('hex')}.json`);

  const copy = await createWorktree({ basePath: base, name: 'r9-offline', pathKey: key });
  sh(r9Repo, 'worktree', 'lock', '--reason', 'kept', copy.root);
  // The copy folder is gone, and the disk that holds the source repository (base and git folder) is unmounted.
  const copyAside = path.join(sandbox, 'r9-offline-copy-aside');
  renameSync(copy.root, copyAside);
  const repoAside = path.join(sandbox, 'r9-offline-repo-aside');
  renameSync(r9Repo, repoAside);

  await assert.rejects(removeWorktree({ pathKey: key }), /недоступны, запись оставлена для повтора/);
  assert.equal(existsSync(recordFile), true, 'the pathKey record stays while the source repository is unreachable');
  await assert.rejects(removeWorktree({ pathKey: key }), /недоступны/, 'a retry while offline still fails');
  assert.equal(existsSync(recordFile), true);

  // The disk comes back with the registration and its lock: cleanup must now see the lock, not report success.
  renameSync(repoAside, r9Repo);
  assert.equal(registered(r9Repo, copy.root), true, 'the registration came back with the disk');
  await assert.rejects(removeWorktree({ pathKey: key }), /заблокирована в git/);
  assert.equal(existsSync(recordFile), true);
  sh(r9Repo, 'worktree', 'unlock', copy.root);
  assert.deepEqual(await removeWorktree({ pathKey: key }), { removed: true });
  assert.equal(existsSync(recordFile), false);
  assert.equal(registered(r9Repo, copy.root), false);
  rmSync(copyAside, { recursive: true, force: true });
});

test('rework round 10 regressions: a source repository replaced by a new clone at the same path never authorizes removing a locked copy', async () => {
  const { createHash } = await import('node:crypto');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const registered = (repoRoot: string, wtRoot: string) => sh(repoRoot, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .some(line => norm(line.slice('worktree '.length)) === norm(wtRoot));
  const recordFileFor = (key: string) => path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(key).digest('hex')}.json`);
  const legacyDir = path.join(worktreesRoot(), '.legacy-cleanup');
  const findLegacyRecord = (wtRoot: string) => existsSync(legacyDir)
    ? readdirSync(legacyDir)
      .map(name => path.join(legacyDir, name))
      .find(file => (JSON.parse(readFileSync(file, 'utf8')) as { root?: string }).root === wtRoot)
    : undefined;

  const r10Repo = path.join(sandbox, 'r10-replaced-repo');
  const r10Aside = path.join(sandbox, 'r10-replaced-repo-original');
  const r10Clone = path.join(sandbox, 'r10-replaced-repo-clone');
  mkdirSync(path.join(r10Repo, 'sub'), { recursive: true });
  writeFileSync(path.join(r10Repo, 'sub', 'a.txt'), 'v1\n');
  sh(r10Repo, 'init', '-q'); sh(r10Repo, 'add', '-A'); sh(r10Repo, 'commit', '-qm', 'c1');
  const base = path.join(r10Repo, 'sub');
  // The original repository moves away and a fresh clone takes its path: same `.git` path, another folder.
  const replaceWithClone = () => {
    renameSync(r10Repo, r10Aside);
    execFileSync('git', ['clone', '-q', r10Aside, r10Repo]);
  };
  const restoreOriginal = () => {
    renameSync(r10Repo, r10Clone);
    renameSync(r10Aside, r10Repo);
    rmSync(r10Clone, { recursive: true, force: true });
  };

  // 1. A locked pathKey copy that still has its `.git`: the new clone does not know it, so its silence is no permission.
  const keyGit = 'pk-r10-replaced-with-git';
  const withGit = await createWorktree({ basePath: base, name: 'r10-with-git', pathKey: keyGit });
  const savedRecord = JSON.parse(readFileSync(recordFileFor(keyGit), 'utf8')) as { gitCommonDir?: string; gitCommonDirIdentity?: { dev?: string; ino?: string } };
  assert.ok(savedRecord.gitCommonDir, 'the record saves the source git folder');
  assert.ok(savedRecord.gitCommonDirIdentity?.dev && savedRecord.gitCommonDirIdentity?.ino, 'the record saves the identity of the source git folder');
  sh(r10Repo, 'worktree', 'lock', '--reason', 'kept', withGit.root);
  writeFileSync(path.join(withGit.root, 'sub', 'unsaved.txt'), 'keep-with-git\n');

  // 2. A locked pathKey copy whose `.git` an earlier attempt already deleted.
  const keyNoGit = 'pk-r10-replaced-without-git';
  const noGit = await createWorktree({ basePath: base, name: 'r10-no-git', pathKey: keyNoGit });
  sh(r10Repo, 'worktree', 'lock', '--reason', 'kept', noGit.root);
  unlinkSync(path.join(noGit.root, '.git'));
  writeFileSync(path.join(noGit.root, 'unsaved.txt'), 'keep-no-git\n');

  // 3. A locked pathKey copy whose folder is already gone: the record must outlive the new clone's silence.
  const keyGone = 'pk-r10-replaced-folder-gone';
  const gone = await createWorktree({ basePath: base, name: 'r10-gone', pathKey: keyGone });
  sh(r10Repo, 'worktree', 'lock', '--reason', 'kept', gone.root);
  const goneAside = path.join(sandbox, 'r10-gone-aside');
  renameSync(gone.root, goneAside);

  // 4. A locked legacy { basePath, root } copy with a cleanup record left by a refused removal, `.git` deleted since.
  const legacy = await createWorktree({ basePath: base, name: 'r10-legacy' });
  sh(r10Repo, 'worktree', 'lock', '--reason', 'kept', legacy.root);
  await assert.rejects(removeWorktree({ basePath: base, root: legacy.root }), /заблокирована в git/);
  const legacyRecordFile = findLegacyRecord(legacy.root);
  assert.ok(legacyRecordFile, 'a refused legacy removal saves its cleanup record');
  const legacyRecord = JSON.parse(readFileSync(legacyRecordFile, 'utf8')) as { gitCommonDirIdentity?: unknown };
  assert.ok(legacyRecord.gitCommonDirIdentity, 'the legacy cleanup record saves the identity of the source git folder');
  unlinkSync(path.join(legacy.root, '.git'));
  writeFileSync(path.join(legacy.root, 'unsaved.txt'), 'keep-legacy\n');

  replaceWithClone();
  assert.equal(existsSync(path.join(r10Repo, '.git')), true, 'the new clone has a .git folder at the saved path');
  assert.equal(registered(r10Repo, withGit.root), false, 'the new clone knows nothing of the copies');

  await assert.rejects(removeWorktree({ pathKey: keyGit }), /репозиторий заменён/);
  assert.equal(text(path.join(withGit.root, 'sub', 'unsaved.txt')), 'keep-with-git\n', 'the copy with .git keeps its files');
  assert.equal(existsSync(recordFileFor(keyGit)), true, 'its pathKey record stays');

  await assert.rejects(removeWorktree({ pathKey: keyNoGit }), /репозиторий заменён/);
  assert.equal(text(path.join(noGit.root, 'unsaved.txt')), 'keep-no-git\n', 'the copy without .git keeps its files');
  assert.equal(existsSync(recordFileFor(keyNoGit)), true, 'its pathKey record stays');

  await assert.rejects(removeWorktree({ pathKey: keyGone }), /репозиторий заменён/);
  assert.equal(existsSync(recordFileFor(keyGone)), true, 'a record of a missing copy folder stays');

  await assert.rejects(removeWorktree({ basePath: base, root: legacy.root }), /репозиторий заменён/);
  assert.equal(text(path.join(legacy.root, 'unsaved.txt')), 'keep-legacy\n', 'the legacy copy keeps its files');
  assert.equal(existsSync(legacyRecordFile), true, 'the legacy cleanup record stays');

  // A retry with the same pathKey refuses to wipe the copy as well.
  await assert.rejects(createWorktree({ basePath: base, name: 'r10-with-git', pathKey: keyGit }));
  assert.equal(text(path.join(withGit.root, 'sub', 'unsaved.txt')), 'keep-with-git\n');

  // The original repository comes back: its locks are still there and are respected, then cleanup goes through.
  restoreOriginal();
  renameSync(goneAside, gone.root);
  for (const root of [withGit.root, noGit.root, gone.root, legacy.root]) {
    assert.equal(registered(r10Repo, root), true, `the original repository still registers ${root}`);
  }
  await assert.rejects(removeWorktree({ pathKey: keyGit }), /заблокирована в git/);
  for (const root of [withGit.root, noGit.root, gone.root, legacy.root]) {
    sh(r10Repo, 'worktree', 'unlock', root);
  }
  assert.deepEqual(await removeWorktree({ pathKey: keyGit }), { removed: true });
  assert.deepEqual(await removeWorktree({ pathKey: keyNoGit }), { removed: true });
  assert.deepEqual(await removeWorktree({ pathKey: keyGone }), { removed: true });
  assert.deepEqual(await removeWorktree({ basePath: base, root: legacy.root }), { removed: true });
  for (const root of [withGit.root, noGit.root, gone.root, legacy.root]) {
    assert.equal(existsSync(root), false, `${root} is removed`);
    assert.equal(registered(r10Repo, root), false, `${root} is unregistered`);
  }
  for (const key of [keyGit, keyNoGit, keyGone]) assert.equal(existsSync(recordFileFor(key)), false);
  assert.equal(existsSync(legacyRecordFile), false);
});

test('removeWorktree by pathKey checks saved admin lock and gitdir backlink before deleting files', async () => {
  const { createHash } = await import('node:crypto');
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
  const repo = path.join(sandbox, 'r11-gitdir-mismatch');
  mkdirSync(path.join(repo, 'sub'), { recursive: true });
  writeFileSync(path.join(repo, 'sub', 'a.txt'), 'v1\n');
  sh(repo, 'init', '-q'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'c1');
  const base = path.join(repo, 'sub');
  const recordFileFor = (key: string) =>
    path.join(worktreesRoot(), '.path-keys', `${createHash('sha256').update(key).digest('hex')}.json`);

  // 1. Locked copy whose saved admin gitdir was retargeted to another path must keep files and pathKey record
  const keyLocked = 'pk-gitdir-mismatch-locked';
  const lockedCopy = await createWorktree({ basePath: base, name: 'gitdir-locked', pathKey: keyLocked });
  const lockedAdminDir = sh(lockedCopy.root, 'rev-parse', '--path-format=absolute', '--git-dir');
  const savedLockedGitdir = readFileSync(path.join(lockedAdminDir, 'gitdir'), 'utf8');
  writeFileSync(path.join(lockedCopy.path, 'unsaved.txt'), 'keep-locked-mismatch\n');
  sh(repo, 'worktree', 'lock', lockedCopy.root);
  writeFileSync(path.join(lockedAdminDir, 'gitdir'), path.join(sandbox, 'other-wt-locked', '.git') + '\n', 'utf8');

  await assert.rejects(removeWorktree({ pathKey: keyLocked }), /заблокирована в git/);
  assert.equal(text(path.join(lockedCopy.path, 'unsaved.txt')), 'keep-locked-mismatch\n', 'locked copy files survive mismatched gitdir');
  assert.equal(existsSync(recordFileFor(keyLocked)), true, 'pathKey record stays on locked mismatch');

  // 2. Unlocked copy whose saved admin gitdir points elsewhere is also refused before deleting files
  unlinkSync(path.join(lockedAdminDir, 'locked'));
  await assert.rejects(removeWorktree({ pathKey: keyLocked }), /не принадлежит копии/);
  assert.equal(text(path.join(lockedCopy.path, 'unsaved.txt')), 'keep-locked-mismatch\n', 'unlocked copy files survive mismatched gitdir');
  assert.equal(existsSync(recordFileFor(keyLocked)), true, 'pathKey record stays on unlocked mismatch');

  // Restore original gitdir and confirm normal lock + cleanup still works
  writeFileSync(path.join(lockedAdminDir, 'gitdir'), savedLockedGitdir, 'utf8');
  sh(repo, 'worktree', 'lock', lockedCopy.root);
  // 3. Locked copy whose gitdir file was removed (so git worktree list misses it) still refuses before deleting files
  unlinkSync(path.join(lockedAdminDir, 'gitdir'));
  await assert.rejects(removeWorktree({ pathKey: keyLocked }), /заблокирована в git/);
  assert.equal(text(path.join(lockedCopy.path, 'unsaved.txt')), 'keep-locked-mismatch\n', 'locked copy files survive missing gitdir');
  assert.equal(existsSync(recordFileFor(keyLocked)), true);

  writeFileSync(path.join(lockedAdminDir, 'gitdir'), savedLockedGitdir, 'utf8');
  sh(repo, 'worktree', 'unlock', lockedCopy.root);
  assert.deepEqual(await removeWorktree({ pathKey: keyLocked }), { removed: true });
  assert.equal(existsSync(lockedCopy.root), false);
  assert.equal(existsSync(recordFileFor(keyLocked)), false);
});
