import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm,readFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {snapshot,run} from './exchange.mjs';
const repo='spxload/Pocherk',branch='pocherk-exchange',priv=false;
const key='in-memory-fixture-only',env={GITHUB_TOKEN:key};
const fake=n=>String(n).repeat(40);
const blobId=s=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
const engine='codex/docx-personal-handwriting';
const required=['package.json','src/modules/ink-renderer/sheetRenderer.ts','src/modules/handwriting-bank/types.ts'];
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'ink-test-'));t.after(()=>rm(dir,{force:true,recursive:true}));
 for(const f of required){await mkdir(join(dir,f,'..'),{recursive:true});await writeFile(join(dir,f),'sample')}
 return dir
}
function mock(opt={}){
 const calls=[],logs=[],content=new Map(),files=[];
 const add=(path,value)=>{const sha=blobId(value);content.set(sha,value);files.push({path,mode:'100644',type:'blob',size:Buffer.byteLength(value),sha})};
 add('.pocherk-exchange',opt.bad?'changed':'pocherk-exchange-v1\n');
 add('codex/TASK.md','Current task');add('src/modules/ink-renderer/penMotion.js','code');
 const request=async(url,o)=>{
  const authenticated=!!o.headers.Authorization;
  const prefix='https://api.github.com/repos/'+(authenticated?repo:'spxload/Pocherk');
  assert.equal(url.startsWith(prefix),true);assert.equal(o.redirect,'error');
  if(authenticated)assert.equal(o.headers.Authorization,'Bearer '+key);
  const path=url.slice(prefix.length),b=o.body?JSON.parse(o.body):null;
  calls.push({path,method:o.method,b,authenticated});
  if((opt.status&&authenticated)||(opt.conflict&&o.method==='PATCH'))return {ok:false,status:opt.status||422};
  const ref=authenticated?branch:engine;
  let v;
  if(path==='')v={full_name:authenticated?repo:'spxload/Pocherk',private:authenticated?priv:false,default_branch:'main'};
  else if(path==='/git/ref/heads/'+ref)v={ref:'refs/heads/'+ref,object:{type:'commit',sha:fake(1)}};
  else if(path==='/git/commits/'+fake(1))v={tree:{sha:fake(2)}};
  else if(path==='/git/trees/'+fake(2)+'?recursive=1')v={tree:files};
  else if(path.startsWith('/git/blobs/')){const sha=path.split('/').pop();v={sha,encoding:'base64',content:Buffer.from(opt.corrupt?'bad':content.get(sha)).toString('base64')}}
  else if(path==='/git/trees')v={sha:b.base_tree?fake(4):fake(3)};
  else if(path==='/git/commits')v={sha:fake(5)};
  else if(path==='/git/refs/heads/'+branch)v={ref:'refs/heads/'+branch,object:{sha:fake(5)}};
  else throw Error('Unexpected request');
  return {ok:true,json:async()=>v}
 };
 return {calls,logs,add,options:{env,request,log:m=>logs.push(m)}}
}
test('preview excludes secrets, archives, images, personal banks',async t=>{
 const dir=await fixture(t);
 for(const f of ['.env','src/x.png','src/private.json','Pocherk-v4.zip','src/words.docx'])await writeFile(join(dir,f),key);
 assert.equal((await snapshot(dir,[key])).files.length,3);
 await writeFile(join(dir,'src/a.ts'),key);await assert.rejects(snapshot(dir,[key]),/данные/);
 await writeFile(join(dir,'src/a.ts'),'data:image/png;base64,'+'A'.repeat(120));await assert.rejects(snapshot(dir),/данные/);
 await symlink(join(dir,'.env'),join(dir,'src/aaa.ts'));await assert.rejects(snapshot(dir));
});
test('read-only diagnostic, never send credentials to public engine check',async()=>{
 const m=mock();await run('check',m.options);
 assert(m.calls.every(c=>c.method==='GET'));assert.equal(m.calls.filter(c=>!c.authenticated).length,4);assert(!m.logs.join('').includes(key))
});
test('no secret still checks source, no write',async()=>{
 const m=mock();await assert.rejects(run('check',{...m.options,env:{}}),/секрет/);assert.equal(m.calls.length,4)
});
for(const status of [401,403,404,429])test('HTTP '+status+' safe diagnostics',async()=>{
 const m=mock({status});await assert.rejects(run('check',m.options),new RegExp('HTTP '+status));assert(!m.logs.join('').includes(key))
});
test('marker blocks write',async()=>{
 const m=mock({bad:true});await assert.rejects(run('send',m.options),/Маркер/);assert(m.calls.every(c=>c.method==='GET'))
});
test('snapshot ID required, isolated studio tree, never force or write main',async t=>{
 const dir=await fixture(t),m=mock(),approved=(await snapshot(dir)).id;
 await assert.rejects(run('send',{...m.options,dir,approved:fake(1)}),/preview/);
 await run('send',{...m.options,dir,approved,publish:true});
 const writes=m.calls.filter(c=>c.method!=='GET');assert.equal(writes.length,4);
 assert.deepEqual(writes[1].b.tree.map(e=>e.path),['studio']);assert.equal(writes[1].b.base_tree,fake(2));
 assert.deepEqual(writes[2].b.parents,[fake(1)]);assert.equal(writes[3].path,'/git/refs/heads/'+branch);assert.equal(writes[3].b.force,false);
 for(const f of writes[0].b.tree)m.add('studio/'+f.path,f.content);
 await run('send',{...m.options,dir,approved,publish:true});assert.equal(m.calls.filter(c=>c.method!=='GET').length,4)
});
test('conflicting send never retries forcefully',async t=>{
 const dir=await fixture(t),m=mock({conflict:true}),approved=(await snapshot(dir)).id;
 await assert.rejects(run('send',{...m.options,dir,approved,publish:true}),/422/);assert.equal(m.calls.filter(c=>c.method==='PATCH').length,1)
});
test('review only for matching snapshot and verified blob',async t=>{
 const dir=await fixture(t),m=mock(),id=(await snapshot(dir)).id;
 await assert.rejects(run('receive',{...m.options,dir}),/Нет ревью/);
 const p='codex/'+id+'/REVIEW.md';m.add(p,'Всё в порядке');
 const output=await run('receive',{...m.options,dir});t.after(()=>rm(output,{recursive:true,force:true}));assert.equal(await readFile(join(output,p),'utf8'),'Всё в порядке');assert.equal((await snapshot(dir)).id,id);
 await assert.rejects(run('task',mock({corrupt:true}).options),/проверку/)
});

test('public publication requires an explicit separate flag',async t=>{
 if(priv)return;
 const dir=await fixture(t),m=mock(),approved=(await snapshot(dir)).id;
 await assert.rejects(run('send',{...m.options,dir,approved}),/публичная/);
 assert(m.calls.every(c=>c.method==='GET'))
});
