import { execFile } from 'node:child_process';
import { mkdtemp,readFile,realpath,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findSkillInstall,Reader,safeRelative } from './reader.ts';

const requiredFiles=['check-workflow.mjs','project-context.mjs','coupling-context.mjs','VALIDATOR.md','SEVERITY.md','COUPLING-REVIEW.md'] as const;
const sourceModePattern="['pr', 'staged', 'commits'].includes(input.source?.mode)";
export async function reviewHelper(input:{root:string;operation:'prepare'|'finish';payload:string}){
  const reader=new Reader(await realpath(input.root)),meta=await reader.json('.ai-factory.json');
  const found=await findSkillInstall(reader,meta,'aif-review');
  if(!found)throw new Error('В проекте отсутствует aif-review.');
  const dir=await realpath(path.join(reader.root,found.dir,'references'));
  const relative=safeRelative(path.relative(reader.root,dir));
  // Run only the installed, recognized implementation in a private directory. The working tree may change during review.
  const sandbox=await mkdtemp(path.join(tmpdir(),'handoff-review-'));
  try{
    for(const name of requiredFiles){
      const bytes=await readFile(await reader.resolve(relative+'/'+name));
      let body=bytes.toString();
      if(name==='check-workflow.mjs'){
        if(body.includes(sourceModePattern))body=body.replace(sourceModePattern,"input.source?.mode === 'snapshot'");
        else if(!body.includes("input.source?.mode === 'snapshot'"))throw new Error('Версия review helper не поддерживается: '+name);
      }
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
