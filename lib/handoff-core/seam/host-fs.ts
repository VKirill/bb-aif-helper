import { RuntimeExecutionError } from "../runtime/errors.js";
import { hostForPath } from "./bindings.js";
import { callHost } from "./host-client.js";

export function existsSync(targetPath: string): Promise<boolean> {
  const binding = hostForPath(targetPath);
  if (!binding) {
    return Promise.reject(
      new RuntimeExecutionError(
        `No host binding found for path: ${targetPath}`,
        undefined,
        "transport",
      ),
    );
  }
  return callHost("hwaFileExists", targetPath, {
    projectRoot: binding.rootPath,
    targetPath,
  });
}

export async function readFileSync(
  targetPath: string,
  encoding: BufferEncoding = "utf8",
): Promise<string> {
  if (encoding !== "utf8" && encoding !== "utf-8") {
    throw new Error(`Unsupported encoding for host readFileSync: ${encoding}`);
  }
  const binding = hostForPath(targetPath);
  if (!binding) {
    throw new RuntimeExecutionError(
      `No host binding found for path: ${targetPath}`,
      undefined,
      "transport",
    );
  }
  const text = await callHost("hwaReadTextFile", targetPath, {
    projectRoot: binding.rootPath,
    targetPath,
  });
  if (text === null) {
    const err = new Error(`ENOENT: no such file or directory, open '${targetPath}'`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  return text;
}
