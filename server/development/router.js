import { Router, json } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { loadArchitecture } from './architecture.js';
import { UUID } from '../replication-validation.js';
import { skillId, validateTemplate } from './skills.js';

const exposed = ({versions,...state}) => ({
  ...state, versions:versions.map(({content,...metadata})=>metadata)
});
function queryParts(query) {
  const compact=query.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[\w./:-]+/gu)??[];
  return [...new Set(compact.flatMap(part=>[part,...(part.match(/^[\p{Script=Han}]+$/u)&&part.length>2?
    Array.from({length:part.length-1},(_,index)=>part.slice(index,index+2)):[])]))];
}
export function searchArchitecture(graph, trace, query) {
  const keywords=queryParts(query);
  const errorsByNode=new Map();
  for(const run of trace.list())for(const point of trace.get(run.id).events) {
    if(!point.error)continue;
    const errors=errorsByNode.get(point.node)??new Set();
    errors.add(point.error);
    errorsByNode.set(point.node,errors);
  }
  return graph.nodes.map(node=>{
    const names=[node.title,node.id,...(node.endpoints??[])].join(' ').toLowerCase();
    const codes=[...(errorsByNode.get(node.id)??[]),...(node.errorCodes??[])];
    const notes=[node.summary,node.inputs,node.outputs,node.recovery,
      ...node.references.flatMap(ref=>[ref.file,ref.symbol]),
      ...codes.flatMap(code=>[code,graph.errors[code]])].join(' ').toLowerCase();
    return { id:node.id,score:keywords.reduce((score,term)=>score+(names.includes(term)?5:0)+(notes.includes(term)?2:0),0) };
  }).filter(item=>item.score>0).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,30);
}

export function createDevelopmentRouter({trace,skills,lookupJob,adminUsers=process.env.DEV_ADMIN_USERS}) {
  const admins=new Set(String(adminUsers??'').split(',').map(value=>value.trim().toLowerCase()).filter(Boolean));
  const router=Router();
  router.use((req,res,next)=>{
    if(!req.authUser || !admins.has(req.authUser.username))return res.status(403).json({error:'开发管理后台需要管理员账号。'});
    next();
  });
  const previews=new Map();
  let graph;
  try { graph=loadArchitecture(); }
  catch {
    console.error('[Development] The loaded architecture manifest is missing or inconsistent.');
    router.use((_req,res)=>res.status(503).json({error:'架构版本不一致，请重新构建应用。'}));
    return router;
  }
  const affected=new Set(graph.nodes.filter(node=>node.skill===skillId).map(node=>node.id));
  const downstream=[...affected];
  for(let index=0;index<downstream.length;index++) {
    for(const edge of graph.edges)if(edge.from===downstream[index]&&edge.kind==='sequence'&&!affected.has(edge.to)) {
      affected.add(edge.to);downstream.push(edge.to);
    }
  }
  router.get('/architecture',async(_req,res)=>res.json({...graph,skill:exposed(await skills.read())}));
  router.get('/runs',(_req,res)=>res.json(trace.list()));
  router.get('/runs/:id',async(req,res)=>{
    const {id}=req.params;
    if (!UUID.test(id))return res.status(404).json({error:'暂无运行记录。'});
    const run=trace.get(id);
    const task=await lookupJob?.(run?.keys[0]??id);
    if(!run&&!task)return res.status(404).json({error:'暂无运行记录。'});
    res.json({...run??{id,keys:[id],events:[]},task});
  });
  router.get('/search',(req,res)=>{
    const query=typeof req.query.q==='string'?req.query.q.slice(0,200):'';
    res.json(searchArchitecture(graph,trace,query));
  });
  router.get('/skills/'+skillId,async(_req,res)=>res.json(exposed(await skills.read())));
  router.get('/skills/'+skillId+'/:version',async(req,res)=>{
    const {version}=req.params;
    if(!/^[a-f0-9]{64}$/.test(version))return res.status(400).json({error:'模板版本格式无效。'});
    const content=await skills.content(version);
    if(req.query.download==='1') {
      res.set('X-Content-Type-Options','nosniff');
      res.attachment('replication-generation-'+version+'.txt');
      return res.type('text/plain').send(content);
    }
    res.json({version,content});
  });
  router.post('/skills/'+skillId+'/preview',json({limit:'40kb'}),async(req,res)=>{
    const content=validateTemplate(req.body?.content);
    const {active}=await skills.read();
    const now=Date.now();
    for (const [key,preview] of previews)if(preview.expires<=now)previews.delete(key);
    if(previews.size>=50)previews.delete(previews.keys().next().value);
    const version=createHash('sha256').update(content).digest('hex');
    const confirmation=randomUUID();
    previews.set(confirmation,{active,version,actor:req.authUser.id,expires:now+15*60*1000});
    res.json({active,version,confirmation,previous:await skills.content(active),content,
      affected:[...affected]});
  });
  router.post('/skills/'+skillId+'/activate',json({limit:'40kb'}),async(req,res)=>{
    if(!skills.activate)return res.status(403).json({error:'模板变更需要持久化账号模式。'});
    const {expected,version,content,confirmation}=req.body??{};
    if(typeof expected!=='string' || (content===undefined && typeof version!=='string'))return res.status(400).json({error:'请先选择模板及当前版本。'});
    if(content!==undefined) {
      validateTemplate(content);
      const preview=previews.get(confirmation);
      if(!preview || preview.expires<=Date.now() || preview.actor!==req.authUser.id || preview.active!==expected ||
          preview.version!==createHash('sha256').update(content).digest('hex')) {
        return res.status(409).json({error:'请先预览当前有效版本的差异及影响范围。'});
      }
      previews.delete(confirmation);
    }
    await skills.activate({expected,version,content,actor:req.authUser.username});
    res.json(exposed(await skills.read()));
  });
  router.use((error,_req,res,_next)=>{
    const status=[400,404,409,413,422,503].includes(error.status)?error.status:500;
    const note={400:'请求格式无效。',413:'上传文件超过大小限制。',500:'后台暂时无法读取。'};
    res.status(status).json({error:note[status]??error.message});
  });
  return router;
}
