import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// On Windows the test scripts use the Bash shipped with Git for Windows.
export const testBash = process.platform === 'win32'
  ? resolve(execFileSync('git',['--exec-path'],{encoding:'utf8'}).trim(),'../../../bin/bash.exe')
  : '/bin/bash';
