import { testBash } from './handoff-test-shell.ts';
import { checksByPhase,matchesCheckCommand,shellArg } from '../handoff-commands.ts';
import { documentChecksum } from '../handoff-gates.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { HandoffVerify,verifyOutcome,verifyCriteria,attributeRework } from '../handoff-gates.ts';
import type { Manifest } from '../handoff-plan-model.ts';
import { captureCandidate,candidateDiff } from '../handoff-candidate.ts';
import { resolveSettings } from '../handoff-settings.ts';
import type { HandoffRun } from '../model.ts';

const brief={goal:'Синтаксис',criteria:['Файлы исполняемы'],constraints:[],slug:'syntax',outOfScope:[],decisions:[],references:[],facts:[],proposals:[],unknowns:[],research:null,reconciliation:false};
const m:Manifest={entry:'PLAN.md',format:'ultra',version:'progress',documents:[{path:'PLAN.md',text:'[x] Task 1'},{path:'phase.md',text:'Проверить файлы.'}],
  verification:'Проверка: `node --check extra.js`',tasks:[{id:1,title:'Проверка',detail:'Исполнение',done:true,files:['main.js'],dependsOn:[],phase:1,kind:'code',source:'phase.md'}]};
const criteria=verifyCriteria(m,brief);
test('Verify keeps checkout checks and leaves an explicitly assigned list item to Review',()=>{
  const plan={...m,verification:"1. Prepare evidence for Review in Verify.\n\n   Проверка: `node --test`\n\n2. Give Review the same brief. During Review, run the installed client.\n\n   Проверка: `node client.cjs`\n\n3. Проверка: `node smoke.cjs`"};
  assert.deepEqual(verifyCriteria(plan,brief).flatMap(c=>c.command?[c.command]:[]),['node --test','node smoke.cjs']);
});
const sum=(s:string)=>createHash('sha256').update(s).digest('hex');
const facts=[{seq:5,command:documentChecksum(m.documents.map(d=>d.path)).command,output:m.documents.map(d=>sum(d.text)+'  '+d.path).join('\n'),exit:0},
  {seq:6,command:'node --check extra.js',output:'',exit:0}];
const gate=(status:string,role='verify')=>({schema_version:1,gate:role,status,blocking:status==='fail',
  blockers:status==='fail'?[{id:'syntax',severity:'error',summary:'Ошибка синтаксиса'}]:[],affected_files:['extra.js']});
const fence=(type:string,data:unknown)=>'```'+type+'\n'+JSON.stringify(data)+'\n```';
function output(status:string,candidate='snapshot',omit=false){
  return fence('handoff-verify',{candidate,plan:m.version,criteria:criteria.slice(0,omit?-1:undefined).map(c=>({id:c.id,action:'node --check extra.js',observation:'Проверен синтаксис.',outcome:'pass'}))})+'\n'+fence('aif-gate-result',gate(status));
}
test('Verify only advances the bound revision with terminal gate and all mandatory observations',()=>{
  for(const [status,early,last] of [['pass','review','review'],['warn','fix','review'],['fail','fix','manual']]){
    for(const round of [1,2]){
      const r={candidate:'snapshot',verifyLimit:2,verifyRound:round} as HandoffRun;
      const decide=(s:string,f=facts)=>verifyOutcome(s,{id:'attempt'},r,m,criteria,f).decision;
      const retry=round===1?'retry':'manual';assert.equal(decide(output(status)),round===1?early:last);
      assert.equal(decide(output(status),[{...facts[0],command:"/bin/bash -lc "+shellArg(facts[0].command)},facts[1]]),round===1?early:last);
      for(const s of ['PASS',output(status)+'\nextra',output(status).replace('"verify"','"review"'),output(status).replace('"schema_version":1','invalid'),
        output(status,'other'),output(status,'snapshot',true)])assert.equal(decide(s),retry);
      assert.equal(decide(output(status),[facts[0]]),retry);
      assert.equal(decide(output(status),[{...facts[0],output:sum('foreign')+'  PLAN.md'},facts[1]]),retry);
    }
  }
});
test('Handoff accepts the native Verify PASS suggestion and checks every declared command',()=>{
  const plan={...m,verification:'Выполнить `npm run typecheck`, затем обязательный CI-прогон `CI=1 npm test` и `bb plugin build .`.'};
  const required=verifyCriteria(plan,brief);
  const commands=required.flatMap(c=>c.command?[c.command]:[]);
  assert.deepEqual(commands,['npm run typecheck','CI=1 npm test','bb plugin build .']);
  for(const verification of [
    '2. `npm run typecheck`, `CI=1 npm test`, `bb plugin build .` успешны под Node 24.',
    '- `npm run typecheck`, `CI=1 npm test` and `bb plugin build .` pass on Node 24.',
  ])assert.deepEqual(verifyCriteria({...plan,verification},brief).flatMap(c=>c.command?[c.command]:[]),commands);
  const run={candidate:'snapshot',verifyLimit:2,verifyRound:1} as HandoffRun;
  const response=(action:string,next='/aif-commit')=>fence('handoff-verify',{candidate:run.candidate,plan:plan.version,
    criteria:required.map(c=>({id:c.id,action:c.command??action,observation:'Проверено наблюдаемое поведение.',outcome:'pass'}))})
    +'\n'+fence('aif-gate-result',{...gate('pass'),suggested_next:{command:next,reason:'Проверки прошли.'}});
  const observed=[facts[0],...commands.map((command,i)=>({command,seq:6+i,output:'',exit:0}))];
  const decide=(text:string,selected=observed)=>verifyOutcome(text,{id:'attempt'},run,plan,required,selected).decision;
  assert.equal(decide(response('CI=1 npm test')),'review');
  assert.equal(decide(response('CI=1 npm test','$aif-commit')),'review');
  assert.equal(decide(response('CI=1 npm test','/aif-verify')),'retry');
  assert.equal(decide(response('CI=1 npm test')+'\nпродолжение'),'retry');
  assert.equal(decide(response(facts[0].command)),'retry');
  assert.equal(decide(response('CI=1 npm test'),observed.slice(0,-1)),'retry');
  assert.equal(decide(response('CI=1 npm test'),[...observed,{...observed.at(-1)!,seq:20,exit:1}]),'fix');
});

