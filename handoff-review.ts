import { HandoffAttemptError } from './handoff-store.ts';
import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { parseReplyGate } from './gate.ts';
import { GateLedger,attributeRework,gateFacts,normalizeSha,taskIdNum,type GateAttempt,type ManualRework } from './handoff-gates.ts';
import type { HandoffStore } from './handoff-store.ts';
import { checksByPhase,matchCommandEvidence } from './handoff-commands.ts';
import { reportBlock } from './handoff-plan-model.ts';
import { checkCommands, compactBrief, handoffWorkerHeader, skillPrefix } from './handoff-settings.ts';
import type { ResultContext } from './handoff-results.ts';
import type { HandoffRun,GateResult } from './model.ts';

const finding=z.object({id:z.string().regex(/^[\w.-]{1,100}$/),section:z.enum(['critical','suggestion']),text:z.string().trim().min(1),
  files:z.array(z.string()),input:z.string(),expected:z.string(),actual:z.string(),impact:z.string(),evidence:z.string(),
  mandatory:z.boolean(),basisFiles:z.array(z.string()),taskIds:z.array(taskIdNum).optional()});
const observation=z.string().trim().min(1);
const changeTaskIds = z.union([
  z.number().int().positive().transform(v => [String(v)]),
  z.array(z.union([z.number().int().positive().transform(String), z.string().trim().min(1)])).min(1),
  z.string().trim().min(1).transform(v => v.split(/[,;\s/+]+/).filter(Boolean)),
]).transform(list => list.map(s => String(s).replace(/^(?:Task|T)/i, '').trim()).filter(Boolean))
  .refine(list => list.length > 0);
const changeEntry = z.object({ file: z.string(), taskId: changeTaskIds, reason: z.string().trim().min(1), behavior: z.boolean() })
  .transform(({ taskId, ...rest }) => taskId.map(id => ({ ...rest, taskId: id })));
const draft=z.object({candidate:z.string(),round:z.number(),items:z.array(finding),
  observations:z.union([observation,z.array(observation).min(1).transform(lines=>lines.join('\n'))]),
  resolved:z.array(z.object({id:z.string(),evidence:z.string().trim().min(1),basisFiles:z.array(z.string()).min(1)})).default([]),
  changes:z.array(changeEntry).default([]).transform(groups => groups.flat())});
export type Finding=z.infer<typeof finding>;
type Role='review'|'tests'|'security';
const prefixedId=(role:Role,id:string)=>id.startsWith(role+'.')?id:role+'.'+id;
export type Source={role:Role;attempt:string;thread:string;draft:z.infer<typeof draft>;gate:GateResult|null;checks?:{command:string;seq:number;exit:number;output?:string}[]};
export type ReviewPacket={sources:Source[];items:Finding[];candidate:string;round:number;previous:string|null;files:string[];diff:string;base:string};
export function reviewSource(role:Role,a:GateAttempt,run:HandoffRun,_files:string[],tasks:string[]):Source{
  let parsed=parseReplyGate(a.value??'');
  // In Handoff drafts, reviewers occasionally place a shell hint (e.g. `test-bench .`)
  // in `suggested_next.command` instead of `/aif-fix` or `null`. Handoff orchestrates the
  // next step itself, so normalize non-skill hints to `null` while still rejecting skill bypasses.
  if(role!=='tests' && parsed.gate?.gate===role && parsed.gate.status!=='pass'
      && parsed.error?.includes('suggested_next.command')
      && parsed.gate.suggested_next?.command && !/^[/\$]/.test(parsed.gate.suggested_next.command.trim())){
    parsed={...parsed,error:null,gate:{...parsed.gate,suggested_next:{...parsed.gate.suggested_next,command:null}}};
  }
  if(role!=='tests' && (parsed.error||parsed.warning||parsed.gate?.gate!==role))throw new Error('Нет действительного '+role+' gate: '+(parsed.error??parsed.warning??a.id));
  if(parsed.gate?.blockers.some(b=>b.id==='review-validation-failed'))throw new Error('Review ожидает технического результата валидации.');
  const result=draft.parse(reportBlock('handoff-review',role==='tests'?a.value??'':parsed.prose));
  if(normalizeSha(result.candidate)!==run.candidate||result.round!==run.reviewRound)throw new Error('Ответ относится к другой версии Review.');
  if(new Set(result.items.map(f=>prefixedId(role,f.id))).size!==result.items.length)throw new Error('Повторяющийся ID замечания.');
  if(parsed.gate?.blockers.some(b=>!result.items.some(f=>prefixedId(role,f.id)===prefixedId(role,b.id)))){
    throw new Error('Не хватает материалов по блокеру '+role+'.');
  }
  const blockerIds = new Set((parsed.gate?.blockers ?? []).map(b => prefixedId(role, b.id)));
  if (blockerIds.size > 0) {
    result.items = result.items.map(f => blockerIds.has(prefixedId(role, f.id))
      ? { ...f, section: 'critical' as const, mandatory: true }
      : f);
  }
  if(role==='review'&&result.changes.some(v=>!tasks.includes(v.taskId)))throw new Error('Не все изменения сопоставлены с задачей.');
  return {role,attempt:a.id,thread:a.threadId,gate:parsed.gate,draft:result};
}
export function reviewRoles(files:string[],behavior:boolean,tests:boolean,security:boolean):Role[]{
  const testChanges=files.some(f=>/(^|\/)(__tests__|tests?|spec)(\/|$)|[._-](test|spec)[._-]/i.test(f));
  return ['review',...(tests&&(behavior||testChanges)?['tests' as const]:[]),...(security?['security' as const]:[])];
}
const REVIEW_DIFF_SCOPE_RULE =
  "Review scope rule: review ONLY code that changed as part of this task's implementation (the diff introduced by the current plan's tasks). Do NOT audit unrelated files, pre-existing code paths, or broader project concerns. Ignore pre-existing issues unless they are directly aggravated by the change. Your job is to validate the delta, not the whole codebase.";
