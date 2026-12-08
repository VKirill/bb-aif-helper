import { testBash } from './handoff-test-shell.ts';
import { documentChecksum } from '../handoff-gates.ts';
import { installTestSkills } from './handoff-skill-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, dirname, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync,spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { captureCandidate,candidateDiff,saveTaskReport } from '../handoff-candidate.ts';
import { HandoffResults } from '../handoff-results.ts';
import { verifyCriteria, verifyOutcome } from '../handoff-gates.ts';
import { checkCommandsInMarkdown } from '../handoff-commands.ts';
import { nextGroup } from '../handoff-execution.ts';
import { HandoffRuntime } from '../handoff-runtime.ts';
import { HandoffStore } from '../handoff-store.ts';
import { resolveSettings } from '../handoff-settings.ts';
import type { HandoffRun } from '../model.ts';
import { HandoffPlanning } from '../handoff-planning.ts';
import { loadManifest, planDestination, preparePlanBranch, updatePlanBundle } from '../handoff-plan.ts';
import { type PlanOptions } from '../handoff-plan-model.ts';

const request = 'Давай второй вариант';
const brief = { goal:'Результат',slug:'second-option',criteria:['Видно два элемента'],constraints:[],outOfScope:['Поиск'],
  facts:[],proposals:[],unknowns:[],decisions:[],references:[{seq:2,quote:'Второй — два элемента'}],research:null,reconciliation:false };
const initial = (): PlanOptions => ({ runId:randomUUID(),mode:'full',slug:brief.slug,git:false,createBranch:false,
  baseBranch:'main',prefix:'feature/',sourceBranch:null });
async function project(t: { after(f: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(),'handoff-plan-'));
  t.after(() => rm(root,{ recursive:true,force:true }));
  await mkdir(join(root,'.ai-factory'));
  await writeFile(join(root,'.ai-factory/config.yaml'),'git:\n  enabled: true\n  create_branches: true\n');
  await installTestSkills(root, 'aif-plan');
  return root;
}
async function write(root: string, file: string, value: string) {
  await mkdir(dirname(join(root,file)),{recursive:true}); await writeFile(join(root,file),value);
}
const phaseName = 'phase-01-setup.md';
function body(o: PlanOptions) {
  return ['<!-- handoff:task:' + o.runId + ' -->',...(o.mode === 'ultra' ? ['<!-- aif:plan-mode:ultra -->'] : []),'# Plan',
    'Branch: none','Created: 2026-12-04','## Original Request',request,'## Settings','- Testing: yes','- Logging: standard','- Docs: no',
    '- Commit strategy: incremental','- Development methodology: implementation-first','## Goal and scope','Two elements. Out of scope: search.',
    ...(o.mode === 'ultra' ? ['## Architecture and Decisions','Single source.','## Phase Index','1. [Phase](' + phaseName + ')','## Cross-Phase Dependencies','None.'] : []),
    '## Tasks','- [ ] Task 1: Expected two elements. Test rendering. ' + (o.mode === 'ultra' ? '([details](' + phaseName + '#task-1-render)) ' : '') + 'Files: `app.ts`. Depends on none.',
    ...(o.mode === 'ultra' ? [] : ['  Проверка: `node --check app.js`']),
    '## Definition of Done','Two elements after refresh.'].join('\n');
}
const phase = '## Task 1: Render\n### Verification\nTest rendering. Проверка: `node --check app.js`\n### Acceptance Criteria\nExpected two elements.';
const evidence = { brief, request, layout:'classic' as const };

for (const mode of ['fast','full','ultra'] as const) test(mode + ' preserves a previous Run and validates the installed format', async t => {
  const root = await project(t);
  const o = { ...initial(),mode };
  const old = await planDestination({root,options:o});
  const doc = body(o);
  await write(root,old.entry,doc);
  if (mode === 'ultra') await write(root,posix.join(posix.dirname(old.entry),phaseName),phase);
  const read = () => loadManifest({root,options:o,entry:old.entry,evidence});
  const a = await read();
  assert.equal(a.tasks[0].id,1); assert.equal(a.documents.length,mode === 'ultra' ? 2 : 1);
  assert.deepEqual(checkCommandsInMarkdown(a.tasks[0].detail),['node --check app.js']);
  const checkFile=mode==='ultra'?posix.join(posix.dirname(old.entry),phaseName):old.entry;
  const checkDoc=mode==='ultra'?phase:doc;
  await write(root,checkFile,checkDoc.replace('Проверка: `node --check app.js`','Проверить синтаксис.'));
  await assert.rejects(read,error=>error instanceof Error && error.message.includes(checkFile) && error.message.includes('команды проверки Task 1'));
  await write(root,checkFile,checkDoc);
  const fresh = {...o,runId:randomUUID()};
  const next = await planDestination({root,options:fresh});
  assert.notEqual(next.entry,old.entry); assert.equal(next.exists,false);
  await write(root,next.entry,body(fresh));
  assert.equal(await readFile(join(root,old.entry),'utf8'),doc);
  assert.equal((await read()).version,a.version);
  await write(root,old.entry,doc.replace('implementation-first','tdd'));
  await assert.rejects(read,/granularity/);
  await write(root,old.entry,doc);
  if (mode === 'ultra') {
    const file = posix.join(posix.dirname(old.entry),phaseName);
    await write(root,file,phase + '\nChanged last phase.');
    assert.notEqual((await read()).version,a.version);
    await write(root,file,phase + '\n' + phase); await assert.rejects(read,/связь Task/);
    await write(root,file,phase); await write(root,posix.join(posix.dirname(old.entry),'phase-02-other.md'),phase);
    await assert.rejects(read,/несвязанная/);
    await rm(join(root,file)); await assert.rejects(read,/отсутствует/);
  }
  const formatPath='.codex/skills/aif-plan/references/TASK-FORMAT.md';
  const reference=await readFile(join(root,formatPath),'utf8');
  await write(root,formatPath,reference.replace(/\r?\n/g,'\r\n')+'\r\nUpdated commentary.\r\n');
  await write(root,'.ai-factory.json',JSON.stringify({agents:[{id:'universal',skillsDir:'.agents/skills'},{id:'codex',skillsDir:'.codex/skills'}]}));
  // Restore a complete plan before checking a compatible template upgrade.
  await write(root,old.entry,doc);
  if(mode==='ultra'){
    await write(root,posix.join(posix.dirname(old.entry),phaseName),phase);
    await rm(join(root,posix.dirname(old.entry),'phase-02-other.md'),{force:true});
  }
  await read();
  await write(root,formatPath,'unknown');
  await assert.rejects(read,/не поддерживается/);
});