test('Verify requires declared behavioral evidence even without a global shell command',()=>{
  const plan={...m,verification:'После обновления данные сохраняются.',
    tasks:[{...m.tasks[0],detail:'Продолжаются сохранённые настройки. Проверка: `node --check extra.js`'}]};
  const required=verifyCriteria(plan,brief);
  assert.deepEqual(required.map(c=>c.id),['B1','T1','plan']);
  const run={candidate:'snapshot',verifyLimit:2,verifyRound:1} as HandoffRun;
  const response=(action:string)=>fence('handoff-verify',{candidate:run.candidate,plan:plan.version,
    criteria:required.map(c=>({id:c.id,action,observation:'Документ существует.',outcome:'pass'}))})
    +'\n'+fence('aif-gate-result',gate('pass'));
  const alternate={...facts[0],seq:7,command:'sha256sum PLAN.md',output:sum(m.documents[0].text)+'  PLAN.md'};
  assert.equal(verifyOutcome(response(alternate.command),{id:'attempt'},run,plan,required,[...facts,alternate]).decision,'retry');
  assert.equal(verifyOutcome(response(facts[1].command),{id:'attempt'},run,plan,required,facts).decision,'review');
});

test('Verify refuses an unquoted shell wrapper that did not run the required command',()=>{
  const command='node -e "process.exit(7)"';
  const plan={...m,verification:'Проверка: `'+command+'`'};
  const required=verifyCriteria(plan,brief);
  const run={candidate:'snapshot',verifyLimit:2,verifyRound:1} as HandoffRun;
  const response=fence('handoff-verify',{candidate:run.candidate,plan:plan.version,
    criteria:required.map(c=>({id:c.id,action:c.command??facts[1].command,observation:'Получен код выхода.',outcome:'pass'}))})
    +'\n'+fence('aif-gate-result',gate('pass'));
  const invoke=(script:string,args:string[])=>spawnSync(testBash,['-lc',script,...args],{encoding:'utf8'});
  const unquoted=invoke('node',['-e','process.exit(7)']);
  const quoted=invoke(command,[]);
  assert.equal(unquoted.status,0);assert.equal(quoted.status,7);
  const decide=(actual:string,exit:number)=>verifyOutcome(response,{id:'attempt'},run,plan,required,[...facts,{seq:7,command:actual,exit,output:''}]);
  assert.equal(decide('/bin/bash -lc '+command,unquoted.status!).decision,'retry');
  assert.equal(decide("/bin/bash -lc '"+command+"'",quoted.status!).decision,'fix');
});

test('Verify binds a failing criterion to the original task and stops on ambiguous scope',()=>{
  const plan:Manifest={...m,tasks:[{...m.tasks[0],files:['shared.js']},{...m.tasks[0],id:2,files:['shared.js']}]};
  const required=verifyCriteria(plan,brief);
  const run={candidate:'snapshot',taskId:'2',verifyLimit:2,verifyRound:1} as HandoffRun;
  const response=(failed:string,status:string)=>fence('handoff-verify',{candidate:run.candidate,plan:plan.version,
    criteria:required.map(c=>({id:c.id,action:'node --check extra.js',observation:'Синтаксис проверен.',outcome:c.id===failed?'defect':'pass'}))})
    +'\n'+fence('aif-gate-result',{...gate(status),affected_files:['shared.js'],blockers:[{...gate(status).blockers[0],id:failed}]});
  const first=verifyOutcome(response('T1','fail'),{id:'attempt'},run,plan,required,facts);
  assert.equal(first.decision,'fix');assert.deepEqual(first.taskIds,[1]);
  const ambiguous=verifyOutcome(response('C1','fail'),{id:'attempt'},run,plan,required,facts);
  assert.equal(ambiguous.decision,'manual');assert.match(ambiguous.reason!,/Укажите Task N/);
});

test('Verify requires the latest successful fact for each local and global command',()=>{
  const syntax=facts[1].command, behavior='node verify.cjs';
  const plan:Manifest={...m,verification:'После обновления данные сохраняются.',
    tasks:[{...m.tasks[0],detail:'Проверка:\n  `'+syntax+'` и `'+behavior+'`'}]};
  const run={candidate:'snapshot',verifyLimit:2,verifyRound:1} as HandoffRun;
  const decide=(manifest:Manifest,observed:typeof facts,behaviorAction=syntax)=>{
    const required=verifyCriteria(manifest,brief);
    const response=fence('handoff-verify',{candidate:run.candidate,plan:manifest.version,criteria:required.map(c=>
      ({id:c.id,action:c.command?behaviorAction:syntax,observation:'Получен ожидаемый результат.',outcome:'pass'}))})
      +'\n'+fence('aif-gate-result',gate('pass'));
    return verifyOutcome(response,{id:'attempt'},run,manifest,required,[...facts,...observed]);
  };
  const failed={seq:10,command:behavior,output:'',exit:1};
  const wrapped={seq:8,command:"/bin/sh -c 'node verify.cjs'",output:'',exit:0};
  assert.equal(decide(plan,[]).decision,'retry');
  assert.equal(decide(plan,[wrapped]).decision,'review');
  const defect=decide(plan,[failed,wrapped]);
  assert.equal(defect.decision,'fix');assert.deepEqual(defect.taskIds,[1]);assert.match(defect.reason!,/Код выхода 1 · node verify.cjs/);
  const global={...plan,verification:'Выполнить `'+behavior+'`.'};
  assert.equal(decide(global,[wrapped],wrapped.command).decision,'review');
  assert.equal(decide(global,[failed,wrapped],wrapped.command).decision,'fix');
  assert.equal(decide(global,[failed,{...wrapped,seq:11}],behavior).decision,'review');
});

