import { bindBusinessRoutes } from './development/trace.js';
import { createPackagedSkillStore } from './development/skills.js';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { REPLICATION_MODELS, MAX_REFERENCES, isFinalJob, ERROR_MESSAGES, canonicalJson, compositionFailure } from '../shared/replication-contract.js';
import { sha256 } from './replication-assets.js';
import { createReplicationWorker } from './replication-worker.js';
import { prepareMasks, createRegionGuide } from './replication-composite.js';
import { matchBrushSubjects } from '../shared/replication-brush.js';
import {createLocalVision,localVisionConfigured} from './replication-vision.js';
import {usableProductAnalysis} from './replication-prompts.js';
import { validateAnalysisInput, validateGenerationInput, validateRequestIdentity, validateContourHints, payloadHash, fail, UUID } from './replication-validation.js';
export { REPLICATION_MODELS };

export function createReplicationRouter({store,assets,getProvider,vision,pollMs,budgetMs,leaseMs,logger,trace,skills=createPackagedSkillStore(),
  enabled=()=>process.env.REPLICATION_ENABLED!=='false',canSubmit=()=>true,advancedOutputs=process.env.REPLICATION_ADVANCED_OUTPUTS==='true',retentionDays=30,maxReferences=MAX_REFERENCES}) {
  const router=Router(),worker=createReplicationWorker({store,assets,vision,pollMs,budgetMs,leaseMs,logger,trace,skills});
  const businessRoute=bindBusinessRoutes(router,trace);
  let visionProbe;
  const requireVision=async()=>{
    if(vision)return; // Dependency injection is restricted to application composition/tests.
    if(!localVisionConfigured())throw fail('SEGMENTATION_UNAVAILABLE',503);
    visionProbe ||= createLocalVision()({probe:true}).then(v=>v.ready===true).catch(()=>false);
    if(!await visionProbe){visionProbe=null;throw fail('SEGMENTATION_UNAVAILABLE',503);}
  };
  const assetView=a=>a?{...a,url:a.url+(a.url.includes('?')?'&':'?')+'v='+a.sha256}:a;
  const view=async job=>({id:job.id,jobId:job.id,ownerId:job.ownerId,requestId:job.requestId,kind:job.kind,status:job.status,stage:job.stage,
    inputFingerprint:job.inputFingerprint,sourceHash:job.sourceHash,createdAt:job.createdAt,updatedAt:job.updatedAt,revision:job.revision,
    recoveryNeeded:!isFinalJob(job)&&(!job.workerLease||job.workerLease.until<=Date.now()),
    outputRecoveryAvailable:job.kind==='generation'&&job.status==='quality_failed'&&job.errorCode==='OUTPUT_INVALID'&&!job.results.length&&
      (await store.attempts(job.id)).some(a=>a.model===REPLICATION_MODELS.generation&&a.predictionId&&a.remoteStatus==='succeeded'),
    completed:job.kind==='analysis'?(job.status==='succeeded'?1:0):job.results.length,total:job.total,
    analysis:job.analysis||null,analysisJobId:job.analysisJobId||null,approvedAnalysis:job.approvedAnalysis||null,origin:job.origin||null,derivedFrom:job.derivedFrom||null,
    source:assetView(job.assets.source),references:job.assets.references.map(assetView),target:job.target||'',input:job.kind==='generation'?job.input:null,
    results:job.results.map(r=>({...r,raw:assetView(r.raw),composite:assetView(r.composite)})),images:job.kind==='analysis'?[]:job.images.map(url=>{const a=job.results.flatMap(r=>[r.raw,r.composite]).find(a=>a?.url===url);return a?assetView(a).url:url;}),pendingRaw:assetView(job.pendingRaw)||null,quality:job.quality||null,
    errorCode:job.errorCode||null,error:compositionFailure(job)?.message||(job.errorCode?(ERROR_MESSAGES[job.errorCode]||'任务尚未完成，请查看阶段与任务标识。'):null),
    expiresAt:job.expiresAt,
    predictions:(await store.attempts(job.id)).map(a=>({localAttemptId:a.id,model:a.model,predictionId:a.predictionId,attemptNo:a.attemptNo,
      remoteStatus:a.remoteStatus,createStartedAt:a.createStartedAt,cancelRequestedAt:a.cancelRequestedAt||null,reconciliationState:a.reconciliationState,metrics:a.metricsSummary||null}))});
  async function own(req,id) {
    if(!UUID.test(id||''))throw fail('JOB_NOT_FOUND',404);
    const j=await store.get(id);if(!j||j.ownerId!==req.userId)throw fail('JOB_NOT_FOUND',404);
    return j; // Existing owned assets remain usable until explicitly cleaned up.
  }
  const error=(res,e)=>res.status(e.status&&e.status<600?e.status:500).json({errorCode:e.code||'INTERNAL_ERROR',error:ERROR_MESSAGES[e.code]||'请求未完成，请核对任务状态。'});
  const route=handler=>async(req,res)=>{try{await handler(req,res);}catch(e){error(res,e);}};
  const resume=(req,job)=>{
    if(isFinalJob(job))return null;
    if(job.origin==='local_recomposition'){worker.wake(job,{accountRef:'local'},{resumeOnly:true});return null;}
    try{const provider=getProvider(req);if(provider.accountRef!==job.providerAccountRef)return 'PROVIDER_ACCOUNT_MISMATCH';worker.wake(job,provider,{resumeOnly:true});return null;}
    catch{return 'CREDENTIAL_REQUIRED';}
  };
  const receiptView=r=>({ownerId:r.ownerId,requestId:r.requestId,kind:r.kind,inputFingerprint:r.inputFingerprint,state:r.state,jobId:r.jobId||null,revision:r.revision});
  async function reserve(identity) {
    const old=await store.getRequest(identity.ownerId,identity.requestId);
    if(old){if(old.kind!==identity.kind||old.inputFingerprint!==identity.inputFingerprint)throw fail('IDEMPOTENCY_CONFLICT',409);return old;}
    return store.reserveRequest({...identity,state:'reserved',jobId:null,revision:0,createdAt:Date.now(),updatedAt:Date.now()});
  }
  function same(old,kind,hash) {
    if(old.kind!==kind||old.payloadHash!==hash)throw fail('IDEMPOTENCY_CONFLICT',409);return old;
  }
  async function create(req,res,kind,materialsOnly=false) {
    if(!enabled()||!canSubmit(materialsOnly?'generation':kind,req))throw fail('FEATURE_DISABLED',503);
    const input=kind==='analysis'?validateAnalysisInput(req.body,{maxReferences}):validateGenerationInput(req.body,{advancedOutputs});
    const identity={ownerId:req.userId,requestId:input.requestId,kind,inputFingerprint:input.inputFingerprint};
    const hash=payloadHash(input),old=await store.byRequest(req.userId,input.requestId);
    if(old){same(old,kind,hash);return res.status(202).json(await view(old));}
    let analysisJob,skillVersion;
    if(kind==='generation') {
      if(input.outputMode!=='model')await requireVision(); // Historical adaptive requests still require reliable local composition.
      analysisJob=await own(req,input.analysisJobId);
      const userBrush=input.selectionMode==='user-brush';
      if(!userBrush&&(analysisJob.kind!=='analysis'||analysisJob.status!=='succeeded'||!analysisJob.analysis?.data||!analysisJob.analysis.confirmedAt))throw fail('ANALYSIS_REQUIRED',409);
      if(!analysisJob.assets?.source||!analysisJob.assets.references?.length)throw fail('INPUT_INVALID',422);
      if(analysisJob.inputFingerprint!==input.inputFingerprint||!userBrush&&analysisJob.analysis.revisionHash!==input.analysisRevisionHash)throw fail('ANALYSIS_STALE',409);
      const ids=(analysisJob.analysis?.data?.scene?.old_product_instances||[]).map(i=>i.instance_id);
      if(input.selectedInstances.some(i=>!ids.includes(i)))throw fail('TARGET_SELECTION_REQUIRED',422);
      const s=analysisJob.assets.source;
      if(input.maskSpace.width!==s.width||input.maskSpace.height!==s.height||input.maskSpace.sourceHash!==s.sha256)throw fail('TARGET_SELECTION_REQUIRED',422);
      const subjects=analysisJob.analysis?.data?.scene?.old_product_instances||[];
      if(input.brush&&input.selectionMode!=='user-brush'){
        const match=matchBrushSubjects(input.brush,subjects,s.width,s.height);
        if(!match.valid||canonicalJson([...match.selectedInstances].sort())!==canonicalJson([...input.selectedInstances].sort()))throw fail('TARGET_SELECTION_REQUIRED',422);
      }
      // Direct-model requests are governed by the user's actual paint. The
      // full-resolution raster below still rejects empty/fully erased input.
      await prepareMasks(s.width,s.height,input.masks,input.protectMasks,{brush:input.brush,subjects,userBrush:input.selectionMode==='user-brush'});
    }
    if(kind==='generation')skillVersion=await skills.pin();
    const provider=materialsOnly?{accountRef:'local'}:getProvider(req);
    const receipt=await reserve(identity);
    if(receipt.state==='closed')throw fail('REQUEST_CLOSED',410);
    const intakeId=randomUUID();
    const claimed=await store.updateRequest(req.userId,input.requestId,r=>r.state==='reserved'?{...r,state:'preparing',intakeId,payloadHash:hash}:null);
    if(claimed?.state==='closed')throw fail('REQUEST_CLOSED',410);
    if(claimed?.payloadHash!==hash)throw fail('IDEMPOTENCY_CONFLICT',409);
    if(claimed?.intakeId!==intakeId)throw fail('REQUEST_PROCESSING',409);
    const fallback=usableProductAnalysis('',kind==='analysis'?input.references.length:analysisJob.assets.references.length);
    const analysis=materialsOnly?{...fallback,revision:1,revisionHash:sha256(fallback.text),confirmedAt:null}:null;
    const approved=kind==='generation'?analysisJob.analysis?.data?analysisJob.analysis:analysisJob.approvedAnalysis||fallback:null;
    const job={id:randomUUID(),ownerId:req.userId,requestId:input.requestId,kind,payloadHash:hash,inputFingerprint:input.inputFingerprint,
      sourceHash:kind==='analysis'?input.sourceHash:analysisJob.sourceHash,referenceHashes:kind==='analysis'?input.referenceHashes:analysisJob.referenceHashes,
      target:kind==='analysis'?input.target:analysisJob.target,providerAccountRef:provider.accountRef,status:materialsOnly?'succeeded':'queued',stage:materialsOnly?'succeeded':'queued',revision:0,
      createdAt:Date.now(),updatedAt:Date.now(),expiresAt:Date.now()+retentionDays*86400000,results:[],images:[],analysis,retainOriginals:true,
      ...(materialsOnly?{origin:'local_materials'}:{}),
      total:kind==='analysis'?1:input.count,errorCode:null,workerLease:null,cancelRequested:false,
      ...(kind==='generation'?{skillVersion,analysisJobId:analysisJob.id,approvedAnalysis:{text:input.selectionMode==='user-brush'?(input.analysisSummary||approved.text||fallback.text).slice(0,16000):approved.text,revisionHash:approved.revisionHash,revision:approved.revision,subjects:approved.data?.scene?.old_product_instances||approved.subjects||[]},input}:{}),assets:null};
    try {
      job.assets=kind==='analysis'?await assets.prepare(job,input):await assets.cloneMaterials(job,analysisJob);
      if(kind==='generation')job.assets.guide=await assets.saveGuide(job,await createRegionGuide(await assets.read(job,job.assets.source),input,job.approvedAnalysis.subjects));
      const stored=await store.create(job);
      if(stored.id!==job.id){await assets.remove(job);same(stored,kind,hash);return res.status(202).json(await view(stored));}
      const accepted=await store.updateRequest(req.userId,input.requestId,r=>r.state==='preparing'&&r.intakeId===intakeId?{...r,state:'accepted',jobId:job.id}:null);
      if(accepted?.state!=='accepted'||accepted.jobId!==job.id){await store.closeRequest(identity);throw fail('REQUEST_CLOSED',410);}
      trace?.link(req.developmentTrace,job.id);
      res.status(202).json(await view(job));if(!materialsOnly)worker.wake(job,provider);
    } catch(e){
      // No worker has been dispatched until the accepted receipt is durable.
      // Preserve a tombstone so a delayed body cannot be accepted later.
      await store.closeRequest(identity).catch(()=>{});
      (logger||((entry)=>console.warn(JSON.stringify(entry))))({event:'request.preparation_failed',request_id:job.requestId,job_kind:kind,error_code:e.code||'INTERNAL_ERROR',http_status:e.status||500});
      if(!await store.get(job.id))await assets.remove(job).catch(()=>{});throw e;
    }
  }
  businessRoute('replica.capabilities', 'get', '/capabilities',route(async(req,res)=>res.json({version:2,enabled:enabled(),maxReferences,
    submission:{analysis:enabled()&&canSubmit('analysis',req),generation:enabled()&&canSubmit('generation',req)},
    counts:[1,2,4],resolutions:['1K','2K','4K'],models:REPLICATION_MODELS,retentionDays,adaptiveComposition:{configured:!!vision||localVisionConfigured()}})));
  businessRoute('replica.connect', 'post', '/connectivity',route(async(req,res)=>res.json({success:true,models:await getProvider(req).connectivity()})));
  businessRoute('replica.reserve', 'post', '/requests',route(async(req,res)=>{
    if(!enabled())throw fail('FEATURE_DISABLED',503);
    const identity={...validateRequestIdentity(req.body),ownerId:req.userId};
    if(!canSubmit(identity.kind,req))throw fail('FEATURE_DISABLED',503);
    const r=await reserve(identity);
    if(r.state==='closed')throw fail('REQUEST_CLOSED',410);res.status(202).json(receiptView(r));
  }));
  businessRoute('replica.receipt', 'get', '/requests/:requestId',route(async(req,res)=>{
    if(!UUID.test(req.params.requestId))throw fail('INPUT_INVALID');
    const r=await store.getRequest(req.userId,req.params.requestId);if(!r)throw fail('JOB_NOT_FOUND',404);res.json(receiptView(r));
  }));
  businessRoute('replica.close', 'post', '/requests/:requestId/close',route(async(req,res)=>{
    const identity={...validateRequestIdentity({...req.body,requestId:req.params.requestId}),ownerId:req.userId};
    const result=await store.closeRequest(identity);res.json({closed:result.closed,receipt:receiptView(result.receipt),job:result.job?await view(result.job):null});
  }));
  businessRoute('replica.analysis', 'post', '/analysis',route((req,res)=>create(req,res,'analysis')));
  businessRoute('replica.materials', 'post', '/materials',route((req,res)=>create(req,res,'analysis',true)));
  businessRoute('replica.generate', 'post', '/generation',route((req,res)=>create(req,res,'generation')));
  businessRoute('replica.workbench', 'get', '/workbench',route(async(req,res)=>{
    // Completed outputs remain discoverable if local browser markers are lost.
    // This endpoint only reads records, never wakes a worker or provider.
    const started=performance.now();
    const jobs=(await store.list(req.userId)).filter(j=>j.ownerId===req.userId)
      .sort((a,b)=>b.createdAt-a.createdAt||b.updatedAt-a.updatedAt);
    const latest=jobs[0],context=latest?jobs.filter(j=>j.inputFingerprint===latest.inputFingerprint):[];
    const newestAnalysis=context.find(j=>j.kind==='analysis');
    const generation=context.find(j=>j.kind==='generation'&&(!newestAnalysis||j.createdAt>=newestAnalysis.createdAt));
    const analysis=context.find(j=>j.kind==='analysis'&&(!generation||j.id===generation.analysisJobId))||newestAnalysis;
    const intakes=await Promise.all(['analysis','generation'].map(kind=>store.activeRequests(req.userId,kind)));
    const result={jobs:await Promise.all([analysis,generation].filter(Boolean).map(view)),pendingJobs:await Promise.all(jobs.filter(j=>!isFinalJob(j)).map(view)),requests:intakes.flat().map(receiptView)};
    res.set('Server-Timing',`workbench;dur=${(performance.now()-started).toFixed(1)}`);res.json(result);
  }));
  businessRoute('replica.active', 'get', '/active',route(async(req,res)=>{
    if(!['analysis','generation'].includes(req.query.kind))throw fail('INPUT_INVALID');
    const jobs=(await store.list(req.userId)).filter(j=>j.ownerId===req.userId&&j.kind===req.query.kind&&!isFinalJob(j));
    res.json({jobs:await Promise.all(jobs.map(j=>view(j))),requests:(await store.activeRequests(req.userId,req.query.kind)).map(receiptView)});
  }));
  businessRoute('replica.by-request', 'get', '/request/:requestId',route(async(req,res)=>{
    if(!UUID.test(req.params.requestId))throw fail('JOB_NOT_FOUND',404);
    const job=await store.byRequest(req.userId,req.params.requestId);if(!job)throw fail('JOB_NOT_FOUND',404);
    res.json(await view(job));
  }));
  const read=route(async(req,res)=>{const job=await own(req,req.params.id);res.json(await view(job));});
  businessRoute('replica.read', 'get', '/jobs/:id',read);businessRoute('replica.legacy.read', 'get', '/:id',read);
  businessRoute('replica.resume', 'post', '/jobs/:id/resume',route(async(req,res)=>{
    let job=await own(req,req.params.id);
    if(job.kind==='generation'&&job.status==='quality_failed'&&job.errorCode==='OUTPUT_INVALID'&&!job.results.length){
      const attempts=await store.attempts(job.id);
      if(attempts.some(a=>a.predictionId&&a.model===REPLICATION_MODELS.generation&&a.remoteStatus==='succeeded')){
        const provider=getProvider(req);if(provider.accountRef!==job.providerAccountRef)throw fail('PROVIDER_ACCOUNT_MISMATCH',409);
        // Reopen only this legacy download failure. resumeOnly below cannot
        // create any missing prediction or charge for an additional sample.
        job=await store.update(job.id,j=>j.status==='quality_failed'&&j.errorCode==='OUTPUT_INVALID'&&!j.results.length?
          {...j,status:'postprocessing',stage:'postprocessing',errorCode:null,quality:null,workerLease:null}:null);
      }
    }
    if(job.origin==='local_recomposition'){resume(req,job);return res.json(await view(job));}
    if(!isFinalJob(job)&&!(await store.attempts(job.id)).length){
      if(job.workerLease?.until>Date.now())return res.json(await view(job));
      const result=await store.closeRequest({ownerId:job.ownerId,requestId:job.requestId,kind:job.kind,inputFingerprint:job.inputFingerprint});
      return res.json(await view(result.job));
    }
    const recoveryErrorCode=resume(req,job);
    res.json({...await view(job),recoveryErrorCode,...(recoveryErrorCode?{errorCode:recoveryErrorCode,error:ERROR_MESSAGES[recoveryErrorCode]}:{})});
  }));
  const cancel=route(async(req,res)=>{
    const job=await own(req,req.params.id);if(isFinalJob(job))return res.status(202).json(await view(job));
    const provider=job.origin==='local_recomposition'?{accountRef:'local'}:getProvider(req);if(provider.accountRef!==job.providerAccountRef)throw fail('PROVIDER_ACCOUNT_MISMATCH',409);
    const next=await store.update(job.id,j=>isFinalJob(j)?null:{...j,cancelRequested:true,status:'cancel_requested',stage:'cancel_requested'});
    worker.wake(next,provider,{resumeOnly:true});res.status(202).json(await view(next));
  });
  businessRoute('replica.cancel', 'post', '/jobs/:id/cancel',cancel);businessRoute('replica.legacy.cancel', 'post', '/:id/cancel',cancel);
  businessRoute('replica.revision', 'post', '/jobs/:id/revision',route(async(req,res)=>{
    const job=await own(req,req.params.id),{text,previousHash}=req.body||{};
    if(job.kind!=='analysis'||job.status!=='succeeded'||!job.analysis?.data)throw fail('ANALYSIS_REQUIRED',409);
    if(typeof text!=='string')throw fail('INPUT_INVALID');
    const summary=text.trim().slice(0,16000)||usableProductAnalysis('',job.assets.references.length).text;
    let conflict=false;
    const next=await store.update(job.id,j=>{if(j.analysis.revisionHash!==previousHash){conflict=true;return null;}return {...j,analysis:{...j.analysis,text:summary,revision:j.analysis.revision+1,revisionHash:sha256(summary),confirmedAt:Date.now()}};});
    if(conflict)throw fail('ANALYSIS_STALE',409);res.json(await view(next));
  }));
  businessRoute('replica.review.result', 'post', '/jobs/:id/review',route(async(req,res)=>{
    const job=await own(req,req.params.id),{decision,checks}=req.body||{};
    if(job.kind!=='generation'||job.status!=='completed_needs_review')throw fail('REVIEW_NOT_AVAILABLE',409);
    if(!['accept','reject'].includes(decision))throw fail('INPUT_INVALID');
    if(decision==='accept'&&job.results.some(r=>!r.composite||r.quality.mechanism!=='adaptive-v1'))throw fail('REVIEW_REQUIRED',422);
    if(decision==='accept'&&(!checks||!['identity','allInstances','occlusion','scene'].every(k=>checks[k]===true)))throw fail('REVIEW_REQUIRED',422);
    const next=await store.update(job.id,j=>j.status!=='completed_needs_review'?null:{...j,status:decision==='accept'?'succeeded':'quality_failed',
      stage:'human_review',quality:{status:decision==='accept'?'passed':'failed',reviewedAt:Date.now(),checks:decision==='accept'?checks:null},errorCode:decision==='accept'?null:'QUALITY_FAILED'});
    res.json(await view(next));
  }));
  // Explicit, local-only reprocessing creates a new record; old images and jobs remain immutable.
  // This endpoint never calls getProvider and works even while paid submissions are disabled.
  businessRoute('replica.recompose', 'post', '/jobs/:id/recompose',route(async(req,res)=>{
    const previous=await own(req,req.params.id);
    if(previous.kind!=='generation'||!isFinalJob(previous))throw fail('REVIEW_NOT_AVAILABLE',409);
    const raw=previous.results.at(-1)?.raw||previous.pendingRaw;if(!raw)throw fail('OUTPUT_INVALID',422);
    const hints=validateContourHints(req.body,previous.input.selectedInstances);
    const hash=sha256(canonicalJson({derivedFrom:previous.id,raw:raw.sha256,hints}));
    const existing=await store.byRequest(req.userId,req.body.requestId);
    if(existing){same(existing,'generation',hash);return res.status(202).json(await view(existing));}
    const job={...previous,id:randomUUID(),requestId:req.body.requestId,origin:'local_recomposition',derivedFrom:previous.id,retainOriginals:true,
      payloadHash:hash,providerAccountRef:'local',status:'queued',stage:'queued',revision:0,total:1,createdAt:Date.now(),updatedAt:Date.now(),
      input:{...previous.input,requestId:req.body.requestId,contourHints:hints},results:[],images:[],pendingRaw:null,quality:null,errorCode:null,workerLease:null,cancelRequested:false,
      expiresAt:Date.now()+retentionDays*86400000,sourcePredictionId:previous.results.at(-1)?.predictionId||previous.sourcePredictionId||null};
    job.assets=await assets.cloneMaterials(job,previous);
    job.assets.raw=await assets.saveRawBytes(job,1,await assets.read(previous,raw));
    const stored=await store.create(job);
    if(stored.id!==job.id){await assets.remove(job);same(stored,'generation',hash);return res.status(202).json(await view(stored));}
    trace?.link(req.developmentTrace,job.id);
    res.status(202).json(await view(job));worker.wake(job,{accountRef:'local'});
  }));
  // Manual reconciliation is explicit and evidence-bound. Never guess from neighboring timestamps.
  businessRoute('replica.reconcile', 'post', '/jobs/:id/reconcile',route(async(req,res)=>{
    const job=await own(req,req.params.id);
    if(!['submission_unknown','cancel_unknown'].includes(job.status))throw fail('RECONCILIATION_NOT_REQUIRED',409);
    const provider=getProvider(req);if(provider.accountRef!==job.providerAccountRef)throw fail('PROVIDER_ACCOUNT_MISMATCH',409);
    const attempt=(await store.attempts(job.id)).find(a=>!a.predictionId);
    if(!attempt)throw fail('RECONCILIATION_NOT_REQUIRED',409);
    const prediction=await provider.get(req.body?.predictionId);
    const createdAt=Date.parse(prediction.created_at);
    if(prediction.model!==attempt.model||!prediction.input||sha256(canonicalJson(prediction.input))!==attempt.inputHash||
      !Number.isFinite(createdAt)||createdAt<attempt.createStartedAt-120000||createdAt>attempt.deadlineAt)throw fail('RECONCILIATION_EVIDENCE_REQUIRED',422);
    await store.updateAttempt({...attempt,predictionId:prediction.id,remoteStatus:prediction.status,reconciliationState:'manual_evidence_linked',createAckAt:Date.now()});
    const next=await store.update(job.id,j=>({...j,status:j.cancelRequested?'cancel_requested':'running',errorCode:null}));
    worker.wake(next,provider,{resumeOnly:true});res.json(await view(next));
  }));
  businessRoute('replica.assets', 'get', '/assets/:id/:name',route(async(req,res)=>{
    const job=await own(req,req.params.id);
    const list=[job.assets.source,job.assets.inferenceSource,job.assets.guide,job.assets.raw,...job.assets.references,...job.results.flatMap(r=>[r.raw,r.composite,...Object.values(r.compositeMasks||{})]),job.pendingRaw].filter(Boolean);
    const asset=list.find(a=>a.name===req.params.name);if(!asset)throw fail('JOB_NOT_FOUND',404);
    await assets.serve(req,res,job,asset);
  }));
  // Cleanup is local-only, explicit, and never removes unresolved remote attempts.
  router.cleanup=async()=>{for(const job of await store.list())if(!job.retainOriginals&&isFinalJob(job)&&job.expiresAt<Date.now()){
    const dependents=(await store.list()).some(j=>j.analysisJobId===job.id&&(j.retainOriginals||!isFinalJob(j)||j.expiresAt>Date.now()));
    if(!dependents){await assets.remove(job);await store.remove(job.id);}
  }};
  router.worker=worker;
  return router;
}