test('Full retains nested shell blocks and does not borrow a command from a neighboring task',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  const firstCommand='node --check '+String.fromCharCode(92)+'\n  app.js';
  const nestedCommand=firstCommand.split('\n').map(line=>'  '+line).join('\n');
  const details=['  ```bash',nestedCommand,'  ````',
    '- [ ] Task 2: Expected rendering. Files: `other.js`. Depends on 1.','  Проверка: `node --check other.js`'].join('\n');
  const doc=body(options).replace('  Проверка: `node --check app.js`',details);
  await write(root,entry,doc);
  const input={root,entry,options,evidence};
  const m=await loadManifest(input);
  assert.deepEqual(m.tasks.map(t=>checkCommandsInMarkdown(t.detail)),[[firstCommand],['node --check other.js']]);
  assert.equal(formattedPlan(doc),doc);
  await write(root,entry,doc.replace(nestedCommand,'  # Запустить проверку'));
  await assert.rejects(loadManifest(input),/команды проверки Task 1/);
});

test('shell verification blocks preserve conditionals and report independent check exits',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'package.json','{}');
  const conditional='if [ -f package.json ]; then\n  node -e "process.exit(0)"\nfi';
  const independent=['node -e "process.exit(7)"','node -e "process.exit(0)"'];
  const fenced=(body:string)=>'```sh\n'+body+'\n```';
  const doc=body(options).replace('  Проверка: `node --check app.js`',[fenced(conditional),fenced(independent.join('\n')),'Проверка: `node --version`'].join('\n'));
  await write(root,entry,doc);
  const m=await loadManifest({root,entry,options,evidence});
  const commands=checkCommandsInMarkdown(m.tasks[0].detail);
  assert.deepEqual(commands,[conditional,...independent,'node --version']);
  const run=(command:string)=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'}).status;
  assert.equal(run(independent.join('\n')),0);
  assert.deepEqual(commands.map(run),[0,7,0,0]);

  await write(root,'package.json',JSON.stringify({scripts:{build:'exit 7',typecheck:'exit 7',test:'exit 0'}}));
  await write(root,'tests/smoke.test.cjs','require("node:test")("smoke", () => {});');
  const common=['npx tsc','npm run build','node --test tests/*.test.cjs'];
  const commonCommands=checkCommandsInMarkdown(fenced(common.join('\n')));
  assert.deepEqual(commonCommands,common);
  assert.deepEqual(commonCommands.slice(1).map(run),[7,0]);

  const acceptance=['npm run typecheck','npm test','bb plugin build .'];
  const acceptanceCommands=checkCommandsInMarkdown(fenced(acceptance.join('\n')));
  assert.deepEqual(acceptanceCommands,acceptance);
  assert.deepEqual(acceptanceCommands.slice(0,2).map(run),[7,0]);
});

test('Checks retains inline commands through prose and a fenced script until the next section',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'marker','ready');
  const green='test -s marker';
  const red='test -s missing-file';
  const script="cat <<'END'\n### Acceptance Criteria\nEND";
  const checks=[
    '  Checks:',
    '  - `'+green+'`',
    '',
    '  The fixture prints its literal content.',
    '',
    '  ~~~bash',
    ...script.split('\n').map(line=>'  '+line),
    '  ~~~',
    '',
    '  The last item checks the resulting files.',
    '',
    '  - `'+red+'`',
    '  ### Acceptance Criteria',
    '  - `test -s excluded-file`',
  ].join('\n');
  await write(root,entry,body(options).replace('  Проверка: `node --check app.js`',checks));
  const m=await loadManifest({root,entry,options,evidence});
  const commands=checkCommandsInMarkdown(m.tasks[0].detail);
  assert.deepEqual(commands,[green,script,red]);
  assert.deepEqual(commands.map(command=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'}).status),[0,0,1]);
});

test('Markdown scopes a Checks item to its descendants and preserves its full command list',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'check.cjs','process.exit(0);');
  const checks=[
    '  - Checks:',
    '    - `node --check check.cjs`',
    '    - Execute the fixture:',
    '      ~~~sh',
    '      node check.cjs',
    '      ~~~',
    '',
    '    - `test ! -e optional-file`',
    '',
    '  - Out of scope:',
    '    - `test -s excluded-file`',
  ].join('\n');
  await write(root,entry,body(options).replace('  Проверка: `node --check app.js`',checks));
  const m=await loadManifest({root,entry,options,evidence});
  const commands=checkCommandsInMarkdown(m.tasks[0].detail);
  assert.deepEqual(commands,['node --check check.cjs','node check.cjs','test ! -e optional-file']);
  assert.deepEqual(commands.map(command=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'}).status),[0,0,0]);
});

