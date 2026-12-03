const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const projects = ['ar-ap', 'journal-entries', 'invoices', 'balance-sheet', 'payments', 'profit-and-loss'];
function load(project) {
  const logs = [], sleeps = [];
  const c = vm.createContext({Logger:{log:s=>logs.push(JSON.parse(s))},Utilities:{sleep:ms=>sleeps.push(ms)}});
  for (const f of ['1.Config.js','5.Deployment.js']) vm.runInContext(fs.readFileSync(path.join(__dirname,'..',project,f),'utf8'),c);
  return {c,logs,sleeps};
}
for (const project of projects) {
  test(project + ': deletion failure preserves the newly scheduled worker and unrelated triggers', () => {
    const {c,logs}=load(project); const events=[];
    const old={getHandlerFunction:()=> 'worker',getUniqueId:()=> 'old'};
    const unrelated={getHandlerFunction:()=> 'other',getUniqueId:()=> 'other'};
    const fresh={getHandlerFunction:()=> 'worker',getUniqueId:()=> 'new'};
    c.ScriptApp={getProjectTriggers:()=>[old,unrelated,fresh],deleteTrigger:t=>{events.push('delete:'+t.getUniqueId());throw Error('Google deletion error');},newTrigger:()=>({timeBased:()=>({after:()=>({create:()=>{events.push('create');return fresh;}})})})};
    const result=c.replaceReportDeploymentTrigger_('worker',1000);
    assert.equal(result.triggerId,'new'); assert.deepEqual(events,['create','delete:old']);
    assert.equal(logs[0].event,'report_trigger_cleanup_warning');
  });
  test(project + ': exhausted creation retries never delete the prior trigger', () => {
    const {c,sleeps}=load(project);let creates=0,deletes=0;
    c.ScriptApp={getProjectTriggers:()=>[],deleteTrigger:()=>deletes++,newTrigger:()=>({timeBased:()=>({after:()=>({create:()=>{creates++;throw Error('Google create error');}})})})};
    assert.throws(()=>c.replaceReportDeploymentTrigger_('worker',1000),/Google create error/);
    assert.equal(creates,3);assert.equal(deletes,0);assert.deepEqual(sleeps,[1000,2000]);
  });
  test(project + ': recovery scheduling failure records both errors and is terminal', () => {
    const {c,logs}=load(project);const state={operation_id:'op',status:'pending',last_error:'schema mismatch',stages:{bigquery:{status:'pending',error:'schema mismatch'}}};
    let persisted,receipt;
    const ok=c.tryReportDeploymentRetry_(()=>{throw Error('scheduler unavailable');},state,'bigquery',s=>persisted=structuredClone(s),s=>receipt=structuredClone(s));
    assert.equal(ok,false);assert.equal(persisted.status,'failed');assert.equal(receipt.stages.bigquery.retryScheduled,false);
    assert.equal(persisted.last_error,'schema mismatch');assert.equal(persisted.scheduling_error,'scheduler unavailable');assert.equal(logs[0].error,'schema mismatch');
  });
}
for(const [project,prefix] of [['ar-ap','Aging'],['journal-entries','Journal']]) {
  test(project + ': watchdog failure is attributed to the operation and cannot strand processing',()=>{
    const {c,logs}=load(project);let state={operation_id:'op',status:'pending',current_stage:'bigquery',stages:{bigquery:{status:'pending',attempt:0,attempts:0}},attempts:{}};
    c.LockService={getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})};
    c['read'+prefix+'DeploymentState_']=()=>structuredClone(state);
    c['persist'+prefix+'DeploymentState_']=s=>{state=structuredClone(s);};
    c['update'+prefix+'DeploymentReceipt_']=()=>{};
    c['getNext'+prefix+'DeploymentStage_']=()=> 'bigquery';
    c['prepare'+prefix+'BigQueryCheckpointForRetry_']=()=>{};
    c['execute'+prefix+'DeploymentStage_']=()=>{throw Error('stage must not run');};
    c['replace'+prefix+'DeploymentWorkerSchedule_']=()=>{throw Error('Google scheduler error');};
    assert.throws(()=>c['process'+prefix+'ConfigurationDeployment'](),/Google scheduler error/);
    assert.equal(state.status,'failed');assert.equal(state.scheduling_error,'Google scheduler error');
    const event=logs.find(x=>x.event.endsWith('_stage_failed'));
    assert.equal(event.operationId,'op');assert.equal(event.retryScheduled,false);
  });
}
test('standalone trigger helpers stay identical across projects',()=>{
 const helpers=projects.map(p=>fs.readFileSync(path.join(__dirname,'..',p,'5.Deployment.js'),'utf8').replace(/\r\n/g,'\n').split('// Keep these helpers identical')[1]);
 helpers.forEach(h=>assert.equal(h,helpers[0]));
});
for (const project of projects) {
  test(project + ': manual recovery preserves completed stages and checkpoint identity', () => {
    const {c}=load(project); const state={operation_id:'op',configuration_version:27,status:'failed',current_stage:'extracts',range:{periodKey:'original-period'},stages:{bigquery:{status:'completed',result:{jobId:'done'}},extracts:{status:'failed',attempt:3,error:'old error'}}};
    const completed=JSON.stringify(state.stages.bigquery);let persisted,schedules=0;
    const result=c.resumeReportDeploymentState_(state,27,600,s=>persisted=structuredClone(s),()=>{},()=>schedules++);
    assert.equal(result.status,'recovery_scheduled');assert.equal(schedules,1);assert.equal(persisted.operation_id,'op');
    assert.equal(JSON.stringify(persisted.stages.bigquery),completed);assert.equal(persisted.range.periodKey,'original-period');assert.equal(persisted.stages.extracts.attempt,0);
    assert.equal(persisted.last_manual_recovery.previousError,'old error');
  });
  test(project + ': refuses fresh processing and a different configuration version', () => {
    const {c}=load(project); const state={operationId:'op',configurationVersion:27,status:'processing',currentStage:'bigquery',stages:{bigquery:{status:'processing',startedAt:new Date().toISOString()}}};
    const untouched=JSON.stringify(state);const write=()=>{throw Error('must not write');};
    assert.throws(()=>c.resumeReportDeploymentState_(state,28,600,write,write,write),/Configuration changed/);
    assert.throws(()=>c.resumeReportDeploymentState_(state,27,600,write,write,write),/still be running/);
    assert.equal(JSON.stringify(state),untouched);
    state.status='completed';assert.equal(c.resumeReportDeploymentState_(state,27,600,write,write,write).status,'already_completed');
  });
}
for (const [project,prefix] of [['payments','Payment'],['journal-entries','Journal']]) {
  test(project + ': leftover trigger cannot advance a failed operation',()=>{
    const {c}=load(project);const state={status:'failed',operation_id:'op'};
    c.LockService={getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})};
    c['read'+prefix+'DeploymentState_']=()=>state;
    c['delete'+prefix+'DeploymentWorkerTriggers_']=()=>0;
    c['summarize'+prefix+'DeploymentState_']=s=>s;
    c['getNext'+prefix+'DeploymentStage_']=()=>{throw Error('must not advance');};
    assert.equal(c['process'+prefix+'ConfigurationDeployment']().status,'failed');
  });
}
test('Aging surfaces a stalled configuration instead of silently delegating',()=>{
  const {c}=load('ar-ap');vm.runInContext(fs.readFileSync(path.join(__dirname,'../ar-ap/3.Functions.js'),'utf8'),c);
  c.Logger={log:()=>{}};c.LockService={getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})};
  c.readAgingDeploymentState_=()=>({status:'processing',operation_id:'op',current_stage:'bigquery',stages:{bigquery:{started_at:'2020-01-01T00:00:00Z'}}});
  c.isAgingDeploymentActive_=()=>true;
  assert.throws(()=>c.updateAgingExport('punch'),/report was not updated.*stalled/);
});

