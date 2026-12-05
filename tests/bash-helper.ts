import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

let cached: { exe: string; extraPath: string | null } | null = null;

function resolveBash(): { exe: string; extraPath: string | null } {
  if (cached) return cached;
  if (process.platform !== 'win32') return (cached = { exe: '/bin/bash', extraPath: null });
  const roots = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git'),
    'C:\\Program Files\\Git',
    'C:\\Program Files (x86)\\Git',
  ].filter((p): p is string => !!p);
  const whereGit = spawnSync('where', ['git'], { encoding: 'utf8' });
  for (const line of whereGit.stdout?.split(/\r?\n/) ?? []) {
    const trimmed = line.trim();
    if (trimmed) roots.push(path.dirname(path.dirname(trimmed)));
  }
  for (const root of roots) {
    for (const rel of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
      const exe = path.join(root, rel);
      if (existsSync(exe)) {
        const usrBin = path.join(root, 'usr', 'bin');
        return (cached = { exe, extraPath: existsSync(usrBin) ? usrBin : null });
      }
    }
  }
  return (cached = { exe: 'bash', extraPath: null });
}

export function runBash(args: string[], options?: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'>) {
  const { exe, extraPath } = resolveBash();
  // On Windows, -lc runs /etc/profile which can alter PATH/PWD; -c preserves cwd and Node in PATH.
  const normalizedArgs = process.platform === 'win32' && args[0] === '-lc' ? ['-c', ...args.slice(1)] : args;
  const baseEnv = options?.env ?? process.env;
  const env = extraPath
    ? { ...baseEnv, PATH: `${extraPath}${path.delimiter}${baseEnv.PATH ?? baseEnv.Path ?? ''}` }
    : baseEnv;
  return spawnSync(exe, normalizedArgs, { ...options, env, encoding: 'utf8' });
}