test('Markdown keeps Checks scope across both CommonMark paragraph continuations',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'check.cjs','process.exit(0);');
  const required='test -s agreement.json';
  for(const indent of ['  ','    ']){
    const checks=[
      '  - Checks:',
      indent+'Run these before handoff.',
      '    - `'+required+'`',
      '    - Проверка тела ответа:',
      '      ~~~sh',
      '      node check.cjs',
      '      ~~~',
      '  - Out of scope:',
      '    - `test -s excluded-file`',
    ].join('\n');
    await write(root,entry,body(options).replace('  Проверка: `node --check app.js`',checks));
    const m=await loadManifest({root,entry,options,evidence});
    const commands=checkCommandsInMarkdown(m.tasks[0].detail);
    assert.deepEqual(commands,[required,'node check.cjs']);
    assert.deepEqual(commands.map(command=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'}).status),[1,0]);
  }
});

for(const mode of ['fast','full'] as const) test(mode+' keeps checklist source structure for current and stored tasks',async t=>{
  const root=await project(t),options={...initial(),mode};
  const {entry}=await planDestination({root,options});
  await write(root,'check.cjs','process.exit(0);');
  const required=['node --check check.cjs','node check.cjs'];
  const checks=[
    '- Checks:',
    '  - `'+required[0]+'`',
    '  - Verify the fixture:',
    '    ~~~sh',
    '    '+required[1],
    '    ~~~',
    '',
    '- Out of scope:',
    '  - `test -s excluded-file`',
  ];
  for(const indent of ['    ','  ']){
    const block=checks.map(line=>line?indent+line:line).join('\n');
    await write(root,entry,body(options).replace('  Проверка: `node --check app.js`',block));
    const m=await loadManifest({root,entry,options,evidence});
    const old={...m,tasks:m.tasks.map(task=>({...task,detail:task.title}))};
    for(const plan of [m,old]){
      const commands=verifyCriteria(plan,brief).find(item=>item.id==='T1')?.required;
      assert.deepEqual(commands,required);
    }
    const run=(command:string)=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'}).status;
    assert.deepEqual(required.map(run),[0,0]);
    assert.equal(run('test -s excluded-file'),1);
  }
});

test('Verify ignores all command forms in excluded Markdown scopes and still requires release checks',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'check.cjs','process.exit(0);');
  const syntax='node --check check.cjs';
  const behavior='node check.cjs';
  const release='test -s release-ready';
  const excluded=['test -s excluded-fence','test -s excluded-label','test -s excluded-list'];
  const fenced=(command:string,indent='')=>[indent+'~~~sh',indent+command,indent+'~~~'].join('\n');
  const task=[
    '  - Checks:',
    '    - `'+syntax+'`',
    '',
    '  - Out of scope:',
    '',
    fenced(excluded[0],'    '),
    '    Проверка: `'+excluded[1]+'`',
    '    - `'+excluded[2]+'`',
    '    ### Verification',
    '    Check: `'+excluded[0]+'`',
    '',
    '  Out of scope: publishing a release.',
    '  Check: `'+excluded[1]+'`',
    '',
    '  - Checks:',
    '    - `'+behavior+'`',
  ].join('\n');
  const completion=[
    '    Out of scope: literal fixture text.',
    '',
    fenced(syntax),
    '### Out of scope',
    fenced(excluded[0]),
    'Проверка: `'+excluded[1]+'`',
    '- `'+excluded[2]+'` exits with code 0.',
    '#### Verification',
    'Check: `'+excluded[0]+'`',
    '### Release checks',
    'Out of scope: кэширование ответов.',
    '',
    '---',
    '',
    'Checks:',
    '',
    fenced(release),
  ].join('\n');
  const doc=body(options).replace('  Проверка: `node --check app.js`',task).replace('Two elements after refresh.',completion);
  await write(root,entry,doc);
  const manifest=await loadManifest({root,entry,options,evidence});
  const criteria=verifyCriteria(manifest,brief);
  assert.deepEqual(criteria.find(c=>c.id==='T1')?.required,[syntax,behavior]);
  assert.deepEqual(criteria.flatMap(c=>c.command?[c.command]:[]),[syntax,release]);

  const candidate='candidate';
  const run={candidate,verifyRound:1,verifyLimit:2} as HandoffRun;
  const report=(type:string,data:unknown)=>'```'+type+'\n'+JSON.stringify(data)+'\n```';
  const output=report('handoff-verify',{candidate,plan:manifest.version,criteria:criteria.map(c=>
    ({id:c.id,action:c.command??syntax,observation:'Проверен код выхода.',outcome:'pass'}))})
    +'\n'+report('aif-gate-result',{schema_version:1,gate:'verify',status:'pass',blocking:false,blockers:[],affected_files:[],
      suggested_next:{command:null,reason:null}});
  const facts=()=>[documentChecksum([entry]).command,syntax,behavior,release,...excluded].map((command,i)=>{
    const observed=spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'});
    return {seq:i+1,command,output:observed.stdout,exit:observed.status!};
  });
  const failing=facts();
  assert.deepEqual(failing.map(f=>f.exit),[0,0,0,1,1,1,1]);
  assert.equal(verifyOutcome(output,{id:'verify'},run,manifest,criteria,failing).decision,'fix');
  await write(root,'release-ready','ready');
  const expected=facts();
  assert.deepEqual(expected.map(f=>f.exit),[0,0,0,0,1,1,1]);
  assert.equal(verifyOutcome(output,{id:'verify'},run,manifest,criteria,expected).decision,'review');
});