test('Verify uses explicit DoD commands and accepts technical checks on coordinator-only plans',()=>{
  const verification='test -s package.json';
  const plan:Manifest={...m,tasks:[{...m.tasks[0],kind:'deploy',title:'Publish release',detail:'Check: `'+verification+'`'}],
    verification:'Владелец подтвердил публикацию. Проверен манифест.'};
  const run={candidate:'snapshot',verifyLimit:2,verifyRound:1} as HandoffRun;
  const observed=[facts[0],{seq:6,command:verification,output:'',exit:0}];
  const decide=(manifest:Manifest,selected=observed)=>{
    const required=verifyCriteria(manifest,brief);
    const response=fence('handoff-verify',{candidate:run.candidate,plan:manifest.version,criteria:required.map(c=>
      ({id:c.id,action:verification,observation:'Манифест существует и не пуст.',outcome:'pass'}))})
      +'\n'+fence('aif-gate-result',gate('pass'));
    return verifyOutcome(response,{id:'attempt'},run,manifest,required,selected);
  };
  assert.deepEqual(verifyCriteria(plan,brief).map(c=>c.id),['B1','T1','plan']);
  assert.equal(decide(plan).decision,'review');
  assert.equal(decide(plan,[facts[0]]).decision,'retry');
  assert.equal(decide(plan,[facts[0],{...observed[1],exit:1}]).decision,'manual');
  for(const statement of [
    'От сервиса ожидается `HTTP 200`. Выполнить `'+verification+'`.',
    'Run `'+verification+'` and expect `HTTP 200` from the service.',
    'The service returns `HTTP 200`. Run `'+verification+'`.',
  ]){
    const manifest={...plan,verification:statement};
    assert.deepEqual(verifyCriteria(manifest,brief).flatMap(c=>c.command?[c.command]:[]),[verification]);
    assert.equal(decide(manifest).decision,'review');
  }
});

test('Verify requires nested check lists and recognizes commands described by their exit status',()=>{
  const green='test -s package.json';
  const red='test -s missing-probe-3687';
  const run={candidate:'snapshot',verifyLimit:2,verifyRound:1} as HandoffRun;
  const observed=(command:string,seq:number)=>({seq,command,output:'',exit:spawnSync(testBash,['-lc',command],{encoding:'utf8'}).status!});
  const greenFact=observed(green,6),redFact=observed(red,7);
  assert.equal(greenFact.exit,0);
  assert.equal(redFact.exit,1);
  for(const entry of [
    {detail:'Проверки:\n  - `'+green+'`\n  - `'+red+'` завершится с кодом 0.',verification:'Service returns `HTTP 200`.',id:'T1'},
    {detail:'Проверка: `'+green+'`',verification:'- `'+red+'` exits with code 0.\n- `HTTP 200` is returned.',id:'C1'},
  ]){
    const manifest={...m,verification:entry.verification,tasks:[{...m.tasks[0],detail:entry.detail}]};
    const required=verifyCriteria(manifest,brief);
    assert.ok(required.find(c=>c.id===entry.id)?.required.some(command=>command===red));
    assert.ok(required.every(c=>c.required.every(command=>command!=='HTTP 200')));
    const response=fence('handoff-verify',{candidate:run.candidate,plan:manifest.version,criteria:required.map(c=>
      ({id:c.id,action:c.command??green,observation:'Проверен код выхода.',outcome:'pass'}))})
      +'\n'+fence('aif-gate-result',gate('pass'));
    const decide=(selected:(typeof facts)[number][])=>verifyOutcome(response,{id:'attempt'},run,manifest,required,selected);
    assert.equal(decide([facts[0],greenFact]).decision,'retry');
    assert.equal(decide([facts[0],greenFact,redFact]).decision,'fix');
  }
});

