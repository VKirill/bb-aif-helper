import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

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
