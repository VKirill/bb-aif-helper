import { HandoffAttemptError } from './handoff-store.ts';
import { z } from 'zod';
import { reportBlock, type Manifest } from './handoff-plan-model.ts';
import type { HandoffStore } from './handoff-store.ts';
import type { HandoffRun } from './model.ts';
import { compactBrief, handoffWorkerHeader, skillPrefix, type Settings } from './handoff-settings.ts';

const nonempty = z.string().trim().min(1);
const patch = z.object({ path: nonempty, before: z.string().min(1), after: z.string() });
const proposal = z.object({ id: nonempty, requirement: nonempty, place: nonempty, consequence: nonempty,
  inScope: z.boolean(), needs: z.array(nonempty), edits: z.array(patch).min(1) });
type Proposal = z.infer<typeof proposal>;
const opinion = z.object({ id: nonempty, verdict: z.enum(['approve','refine','reject']), reason: nonempty, revised: proposal.optional() });
type Opinion = z.infer<typeof opinion>;
const result = z.object({ version: nonempty, proposals: z.array(proposal) });
const peerResult = z.object({ version: nonempty, opinions: z.array(opinion), additions: z.array(proposal) });

export function improveArguments(input: string) {
  const pattern = /^(?:"([^"]+)"|'([^']+)'|(@(?:"[^"]+"|'[^']+'|[^\s]+)|\S+))(?:\s+|$)/;
  let rest = input.trim(), target = '', peer = false, check = false, list = false;
  const args: string[] = [];
  while (rest) {
    const m = rest.match(pattern);
    if (!m) break;
    const token = m[1] ?? m[2] ?? m[3];
    if (token.startsWith('@') && !target) { target = token.slice(1).replace(/^["']|["']$/g,''); args.push(m[0].trim()); }
    else if (['+peer','+check','--no-check','--list'].includes(token) && m[3] === token) {
      if (token === '+peer') peer = true;
      else { args.push(token); if (token === '+check') check = true; if (token === '--list') list = true; }
    } else break;
    rest = rest.slice(m[0].length);
  }
  if (list) return { list,peer:false,target,args:'--list' };
  if (check && peer) throw new Error('Выберите +peer или +check для текущего Improve.');
  if (peer && !args.includes('--no-check')) args.push('--no-check');
  return { list,peer,target,args:[...args,rest].filter(Boolean).join(' ') };
}

function replaceUniquePatch(text: string, before: string, after: string): string | null {
  const parts = text.split(before);
  if (parts.length === 2) return text.replace(before, () => after);
  if (parts.length > 2) return null;
  // Tolerate CRLF vs LF and trailing horizontal whitespace differences on whole-line blocks,
  // while still requiring a single unambiguous match.
  const normBefore = before.replace(/\r\n/g, '\n');
  const trailingNl = normBefore.endsWith('\n');
  const needles = (trailingNl ? normBefore.slice(0, -1) : normBefore)
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''));
  if (!needles.length) return null;
  const lines: Array<{ norm: string; start: number; contentEnd: number; fullEnd: number }> = [];
  let offset = 0;
  for (const raw of text.match(/[^\n]*\n|[^\n]+/g) ?? []) {
    const content = raw.replace(/\r?\n$/, '');
    lines.push({
      norm: content.replace(/[ \t]+$/, ''),
      start: offset,
      contentEnd: offset + content.length,
      fullEnd: offset + raw.length,
    });
    offset += raw.length;
  }
  const hits: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= lines.length - needles.length; i++) {
    let ok = true;
    for (let k = 0; k < needles.length; k++) {
      if (lines[i + k].norm !== needles[k]) { ok = false; break; }
    }
    if (ok) {
      const last = lines[i + needles.length - 1];
      hits.push({ start: lines[i].start, end: trailingNl ? last.fullEnd : last.contentEnd });
      if (hits.length > 1) return null;
    }
  }
  if (hits.length !== 1) return null;
  return text.slice(0, hits[0].start) + after + text.slice(hits[0].end);
}