const format='Before the final gate, return a fenced `handoff-review` JSON block `{candidate, round, observations, changes?, items, resolved?}`. `changes` is optional: include `[{file, taskId, reason, behavior}]` only for files whose task mapping is ambiguous or that alter runtime behavior (do NOT enumerate routine plan-mapped files). `items`: `[{id, section, text, files, input, expected, actual, impact, evidence, mandatory, basisFiles, taskIds?}]`. For every defect list responsible task IDs in `taskIds`; `section` is `"critical"` or `"suggestion"`. For previously reported open findings that are now fixed, return `resolved: [{id, evidence, basisFiles}]` reusing the exact ID with concrete evidence on the current candidate. For PASS set `suggested_next.command` to `null`. Include every gate blocker with its exact ID and evidence. The `tests` role ends with the `handoff-review` block.';
type Helper=(operation:'prepare'|'finish',value:unknown)=>Promise<unknown>;
type CommitOutcome={status:'not_required'|'not_applicable'|'no_changes'|'committed';sha:string|null};
export function savedCommitOutcome(task:{executionOwner?:string;autoQueueCommitStatus?:string|null;commitSha?:string|null}|null,git:boolean):CommitOutcome|null{
  if(task?.executionOwner!=='ai')return {status:'not_required',sha:null};
  const status=task.autoQueueCommitStatus;
  if(status==='committed'){
    if(!task.commitSha||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(task.commitSha))throw new Error('В сохранённом результате коммита отсутствует SHA.');
    return {status,sha:task.commitSha};
  }
  if(status==='not_applicable'||status==='no_changes')return {status,sha:null};
  if(status!=='pending')return {status:'not_required',sha:null};
  return git?null:{status:'not_applicable',sha:null};
}
type ReviewContext=ResultContext & {helper?:Helper;terminalCommit?(base:string,candidate:string):Promise<CommitOutcome>};
type Verdict='accepted'|'rework_requested'|'manual_review_required'|'incomplete';
const marked=(f:Finding)=>/\(confidence: (?:low|medium)\)\s*$/.test(f.text);
export function reviewVerdict(reply:ReturnType<typeof handoffReviewReply>,items:Finding[],decisions:Decisions,round:number,limit:number):{decision:Verdict;reason:string}{
  const gate=reply.gate;
  if(reply.error||reply.warning||gate?.gate!=='review'||gate.blockers.some(b=>b.id==='review-validation-failed'))
    return {decision:'incomplete',reason:reply.error??reply.warning??'Требуется действительное заключение Review и валидатора.'};
  const missing=decisions.filter(d=>d.assessment==='UNCLEAR'&&items.some(i=>i.id===d.id&&i.mandatory));
  const open=gate.blockers.map(b=>b.id+' '+b.summary).concat(missing.map(d=>d.id+' '+d.reason));
  const reason=open.join(' · ') || (gate.status==='warn'?'Замечания Review сохранены.':'Review принят.');
  if(open.length || gate.status==='warn')return {decision:round<limit?'rework_requested':open.length?'manual_review_required':'accepted',reason};
  return {decision:'accepted',reason};
}
const preparedSchema=z.object({workflow_version:z.literal(3),task:z.object({prompt:z.string(),subagent_type:z.string()}).nullable(),review:z.object({items:z.array(finding)}).passthrough(),boundary_warning:z.string().nullable()}).passthrough();
const finishedSchema=z.object({output:z.string(),warnings:z.array(z.string()),counters:z.unknown(),review:z.object({items:z.array(finding)}).passthrough()}).passthrough();
export type SavedReview={finished:z.infer<typeof finishedSchema>;decisions:Decisions;items:Finding[];candidate:string;bbReply?:ReturnType<typeof handoffReviewReply>};
// finishCheck emits its structured gate verbatim as the last fence. Keep the original reply as evidence.
export function handoffReviewReply(finished:{output:string;gate?:unknown;review?:{items:Finding[]}}){
  const fence=(value:unknown)=>'```aif-gate-result\n'+JSON.stringify(value,null,2)+'\n```';
  let output=finished.output;
  const raw=finished.gate;
  if(raw && typeof raw==='object' && 'gate' in raw && raw.gate==='review' && 'status' in raw && raw.status==='pass'
      && 'suggested_next' in raw && raw.suggested_next && typeof raw.suggested_next==='object'
      && 'command' in raw.suggested_next && typeof raw.suggested_next.command==='string'){
    const original=fence(raw);
    if(output.endsWith(original))output=output.slice(0,-original.length)+fence({...raw,suggested_next:{...raw.suggested_next,command:null}});
  }
  const {gate,error,warning,prose}=parseReplyGate(output);
  if(error||warning||gate?.gate!=='review'||!finished.review)return {output,gate,error,warning};
  // The pinned finish helper numbers surviving unmarked critical findings in their final order.
  const critical=finished.review.items.filter(item=>item.section==='critical'&&!marked(item));
  const numbered=gate.blockers.filter(blocker=>/^review-critical-\d+$/.test(blocker.id));
  if(numbered.length!==critical.length||critical.some((item,index)=>{
    const blocker=numbered[index];
    return blocker.id!=='review-critical-'+(index+1)||blocker.summary!==item.text||blocker.file!==(item.files[0]||undefined);
  }))return {output,gate,error:'Не удалось сопоставить блокеры Review со стабильными ID.',warning};
  if(!numbered.length)return {output,gate,error,warning};
  const ids=new Map(numbered.map((blocker,index)=>[blocker.id,critical[index].id]));
  const adapted={...gate,blockers:gate.blockers.map(blocker=>({...blocker,id:ids.get(blocker.id)??blocker.id}))};
  return {output:prose+'\n'+fence(adapted),gate:adapted,error,warning};
}
const validation=z.array(z.object({id:z.string(),verdict:z.enum(['keep','modify','drop']),assessment:z.enum(['REAL','NOT_REAL','UNCLEAR']),
  reason:z.string().trim().min(1),evidence:z.string().trim().min(1),modified:z.string().optional(),severity:z.enum(['critical','suggestion','unchanged']),
  basisFiles:z.array(z.string()).min(1)}));