test('new unlisted file at unchanged HEAD or outside Git reaches native check and a retry keeps candidate and coder count',async t=>{
  for(const git of [false,true]){
    const dir=await mkdtemp(join(tmpdir(),'gate-')),storage=await mkdtemp(join(tmpdir(),'gate-store-'));
    t.after(async()=>{await rm(dir,{recursive:true,force:true});await rm(storage,{recursive:true,force:true});});
    const gitCmd=(...args:string[])=>{const r=spawnSync('git',['-C',dir,...args]);assert.equal(r.status,0,r.stderr.toString());};
    if(git){gitCmd('init','-qb','main');gitCmd('-c','user.name=Test','-c','user.email=t@localhost','commit','--allow-empty','-qm','base');}
    for(const d of m.documents)await writeFile(join(dir,d.path),d.text);
    await writeFile(join(dir,'old-full.md'),'старый полный план');
    const h=createFakePluginHost({pluginId:'aif-chat',agentSkillIds:['aif-chat'],experimental_hostEntry:true});t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
    const store=new HandoffStore(h.bb.storage.database(),h.bb.log),verify=new HandoffVerify(store,h.bb);
    const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{git,strict:true});
    const r=store.start({threadId:randomUUID(),projectId:'p',environmentId:'e',hostId:'h',branch:null,settings,request:'check',messageId:'m',constraints:[],contextRefs:[]});
    const scope={root:dir,runId:r.id};
    const c={root:dir,settings,brief,read:async()=>m,write:async()=>m,capture:async()=>(await captureCandidate({...scope,git,exclude:m.documents.map(d=>d.path)},storage)).id,
      diff:(base:string,candidate:string)=>candidateDiff({...scope,base,candidate},storage),patch:async()=>({id:''}),apply:async()=>{}};
    const base=await c.capture();verify.save(r,'execution','base',base);
    await writeFile(join(dir,'extra.js'),'const = invalid');const candidate=await c.capture();
    verify.move(r,'fixture','checked',{phase:'verify',candidate,acceptedVersion:'accepted',planVersion:m.version,verifyRound:1});
    await verify.advance(store.get(r.id),c);await verify.advance(store.get(r.id),c);
    const a=store.db.prepare("SELECT * FROM handoff_attempts WHERE runId=? AND role='verify'").get(r.id) as {id:string;message:string};
    assert.match(a.message,/CHANGED_FILES=\["extra.js"\]/);assert.ok(a.message.includes('$aif-verify --strict'));
    const paths=JSON.parse(a.message.split('CHANGED_FILES=')[1].split('\n')[0]) as string[];
    const lint=spawnSync(process.execPath,['--check',...paths],{cwd:dir});assert.equal(lint.status,1);assert.match(lint.stderr.toString(),/extra\.js/);
    store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='checker',turnId='verify-1' WHERE id=?").run(a.id);
    store.recordResult({attemptId:a.id,runId:r.id,candidate,taskId:null,planVersion:m.version},'PASS');
    h.harness.sdk.stub('threads.events.list',()=>[]);
    await verify.advance(store.get(r.id),c);assert.equal(store.get(r.id).verifyRound,2);assert.equal(store.get(r.id).candidate,candidate);
    assert.equal(store.db.prepare("SELECT id FROM handoff_attempts WHERE role='coder'").all().length,0);
    await assert.rejects(verify.advance(store.get(r.id),{...c,read:async()=>({...m,version:'different-phase'})}),/изменил/);
  }
});

