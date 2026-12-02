import { builtinSkill, createPackagedSkillStore } from './development/skills.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { REPLICATION_MODELS, isFinalJob, canonicalJson } from '../shared/replication-contract.js';
import { sha256 } from './replication-assets.js';
import { analysisPrompt, ANALYSIS_SYSTEM, generationPrompt, usableProductAnalysis, PROMPT_VERSIONS } from './replication-prompts.js';
import { compositeReplicationImage } from './replication-composite.js';

const qualityOutcome=result=>result.quality.status==='failed'?{status:'failed',error:'QUALITY_FAILED'}:{status:'succeeded'};
const remoteFinal=new Set(['succeeded','failed','canceled']);
export function createReplicationWorker({store,assets,vision,trace,skills=createPackagedSkillStore(),pollMs=1500,budgetMs=300000,leaseMs=90000,logger=event=>console.info(JSON.stringify(event))}) {
  const running=new Map();let stopping=false;
  const event=(job,name,fields={})=>logger({event:name,timestamp:new Date().toISOString(),user_id_hash:sha256(job.ownerId).slice(0,16),
    ui_intent:job.kind,job_kind:job.kind,request_id:job.requestId,job_id:job.id,model:REPLICATION_MODELS[job.kind],
    source_sha256_prefix:job.sourceHash.slice(0,12),reference_count:job.assets.references.length,provider_account_ref:job.providerAccountRef.slice(0,16),prompt_template_version:job.skillVersion??PROMPT_VERSIONS[job.kind],...fields});
  const transition=(id,status,extra={},lease)=>store.update(id,j=>{
    if(isFinalJob(j)||(lease&&j.workerLease?.id!==lease))return null;
    let nextStatus=status,nextExtra=extra;
    if(j.cancelRequested){
      if(status==='submission_unknown'){nextStatus='cancel_unknown';nextExtra={...extra,errorCode:'CANCEL_UNKNOWN'};}
      else if(['succeeded','completed_needs_review'].includes(status))nextStatus='canceled';
      else if(!['canceled','failed','cancel_unknown','quality_failed'].includes(status))nextStatus='cancel_requested';
    }
    return {...j,...nextExtra,status:nextStatus,stage:nextStatus};
  });
  async function inputFor(job) {
    const images=[await assets.dataUri(job,job.assets.inferenceSource||job.assets.source)];
    for(const ref of job.assets.references)images.push(await assets.dataUri(job,ref));
    if(job.kind==='generation'){
      if(!job.assets.guide)throw new Error('INPUT_PREPARATION_FAILED');
      images.push(await assets.dataUri(job,job.assets.guide));
    }
    if(job.kind==='analysis')return {system_instruction:ANALYSIS_SYSTEM,prompt:analysisPrompt({target:job.target,references:job.assets.references}),images,
      thinking_budget:128,dynamic_thinking:false,temperature:0,max_output_tokens:8192};
    const render=async()=>{
      const template=job.skillVersion?await skills.content(job.skillVersion):builtinSkill.content;
      return generationPrompt(job.input,job.approvedAnalysis.text,{referenceCount:job.assets.references.length,subjects:job.approvedAnalysis.subjects,template});
    };
    const prompt=trace?await trace.step(job.id,'replica.prompt',render):await render();
    return {prompt,image_input:images,aspect_ratio:'match_input_image',resolution:job.input.resolution,output_format:'png',image_search:false,google_search:false};
  }
  async function saveRemote(attempt,prediction) {
    if(!prediction||typeof prediction.id!=='string'||!/^[a-zA-Z0-9_-]{6,100}$/.test(prediction.id))throw Object.assign(new Error('SUBMISSION_UNKNOWN'),{code:'SUBMISSION_UNKNOWN',uncertain:true});
    if(attempt.predictionId&&attempt.predictionId!==prediction.id)throw Object.assign(new Error('PREDICTION_ID_MISMATCH'),{code:'PREDICTION_FAILED'});
    const changed=attempt.remoteStatus!==prediction.status;
    const next={...attempt,predictionId:prediction.id,createAckAt:attempt.createAckAt||Date.now(),remoteStatus:prediction.status,
      remoteCompletedAt:prediction.completed_at||attempt.remoteCompletedAt||null,
      metricsSummary:prediction.metrics?Object.fromEntries(Object.entries(prediction.metrics).filter(([k,v])=>['predict_time','total_time','input_token_count','output_token_count'].includes(k)&&typeof v==='number')):attempt.metricsSummary};
    await store.updateAttempt(next);return {next,changed};
  }
  async function run(id,provider,{resumeOnly=false}={}) {
    const lease=randomUUID();let claimed=false,heartbeat;
    const observed=(node,work,options)=>trace?trace.step(id,node,work,options):work();
    const state=(jobId,status,extra)=>transition(jobId,status,extra,lease);
    try {
      let job=await store.update(id,j=>{
        if(isFinalJob(j)||j.providerAccountRef!==provider.accountRef||(j.workerLease&&j.workerLease.until>Date.now()))return null;
        return {...j,workerLease:{id:lease,until:Date.now()+leaseMs}};
      });
      if(!job||job.workerLease?.id!==lease)return;claimed=true;
      trace?.begin(id);
      heartbeat=setInterval(()=>store.update(id,j=>j.workerLease?.id===lease?{...j,workerLease:{id:lease,until:Date.now()+leaseMs}}:null).catch(()=>{}),Math.max(5,Math.floor(leaseMs/3)));
      heartbeat.unref();
      event(job,'job.resume');
      while(!isFinalJob(job)) {
        if(stopping)return;
        job=await store.get(id);
        if(job.workerLease?.id!==lease)return;
        trace?.begin(id);
        await store.update(id,j=>j.workerLease?.id===lease?{...j,workerLease:{id:lease,until:Date.now()+leaseMs}}:null);
        if(isFinalJob(job))return;
        if(job.origin==='local_recomposition'){
          await state(id,'postprocessing');
          const raw=job.assets.raw;
          const composed=await observed('replica.composite',async()=>compositeReplicationImage(await assets.read(job,job.assets.source),await assets.read(job,raw),job.input,job.approvedAnalysis.subjects,{vision}),{outcome:qualityOutcome});
          const composite=composed.buffer?await assets.saveComposite(job,1,composed.buffer):null;
          const compositeMasks=await assets.saveCompositeMasks(job,1,composed.maskBuffers);
          const quality=composed.quality;
          await state(id,composite?'completed_needs_review':'quality_failed',{results:[{raw,composite,compositeMasks,quality,predictionId:job.sourcePredictionId}],
            images:composite?[composite.url]:[],quality,errorCode:composite?null:'QUALITY_FAILED'});
          return;
        }
        if(job.results.some(r=>r.quality.status==='failed')){await state(id,'quality_failed',{errorCode:'QUALITY_FAILED'});return;}
        const index=job.kind==='analysis'?1:job.results.length+1;
        if(job.kind==='generation'&&index>job.total){await state(id,'completed_needs_review',{quality:{status:'needs_review'}});return;}
        let attempt=(await store.attempts(id)).find(a=>a.attemptNo===index),prediction;
        if(!attempt) {
          if(job.cancelRequested){await state(id,'canceled');return;}
          // Recovery is never permission for a new paid POST, including a later
          // sample in an interrupted batch or a queued task left by a restart.
          if(resumeOnly){await state(id,'failed',{errorCode:'PRE_SUBMISSION_INTERRUPTED'});return;}
          let input;
          try{input=await observed('replica.prepare',()=>inputFor(job),{error:'INPUT_PREPARATION_FAILED'});}catch{await state(id,'failed',{errorCode:'INPUT_PREPARATION_FAILED'});return;}
          attempt={id:randomUUID(),jobId:id,attemptNo:index,model:REPLICATION_MODELS[job.kind],providerAccountRef:provider.accountRef,
            inputHash:sha256(canonicalJson(input)),promptTemplateVersion:job.skillVersion??PROMPT_VERSIONS[job.kind],createStartedAt:Date.now(),deadlineAt:Date.now()+budgetMs,
            predictionId:null,remoteStatus:null,reconciliationState:'submitting',estimatedCost:null};
          if(!await store.claimAttempt(attempt,lease))continue;
          await state(id,'submitting');event(job,'prediction.create_started',{local_attempt_id:attempt.id,create_attempt_no:index});
          try {
            await observed('replica.submit',async()=>{
              prediction=await provider.create(attempt.model,input);
              // Persist acknowledgment before polling, formatting, or other work. A lost DB ACK is never permission to POST again.
              ({next:attempt}=await saveRemote(attempt,prediction));
              attempt.reconciliationState='linked';await store.updateAttempt(attempt);
            },{failure:e=>e.uncertain||!['TOKEN_INVALID','BALANCE_REQUIRED','PROVIDER_REJECTED','MODEL_NOT_ALLOWED'].includes(e.code)?'unknown':'failed'});
            event(job,'prediction.create_result',{prediction_id:attempt.predictionId,create_attempt_no:index,remote_status:prediction.status,http_status:prediction.httpStatus||null,elapsed_ms:Date.now()-attempt.createStartedAt});
          } catch(e) {
            attempt.createHttpStatus=e.httpStatus||null;attempt.errorCode=e.code||'SUBMISSION_UNKNOWN';
            event(job,'prediction.create_error',{local_attempt_id:attempt.id,error_code:attempt.errorCode,http_status:attempt.createHttpStatus,elapsed_ms:Date.now()-attempt.createStartedAt});
            if(e.uncertain||!['TOKEN_INVALID','BALANCE_REQUIRED','PROVIDER_REJECTED','MODEL_NOT_ALLOWED'].includes(e.code)){attempt.reconciliationState='submission_unknown';await store.updateAttempt(attempt);
              await state(id,job.cancelRequested?'cancel_unknown':'submission_unknown',{errorCode:job.cancelRequested?'CANCEL_UNKNOWN':'SUBMISSION_UNKNOWN'});return;}
            attempt.reconciliationState='rejected';await store.updateAttempt(attempt);await state(id,'failed',{errorCode:e.code});return;
          }
        } else if(!attempt.predictionId) {
          // Another process may have died after sending POST. An existing attempt is NEVER submitted twice.
          await state(id,job.cancelRequested?'cancel_unknown':'submission_unknown',{errorCode:job.cancelRequested?'CANCEL_UNKNOWN':'SUBMISSION_UNKNOWN'});return;
        }
        if(!prediction) {
          trace?.point(id,'replica.poll','waiting');
          try {prediction=await provider.get(attempt.predictionId);({next:attempt}=await saveRemote(attempt,prediction));}
          catch {trace?.point(id,'replica.poll','unknown',{error:'PROVIDER_UNREACHABLE'});await state(id,job.cancelRequested?'cancel_unknown':'running',{errorCode:job.cancelRequested?'CANCEL_UNKNOWN':'PROVIDER_UNREACHABLE'});return;}
        }
        if(prediction.model&&prediction.model!==attempt.model){trace?.point(id,'replica.poll','failed',{error:'PREDICTION_MODEL_MISMATCH'});await state(id,'failed',{errorCode:'PREDICTION_MODEL_MISMATCH'});return;}
        job=await store.get(id);
        if(isFinalJob(job)||job.workerLease?.id!==lease)return;
        const timedOut=Date.now()>attempt.deadlineAt;
        if(!remoteFinal.has(prediction.status)&&(job.cancelRequested||timedOut)) {
          attempt.cancelRequestedAt=attempt.cancelRequestedAt||Date.now();await store.updateAttempt(attempt);
          await state(id,'cancel_requested',{cancelRequested:true,errorCode:timedOut?'PREDICTION_TIMEOUT':null});
          try {await provider.cancel(attempt.predictionId);prediction=await provider.get(attempt.predictionId);({next:attempt}=await saveRemote(attempt,prediction));}
          catch {trace?.point(id,'replica.poll','unknown',{error:'CANCEL_UNKNOWN'});await state(id,'cancel_unknown',{errorCode:'CANCEL_UNKNOWN'});return;}
          if(!remoteFinal.has(prediction.status)){trace?.point(id,'replica.poll','unknown',{error:'CANCEL_UNKNOWN'});await state(id,'cancel_unknown',{errorCode:'CANCEL_UNKNOWN'});return;}
        }
        if(!remoteFinal.has(prediction.status)) {
          trace?.point(id,'replica.poll','waiting');await state(id,'running',{errorCode:null});await pause(pollMs);continue;
        }
        if(prediction.status!=='succeeded') {
          const unavailable=typeof prediction.error==='string'&&/\bmodel_not_found\b|\bmodel\b[^\n]{0,150}\bhas been deprecated\b/i.test(prediction.error);
          const errorCode=prediction.status==='failed'?(unavailable?'MODEL_UNAVAILABLE':'PREDICTION_FAILED'):null;
          trace?.point(id,'replica.poll',prediction.status==='canceled'?'canceled':'failed',{error:errorCode});
          await state(id,prediction.status==='canceled'?'canceled':'failed',{errorCode});return;
        }
        trace?.point(id,'replica.poll','succeeded');
        await state(id,'postprocessing');
        if(job.kind==='analysis') {
          if(job.cancelRequested){await state(id,'canceled');return;}
          try {
            const analysis=await observed('replica.analysis.output',()=>usableProductAnalysis(prediction.output,job.assets.references.length),{error:'ANALYSIS_SCHEMA_INVALID'});
            const revisionHash=sha256(analysis.text);
            await state(id,'succeeded',{analysis:{...analysis,revision:1,revisionHash,confirmedAt:null},images:[],errorCode:null});
          } catch {const raw=typeof prediction.output==='string'?prediction.output:Array.isArray(prediction.output)?prediction.output.filter(s=>typeof s==='string').join(''):'';
            await state(id,'failed',{errorCode:'ANALYSIS_SCHEMA_INVALID',analysis:{data:null,text:'',rawText:raw.slice(0,24000),revision:0,revisionHash:null}});}
          return;
        }
        // Saved raw output survives even if local composition or quality checks fail.
        const url=Array.isArray(prediction.output)?prediction.output[0]:prediction.output;
        let rawAsset;
        try {rawAsset=job.pendingRaw||await observed('replica.download',()=>assets.saveRaw(job,index,url));}catch(e){
          if((await store.get(id)).cancelRequested)await state(id,'canceled',{errorCode:null,quality:null});
          else if(e.code==='RESULT_DOWNLOAD_INTERRUPTED')await state(id,'running',{errorCode:'RESULT_DOWNLOAD_INTERRUPTED'});
          else await state(id,'quality_failed',{errorCode:'OUTPUT_INVALID',quality:{status:'failed',reasons:['OUTPUT_INVALID']}});
          return;
        }
        const live=await store.update(id,j=>!isFinalJob(j)&&j.workerLease?.id===lease?{...j,pendingRaw:rawAsset}:null);
        if(isFinalJob(live)||live.workerLease?.id!==lease)return;
        if(job.input.outputMode==='model'){
          // The simplified workbench delivers the full model image. No brush
          // clipping, segmentation or local quality approval is implied.
          trace?.point(id,'replica.composite','skipped');
          trace?.point(id,'replica.deliver','running');
          const quality={status:'needs_review',mechanism:'model-output',identityVerified:false,reasons:['HUMAN_PRODUCT_IDENTITY_REVIEW_REQUIRED']};
          const delivered=await store.update(id,j=>!isFinalJob(j)&&j.workerLease?.id===lease?{...j,results:[...j.results,{raw:rawAsset,composite:null,quality,predictionId:attempt.predictionId}],
            images:[...j.images,rawAsset.url],pendingRaw:null,quality,errorCode:null}:null);
          trace?.point(id,'replica.deliver', delivered?.results.some(result=>result.predictionId===attempt.predictionId)?'succeeded':'unknown');
          event(job,'image.model_result',{prediction_id:attempt.predictionId});
          job=await store.get(id);
          if(job.cancelRequested){await state(id,'canceled');return;}
          if(index>=job.total){await state(id,'completed_needs_review',{quality,errorCode:null});return;}
          continue;
        }
        const source=await assets.read(job,job.assets.source),generated=await assets.read(job,rawAsset);
        const composed=await observed('replica.composite',()=>compositeReplicationImage(source,generated,job.input,job.approvedAnalysis.subjects,{vision}),{outcome:qualityOutcome});
        const composite=composed.buffer?await assets.saveComposite(job,index,composed.buffer):null;
        const compositeMasks=await assets.saveCompositeMasks(job,index,composed.maskBuffers);
        const result={raw:rawAsset,composite,compositeMasks,quality:composed.quality,predictionId:attempt.predictionId};
        await store.update(id,j=>!isFinalJob(j)&&j.workerLease?.id===lease?{...j,results:[...j.results,result],images:[...j.images,...(composite?[composite.url]:[])],pendingRaw:null}:null);
        event(job,'image.quality_result',{prediction_id:attempt.predictionId,quality_status:composed.quality.status});
        if(composed.quality.status==='failed'){await state(id,'quality_failed',{errorCode:'QUALITY_FAILED',quality:composed.quality});return;}
        job=await store.get(id);
        if(job.cancelRequested){await state(id,'canceled');return;}
        if(index>=job.total){await state(id,'completed_needs_review',{quality:{status:'needs_review'},errorCode:null});return;}
      }
    } catch {
      // Never log exceptions with provider payloads. Keep acknowledged attempts
      // queryable by GET and recoverable only by an explicit non-creating POST.
      const job=await store.get(id).catch(()=>null);
      if(job&&!isFinalJob(job)) {
        if(job.origin==='local_recomposition'){
          const raw=job.assets.raw;
          const quality={status:'failed',reasons:['SEGMENTATION_FAILED']};
          await state(id,'quality_failed',{quality,errorCode:'QUALITY_FAILED',results:raw?[{raw,composite:null,compositeMasks:{},quality,predictionId:job.sourcePredictionId}]:[]}).catch(()=>{});
          return;
        }
        let attempts;try{attempts=await store.attempts(id);}catch{return;}
        if(!attempts.length){await state(id,'failed',{errorCode:'INPUT_PREPARATION_FAILED'}).catch(()=>{});return;}
        const uncertain=attempts.some(a=>!a.predictionId);
        await state(id,uncertain?'submission_unknown':'running',{errorCode:uncertain?'SUBMISSION_UNKNOWN':'POSTPROCESSING_INTERRUPTED'}).catch(()=>{});
      }
    } finally {
      if(heartbeat)clearInterval(heartbeat);
      if(claimed)await store.update(id,j=>j.workerLease?.id===lease?{...j,workerLease:null}:null).catch(()=>{});
    }
  }
  return {
    wake(job,provider,options) {
      if(stopping||isFinalJob(job)||running.has(job.id)||provider.accountRef!==job.providerAccountRef)return;
      const p=run(job.id,provider,options).finally(()=>running.delete(job.id));running.set(job.id,p);
    },
    async idle(){await Promise.all([...running.values()]);}
    ,stop(){stopping=true;}
  };
}
