import test from 'node:test';
import assert from 'node:assert/strict';
import { newDb } from 'pg-mem';
import { checkArchitecture, architecture } from '../server/development/architecture.js';
import { layoutFlow } from '../shared/development-layout.js';
import { createSkillStore, builtinSkill, validateTemplate } from '../server/development/skills.js';
import { createTrace } from '../server/development/trace.js';

test('live registry changes reach the validated graph and layout', () => {
  const original = structuredClone(architecture);
  checkArchitecture(original);
  const flow = original.nodes.find(node => node.id === 'replica.generation');
  const next = { id: 'test.transition', parent: flow.id, title: '附加检查', layer: 'business', summary: '测试部署的步骤' };
  original.nodes.push(next);
  original.edges.push({ from: 'replica.prompt', to: next.id, kind: 'sequence' });
  checkArchitecture(original);
  const graph = layoutFlow(original, flow.id);
  assert.ok(graph.nodes.some(node => node.id === next.id));
  assert.equal(graph.edges.find(edge => edge.to === next.id).from, 'replica.prompt');
  assert.equal(new Set(graph.nodes.map(node => node.x + ',' + node.y)).size, graph.nodes.length);
  original.nodes.splice(original.nodes.indexOf(next), 1);
  assert.throws(() => checkArchitecture(original), /test.transition/);
});

test('runtime template validation, atomic activation, rollback and pinned contents', async () => {
  const pool = new (newDb().adapters.createPg().Pool)();
  const skills = createSkillStore(pool);
  await skills.init();
  const initial = await skills.pin();
  const updated = validateTemplate(builtinSkill.content + '\n独立测试版本');
  assert.throws(() => validateTemplate('#!/bin/bash\n' + builtinSkill.content));
  assert.throws(() => validateTemplate(builtinSkill.content + '\nREPLICATE_API_TOKEN=secret'));
  assert.throws(() => validateTemplate('缺少输入占位符'));
  await skills.activate({ expected: initial, content: updated, actor: 'qa' });
  const active = (await skills.read()).active;
  assert.notEqual(initial, active);
  await assert.rejects(skills.activate({ expected: initial, content: updated, actor: 'qa' }), { status: 409 });
  assert.equal(await skills.content(initial), builtinSkill.content);
  assert.equal(await skills.content(active), updated);
  await skills.activate({ expected: active, version: initial, actor: 'qa' });
  assert.equal((await skills.read()).active, initial);
  assert.equal(await skills.content(active), updated);
  await pool.end();
});

test('trace reports real node outcomes and keeps failed and unexecuted separate', async () => {
  const trace = createTrace();
  const run = trace.begin();
  await trace.step(run, 'replica.prompt', async () => 1);
  await assert.rejects(trace.step(run, 'replica.submit', async () => { throw Object.assign(new Error('secret payload'), { code: 'TOKEN_INVALID' }); }));
  assert.deepEqual(trace.get(run).events.map(point => point.status), ['running', 'succeeded', 'running', 'failed']);
  assert.equal(trace.get(run).events.at(-1).error, 'TOKEN_INVALID');
  assert.ok(!JSON.stringify(trace.get(run)).includes('secret payload'));
  assert.ok(!trace.get(run).events.some(point => point.node === 'replica.poll'));
});