export function changedDocuments(m: Manifest, proposals: Proposal[]) {
  const docs = m.documents.map(d => ({ ...d }));
  for (const p of proposals) for (const ed of p.edits) {
    const doc = docs.find(d => d.path === ed.path);
    const next = doc ? replaceUniquePatch(doc.text, ed.before, ed.after) : null;
    if (!doc || next === null) throw new Error('Правку ' + p.id + ' нельзя однозначно применить в ' + ed.path);
    doc.text = next;
  }
  return docs;
}
function unique(ids: string[]) {
  if (new Set(ids).size !== ids.length) throw new Error('Повтор ID в пакете Improve.');
}

type Round = { version: string; round: number; status: 'improve'|'peer'|'choice'|'write'|'closed';
  proposals: Proposal[]; opinions: Opinion[]; selected: string[]; subsetChecked: boolean; after?: Manifest['documents']; reason?: string; refineCount?: number; refineFingerprint?: string };
type Context = { settings: Settings; brief: unknown; read(): Promise<Manifest>; write(m: Manifest, after: Manifest['documents']): Promise<Manifest> };
export class HandoffImprove {
  constructor(private store: HandoffStore) {}
  private get db() { return this.store.db; }
  private version<T>(run: HandoffRun, kind: string, version: string) {
    const row = this.db.prepare('SELECT value FROM handoff_versions WHERE runId=? AND kind=? AND version=?').get(run.id,kind,version) as {value:string}|undefined;
    return row ? JSON.parse(row.value) as T : null;
  }
  private edit(run: HandoffRun, r: Round, changes: Parameters<HandoffStore['transition']>[1], reason: string, effect?: Parameters<HandoffStore['transition']>[2]) {
    const key = String(r.round);
    return this.db.transaction(() => {
      this.db.prepare('INSERT INTO handoff_versions VALUES (?,?,?,?) ON CONFLICT(runId,kind,version) DO UPDATE SET value=excluded.value')
        .run(run.id,'improve',key,JSON.stringify(r));
      return this.store.transition({ runId:run.id, revision:run.revision, phase:run.phase, eventId:'improve-'+run.revision,decision:r.status,basis:reason },
        { improveRound:r.round, ...changes }, effect);
    }).immediate();
  }

  private send(run: HandoffRun, c: Context, m: Manifest, r: Round, peer: boolean) {
    const s = c.settings;
    const model = peer ? s.peerModel : s.improveModel;
    if (!model) throw new Error('Нет выбранной модели для круга Improve.');
    const past = this.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='improve' ORDER BY rowid").all(run.id) as {value:string}[];
    const history = past.map(row => JSON.parse(row.value) as Round).filter(v => v.status === 'closed')
      .map(v => ({round:v.round,selected:v.selected,opinions:v.opinions.map(i => ({id:i.id,verdict:i.verdict,reason:i.reason}))}));
    r.status = peer ? 'peer' : 'improve';
    const command = peer ? 'Independent read-only plan review.' :
      `${skillPrefix(model.providerId)}aif-improve ` + improveArguments('@' + m.entry + (s.peer ? ' +peer' : '')).args;
    const spec = 'Proposal schema: `{id, requirement, place, consequence, inScope, needs:[id], edits:[{path, before, after}]}`. `before` must be an exact unique substring in `path`.';
    const task = peer
      ? 'First independently verify the full plan against the requirements, then review every proposal. Put any new findings in `additions`. Give an opinion on every proposal (including your own). `refine` requires `revised` with the same `id`. End with a fenced Markdown `handoff-peer` JSON block: `{version, opinions:[{id, verdict:"approve"|"reject"|"refine", reason, revised?}], additions:[proposal]}`.'
      : 'Read the plan documents from disk. Propose discrete refinements without modifying plan files on disk (the coordinator applies accepted edits). End with a fenced Markdown `handoff-improve` JSON block: `{version, proposals:[proposal]}`.';
    const docsJson = JSON.stringify(m.documents);
    const docsSection = docsJson.length <= 8_000
      ? docsJson
      : 'Plan files on disk (read directly in workspace): ' + JSON.stringify(m.documents.map(d => d.path));
    const message = [
      command,
      ...handoffWorkerHeader(run.id, null, { readOnly: true }),
      `Control: ${s.control} · Improve round ${r.round}. Read-only analysis — do NOT edit files on disk.`,
      'Original request: ' + run.request,
      'Brief and constraints: ' + compactBrief(c.brief),
      'Plan version: ' + m.version,
      docsSection,
      spec,
      task,
      JSON.stringify({proposals:r.proposals,previousOpinions:r.opinions,selected:r.selected,history}),
      ...(r.subsetChecked ? ['Verify compatibility of the selected subset and preserve rationale for rejected proposals.'] : []),
      ...(s.git ? [] : ['Git is disabled. Read files directly in the workspace directory.']),
    ].join('\n');
    this.edit(run,r,{question:null,reason:null},m.version,{role:peer?'peer':'improve',taskId:null,round:r.round,selection:model,message,resume:peer?'never':'resume_if_available'});
  }

