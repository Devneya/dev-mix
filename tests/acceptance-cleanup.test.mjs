import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {finishAcceptance,saveAcceptanceReport} from './acceptance-report.mjs';

// Executed in a separate process: the same finalizer as the packaged suite
// must set the CLI exit status, even with every required scenario passing.
if(process.argv[2]==='--fixture') {
  const root=process.argv[3];
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  const report={scenarios:Array.from({length:29},(_,i)=>({scenario:String(i),pass:true}))};
  const path=join(root,'report.json');
  try {
    process.exitCode=await finishAcceptance(report,{path,expectedCount:29,ownedProcesses:async()=>[child.pid],removeFixture:()=>rmSync(root,{recursive:true})});
    saveAcceptanceReport(report,path,29); // The original regression: another save.
  } finally { child.kill(); }
} else {
  test('lingering real worker keeps all-pass report red, preserves fixture and exits nonzero',()=>{
    const root=mkdtempSync(join(tmpdir(),'dev-mix-cleanup-'));
    try {
      const result=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--fixture',root],{encoding:'utf8',timeout:10000});
      assert.equal(result.status,1,result.stderr);
      assert(existsSync(root));
      const report=JSON.parse(readFileSync(join(root,'report.json'),'utf8'));
      assert.equal(report.scenarios.length,29);
      assert(report.scenarios.every(row=>row.pass));
      assert.equal(report.passed,false);
      assert.equal(report.cleanupFailures[0].operation,'owned-processes');
      assert.equal(report.cleanupFailures[0].pids.length,1);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  test('inventory errors fail closed and remain durable across saves',async()=>{
    const root=mkdtempSync(join(tmpdir(),'dev-mix-cleanup-'));
    try {
      const report={scenarios:[{pass:true}]};const path=join(root,'report.json');
      const code=await finishAcceptance(report,{path,expectedCount:1,ownedProcesses:async()=>{throw Error('inventory unavailable');},removeFixture:()=>assert.fail('Must retain fixture')});
      assert.equal(code,1);saveAcceptanceReport(report,path,1);
      assert.equal(report.passed,false);assert.equal(report.cleanupFailures[0].message,'inventory unavailable');
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  test('successful cleanup permits green only with the complete passing scenario set',async()=>{
    const root=mkdtempSync(join(tmpdir(),'dev-mix-cleanup-'));let removed=false;
    try {
      const report={scenarios:[{pass:true}]};const path=join(root,'report.json');
      assert.equal(await finishAcceptance(report,{path,expectedCount:1,ownedProcesses:async()=>[],removeFixture:()=>{removed=true;}}),0);
      assert(removed);assert.equal(report.passed,true);
      saveAcceptanceReport(report,path,2);assert.equal(report.passed,false);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
}