test('shell verification mode ends at sibling list items and headings',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'app.cjs','module.exports = {};');
  await write(root,'check.cjs','process.exit(1);');
  const syntax='node --check app.cjs';
  const red='test -s agreement.json';
  const handled='node -e "process.exit(7)"\nrc=$?\ntest "$rc" -eq 7';
  const split=['node check.cjs',syntax];
  const fence=(script:string,indent='   ')=>
    [indent+'~~~sh',...script.split('\n').map(line=>indent+line),indent+'~~~'].join('\n');
  const separate='1. Both checks below must pass separately.';
  const together='1. Both checks below run together, not separately.';
  const load=async(text:string[])=>{
    await write(root,entry,body(options).replace('Two elements after refresh.',text.join('\n')));
    return checkCommandsInMarkdown((await loadManifest({root,entry,options,evidence})).verification,true);
  };
  const exec=(command:string)=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'}).status;

  const mixed=await load([separate,fence(split.join('\n')),'','2. Verify expected exit 7 in one shell script.',fence(handled)]);
  assert.deepEqual(mixed,[...split,handled]);
  assert.deepEqual(mixed.map(exec),[1,0,0]);

  for(const boundary of ['2. Release checks. Each command must exit 0.','### Release checks\nEach command must exit 0.']){
    const checks=await load([together,fence(handled),'',boundary,fence([red,syntax].join('\n'))]);
    assert.deepEqual(checks,[handled,red,syntax]);
    assert.deepEqual(checks.map(exec),[0,1,0]);
  }

  const nested=await load([
    separate,'   - These checks run together, not separately.',fence(handled,'     '),'',
    '   - Run the remaining checks.',fence(split.join('\n'),'     '),
  ]);
  assert.deepEqual(nested,[handled,...split]);
  assert.deepEqual(nested.map(exec),[0,1,0]);
});

test('Markdown can declare separate checks using project executables',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await write(root,'check-fixture.cjs','process.exit(1);');
  await write(root,'app.cjs','module.exports = {};');
  const separate='Both checks below must pass separately.';
  const together='Both checks below run together, not separately.';
  const block=(commands:string[],intro=separate)=>[intro,'','The commands use files in the project root.','','```sh',...commands,'```'].join('\n');
  const checks=['node check-fixture.cjs','node --check app.cjs'];
  const doc=body(options).replace('Two elements after refresh.',block(checks));
  await write(root,entry,doc);
  const input={root,entry,options,evidence};
  const m=await loadManifest(input);
  const commands=checkCommandsInMarkdown(m.verification,true);
  assert.deepEqual(commands,checks);
  const checkExit=(command:string,expected:number)=>{
    const result=spawnSync(testBash,['-s'],{input:command,cwd:root,encoding:'utf8'});
    assert.equal(result.status,expected,[command,result.error?.message,result.stderr].filter(Boolean).join('\n'));
  };
  checkExit(checks.join('\n'),0);
  checkExit(commands[0],1);
  checkExit(commands[1],0);
  for(const grouped of [checks,['false','true']]){
    await write(root,entry,doc.replace(block(checks),block(grouped,together)));
    const serial=checkCommandsInMarkdown((await loadManifest(input)).verification,true);
    assert.deepEqual(serial,[grouped.join('\n')]);
    checkExit(serial[0],0);
  }
  await write(root,entry,doc.replace(block(checks),block(['false','rc=$?','test "$rc" -eq 1'])));
  await assert.rejects(loadManifest(input),/отдельн.*shell/i);
});

test('verification fences preserve heredocs, handled failures, and shared shell state',async t=>{
  const root=await project(t),options=initial();
  const {entry}=await planDestination({root,options});
  await mkdir(join(root,'fixture'));
  await write(root,'fixture/marker','ready');
  const heredoc="cat <<'END'\n  literal fixture\nEND\ntest -s missing-file";
  const expectedFailure='node -e "process.exit(7)"\nrc=$?\ntest "$rc" -eq 7';
  const sharedState=[
    'cd fixture',
    'export CHECK_MODE=ready',
    'node -e \'if (process.env.CHECK_MODE !== "ready" || !require("node:fs").existsSync("marker")) process.exit(1)\'',
  ].join('\n');
  const fence=(script:string,indent='')=>[indent+'~~~bash',...script.split('\n').map(line=>indent+line),indent+'~~~'].join('\n');
  const taskChecks=[fence(heredoc,'  '),fence(expectedFailure),fence(sharedState)].join('\n');
  const doc=body(options).replace('  Проверка: `node --check app.js`',taskChecks)
    .replace('Two elements after refresh.',fence(heredoc,'  '));
  await write(root,entry,doc);
  const m=await loadManifest({root,entry,options,evidence});
  const run=(command:string)=>spawnSync(testBash,['-lc',command],{cwd:root,encoding:'utf8'});
  for(const markdown of [m.tasks[0].detail,m.verification]){
    const [command]=checkCommandsInMarkdown(markdown);
    const result=run(command);
    assert.equal(result.status,1);
    assert.equal(result.stdout,'  literal fixture\n');
    assert.equal(result.stderr,'');
  }
  const commands=checkCommandsInMarkdown(m.tasks[0].detail);
  assert.deepEqual(commands,[heredoc,expectedFailure,sharedState]);
  assert.equal(run(commands[1]).status,0);
  assert.equal(run(commands[2]).status,0);
});

