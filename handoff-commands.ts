import { Parser, type Node } from 'commonmark';
import type { Manifest } from './handoff-plan-model.ts';
import { parsePlanTasksWithDetails } from './parallel-plan.ts';

const shellFence = /^([ \t]*)((`|~)\3{2,})[ \t]*([^ \t\r\n]*)[^\r\n]*\r?\n([\s\S]*?)^[ \t]*\2\3*[ \t]*\r?$/gm;
const standaloneCheck = /^(?:true|false|test|\[|pytest|(?:npx[ \t]+)?(?:tsc|eslint|jest|vitest)|node[ \t]+(?:--check|--test|-e|--eval)|(?:npm|pnpm|yarn|bun)(?:[ \t]+run)?[ \t]+(?:test|lint|typecheck|build)(?::[\w-]+)?|(?:go|cargo)[ \t]+test|make[ \t]+(?:check|test)|bb[ \t]+plugin[ \t]+build)(?=[ \t]|$)/;
const literalArgs = /^(?:[ \t]+(?:[\w./:=+%,@*?\[\]-]+|'[^']*'|"[^"$`\\]*"))*[ \t]*$/;
const labelled = /(?:^|[^\p{L}\p{N}_])(?:Проверк[аи]|Verification|Checks?):[ \t]*$/iu;
const verificationHeading = /^[ \t]*#{2,6}[ \t]+(?:Проверк[аи]|Verification|Checks?)(?:[ \t]+#+)?[ \t]*$/iu;
const outOfScope = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*|__)?(?:out[ \t]+of[ \t]+scope|вне[ \t]+(?:объ[её]ма|скоупа|границ)|за[ \t]+границ(?:ами|ей))(?:\*\*|__)?(?:[ \t]*[:—–]|[ \t]*(?:#+[ \t]*)?$)/iu;
const instruction = /(?:^|[^\p{L}\p{N}_])(?:run|execute|verify with|выполнить|выполните|запустить|запустите|прогнать|прогон|проверить командой)(?:\s+(?:the following|commands?|checks?|команд[ауые]|проверку))?[ \t]*:?[ \t]*$/iu;
const continuation = /^[ \t]*(?:[,;][ \t]*|(?:[,;][ \t]*)?(?:and then|and|then|а затем|затем|и)[ \t]+)$/iu;
const codeSpan = /(?<!`)`([^`\r\n]+)`(?!`)/g;
const listItem = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const commandResult = /^[ \t]*(?:[.]?[ \t]*$|[,;]|(?:and|then|и|затем|(?:(?:must|should)[ \t]+)?(?:exit(?:s)?|return(?:s)?|pass(?:es)?|succeed(?:s)?)|успешн\p{L}*|проход\p{L}*|пройд\p{L}*|заверш\p{L}*|возвращ\p{L}*|долж\p{L}*)(?=[ \t.!]|$))/iu;
const commandSpan = /^(?:[a-zA-Z_][\w]*=(?:"[^"]*"|'[^']*'|[^ \t"']*)[ \t]+)*(?:(?:\.\/|\/)[\w./-]+(?:\s|$)|[a-z][\w./-]*[ \t]+\S|(?:make|pytest|tsc|eslint|jest|vitest|true|false)$)/;
const independentChecks = /(?:\b(?:checks?|commands?|tests?)\b.*\b(?:separately|independently)\b|\b(?:separate|independent)[ \t]+(?:checks?|commands?|tests?)\b|(?:проверк|команд|тест)\p{L}*.*(?:отдельн|независим)\p{L}*|(?:отдельн|независим)\p{L}*.*(?:проверк|команд|тест)\p{L}*)/iu;
const eachMustPass = /\beach[ \t]+(?:command|check)[ \t]+must[ \t]+exit(?:[ \t]+with[ \t]+(?:code|status))?[ \t]+0\b/iu;
const joinedChecks = /\bnot[ \t]+(?:separately|independently)\b/iu;
const executable = /^(?:[a-zA-Z_][\w.-]*|(?:\.\/|\/)[\w./-]+)(?=[ \t]|$)/;
const shellControl = /^(?:alias|bg|bind|break|builtin|cd|command|continue|declare|disown|enable|eval|exec|exit|export|fc|fg|function|getopts|hash|history|if|elif|then|else|fi|case|esac|while|until|for|select|do|done|coproc|let|local|logout|mapfile|popd|pushd|read|readarray|readonly|return|set|shift|shopt|source|time|trap|typeset|ulimit|umask|unalias|unset|wait)$/;

type CheckScope = {item: Node | undefined; level: number | null} & (
  {heading: true} | {checks: true} | {separate: boolean} | {excluded: true}
);
type CheckContext = {
  itemsByLine: (Node | undefined)[];
  headingsByLine: (number | undefined)[];
  exclusionsByLine: ('container' | 'paragraph' | undefined)[];
  item?: Node;
  scopes: CheckScope[];
};

function markdownContext(markdown: string): CheckContext {
  const lines = markdown.split(/\r?\n/);
  const itemsByLine = new Array<Node | undefined>(lines.length);
  const headingsByLine: (number | undefined)[] = [];
  const exclusionsByLine = new Array<'container' | 'paragraph' | undefined>(lines.length);
  const walker = new Parser().parse(markdown).walker();
  for (let event = walker.next(); event; event = walker.next()) {
    if (!event.entering) continue;
    const {node} = event;
    if (node.type === 'item') {
      const [[first], [last]] = node.sourcepos;
      itemsByLine.fill(node, first - 1, last);
    }
    if (node.type === 'heading' || node.type === 'paragraph') {
      const first = node.sourcepos[0][0] - 1;
      if (node.type === 'heading') headingsByLine[first] = node.level;
      if (!outOfScope.test(lines[first]?.replace(listItem, '') ?? '')) continue;
      const itemTitle = node.parent?.type === 'item' && node.parent.firstChild === node;
      if (node.type === 'heading' || itemTitle) exclusionsByLine[first] = 'container';
      else exclusionsByLine.fill('paragraph', first, node.sourcepos[1][0]);
    }
  }
  return {itemsByLine,headingsByLine,exclusionsByLine,scopes:[]};
}

function enterItem(context: CheckContext, line: number) {
  const item = context.itemsByLine[line];
  if (item === context.item) return item;
  context.item = item;
  const parents = new Set<Node>();
  for (let node = item; node; node = node.parent ?? undefined) parents.add(node);
  context.scopes = context.scopes.filter(scope => !scope.item || parents.has(scope.item));
  return item;
}

function columnWidth(text: string) {
  return [...text].reduce((column, char) => char === '\t' ? column + 4 - column % 4 : column + 1, 0);
}

function shellMode(context: CheckContext) {
  return context.scopes.find(scope => 'separate' in scope)?.separate;
}

function excludesChecks(context: CheckContext) {
  return context.scopes.some(scope => 'excluded' in scope);
}

function inline(lines: string[], firstLine: number, includeInline: boolean, context: CheckContext) {
  const commands: string[] = [];
  for (const [index,line] of lines.entries()) {
    if (!line.trim()) continue;
    const lineNumber = firstLine + index;
    const item = enterItem(context, lineNumber);
    const content = line.replace(listItem, '');
    const level = context.headingsByLine[lineNumber];
    if (level !== undefined) {
      context.scopes = context.scopes.filter(scope => scope.item !== item || scope.level === null || scope.level < level);
      context.scopes.unshift({item,level,heading:true});
    }
    const exclusion = context.exclusionsByLine[lineNumber];
    if (exclusion === 'container') {
      context.scopes.unshift({item,level:level ?? null,excluded:true});
    }
    if (exclusion === 'paragraph' || excludesChecks(context)) continue;
    if (verificationHeading.test(content) || labelled.test(content)) {
      context.scopes.unshift({item,level:level ?? 6,checks:true});
      continue;
    }
    if (independentChecks.test(content) || eachMustPass.test(content)) {
      const currentLevel = context.scopes.find(scope => 'heading' in scope)?.level ?? 6;
      context.scopes.unshift({item,level:currentLevel,separate:!joinedChecks.test(content)});
    }
    const declared = context.scopes.some(scope => 'checks' in scope) || shellMode(context) === true;
    let end = 0;
    let previousCommand = false;
    for (const match of line.matchAll(codeSpan)) {
      const before = line.slice(end, match.index);
      const command = match[1].trim();
      const leading = end === 0 && !before.replace(listItem, '').trim();
      end = match.index + match[0].length;
      previousCommand = Boolean(command) && (
        labelled.test(before) || instruction.test(before) && (includeInline || declared) ||
        commandSpan.test(command) && (
          previousCommand && continuation.test(before) ||
          leading && (declared || includeInline && commandResult.test(line.slice(end)))
        )
      );
      if (previousCommand) commands.push(command);
    }
  }
  return commands;
}

export function markdownOutsideFences(markdown: string) {
  return markdown.replace(shellFence, block => block.replace(/[^\r\n]/g, ' '));
}

function shellLines(body: string, indent: string) {
  const width = columnWidth(indent);
  return body.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map(line => {
    let column = 0;
    let start = 0;
    while (column < width && (line[start] === ' ' || line[start] === '\t')) {
      column += line[start] === '\t' ? 4 - column % 4 : 1;
      start++;
    }
    return ' '.repeat(Math.max(0, column - width)) + line.slice(start);
  });
}

export function parseCheckCommands(markdown: string, includeInline = false) {
  const commands: string[] = [];
  let end = 0;
  let firstLine = 0;
  let ambiguous = false;
  const context = markdownContext(markdown);
  for (const match of markdown.matchAll(shellFence)) {
    const before = markdown.slice(end, match.index).split(/\r?\n/);
    commands.push(...inline(before, firstLine, includeInline, context));
    firstLine += before.length - 1;
    enterItem(context, firstLine);
    const excluded = context.exclusionsByLine[firstLine] === 'paragraph' || excludesChecks(context);
    firstLine += match[0].split('\n').length - 1;
    end = match.index + match[0].length;
    if (excluded || !/^(?:sh|bash|shell)$/i.test(match[4])) continue;
    const lines = shellLines(match[5], match[1]);
    const checks = lines.map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    if (!checks.length) continue;
    const separate = shellMode(context);
    // shortcut: known check invocations or an explicit declaration split a fence, use separate fences for other independent checks.
    const independent = separate !== false && checks.every(line => {
      const invocation = standaloneCheck.exec(line) ?? (separate ? executable.exec(line) : null);
      return invocation && !shellControl.test(invocation[0]) && literalArgs.test(line.slice(invocation[0].length));
    });
    if (separate && !independent) ambiguous = true;
    commands.push(...(independent ? checks : [lines.join('\n')]));
  }
  commands.push(...inline(markdown.slice(end).split(/\r?\n/), firstLine, includeInline, context));
  return {commands:[...new Set(commands)],ambiguous};
}

export function checkCommandsInMarkdown(markdown: string, includeInline = false) {
  return parseCheckCommands(markdown,includeInline).commands;
}

export const isPostPushCheck = (command: string) =>
  /(?:^|[\s;&|])(?:test-bench\b|git\s+push\b|npm\s+publish\b|gh\s+(?:pr|release)\s+create\b)/i.test(command.trim());

/** Split chained commands (`a && b`) so local checks stay runnable while only post-push checks defer. */
export function splitPostPushChecks(commands: readonly string[]): { local: string[]; deferred: string[] } {
  const local = new Set<string>();
  const deferred = new Set<string>();
  for (const command of commands) {
    const parts = splitChainedCheckCommands(command);
    if (parts && parts.length > 1 && parts.some(isPostPushCheck) && parts.some(p => !isPostPushCheck(p))) {
      for (const part of parts) {
        if (isPostPushCheck(part)) deferred.add(part);
        else local.add(part);
      }
      continue;
    }
    if (isPostPushCheck(command)) deferred.add(command);
    else local.add(command);
  }
  return { local: [...local], deferred: [...deferred] };
}

// Keep a release check assigned to Review with its Markdown list item, including nested commands.
export function checksByPhase(markdown: string) {
  const lines=markdown.split(/\r?\n/);
  const verify=[...lines], review=new Set<string>(), deferred=new Set<string>();
  const walker=new Parser().parse(markdown).walker();
  for(let event=walker.next();event;event=walker.next()){
    const node=event.node;
    if(!event.entering || node.type!=='item' || node.firstChild?.type!=='paragraph')continue;
    const first=node.sourcepos[0][0]-1, end=node.sourcepos[1][0];
    const intro=lines.slice(first,node.firstChild.sourcepos[1][0]).join(' ').replace(listItem,'').trim();
    if(!/^(?:(?:Give Review\b[^.]*\.\s*)?During Review,?\s+(?:run|execute)\b|(?:На этапе|Во время) Review[, ]+выполн|Review\s*[:—])/i.test(intro))continue;
    const commands=checkCommandsInMarkdown(lines.slice(first,end).join('\n'),true);
    if(!commands.length)continue;
    const split = splitPostPushChecks(commands);
    for (const command of split.deferred) deferred.add(command);
    for (const command of split.local) review.add(command);
    verify.fill('',first,end);
  }
  return {verify:verify.join('\n'),review:[...review],deferred:[...deferred]};
}

export const shellArg = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function unwrapCdToRoot(command: string, root: string): string | null {
  const match = /^cd[ \t]+(?:--[ \t]+)?(?:'([^']+)'|"([^"\\$`]+)"|([^ \t;&|"'`]+))[ \t]*(?:&&|;)[ \t]*(.+)$/s.exec(command.trim());
  if (!match) return null;
  const dir = match[1] ?? match[2] ?? match[3];
  return dir && sameWorkspaceDir(dir, root) ? match[4].trim() : null;
}

export function unwrapShellCommand(actual: string, root?: string): string {
  const unwrapped = unwrapShellPayload(actual) ?? actual;
  return ((root ? unwrapCdToRoot(unwrapped, root) : null) ?? unwrapped).trim();
}

function unwrapShellPayload(actual: string): string | null {
  const posix = /^(?:(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh) -(?:lc|c) (.+)$/s.exec(actual);
  if (posix) {
    const raw = posix[1];
    if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("'\\''", "'");
    if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
    return null;
  }
  const windows = /^(?:"(?:[A-Z]:\\[^"]*\\)?(powershell|pwsh|cmd)\.exe"|(?:[A-Z]:\\[^\s"]*\\)?(powershell|pwsh|cmd)(?:\.exe)?) (.*)$/is.exec(actual);
  if (!windows) return null;
  const cmd = (windows[1] ?? windows[2]).toLowerCase() === 'cmd';
  const suffix = (cmd ? /^(?:\/d )?(?:\/s )?\/c (.+)$/is
    : /^(?:(?:-NoProfile|-NoLogo|-NonInteractive|-ExecutionPolicy (?:AllSigned|Bypass|Default|RemoteSigned|Restricted|Undefined|Unrestricted)) )*-Command (.+)$/is).exec(windows[3]);
  if (!suffix) return null;
  const payload = suffix[1];
  if (payload.startsWith('"') && payload.endsWith('"')) return payload.slice(1, -1);
  if (!cmd && payload.startsWith("'") && payload.endsWith("'")) return payload.slice(1, -1).replaceAll("''", "'");
  return payload;
}

