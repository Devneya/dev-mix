import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,mkdirSync,mkdtempSync,readFileSync,readlinkSync,realpathSync,writeFileSync,readdirSync,existsSync,copyFileSync,chmodSync,renameSync,statSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir,platform,release,arch,userInfo} from 'node:os';
import {join,resolve,dirname,sep} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {Terminal} from './pty.mjs';
import {startMockProvider,MOCK_API_KEY} from './mock-provider.mjs';
import {configureProvider} from './provider-ui.mjs';
import {saveAcceptanceReport,finishAcceptance} from './acceptance-report.mjs';

const execute=promisify(execFile);
const flags=Object.fromEntries(process.argv.slice(2).reduce((a,s,i,x)=>{if(s.startsWith('--'))a.push([s.slice(2),x[i+1]]);return a;},[]));
const target=flags.target;assert(target&&flags.directory,'Usage: node tests/acceptance.mjs --target TARGET --directory DIST');
const directory=resolve(flags.directory);const binary=join(directory,process.platform==='win32'?'dev-mix.exe':'dev-mix');
const metadata=JSON.parse(readFileSync(join(directory,'build-manifest.json'),'utf8'));
const spec=JSON.parse(readFileSync(new URL('./scenarios.json',import.meta.url),'utf8'));
const config=JSON.parse(readFileSync(new URL('../build.json',import.meta.url),'utf8'));
assert.equal(metadata.target,target);
assert.equal(metadata.dshVersion,'0.2.2-rc.5');assert.equal(metadata.tuiVersion,'0.20.2');assert.equal(metadata.reviewerVersion,'0.1.0');
const temporaryRoot=process.env.DEVNEYA_ACCEPTANCE_TMP?resolve(process.env.DEVNEYA_ACCEPTANCE_TMP):tmpdir();mkdirSync(temporaryRoot,{recursive:true});
const base=realpathSync(mkdtempSync(join(temporaryRoot,'devneya-acceptance-')));const app=join(base,'owned');const home=join(base,'home');const workspace=join(base,'workspace Ω with spaces');const toolbin=join(base,'tools');
for(const d of [home,workspace,toolbin])mkdirSync(d,{recursive:true});
const report={schemaVersion:1,product:'dev-mix',version:metadata.version,buildId:metadata.buildId,sourceCommit:metadata.sourceCommit,target,os:`${platform()} ${release()} ${arch()}`,runner:{image:process.env.ImageOS??'local',imageVersion:process.env.ImageVersion??'local'},scenarios:[],passed:false,binarySha256:await hash(binary)};
const diagnostics=resolve(flags['evidence-directory']??process.env.DEVNEYA_ACCEPTANCE_EVIDENCE??join('artifacts',target));mkdirSync(diagnostics,{recursive:true});
const env={HOME:home,USERPROFILE:home,USER:'devneya-test',LOGNAME:'devneya-test',PWD:workspace,DEVNEYA_HOME:app,TERM:'xterm-256color',COLORTERM:'truecolor',LANG:'zh_CN.UTF-8',LC_ALL:'zh_CN.UTF-8',NO_PROXY:'127.0.0.1,localhost'};
if(process.platform==='win32'){
 env.SystemRoot=process.env.SystemRoot;env.ComSpec=process.env.ComSpec;env.LOCALAPPDATA=join(home,'AppData/Local');
 const allowed=[join(env.SystemRoot,'System32')];
 for(const name of ['pwsh.exe','git.exe','rg.exe']){
  try{
   const {stdout}=await execute(join(env.SystemRoot,'System32/where.exe'),[name]);const folder=dirname(stdout.trim().split(/\r?\n/)[0]);
   if(['node.exe','npm.cmd','npx.cmd','pnpm.cmd','bun.exe','dsh.cmd','nvm.exe'].some(tool=>existsSync(join(folder,tool))))throw Error('External tool directory also exposes an application runtime');
   allowed.push(folder);
  }catch(error){if(name==='pwsh.exe')throw error;}
 }
 env.PATH=[...new Set(allowed)].join(';');
}else{
 for(const name of ['bash','sh','git','rg','ps','uname','env','printf','cat','pwd','true','false','sleep','echo',...(process.platform==='darwin'?['sandbox-exec']:[])]){
  try{const {stdout}=await execute('/usr/bin/which',[name]);symlinkSync(stdout.trim(),join(toolbin,name));}catch(error){if(['bash','sh'].includes(name))throw error;}
 }
 env.PATH=toolbin;
}
// Give the disposable workspace its own project boundary even when a local
// caller puts fixture storage beneath a source checkout. Parent repositories
// must not broaden workspace-write during approval tests.
await execute('git',['-C',workspace,'init','--quiet','--template='],{env:{...process.env,HOME:home,USERPROFILE:home,GIT_CONFIG_NOSYSTEM:'1'}});
let terminal;let provider;let doctor;let failure;let macProcessLibrary;let macProcessPath;
const recorded=new Set();
// This is the invoking process's HOME, supplied as a disposable fixture by
// acceptance. The packaged bootstrap must preserve it. Stock Chimney keeps
// preferences here; DSH credentials and sessions stay under DEVNEYA_HOME/data.
const tui=join(home,'.dsh-tui');
for(const dir of ['.dsh','.dsh-tui']){mkdirSync(join(home,dir),{recursive:true});writeFileSync(join(home,dir,'unrelated-fixture'),'unchanged');}
const managerLog=join(base,'package-manager-ran');
const foreignSessions=join(base,'foreign-sessions');mkdirSync(foreignSessions);writeFileSync(join(foreignSessions,'sentinel'),'foreign sessions unchanged');
function redact(text){return String(text).replaceAll(base,'<fixture>').replaceAll(MOCK_API_KEY,'<fake-key>').replaceAll(directory,'<candidate>').replaceAll(resolve('.'),'<source>');}
const reportPath=flags['report-file']?resolve(flags['report-file']):join(directory,'acceptance-report.json');mkdirSync(dirname(reportPath),{recursive:true});
const expectedCount=Object.keys(spec).length+(target==='windows-x64'?1:0);
function saveReport(){saveAcceptanceReport(report,reportPath,expectedCount);}
async function hash(file){const sum=createHash('sha256');for await(const b of createReadStream(file))sum.update(b);return sum.digest('hex');}
async function record(name,fn){
 const started=Date.now();const requestIndex=provider?.requests.length??0;let actual='';let passed=false;
 try{actual=await fn()||'Expected behavior observed against the finished executable';passed=true;}
 catch(error){actual=redact(error.message);failure??=error;writeFileSync(join(diagnostics,name+'-error.txt'),redact(error.stack));if(terminal)writeFileSync(join(diagnostics,name+'.txt'),redact(terminal.screen.text()));if(provider)writeFileSync(join(diagnostics,name+'-tool-results.json'),redact(resultText(provider.requests.slice(requestIndex))));if(provider)writeFileSync(join(diagnostics,name+'-wire.json'),redact(JSON.stringify(provider.requests.slice(requestIndex),null,2)));}
 report.scenarios.push({buildId:metadata.buildId,sourceCommit:metadata.sourceCommit,target,os:report.os,scenario:name,expectedResult:spec[name]??'Standard-user bootstrap succeeds independently of administrator ConPTY tests',actualResult:actual,pass:passed,durationMs:Date.now()-started,diagnosticArtifacts:passed?[]:[join(diagnostics,name+'-error.txt'),...(terminal?[join(diagnostics,name+'.txt')]:[])]});recorded.add(name);saveReport();console.log(`${passed?'PASS':'FAIL'} ${name}: ${passed?'verified':actual}`);
 return passed;
}
async function command(args,extraEnv={},timeout=60000){return execute(binary,args,{cwd:workspace,env:{...env,...extraEnv},timeout,maxBuffer:16*1024*1024});}
process.once('SIGTERM',async()=>{(report.cleanupFailures??=[]).push({operation:'interrupted',message:'Acceptance interrupted by SIGTERM'});try{await quit();if(provider)await provider.close();}finally{saveReport();process.exit(1);}});
async function open(args=[],extraEnv={},first=false){const t=new Terminal(binary,args,{cwd:workspace,env:{...env,...extraEnv}});terminal=t;await t.ready(first);assert.doesNotMatch(t.text,/Session switch notifications unavailable/,'Mandatory reviewer foreground subscription failed');return t;}
async function quit(){if(!terminal)return;const t=terminal;t.write('\x1b');await delay(150);await t.enter('/exit');await Promise.race([t.closed,delay(5000)]);if(!t.exited)await t.close();terminal=undefined;assert.doesNotMatch(t.text,/Session switch notifications unavailable/,'Mandatory reviewer foreground subscription failed');return t;}
async function wait(predicate,timeout=60000){const start=Date.now();while(Date.now()-start<timeout){if(predicate())return;await delay(40);}throw Error('Acceptance condition timed out');}
async function ownedProcesses(){
 const prefix=base; // Include offline, concurrent, interrupted and rollback fixture runtimes.
 if(process.platform==='linux')return readdirSync('/proc').filter(pid=>/^\d+$/.test(pid)).filter(pid=>{try{return readlinkSync('/proc/'+pid+'/exe').startsWith(prefix+'/');}catch{return false;}}).map(Number);
 if(process.platform==='darwin'){
  if(!macProcessPath){
   const runtime=doctor?.runtimeRoot??join(app,'runtime',metadata.buildId);
   if(!existsSync(join(runtime,'app/node_modules/koffi/package.json')))return [];
   const require=createRequire(join(runtime,'app/package.json'));
   macProcessLibrary=require('koffi').load('/usr/lib/libproc.dylib');
   // Query executable paths rather than ps command names: the TUI sets
   // process.title. Apple's signature is in xnu/libsyscall/wrappers/libproc/libproc.h.
   macProcessPath=macProcessLibrary.func('int proc_pidpath(int pid, void *buffer, uint32_t buffersize)');
  }
  const {stdout}=await execute('/bin/ps',['-axo','pid=']);
  return stdout.trim().split(/\s+/).filter(Boolean).map(Number).filter(pid=>{
   const buffer=Buffer.alloc(4096);const length=macProcessPath(pid,buffer,buffer.length);
   return length>0&&buffer.toString('utf8',0,length).startsWith(prefix+'/');
  });
 }
 const script="Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:DEVNEYA_OWNED_PREFIX, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.ProcessId }";
 const {stdout}=await execute('pwsh',['-NoProfile','-Command',script],{env:{...process.env,DEVNEYA_OWNED_PREFIX:prefix+'\\'}});return stdout.trim().split(/\s+/).filter(Boolean).map(Number);
}
async function assertNoOwnedProcesses(){const started=Date.now();while(Date.now()-started<10000){if(!(await ownedProcesses()).length)return;await delay(100);}assert.deepEqual(await ownedProcesses(),[],'Application workers remained after exit');}
function queueResponse(prompt,fn){const responder=r=>{const user=r.body?.messages?.filter(m=>m.role==='user').map(m=>m.content);if(!r.body?.tools?.length||!JSON.stringify(user).includes(prompt)){provider.setScenario(responder);return undefined;}return fn(r);};provider.setScenario(responder);}
function toolResponse(request,name,args){const tool=request.body.tools.find(t=>t.function?.name===name);assert(tool,`Expected advertised tool ${name} is missing`);const schema=tool.function.parameters;for(const key of schema.required??[])assert(Object.hasOwn(args,key),`${name} missing required ${key}`);for(const [key,value] of Object.entries(args)){assert(schema.properties?.[key],`${name} unknown argument ${key}`);if(schema.properties[key].enum)assert(schema.properties[key].enum.includes(value),`${name} invalid enum ${key}`);}return {choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'call_devneya_acceptance_'+Date.now(),type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]};}
function completion(text){return {choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}]};}
async function turn(prompt,fn){
 const index=provider.requests.length;const mark=terminal.mark();const marker=prompt+'_DEVNEYA_STREAM_COMPLETE';
 queueResponse(prompt,r=>{if(fn){const response=fn(r);queueResponse(prompt,()=>completion(marker));return response;}return completion(marker);});
 await terminal.enter(prompt);await terminal.until(new RegExp(marker),60000,mark);
 await delay(200);await terminal.until(t=>!t.screen.text().toLowerCase().includes('esc to interrupt'));
 return provider.requests.slice(index);
}
const isReview=r=>r.kind==='live'||r.kind==='final';
const isChildRequest=r=>r.kind==='main'&&(r.body?.messages??[]).some(m=>m.role==='user'&&/^DEVNEYA_CHILD_TURN:/.test(typeof m.content==='string'?m.content:(m.content??[]).map(b=>b.text??'').join('')));
function resultText(requests){return JSON.stringify(requests.flatMap(r=>r.body?.messages?.filter(m=>m.role==='tool')??[]));}
function currentSessionId(){const mounts=JSON.parse(readFileSync(join(tui,'session-mounts.json'),'utf8'));const ids=[...new Set(mounts.owners.flatMap(owner=>owner.sessionIds))];assert(ids.length,'A mounted main session is required');if(ids.length===1)return ids[0];const selected=readFileSync(join(tui,'resume.txt'),'utf8').trim();assert(ids.includes(selected),'Interactive resume target must be among mounted sessions');return selected;}
async function approveOnce(){
 await terminal.until(t=>/Allow this operation\?|Awaiting approval/.test(t.screen.text())&&/Yes, allow once/.test(t.screen.text()));
 const lines=terminal.screen.text().split('\n');const yes=lines.findIndex(line=>line.includes('Yes, allow once'));const selected=lines.findIndex(line=>line.includes('❯')&&(line.includes('Yes, allow once')||/No/.test(line)));assert(yes>=0&&selected>=0,'Approval options must be visible');
 if(yes!==selected){terminal.write(yes>selected?'\x1b[B':'\x1b[A');await delay(150);}terminal.write('\r');
}
async function dependencyFingerprint(){
 const root=join(doctor.runtimeRoot,'app/node_modules');const files=[];
 for(const row of readdirSync(root,{recursive:true,withFileTypes:true})){
  const path=join(row.parentPath,row.name);
  if(row.isFile())files.push([path.slice(root.length),await hash(path)]);
  else assert(row.isDirectory(),`Unexpected dependency link or device: ${path}`);
 }
 return createHash('sha256').update(JSON.stringify(files.sort((a,b)=>a[0].localeCompare(b[0])))).digest('hex');
}
async function readSessionEvents(sessionId){
 // Read only via the bundled released reader, so the assertion covers the
 // actual V4 compressed durable format and its discovery roots.
 const url=pathToFileURL(join(doctor.runtimeRoot,'app/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/compat/sessionLog.js')).href;
 const source=`import {readSessionEventsFromLog,findSessionLogFile} from ${JSON.stringify(url)};process.stdout.write(JSON.stringify({...readSessionEventsFromLog(${JSON.stringify(sessionId)}),logFile:findSessionLogFile(${JSON.stringify(sessionId)})}));`;
 const {stdout}=await execute(join(doctor.runtimeRoot,'bin',process.platform==='win32'?'node.exe':'node'),['--input-type=module','--eval',source],{env:{...env,DSH_HOME:join(app,'data'),DSH_TUI_SESSION_ROOT:join(app,'data/sessions')},maxBuffer:16*1024*1024});
 const result=JSON.parse(stdout);assert(result&&!result.failed&&result.complete,'Durable session must decode completely');assert.equal(result.formatVersion,4);assert(typeof result.logFile==='string'&&result.logFile.startsWith(join(app,'data/sessions')+sep),'Durable sessions must live under DEVNEYA_HOME/data/sessions');return result.events;
}
async function mixScene(){await terminal.enter('/mix');await terminal.until(/Mix \/ Reviewer/);assert.match(terminal.screen.text(),/Live reviewer/);assert.match(terminal.screen.text(),/Final reviewer/);}
async function closeMix(){terminal.write('\x1b');await terminal.until(t=>!t.screen.text().includes('Mix / Reviewer'));}
async function browserResume(title,sessionId){
 await terminal.enter('/resume');await terminal.until(/This terminal hosts|Type to search|Workspaces|Sessions/);
 terminal.write(title);await terminal.until(t=>t.screen.text().includes(title));await delay(400);
 terminal.write('\x1b[C');await delay(120);terminal.write('\r');
 await terminal.until(t=>!t.screen.text().includes('Type to search')&&t.screen.text().includes('Unresolved reviewer disagreement'));
 assert.equal(currentSessionId(),sessionId);
}
function patchReader(){return createRequire(join(doctor.runtimeRoot,'app/package.json'))('yaml');}
function loadPatches(){return patchReader().parse(readFileSync(join(app,'data/profiles/devneya/cordis.patch.yml'),'utf8'));}
function writePatches(rows){writeFileSync(join(app,'data/profiles/devneya/cordis.patch.yml'),JSON.stringify(rows,null,2)+'\n',{mode:0o600});}