test('admin HTTP workflow keeps two predictions in the same real worker job on its accepted template',async()=>{
  const { randomUUID }=await import('node:crypto');
  const { mkdtemp,mkdir,rm }=await import('node:fs/promises');
  const { join }=await import('node:path');
  const { fileURLToPath }=await import('node:url');
  const { setTimeout:pause }=await import('node:timers/promises');
  const { default:sharp }=await import('sharp');
  const { createStore }=await import('../server/database.js');
  const { hashPassword }=await import('../server/auth.js');
  const { createApp }=await import('../server/app.js');
  const { createReplicationAssets,sha256 }=await import('../server/replication-assets.js');
  const { materialIdentity,canonicalJson }=await import('../shared/replication-contract.js');

  const pool=new (newDb().adapters.createPg().Pool)();
  const db=createStore(pool);
  await db.init();
  const password='development-test-only-password';
  const hash=await hashPassword(password);
  await db.createUser('admin-qa',hash);
  await db.createUser('reviewer-qa',hash);
  const root=fileURLToPath(new URL('../.local/migration-archive/test-data/',import.meta.url));
  await mkdir(root,{recursive:true});
  const directory=await mkdtemp(join(root,'development-'));
  const bytes=await sharp({create:{width:48,height:40,channels:3,background:'white'}}).png().toBuffer();
  const image='data:image/png;base64,'+bytes.toString('base64');
  const predictions=[];
  const first=Promise.withResolvers(),release=Promise.withResolvers();
  const provider={accountRef:'fake-development',
    async create(model,{prompt}) {
      predictions.push(prompt);
      const id='development-mock-'+predictions.length;
      if(predictions.length===1){first.resolve();await release.promise;}
      return {id,model,status:predictions.length===3?'failed':'succeeded',output:'https://example.invalid/mock.png',completed_at:new Date().toISOString()};
    },
    async get(){throw new Error('No poll expected');}
  };
  const app=createApp({database:db,dataDir:directory,developmentAdmins:'admin-qa',replicationProviderFactory:()=>provider,
    replicationOptions:{assets:createReplicationAssets(directory,{download:async()=>bytes}),pollMs:2,logger:()=>{}}});
  const server=await new Promise(resolve=>{const server=app.listen(0,'127.0.0.1',()=>resolve(server));});
  const origin='http://127.0.0.1:'+server.address().port;
  const endpoint='/api/development';
  const skill='/skills/replication-generation';
  const call=(route,{body,cookie,headers={}}={})=>fetch(origin+route,{
    method:body===undefined?'GET':'POST',
    headers:{...(cookie?{cookie}:{}),...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
    body:body===undefined?undefined:JSON.stringify(body)
  });
  async function login(username) {
    const result=await call('/api/auth/login',{body:{username,password}});
    assert.equal(result.status,200);
    return result.headers.get('set-cookie').split(';')[0];
  }
  try {
    const admin=await login('admin-qa'), reviewer=await login('reviewer-qa');
    const management=(route,body)=>call(endpoint+route,{cookie:admin,body});
    assert.equal((await call(endpoint+'/architecture')).status,401);
    assert.equal((await call(endpoint+'/architecture',{cookie:reviewer,headers:{'x-user-id':'admin-qa'}})).status,403);
    assert.equal((await call(endpoint+skill+'/preview',{cookie:admin,body:{content:'invalid'},headers:{Origin:'https://example.invalid'}})).status,403);
    const initial=(await (await management('/architecture')).json()).skill.active;
    assert.equal((await management('/runs/'+'-'.repeat(36))).status,404);
    const coldSearch=await (await management('/search?q=RESULT_DOWNLOAD_INTERRUPTED')).json();
    assert.equal(coldSearch[0].id,'replica.download');
    assert.equal((await management(skill+'/../outside?download=1')).status,404);
    assert.equal((await management(skill+'/preview',{content:'x'.repeat(50000)})).status,413);
    assert.equal((await management(skill+'/preview',{content:builtinSkill.content+'\nAPI_KEY=unsafe-value'})).status,422);
    const initialAsset=await management(skill+'/'+initial+'?download=1');
    assert.equal(await initialAsset.text(),builtinSkill.content);
    assert.match(initialAsset.headers.get('content-disposition'),/attachment/);
    assert.equal(initialAsset.headers.get('x-content-type-options'),'nosniff');

    const hash=sha256(bytes);
    const inputFingerprint=sha256(canonicalJson(materialIdentity(hash,[{hash,angle:'front'}],'')));
    const body={requestId:randomUUID(),inputFingerprint,sourceImage:image,references:[{image,angle:'front'}],target:''};
    const materials=await call('/api/replication/materials',{cookie:reviewer,body});
    assert.equal(materials.status,202);
    const material=await materials.json();
    const start=async count=>{
      const response=await call('/api/replication/generation',{cookie:reviewer,body:{
        requestId:randomUUID(),inputFingerprint,analysisJobId:material.id,selectionMode:'user-brush',outputMode:'model',
        masks:[],protectMasks:[],selectedInstances:[],preserve:[],count,maskSpace:{width:48,height:40,sourceHash:material.source.sha256},
        brush:{version:1,strokes:[{tool:'paint',size:.1,points:[{x:.5,y:.5}]}]}
      }});
      assert.equal(response.status,202);
      return (await response.json()).id;
    };
    const previousJob=await start(2);
    await Promise.race([first.promise,pause(3000).then(()=>{throw new Error('First prediction was not reached');})]);
    const changed=builtinSkill.content+'\n仅测试新增规则';
    const previewResponse=await management(skill+'/preview',{content:changed});
    assert.equal(previewResponse.status,200);
    const preview=await previewResponse.json();
    assert.ok(preview.affected.includes('replica.prompt'));
    const update={expected:initial,content:changed,confirmation:preview.confirmation};
    assert.equal((await management(skill+'/activate',{...update,confirmation:null})).status,409);
    assert.equal((await management(skill+'/activate',{...update,content:changed+'\n篡改'})).status,409);
    assert.equal((await management(skill+'/activate',update)).status,200);
    const active=(await (await management('/architecture')).json()).skill.active;
    assert.equal(active,preview.version);
    release.resolve();
    await app.locals.replication.worker.idle();
    assert.equal(predictions.length,2);
    assert.equal(predictions[0],predictions[1]);
    assert.ok(!predictions[1].includes('仅测试新增规则'));
    const old=(await (await management('/runs/'+previousJob)).json());
    assert.equal(old.task.skillVersion,initial);
    assert.equal(old.task.status,'completed_needs_review');
    assert.equal(old.events.filter(point=>point.node==='replica.prompt'&&point.status==='succeeded').length,2);
    assert.ok(old.events.some(point=>point.node==='replica.composite'&&point.status==='skipped'));

    const nextJob=await start(1);
    await app.locals.replication.worker.idle();
    assert.match(predictions[2],/仅测试新增规则/);
    const failed=await (await management('/runs/'+nextJob)).json();
    assert.equal(failed.task.skillVersion,active);
    assert.equal(failed.task.status,'failed');
    assert.ok(failed.events.some(point=>point.node==='replica.poll'&&point.status==='failed'));
    assert.ok(!failed.events.some(point=>point.node==='replica.download'));
    const search=await (await management('/search?q='+encodeURIComponent('PREDICTION_FAILED 复刻模型执行失败'))).json();
    assert.ok(search.some(item=>item.id==='replica.poll'));
    assert.equal((await management(skill+'/activate',{expected:active,version:initial})).status,200);
    const final=await (await management(skill)).json();
    assert.equal(final.active,initial);
    assert.deepEqual(final.audit.map(item=>item.action),['rollback','replace']);
    assert.equal(await (await management(skill+'/'+active+'?download=1')).text(),changed);
    const hidden=await call('/.architecture.json');
    assert.ok(!((await hidden.text()).includes('replica.prompt')),'static manifest leaked');
  } finally {
    release.resolve();
    app.locals.replication.worker.stop();
    await app.locals.replication.worker.idle();
    await new Promise(resolve=>server.close(resolve));
    await pool.end();
    await rm(directory,{recursive:true,force:true});
  }
});