for(const mode of ['fast','full','ultra'] as const) test(mode+' ignores Markdown headings inside verification scripts',async t=>{
  const root=await project(t),options={...initial(),mode};
  const {entry}=await planDestination({root,options});
  const script="cat <<'END'\n## Fixture heading\n## Task 99: fixture\nEND\ntest -s missing-file";
  const fence=['```sh',script,'```'].join('\n');
  const unrelated=['## Notes','```sh','false','```'].join('\n');
  const doc=body(options).replace('Two elements after refresh.',fence+'\n'+unrelated);
  await write(root,entry,mode!=='ultra'?doc.replace('\n## Definition of Done','\n'+fence+'\n## Definition of Done'):doc);
  if(mode==='ultra'){
    const withCheckList=phase.replace('Test rendering. Проверка: ', '- ');
    await write(root,join(dirname(entry),phaseName),withCheckList+'\n'+fence+'\n'+unrelated);
  }
  const m=await loadManifest({root,entry,options,evidence});
  const expected=['node --check app.js',script];
  const taskCommands=checkCommandsInMarkdown(m.tasks[0].detail);
  assert.deepEqual(taskCommands,expected);
  assert.deepEqual(checkCommandsInMarkdown(m.verification,true),[script]);
  const result=spawnSync(testBash,['-lc',taskCommands[1]],{cwd:root,encoding:'utf8'});
  assert.equal(result.status,1);
  assert.equal(result.stdout,'## Fixture heading\n## Task 99: fixture\n');
});

test('accepted Fast and Full plans give incomplete scheduling hints a safe fallback',async t=>{
  const root=await project(t);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{parallel:2});
  for(const mode of ['fast','full'] as const){
    const options={...initial(),mode};
    const {entry}=await planDestination({root,options});
    const doc=body(options).replace('Files: `app.ts`. Depends on none.','Files: `src/*`. Depends on 99.')
      .replace('## Definition of Done','- [ ] Task 2: Expected rendering. Files: `other.js`. Depends on none.\n  Проверка: `node --check other.js`\n## Definition of Done');
    const input={root,entry,options,evidence};
    await write(root,entry,doc);
    const broken=await loadManifest(input);
    assert.deepEqual(broken.tasks[0].files,[]);
    const fallback=nextGroup(broken,settings,false);
    assert.deepEqual(fallback.ids,[1]);assert.equal(fallback.sequential,true);assert.match(fallback.reason!,/99/);
    await write(root,entry,doc.replace('Depends on 99.','Depends on none.'));
    const unknown=nextGroup(await loadManifest(input),settings,false);
    assert.deepEqual(unknown.ids,[1]);assert.equal(unknown.sequential,false);
  }
});

test('Git preparation obeys the Run settings and can resume the same branch at its base', async t => {
  const root = await project(t);
  const git = (...args: string[]) => execFileSync('git',['-C',root,...args],{ encoding:'utf8' }).trim();
  const o = initial();
  // Git off also works outside a repository.
  await preparePlanBranch({root,options:o,destination:await planDestination({root,options:o})});
  git('init','-qb','main'); git('-c','user.name=Test','-c','user.email=t@localhost','commit','--allow-empty','-qm','base');
  o.git = true; o.sourceBranch = 'main';
  const keep = await planDestination({root,options:o}); await preparePlanBranch({root,options:o,destination:keep});
  assert.equal(git('branch','--show-current'),'main'); assert.match(keep.entry,/second-option.md$/);
  o.createBranch = true;
  const branch = await planDestination({root,options:o});
  await preparePlanBranch({root,options:o,destination:branch}); await preparePlanBranch({root,options:o,destination:branch});
  assert.equal(git('branch','--show-current'),'feature/second-option'); assert.match(branch.entry,/feature-second-option.md$/);
});