test('shell wrappers preserve the complete required command',()=>{
  const command='node verify.cjs';
  for(const actual of ["zsh -lc 'node verify.cjs'",'cmd.exe /d /s /c "node verify.cjs"',
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "node verify.cjs"']){
    assert.ok(matchesCheckCommand(actual,command),actual);
    assert.equal(matchesCheckCommand(actual.replace(command,command+' && echo different'),command),false);
  }
  const checksum=documentChecksum(['plan.md']).command;
  for(const wrapped of [
    "pwsh -NoLogo -ExecutionPolicy RemoteSigned -Command '"+checksum.replaceAll("'","''")+"'",
    'powershell.exe -NoProfile -Command "'+checksum.replaceAll('"','\\"')+'"',
    'pwsh -Command "'+checksum.replaceAll('"','`"')+'"',
  ]){
    assert.ok(matchesCheckCommand(wrapped,checksum),wrapped);
    assert.equal(matchesCheckCommand(wrapped+'; echo extra',checksum),false);
  }
  if(process.platform==='win32'){
    const check=documentChecksum(['package.json']);
    const observed=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-Command',check.command],{encoding:'utf8'});
    assert.equal(observed.status,0,observed.error?.message??observed.stderr);
    assert.equal(observed.stdout.trim(),createHash('sha256').update(readFileSync('package.json')).digest('hex')+'  package.json');
  }
  assert.equal(matchesCheckCommand('/bin/bash -lc node verify.cjs',command),false);
});

test('commit proof keeps the interrupted main-checkout turn and excludes untransferred workers',async t=>{
  const h=createFakePluginHost({pluginId:'aif-chat',agentSkillIds:['aif-chat'],experimental_hostEntry:true});
  t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  const db=h.bb.storage.database(),store=new HandoffStore(db,h.bb.log),ledger=new HandoffVerify(store,h.bb);
  const run=store.start({threadId:'owner',hostId:'host',projectId:'p',environmentId:'main',branch:'main',settings:{},request:'test',contextRefs:[],constraints:[],messageId:'start'});
  db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run.id);
  for(const [id,env,state] of [['first','main','failed'],['worker','other','failed'],['retry','main','completed']]){
    db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message)
      VALUES (?,?,'coder','1',1,?,'{}',?,'never',?,'turn','work')`).run(id,run.id,state,env,id);
  }
  db.prepare("UPDATE handoff_attempts SET candidate='previous' WHERE runId=?").run(run.id);
  db.prepare("INSERT INTO handoff_versions VALUES (?,'task_result','retry',?)").run(run.id,JSON.stringify({startSnapshot:'group-start'}));
  h.harness.sdk.stub('threads.events.list',({threadId}:{threadId:string})=>[
    {type:'turn/diff/updated',scope:{kind:'turn',turnId:'turn'},seq:1,data:{diff:threadId+' diff'}},
    {type:'turn/diff/updated',scope:{kind:'turn',turnId:'other'},seq:2,data:{diff:'unrelated'}}
  ]);
  assert.deepEqual(await ledger.commitProof(run,h.bb),[{diff:'first diff',snapshot:'previous'},{diff:'retry diff',snapshot:'group-start'}]);
});

test('sameWorkspaceDir normalizes macOS /private symlinks and Windows paths, and Verify accepts Node checksum fallback', async () => {
  const { sameWorkspaceDir, shellArg } = await import('../handoff-commands.ts');
  assert.equal(sameWorkspaceDir('/var/folders/ab/cd', '/private/var/folders/ab/cd/'), true);
  assert.equal(sameWorkspaceDir('/tmp/work', '/private/tmp/work'), true);
  assert.equal(sameWorkspaceDir('C:\\Repo\\Sub\\', 'c:/repo/sub'), true);
  assert.equal(sameWorkspaceDir('/tmp/a', '/tmp/b'), false);

  const files = JSON.stringify(m.documents.map(d => d.path));
  const nodeCmd = `node -e ${shellArg(`const fs=require('fs'),c=require('crypto');for(const p of ${files})console.log(c.createHash('sha256').update(fs.readFileSync(p)).digest('hex')+'  '+p)`)}`;
  const nodeFacts = [
    { seq: 5, command: nodeCmd, output: m.documents.map(d => sum(d.text) + '  ' + d.path).join('\n'), exit: 0 },
    ...facts.slice(1),
  ];
  const r = { candidate: 'snapshot', verifyLimit: 2, verifyRound: 1 } as HandoffRun;
  assert.equal(verifyOutcome(output('pass'), { id: 'a' }, r, m, criteria, nodeFacts).decision, 'review');
  const winStarFacts = [
    { ...facts[0], output: m.documents.map(d => sum(d.text) + ' *' + d.path).join('\r\n') },
    ...facts.slice(1),
  ];
  assert.equal(verifyOutcome(output('pass'), { id: 'a' }, r, m, criteria, winStarFacts).decision, 'review');
});

test('matchCommandEvidence confirms safe top-level && chains run as separate commands without bypassing failures or stateful prefixes', async () => {
  const { splitChainedCheckCommands, matchCommandEvidence } = await import('../handoff-commands.ts');
  const expected = 'swift test --filter CalcEngineTests.TokenizerTests && swift test --filter CalcEngineTests.CalcEngineTests && ! grep -rnE "^import (SwiftUI|AppKit|os|Cocoa)" Sources/CalcEngine';
  assert.deepEqual(splitChainedCheckCommands(expected), [
    'swift test --filter CalcEngineTests.TokenizerTests',
    'swift test --filter CalcEngineTests.CalcEngineTests',
    '! grep -rnE "^import (SwiftUI|AppKit|os|Cocoa)" Sources/CalcEngine',
  ]);
  // Quoted && stays intact inside its segment.
  assert.deepEqual(splitChainedCheckCommands('grep "a && b" file.ts && npm test'), ['grep "a && b" file.ts', 'npm test']);
  // State-changing prefixes, ||, ;, and newlines are never split.
  assert.equal(splitChainedCheckCommands('cd sub && npm test'), null);
  assert.equal(splitChainedCheckCommands('export NODE_ENV=test && npm test'), null);
  assert.equal(splitChainedCheckCommands('FOO=1 && npm test'), null);
  assert.equal(splitChainedCheckCommands('npm test || true'), null);
  assert.equal(splitChainedCheckCommands('npm test; npm run lint'), null);

  const allPass = [
    { seq: 16, command: 'swift test --filter CalcEngineTests.TokenizerTests', exit: 0 },
    { seq: 18, command: 'swift test --filter CalcEngineTests.CalcEngineTests', exit: 0 },
    { seq: 20, command: '! grep -rnE "^import (SwiftUI|AppKit|os|Cocoa)" Sources/CalcEngine', exit: 0 },
  ];
  assert.deepEqual(matchCommandEvidence(allPass, expected), allPass[2]);
  // Missing one segment stays unconfirmed.
  assert.equal(matchCommandEvidence(allPass.slice(0, 2), expected), undefined);
  // Failing earlier segment returns that exact failure (short-circuit semantics).
  const failSecond = [
    { seq: 16, command: 'swift test --filter CalcEngineTests.TokenizerTests', exit: 0 },
    { seq: 18, command: 'swift test --filter CalcEngineTests.CalcEngineTests', exit: 1 },
  ];
  assert.deepEqual(matchCommandEvidence(failSecond, expected), failSecond[1]);

  // Leading `cd <same-root> &&` (bare, quoted, or inside zsh -lc) matches, while another dir or extra command is rejected.
  const root = '/Users/vechkasov/workspace/lab/mac-eng-calc-e2e';
  const expectedSingle = 'swift test --filter CalcEngineTests.FormatterTests';
  assert.ok(matchesCheckCommand(`cd ${root} && ${expectedSingle}`, expectedSingle, root));
  assert.ok(matchesCheckCommand(`cd "${root}" && ${expectedSingle}`, expectedSingle, root));
  assert.ok(matchesCheckCommand(`zsh -lc 'cd ${root} && ${expectedSingle}'`, expectedSingle, root));
  assert.equal(matchesCheckCommand(`cd /tmp/other && ${expectedSingle}`, expectedSingle, root), false);
  assert.equal(matchesCheckCommand(`cd ${root} && ${expectedSingle} && echo extra`, expectedSingle, root), false);
  const cdFact = [{ seq: 16, command: `cd ${root} && ${expectedSingle}`, exit: 0, cwd: root }];
  assert.deepEqual(matchCommandEvidence(cdFact, expectedSingle), cdFact[0]);
});

test('commitProof and proofTree support verified snapshot-pair proofs for providers without turn/diff/updated events', async t => {
  const { mkdtemp, writeFile, rm, unlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const { captureCandidate, commitCandidate } = await import('../handoff-candidate.ts');
  const { checkpointGroup } = await import('../handoff-checkpoint.ts');

  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const db = h.bb.storage.database();
  const store = new HandoffStore(db, h.bb.log);
  const ledger = new HandoffVerify(store, h.bb);
  const run = store.start({ threadId: 'owner', hostId: 'host', projectId: 'p', environmentId: 'main', branch: 'main', settings: {}, request: 'test', contextRefs: [], constraints: [], messageId: 'start' });
  db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run.id);

  // Set up a real temp repo and storage vault.
  const root = await mkdtemp(join(tmpdir(), 'handoff-snap-proof-repo-'));
  const storage = await mkdtemp(join(tmpdir(), 'handoff-snap-proof-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const runGit = (...args: string[]) => exec('git', ['-C', root, ...args]);
  await runGit('init', '-b', 'main');
  await runGit('config', 'user.email', 'test@example.com');
  await runGit('config', 'user.name', 'Test User');
  await writeFile(join(root, 'a.txt'), 'v1\n');
  await writeFile(join(root, 'del.txt'), 'remove me\n');
  await writeFile(join(root, 'PLAN.md'), '# Plan\n- [x] Task 1\n');
  await runGit('add', '.');
  await runGit('commit', '-m', 'init');

  const baseSnap = await captureCandidate({ root, runId: run.id, git: true, exclude: ['PLAN.md'] }, storage);
  await writeFile(join(root, 'a.txt'), 'v2\n');
  await writeFile(join(root, 'added.txt'), 'new file\n');
  await unlink(join(root, 'del.txt'));
  const afterSnap = await captureCandidate({ root, runId: run.id, git: true, exclude: ['PLAN.md'] }, storage);

  // Provider emits NO turn/diff/updated events (like acp-antigravity / claude-code).
  h.harness.sdk.stub('threads.events.list', () => []);
  db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message)
    VALUES ('a1',?,'coder','1',1,'completed','{}','main','never','thr_acp','t1','work')`).run(run.id);
  db.prepare("INSERT INTO handoff_versions VALUES (?,'task_result','a1',?)").run(run.id, JSON.stringify({
    startSnapshot: baseSnap.id, candidate: afterSnap.id, checked: [{ seq: 1, command: 'test', cwd: root, exitCode: 0, outputRef: 'thr_acp#msg=1', report: null }],
  }));

  const proof = await ledger.commitProof(run, h.bb);
  assert.deepEqual(proof, [{ snapshot: baseSnap.id, before: baseSnap.id, after: afterSnap.id }]);

  // checkpointGroup replays the snapshot-pair proof cleanly onto base.
  const ck = await checkpointGroup({
    root, branch: 'main', docs: [{ path: 'PLAN.md', text: '# Plan\n- [x] Task 1\n' }],
    accepted: { runId: run.id, base: baseSnap.id, candidate: afterSnap.id, proof },
  }, storage);
  assert.match(ck.sha, /^[a-f0-9]{40}$/);

  // commitCandidate commits the verified changes cleanly.
  const committed = await commitCandidate({
    root, runId: run.id, branch: 'main', base: baseSnap.id, candidate: afterSnap.id, proof,
  }, storage);
  assert.equal(committed.status, 'committed');
  assert.match(committed.sha ?? '', /^[a-f0-9]{40}$/);
  assert.equal((await runGit('status', '--short')).stdout.trim(), '');
});

