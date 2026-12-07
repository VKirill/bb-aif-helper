import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { changedDocuments, HandoffImprove, improveArguments } from '../handoff-improve.ts';
import type { Manifest } from '../handoff-plan-model.ts';
import { resolveSettings, type Profile } from '../handoff-settings.ts';

test('peer is an option only in the initial argument group',()=>{
  assert.equal(improveArguments('@path +peer исправить').args,'@path --no-check исправить');
  assert.equal(improveArguments('@path текст +peer').peer,false);
  assert.equal(improveArguments('"+peer"').peer,false);
  assert.throws(()=>improveArguments('+peer @path +check'),/Выберите/);
  assert.equal(improveArguments('+peer +check --list').args,'--list');
});
const proposal = (id:string,before='первый',after='новый') => ({id,requirement:'Критерий',place:'plan.md',consequence:'Нет проверки',
  inScope:true,needs:[] as string[],edits:[{path:'plan.md',before,after}]});
async function fixture(t:TestContext,profile:Profile) {
  let h=createFakePluginHost({pluginId:'aif-chat',agentSkillIds:['aif-chat'],experimental_hostEntry:true});
  t.after(()=>h.harness.lifecycle.dispose());
  await plugin(h.bb);
  let store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:'high'},{ improve:true,...profile });
  const start=store.start({threadId:'owner',projectId:'p',environmentId:'env',hostId:'host',branch:null,settings,limits:settings,request:'исходный запрос',contextRefs:[],constraints:[],messageId:'q'});
  let current:Manifest={entry:'plan.md',version:'v1',format:'test',documents:[{path:'plan.md',text:'первый второй'}],tasks:[],verification:'Есть результат'};
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan','v1',?)").run(start.id,JSON.stringify(current));
  store.transition({runId:start.id,revision:1,phase:'grilling',eventId:'start',decision:'start',basis:'test'},
    {phase:'improving',planVersion:'v1'},undefined,{checkout:'/root',artifact:'/root/plan.md',exists:false});
  let engine=new HandoffImprove(store);
  const run=()=>store.get(start.id);
  const c={settings,brief:'Границы',read:async()=>current,write:async(m:Manifest,after:Manifest['documents'])=>{
    assert.equal(current.version,m.version);
    if (JSON.stringify(after)!==JSON.stringify(current.documents)) current={...m,documents:after,version:'v'+(Number(m.version.slice(1))+1)};
    return current;
  }};
  const step=()=>engine.advance(run(),c);
  function reply(role:string,record:Record<string,unknown>) {
    const a=store.db.prepare('SELECT id,message,resume FROM handoff_attempts WHERE runId=? AND role=? ORDER BY rowid DESC LIMIT 1').get(start.id,role) as {id:string;message:string;resume:string};
    assert.ok(a.message.includes('исходный запрос')); assert.ok(a.message.includes('Границы'));
    assert.equal(a.resume,role==='peer'?'never':'resume_if_available');
    if(role==='peer') assert.match(a.message,/^\/plan /);
    store.db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=? AND state='reserved'").run(a.id);
    store.recordResult({runId:start.id,attemptId:a.id,taskId:null,planVersion:run().planVersion,candidate:null},
      '```handoff-'+role+'\n'+JSON.stringify({version:current.version,...record})+'\n```');
  }
  return {run,step,reply,choose:(ids:string[])=>engine.choose(run(),ids,c),text:()=>current.documents[0].text,
    change:()=>{current={...current,version:'v8',documents:[{path:'plan.md',text:'внешний'}]};},
    reload:async()=>{h=await h.harness.lifecycle.reload(plugin);store=new HandoffStore(h.bb.storage.database(),h.bb.log);engine=new HandoffImprove(store);},
  };
}
test('empty Improve still calls peer, rechecks refined wording and applies a peer finding on final round',async t=>{
  const f=await fixture(t,{peer:true,improveLimit:1});
  await f.step();f.reply('improve',{proposals:[]});await f.step();
  const p=proposal('A');
  f.reply('peer',{additions:[p],opinions:[{id:'A',verdict:'refine',reason:'точность',revised:proposal('A','первый','точный')}]});
  await f.step();f.reply('peer',{additions:[],opinions:[{id:'A',verdict:'approve',reason:'проверено'}]});await f.step();await f.step();
  assert.equal(f.run().phase,'plan_ready');assert.equal(f.text(),'точный второй');
});
test('automatic no-peer reloads during round 2/3 and ends early',async t=>{
  const f=await fixture(t,{peer:false});
  await f.step();f.reply('improve',{proposals:[proposal('A')]});await f.step();await f.step();assert.equal(f.run().improveRound,2);
  await f.step();await f.reload();f.reply('improve',{proposals:[]});await f.step();await f.step();
  assert.equal(f.run().phase,'plan_ready');assert.equal(f.text(),'новый второй');
});
for (const selection of [[],['B']]) test('manual selection preserves the owner decision '+JSON.stringify(selection),async t=>{
  const f=await fixture(t,{peer:true,control:'manual',improveLimit:1});
  await f.step();f.reply('improve',{proposals:[proposal('A'),proposal('B','второй','другой')]});await f.step();
  f.reply('peer',{additions:[],opinions:[{id:'A',verdict:'approve',reason:'согласен'},{id:'B',verdict:'reject',reason:'возражение'}]});
  await f.step();assert.match(f.run().question!,/возражение/);f.choose(selection);await f.step();
  assert.equal(f.text(),selection.length ? 'первый другой':'первый второй');
});
test('a change during peer review invalidates its findings',async t=>{
  const f=await fixture(t,{peer:true});
  await f.step();f.reply('improve',{proposals:[proposal('A')]});await f.step();f.change();
  await f.step();assert.equal(f.run().planVersion,'v1');
  f.reply('peer',{version:'v1',additions:[],opinions:[{id:'A',verdict:'approve',reason:'да'}]});await f.step();
  assert.equal(f.run().planVersion,'v8');await f.step();assert.equal(f.text(),'внешний');
});

test('changedDocuments tolerates CRLF and trailing whitespace on unique blocks while rejecting ambiguity',()=>{
  const base: Manifest = { version:'v1', entry:'plan.md', format:'x',
    documents:[{ path:'plan.md', text:'## Tasks  \r\n- [ ] Task 1: alpha   \r\n- [ ] Task 2: beta\r\n' }],
    tasks:[], verification:'' };
  const patched = changedDocuments(base, [proposal('W1', '## Tasks\n- [ ] Task 1: alpha', '## Tasks\n- [ ] Task 1: alpha refined')]);
  assert.match(patched[0].text, /Task 1: alpha refined\r\n- \[ \] Task 2: beta/);

  const dup: Manifest = { ...base, documents:[{ path:'plan.md', text:'line A  \nline A\n' }] };
  assert.throws(() => changedDocuments(dup, [proposal('W2', 'line A', 'line B')]), /нельзя однозначно применить/);
});