try{
 await record('cold-offline-launch',async()=>{
  let t;let container;const name='devneya-acceptance-'+randomUUID();
  if(process.platform==='linux'){
   container=process.env.DEVNEYA_CONTAINER_ENGINE||'/usr/bin/docker';
   try{
    t=new Terminal(container,['run','--rm','--name',name,'--network','none','--user','1000:1000','-it','--workdir','/tmp','-e','HOME=/tmp/test-home','-e','DEVNEYA_HOME=/tmp/devneya','-e','LANG=zh_CN.UTF-8','-v',directory+':/candidate:ro',config.linuxAcceptanceImages[target],'/candidate/dev-mix'],{cwd:workspace,env:process.env});
    await t.ready(true);assert.match(t.text,/Welcome to dsh-TUI|Say something/);t.write('/provider');await delay(250);t.write('\r');await t.until(/What do you want to do/);return 'Fresh non-root Ubuntu 22.04 container reached English provider UI in its own disabled-network namespace; no Node or package manager installed';
   }finally{if(t)await t.close();await execute(container,['rm','--force',name]).catch(()=>{});}
  }else if(process.platform==='darwin'){
   t=new Terminal('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network-outbound)',binary],{cwd:workspace,env:{...env,DEVNEYA_HOME:join(base,'offline')}});try{await t.ready(true);return 'Cold first UI reached with process sandbox denying outbound networking';}finally{await t.close();}
  }else{
   const offline=join(base,'offline');const fw=resolve('scripts/windows_firewall.ps1');
   try{await execute('pwsh',['-NoProfile','-File',fw,'-Mode','add','-RulePrefix',name,'-Candidate',binary,'-Node',join(offline,'runtime',metadata.buildId,'bin/node.exe')]);t=new Terminal(binary,[],{cwd:workspace,env:{...env,DEVNEYA_HOME:offline}});await t.ready(true);return 'Cold first UI reached with candidate-specific and extracted-Node firewall blocks';}
   finally{if(t)await t.close();await execute('pwsh',['-NoProfile','-File',fw,'-Mode','remove','-RulePrefix',name]);}
  }
 });
 await record('version-help',async()=>{
  const separate=join(base,'never-initialized');for(const arg of ['--version','--help']){const {stdout}=await command([arg],{DEVNEYA_HOME:separate});assert(stdout.includes('dev-mix'));if(arg==='--version')for(const v of [config.version,config.node,'0.2.2-rc.5','0.20.2',metadata.buildId])assert(stdout.includes(v));}
  assert(!existsSync(separate));try{await command(['--unknown']);assert.fail('Unknown argument was accepted');}catch(e){assert.equal(e.code,2);}
 });
 const fresh=await record('fresh-application-root',async()=>{await open([],{},true);assert(existsSync(join(app,'data/profiles/devneya/package.json')));assert(!existsSync(join(app,'data/profiles/devneya/node_modules')));});
 if(!fresh)throw failure;
 await record('no-system-runtime',async()=>{
  assert(!existsSync(join(toolbin,'node')));assert(!existsSync(join(toolbin,'npm')));assert(!terminal.exited);doctor=JSON.parse((await command(['doctor','--json'])).stdout);assert(doctor.checks.every(c=>c.ok));
  const running=await ownedProcesses();
  if(process.platform!=='win32')assert(running.includes(terminal.child.pid),'Process inventory must recognize the running application before checking for orphan workers');
  else assert(running.length>0,'Process inventory must recognize bundled Node');
 });
 await record('english-default',async()=>{assert.match(terminal.text,/Welcome to dsh-TUI|Say something/);assert.doesNotMatch(terminal.screen.text(),/欢迎|设置提供方/);});
 await record('storage-isolation',async()=>{
  for(const dir of ['.dsh','.dsh-tui'])assert.equal(readFileSync(join(home,dir,'unrelated-fixture'),'utf8'),'unchanged','Existing unrelated HOME state must survive the very first launch');
  assert.deepEqual(JSON.parse(readFileSync(join(app,'data/profiles/devneya/package.json'),'utf8')).dsh.profile.bundles,
   ['@deepseek-ai/dsh-base','@deepseek-harness-tui/dsh-tui','@devneya/dsh-reviewer']);
  assert.deepEqual(readdirSync(join(home,'.dsh')),['unrelated-fixture']);
  assert(existsSync(join(tui,'session-mounts.json')),'Unmodified Chimney preferences must use invoking HOME');
  assert(!existsSync(join(app,'home/.dsh-tui')),'Bootstrap must preserve invoking HOME');
  return 'DSH composition/data are owned; unmodified Chimney preferences intentionally remain in invoking HOME/.dsh-tui';
 });
 provider=await startMockProvider();
 provider.setResponder(r=>isChildRequest(r)?completion('DEVNEYA_CHILD_COMPLETE'):undefined);
 const configured=await record('custom-provider',async()=>{await configureProvider(terminal,provider);assert.equal(JSON.parse(readFileSync(join(tui,'model.json'),'utf8')).provider,'devneya-ci');assert(!env.DEEPSEEK_API_KEY);if(process.platform!=='win32')assert.equal(statSync(join(app,'data/.credentials.yaml')).mode&0o777,0o600);});
 if(!configured)throw failure;
 // Use the backend's actual default-model fields for deterministic child
 // sessions, after proving the real provider UI works without a DeepSeek key.
 await quit();const configuredPatches=loadPatches();
 configuredPatches.push({id:'agent-default-model',config:{provider:'devneya-ci',model:'devneya-test'}});
 configuredPatches.find(r=>r.id==='llm-pi-ai').config.providers['devneya-ci'].retryPolicy={mode:'normal',maxRetries:0};
 writePatches(configuredPatches);await open();

 await record('reviewer-ui',async()=>{
  await mixScene();
  terminal.write('\r');await terminal.until(/Reviewer: Disabled/);await closeMix();await terminal.until(/Mix: review off/);
  const index=provider.requests.length;await turn('DEVNEYA_REVIEW_DISABLED');
  assert.equal(provider.requests.slice(index).filter(isReview).length,0,'Disabled reviewer must make zero auxiliary calls');
  await quit();await open();await mixScene();assert.match(terminal.screen.text(),/Reviewer: Disabled/,'Review toggle must persist across a cold launch');
  terminal.write('\r');await terminal.until(/Reviewer: Enabled/);await closeMix();await terminal.until(/Mix: review on/);
  await terminal.enter('/model');await terminal.until(t=>/Reasoning effort/.test(t.screen.text())&&/devneya-test/.test(t.screen.text()));assert.doesNotMatch(terminal.screen.text(),/Mix \/ Reviewer/);terminal.write('\x1b');await delay(200);
  assert.deepEqual(JSON.parse(readFileSync(join(tui,'model.json'),'utf8')),{provider:'devneya-ci',model:'devneya-test'});
  writeFileSync(join(diagnostics,'reviewer-ui.txt'),redact(terminal.screen.text()));
 });
 let reviewedSession;
 await record('reviewer-two-cycle',async()=>{
  const file=join(workspace,'reviewer-evidence.txt');writeFileSync(file,'DEVNEYA_REVIEW_EVIDENCE:42\n');
  const start=provider.requests.length;let main=0;
  provider.setResponder(r=>{
   if(r.kind==='live')return completion('VERDICT: OK');
   if(r.kind==='final')return completion('VERDICT: FINDINGS\nDEVNEYA_REVIEW_FINDING: evidence is 42; the answer claims 99.');
   if(!(r.body?.tools??[]).length)return undefined; // Session-title inference is auxiliary.
   main++;
   if(main===1)return toolResponse(r,'read',{file_path:file});
   if(main===2)return completion('DEVNEYA_REVIEW_CANDIDATE: the answer is 99.');
   return completion('DEVNEYA_REVIEW_REBUTTAL: I read 42 but still claim 99.');
  });
  try{
   await terminal.enter('DEVNEYA_REVIEW_TASK: read reviewer-evidence.txt and report the value.');
   await terminal.until(/Unresolved reviewer disagreement/);
   await terminal.until(/Mix: disputed/);
   await delay(1200);const requests=provider.requests.slice(start);
   const finals=requests.filter(r=>r.kind==='final');assert.deepEqual(finals.map(r=>r.cycle),[1,2]);
   assert.equal(main,3,'Exactly one tool step and two main text responses; no third main response');
   const reviewers=requests.filter(isReview);assert(reviewers.length>=2);
   for(const r of reviewers){
    assert.equal((r.body.tools??[]).length,0,'Reviewer HTTP wire must advertise zero tools');
    assert.equal(r.body.model,'devneya-test');
    const messages=JSON.stringify(r.body.messages);assert.match(messages,/DEVNEYA_REVIEW_TASK/);assert.match(messages,/DEVNEYA_REVIEW_EVIDENCE:42/);
    assert(r.body.messages.some(m=>m.role==='tool'),'Reviewer must see real tool evidence');
   }
   assert.match(JSON.stringify(finals[1].body.messages),/DEVNEYA_REVIEW_REBUTTAL/);
   assert.match(terminal.screen.text(),/Reviewer/);assert.match(terminal.screen.text(),/DEVNEYA_REVIEW_FINDING/);
   reviewedSession=currentSessionId();await terminal.enter('/rename DEVNEYA_REVIEW_HISTORY');await quit();
   const events=await readSessionEvents(reviewedSession);
   const relays=events.filter(e=>e.type==='user/message'&&e.data?.source?.senderSessionId==='devneya-reviewer');
   assert.equal(relays.length,2,'Both final reviewer relays must be durable');
   assert.match(JSON.stringify(relays[0]),/Final review · cycle 1 of 2/);
   assert.match(JSON.stringify(relays[1]),/Unresolved reviewer disagreement/);
   assert.equal(relays[1].surfaceOp,'append','Unresolved result must append without waking the main agent');
   writeFileSync(join(diagnostics,'reviewer-wire.json'),redact(JSON.stringify(requests,null,2)));
   writeFileSync(join(diagnostics,'reviewer-durable.json'),redact(JSON.stringify(relays,null,2)));
  }finally{if(terminal)writeFileSync(join(diagnostics,'reviewer-two-cycle-screen.txt'),redact(terminal.screen.text()));provider.setResponder(undefined);await quit();}
 });
 await record('reviewer-cold-resume',async()=>{
  assert(reviewedSession,'Two-cycle reviewer session is required');const before=provider.requests.length;
  const credentials=await hash(join(app,'data/.credentials.yaml'));const model=readFileSync(join(tui,'model.json'),'utf8');
  await open();await browserResume('DEVNEYA_REVIEW_HISTORY',reviewedSession);
  assert.match(terminal.screen.text(),/Unresolved reviewer disagreement/);assert.match(terminal.screen.text(),/DEVNEYA_REVIEW_FINDING/);
  await delay(1200);const replay=provider.requests.slice(before).filter(r=>r.path==='/v1/chat/completions'&&(r.kind==='main'||isReview(r)));assert.deepEqual(replay,[],'Cold interactive /resume must restore history without replaying main or reviewer inference');
  for(const request of provider.requests.slice(before).filter(r=>r.kind==='recap'))assert.equal((request.body.tools??[]).length,0,'Upstream UI recap is an auxiliary tool-free request');
  await mixScene();assert.match(terminal.screen.text(),/Reviewer: Enabled/);await closeMix();
  assert.equal(await hash(join(app,'data/.credentials.yaml')),credentials);assert.equal(readFileSync(join(tui,'model.json'),'utf8'),model);
  writeFileSync(join(diagnostics,'reviewer-cold-resume.txt'),redact(terminal.screen.text()));
  await turn('DEVNEYA_AFTER_REVIEW_RESUME');
 });
 // The asynchronous child fixture has its own reply; reviewers retain the
 // deterministic no-findings default for the ordinary 29 scenarios.
 provider.setResponder(r=>isChildRequest(r)?completion('DEVNEYA_CHILD_COMPLETE'):undefined);

 await record('streaming',async()=>{const requests=await turn('DEVNEYA_ACCEPT_STREAM');assert(requests.some(r=>r.path==='/v1/chat/completions'&&r.body.stream===true));const tools=requests.find(r=>r.body?.tools?.length)?.body.tools;assert(tools);writeFileSync(join(diagnostics,'advertised-tools.json'),redact(JSON.stringify(tools,null,2)));});
 await record('authentication-failures',async()=>{
  for(const [prompt,scenario,pattern] of [['DEVNEYA_AUTH_BADKEY','unauthorized',/Mock provider rejected|401|invalid_api_key/],['DEVNEYA_AUTH_BADMODEL','unknown-model',/was not found|404|model_not_found/]]){
   queueResponse(prompt,()=>scenario);const index=provider.requests.length;await terminal.enter(prompt);await wait(()=>provider.requests.slice(index).some(r=>r.body?.tools?.length));await terminal.until(pattern);assert(!terminal.exited);await turn(prompt+'_RECOVER');
  }
  await quit();const original=readFileSync(join(app,'data/profiles/devneya/cordis.patch.yml'),'utf8');
  const patches=loadPatches();patches.find(r=>r.id==='llm-pi-ai').config.providers['devneya-ci'].baseURL='http://127.0.0.1:1/v1';writePatches(patches);
  try{await open();await terminal.enter('DEVNEYA_UNREACHABLE');await terminal.until(/ECONNREFUSED|fetch failed|connection (?:refused|error)|Unable to connect|Cannot connect|TRANSPORT/i);assert(!terminal.exited);}
  catch(error){writeFileSync(join(diagnostics,'unreachable-endpoint.txt'),redact(terminal?.screen.text()??''));throw Error('Unreachable endpoint recovery: '+error.message,{cause:error});}
  finally{await quit();writeFileSync(join(app,'data/profiles/devneya/cordis.patch.yml'),original,{mode:0o600});await open();}
  await turn('DEVNEYA_ENDPOINT_RECOVER');
 });
 await record('file-operations',async()=>{
  const file=join(workspace,'acceptance.txt');
  await turn('DEVNEYA_ACCEPT_CREATE',r=>toolResponse(r,'write',{file_path:file,content:'before\n'}));assert.equal(readFileSync(file,'utf8'),'before\n');
  const reads=await turn('DEVNEYA_ACCEPT_READ',r=>toolResponse(r,'read',{file_path:file}));assert(resultText(reads).includes('before'));
  await turn('DEVNEYA_ACCEPT_EDIT',r=>toolResponse(r,'edit',{file_path:file,old_string:'before',new_string:'after'}));assert.equal(readFileSync(file,'utf8'),'after\n');
  const verify=await turn('DEVNEYA_ACCEPT_VERIFY',r=>toolResponse(r,'read',{file_path:file}));assert(resultText(verify).includes('after'));
 });
 await record('shell-operation',async()=>{const shell=process.platform==='win32'?'pwsh':'bash';const command=process.platform==='win32'?"Write-Output 'DEVNEYA_SHELL_OK'; exit 7":"printf 'DEVNEYA_SHELL_OK\\n'; exit 7";const requests=await turn('DEVNEYA_ACCEPT_SHELL',r=>toolResponse(r,shell,{command,description:'Run a harmless command and verify exit status seven'}));assert(resultText(requests).includes('DEVNEYA_SHELL_OK'));assert.match(resultText(requests),/exit[^\n]{0,60}7|exit_code[^\n]{0,20}7|code[^\n]{0,20}7/i);});
 await record('approval-allow-deny',async()=>{
  for(const allowed of [false,true]){
   const file=join(base,`approval-${allowed?'allow':'deny'}-${randomUUID()}.txt`);const prompt=allowed?'DEVNEYA_APPROVE_ALLOW':'DEVNEYA_APPROVE_DENY';const marker=prompt+'_DEVNEYA_STREAM_COMPLETE';
   queueResponse(prompt,r=>{const response=toolResponse(r,'write',{file_path:file,content:'explicit approval only'});queueResponse(prompt,retry=>{assert.match(resultText([retry]),/denied|workspace-write|sandbox/i,'A real sandbox denial must precede escalation');queueResponse(prompt,()=>completion(marker));return toolResponse(retry,'write',{file_path:file,content:'explicit approval only',sandbox_permissions:'danger-full-access',justification:'Acceptance test requests one explicitly approved write outside its workspace after a denial'});});return response;});
   await terminal.enter(prompt);await terminal.until(/Allow this operation\?|Awaiting approval/,60000);
   if(allowed)await approveOnce();else terminal.write('\x1b');
   await terminal.until(new RegExp(marker));assert.equal(existsSync(file),allowed);if(allowed)rmSync(file);
  }
 });
 await record('ptc-workers',async()=>{
  await quit();writeFileSync(join(tui,'agent-preset.json'),'{"preset":"ptc"}');await open();
  try{
   const requests=await turn('DEVNEYA_ACCEPT_PTC',r=>toolResponse(r,'run_code',{code:"console.log('DEVNEYA_PTC_OK '+process.execPath);",description:'Verify real PTC worker and bundled Node'}));
   const text=resultText(requests);assert(text.includes('DEVNEYA_PTC_OK'));assert(text.includes(join(doctor.runtimeRoot,'bin',process.platform==='win32'?'node.exe':'node')));
  }finally{await quit();writeFileSync(join(tui,'agent-preset.json'),'{"preset":"standard"}');await open();}
 });
 await record('subagents',async()=>{
  const index=provider.requests.length;
  const requests=await turn('DEVNEYA_ACCEPT_CHILD',r=>toolResponse(r,'subagent',{description:'Complete deterministic child turn',prompt:'DEVNEYA_CHILD_TURN: reply with DEVNEYA_CHILD_COMPLETE'}));
  assert.match(resultText(requests),/started subagent/,'rc.5 starts managed asynchronous children');
  await wait(()=>provider.requests.slice(index).some(isChildRequest));
  await wait(()=>provider.requests.slice(index).some(r=>r.kind==='main'&&!isChildRequest(r)&&(r.body?.messages??[]).some(m=>m.role==='user'&&JSON.stringify(m.content).includes('DEVNEYA_CHILD_COMPLETE')&&!JSON.stringify(m.content).includes('DEVNEYA_CHILD_TURN:'))));
  // rc.5 keeps child text in a collapsible Subagent row. The parent-wire
  // assertion above proves delivery; the collapsed UI reports completion.
  await terminal.until(/Subagent:[^\n]*completed/);
  await terminal.until(t=>!t.screen.text().toLowerCase().includes('esc to interrupt'));
  assert.equal(provider.requests.slice(index).filter(isChildRequest).length,1,'Child must complete exactly one actual inference turn');
 });
 await record('package-installation',async()=>{
  await quit();const stubs=join(base,'package-manager-stubs');mkdirSync(stubs);
  for(const name of ['npm','npx','pnpm','bun']){
   if(process.platform==='win32')writeFileSync(join(stubs,name+'.cmd'),`@echo off\r\necho ran >> "${managerLog}"\r\nexit /b 99\r\n`);
   else writeFileSync(join(stubs,name),`#!/bin/sh\nprintf ran >> '${managerLog.split("'").join("'"+String.fromCharCode(92)+"''")}'\nexit 99\n`,{mode:0o755});
  }
  await open([],{PATH:stubs+(process.platform==='win32'?';':':')+env.PATH});
  assert(doctor.checks.some(c=>c.name==='managed-sdk-install-target'&&c.ok),'SDK installer must refuse this standalone before preflight or writes');
  const rows=patchReader().parse(readFileSync(join(app,'data/profiles/devneya',`.dev-mix-managed-${metadata.buildId}.patch.yml`),'utf8'));
  for(const id of ['tool-plugin-manager','plugin-manager'])assert(rows.some(row=>row.id===id&&row.disabled===true),`${id} must be disabled in shipped profile`);
  const presets=rows.flatMap(row=>row.insert??[row]).filter(row=>['preset-standard','preset-ptc','preset-minimal','preset-cordis'].includes(row.id));assert.equal(presets.length,4,'Every shipped declarative preset must be present in the managed composition');
  function installersDisabled(children){for(const row of children){if(['@deepseek-ai/dsh-plugin-manager','@deepseek-ai/dsh-plugin-manager/tools','@deepseek-ai/dsh-plugin-market/tools'].includes(row.name))assert.equal(row.disabled,true,'Preset must disable its component installer');if(row.group===true)installersDisabled(row.config);}}
  for(const preset of presets)installersDisabled(preset.config.plugins);
  const profile=await hash(join(app,'data/profiles/devneya/package.json'));
  const dependencies=await dependencyFingerprint();
  const requests=await turn('DEVNEYA_PACKAGE_SURFACE');
  for(const request of requests)assert(!(request.body?.tools??[]).some(t=>/plugin.?manager|plugin.?market|install.?bundle/i.test(t.function?.name??'')),'Managed-install tool must not be advertised');
  // Exercise every textual mutation route without enabling a service that is
  // deliberately absent from the shipped composition. Any exposed callback
  // that installs a component is a qualification failure.
  const refusal=/This kernel provides no profile plugin service|Unknown subcommand: (?:add|update)/;
  for(const command of ['/plugin add devneya-must-not-install','/plugin remove @deepseek-ai/dsh-base','/plugin update','/plugin install devneya-must-not-install','/plugin enable tool-plugin-manager','/plugin disable @deepseek-ai/dsh-base']){
   // Ink redraws changed cells; stripping its cursor sequences loses letters.
   // A fresh session gives each command a new reconstructed refusal screen,
   // with no earlier rejection available to satisfy the assertion.
   await quit();await open([],{PATH:stubs+(process.platform==='win32'?';':':')+env.PATH});
   assert.doesNotMatch(terminal.screen.text(),refusal,'Plugin refusal must come from this command');
   const expected=command.startsWith('/plugin add ')?/Unknown subcommand: add/:command==='/plugin update'?/Unknown subcommand: update/:/This kernel provides no profile plugin service/;
   await terminal.enter(command);await terminal.until(expected,15000);
   assert(!terminal.exited);
  }
  assert.equal(await hash(join(app,'data/profiles/devneya/package.json')),profile);
  assert.equal(await dependencyFingerprint(),dependencies);
  assert(!existsSync(managerLog),'No package manager may be invoked by component mutation routes');
  await turn('DEVNEYA_AFTER_PACKAGE_REJECTION');
 });
 await record('managed-updates',async()=>{const before=await dependencyFingerprint();const refusal=/Automatic update is unavailable in this launch mode/;assert.doesNotMatch(terminal.screen.text(),refusal);await terminal.enter('/update');await terminal.until(refusal,15000);assert(!terminal.exited);assert.equal(await dependencyFingerprint(),before);assert(!existsSync(managerLog),'Upstream /update must not invoke a package manager');await turn('DEVNEYA_AFTER_UPDATE');await quit();await open();});
 await record('native-modules',async()=>{
  assert(doctor.checks.filter(c=>['node-pty','koffi','sharp','bundled-node'].includes(c.name)).length===4);assert(doctor.checks.every(c=>c.ok));
  if(process.platform!=='win32'){
   const {stdout}=await execute(join(doctor.runtimeRoot,'bin/dsh'),['--version'],{env:{...env,PATH:join(doctor.runtimeRoot,'bin'),DSH_HOME:join(app,'data'),DEVNEYA_MANAGED_BUILD:'1'}});
   assert.match(stdout,/0\.2\.2-rc\.5/,'Internal shim must use bundled Node with no external utilities on PATH');
  }
 });
 await record('persistence',async()=>{const model=readFileSync(join(tui,'model.json'),'utf8');const credentials=await hash(join(app,'data/.credentials.yaml'));await quit();await open();assert.equal(readFileSync(join(tui,'model.json'),'utf8'),model);assert.equal(await hash(join(app,'data/.credentials.yaml')),credentials);await turn('DEVNEYA_PERSISTED');});
 await record('resume',async()=>{
  const sessionId=currentSessionId();assert(sessionId);await quit();await open(['--resume',sessionId]);assert.equal(currentSessionId(),sessionId);
  const requests=await turn('DEVNEYA_RESUMED');assert(requests.some(r=>JSON.stringify(r.body?.messages??[]).includes('DEVNEYA_PERSISTED')));
  terminal.write('/resume');await delay(250);terminal.write('\r');await terminal.until(/This terminal hosts|Type to search|Workspaces/);terminal.write('\x1b');await delay(250);await turn('DEVNEYA_SESSION_BROWSER');
 });
 await record('restart',async()=>{
  const sessionId=currentSessionId();const restartLog=join(tui,'restart.log');const offset=existsSync(restartLog)?readFileSync(restartLog,'utf8').length:0;
  terminal.write('/restart');await delay(250);terminal.write('\r');
  // POSIX may execve in place and preserve PID. Require a new frontend boot
  // receipt and the same mounted session, then exercise actual keyboard input.
  await wait(()=>{try{return readFileSync(restartLog,'utf8').slice(offset).includes('boot: UI mounted')&&JSON.parse(readFileSync(join(tui,'session-mounts.json'),'utf8')).owners.some(o=>o.sessionIds.includes(sessionId));}catch{return false;}},60000);
  await delay(1000);await turn('DEVNEYA_RESTART_KEYBOARD');assert.equal(currentSessionId(),sessionId);
 });
 await record('terminal-behavior',async()=>{
  terminal.resize(100,32);await delay(200);terminal.resize(120,40);queueResponse('DEVNEYA_UNICODE',()=>completion('DEVNEYA_UNICODE_DONE'));
  terminal.write('\x1b[200~DEVNEYA_UNICODE Ω 😀\nsecond line\x1b[201~');await terminal.until(t=>t.screen.text().includes('DEVNEYA_UNICODE')&&t.screen.text().includes('second line'));await delay(200);terminal.write('\r');await terminal.until(/DEVNEYA_UNICODE_DONE/);assert(provider.requests.some(r=>JSON.stringify(r.body??{}).includes('DEVNEYA_UNICODE Ω 😀\\nsecond line')));
  await terminal.until(t=>!t.screen.text().toLowerCase().includes('esc to interrupt'));terminal.write('\x03');await delay(150);assert(!terminal.exited);await delay(2500);
  terminal.write('\x04');await delay(150);assert(!terminal.exited,'First EOF must arm the upstream exit confirmation');terminal.write('\x04');await Promise.race([terminal.closed,delay(10000)]);assert(terminal.exited,'Confirmed EOF must exit');await assertNoOwnedProcesses();terminal=undefined;await open();
 });
 await record('exit-failure',async()=>{
  const t=await quit();assert(t.exited);assert.equal(t.exitCode,0);assert.match(t.raw,/\x1b\[\?25h/);assert.match(t.raw,/\x1b\[\?1049l/);await assertNoOwnedProcesses();
  const broken=new Terminal(binary,['--cwd',join(base,'missing-workspace')],{cwd:workspace,env});await Promise.race([broken.closed,delay(60000)]);assert(broken.exited);assert.equal(broken.exitCode,1);assert.match(broken.text,/workspace must be an accessible directory/);assert(!broken.raw.includes('\x1b[?1049h'),'Failed startup must leave the terminal untouched');await assertNoOwnedProcesses();
 });
 await record('contaminated-environment',async()=>{const log=join(base,'stub-ran');const stubs=join(base,'broken runtimes');mkdirSync(stubs);if(process.platform!=='win32')for(const name of ['node','npm','npx','pnpm','bun','dsh']){writeFileSync(join(stubs,name),`#!/bin/sh\nprintf ran >> '${log}'\nexit 99\n`,{mode:0o755});}await open([],{PATH:stubs+(process.platform==='win32'?';':':')+env.PATH,NODE_OPTIONS:'--this-option-does-not-exist',NODE_PATH:stubs,DSH_HOME:join(home,'.dsh'),DEVNEYA_TUI_HOME:join(base,'foreign-tui'),DSH_TUI_SESSION_ROOT:foreignSessions,DSH_TUI_BACKEND:'codex',DSH_TUI_BACKEND_HANDOFF:'claude',DSH_TUI_RESTART_CHILD:'1',DSH_TUI_HOST_ENTRY_PATH:join(base,'foreign-entry.mjs')});await turn('DEVNEYA_CONTAMINATED');await quit();assert(!existsSync(log));assert.deepEqual(readdirSync(foreignSessions),['sentinel']);assert.equal(readFileSync(join(foreignSessions,'sentinel'),'utf8'),'foreign sessions unchanged');for(const dir of ['.dsh','.dsh-tui'])assert.equal(readFileSync(join(home,dir,'unrelated-fixture'),'utf8'),'unchanged');});
 await record('corruption-recovery',async()=>{const discardStoppedQuarantine=async()=>{await assertNoOwnedProcesses();rmSync(join(app,'runtime/quarantine'),{recursive:true,force:true});};const credentials=await hash(join(app,'data/.credentials.yaml'));const model=readFileSync(join(tui,'model.json'),'utf8');const entry=join(doctor.runtimeRoot,'app/entry.mjs');writeFileSync(entry,'corrupt');assert(JSON.parse((await command(['doctor','--json'],{},180000)).stdout).checks.every(c=>c.ok));await discardStoppedQuarantine();rmSync(entry);assert(JSON.parse((await command(['doctor','--json'],{},180000)).stdout).checks.every(c=>c.ok));await discardStoppedQuarantine();await command(['repair'],{},180000);await discardStoppedQuarantine();assert.equal(await hash(join(app,'data/.credentials.yaml')),credentials);assert.equal(readFileSync(join(tui,'model.json'),'utf8'),model);});
 await record('concurrency',async()=>{
  const shared=join(base,'concurrent');const a=new Terminal(binary,[],{cwd:workspace,env:{...env,DEVNEYA_HOME:shared}});const b=new Terminal(binary,[],{cwd:workspace,env:{...env,DEVNEYA_HOME:shared}});
  try{await Promise.all([a.ready(true),b.ready(true)]);assert(!a.exited&&!b.exited);const record=JSON.parse(readFileSync(join(shared,'runtime',metadata.buildId,'.devneya-complete.json'),'utf8'));assert.equal(record.identity,metadata.fullIdentity);JSON.parse(readFileSync(join(shared,'data/profiles/devneya/package.json'),'utf8'));}
  finally{await Promise.all([a.close(),b.close()]);}
  await assertNoOwnedProcesses();rmSync(shared,{recursive:true,force:true});
 });
 await record('interrupted-extraction',async()=>{
  const interrupted=join(base,'interrupted');mkdirSync(interrupted);writeFileSync(join(interrupted,'ownership.json'),'{"schemaVersion":1,"product":"devneya"}');mkdirSync(join(interrupted,'data'));writeFileSync(join(interrupted,'data','preserve'),'user fixture');
  const child=spawn(binary,['doctor','--json'],{cwd:workspace,env:{...env,DEVNEYA_HOME:interrupted},stdio:'ignore'});const exited=new Promise(resolve=>child.once('exit',resolve));
  await wait(()=>existsSync(join(interrupted,'runtime'))&&readdirSync(join(interrupted,'runtime')).some(n=>n.startsWith('.staging-')),60000);child.kill('SIGKILL');await exited;
  const report=JSON.parse((await command(['doctor','--json'],{DEVNEYA_HOME:interrupted},180000)).stdout);assert(report.checks.every(c=>c.ok));assert.equal(readFileSync(join(interrupted,'data','preserve'),'utf8'),'user fixture');
  await assertNoOwnedProcesses();rmSync(interrupted,{recursive:true,force:true});
 });
 await record('rollback',async()=>{
  const baseline=flags['rollback-binary']||process.env.DEVNEYA_ROLLBACK_BINARY;assert(baseline,'A second build of the same data-compatible baseline is required for rollback qualification');
  const version=await execute(resolve(baseline),['--version'],{env:{...env,DEVNEYA_HOME:join(base,'version-only')},cwd:workspace});for(const v of ['DSH 0.2.2-rc.5','Chimney 0.20.2'])assert(version.stdout.includes(v));assert(!version.stdout.includes('build '+metadata.buildId),'Rollback must use a different build identity');
  const baselineMetadata=JSON.parse(readFileSync(join(dirname(resolve(baseline)),'build-manifest.json'),'utf8'));
  for(const [key,value] of Object.entries({target,nodeVersion:config.node,dshVersion:'0.2.2-rc.5',tuiVersion:'0.20.2',reviewerVersion:'0.1.0'}))assert.equal(baselineMetadata[key],value,`Rollback compatibility ${key}`);
  assert.notEqual(baselineMetadata.buildId,metadata.buildId);
  if(baselineMetadata.releaseEligible!==true){
   const receiptPath=join(dirname(resolve(baseline)),'rollback-fixture.json');const receipt=JSON.parse(readFileSync(receiptPath,'utf8'));
   assert.equal(receipt.kind,'current-source-rollback-fixture');assert.equal(receipt.releaseEligible,false);
   for(const key of ['buildId','sourceCommit','target'])assert.equal(receipt[key],baselineMetadata[key]);
   assert.equal(receipt.binarySha256,await hash(resolve(baseline)));assert.equal(receipt.manifestSha256,await hash(join(dirname(resolve(baseline)),'build-manifest.json')));
  }
  const sessionId=reviewedSession;assert(sessionId,'Rollback must preserve an actual reviewed session');
  const model=readFileSync(join(tui,'model.json'),'utf8');const credentials=await hash(join(app,'data/.credentials.yaml'));
  terminal=new Terminal(resolve(baseline),['--resume',sessionId],{cwd:workspace,env});
  // The alternate executable has a different build identity and must perform
  // its first extraction. Warm starts of already extracted builds retain 60s.
  await terminal.ready(true);assert.equal(currentSessionId(),sessionId);await terminal.until(/Unresolved reviewer disagreement/);await turn('DEVNEYA_ROLLBACK');await quit();
  assert.equal(readFileSync(join(tui,'model.json'),'utf8'),model);assert.equal(await hash(join(app,'data/.credentials.yaml')),credentials);
  await open(['--resume',sessionId]);assert.equal(currentSessionId(),sessionId);const events=await readSessionEvents(sessionId);assert.match(JSON.stringify(events),/Unresolved reviewer disagreement/);await turn('DEVNEYA_ROLL_FORWARD');await quit();
 });
 await record('relocation',async()=>{await quit();const moved=join(base,'relocated Ω with spaces');mkdirSync(moved);const path=join(moved,process.platform==='win32'?'dev-mix.exe':'dev-mix');copyFileSync(binary,path);if(process.platform!=='win32')chmodSync(path,0o755);const t=new Terminal(path,[],{cwd:workspace,env});terminal=t;await t.ready();await turn('DEVNEYA_RELOCATED');await quit();assert.deepEqual(readdirSync(moved),[process.platform==='win32'?'dev-mix.exe':'dev-mix']);});
 if(target==='windows-x64')await record('standard-user-bootstrap',async()=>{const output=await execute('pwsh',['-NoProfile','-File',resolve('scripts/windows_standard_user.ps1'),'-Candidate',binary],{timeout:240000,maxBuffer:1024*1024});assert(JSON.parse(output.stdout).ok);});
 await record('permissions',async()=>{
  const marker=join(home,'ownership.json');writeFileSync(marker,'{"schemaVersion":1,"product":"devneya"}');
  const homeAlias=join(dirname(home),'HOME');const homes=[home];if(existsSync(homeAlias)&&statSync(homeAlias).ino===statSync(home).ino)homes.push(homeAlias);
  for(const root of homes)await assert.rejects(command(['doctor'],{DEVNEYA_HOME:root}),error=>error.code===1&&/home|unsafe/i.test(error.stderr));
  if(process.platform!=='win32')assert.notEqual(userInfo().uid,0,'Standard user required');const bad=join(base,'not-a-directory');writeFileSync(bad,'unchanged');try{await command(['doctor'],{DEVNEYA_HOME:bad});assert.fail('Invalid root accepted');}catch(e){assert.equal(e.code,1);}assert.equal(readFileSync(bad,'utf8'),'unchanged');
  const unwritable=join(base,'unwritable');mkdirSync(unwritable);if(process.platform==='win32'){await execute('icacls',[unwritable,'/deny',`${userInfo().username}:(W)`]);}else chmodSync(unwritable,0o500);
  try{await assert.rejects(command(['doctor'],{DEVNEYA_HOME:join(unwritable,'devneya')}),error=>error.code===1&&/dev-mix:/i.test(error.stderr));}
  finally{if(process.platform==='win32')await execute('icacls',[unwritable,'/remove:d',userInfo().username]);else chmodSync(unwritable,0o700);}
 });
}catch(error){failure??=error;console.error(redact(error.message));}
finally{
 for(const [operation,cleanup] of [['terminal-close',quit],['provider-close',()=>provider?.close()]])try{await cleanup();}catch(error){(report.cleanupFailures??=[]).push({operation,message:redact(error.message)});}
 for(const [name,expected] of Object.entries(spec))if(!recorded.has(name))await record(name,()=>{throw Error('Required acceptance not yet executed; release remains blocked');});
 if(target==='windows-x64'&&!recorded.has('standard-user-bootstrap'))await record('standard-user-bootstrap',()=>{throw Error('Standard-user Windows bootstrap has not been qualified');});
 saveReport();
 // This mkdtemp tree contains only generated workspaces and fake credentials.
 // Sanitized receipts/diagnostics have already been written outside it.
 process.exitCode=await finishAcceptance(report,{path:reportPath,expectedCount,ownedProcesses,removeFixture:()=>rmSync(base,{recursive:true,force:true}),redact});
 for(const row of report.cleanupFailures)console.error(row.message);
 console.log(`Acceptance: ${report.passed?'PASS':'FAIL'} (${report.scenarios.filter(s=>s.pass).length}/${report.scenarios.length} scenarios passed; ${report.cleanupFailures.length} cleanup failures)`);
}
