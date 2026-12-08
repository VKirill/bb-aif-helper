import { documentChecksum } from '../handoff-gates.ts';
import { reviewProject } from './handoff-skill-fixture.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { HandoffVerify, verifyCriteria } from '../handoff-gates.ts';
import { HandoffReview, type Finding } from '../handoff-review.ts';
import { HandoffResults, type Rework } from '../handoff-results.ts';
import { reviewHelper } from '../handoff-review-helper.ts';
import { resolveSettings } from '../handoff-settings.ts';
import { parseReplyGate } from '../gate.ts';
import type { Manifest } from '../handoff-plan-model.ts';

const files = ['first.js', 'second.js'];
const commands = files.map(file => 'node --check ' + file);
const m: Manifest = { entry: 'PLAN.md', documents: [{ path: 'PLAN.md', text: 'Принятый план' }],
  version: 'v', format: 'full', verification: 'Проверить синтаксис.',
  tasks: files.map((file, i) => ({ id: i + 1, title: file, detail: 'Проверка: `'+commands[i]+'`', files: [file],
    phase: 1, source: 'PLAN.md', kind: 'code', dependsOn: [], done: true })),
};
const brief = { goal: 'Синтаксис', criteria: ['Файлы исполняемы'], constraints: [], slug: 'syntax',
  outOfScope: [], decisions: [], references: [], facts: [], proposals: [], unknowns: [], research: null, reconciliation: false };
const fence = (name: string, value: unknown) => '```'+name+'\n'+JSON.stringify(value)+'\n```';
const gate = (role: 'verify'|'review', blockers: { id: string; severity: string; summary: string; file?: string }[]) =>
  fence('aif-gate-result', { schema_version: 1, gate: role, status: blockers.length?'fail':'pass', blocking: !!blockers.length,
    blockers, affected_files: files });

async function fixture(t: TestContext, verifyLimit=3) {
  const h = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const reviewer = new HandoffReview(store,h.bb), verifier = new HandoffVerify(store, h.bb);
  const settings = resolveSettings({ providerId: 'codex', model: 'test', reasoningLevel: null }, { git: false, check: true, verifyLimit });
  const run = store.start({ threadId: 'owner', projectId: 'p', environmentId: 'env', hostId: 'host', branch: null,
    request: 'Проверить оба файла.', contextRefs: [], constraints: [], messageId: 'start', settings, limits:settings });
  const current = () => store.get(run.id);
  for (const task of m.tasks) store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id, String(task.id));
  reviewer.save(run, 'plan', m.version, m);
  reviewer.save(run, 'execution', 'base', 'base');
  reviewer.save(run, 'execution', 'group', { ids: [1, 2], snapshot: 'base' });
  store.transition({ runId: run.id, phase: run.phase, revision: run.revision, eventId: 'fixture', decision: 'fixture', basis: 'candidate' },
    { phase: 'verify', taskId: '2', candidate: 'old', planVersion: m.version, verifyRound: 1 },
    undefined, { checkout: '/p', artifact: '/p/PLAN.md', exists: false });
  let candidate = 'old';
  const reviewRoot = await reviewProject(t);
  const context = { root: '/p', settings, brief, read: async () => m, capture: async () => candidate,
    write: async () => { throw new Error('Ledger is closed'); }, diff: async () => ({ files, diff: 'полный diff' }),
    patch: async () => ({id:''}), apply: async () => {},
    helper: async (operation: 'prepare'|'finish', payload: unknown) =>
      JSON.parse(await reviewHelper({ root: reviewRoot, operation, payload: JSON.stringify(payload) })) };
  function complete(role: string, value: string, turnId=role) {
    const attempt = store.db.prepare('SELECT * FROM handoff_attempts WHERE runId=? AND role=? ORDER BY rowid DESC LIMIT 1')
      .get(run.id, role) as { id: string; taskId: string; candidate: string; planVersion: string };
    store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId=?,turnId=? WHERE id=?").run(role, turnId, attempt.id);
    store.recordResult({ ...attempt, runId: run.id, attemptId: attempt.id }, value);
    return attempt.id;
  }
  function events(turnId: string, ...observations: {command: string; output?: string}[]) {
    h.harness.sdk.stub('threads.events.list', () => observations.map(({command, output}, i) => ({
      seq: i + 1, type: 'item/completed', scope: { kind: 'turn', turnId }, data: { item: { type: 'commandExecution',
        command, cwd: '/p', status: 'completed', exitCode: 0, aggregatedOutput: output } },
    })));
  }
  function assignment() {
    const data = store.db.prepare("SELECT message FROM handoff_attempts WHERE runId=? AND role='coder'").get(run.id) as { message: string };
    assert.deepEqual(reviewer.read<Rework>(current(), 'execution', 'rework')?.taskIds, [1, 2]);
    assert.match(data.message, /Task 1, Task 2/);
    return data.message;
  }
  async function localCheck() {
    candidate = 'fixed';
    complete('coder', 'Исправлены оба файла.');
    const results = new HandoffResults(store, h.bb);
    await results.advance(current(), context);
    const { message } = store.db.prepare("SELECT message FROM handoff_attempts WHERE runId=? AND role='task_check'").get(run.id) as { message: string };
    for (const command of commands) assert.ok(message.includes(command));
    complete('task_check', 'Проверено.');
    events('task_check', { command: commands[0] });
    await assert.rejects(results.advance(current(), context), /не все команды/);
    assert.equal(current().phase, 'implementing');
    events('task_check', ...commands.map(command => ({command})));
    await results.advance(current(), context);
    assert.equal(current().phase, 'verify');
    assert.equal(current().candidate, 'fixed');
  }
  return { store, context, current, verifier, reviewer, complete, events, assignment, localCheck, results:new HandoffResults(store,h.bb) };
}

