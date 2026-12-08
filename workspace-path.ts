/** Compare workspace paths across macOS /private symlinks, trailing slashes and macOS/Windows casing. */
export function sameWorkspaceDir(
  a: string | null | undefined,
  b: string | null | undefined,
  caseInsensitive = typeof process !== 'undefined' && (process.platform === 'win32' || process.platform === 'darwin'),
): boolean {
  if (!a || !b) return false;
  const norm = (value: string) => {
    let p = value.replaceAll('\\', '/').replace(/\/+$/, '');
    if (p.startsWith('/private/var/')) p = p.slice('/private'.length);
    else if (p.startsWith('/private/tmp/')) p = p.slice('/private'.length);
    else if (p === '/private/tmp') p = '/tmp';
    else if (p === '/private/var') p = '/var';
    return (caseInsensitive || /^[A-Za-z]:/.test(p)) ? p.toLowerCase() : p;
  };
  return norm(a) === norm(b);
}
