import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp,readFile,realpath,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Reader,safeRelative } from './reader.ts';

const modules:Record<string,string>={
  'check-workflow.mjs':'38dacc05a1c2c7d4c2c504393434994dcad09bbfa45a1b14e010db17774b754c',
  'project-context.mjs':'dc8494c7ae85157c74f708f8c460e7dc5212303bd28019a31d97acac66f18122',
  'coupling-context.mjs':'19bf12d537f6b8e6ef886dc6921e49b08ea3c84a057c757e39e6553bc131f7aa',
};
export async function reviewHelper(input:{root:string;operation:'prepare'|'finish';payload:string}){
  const reader=new Reader(await realpath(input.root)),meta=await reader.json('.ai-factory.json');
  const agents=Array.isArray(meta?.agents)?meta.agents:[meta];
  const agent=agents.find(a=>['codex','codex-app','universal'].includes(a?.id??a?.agent));
  const skill=safeRelative((agent?.skillsDir??'')+'/aif-review');
  if(!await reader.skill(skill+'/SKILL.md',meta??{}))throw new Error('В проекте отсутствует aif-review.');
  const dir=await realpath(path.join(reader.root,skill,'references'));
  const relative=safeRelative(path.relative(reader.root,dir));
  // Run only the installed, recognized implementation in a private directory. The working tree may change during review.
  const sandbox=await mkdtemp(path.join(tmpdir(),'handoff-review-'));
  try{
    for(const name of [...Object.keys(modules),'VALIDATOR.md','SEVERITY.md','COUPLING-REVIEW.md']){
      const bytes=await readFile(await reader.resolve(relative+'/'+name));
      if(modules[name]&&createHash('sha256').update(bytes).digest('hex')!==modules[name])throw new Error('Версия review helper не поддерживается: '+name);
      let body=bytes.toString();
      if(name==='check-workflow.mjs')body=body.replace("['pr', 'staged', 'commits'].includes(input.source?.mode)","input.source?.mode === 'snapshot'");
      await writeFile(path.join(sandbox,name),body,{mode:0o600,flag:'wx'});
    }
    const result=await new Promise<string>((resolve,reject)=>{
      const child=execFile('node',[path.join(sandbox,'check-workflow.mjs'),input.operation],{cwd:sandbox,timeout:30000,maxBuffer:64<<20,
        env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}},(err,stdout)=>err?reject(new Error('Штатный helper Review не смог обработать пакет.')):resolve(stdout));
      child.stdin!.on('error',reject);child.stdin!.end(input.payload);
    });
    JSON.parse(result);return result;
  }finally{await rm(sandbox,{recursive:true,force:true});}
}