test('Verify after Review receives the preceding release evidence and rechecks a legacy handoff only once',async t=>{
  const f=await fixture(t,1);
  const round=f.verifier.move(f.current(),'fixture_after_review','repaired',{reviewRound:2});
  f.verifier.save(round,'review','previous',{round:1,candidate:'before-fix'});
  f.verifier.save(round,'review_packet','primary',{round:1,candidate:'before-fix',sources:[{thread:'review-thread',checks:[{seq:30,command:'node release.cjs',exit:1,output:'MODULE_NOT_FOUND'}]}]});
  f.verifier.save(round,'review_finish','primary',{candidate:'before-fix',items:[],decisions:[],bbReply:{gate:{blockers:[{id:'release-missing',summary:'Include the missing file.'}]}}});
  await f.verifier.advance(round,f.context);
  const query=f.store.db.prepare("SELECT id,message FROM handoff_attempts WHERE runId=? AND role='verify' ORDER BY rowid");
  const requests=()=>query.all(round.id) as {id:string;message:string}[];
  const first=requests()[0];
  for(const fact of ['before-fix','release-missing','review-thread#msg=30','MODULE_NOT_FOUND'])assert.ok(first.message.includes(fact),fact);
  f.store.db.prepare('UPDATE handoff_attempts SET message=? WHERE id=?').run('Legacy Verify request',first.id);
  const completeBlocked=async()=>{
    const turnId=requests().at(-1)!.id;
    f.complete('verify','incomplete Verify report',turnId);
    f.events(turnId);
    await f.verifier.advance(f.current(),f.context);
    assert.ok(f.verifier.read(f.current(),'manual',String(f.current().revision)));
  };
  await completeBlocked();
  await f.verifier.advance(f.current(),f.context);
  assert.equal(requests().length,2);
  assert.ok(requests()[1].message.includes('review-thread#msg=30'));
  await completeBlocked();
  await f.verifier.advance(f.current(),f.context);
  assert.equal(requests().length,2);
});

