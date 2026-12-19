// Node 20+ only. Never import this file into the app or expose it through HTTP.
import {createHash} from 'node:crypto';
import {lstat,readFile,writeFile,mkdtemp,readdir,mkdir} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

const source='spxload/Pocherk', engine='codex/docx-personal-handwriting';
const repo='spxload/Pocherk', branch='pocherk-exchange', privateRepo=false;
const marker='pocherk-exchange-v1\n';
const names=['POCHERK_EXCHANGE_TOKEN','GITHUB_TOKEN','GH_TOKEN'];
const idOf=s=>createHash('sha256').update(s).digest('hex');
const blobId=b=>createHash('sha1').update('blob '+Buffer.byteLength(b)+'\0').update(b).digest('hex');
const sha=s=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s);
function check(ok,reason){if(!ok)throw Object.assign(new Error(reason),{safe:true})}
function clean(s,keys=[]){
 return !(s.includes('\0')||s.includes('\ufffd')||keys.some(k=>k&&s.includes(k))||
 /-----BEGIN [A-Z ]*PRIVATE KEY|github_pat_[\w-]{16,}|gh[pousr]_[\w-]{20,}|AIza[\w-]{30,}|https?:\/\/[^\s/@:]+:[^\s/@]+@|(?:password|api[_-]?key|token|secret)\s*[:=]\s*['"][^'"\n]{10,}['"]|bearer\s+[\w.+/-]{16,}|[\w+/=-]{320,}|data:(?:image|audio|video)\/[\w.+-]+;base64,[\w+/=]{16,}/i.test(s))
}
export async function snapshot(dir,keys=[]){
 const files=[];let bytes=0;
 const root=['package.json','server.ts','tsconfig.json','index.html','vite.config.ts'];
 async function visit(path){
  const p=join(dir,path);const st=await lstat(p).catch(e=>{if(e.code!=='ENOENT')throw e});
  if(!st)return;
  check(!st.isSymbolicLink(),'Ссылка в проекте. Проверка остановлена.');
  if(st.isDirectory()&&(path==='src'||path.startsWith('src/'))){
   for(const f of (await readdir(p)).sort()){
    if(f.startsWith('.')||/^(private|backup|dist|public|uploads?|photos?|assets?|data|secrets?|logs?|node_modules|exports?|coverage|recordings?|temp|tmp)$/i.test(f))continue;
    check(!/[\\\x00-\x1f]/.test(f),'Некорректное имя файла');
    await visit(path+'/'+f)
   }
  }else if(st.isFile()&&(root.includes(path)||/^src\/.*\.(?:[cm]?[tj]sx?|css|scss|html)$/i.test(path))){
   check(st.size<=950000&&files.length<600,'Слишком большой файл или слишком много файлов');
   const content=await readFile(p,'utf8');bytes+=Buffer.byteLength(content);
   check(bytes<=8000000&&clean(content,keys)&&clean(path,keys)&&!/(?:^|\/)(?:[a-z]+-v[0-9]+\.|user-handwriting-bank|pen-strokes|photos\.|capture-test|bank-personal|recordings\.)/i.test(path),'Найдены потенциально приватные данные или превышен объём. Проверьте исходники локально.');
   files.push({path,content})
  }
 }
 for(const f of [...root,'src'])await visit(f);
 check(['package.json','src/modules/ink-renderer/sheetRenderer.ts','src/modules/handwriting-bank/types.ts'].every(n=>files.some(f=>f.path===n)),'Запустите из корня Pocherk с package.json и src/modules.');
 files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 const id=idOf(JSON.stringify(files.map(f=>[f.path,idOf(f.content)])));
 return {id,bytes,files}
}
export async function run(cmd,{dir=process.cwd(),env=process.env,request=globalThis.fetch,log=console.log,approved='',publish=false}={}){
 check(['check','preview','send','receive','task','engine'].includes(cmd),'Команды: check, preview, task, engine, send <id> --publish-public, receive');
 const key=names.find(n=>env[n]?.trim()),token=key?env[key].trim():'';
 const local=async()=>{const s=await snapshot(dir,names.map(n=>env[n]?.trim()));log('Снимок '+s.id+' / '+s.files.length+' файлов / '+s.bytes+' байт');return s};
 if(cmd==='preview'){for(const f of (await local()).files)log(f.path);return}
 const hints={401:'Проверьте срок действия и формат токена.',403:'Проверьте разрешения Contents и ограничения доступа.',404:'Проверьте доступ к репозиторию, ветку и путь.',409:'Ветка изменилась. Повторите check.',422:'Ветка изменилась или GitHub отклонил обновление. Повторите check.',429:'Ограничение частоты запросов.'};
 async function api(target,path,method='GET',payload,auth=true){
  const write=method!=='GET';
  check([repo,source].includes(target)&&(!write||(target===repo&&cmd==='send'&&((method==='POST'&&['/git/trees','/git/commits'].includes(path))||(method==='PATCH'&&path==='/git/refs/heads/'+branch&&payload?.force===false)))),'Операция запрещена');
  const headers={Accept:'application/vnd.github+json','User-Agent':'Pocherk-exchange','Content-Type':'application/json'};
  if(auth&&token)headers.Authorization='Bearer '+token;
  let r;
  try{r=await request('https://api.github.com/repos/'+target+path,{method,headers,redirect:'error',signal:AbortSignal.timeout(25000),body:payload?JSON.stringify(payload):undefined})}
  catch{check(false,'Нет соединения с api.github.com из Node. Проверьте доступ к сети в Studio.')}
  check(r.ok,target+' '+method+' '+path.split('?')[0]+' HTTP '+r.status+' '+(r.headers?.get?.('x-ratelimit-remaining')==='0'?'Лимит запросов исчерпан.':hints[r.status]||'Проверьте доступ к GitHub.'));
  try{return await r.json()}catch{check(false,'Сервер не вернул JSON GitHub')}
 }
 async function tree(target,ref,auth=true){
  const head=await api(target,'/git/ref/heads/'+ref,'GET',undefined,auth);
  const commit=head.object?.sha;
  check(head.ref==='refs/heads/'+ref&&head.object?.type==='commit'&&sha(commit),'Неизвестная ветка');
  const base=(await api(target,'/git/commits/'+commit,'GET',undefined,auth)).tree?.sha;
  check(sha(base),'Нет дерева коммита');
  const all=await api(target,'/git/trees/'+base+'?recursive=1','GET',undefined,auth);
  check(!all.truncated&&Array.isArray(all.tree),'Неполное дерево GitHub');
  return {commit,base,entries:new Map(all.tree.map(e=>[e.path,e]))}
 }
 async function download(target,entries,files,auth=true){
  const out=[];
  for(const name of files){
   const f=entries.get(name);
   check(f?.mode==='100644'&&f.type==='blob'&&sha(f.sha)&&f.size<=2000000,'Неверный или отсутствующий файл '+name);
   const val=await api(target,'/git/blobs/'+f.sha,'GET',undefined,auth);
   check(val.sha===f.sha&&val.encoding==='base64','Неверный ответ GitHub');
   const buf=Buffer.from(val.content,'base64');
   check(buf.length===f.size&&blobId(buf)===f.sha&&!buf.includes(0)&&!buf.toString().includes('\ufffd'),'Файл не прошёл проверку');
   out.push([name,buf])
  }
  const dest=await mkdtemp(join(tmpdir(),'pocherk-review-'));
  for(const [name,buf] of out){
   const p=join(dest,name);await mkdir(dirname(p),{recursive:true});await writeFile(p,buf,{flag:'wx',mode:0o600})
  }
  log('Получено во временную папку '+dest+' / '+files.join(', ')+'. Исходники не менялись.');
  return dest
 }
 if(cmd==='engine'){
  const view=await tree(source,engine,false);log('Ветка движка '+view.commit);
  return download(source,view.entries,['ink-renderer/penMotion.js','ink-renderer/penMotion.test.ts','ink-renderer/sheetRenderer.ts','handwriting-bank/types.ts','handwriting-bank/storage.ts','workspace-ui/ConspectWorkspace.tsx'].map(p=>'src/modules/'+p),false)
 }
 log(key?'Переменная доступна процессу Node — '+key:'В Node нет '+names.join(', '));
 if(cmd==='check'){
  const info=await api(source,'','GET',undefined,false);
  check(info.full_name===source,'Проверьте имя проекта');
  const view=await tree(source,engine,false);
  check(view.entries.has('src/modules/ink-renderer/penMotion.js'),'Модуль движка не найден');
  log('Открытый код читается. '+source+' / '+engine+' / '+view.commit);
 }
 check(token&&!/\s/.test(token),'Для обмена нужен серверный секрет. Укажите только значение токена, без Bearer. Не публикуйте его.');
 const info=await api(repo,'');
 check(info.full_name===repo&&info.private===privateRepo&&info.default_branch==='main'&&branch!=='main','Изменился репозиторий или его видимость. Обмен остановлен.');
 const {base,commit,entries}=await tree(repo,branch);
 const flag=entries.get('.pocherk-exchange');
 check(flag?.mode==='100644'&&flag?.type==='blob'&&flag.sha===blobId(marker),'Маркер не совпал. Обмен остановлен.');
 log('Чтение '+repo+' / '+branch+' / '+commit+' подтверждено. Запись не проверена.');
 if(cmd==='check'){
  log('Проверка завершена. Запросы только на чтение. Ни один локальный файл не передан.');
  return
 }
 if(cmd==='task')return download(repo,entries,['codex/TASK.md']);
 const s=await local();
 if(cmd==='receive'){
  const prefix='codex/'+s.id+'/';
  check(entries.has(prefix+'REVIEW.md'),'Нет ревью текущего снимка. Сравните идентификатор с отправленным.');
  return download(repo,entries,['REVIEW.md','NOTES.md','changes.patch'].map(n=>prefix+n).filter(n=>entries.has(n)))
 }
 check(approved===s.id,'Укажите полный проверенный id из preview. В случае изменений сделайте preview повторно.');
 check(privateRepo||publish,'Ветка публичная. Для отправки нужно отдельное согласие на публикацию кода и параметр --publish-public.');
 const manifest=JSON.stringify({id:s.id,files:s.files.length,bytes:s.bytes},null,2)+'\n';
 const objects=[...s.files.map(f=>({path:'files/'+f.path,content:f.content})),{path:'SNAPSHOT.json',content:manifest}];
 const items=objects.map(({path,content})=>{
  const prev=entries.get('studio/'+path),sha=blobId(content);
  return {path,mode:'100644',type:'blob',...(prev?.sha===sha&&prev.mode==='100644'?{sha}:{content})}
 });
 if(items.every(e=>e.sha)&&[...entries.values()].filter(e=>e.type==='blob'&&e.path.startsWith('studio/')).length===items.length){log('Снимок уже в GitHub.');return}
 const post=(path,data)=>api(repo,path,'POST',data);
 const studio=await post('/git/trees',{tree:items});check(sha(studio.sha),'Нет дерева снимка');
 const next=await post('/git/trees',{base_tree:base,tree:[{path:'studio',mode:'040000',type:'tree',sha:studio.sha}]});check(sha(next.sha),'Нет дерева обмена');
 const saved=await post('/git/commits',{message:'Studio snapshot '+s.id.slice(0,12),parents:[commit],tree:next.sha});check(sha(saved.sha),'Нет коммита');
 const result=await api(repo,'/git/refs/heads/'+branch,'PATCH',{sha:saved.sha,force:false});
 check(result.ref==='refs/heads/'+branch&&result.object?.sha===saved.sha,'Сверьте состояние ветки.');
 log('Отправлен снимок '+s.id+' / '+saved.sha)
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 run(process.argv[2],{approved:process.argv[3],publish:process.argv[4]==='--publish-public'}).catch(e=>{console.error(e.safe?e.message:'Ошибка чтения проекта или ответа GitHub. Секреты и тело ответа скрыты.');process.exitCode=1})
}
