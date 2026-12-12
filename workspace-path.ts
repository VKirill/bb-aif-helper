/** Detect macOS/Windows path roots that are case-insensitive regardless of the BB server host OS (R22-05). */
export function isCaseInsensitivePathHint(value: string): boolean {
  const p = value.replaceAll('\\', '/');
  return (
    /^[A-Za-z]:/.test(p) ||
    /^\/(?:users|volumes|applications)(?:\/|$)/i.test(p) ||
    /^\/private\/(?:tmp|var)(?:\/|$)/i.test(p)
  );
}

/** Normalize workspace directory paths across macOS /private symlinks, trailing slashes and macOS/Windows casing. */
export function normalizeWorkspaceDir(
  value: string,
  caseInsensitive?: boolean,
): string {
  let p = value.replaceAll('\\', '/').replace(/\/+$/, '');
  const effectiveCaseInsensitive =
    caseInsensitive !== undefined
      ? caseInsensitive || /^[A-Za-z]:/.test(p)
      : isCaseInsensitivePathHint(p) ||
        (typeof process !== 'undefined' && (process.platform === 'win32' || process.platform === 'darwin'));
  if (/^\/private\/var\//i.test(p)) p = '/var/' + p.slice('/private/var/'.length);
  else if (/^\/private\/tmp\//i.test(p)) p = '/tmp/' + p.slice('/private/tmp/'.length);
  else if (/^\/private\/tmp$/i.test(p)) p = '/tmp';
  else if (/^\/private\/var$/i.test(p)) p = '/var';
  return effectiveCaseInsensitive ? p.toLowerCase() : p;
}

/** Compare workspace paths across macOS /private symlinks, trailing slashes and macOS/Windows casing. */
export function sameWorkspaceDir(
  a: string | null | undefined,
  b: string | null | undefined,
  caseInsensitive?: boolean,
): boolean {
  if (!a || !b) return false;
  const effectiveCaseInsensitive =
    caseInsensitive !== undefined
      ? caseInsensitive
      : isCaseInsensitivePathHint(a) || isCaseInsensitivePathHint(b)
        ? true
        : undefined;
  return (
    normalizeWorkspaceDir(a, effectiveCaseInsensitive) ===
    normalizeWorkspaceDir(b, effectiveCaseInsensitive)
  );
}