test('only a fully evidenced nonblocking Verify warning can recheck an unchanged candidate',async t=>{
  for(const blocking of [false,true]){
    const f=await fixture(t);
    await f.verifier.advance(f.current(),f.context);
    const report=fence('handoff-verify',{candidate:'old',plan:m.version,criteria:verifyCriteria(m,brief).map(c=>({
      id:c.id,action:c.id==='T2'?commands[1]:commands[0],observation:'Проверен синтаксис.',outcome:'pass'}))});
    const verdict=fence('aif-gate-result',{schema_version:1,gate:'verify',status:blocking?'fail':'warn',blocking,
      blockers:blocking?[{id:'bug',severity:'error',file:files[0],summary:'Дефект'}]:[],affected_files:[files[0]]});
    f.complete('verify',report+'\n'+verdict);
    f.events('verify',{command:documentChecksum(["PLAN.md"]).command,output:createHash('sha256').update(m.documents[0].text).digest('hex')+'  PLAN.md'},...commands.map(command=>({command})));
    await f.verifier.advance(f.current(),f.context);
    f.complete('coder','Содержимое кандидата осталось прежним.');
    const c={...f.context,diff:async()=>({diff:'',files:[]})};
    if(blocking){await assert.rejects(f.results.advance(f.current(),c),/не содержит изменений/);continue;}
    await f.results.advance(f.current(),c);
    f.complete('task_check','Команда выполнена.');f.events('task_check',{command:commands[0]});
    await f.results.advance(f.current(),c);
    assert.equal(f.current().phase,'verify');assert.equal(f.current().verifyRound,2);assert.equal(f.current().candidate,'old');
  }
});

for (const ambiguous of [false, true]) test(`Verify keeps every independent defect, ambiguous=${ambiguous}`, async t => {
  const f = await fixture(t);
  await f.verifier.advance(f.current(), f.context);
  const defect = (id: string, summary: string, file?: string) => ({ id, severity: 'error', summary, file });
  const response = fence('handoff-verify', { candidate: 'old', plan: m.version, criteria: verifyCriteria(m, brief).map(criterion =>
    ({ id: criterion.id, action: criterion.id==='T2'?commands[1]:commands[0],
      observation: 'Проверено поведение '+criterion.id, outcome: criterion.id==='T1'?'defect':'pass' })) });
  f.complete('verify', response+'\n'+gate('verify', [defect('T1', 'Дефект первого критерия', files[0]),
    defect('independent', 'Самостоятельный блокер второго задания', ambiguous?undefined:files[1])]));
  f.events('verify', { command: documentChecksum(["PLAN.md"]).command, output: createHash('sha256').update(m.documents[0].text).digest('hex')+'  PLAN.md' },
    ...commands.map(command => ({command})));
  await f.verifier.advance(f.current(), f.context);
  if (ambiguous) {
    assert.equal(f.current().phase, 'verify');
    assert.match(f.current().reason!, /Укажите Task N/);
    await assert.rejects(f.reviewer.owner(f.current(), f.context, 'restart', 'Поправить ошибку.'), /Укажите Task N/);
    await f.reviewer.owner(f.current(), f.context, 'restart', 'Task 2: исправить самостоятельный блокер.');
  }
  const message = f.assignment();
  assert.match(message, /^\$aif-fix --fix-now --no-patch Fix Task 1, Task 2 in @PLAN\.md\nREWORK REQUEST \(Task 1, Task 2 · Tier L1 \(test\)\) — THIS IS THE PRIMARY TASK/);
  assert.match(message, /cannot be satisfied inside this workspace/);
  assert.match(message, /Дефект первого критерия/);
  assert.match(message, /independent/);
  if (!ambiguous) await f.localCheck();
});

