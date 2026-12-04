import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { HandoffVerify,verifyOutcome,verifyCriteria } from '../handoff-gates.ts';
import type { Manifest } from '../handoff-plan-model.ts';
import { captureCandidate,candidateDiff } from '../handoff-candidate.ts';
import { resolveSettings } from '../handoff-settings.ts';
import type { HandoffRun } from '../model.ts';

const brief={goal:'Синтаксис',criteria:['Файлы исполняемы'],constraints:[],slug:'syntax',outOfScope:[],decisions:[],references:[],facts:[],proposals:[],unknowns:[],research:null,reconciliation:false};
const m:Manifest={entry:'PLAN.md',format:'ultra',version:'progress',documents:[{path:'PLAN.md',text:'[x] Task 1'},{path:'phase.md',text:'Проверить файлы.'}],
  verification:'Проверка: `node --check extra.js`',tasks:[{id:1,title:'Проверка',detail:'Исполнение',done:true,files:['main.js'],dependsOn:[],phase:1,kind:'code',source:'phase.md'}]};
const criteria=verifyCriteria(m,brief);
const sum=(s:string)=>createHash('sha256').update(s).digest('hex');
const facts=[{seq:5,command:"sha256sum -- 'PLAN.md' 'phase.md'",output:m.documents.map(d=>sum(d.text)+'  '+d.path).join('\n'),exit:0},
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
      for(const s of ['PASS',output(status)+'\nextra',output(status).replace('"verify"','"review"'),output(status).replace('"schema_version":1','invalid'),
        output(status,'other'),output(status,'snapshot',true)])assert.equal(decide(s),retry);
      assert.equal(decide(output(status),[facts[0]]),retry);
      assert.equal(decide(output(status),[{...facts[0],output:sum('foreign')+'  PLAN.md'},facts[1]]),retry);
    }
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
