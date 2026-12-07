import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const FALLBACK_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.codex/skills', '.gemini/skills'];

// Resolve existing ancestors on the environment host, including checkout aliases.
export async function handoffWorkspace({ root, artifact }: { root: string; artifact: string }) {
  if (path.isAbsolute(artifact) || artifact.split(/[\\/]/).some(part => !part || ['.', '..', '.git'].includes(part))) {
    throw new Error('Недопустимый путь плана.');
  }
  const checkout = await realpath(root);
  let current = checkout;
  let exists = true;
  for (const part of artifact.split(/[\\/]/)) {
    current = path.join(current, part);
    if (!exists) continue;
    try { await lstat(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
      continue;
    }
    current = await realpath(current);
    const relative = path.relative(checkout, current);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Путь плана вне рабочей папки.');
  }
  return { checkout, artifact: current, exists };
}

/** Locate an installed AI Factory SKILL.md inside the workspace checkout for cross-provider fallback. */
export async function resolveSkillFile({ root, skill }: { root: string; skill: string }): Promise<{ path: string | null }> {
  if (!/^aif(?:-[a-z0-9]+)*$/.test(skill)) return { path: null };
  const checkout = await realpath(root).catch(() => null);
  if (!checkout) return { path: null };
  const dirs = new Set<string>();
  try {
    const raw = JSON.parse(await readFile(path.join(checkout, '.ai-factory.json'), 'utf8')) as { agents?: Array<{ skillsDir?: unknown }> };
    for (const agent of raw.agents ?? []) {
      if (typeof agent?.skillsDir === 'string' && agent.skillsDir.trim()) dirs.add(agent.skillsDir.trim());
    }
  } catch { /* no .ai-factory.json or invalid JSON */ }
  for (const d of FALLBACK_SKILL_DIRS) dirs.add(d);
  for (const rawDir of dirs) {
    const clean = rawDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean || clean.split('/').some(p => !p || p === '.' || p === '..' || p === '.git')) continue;
    const candidate = path.join(checkout, clean, skill, 'SKILL.md');
    try {
      const real = await realpath(candidate);
      const rel = path.relative(checkout, real);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      if ((await stat(real)).isFile()) return { path: `${clean}/${skill}/SKILL.md` };
    } catch { /* missing */ }
  }
  return { path: null };
}