test('Review warning with no findings keeps the same candidate eligible for the next independent round',async t=>{
  const f=await fixture(t);
  const plan={...m,tasks:[m.tasks[0]]};
  const c={...f.context,read:async()=>plan,diff:async()=>({files:[files[0]],diff:'первый файл'})};
  f.reviewer.save(f.current(),'plan',plan.version,plan);
  await f.verifier.advance(f.current(),c);
  const verified=f.complete('verify','Принятый Verify.');
  f.reviewer.save(f.current(),'verify',verified,{decision:'review'});
  f.reviewer.move(f.current(),'fixture-review',verified,{phase:'review',reviewRound:1});
  await f.reviewer.advance(f.current(),c);
  f.complete('review',fence('handoff-review',{candidate:'old',round:1,observations:'Отмечено ограничение среды.',
    changes:[{file:files[0],taskId:'1',reason:'Поведение',behavior:true}],items:[]})+'\n'+
    fence('aif-gate-result',{schema_version:1,gate:'review',status:'warn',blocking:false,blockers:[],affected_files:[files[0]]}));
  await f.reviewer.advance(f.current(),c);
  assert.equal(f.current().phase,'implementing');
  f.complete('coder','Изменения кода не требуются.');
  const same={...c,diff:async()=>({diff:'',files:[]})};
  await f.results.advance(f.current(),same);
  f.complete('task_check','Проверено.');f.events('task_check',{command:commands[0]});
  await f.results.advance(f.current(),same);
  assert.equal(f.current().phase,'verify');assert.equal(f.current().reviewRound,2);assert.equal(f.current().verifyRound,1);
});

for (const ambiguous of [false, true]) test(`Review retains a verified critical and a dropped mandatory UNCLEAR, ambiguous=${ambiguous}`, async t => {
  const f = await fixture(t);
  await f.verifier.advance(f.current(), f.context);
  const verified = f.complete('verify', 'Принятый Verify.');
  f.reviewer.save(f.current(), 'verify', verified, { decision: 'review' });
  f.reviewer.move(f.current(), 'fixture-review', verified, { phase: 'review', reviewRound: 1 });
  await f.reviewer.advance(f.current(), f.context);
  const real: Finding = { id: 'real', section: 'critical', text: 'Недопустимый результат Task 1', files: [files[0]], input: 'вход',
    expected: 'пустой результат', actual: 'элемент', impact: 'лишний вывод', evidence: 'журнал', mandatory: true, basisFiles: [files[0]], taskIds: [1] };
  const unclear: Finding = { ...real, id: 'unknown', section: 'suggestion', text: 'Обязательная проверка Task 2',
    files: ambiguous?['unmapped.js']:[files[1]], basisFiles: [], taskIds: ambiguous?undefined:[2] };
  const review = f.complete('review', fence('handoff-review', { candidate: 'old', round: 1, observations: 'Проверены изменения.',
    changes: files.map((file, i) => ({ file, taskId: String(i+1), reason: 'Поведение', behavior: true })), items: [real, unclear] })+'\n'+
    gate('review', [{ id: real.id, severity: 'error', summary: real.text, file: files[0] }]));
  await f.reviewer.advance(f.current(), f.context);
  f.complete('check', fence('handoff-validation', { candidate: 'old', round: 1, decisions: [
    { id: 'review.real', verdict: 'modify', assessment: 'REAL', severity: 'unchanged', reason: 'Подтверждён дефект.', evidence: 'журнал',
      basisFiles: [files[0]], modified: 'Проверенный дефект Task 1' },
    { id: 'review.unknown', verdict: 'drop', assessment: 'UNCLEAR', severity: 'unchanged', reason: 'Нет необходимой записи.',
      evidence: 'неполный журнал', basisFiles: unclear.files },
  ] }));
  await f.reviewer.advance(f.current(), f.context);
  const finished = f.reviewer.read<{finished:{output:string};bbReply:{output:string}}>(f.current(), 'review_finish', review)!;
  assert.deepEqual(parseReplyGate(finished.finished.output).gate?.blockers.map(blocker => blocker.id), ['review-critical-1']);
  if (ambiguous) {
    assert.equal(f.current().phase, 'review');
    assert.match(f.current().reason!, /Укажите Task N/);
    await f.reviewer.owner(f.current(), f.context, 'restart', 'Task 2: проверить обязательный сценарий.');
  }
  const message = f.assignment();
  assert.deepEqual(parseReplyGate(finished.bbReply.output).gate?.blockers.map(blocker => blocker.id), ['review.real']);
  assert.match(message, /review\.real/);
  assert.match(message, /review\.unknown/);
  assert.match(message, /Проверенный дефект Task 1/);
  f.complete('coder','Без изменений.');
  await assert.rejects(f.results.advance(f.current(),{...f.context,diff:async()=>({diff:'',files:[]})}),/не содержит изменений/);
});
