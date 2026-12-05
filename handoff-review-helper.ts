import runtime from './lib/handoff-review-runtime.json' with { type: 'json' };
import { execFile } from 'node:child_process';
import { mkdtemp,realpath,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Reader,installedHandoffSkill } from './reader.ts';

export async function reviewHelper(input:{root:string;operation:'prepare'|'finish';payload:string}){
  const reader=new Reader(await realpath(input.root));
  const skill=await installedHandoffSkill(reader,'aif-review');
  if(!skill)throw new Error('В проекте отсутствует aif-review.');
  // The host runs our supported protocol adapter, never JavaScript from the project.
  const sandbox=await mkdtemp(path.join(tmpdir(),'handoff-review-'));
  try{
    for(const [name,source] of Object.entries(runtime)){
      let body=source;
      if(name==='check-workflow.mjs')body=body.replace("['pr', 'staged', 'commits'].includes(input.source?.mode)","input.source?.mode === 'snapshot'");
      await writeFile(path.join(sandbox,name),body,{mode:0o600,flag:'wx'});
    }
    const result=await new Promise<string>((resolve,reject)=>{
      const child=execFile(process.execPath,[path.join(sandbox,'check-workflow.mjs'),input.operation],{cwd:sandbox,timeout:30000,maxBuffer:64<<20,
        env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}},(err,stdout)=>err?reject(new Error('Штатный helper Review не смог обработать пакет.')):resolve(stdout));
      child.stdin!.on('error',reject);child.stdin!.end(input.payload);
    });
    JSON.parse(result);return result;
  }finally{await rm(sandbox,{recursive:true,force:true});}
}