test('gateFacts accepts empty cwd from claude-code while rejecting foreign non-empty cwd, and verifyOutcome coerces string taskIds like T1', async t => {
  const { gateFacts } = await import('../handoff-gates.ts');
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  h.harness.sdk.stub('threads.events.list', () => [
    { type: 'item/completed', scope: { kind: 'turn', turnId: 't1' }, seq: 1, data: { item: { type: 'commandExecution', command: 'swift build', cwd: '', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' } } },
    { type: 'item/completed', scope: { kind: 'turn', turnId: 't1' }, seq: 2, data: { item: { type: 'commandExecution', command: 'swift test', cwd: '/tmp/other', status: 'completed', exitCode: 0, aggregatedOutput: 'wrong dir' } } },
  ]);
  const observed = await gateFacts(h.bb, { id: 'a1', state: 'completed', threadId: 'thr', turnId: 't1', value: null, requested: '{}', reportedModel: null, role: 'verify', message: '' }, '/repo');
  assert.deepEqual(observed.map(f => f.command), ['swift build']);

  // String taskIds like "T1" or "1" coerce to positive integers cleanly, and labelled SHA strings like "прогресс <sha>" normalize.
  const r = { candidate: 'snapshot', verifyLimit: 2, verifyRound: 1 } as HandoffRun;
  const body = output('pass').replace('"outcome":"pass"', '"outcome":"pass","taskIds":["T1"]');
  assert.equal(verifyOutcome(body, { id: 'a' }, r, m, criteria, facts).decision, 'review');
  const labelledSha = 'a'.repeat(64);
  const labelledM = { ...m, version: labelledSha };
  const labelledBody = output('pass').replace(m.version, `прогресс ${labelledSha}`);
  assert.equal(verifyOutcome(labelledBody, { id: 'a' }, r, labelledM, criteria, facts).decision, 'review');
});

test('matchCommandEvidence compares direct vs split seq freshness, enforces ascending distinct events, and normalizes T-prefixed changes[].taskId + cd root in Verify', async () => {
  const { matchCommandEvidence } = await import('../handoff-commands.ts');
  const { reviewSource } = await import('../handoff-review.ts');
  const expected = 'npm run build && npm test';

  // (a) Old combined PASS superseded by newer split FAIL -> FAIL
  assert.equal(matchCommandEvidence([
    { seq: 1, command: 'npm run build && npm test', exit: 0 },
    { seq: 2, command: 'npm run build', exit: 0 },
    { seq: 3, command: 'npm test', exit: 1 },
  ], expected)?.exit, 1);

  // (b) Old combined PASS superseded by newer standalone segment FAIL -> FAIL
  assert.equal(matchCommandEvidence([
    { seq: 1, command: 'npm run build && npm test', exit: 0 },
    { seq: 2, command: 'npm test', exit: 1 },
  ], expected)?.seq, 2);

  // (c) Old combined FAIL superseded by newer split PASS -> PASS
  const recovered = matchCommandEvidence([
    { seq: 1, command: 'npm run build && npm test', exit: 1 },
    { seq: 2, command: 'npm run build', exit: 0 },
    { seq: 3, command: 'npm test', exit: 0 },
  ], expected);
  assert.equal(recovered?.exit, 0);
  assert.equal(recovered?.seq, 3);

  // (d) Reverse order (test before build) is rejected
  assert.equal(matchCommandEvidence([
    { seq: 1, command: 'npm test', exit: 0 },
    { seq: 2, command: 'npm run build', exit: 0 },
  ], expected), undefined);

  // (e) Duplicate segments require distinct events
  assert.equal(matchCommandEvidence([
    { seq: 1, command: 'node migrate.js', exit: 0 },
  ], 'node migrate.js && node migrate.js'), undefined);
  assert.equal(matchCommandEvidence([
    { seq: 1, command: 'node migrate.js', exit: 0 },
    { seq: 2, command: 'node migrate.js', exit: 0 },
  ], 'node migrate.js && node migrate.js')?.seq, 2);

  // (f) Earlier pass of first segment invalidated by later failure of same segment
  const staleFirst = matchCommandEvidence([
    { seq: 1, command: 'npm run build', exit: 0 },
    { seq: 2, command: 'npm run build', exit: 1 },
    { seq: 3, command: 'npm test', exit: 0 },
  ], expected);
  assert.equal(staleFirst?.exit, 1);
  assert.equal(staleFirst?.seq, 2);

  // (f2) Earlier pass of first segment must not bridge across a failing direct combined run
  const bridgedAcrossDirectFail = matchCommandEvidence([
    { seq: 1, command: 'npm run build', exit: 0 },
    { seq: 2, command: 'npm run build && npm test', exit: 1 },
    { seq: 3, command: 'npm test', exit: 0 },
  ], expected);
  assert.equal(bridgedAcrossDirectFail?.exit, 1);
  assert.equal(bridgedAcrossDirectFail?.seq, 2);

  // (g) verifyOutcome passes root so `cd <root> && <cmd>` and Claude Code's `cd <root>; <cmd>` match, while pipes remain rejected
  const r = { candidate: 'snapshot', verifyLimit: 2, verifyRound: 1 } as HandoffRun;
  const cdFacts = facts.map(f => ({ ...f, cwd: '/workspace/app' }));
  const cdBody = output('pass').replaceAll('"action":"node --check extra.js"', '"action":"cd /workspace/app && node --check extra.js"');
  assert.equal(verifyOutcome(cdBody, { id: 'a' }, r, m, criteria, cdFacts).decision, 'review');
  const semiFacts = cdFacts.map(f => ({ ...f, command: `cd /workspace/app; ${f.command}` }));
  assert.equal(verifyOutcome(output('pass'), { id: 'a' }, r, m, criteria, semiFacts).decision, 'review');
  assert.equal(matchesCheckCommand('cd /workspace/app; npm test 2>&1 | tail -20', 'npm test', '/workspace/app'), false);
  assert.equal(matchesCheckCommand('cd /other/dir; npm test', 'npm test', '/workspace/app'), false);
  // Real defects reported by Verify still route immediately to coder fix even if a passing check command was piped (while PASS remains strictly gated).
  const pipedDefectBody = fence('handoff-verify', {
    candidate: r.candidate, plan: m.version,
    criteria: criteria.map(c => ({ id: c.id, action: 'node --check extra.js', observation: c.id === 'T1' ? 'Broken migration order' : 'ok', outcome: c.id === 'T1' ? 'defect' : 'pass', ...(c.id === 'T1' ? { taskIds: ['T1'] } : {}) })),
  }) + '\n' + fence('aif-gate-result', { ...gate('fail'), blockers: [{ id: 'T1', severity: 'error', file: 'main.js', summary: 'Broken migration order' }] });
  const pipedFacts = [semiFacts[0], { ...semiFacts[1], command: 'cd /workspace/app; node --check extra.js 2>&1 | tail -20' }];
  assert.equal(verifyOutcome(pipedDefectBody, { id: 'a' }, r, m, criteria, pipedFacts).decision, 'fix');
  assert.equal(verifyOutcome(output('pass'), { id: 'a' }, r, m, criteria, pipedFacts).decision, 'retry');

  // (h) reviewSource normalizes T-prefixed and numeric changes[].taskId
  const revRun = { candidate: 'snap-1', reviewRound: 1 } as HandoffRun;
  const revText = fence('handoff-review', {
    candidate: 'snap-1', round: 1, observations: 'checked', items: [],
    changes: [{ file: 'src/a.ts', taskId: 'T1', reason: 'added feature', behavior: true }],
  }) + '\n' + fence('aif-gate-result', {
    ...gate('pass', 'review'),
    affected_files: ['src/a.ts'],
    suggested_next: { command: null, reason: null },
  });
  const parsed = reviewSource('review', { id: 'rev-1', state: 'completed', threadId: 't-rev', turnId: 'u-1', value: revText, requested: '{}', reportedModel: null, role: 'review', message: '' }, revRun, ['src/a.ts'], ['1']);
  assert.equal(parsed.draft.changes[0]?.taskId, '1');
});

test('attributeRework treats a shared-file blocker as resolved when all owning tasks are already matched, and still flags uncovered ambiguity', () => {
  const multi: Manifest = {
    entry: 'PLAN.md', format: 'x', version: 'v1', documents: [], verification: '',
    tasks: [
      { id: 12, title: 'UI primitives', detail: '', done: true, files: ['components/ui/tabs.tsx'], dependsOn: [], phase: 1, kind: 'code', source: 'PLAN.md' },
      { id: 16, title: 'Card shell', detail: '', done: true, files: ['src/client-card.tsx'], dependsOn: [12], phase: 2, kind: 'code', source: 'PLAN.md' },
      { id: 17, title: 'Card tabs', detail: '', done: true, files: ['src/client-card.tsx'], dependsOn: [16], phase: 2, kind: 'code', source: 'PLAN.md' },
    ],
  };
  // All owners of src/client-card.tsx (16, 17) are already covered by the `plan` scope -> no false manual pause!
  const covered = attributeRework(multi, [
    { id: 'T12', taskIds: [12] },
    { id: 'plan', taskIds: [12, 16, 17] },
    { id: 'ARCH-1', files: ['src/client-card.tsx'] },
  ]);
  assert.deepEqual(covered.taskIds.sort((a, b) => a - b), [12, 16, 17]);
  assert.deepEqual(covered.unresolved, []);

  // Without explicit coverage of both owners, the shared file remains ambiguous (unresolved).
  const ambiguous = attributeRework(multi, [
    { id: 'T12', taskIds: [12] },
    { id: 'ARCH-1', files: ['src/client-card.tsx'] },
  ]);
  assert.deepEqual(ambiguous.taskIds, [12]);
  assert.deepEqual(ambiguous.unresolved, ['ARCH-1']);
});

test('verifyOutcome proceeds to Review on nonblocking WARN with 0 defects/blockers when affected_files include non-task docs or plan files', () => {
  const twoTaskPlan: Manifest = {
    ...m,
    tasks: [
      { id: 1, title: 'One', detail: 'Проверка: `node --check a.js`', done: true, files: ['a.js'], dependsOn: [], phase: 1, kind: 'code', source: 'PLAN.md' },
      { id: 2, title: 'Two', detail: 'Проверка: `node --check b.js`', done: true, files: ['b.js'], dependsOn: [], phase: 1, kind: 'code', source: 'PLAN.md' },
    ],
  };
  const crit = verifyCriteria(twoTaskPlan, brief);
  const run = { candidate: 'snapshot', verifyLimit: 5, verifyRound: 1 } as HandoffRun;
  const warnBody = fence('handoff-verify', {
    candidate: run.candidate, plan: twoTaskPlan.version,
    criteria: crit.map(c => ({ id: c.id, action: c.commands[0], observation: 'ok', outcome: 'pass' })),
  }) + '\n' + fence('aif-gate-result', {
    schema_version: 1, gate: 'verify', status: 'warn', blocking: false, blockers: [],
    affected_files: ['a.js', 'docs/deployment.md', 'PLAN.md'],
  });
  const warnFacts = [
    facts[0],
    { seq: 6, command: 'node --check extra.js', output: '', exit: 0 },
    { seq: 7, command: 'node --check a.js', output: '', exit: 0 },
    { seq: 8, command: 'node --check b.js', output: '', exit: 0 },
  ];
  const res = verifyOutcome(warnBody, { id: 'v-warn' }, run, twoTaskPlan, crit, warnFacts);
  assert.equal(res.decision, 'review');

  // Post-push release commands (e.g. `test-bench .`, `git push`) are deferred out of pre-commit Verify/Review.
  const withPostPush = [
    '- [ ] Offline gate:',
    '  Проверка: `npm test`',
    '  Проверка: `test-bench .`',
    '- Review: release gate on pushed branch.',
    '  Проверка: `test-bench .`',
    '  Проверка: `node smoke.cjs`',
  ].join('\n');
  const phased = checksByPhase(withPostPush);
  assert.deepEqual(phased.review, ['node smoke.cjs']);
  assert.deepEqual(phased.deferred, ['test-bench .']);
  const critPostPush = verifyCriteria({ ...twoTaskPlan, verification: withPostPush }, brief);
  assert.deepEqual(critPostPush.flatMap(c => c.command ? [c.command] : []), ['npm test']);

  // Chained commands like `npm test && test-bench .` keep local checks runnable and defer only the post-push part.
  const chainedPostPush = [
    '- [ ] Chained offline + post-push:',
    '  Проверка: `npm run typecheck && npm test && test-bench .`',
    '- Review: combined check.',
    '  Проверка: `node smoke.cjs && git push`',
  ].join('\n');
  const phasedChained = checksByPhase(chainedPostPush);
  assert.deepEqual(phasedChained.review, ['node smoke.cjs']);
  assert.deepEqual(phasedChained.deferred, ['git push']);
  const critChained = verifyCriteria({ ...twoTaskPlan, verification: chainedPostPush }, brief);
  assert.deepEqual(critChained.flatMap(c => c.command ? [c.command] : []), ['npm run typecheck', 'npm test']);
});