  private offer(run: HandoffRun, c: Context, m: Manifest, r: Round) {
    if (c.settings.control === 'manual' || r.proposals.some(p => !p.inScope)) {
      r.status='choice';
      const question = r.proposals.map(p => {
        const op=r.opinions.find(o=>o.id===p.id);
        return p.id+' · '+p.requirement+' · '+p.place+'\n'+p.consequence+'\n'+JSON.stringify(p.edits)+(op ? '\n'+op.verdict+' · '+op.reason : '')+(p.inScope?'':' · требуется отдельное решение о границах');
      }).join('\n\n');
      this.edit(run,r,{ question:(question ? question+'\n\n':'')+'Выберите все поправки, отдельные ID или ничего.',reason:null },m.version);
    } else {
      r.selected=r.proposals.filter(p=>p.inScope && (!c.settings.peer || r.opinions.some(o=>o.id===p.id && o.verdict==='approve'))).map(p=>p.id);
      this.stage(run,m,r);
    }
  }

  private stage(run: HandoffRun,m: Manifest,r: Round) {
    const accepted=r.proposals.filter(p=>r.selected.includes(p.id));
    if (accepted.some(p=>p.needs.some(id=>!r.selected.includes(id)))) throw new Error('Выбранным поправкам не хватает зависимостей.');
    r.after=changedDocuments(m,accepted);
    r.status='write';
    this.edit(run,r,{question:null,reason:null},'selected '+r.selected.join(','));
  }
  choose(run: HandoffRun, choice: string[] | 'all', c: Context) {
    const r=this.version<Round>(run,'improve',String(run.improveRound));
    if (run.phase!=='improving' || !r || r.status!=='choice') throw new Error('Выбор больше не ожидается.');
    const ids = choice === 'all' ? r.proposals.map(p => p.id) : choice;
    unique(ids);
    if (ids.some(id=>!r.proposals.some(p=>p.id===id))) throw new Error('Неизвестный ID поправки.');
    const m=this.version<Manifest>(run,'plan',r.version)!;
    const selected=r.proposals.filter(p=>ids.includes(p.id));
    const differs=ids.length!==r.selected.length||ids.some(id=>!r.selected.includes(id));
    r.selected=ids;
    if (c.settings.peer && ids.length<r.proposals.length && selected.some(p=>p.needs.length) && (!r.subsetChecked || differs)) {
      r.subsetChecked=true; this.send(run,c,m,r,true);
    } else this.stage(run,m,r);
  }
  async advance(run: HandoffRun, c: Context) {
    const n=run.improveRound||1;
    let r=this.version<Round>(run,'improve',String(n));
    const saved=this.version<Manifest>(run,'plan',run.planVersion!)!;
    if (r?.status==='write' && r.version===run.planVersion) {
      let current: Manifest;
      try { current=await c.write(saved,r.after!); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes('изменён независимо')) throw error;
        const actual=await c.read();
        const partial=r.after!.some((d,i)=>d.text!==saved.documents[i]?.text && actual.documents.some(a=>a.path===d.path && a.text===d.text));
        if (partial) throw new Error('Вмешательство во время записи: требуется разбор сохранённых старой и новой редакций.');
        this.db.transaction(()=>{
          this.db.prepare('INSERT OR IGNORE INTO handoff_versions VALUES (?,?,?,?)').run(run.id,'plan',actual.version,JSON.stringify(actual));
          this.edit(run,r!,{planVersion:actual.version,reason:'План изменён до записи. Требуется новое заключение.'},actual.version);
        }).immediate();
        return;
      }
      const next=r.selected.length>0 && current.version!==r.version && n<run.improveLimit;
      r.status='closed';
      this.db.transaction(()=>{
        this.db.prepare('INSERT OR IGNORE INTO handoff_versions VALUES (?,?,?,?)').run(run.id,'plan',current.version,JSON.stringify(current));
        this.edit(run,r!,{planVersion:current.version,phase:next?'improving':'plan_ready',improveRound:next?n+1:n,question:null,reason:null},current.version);
      }).immediate();
      return;
    }
    const current=await c.read();
    if (current.version!==run.planVersion) {
      if (this.db.prepare("SELECT 1 FROM handoff_attempts WHERE runId=? AND role IN ('peer','improve') AND state IN ('uncertain','reserved','sent')").get(run.id)) return;
      this.db.transaction(()=>{
        this.db.prepare('INSERT OR IGNORE INTO handoff_versions VALUES (?,?,?,?)').run(run.id,'plan',current.version,JSON.stringify(current));
        this.store.transition({runId:run.id,revision:run.revision,phase:run.phase,eventId:'reread-'+run.revision,decision:'reread',basis:current.version},
          {planVersion:current.version,question:null,reason:'План изменился. Текущий круг перечитает файлы.'});
      }).immediate(); return;
    }
    if (!r || r.version!==current.version) {
      r={round:n,status:'improve',version:current.version,proposals:[],opinions:[],selected:[],subsetChecked:false};
      this.send(run,c,current,r,false); return;
    }
    if (r.status==='choice' || r.status==='closed') return;
    const row=this.db.prepare("SELECT a.id,a.state,r.value FROM handoff_attempts a LEFT JOIN handoff_results r ON r.attemptId=a.id WHERE a.runId=? AND a.role=? AND a.round=? AND a.planVersion=? AND a.state<>'cancelled' ORDER BY a.rowid DESC LIMIT 1")
      .get(run.id,r.status,n,r.version) as {id:string;state:string;value:string}|undefined;
    if(!row){
      this.send(run,c,current,r,r.status==='peer');
      return;
    }
    if(row.state==='failed')throw new HandoffAttemptError(row.id,'Проверка плана прервана.');
    if (row.state!=='completed' || !row.value) return;
    try {
      if (r.status==='improve') {
        const out=result.parse(reportBlock('handoff-improve',row.value));
        if (out.version!==r.version) throw new Error('Отчёт Improve относится к другой версии.');
        unique(out.proposals.map(p=>p.id));
        r.proposals=out.proposals;
        if (c.settings.peer) { this.send(run,c,current,r,true); return; }
      } else {
        const out=peerResult.parse(reportBlock('handoff-peer',row.value));
        if (out.version!==r.version) throw new Error('Заключение peer относится к другой версии.');
        r.proposals.push(...out.additions); unique(r.proposals.map(p=>p.id)); unique(out.opinions.map(o=>o.id));
        if (r.proposals.length!==out.opinions.length || out.opinions.some(o=>!r!.proposals.some(p=>p.id===o.id))) throw new Error('Неполное заключение peer.');
        r.opinions=out.opinions;
        if (out.opinions.some(o=>o.verdict==='refine')) {
          for (const o of out.opinions.filter(o=>o.verdict==='refine')) {
            if (!o.revised || o.revised.id!==o.id) throw new Error('Peer не вернул уточнённую формулировку.');
            r.proposals[r.proposals.findIndex(p=>p.id===o.id)]=o.revised;
          }
          const fp = JSON.stringify(r.proposals);
          const refineCount = (r.refineCount ?? 0) + 1;
          if (refineCount <= 2 && fp !== r.refineFingerprint) {
            r.refineCount = refineCount;
            r.refineFingerprint = fp;
            this.send(run,c,current,r,true); return;
          }
        }
      }
      this.offer(run,c,current,r);
    } catch (error) { throw new HandoffAttemptError(row.id,error); }
  }
}
