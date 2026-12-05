import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const skills = join(dirname(fileURLToPath(import.meta.resolve('ai-factory/package.json'))), 'skills');

export async function installTestSkills(root: string, ...names: ('aif-plan' | 'aif-review')[]) {
  const skillsDir = '.codex/skills';
  await writeFile(join(root, '.ai-factory.json'), JSON.stringify({ agents: [{ id: 'codex', skillsDir }] }));
  for (const name of names) {
    const target = join(root, skillsDir, name);
    await mkdir(target, { recursive: true });
    await cp(join(skills, name), target, { recursive: true });
    if (name === 'aif-plan') {
      // The Codex installer renders skill commands with a dollar prefix in Markdown.
      const format = join(target, 'references', 'TASK-FORMAT.md');
      const text = await readFile(format, 'utf8');
      await writeFile(format, text.replaceAll('/aif-', '$aif-'));
    }
  }
}

export async function reviewProject(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'handoff-review-project-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await installTestSkills(root, 'aif-review');
  return root;
}
