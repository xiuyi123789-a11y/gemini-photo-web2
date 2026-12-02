import { randomUUID } from 'node:crypto';
import { ERROR_MESSAGES } from '../../shared/replication-contract.js';
import { registeredNodes } from './architecture.js';

const maximumRuns = 500, maximumPoints = 240;
const safeError = code => typeof code==='string' && Object.hasOwn(ERROR_MESSAGES,code)?code:null;

export function createTrace() {
  const runs = new Map();
  const aliases = new Map();
  function get(id) { return runs.get(aliases.get(id) ?? id); }
  function begin(id = randomUUID()) {
    if (!get(id)) {
      if(runs.size===maximumRuns) {
        const oldest=[...runs].find(([,run])=>run.events.at(-1)?.status!=='waiting'&&run.events.at(-1)?.status!=='running')?.[0]??runs.keys().next().value;
        for(const alias of runs.get(oldest).keys)aliases.delete(alias);
        runs.delete(oldest);
      }
      runs.set(id,{id,createdAt:Date.now(),updatedAt:Date.now(),keys:[],events:[]});
    }
    return id;
  }
  function point(id,node,status,details={}) {
    const run = get(id);
    if (!run || !registeredNodes.has(node)) return;
    const now=Date.now();
    const previous=run.events.findLast(event=>event.node===node);
    const startedAt=previous?.startedAt ?? now;
    const elapsedMs=details.startedAt!==undefined?now-details.startedAt:
      status==='running'||status==='waiting'?null:now-startedAt;
    const record={ node,status,at:now,startedAt: details.startedAt??(status==='running'?now:startedAt),
      elapsedMs,error:safeError(details.error),httpStatus:details.httpStatus??null };
    runs.delete(run.id);
    runs.set(run.id,run);
    if(previous?.status===status && previous.error===record.error && previous.httpStatus===record.httpStatus && status==='waiting')return;
    run.updatedAt=now;
    if(run.events.length===maximumPoints)run.events.shift();
    run.events.push(record);
  }
  function link(id, jobId) {
    const run=get(id);
    if(!run || !jobId || jobId===id || get(jobId))return;
    run.keys.push(jobId);
    aliases.set(jobId,run.id);
  }
  async function step(id,node,work,{failure='failed',error=null,outcome=()=>({status:'succeeded'})}={}) {
    const startedAt=Date.now();
    point(id,node,'running',{startedAt});
    try {
      const result=await work();
      const resultStatus=outcome(result);
      point(id,node,resultStatus.status,{startedAt,error:resultStatus.error});
      return result;
    } catch(cause) {
      point(id,node,typeof failure==='function'?failure(cause):failure,{startedAt,error:error??cause?.code});
      throw cause;
    }
  }
  return {
    begin, link, point, step, get,
    list:()=>[...runs.values()].sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,80).map(({events,...run})=>({
      ...run,last:events.at(-1),count:events.length
    }))
  };
}

// Express mounts and observability share the same literal IDs checked at build.
export function bindBusinessRoutes(router, trace) {
  return (id,method,path,...handlers) => {
    if(registeredNodes.get(id)?.entry!=='route')throw new Error('Unregistered API: '+id);
    router[method](path,(req,res,next)=>{
      if(!trace)return next();
      const run=trace.begin();
      const startedAt=Date.now();
      req.developmentTrace=run;
      trace.point(run,id,'running',{startedAt});
      let error;
      const json=res.json;
      res.json=function(body) {
        error=safeError(body?.errorCode);
        return json.call(this,body);
      };
      res.once('close',()=>{
        const httpStatus=res.writableFinished?res.statusCode:null;
        trace.point(run,id,httpStatus===null?'unknown':httpStatus>=400?'failed':'succeeded',{startedAt,error,httpStatus});
      });
      next();
    },...handlers);
  };
}
