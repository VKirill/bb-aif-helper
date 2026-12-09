import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  applyAifConfigYamlPatch,
  DEFAULT_AIF_PROJECT_CONFIG,
  parseAifProjectConfig,
  type AifProjectConfigHostResult,
  type AifProjectConfigPatch,
} from './aif-config.ts';

const exec = promisify(execFile);
const CONFIG_REL = '.ai-factory/config.yaml';
const writeQueues = new Map<string, Promise<unknown>>();

function physicalConfigLockKey(configPath: string): string {
  const resolved = path.resolve(configPath);
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? resolved.toLowerCase()
    : resolved;
}

async function serializeConfigWrite<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  const key = physicalConfigLockKey(configPath);
  const current = (writeQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  writeQueues.set(key, current);
  try {
    return await current;
  } finally {
    if (writeQueues.get(key) === current) writeQueues.delete(key);
  }
}

async function gitExitCode(root: string, args: string[]): Promise<number | null> {
  try {
    await exec(
      'git',
      ['--no-optional-locks', '-c', `safe.directory=${root.replaceAll('\\', '/')}`, '-c', 'core.fsmonitor=false', '-C', root, ...args],
      { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true },
    );
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
    return typeof code === 'number' ? code : null;
  }
}

async function resolveSafeConfigPath(rawRoot: string): Promise<{ root: string; configPath: string }> {
  const root = await realpath(rawRoot);
  const st = await stat(root);
  if (!st.isDirectory()) throw new Error('Рабочая папка недоступна.');
  const aifDir = path.join(root, '.ai-factory');
  const dirStat = await lstat(aifDir).catch(() => null);
  if (dirStat?.isSymbolicLink()) {
    throw new Error('Каталог .ai-factory является символической ссылкой.');
  }
  const configPath = path.join(aifDir, 'config.yaml');
  const fileStat = await lstat(configPath).catch(() => null);
  if (fileStat?.isSymbolicLink()) {
    throw new Error('Файл .ai-factory/config.yaml является символической ссылкой.');
  }
  return { root, configPath };
}

async function detectGitFileState(root: string): Promise<{ trackedInGit: boolean | null; gitIgnored: boolean }> {
  const inside = await gitExitCode(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 0) return { trackedInGit: null, gitIgnored: false };
  const [trackedCode, ignoredCode] = await Promise.all([
    gitExitCode(root, ['ls-files', '--error-unmatch', '--', CONFIG_REL]),
    gitExitCode(root, ['check-ignore', '-q', '--', CONFIG_REL]),
  ]);
  const trackedInGit = trackedCode === 0;
  const gitIgnored = !trackedInGit && ignoredCode === 0;
  return { trackedInGit, gitIgnored };
}

export async function readAifProjectConfigHost(rawRoot: string): Promise<AifProjectConfigHostResult> {
  const { root, configPath } = await resolveSafeConfigPath(rawRoot);
  const [metaStat, gitState] = await Promise.all([
    stat(path.join(root, '.ai-factory.json')).then(s => s.isFile(), () => false),
    detectGitFileState(root),
  ]);

  let rawText: string | null = null;
  try {
    const st = await stat(configPath);
    if (!st.isFile() || st.size > 1024 * 1024) {
      return {
        exists: true,
        configured: metaStat,
        ...gitState,
        config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
        error: 'Файл .ai-factory/config.yaml недоступен или превышает 1 MiB.',
      };
    }
    rawText = await readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  if (rawText === null) {
    return {
      exists: false,
      configured: metaStat,
      ...gitState,
      config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
      error: null,
    };
  }

  const parsed = parseAifProjectConfig(rawText);
  return {
    exists: true,
    configured: metaStat,
    ...gitState,
    config: parsed.config,
    error: parsed.error,
  };
}

export async function writeAifProjectConfigHost(
  rawRoot: string,
  patch: AifProjectConfigPatch,
): Promise<AifProjectConfigHostResult> {
  const { root, configPath } = await resolveSafeConfigPath(rawRoot);
  return serializeConfigWrite(configPath, async () => {
    const verified = await resolveSafeConfigPath(root);
    const aifDir = path.dirname(verified.configPath);
    await mkdir(aifDir, { recursive: true });

    let current = '';
    try {
      current = await readFile(verified.configPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    const next = applyAifConfigYamlPatch(current, patch);
    const tmp = path.join(aifDir, `.config.yaml.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, next, 'utf8');
      await rename(tmp, verified.configPath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }

    return readAifProjectConfigHost(verified.root);
  });
}
