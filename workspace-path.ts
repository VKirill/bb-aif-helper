/** Normalize workspace directory paths across macOS /private symlinks, trailing slashes and macOS/Windows casing. */
export function normalizeWorkspaceDir(
  value: string,
  caseInsensitive = typeof process !== 'undefined' && (process.platform === 'win32' || process.platform === 'darwin'),
): string {
  let p = value.replaceAll('\\', '/').replace(/\/+$/, '');
  if (p.startsWith('/private/var/')) p = p.slice('/private'.length);
  else if (p.startsWith('/private/tmp/')) p = p.slice('/private'.length);
  else if (p === '/private/tmp') p = '/tmp';
  else if (p === '/private/var') p = '/var';
  return (caseInsensitive || /^[A-Za-z]:/.test(p)) ? p.toLowerCase() : p;
}

/** Compare workspace paths across macOS /private symlinks, trailing slashes and macOS/Windows casing. */
export function sameWorkspaceDir(
  a: string | null | undefined,
  b: string | null | undefined,
  caseInsensitive = typeof process !== 'undefined' && (process.platform === 'win32' || process.platform === 'darwin'),
): boolean {
  if (!a || !b) return false;
  return normalizeWorkspaceDir(a, caseInsensitive) === normalizeWorkspaceDir(b, caseInsensitive);
}