for (const [project,prefix] of [['ar-ap','Aging'],['journal-entries','Journal'],['invoices','Invoice'],['balance-sheet','Balance'],['payments','Payment'],['profit-and-loss','Pnl']]) {
  test(project + ': failure scheduling the next stage preserves the completed stage',()=>{
    const {c,logs}=load(project);
    let state={operation_id:'op',operationId:'op',reportKey:'profit_and_loss',status:'pending',current_stage:'bigquery',currentStage:'bigquery',attempts:{},
      stages:{bigquery:{status:'pending',attempt:0,attempts:0},extracts:{status:'pending',attempt:0,attempts:0}}};
    if (['Invoice','Balance','Pnl'].includes(prefix)) delete state.current_stage;
    else delete state.currentStage;
    const schedule=()=>{if(state.stages.bigquery.status==='completed') {const error=Error('scheduler unavailable');error.reportTriggerScheduling=true;throw error;}};
    c.LockService={getScriptLock:()=>({tryLock:()=>true,waitLock:()=>{},releaseLock:()=>{}})};
    c['read'+prefix+'DeploymentState_']=()=>structuredClone(state);
    c['persist'+prefix+'DeploymentState_']=s=>{state=structuredClone(s);};
    c['update'+prefix+'DeploymentReceipt_']=()=>{};
    c['getNext'+prefix+'DeploymentStage_']=s=>Object.keys(s.stages).find(k=>s.stages[k].status==='pending')||null;
    c['execute'+prefix+'DeploymentStage_']=()=>({status:'completed'});
    c['compact'+prefix+'DeploymentStageResult_']=()=>({saved:true});
    c['summarize'+prefix+'DeploymentState_']=s=>s;
    c['prepare'+prefix+'BigQueryCheckpointForRetry_']=()=>{};
    c['delete'+prefix+'BigQueryCheckpoint_']=()=>{};
    c['delete'+prefix+'DeploymentWorkerTriggers_']=()=>{};
    c['replace'+prefix+'DeploymentWorkerSchedule_']=schedule;
    c['schedule'+prefix+'DeploymentWorker_']=schedule;
    c.ensureInvoiceDeploymentRecoveryTrigger_=()=>{};
    c.deleteInvoiceDeploymentRecoveryTriggers_=()=>{};
    c.recoverStalePnlDeploymentStates_=()=>{};
    c.selectNextPnlDeployment_=()=>({definition:{reportKey:'profit_and_loss'},state:structuredClone(state)});
    c.ensurePnlDeploymentWorkerTrigger_=schedule;
    c.scheduleNextPnlDeploymentIfNeeded_=schedule;
    const worker=prefix==='Pnl'?'processProfitAndLossConfigurationDeployment':'process'+prefix+'ConfigurationDeployment';
    let caught;
    try { c[worker](); } catch(error) { caught=error; }
    assert.match(String(caught && caught.message),/scheduler unavailable/,JSON.stringify({state,logs}));
    assert.equal(state.stages.bigquery.status,'completed');
    assert.equal(state.stages.bigquery.result.saved,true);
    assert.equal(state.stages.extracts.status,'failed');
    assert.equal(state.status,'failed');
  });
}