const SAFE_ENV_PREFIX = /^(?:(?:CI|NO_COLOR|FORCE_COLOR|TERM|PYTHONUNBUFFERED)=[^\s;&|'"]+[ \t]+)+/;
const SAFE_TRAILING_REDIR = /(?:[ \t]+(?:<\s*\/dev\/null|2>&1))+$/;
const TEST_RUNNER_CMD = /^(?:(?:uv[ \t]+run[ \t]+)?pytest|(?:\S*python[0-9.]*[ \t]+-m[ \t]+(?:pytest|unittest))|(?:cargo|go)[ \t]+test|(?:npm|pnpm|yarn|bun)(?:[ \t]+run)?[ \t]+test)\b/;
const HARMLESS_VERBOSITY_FLAG = /(?:^|[ \t]+)(?:-[qv]|--quiet|--verbose|--tb=(?:short|line|no)|--no-header)(?=[ \t]|$)/g;

function hasUnquotedPipeOrChain(cmd: string): boolean {
  let inSingle = false, inDouble = false, escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (inSingle || inDouble) continue;
    if (ch === '|' || ch === ';' || ch === '&' || ch === '\n' || ch === '\r') return true;
  }
  return false;
}

function normalizeSafeCommand(cmd: string): string {
  let s = cmd.trim();
  // Strip harmless non-exit-masking redirections (< /dev/null, trailing 2>&1) ONLY when no pipes/chains exist.
  let prev: string;
  do {
    prev = s;
    const strippedRedir = s.replace(SAFE_TRAILING_REDIR, '').trim();
    if (strippedRedir !== s && !hasUnquotedPipeOrChain(strippedRedir)) s = strippedRedir;
  } while (s !== prev);
  if (!hasUnquotedPipeOrChain(s)) {
    s = s.replace(SAFE_ENV_PREFIX, '').trim();
    if (TEST_RUNNER_CMD.test(s)) {
      s = s.replace(HARMLESS_VERBOSITY_FLAG, ' ').replace(/[ \t]{2,}/g, ' ').trim();
    }
  }
  return s;
}

function commandEquivalent(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  if (hasUnquotedPipeOrChain(actual) || hasUnquotedPipeOrChain(expected)) {
    // Allow only stripping trailing `< /dev/null` / `2>&1` when actual itself has no pipes/chains besides those.
    const normA = normalizeSafeCommand(actual);
    const normE = normalizeSafeCommand(expected);
    return normA === normE && !hasUnquotedPipeOrChain(normA) && !hasUnquotedPipeOrChain(normE);
  }
  return normalizeSafeCommand(actual) === normalizeSafeCommand(expected);
}

export function matchesCheckCommand(actual: string, expected: string, root?: string) {
  const doubleQuoted = '"' + expected.replace(/["\\$`]/g, '\\$&') + '"';
  if (commandEquivalent(actual, expected)) return true;
  if (root) {
    const stripped = unwrapCdToRoot(actual, root);
    if (stripped !== null && commandEquivalent(stripped, expected)) return true;
  }
  const posix = /^(?:(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh) -(?:lc|c) (.+)$/s.exec(actual);
  if (posix) {
    if (posix[1] === shellArg(expected) || posix[1] === doubleQuoted) return true;
    const inner = unwrapShellPayload(actual);
    if (inner !== null) {
      if (commandEquivalent(inner, expected)) return true;
      if (root) {
        const stripped = unwrapCdToRoot(inner, root);
        if (stripped !== null && commandEquivalent(stripped, expected)) return true;
      }
    }
    return false;
  }
  const windows = /^(?:"(?:[A-Z]:\\[^"]*\\)?(powershell|pwsh|cmd)\.exe"|(?:[A-Z]:\\[^\s"]*\\)?(powershell|pwsh|cmd)(?:\.exe)?) (.*)$/is.exec(actual);
  if (!windows) return false;
  const cmd = (windows[1] ?? windows[2]).toLowerCase() === 'cmd';
  const suffix = (cmd ? /^(?:\/d )?(?:\/s )?\/c (.+)$/is
    : /^(?:(?:-NoProfile|-NoLogo|-NonInteractive|-ExecutionPolicy (?:AllSigned|Bypass|Default|RemoteSigned|Restricted|Undefined|Unrestricted)) )*-Command (.+)$/is).exec(windows[3]);
  if(!suffix)return false;
  const payload=suffix[1];
  if(payload===expected || payload==='"'+expected+'"')return true;
  if(cmd)return false;
  const quotedArg='"'+expected.replace(/(\\*)"/g,'$1$1\\"').replace(/\\+$/,'$&$&')+'"';
  if (payload===quotedArg || payload==="'"+expected.replaceAll("'","''")+"'"
    || payload==='"'+expected.replace(/[`"$]/g,'`$&')+'"') return true;
  const inner = unwrapShellPayload(actual);
  if (inner !== null) {
    if (commandEquivalent(inner, expected)) return true;
    if (root) {
      const stripped = unwrapCdToRoot(inner, root);
      if (stripped !== null && commandEquivalent(stripped, expected)) return true;
    }
  }
  return false;
}

const statefulSegment = /^(?:(?:cd|pushd|popd|export|unset|set|shopt|umask|source|\.|eval|alias|unalias|ulimit)(?=[ \t]|$)|[a-zA-Z_]\w*=(?:"[^"]*"|'[^']*'|[^ \t"']*)[ \t]*$)/;

/** Split a pure top-level `&&` chain into independent check segments when safe (no state-changing builtins, `||`, `;`, or newlines). */
export function splitChainedCheckCommands(command: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let escaped = false;
  let paren = 0;
  let brace = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; continue; }
    if (ch === "'" && !inDouble && !inBacktick) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle && !inBacktick) { inDouble = !inDouble; continue; }
    if (ch === '`' && !inSingle) { inBacktick = !inBacktick; continue; }
    if (inSingle || inDouble || inBacktick) continue;
    if (ch === '(') { paren++; continue; }
    if (ch === ')') { if (paren > 0) paren--; continue; }
    if (ch === '{') { brace++; continue; }
    if (ch === '}') { if (brace > 0) brace--; continue; }
    if (paren > 0 || brace > 0) continue;
    if (ch === ';' || ch === '\n' || ch === '\r') return null;
    if (ch === '|' && command[i + 1] === '|') return null;
    if (ch === '&' && command[i + 1] === '&') {
      parts.push(command.slice(start, i).trim());
      i++;
      start = i + 1;
    }
  }
  if (inSingle || inDouble || inBacktick || paren > 0 || brace > 0) return null;
  if (!parts.length) return null;
  parts.push(command.slice(start).trim());
  if (parts.some(p => !p || statefulSegment.test(p))) return null;
  return parts;
}

/** Match an expected plan check command against recorded BB command executions, accepting safe top-level `&&` chains executed as separate commands in ascending seq order and optional `cd <root> &&` prefixes. */
export function matchCommandEvidence<T extends { seq: number; command: string; exit: number; cwd?: string }>(
  facts: readonly T[],
  expected: string,
  root?: string,
): T | undefined {
  const ordered = [...facts].sort((a, b) => a.seq - b.seq);
  const matches = (fact: T, target: string) => {
    const effectiveRoot = root ?? fact.cwd;
    if (matchesCheckCommand(fact.command, target, effectiveRoot)) return true;
    // When a pure top-level `&&` chain exited 0, every segment in that chain mathematically exited 0.
    if (fact.exit === 0) {
      const unwrapped = unwrapShellPayload(fact.command) ?? fact.command;
      const body = (effectiveRoot ? unwrapCdToRoot(unwrapped, effectiveRoot) : null) ?? unwrapped;
      const chained = splitChainedCheckCommands(body);
      if (chained && chained.some(seg => matchesCheckCommand(seg, target, effectiveRoot))) return true;
    }
    return false;
  };
  const direct = ordered.reduce<T | undefined>((last, fact) => matches(fact, expected) ? fact : last, undefined);
  const parts = splitChainedCheckCommands(expected);
  if (!parts) return direct;

  const lastDirectFailSeq = ordered.reduce<number>(
    (max, fact) => fact.exit !== 0 && matches(fact, expected) ? Math.max(max, fact.seq) : max,
    -Infinity,
  );
  const lastPartFailSeq = parts.map(part => ordered.reduce<number>(
    (max, fact) => fact.exit !== 0 && matches(fact, part) ? Math.max(max, fact.seq) : max,
    lastDirectFailSeq,
  ));
  let chainedPass: T | undefined;
  for (let end = ordered.length - 1; end >= 0; end--) {
    const last = ordered[end]!;
    if (last.exit !== 0 || last.seq <= lastPartFailSeq[parts.length - 1]! || !matches(last, parts[parts.length - 1]!)) continue;
    let cursor = end;
    let ok = true;
    for (let p = parts.length - 2; p >= 0; p--) {
      let found = -1;
      for (let i = cursor - 1; i >= 0; i--) {
        const candidate = ordered[i]!;
        if (candidate.exit === 0 && candidate.seq > lastPartFailSeq[p]! && matches(candidate, parts[p]!)) {
          found = i;
          break;
        }
      }
      if (found === -1) { ok = false; break; }
      cursor = found;
    }
    if (ok) { chainedPass = last; break; }
  }
  const latestPartFail = ordered.reduce<T | undefined>(
    (last, fact) => fact.exit !== 0 && parts.some(part => matches(fact, part)) ? fact : last,
    undefined,
  );
  const candidates = [direct, chainedPass, latestPartFail].filter((f): f is T => !!f);
  return candidates.sort((a, b) => b.seq - a.seq)[0];
}

export function taskCheckCommands(manifest: Manifest, tasks = manifest.tasks) {
  const entry = tasks.some(task => task.source === manifest.entry)
    ? manifest.documents.find(document => document.path === manifest.entry)
    : undefined;
  const checklist = new Map((entry ? parsePlanTasksWithDetails(entry.text) : []).map(task => [task.id, task.markdown]));
  return tasks.map(task => {
    const markdown = task.source === manifest.entry ? checklist.get(task.id) : undefined;
    return { task, commands: checkCommandsInMarkdown(markdown ?? task.detail) };
  });
}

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