test('question, verified quote and planner packet survive reload without restarting the interview', async t => {
  const root = await project(t);
  const dataDir = join(root,'db');
  let h = createFakePluginHost({ pluginId:'aif-chat',dataDir,experimental_hostEntry:true,agentSkillIds:['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  function setup() {
    h.harness.sdk.stub('threads.events.list',() => [{ seq:2,type:'item/completed',data:{item:{type:'agentMessage',text:'Второй — два элемента'}} }]);
    const store = new HandoffStore(h.bb.storage.database(),h.bb.log);
    return { store, engine:new HandoffPlanning(store,h.bb,{
      destination:(_,options) => planDestination({root,options}),prepare:(_,options,destination) => preparePlanBranch({root,options,destination}),
      load:(_,options,d,b) => loadManifest({root,options,entry:d.entry,evidence:{ ...evidence,brief:b }}),
    }) };
  }
  let {store,engine} = setup();
  const run = store.start({threadId:'owner',hostId:'host',projectId:'p',environmentId:'env',branch:null,request,contextRefs:['owner#3'],constraints:[],
    messageId:'start',settings:resolveSettings({providerId:'codex',model:'planner',reasoningLevel:'high'},{git:false,explore:true})});
  store.db.prepare("INSERT INTO handoff_attempts(id,runId,role,round,state,requested,environmentId,resume,turnId,message) VALUES ('interview',?,'grilling',1,'completed','{}','env','never','turn','')").run(run.id);
  const fence = (label: string, value: unknown) => '```'+label+'\n'+JSON.stringify(value)+'\n```';
  store.db.prepare('INSERT INTO handoff_messages VALUES (?,?,?,?)').run('owner','s4',run.id,JSON.stringify({ kind:'planner',turnId:'turn',text:fence('handoff-brief',brief) }));
  await engine.advance('owner'); await engine.advance('owner');
  const attempt = () => store.db.prepare("SELECT * FROM handoff_attempts WHERE role='planner' ORDER BY rowid DESC LIMIT 1").get() as {id:string;message:string;state:string};
  function result(value: unknown) {
    const a=attempt(); store.db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=?").run(a.id);
    store.recordResult({attemptId:a.id,runId:run.id,taskId:null,candidate:null,planVersion:null},fence('handoff-plan',value));
  }
  assert.match(attempt().message,/Второй — два элемента/); assert.doesNotMatch(attempt().message,/HANDOFF_BRANCH_PREPARED/);
  assert.match(attempt().message,/^\$aif-plan full @/);
  result({kind:'question',question:'Какой цвет?',options:['Синий','Зелёный']}); await engine.advance('owner');
  h = await h.harness.lifecycle.reload(plugin); ({store,engine}=setup());
  assert.match(store.get(run.id).question!,/Какой цвет/);
  engine.ownerAnswer(store.get(run.id),'Старый ответ',1);
  assert.ok(store.get(run.id).question);
  engine.ownerAnswer(store.get(run.id),'Зелёный',10); await engine.advance('owner');
  assert.match(attempt().message,/Owner answered.*Зелёный/);
  assert.match(attempt().message,/HANDOFF_MODE: 1/);
  const o = {...initial(),runId:run.id};
  const dest = await planDestination({root,options:o}); await write(root,dest.entry,body(o));
  // Even without a handoff-plan JSON fence, planner falls back to reading the valid plan file from disk.
  const noFenceAttempt = attempt();
  store.db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=?").run(noFenceAttempt.id);
  store.recordResult({attemptId:noFenceAttempt.id,runId:run.id,taskId:null,candidate:null,planVersion:null},'Plan saved to ' + dest.entry);
  await engine.advance('owner');
  assert.equal(store.get(run.id).phase,'plan_ready');
  assert.equal(store.db.prepare("SELECT id FROM handoff_attempts WHERE role='grilling'").all().length,1);
  store.db.prepare("UPDATE handoff_settings SET value=json_set(value,'$.control','manual') WHERE runId=?").run(run.id);
  const c=engine.improveContext(store.get(run.id),async()=>{throw new Error('replanning should not write files');});
  await new HandoffReady(store).action(store.get(run.id),c,'request_replanning','Использовать бирюзовый цвет.');
  assert.equal(store.get(run.id).phase,'planning');
  await engine.advance('owner');
  assert.match(attempt().message,/бирюзовый/);
  assert.match(attempt().message,/Второй — два элемента/);
});

test('partial Ultra write resumes from known bytes and protects an independently edited phase',async t=>{
  const root=await project(t), options={...initial(),mode:'ultra' as const};
  const {entry}=await planDestination({root,options});
  const file=join(dirname(entry),phaseName);
  await write(root,entry,body(options));await write(root,file,phase);
  const input={root,entry,options,evidence};
  const before=await loadManifest(input);
  const after=before.documents.map(d=>({...d,text:d.text+'\nПриёмка обновлена.'}));
  await write(root,file,'чужая правка');
  await assert.rejects(updatePlanBundle({...input,before,after}),/изменён независимо/);
  assert.equal(await readFile(join(root,entry),'utf8'),before.documents[0].text);
  await write(root,file,after[1].text);
  const applied=await updatePlanBundle({...input,before,after});
  assert.deepEqual(applied.documents,after);
  assert.equal((await updatePlanBundle({...input,before,after})).version,applied.version);
});

import { formattedPlan,HandoffReady } from '../handoff-ready.ts';
test('plan-checker covers ready, mixed, complete model output, fragment, empty and fallback',()=>{
  const ready='# Plan\n## Tasks\n- [x] Finished\n- [ ] Next';
  assert.equal(formattedPlan(''),''); assert.equal(formattedPlan(ready),ready);
  assert.equal(formattedPlan(ready.replace('[ ] Next','Next')),ready);
  const old='# Plan\n## Tasks\n1. Implement result\n2. Test changes';
  const full=old.replace('1.','- [ ]').replace('2.','- [ ]');
  assert.equal(formattedPlan(old),null);assert.equal(formattedPlan(old,full),full);
  assert.equal(formattedPlan(old,'- [ ] fragment'),old);
  assert.equal(formattedPlan('# Plan\n- Do work','fragment'),'# Plan\n- [ ] Do work');
  assert.throws(()=>formattedPlan(old,'  '),/Пустой/);
});
for(const exit of [0,1])for(const withReport of [false,true])test('manual fast_fix through Verify, command exit '+exit+', native report '+withReport,async t=>{
  const root=await project(t), options={...initial(),mode:'ultra' as const};
  const h=createFakePluginHost({pluginId:'aif-chat',agentSkillIds:['aif-chat'],experimental_hostEntry:true});
  t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  const store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{control:'manual',git:false,fixLimit:0});
  const run=store.start({threadId:'owner',hostId:'host',projectId:'p',environmentId:'env',branch:null,settings,request,contextRefs:[],constraints:[],messageId:'r'});
  options.runId=run.id;
  const d=await planDestination({root,options});const entry=d.entry;
  await write(root,entry,body(options));await write(root,join(dirname(entry),phaseName),phase);
  const input={root,options,entry,evidence};
  const m=await loadManifest(input);
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(run.id,m.version,JSON.stringify(m));
  store.transition({runId:run.id,revision:1,phase:'grilling',eventId:'plan',decision:'ready',basis:'test'},
    {phase:'plan_ready',planVersion:m.version},undefined,d);
  const ready=new HandoffReady(store);const get=()=>store.get(run.id);
  const artifacts=await project(t);
  const scope={root,runId:run.id};
  const c={settings,brief,root,report:(file:string)=>saveTaskReport({...scope,file},artifacts),capture:async(m:Awaited<ReturnType<typeof loadManifest>>)=>(await captureCandidate({...scope,git:false,exclude:m.documents.map(d=>d.path)},artifacts)).id,
    diff:(base:string,candidate:string)=>candidateDiff({...scope,base,candidate},artifacts),
    patch:async()=>{throw new Error('single coder should not transfer patches');},apply:async()=>{throw new Error('unexpected apply');},
    read:()=>loadManifest(input),write:(before:typeof m,after:typeof m.documents)=>updatePlanBundle({...input,before,after})};
  const count=(role:string)=>store.db.prepare('SELECT id FROM handoff_attempts WHERE role=?').all(role).length;
  function finish(value:string){
    const a=store.db.prepare("SELECT id FROM handoff_attempts WHERE role='fast_fix' ORDER BY rowid DESC LIMIT 1").get() as {id:string};
    store.db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=?").run(a.id);
    store.recordResult({runId:run.id,attemptId:a.id,taskId:null,candidate:null,planVersion:m.version},value);
  }
  await assert.rejects(ready.action(get(),c,'fast_fix',''),/комментарий/);
  await ready.action(get(),c,'fast_fix','Исправь фазу.'); finish('fragment'); await ready.advance(get(),c);
  assert.equal(get().planVersion,m.version);assert.equal(count('coder'),0);
  await ready.action(get(),c,'fast_fix','Исправь фазу.');
  const docs=m.documents.map((d,i)=>i?{...d,text:d.text+'\nПроверить также цвет.\nПроверка: `node --check app.js`'}:d);
  finish('```handoff-documents\n'+JSON.stringify(docs)+'\n```');await ready.advance(get(),c);
  const fixed=get();assert.equal(fixed.phase,'plan_ready');assert.notEqual(fixed.planVersion,m.version);
  assert.equal(count('coder'),0);await ready.action(fixed,c,'start_implementation','');
  assert.equal(get().acceptedVersion,fixed.planVersion);assert.equal(count('coder'),1);assert.equal(count('formatter'),0);
  await assert.rejects(ready.action(get(),c,'start_implementation',''));
  const child=makeThreadResponse({ id:'worker',parentThreadId:run.threadId,projectId:run.projectId,environmentId:run.environmentId,providerId:'codex' });
  const calls: string[]=[];
  h.harness.sdk.stub('threads.spawn',({prompt}:{prompt:string})=>{calls.push(prompt);return child;});
  h.harness.sdk.stub('threads.get',()=>child);
  h.harness.sdk.stub('threads.events.list',()=>[]);
  h.harness.sdk.stub('threads.queuedMessages.list',()=>[]);
  const runtime=new HandoffRuntime(store,h.bb);
  await runtime.sweep();await runtime.sweep();
  assert.equal(calls.length,1);
  for(const part of [entry,phaseName,fixed.planVersion!,'Проверить также цвет.']) assert.ok(calls[0].includes(part),part);
  assert.deepEqual(store.db.prepare("SELECT taskId,state,threadId FROM handoff_attempts WHERE role='coder'").get(),{taskId:'1',state:'sent',threadId:'worker'});
  const rows:{type:string;data:unknown;scope:{kind:string;turnId?:string};seq:number}[]=[];
  const row=(type:string,data:unknown,turnId?:string)=>rows.push({type,data,scope:turnId?{kind:'turn',turnId}:{kind:'thread'},seq:rows.length+1});
  function turn(id:string,message:string){
    row('client/turn/requested',{requestId:id,input:[{type:'text',text:message}],execution:{model:'test'}});
    row('turn/input/accepted',{clientRequestId:id,providerThreadId:'session'},id);
  }
  h.harness.sdk.stub('threads.events.list',()=>rows);
  turn('code',calls[0]);
  await write(root,'app.js',exit?'const = invalid;':'const elements = ["one","two"];');
  row('item/completed',{item:{type:'agentMessage',text:'Созданы два элемента.'}},'code');
  row('turn/completed',{status:'completed'},'code');
  await runtime.sweep();
  const results=new HandoffResults(store,h.bb);
  await results.advance(get(),c);
  assert.equal((await c.read()).tasks[0].done,false);
  h.harness.sdk.stub('threads.send',({input}:{input:{text:string}[]})=>{
    assert.match(input[0].text,/node --check app.js/);turn('check',input[0].text);
    const output=spawnSync(process.execPath,['--check','app.js'],{cwd:root,encoding:'utf8'});
    row('item/completed',{item:{type:'commandExecution',cwd:root,command:'node --check app.js',exitCode:output.status,status:exit?'failed':'completed',aggregatedOutput:output.stdout+output.stderr}},'check');
    if(exit){
      const wrapper=spawnSync(testBash,['-lc','node','--check','app.js'],{cwd:root,encoding:'utf8'});
      assert.equal(wrapper.status,0);
      row('item/completed',{item:{type:'commandExecution',cwd:root,command:'/bin/bash -lc node --check app.js',
        exitCode:wrapper.status,status:'completed',aggregatedOutput:wrapper.stdout+wrapper.stderr}},'check');
    }
    if(withReport)row('item/completed',{item:{type:'agentMessage',text:'HANDOFF_REPORT coverage/report.txt'}},'check');
    row('turn/completed',{status:'completed'},'check');
    return {ok:true,delivery:'sent'};
  });
  await runtime.sweep();await runtime.sweep();
  if(withReport)await write(root,'coverage/report.txt','Отчёт запуска.');
  if(exit){await assert.rejects(results.advance(get(),c),/код выхода 1/);assert.equal(get().phase,'implementing');assert.equal((await c.read()).tasks[0].done,false);}
  else await results.advance(get(),c);
  const rec=store.db.prepare("SELECT value FROM handoff_versions WHERE kind='task_result'").get() as {value:string};
  const fact=JSON.parse(rec.value).checked[0];assert.equal(fact.exitCode,exit);assert.match(fact.outputRef,/worker#msg=/);
  assert.equal(!!fact.report?.hash,withReport);
  if(exit)return;
  assert.equal((await c.read()).tasks[0].done,true);
  await results.advance(get(),c);
  assert.equal(get().phase,'verify');assert.equal(get().verifyRound,1);
  assert.equal(get().acceptedVersion,fixed.planVersion);assert.notEqual(get().planVersion,fixed.planVersion);
  assert.equal(calls.length,1);assert.equal(count('task_check'),1);

});

test('P0-2 & P1-A4: Original Request with Markdown headings validates, planner retries cap at 3, and HandoffReady rejects stale plan on disk', async t => {
  const root = await project(t);
  const options = { ...initial(), mode: 'fast' as const };
  const headingRequest = '# Title in request\n## Subheading\nImplement feature X cleanly.';
  const md = [
    `<!-- handoff:task:${options.runId} -->`,
    '# Plan: Feature X',
    'Branch: main',
    'Created: 2026-12-07',
    '## Original Request',
    headingRequest,
    '## Settings',
    '- Testing: yes',
    '- Logging: minimal',
    '- Docs: no',
    '- Commit strategy: incremental',
    '- Development methodology: implementation-first',
    '## Goal',
    'Goal: Feature X. Out of scope: unrelated modules.',
    '## Tasks',
    '- [ ] Task 1: Build X. Files: `app.js`. Depends on none.',
    '  Verification: `node --check app.js`',
    '  Expected outcome: syntax check exits 0.',,
    '## Definition of Done',
    '- `node --check app.js`',
  ].join('\n');
  const d = await planDestination({ root, options });
  await write(root, d.entry, md);
  const loaded = await loadManifest({ root, options, entry: d.entry, evidence: { ...evidence, request: headingRequest } });
  assert.equal(loaded.tasks.length, 1);

  // HandoffReady must reject starting when plan changed on disk after approval.
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const settings = resolveSettings({ providerId: 'codex', model: 'test', reasoningLevel: null }, { control: 'manual', git: false });
  const run = store.start({ threadId: 'owner-stale', hostId: 'host', projectId: 'p', environmentId: 'env', branch: null, settings, request: headingRequest, contextRefs: [], constraints: [], messageId: 'rs' });
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(run.id, loaded.version, JSON.stringify(loaded));
  store.transition({ runId: run.id, revision: 1, phase: 'grilling', eventId: 'pr', decision: 'ready', basis: 'test' }, { phase: 'plan_ready', planVersion: loaded.version }, undefined, d);
  await write(root, d.entry, md + '\n<!-- owner edited on disk -->\n');
  const ready = new HandoffReady(store);
  await assert.rejects(
    ready.action(store.get(run.id), {
      settings, brief, root,
      read: () => loadManifest({ root, options, entry: d.entry, evidence: { ...evidence, request: headingRequest } }),
      write: async () => loaded,
    }, 'start_implementation', ''),
    /изменился после утверждения/,
  );

  // Planner retries cap at 3 consecutive validation failures and pause the Run.
  const run2 = store.start({ threadId: 'owner-cap', hostId: 'host', projectId: 'p', environmentId: 'env', branch: null, settings, request: headingRequest, contextRefs: [], constraints: [], messageId: 'rc' });
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'planning','packet',?)").run(run2.id, JSON.stringify({
    options: { ...options, runId: run2.id }, destination: d, brief,
  }));
  store.transition({ runId: run2.id, revision: 1, phase: 'grilling', eventId: 'p0', decision: 'plan', basis: 'test' }, { phase: 'planning' }, undefined, { checkout: root + '-cap', artifact: root + '-cap/PLAN.md', exists: false });
  const planning = new HandoffPlanning(store, h.bb, {
    destination: async () => d,
    prepare: async () => ({ ok: true as const }),
    load: async () => { throw new Error('broken plan'); },
  });
  for (let i = 1; i <= 3; i++) {
    const id = `pl-${i}`;
    store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,message)
      VALUES (?,?,'planner',NULL,1,'completed','{}','env','never','msg')`).run(id, run2.id);
    store.db.prepare('INSERT INTO handoff_results VALUES (?,?)').run(id, 'no fence');
  }
  await planning.advance(run2.threadId);
  const paused = store.get(run2.id);
  const rec = store.recovery(paused);
  assert.ok(rec, 'planner must pause after 3 validation failures');
  assert.equal(rec.attemptId, 'pl-3', 'recovery must record the failing planner attemptId');
  assert.match(paused.reason ?? '', /3 попыт/);

  // Resuming with owner comment dispatches a fresh planner attempt carrying the comment and resets the failure cap window.
  store.resume(paused, 'Поправь Definition of Done');
  const resumedAttempt = store.db.prepare("SELECT id, state, message FROM handoff_attempts WHERE runId=? AND role='planner' ORDER BY rowid DESC LIMIT 1")
    .get(run2.id) as { id: string; state: string; message: string };
  assert.notEqual(resumedAttempt.id, 'pl-3');
  assert.equal(resumedAttempt.state, 'reserved');
  assert.match(resumedAttempt.message, /Поправь Definition of Done/);

  // A single failure on the resumed attempt gets a new retry instead of immediately re-pausing.
  store.db.prepare("UPDATE handoff_attempts SET state='completed' WHERE id=?").run(resumedAttempt.id);
  store.db.prepare('INSERT INTO handoff_results VALUES (?,?)').run(resumedAttempt.id, 'still broken');
  await planning.advance(run2.threadId);
  const afterResumedFail = store.get(run2.id);
  assert.equal(store.recovery(afterResumedFail), null, 'first failure after resume must retry rather than immediately re-pause');
  const nextRetry = store.db.prepare("SELECT id, state FROM handoff_attempts WHERE runId=? AND role='planner' ORDER BY rowid DESC LIMIT 1")
    .get(run2.id) as { id: string; state: string };
  assert.notEqual(nextRetry.id, resumedAttempt.id);
  assert.equal(nextRetry.state, 'reserved');
});