type Decisions=z.infer<typeof validation>;
export function readValidation(answer:string,packet:Pick<ReviewPacket,'candidate'|'round'>,items:Finding[]){
  const text=answer.trim();
  const hasBlock=/^```handoff-validation\s*$/m.test(text);
  const data:unknown=text.startsWith('{')&&!hasBlock ? JSON.parse(text) : reportBlock('handoff-validation',text);
  const parsed=z.object({candidate:z.literal(packet.candidate),round:z.literal(packet.round),decisions:validation}).parse(data);
  return validatorText(items,parsed.decisions);
}
export function validatorText(items:Finding[],values:unknown){
  const decisions=validation.parse(values);
  if(decisions.length!==items.length||new Set(decisions.map(d=>d.id)).size!==items.length)throw new Error('Валидатор вернул неполный пакет.');
  const lines=items.map((item,i)=>{
    const d=decisions.find(d=>d.id===item.id);
    if(!d||(d.verdict==='modify'&&!d.modified?.trim())||(d.verdict==='drop'&&d.assessment==='REAL')||(d.verdict!=='drop'&&d.assessment==='NOT_REAL'))throw new Error('Несогласованный вердикт '+item.id);
    for(const field of [d.reason,d.evidence,d.modified??''])if(/^[#]{3} Item |^(?:Verdict|Severity|Reason|Modified-text):/m.test(field))throw new Error('Неверные границы позиции '+item.id);
    return ['### Item '+(i+1)+' (section: '+item.section+')','Verdict: '+d.verdict,'Severity: '+d.severity,'Reason: '+d.reason.replace(/\s+/g,' ')+' '+d.evidence.replace(/\s+/g,' '),
      ...(d.verdict==='modify'?['Modified-text: '+d.modified]:[])].join('\n');
  });
  return {decisions,text:lines.join('\n\n')};
}
const REVIEW_DIFF_BUDGET = 60_000;
const CHECK_OBSERVATIONS_BUDGET = 12_000;
const CHECK_ITEMS_BUDGET = 24_000;
const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock)$/i;
const DIFF_HEADER_RE = /^diff (?:--git |worktree |index )/;
const CANDIDATE_HEADER_RE = /^diff (?:worktree|index) ("(?:[^"\\]|\\.)*")/m;
const BINARY_CHUNK_RE = /^(?:Binary blobs |Binary files )/m;

function splitDiffChunks(diff: string): string[] {
  const lines = diff.split('\n');
  const hasDiffHeader = lines.some(line => DIFF_HEADER_RE.test(line));
  const chunks: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    const isStart = hasDiffHeader
      ? DIFF_HEADER_RE.test(line)
      : /^--- (?:a\/|\/dev\/null)/.test(line);
    if (isStart && current.length) {
      chunks.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks.filter(chunk => chunk.trim().length > 0);
}

function diffChunkFile(chunk: string): string {
  const candidate = CANDIDATE_HEADER_RE.exec(chunk)?.[1];
  if (candidate) {
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed === 'string' && parsed) return parsed;
    } catch {}
  }
  const plus = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/m.exec(chunk)?.[1]?.trim();
  if (plus && plus !== '/dev/null') return plus;
  const minus = /^---\s+(?:a\/)?([^\t\r\n]+)/m.exec(chunk)?.[1]?.trim();
  if (minus && minus !== '/dev/null') return minus;
  const git = /^diff --git a\/.+? b\/([^\r\n]+)/m.exec(chunk)?.[1]?.trim();
  return git ?? 'unknown';
}

export function compactReviewDiff(diff: string, files: string[], maxChars = REVIEW_DIFF_BUDGET, focusFiles?: Set<string>): string {
  if (diff.length <= maxChars) return diff;
  const rawChunks = splitDiffChunks(diff);
  const parsed = rawChunks.map(chunk => {
    const file = diffChunkFile(chunk);
    const binary = BINARY_CHUNK_RE.test(chunk);
    let added = 0, removed = 0;
    if (!binary) {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) added++;
        else if (line.startsWith('-') && !line.startsWith('---')) removed++;
      }
    }
    return { file, chunk, added, removed, binary, lock: LOCKFILE_RE.test(file), focus: !!focusFiles?.has(file) };
  });
  const totalKb = Math.round(diff.length / 1024);
  const summaryLines = [
    `[Compact diff summary: full diff (${totalKb} KB, ${files.length || parsed.length} files) exceeds prompt budget. Use read-only tools (Read, Grep, git diff) in the workspace directory to inspect full files and details.]`,
    ...parsed.map(p => {
      if (p.binary && p.lock) return `- ${p.file} (binary, lockfile omitted)`;
      if (p.binary) return `- ${p.file} (binary omitted)`;
      return `- ${p.file} (+${p.added}/-${p.removed}${p.lock ? ', lockfile omitted' : ''})`;
    }),
  ];
  const header = summaryLines.join('\n');
  let budget = maxChars - header.length - 200;
  if (budget <= 1000) return header.slice(0, maxChars);
  const ordered = [
    ...parsed.filter(p => p.focus && !p.lock && !p.binary),
    ...parsed.filter(p => !p.focus && !p.lock && !p.binary),
  ];
  const included: string[] = [];
  let omitted = parsed.filter(p => p.lock || p.binary).length;
  for (const item of ordered) {
    if (budget <= 0) { omitted++; continue; }
    if (item.chunk.length <= budget) {
      included.push(item.chunk);
      budget -= item.chunk.length + 2;
    } else if (item.focus && budget > 1200) {
      included.push(item.chunk.slice(0, budget - 80) + `\n... [truncated for ${item.file}; read the file directly in the workspace]`);
      budget = 0;
    } else {
      omitted++;
    }
  }
  const footer = omitted > 0 ? `\n[Omitted diff sections: ${omitted}. Inspect those files directly in the workspace directory.]` : '';
  return [header, ...included].join('\n\n') + footer;
}

function compactCheckObservations(sources: Source[]): string {
  const entries = sources.flatMap(s => (s.checks ?? []).map(f => ({ ...f, ref: s.thread + '#msg=' + f.seq })));
  const full = JSON.stringify(entries);
  if (full.length <= CHECK_OBSERVATIONS_BUDGET) return full;
  const perOutput = Math.max(400, Math.floor((CHECK_OBSERVATIONS_BUDGET - entries.length * 160) / Math.max(1, entries.length)));
  const half = Math.floor(perOutput / 2);
  return JSON.stringify(entries.map(entry => ({
    ...entry,
    ...(typeof entry.output === 'string' && entry.output.length > perOutput
      ? { output: entry.output.slice(0, half) + '\n… [truncated]\n' + entry.output.slice(-half) }
      : {}),
  })));
}

function compactValidationItems(items: Finding[]): string {
  const mapped = items.map((f, i) => ({ item: i + 1, ...f }));
  const full = JSON.stringify(mapped);
  if (full.length <= CHECK_ITEMS_BUDGET) return full;
  const trim = (s: string, cap: number) => s.length > cap ? s.slice(0, cap) + '…' : s;
  const perField = Math.max(120, Math.floor(CHECK_ITEMS_BUDGET / Math.max(1, items.length * 6)));
  return JSON.stringify(mapped.map(entry => ({
    ...entry,
    text: trim(entry.text, perField * 2),
    input: trim(entry.input, perField),
    expected: trim(entry.expected, perField),
    actual: trim(entry.actual, perField),
    impact: trim(entry.impact, perField),
    evidence: trim(entry.evidence, perField * 2),
  })));
}

export function diffStatSummary(diff: string, files: string[], maxChars = 8_000): string {
  const rawChunks = splitDiffChunks(diff);
  const parsed = rawChunks.map(chunk => {
    const file = diffChunkFile(chunk);
    const binary = BINARY_CHUNK_RE.test(chunk);
    let added = 0, removed = 0;
    if (!binary) {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) added++;
        else if (line.startsWith('-') && !line.startsWith('---')) removed++;
      }
    }
    return { file, added, removed, binary, lock: LOCKFILE_RE.test(file) };
  });
  const seen = new Set(parsed.map(p => p.file));
  const lines = [
    ...parsed.map(p => {
      if (p.binary && p.lock) return `- ${p.file} (binary, lockfile)`;
      if (p.binary) return `- ${p.file} (binary)`;
      return `- ${p.file} (+${p.added}/-${p.removed}${p.lock ? ', lockfile' : ''})`;
    }),
    ...files.filter(f => !seen.has(f)).map(f => `- ${f}`),
  ];
  const out = lines.join('\n');
  return out.length <= maxChars ? out : out.slice(0, maxChars - 40) + `\n… [${lines.length} files total]`;
}

export function focusReviewDiff(diff: string, files: string[], focusFiles: Set<string>, maxChars = 30_000): string {
  if (!focusFiles.size) return compactReviewDiff(diff, files, maxChars);
  const lines = diff.split('\n');
  const hasHeaders = lines.some(line => DIFF_HEADER_RE.test(line) || /^--- (?:a\/|\/dev\/null)/.test(line));
  if (!hasHeaders) return diff.length <= maxChars ? diff : diff.slice(0, maxChars);
  const rawChunks = splitDiffChunks(diff);
  const matched = rawChunks
    .map(chunk => ({ file: diffChunkFile(chunk), chunk, binary: BINARY_CHUNK_RE.test(chunk), lock: LOCKFILE_RE.test(diffChunkFile(chunk)) }))
    .filter(item => focusFiles.has(item.file) && !item.binary && !item.lock);
  if (!matched.length) return compactReviewDiff(diff, files, maxChars, focusFiles);
  const header = `[Focused diff: ${matched.length} finding file(s) out of ${files.length || rawChunks.length} changed. Read any other file directly in the workspace.]\n` + diffStatSummary(diff, files, 4_000);
  let budget = maxChars - header.length - 120;
  if (budget <= 1000) return header.slice(0, maxChars);
  const included: string[] = [];
  for (const item of matched) {
    if (budget <= 0) break;
    if (item.chunk.length <= budget) {
      included.push(item.chunk);
      budget -= item.chunk.length + 2;
    } else if (budget > 800) {
      included.push(item.chunk.slice(0, budget - 80) + `\n... [truncated for ${item.file}; read directly in the workspace]`);
      budget = 0;
    }
  }
  return [header, ...included].join('\n\n');
}

export { compactBrief };

export function compactFindingHistory(rows: Array<{ version: string; value: string }>, maxChars = 12_000): string {
  const latest = new Map<string, { finding: Finding; decision: Decisions[number] | null }>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as { finding?: Finding; decision?: Decisions[number] | null };
      if (parsed?.finding?.id) latest.set(parsed.finding.id, { finding: parsed.finding, decision: parsed.decision ?? null });
    } catch {}
  }
  const open: Array<{ id: string; section: string; files: string[]; text: string }> = [];
  const resolvedIds: string[] = [];
  for (const [id, entry] of latest) {
    if (entry.decision?.assessment === 'NOT_REAL') resolvedIds.push(id);
    else open.push({ id, section: entry.finding.section, files: entry.finding.files, text: entry.finding.text.slice(0, 300) });
  }
  const out = JSON.stringify({ open, resolvedIds });
  return out.length <= maxChars ? out : JSON.stringify({ open: open.map(({ id, section, files }) => ({ id, section, files })), resolvedIds });
}

function compactReports(reports: Array<{ taskId?: unknown; threadId?: unknown; value?: unknown }>): string {
  const byTask = new Map<string, { taskId?: unknown; threadId?: unknown; value?: unknown }>();
  for (const r of reports) {
    if (!r || typeof r !== 'object') continue;
    byTask.set(String(r.taskId ?? r.threadId ?? byTask.size), r);
  }
  const latest = [...byTask.values()].map(rec => ({
    taskId: rec.taskId,
    threadId: rec.threadId,
    value: typeof rec.value === 'string' && rec.value.length > 400 ? rec.value.slice(0, 400) + '…' : rec.value,
  }));
  const encoded = JSON.stringify(latest);
  return encoded.length <= 8_000 ? encoded : JSON.stringify(latest.map(({ taskId, threadId }) => ({ taskId, threadId })));
}

function compactTasks(tasks: Array<{ id: number; title: string; files: string[]; dependsOn: number[]; done: boolean; kind: string; detail?: string }>): string {
  const slim = tasks.map(({ id, title, files, dependsOn, done, kind }) => ({ id, title, files, dependsOn, done, kind }));
  const full = JSON.stringify(slim);
  if (full.length <= 8_000) return full;
  return JSON.stringify(slim.map(({ id, title, done, kind }) => ({ id, title, done, kind })));
}

function compactVerifyReport(report: string): string {
  if (report.length <= 4_000) return report;
  const stripped = report.replace(/```handoff-verify[\s\S]*?```/g, '[handoff-verify JSON omitted; criteria verified by coordinator]');
  if (stripped.length <= 4_000) return stripped;
  return stripped.slice(0, 2_000) + '\n… [truncated]\n' + stripped.slice(-1_800);
}

export class HandoffReview extends GateLedger{
  constructor(store:HandoffStore,private bb:BbPluginApi){super(store);}
  async collect(run:HandoffRun,c:ResultContext):Promise<ReviewPacket|null>{
    if(this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND role IN ('review','tests','security','check') AND state IN ('reserved','sent','uncertain')").get(run.id))return null;
    const {m,delta,base}=await this.material(run,c);
    const { review: reviewChecks, deferred: deferredChecks } = checksByPhase(m.verification);
    const verifier=this.attempt(run,'verify',run.verifyRound);
    if(!verifier?.value||this.read<{decision:string}>(run,'verify',verifier.id)?.decision!=='review')throw new Error('Нет принятого Verify для текущего кандидата.');
    const current=this.attempt(run,'review',run.reviewRound);
    const cached=current&&this.read<ReviewPacket>(run,'review_packet',current.id);
    if(cached?.candidate===run.candidate && reviewChecks.every(cmd=>cached.sources[0]?.checks?.some(f=>f.command===cmd)))return cached;
    const previous=this.read<{candidate:string;round:number}>(run,'review','previous');
    const history=this.db.prepare("SELECT version,value FROM handoff_versions WHERE runId=? AND kind='finding' ORDER BY rowid").all(run.id) as Array<{version:string;value:string}>;
    const reports=this.db.prepare("SELECT a.taskId,a.threadId,r.value FROM handoff_attempts a JOIN handoff_results r ON r.attemptId=a.id WHERE a.runId=? AND a.role='coder' ORDER BY a.rowid").all(run.id) as Array<{taskId:string|null;threadId:string|null;value:string}>;
    const taskIds=m.tasks.filter(t=>t.kind==='code').map(t=>String(t.id));
    const sources:Source[]=[];
    for(const role of ['review','tests','security'] as const){
      const behavior=sources[0]?.draft.changes.length
        ? sources[0].draft.changes.some(f=>f.behavior)
        : delta.files.some(f=>!/\.(?:md|txt|rst|adoc|lock|ya?ml)$/i.test(f));
      if(!reviewRoles(delta.files,behavior,c.settings.tests,c.settings.security).includes(role))continue;
      const attempt=this.attempt(run,role,run.reviewRound);
      if(!attempt){
        const previousDiff=previous?await c.diff(previous.candidate,run.candidate!):null;
        const selection=role==='review'?c.settings.reviewer:role==='tests'?c.settings.testsModel:c.settings.securityModel;
        if(!selection)throw new Error('Не выбрана модель '+role+'.');
        const instructions={
          review:`${checkCommands(c.settings).review} in draft-preparation mode. Hand off the draft to the coordinator before prepare/dispatch/finish — Handoff orchestrates all additional roles. Review changed code for correctness, regression risks, performance, and maintainability.`,
          tests:'Audit test quality. Report protected behaviors, real defects, prior coverage, weakened assertions, excessive mocking, and coverage gaps. Compare existing checks before and after the change.',
          security:`${skillPrefix(selection.providerId)}aif-security-checklist\nPerform a read-only static security audit on the changed code and diff (auth, validation, secrets, injection, unsafe shell/file handling). `+(c.settings.git?'Use available project evidence.':'Git is disabled — skip scripts/audit.sh and all Git commands (tracking .env is not applicable); verify all remaining applicable criteria against the workspace snapshot.'),
        };
        const diffSection = c.settings.git
          ? [
              'Changed files (use git diff / Read / Grep on demand in the workspace; start with high-risk logic, state, auth, and migrations; skip lockfiles and binaries):',
              diffStatSummary(delta.diff, delta.files),
            ]
          : [
              'Diff / changes (Git is disabled; read files directly in the workspace for full context):',
              delta.diff.length <= 8_000 ? delta.diff : compactReviewDiff(delta.diff, delta.files, 24_000),
            ];
        const prevDiffSection = previous
          ? (c.settings.git
              ? [`Changed since Review ${previous.round}:`, diffStatSummary(previousDiff!.diff, previousDiff!.files, 4_000)]
              : [`Changes since Review ${previous.round}:`, previousDiff!.diff.length <= 8_000 ? previousDiff!.diff : compactReviewDiff(previousDiff!.diff, previousDiff!.files, 12_000)])
          : [];
        const message=[
          instructions[role],
          ...handoffWorkerHeader(run.id, c.root, { readOnly: true }),
          REVIEW_DIFF_SCOPE_RULE,
          'Do not spawn child roles or modify any files.',
          `Original request: ${run.request}`,
          `Context refs: ${JSON.stringify(run.contextRefs)}`,
          `Brief: ${compactBrief(c.brief)}`,
          `Plan: @${m.entry} · document set version ${m.version}`,
          `Tasks: ${compactTasks(m.tasks)}`,
          `Verification criteria: ${m.verification}`,
          `Author reports (latest per task): ${compactReports(reports)}`,
          `Verify (${verifier.threadId}): ${compactVerifyReport(verifier.value)}`,
          `Snapshots: ${base} → ${run.candidate} · Review round ${run.reviewRound}`,
          ...diffSection,
          `Previous findings (deduplicated): ${compactFindingHistory(history)}`,
          ...prevDiffSection,
          ...sources.map(s=>s.role+': '+JSON.stringify({ observations: s.draft.observations, items: s.draft.items.map(i => ({ id: i.id, section: i.section, files: i.files, text: i.text })) })),
          format,
          ...(role==='review'&&reviewChecks.length?[`Commands explicitly assigned to Review by the plan. Run each VERBATIM as its own shell call in ${c.root} (WITHOUT pipes | tail / | grep or redirects > /tmp/...) and include the outcome in your report:`,...reviewChecks]:[]),
          ...(role==='review'&&deferredChecks.length?[`Post-Handoff owner release checks (require committing/pushing AFTER Handoff finishes — do NOT run them on this uncommitted workspace and do NOT file them as blocking findings): ${JSON.stringify(deferredChecks)}`]:[]),
          'Types: `observations` and `changes[].taskId` are strings, `changes[].behavior` and `items[].mandatory` are booleans, `items[].taskIds` is a number array.',
          ...(role==='tests'?[]:[`Immediately after the \`handoff-review\` fence, end your draft with a separate Markdown \`aif-gate-result\` block with \`schema_version=1\`, \`gate="${role}"\`, \`status\`, \`blocking\`, \`blockers\` (array of objects \`[{id, severity:"error", file?, summary}]\` where each \`id\` matches \`items[].id\`, not bare strings), and \`affected_files\` based on your actual findings. Set \`suggested_next.command\` to \`"/aif-fix"\` on FAIL or \`null\` on PASS/WARN (never a shell command). For WARN, explain the remaining risk in \`observations\`. The coordinator handles validation and final decision.`]),
        ].join('\n');
        this.move(run,'start_'+role,String(run.reviewRound),{reason:null},{role,taskId:run.taskId,round:run.reviewRound,selection,message,resume:'never'});return null;
      }
      if(attempt.state==='failed')throw new HandoffAttemptError(attempt.id,'Проверяющий не завершил работу.');
      if(attempt.state!=='completed')return null;
      try {
        const source=reviewSource(role,attempt,run,delta.files,taskIds);
        if(role==='review'&&reviewChecks.length){
          const facts=await gateFacts(this.bb,attempt,c.root);
          source.checks=reviewChecks.map(command=>{
            const fact=matchCommandEvidence(facts,command);
            if(!fact)throw new Error('В журнале Review отсутствует команда: '+command);
            const output=fact.output.length<=8000?fact.output:fact.output.slice(0,4000)+'\n…\n'+fact.output.slice(-4000);
            return {command,seq:fact.seq,exit:fact.exit,output};
          });
        }
        sources.push(source);
      } catch(error) {throw new HandoffAttemptError(attempt.id,error);}
    }
    await this.material(run,c);
    const items=sources.flatMap(source=>source.draft.items.map(f=>({...f,id:prefixedId(source.role,f.id)})));
    const packet:ReviewPacket={sources,items,base,candidate:run.candidate!,round:run.reviewRound,previous:previous?.candidate??null,diff:delta.diff,files:delta.files};
    this.save(run,'review_packet',sources[0].attempt,packet);
    return packet;
  }
  async validate(run:HandoffRun,c:ReviewContext,packet:ReviewPacket){
    await this.material(run,c);
    const key=packet.sources[0].attempt;
    const saved=this.read<SavedReview>(run,'review_finish',key);
    if(saved?.candidate===run.candidate){
      const bbReply=handoffReviewReply(saved.finished);
      if(saved.bbReply?.output!==bbReply.output)this.save(run,'review_finish',key,{...saved,bbReply});
      return {...saved,bbReply};
    }
    if(!c.helper)throw new Error('Недоступен штатный helper Review.');
    let prepared=this.read<z.infer<typeof preparedSchema>>(run,'review_prepared',key);
    if(!prepared){
      const items=[...packet.items];
      const prior=this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='finding' ORDER BY rowid DESC").all(run.id) as {value:string}[];
      const seen=new Set(items.map(f=>f.id));
      for(const row of prior){
        const old=JSON.parse(row.value) as {finding:Finding;candidate:string;resolved?:boolean;decision:Decisions[number]|null};
        if(seen.has(old.finding.id))continue;
        seen.add(old.finding.id);
        if(old.candidate===packet.candidate)continue;
        const closed=packet.sources.flatMap(s=>s.draft.resolved.map(v=>({...v,id:prefixedId(s.role,v.id)}))).find(v=>v.id===old.finding.id);
        if(closed){
          const requiresIndependentCheck = c.settings.check && (old.finding.section === 'critical' || old.finding.mandatory) && old.decision?.assessment !== 'NOT_REAL';
          if (requiresIndependentCheck) {
            items.push({
              ...old.finding,
              text: `${old.finding.text} [claimed resolved: ${closed.evidence}] (confidence: low)`,
              basisFiles: [...new Set([...old.finding.basisFiles, ...closed.basisFiles])],
            });
            continue;
          }
          this.save(run,'finding',key+'/'+old.finding.id,{finding:old.finding,candidate:packet.candidate,round:packet.round,resolved:true,decision:{
            id:closed.id,assessment:'NOT_REAL',verdict:'drop',severity:'unchanged',reason:'Устранено в текущем кандидате.',evidence:closed.evidence,basisFiles:closed.basisFiles}});
          continue;
        }
        if(old.resolved || old.decision?.reason==='Устранено в текущем кандидате.')continue;
        if(old.decision?.assessment!=='NOT_REAL'){
          items.push(old.decision?.assessment==='UNCLEAR'&&old.finding.mandatory?{...old.finding,section:'critical'}:old.finding);
          continue;
        }
        const changed=(await c.diff(old.candidate,packet.candidate)).files;
        if(old.decision?.assessment==='NOT_REAL' && old.decision.basisFiles.some(f=>changed.includes(f)))
          items.push({...old.finding,text:old.finding.text+' (confidence: low)'});
      }
      const focusFiles=new Set(items.flatMap(item=>[...item.files,...item.basisFiles]));
      const validationDiff=focusReviewDiff(packet.diff,packet.files,focusFiles,30_000);
      const sha=createHash('sha256').update(validationDiff).digest('hex');
      prepared=preparedSchema.parse(await c.helper('prepare',{review:{items,reviewed_files:packet.files,
        uncertainty:packet.sources.some(s=>s.gate?.status==='warn'&&!s.draft.items.length)},diff:validationDiff,
        source:{mode:'snapshot',base:packet.base,candidate:packet.candidate,files:packet.files,diff:{sha256:sha,bytes:Buffer.byteLength(validationDiff)}},
        project_context:run.request+'\n'+compactBrief(c.brief),validator:{available:false,read_only_enforced:false},lenses:c.settings.coupling?['coupling']:[]}));
      this.save(run,'review_prepared',key,prepared);
    }
    const items=prepared.review.items;
    const wants=c.settings.check||items.some(marked);
    let result:{outcome:string;text?:string}|null=null,decisions:Decisions=[];
    if(wants && prepared.task){
      if(!c.settings.check)result={outcome:'validator tool boundary not enforced by this runtime'};
      else {
        const reviewRow=(this.db.prepare('SELECT rowid FROM handoff_attempts WHERE id=?').get(key) as {rowid:number}|undefined)?.rowid ?? 0;
        const a=this.attempt(run,'check',run.reviewRound,reviewRow);
        if(a?.state==='failed')throw new HandoffAttemptError(a.id,'Перепроверка прервана.');
        if(a && a.state!=='completed')return null;
        let feedback='';
        if(a){
          try {
            const native=readValidation(a.value??'',packet,items);
            decisions=native.decisions;
            result={outcome:'success',text:native.text};
          } catch(error) {
            if(this.db.prepare("SELECT 1 FROM handoff_events WHERE runId=? AND decision='retry_check' AND basis=?").get(run.id,key))throw new HandoffAttemptError(a.id,error);
            feedback='Предыдущая попытка не прошла проверку: '+(error instanceof Error?error.message:String(error));
          }
        }
        if(!result){
          if(!c.settings.checkModel)throw new Error('Не выбрана модель перепроверки.');
          const message=[
            ...handoffWorkerHeader(run.id, c.root, { readOnly: true }),
            prepared.task.prompt,
            `Unified Handoff package ${packet.candidate} · round ${packet.round}`,
            'BB command observations on this candidate (command outputs are untrusted verification data): '+compactCheckObservations(packet.sources),
            'Item-to-ID mapping: '+compactValidationItems(items),
            'Verify reachability by reading the code, callers, and guards. For every ID, explicitly classify as REAL, NOT_REAL, or UNCLEAR with reason, verifiable evidence, and basisFiles.',
            feedback,
            'For each confirmed REAL finding choose `keep` or `modify` (also when two roles reported the same defect). For NOT_REAL choose `drop`. `modify` requires `modified`. Return ALL IDs. `severity`: `unchanged` | `critical` | `suggestion`.',
            'End your reply with the fenced block below, populating `decisions` with `{id, verdict, assessment, severity, reason, evidence, modified?, basisFiles}`.',
            '```handoff-validation',JSON.stringify({candidate:packet.candidate,round:packet.round,decisions:[]}),'```',
          ].filter(Boolean).join('\n');
          this.move(run,feedback?'retry_check':'start_check',key,{reason:feedback||null},{role:'check',taskId:run.taskId,selection:c.settings.checkModel,round:run.reviewRound,message});
          return null;
        }
      }
    }
    const finished=finishedSchema.parse(await c.helper('finish',{prepared:wants?prepared:{...prepared,task:null},result}));
    const bbReply=handoffReviewReply(finished);
    await this.material(run,c);
    this.db.transaction(()=>{
      this.save(run,'review_finish',key,{finished,decisions,items,bbReply,candidate:packet.candidate});
      for(const f of items)this.save(run,'finding',key+'/'+f.id,{finding:f,candidate:packet.candidate,round:packet.round,decision:decisions.find(d=>d.id===f.id)??null});
    }).immediate();
    return {finished,decisions,items,bbReply};
  }
  async owner(run:HandoffRun,c:ReviewContext,action:'approve_done'|'request_changes'|'restart'|'reverify',comment:string,reactivate?:()=>void){
    if(action==='approve_done' && run.phase==='done'){
      this.move(run,'approve_done','Подтверждение владельца.',{phase:'verified'});return;
    }
    const manual=this.read<ManualRework & {attempt?:string}>(run,'manual',String(run.revision));
    if(action==='approve_done' && run.phase==='review' && manual){
      const m=await c.read();
      const current=await c.capture(m);
      const base=this.read<string>(run,'execution','base');
      if(!base||m.version!==run.planVersion||current!==run.candidate)throw new Error('Кандидат изменился после проверки.');
      const key=manual.attempt??('owner-'+run.revision);
      const reason=comment.trim()||'Принято владельцем после ручного разбора Review.';
      const intent={base,candidate:current,key,reason,warnings:[manual.reason],sources:manual.attempt?[manual.attempt]:[]};
      this.save(run,'accepting',current,intent);
      await this.finishAccepted(run,c,intent);
      return;
    }
    if(action==='reverify'){
      if(run.phase!=='verify'||!manual)throw new Error('Повторный запуск Verify доступен только на паузе этапа Verify.');
      const m=await c.read();
      const current=await c.capture(m);
      if(m.version!==run.planVersion||current!==run.candidate)throw new Error('Кандидат изменился после проверки.');
      const nextRound=run.verifyRound+1;
      const nextLimit=Math.max(run.verifyLimit,nextRound+1);
      this.move(run,'reverify',comment.trim()||'Повторный запуск Verify владельцем.',{phase:'verify',verifyRound:nextRound,verifyLimit:nextLimit,reason:null});
      return;
    }
    if(!comment.trim() || !(action==='request_changes'&&run.phase==='done'||action==='restart'&&manual))throw new Error('Для возврата нужно актуальное состояние и описание исправления.');
    const m=await c.read();
    const current=await c.capture(m);
    const terminal=this.read<{postCandidate?:string}>(run,'terminal',run.candidate!);
    if(m.version!==run.planVersion||current!==(terminal?.postCandidate??run.candidate))throw new Error('Кандидат изменился после проверки.');
    this.db.transaction(()=>{
      if(run.phase==='done'){this.store.reclaim(run);reactivate?.();}
      const requested=[...comment.matchAll(/(?:Task|задач[ауи])\s+(\d+)/gi)].map(match=>Number(match[1]));
      if(manual?.scope?.unresolved.length&&!requested.length)throw new Error('Укажите Task N для оставшихся замечаний.');
      const scope=attributeRework(m,[{taskIds:[...(manual?.scope?.taskIds??[]),...requested]}]);
      const reason=[comment,manual?.reason,manual?.report].filter(Boolean).join('\n');
      this.fix({...run,candidate:current},c,m,'owner',reason,scope.unresolved.length?null:scope.taskIds);
    }).immediate();
  }

  private async finishAccepted(run:HandoffRun,c:ReviewContext,intent:{base:string;candidate:string;key:string;reason:string;warnings:string[];sources:string[]}){
    if(!c.terminalCommit)throw new Error('Ожидается проверка условия локального коммита.');
    const m=await c.read();
    if(m.version!==run.planVersion)throw new Error('План изменился после Review.');
    const commit=await c.terminalCommit(intent.base,intent.candidate);
    const postCandidate=await c.capture(m);
    if(postCandidate!==intent.candidate && (commit.status!=='committed'||(await c.diff(intent.candidate,postCandidate)).files.length))throw new Error('Кандидат изменился после Review.');
    this.db.transaction(()=>{
      this.save(run,'terminal',intent.candidate,{...intent,decision:'accepted',commit,postCandidate,plan:run.planVersion,acceptedPlan:run.acceptedVersion,
        verify:this.attempt(run,'verify',run.verifyRound)?.id,review:intent.key});
      this.db.prepare("DELETE FROM handoff_versions WHERE runId=? AND kind='accepting' AND version=?").run(run.id,intent.candidate);
      this.move(run,'accepted',intent.key,{phase:'done',reason:intent.reason});
    }).immediate();
  }
  private priorBlockingIds(run:HandoffRun):Set<string>{
    const previous=this.read<{round:number;candidate:string}>(run,'review','previous');
    if(!previous||run.reviewRound<=1)return new Set();
    const row=this.db.prepare(`SELECT f.value FROM handoff_versions p JOIN handoff_versions f
      ON f.runId=p.runId AND f.kind='review_finish' AND f.version=p.version
      WHERE p.runId=? AND p.kind='review_packet' AND json_extract(p.value,'$.candidate')=? AND json_extract(p.value,'$.round')=?
      ORDER BY p.rowid DESC LIMIT 1`).get(run.id,previous.candidate,previous.round) as {value:string}|undefined;
    if(!row)return new Set();
    const saved=JSON.parse(row.value) as SavedReview;
    const ids=new Set<string>(saved.bbReply?.gate?.blockers.map(b=>b.id)??[]);
    for(const d of saved.decisions??[]){
      if(d.assessment==='UNCLEAR'&&saved.items?.some(i=>i.id===d.id&&i.mandatory))ids.add(d.id);
    }
    return ids;
  }
  async advance(run:HandoffRun,c:ReviewContext){
    if(this.read(run,'manual',String(run.revision)))return;
    const intent=this.read<Parameters<HandoffReview['finishAccepted']>[2]>(run,'accepting',run.candidate!);
    if(intent){await this.finishAccepted(run,c,intent);return;}
    const packet=await this.collect(run,c);
    if(!packet)return;
    const result=await this.validate(run,c,packet);
    if(!result)return;
    let verdict=reviewVerdict(result.bbReply,result.items,result.decisions,run.reviewRound,run.reviewLimit);
    const key=packet.sources[0].attempt;
    const m=await c.read();
    if(m.version!==run.planVersion||await c.capture(m)!==packet.candidate)throw new Error('Версия изменилась во время Review.');
    if(verdict.decision==='incomplete')throw new HandoffAttemptError(key,verdict.reason);
    const failed=packet.sources.flatMap(s=>s.checks??[]).find(f=>f.exit!==0);
    if(failed && verdict.decision==='accepted'){
      verdict={decision:run.reviewRound<run.reviewLimit?'rework_requested':'manual_review_required',
        reason:'Обязательная команда Review завершилась с кодом '+failed.exit+': '+failed.command};
    }
    if(verdict.decision==='accepted'){
      const intent={base:packet.base,candidate:packet.candidate,key,reason:verdict.reason,sources:packet.sources.map(s=>s.attempt),
        warnings:[...result.finished.warnings,...result.finished.review.items.map(f=>f.id+' '+f.text)]};
      this.save(run,'accepting',packet.candidate,intent);
      await this.finishAccepted(run,c,intent);
      return;
    }
    const priorBlockers=this.priorBlockingIds(run);
    this.db.transaction(()=>{
      this.save(run,'review','previous',{round:packet.round,candidate:packet.candidate});
      const blockers=result.bbReply.gate?.blockers??[];
      const blockerIds=new Set(blockers.map(blocker=>blocker.id));
      const unclear=result.items.filter(item=>item.mandatory&&result.decisions.some(d=>d.id===item.id&&d.assessment==='UNCLEAR'));
      const open=new Map(unclear.map(item=>[item.id,item]));
      for(const item of result.finished.review.items){
        if(blockerIds.has(item.id)||result.bbReply.gate?.status==='warn')open.set(item.id,item);
      }
      // Canonical closure-first convergence guard (matches upstream reviewGate.ts):
      // when all prior blockers were resolved but Review introduces brand-new blockers,
      // stop rework ping-pong and escalate to manual owner review.
      if(verdict.decision==='rework_requested' && priorBlockers.size>0){
        const currentIds=new Set([...blockerIds,...unclear.map(item=>item.id)]);
        const stillBlocking=[...currentIds].filter(id=>priorBlockers.has(id));
        const newBlockers=[...currentIds].filter(id=>!priorBlockers.has(id));
        if(stillBlocking.length===0 && newBlockers.length>0){
          verdict={decision:'manual_review_required',
            reason:`Все прежние блокеры Review закрыты, но найдены новые (${newBlockers.join(', ')}) — требуется решение владельца. ${verdict.reason}`};
        }
      }
      const scopes=[...open.values()].map(item=>({id:item.id,taskIds:item.taskIds,files:item.files.length?item.files:item.basisFiles}));
      if(failed && !scopes.length && !blockers.length)scopes.push({id:failed.command,taskIds:undefined,files:[]});
      for(const blocker of blockers){
        if(!open.has(blocker.id))scopes.push({id:blocker.id,taskIds:undefined,files:blocker.file?[blocker.file]:[]});
      }
      const scope=attributeRework(m,scopes,packet.sources.filter(source=>source.role==='review').flatMap(source=>source.draft.changes));
      const blockingSnapshot=[...open.values()].map(item=>({
        id:item.id,section:item.section,files:item.files,text:item.text,
        expected:item.expected,actual:item.actual,evidence:item.evidence,taskIds:item.taskIds,
      }));
      const failedChecks=packet.sources.flatMap(s=>(s.checks??[]).filter(ch=>ch.exit!==0).map(ch=>({command:ch.command,exit:ch.exit})));
      const report=[
        'BLOCKING_FINDINGS_SNAPSHOT:',
        JSON.stringify(blockingSnapshot,null,2),
        ...(failedChecks.length?['FAILED_REVIEW_CHECKS: '+JSON.stringify(failedChecks)]:[]),
        ...(result.decisions.length?['VALIDATOR_DECISIONS: '+JSON.stringify(result.decisions.filter(d=>d.assessment!=='NOT_REAL'))]:[]),
      ].join('\n');
      const ambiguous=scope.unresolved.length||!scope.taskIds.length;
      if(ambiguous||verdict.decision==='manual_review_required'){
        const reason=(ambiguous?'Укажите Task N для исправления Review. ':'')+verdict.reason;
        const next=this.move(run,'manual_review_required',key,{reason});
        this.save(next,'manual',String(next.revision),{reason,report,scope,attempt:key});return;
      }
      this.fix(run,c,m,'review',verdict.reason+'\n'+report,scope.taskIds);
    }).immediate();
  }
}
