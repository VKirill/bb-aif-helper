import path from "node:path";

function isWindowsPath(rawPath: string): boolean {
  return /^[A-Za-z]:/.test(rawPath) || /^\\\\/.test(rawPath);
}

function selectImpl(rawPath: string) {
  return isWindowsPath(rawPath) ? path.win32 : path.posix;
}

export function isAbsolute(targetPath: string): boolean {
  if (!targetPath) return false;
  return selectImpl(targetPath).isAbsolute(targetPath);
}

export function resolve(basePath: string, ...segments: string[]): string {
  if (!basePath || !isAbsolute(basePath)) {
    throw new Error(
      `host-path.resolve requires an absolute first argument, received: ${JSON.stringify(basePath)}`,
    );
  }
  return selectImpl(basePath).resolve(basePath, ...segments);
}

export function join(basePath: string, ...segments: string[]): string {
  if (!basePath || !isAbsolute(basePath)) {
    throw new Error(
      `host-path.join requires an absolute first argument, received: ${JSON.stringify(basePath)}`,
    );
  }
  return selectImpl(basePath).join(basePath, ...segments);
}

export function dirname(targetPath: string): string {
  return selectImpl(targetPath).dirname(targetPath);
}

export function basename(targetPath: string, suffix?: string): string {
  return selectImpl(targetPath).basename(targetPath, suffix);
}

export function relative(fromPath: string, toPath: string): string {
  const impl =
    isWindowsPath(fromPath) || isWindowsPath(toPath) ? path.win32 : path.posix;
  return impl.relative(fromPath, toPath);
}
