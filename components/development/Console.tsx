import React, { useEffect, useRef, useState } from 'react';
import { Activity, ArrowDownLeft, ArrowLeft, ArrowUpRight, Copy, GitBranch, Search } from 'lucide-react';
import { LoginView } from '../LoginView';
import { FlowCanvas, type Viewport } from './FlowCanvas';
import { SkillPanel } from './SkillPanel';
import { api, ApiError, skillPath, sourceText, stamp, statuses, taskLabels, type Architecture, type FlowEdge, type FlowNode, type Point, type Run, type RunItem } from './api';
import './console.css';

const tabs = [
  {id:'overview',label:'总览',icon:GitBranch},
  {id:'runs',label:'实时运行追踪',icon:Activity},
  {id:'search',label:'问题搜索定位',icon:Search}
] as const;
type Tab=typeof tabs[number]['id'];
const edgeName={sequence:'执行顺序',event:'事件触发',dependency:'支撑依赖'};
const moment=(point:Point)=>statuses[point.status]??'结果未知';

export default function DevelopmentConsole() {
  const [tab,setTab]=useState<Tab>('overview');
  const [graph,setGraph]=useState<Architecture|null>(null);
  const [access,setAccess]=useState(0),[notice,setNotice]=useState('');
  const [scope,setScope]=useState<string|null>(null),[selected,setSelected]=useState<string|null>(null);
  const [focus,setFocus]=useState(0),[jump,setJump]=useState('');
  const [runs,setRuns]=useState<RunItem[]>([]),[runId,setRunId]=useState<string|null>(null),[run,setRun]=useState<Run|null>(null);
  const [lookup,setLookup]=useState(''),[query,setQuery]=useState(''),[results,setResults]=useState<{id:string;score:number}[]|null>(null);
  const [submitting,setSubmitting]=useState(false);
  const positions=useRef(new Map<string|null,Viewport>());
  const didOpen=useRef(false);
  const scopeNode=graph?.nodes.find(node=>node.id===scope);
  const details=graph?.nodes.find(node=>node.id===selected);
  const label=(id:string)=>graph?.nodes.find(node=>node.id===id)?.title??id;

  useEffect(()=>{
    let disposed=false;
    let timer:ReturnType<typeof setTimeout>;
    const session=new AbortController();
    async function read() {
      try {
        const next=await api<Architecture>('/architecture',{signal:session.signal});
        if(disposed)return;
        setGraph(previous=>previous?.revision===next.revision && previous?.skill.active===next.skill.active &&
          previous?.skill.audit.length===next.skill.audit.length?previous:next);
        setAccess(200);
        if(!didOpen.current) {
          didOpen.current=true;
          const initial=new URLSearchParams(window.location.search).get('node');
          if(initial)locate(initial,next);
        }
      } catch(error) {
        if(!disposed) {
          const status=error instanceof ApiError?error.status:500;
          setAccess(status);
          if(status===401||status===403) {
            setGraph(null);setRuns([]);setRun(null);setRunId(null);
          } else setNotice(error instanceof Error?error.message:'无法读取架构。');
        }
      }
      if(!disposed)timer=setTimeout(read,4500);
    }
    void read();
    return ()=>{disposed=true;session.abort();clearTimeout(timer);};
  },[]);
  useEffect(()=>{
    if(access!==200 || (tab!=='runs'&&!runId))return;
    let disposed=false;
    let timer:ReturnType<typeof setTimeout>;
    const session=new AbortController();
    const poll=async()=>{
      try {
        const [latest,detail]=await Promise.all([
          tab==='runs'?api<RunItem[]>('/runs',{signal:session.signal}):Promise.resolve(null),
          runId?api<Run>('/runs/'+encodeURIComponent(runId),{signal:session.signal}).catch(error=>{
            if(error instanceof ApiError&&error.status===404)return null;
            throw error;
          }):Promise.resolve(null)
        ]);
        if(disposed)return;
        if(latest)setRuns(latest);
        setRun(detail);
      } catch(error) {
        if(!disposed)setNotice(error instanceof Error?error.message:'暂时无法读取运行记录。');
      }
      if(!disposed)timer=setTimeout(poll,1800);
    };
    void poll();
    return ()=>{disposed=true;session.abort();clearTimeout(timer);};
  },[tab,runId,access]);

  useEffect(()=>{
    if(tab==='overview'&&selected&&focus)document.getElementById('development-node-details')?.scrollIntoView({behavior:'smooth',block:'nearest'});
  },[tab,selected,focus]);
  function toScope(id:string|null) { setScope(id);setSelected(null);setTab('overview'); }
  function locate(id:string,source=graph) {
    const item=source?.nodes.find(node=>node.id===id);
    if(!item)return;
    if(source.nodes.some(node=>node.parent===id))toScope(id);
    else {setScope(item.parent);setSelected(id);setTab('overview');setFocus(value=>value+1);}
  }
  function selectRun(id:string) {
    if(id===runId)return;
    setRun(null);setRunId(id);
  }
  async function copyRepair(node:FlowNode,point?:Point) {
    const links=graph.edges.filter(edge=>edge.from===node.id||edge.to===node.id);
    const text=[
      '定位量子跃迁 AI 修图工作室的局部问题。',
      '节点 '+node.title+'（'+node.id+'）',
      '当前架构 '+(graph.revision??'本地开发'),
      ...(point?[('运行 '+run?.id+' · '+moment(point)+' · '+(point.error??('HTTP '+(point.httpStatus??'未记录'))))]:[]),
      ...node.references.map(sourceText),
      ...links.map(edge=>edgeName[edge.kind]+' '+edge.from+' → '+edge.to),
      node.skill?'关联模板 '+(point?(run?.task?.skillVersion??'此任务暂无固定版本记录'):graph.skill.active):'',
      '按上述代码位置复现异常，核对触发条件及相邻依赖，实施最小修复。使用隔离测试数据和模拟模型验证。'
    ].filter(Boolean).join('\n');
    try {await navigator.clipboard.writeText(text);setNotice('已复制故障定位指令。');}
    catch {setNotice('无法访问剪贴板。');}
  }
  async function search() {
    if(!query.trim())return;
    setSubmitting(true);
    try{setResults(await api('/search?q='+encodeURIComponent(query.trim())));}
    catch(error){setNotice(error instanceof Error?error.message:'搜索失败。');}
    finally{setSubmitting(false);}
  }
  function connected(edge:FlowEdge) {
    return <li key={edge.from+edge.to+edge.kind}><button className="dc-link-button" onClick={()=>locate(edge.from)}>{label(edge.from)}</button>
      <span> → </span><button className="dc-link-button" onClick={()=>locate(edge.to)}>{label(edge.to)}</button>
      <small>{edgeName[edge.kind]}{edge.label?' · '+edge.label:''}</small>
    </li>;
  }
  function nodeActions(node:FlowNode,point?:Point) {
    const version=point?run?.task?.skillVersion:graph.skill.active;
    return <div className="dc-actions">
      <button onClick={()=>locate(node.id)}>打开架构</button>
      {node.skill&&version&&<a className="dc-button" href={'/api/development'+skillPath+'/'+version+'?download=1'} download>下载 Skill</a>}
      <button onClick={()=>void copyRepair(node,point)}><Copy size={13}/>复制 Codex 定位指令</button>
    </div>;
  }
  if(access===401)return <LoginView onLogin={()=>window.location.reload()}/>;
  if(!graph)return <div className="dc-entry"><h1>开发管理后台</h1>
    <p role="status">{access===403?'开发管理后台需要管理员账号。':notice||'正在读取已加载架构…'}</p>
    <a className="dc-button" href="/">返回业务前端 <ArrowUpRight size={15}/></a>
  </div>;

  const breadcrumb:FlowNode[]=[];
  let ancestor=scopeNode;
  while(ancestor) {
    breadcrumb.unshift(ancestor);const parent=ancestor.parent;
    ancestor=graph.nodes.find(node=>node.id===parent);
  }
  const children=graph.nodes.filter(node=>node.parent===scope);
  const local=new Set(children.map(node=>node.id));
  const related=graph.edges.filter(edge=>local.has(edge.from)||local.has(edge.to));
  const detailEdges=details?graph.edges.filter(edge=>edge.from===details.id||edge.to===details.id):[];
  const detailTrace=details?run?.events.filter(point=>point.node===details.id):null;
  const failed=run?.events.findLast(point=>point.status==='failed'&&run.events.findLast(event=>event.node===point.node)===point);
  return <div className="dc-shell">
    <aside className="dc-sidebar">
      <div className="dc-brand"><span className="dc-brand-icon"><GitBranch size={21}/></span><div>量子跃迁<small>开发管理后台</small></div></div>
      <nav aria-label="开发管理">
        {tabs.map(({id,label,icon:Icon})=><button key={id} aria-current={tab===id?'page':undefined} onClick={()=>setTab(id)}><Icon size={18}/>{label}</button>)}
      </nav>
      <div className="dc-revision">架构版本<span title={graph.revision??undefined}>{graph.revision?.slice(0,12)??'本地开发'}</span></div>
    </aside>
    <main className="dc-main">
      <header className="dc-header"><h1>{tabs.find(item=>item.id===tab).label}</h1><a className="dc-button" href="/">业务前端 <ArrowUpRight size={16}/></a></header>
      <div className="dc-content">
        {notice&&<div className="dc-notice" role="status">{notice}<button onClick={()=>setNotice('')}>关闭</button></div>}
        {tab==='overview'&&<>
          <div className="dc-level">
            <div>
              <nav className="dc-crumb" aria-label="架构层级">
                {scope&&<button title="返回上一级" aria-label="返回上一级" onClick={()=>toScope(scopeNode?.parent??null)}><ArrowLeft size={16}/></button>}
                <button onClick={()=>toScope(null)}>全局架构</button>
                {breadcrumb.map(item=><React.Fragment key={item.id}><span>/</span><button onClick={()=>toScope(item.id)}>{item.title}</button></React.Fragment>)}
              </nav>
              <h2>{scopeNode?.title??'项目业务架构'}</h2>
              {scopeNode&&<p>{scopeNode.summary}</p>}
            </div>
            <form className="dc-inline" onSubmit={e=>{e.preventDefault();const entry=graph.nodes.find(node=>node.id===jump||node.title===jump)??graph.nodes.find(node=>jump&&node.title.includes(jump));
              if(entry)locate(entry.id);else setNotice('未找到匹配节点。');}}>
              <input value={jump} onChange={e=>setJump(e.target.value)} placeholder="搜索节点名称或 ID" aria-label="搜索架构节点" list="dc-nodes"/>
              <datalist id="dc-nodes">{graph.nodes.map(node=><option key={node.id} value={node.title}>{node.id}</option>)}</datalist>
              <button type="submit">定位</button>
            </form>
          </div>
          <React.Fragment key={scope??'root'}><FlowCanvas graph={graph} parent={scope} selected={selected} focusId={focus}
            failed={failed?.node??null} positions={positions.current} onSelect={locate} onError={setNotice}/></React.Fragment>
          {details&&<section id="development-node-details" className="dc-panel dc-detail" aria-label="节点详情">
            <div className="dc-section-head"><div><h2>{details.title}</h2><code>{details.id}</code> <span>· {details.parent?label(details.parent):'全局架构'}</span></div><button onClick={()=>setSelected(null)}>关闭详情</button></div>
            <p>{details.summary}</p>
            <dl className="dc-information">
              {details.inputs&&<div><dt>输入</dt><dd>{details.inputs}</dd></div>}
              {details.outputs&&<div><dt>输出</dt><dd>{details.outputs}</dd></div>}
              {details.recovery&&<div><dt>异常与恢复</dt><dd>{details.recovery}</dd></div>}
              {details.endpoints?.length>0&&<div><dt>接口</dt><dd>{details.endpoints.map(item=><code key={item}>{item}</code>)}</dd></div>}
              <div><dt>代码定位</dt><dd>{details.references.map((ref,i)=><code key={i}>{sourceText(ref)}</code>)}</dd></div>
            </dl>
            {detailEdges.length>0&&<><h3>上下游与依赖</h3><ul className="dc-connections">{detailEdges.map(connected)}</ul></>}
            <h3>运行记录</h3>
            {detailTrace?.length?<ul>{detailTrace.map((point,i)=><li key={i}>{stamp(point.at)} · {moment(point)}{point.error?' · '+point.error:''}</li>)}</ul>:
              <p>{run?'本次运行暂无此节点的记录':'暂无运行记录'}</p>}
            <button onClick={()=>void copyRepair(details,detailTrace?.at(-1))}><Copy size={14}/>复制 Codex 定位指令</button>
            {details.skill?<React.Fragment key={details.id}><SkillPanel skill={graph.skill} nodes={graph.nodes}
              onChange={skill=>setGraph(previous=>({...previous,skill}))} onSelect={locate}/></React.Fragment>:<p>关联 Skill · 未关联</p>}
          </section>}
          {related.length>0&&<details className="dc-panel dc-relation-list" open={scope!==null||undefined}>
            <summary>本层执行关系与跨板块依赖（{related.length}）</summary><ul className="dc-connections">{related.map(connected)}</ul>
          </details>}
        </>}
        {tab==='runs'&&<div className="dc-run-grid">
          <section className="dc-panel">
            <h2>最近运行</h2>
            <form className="dc-inline" onSubmit={e=>{e.preventDefault();if(lookup.trim())selectRun(lookup.trim());}}>
              <input value={lookup} onChange={e=>setLookup(e.target.value)} placeholder="运行或任务 ID" aria-label="运行或任务 ID" required/>
              <button>查询</button>
            </form>
            {runs.length?runs.map(item=><button className="dc-run-row" key={item.id} onClick={()=>selectRun(item.id)} aria-pressed={runId===item.id}>
              <span>{label(item.last?.node)}</span><small>{stamp(item.updatedAt)} · {item.count} 条事件</small><code>{item.keys[0]??item.id}</code>
            </button>):<p>暂无运行记录</p>}
          </section>
          <section className="dc-panel">
            <h2>执行链</h2>
            {run?<><p className="dc-hash">{run.keys[0]??run.id}</p>
              {run.task&&<div className="dc-task">
                <strong>复刻{run.task.kind==='analysis'?'分析':'生成'} · {taskLabels[run.task.status]??run.task.status}</strong>
                <p>{stamp(run.task.updatedAt)}{run.task.errorCode?' · '+(graph.errors[run.task.errorCode]??run.task.errorCode):''}</p>
                {run.task.skillVersion&&<a className="dc-button" href={'/api/development'+skillPath+'/'+run.task.skillVersion+'?download=1'}>下载此任务模板 {run.task.skillVersion.slice(0,12)}</a>}
                {run.task.attempts.length>0&&<details><summary>已保存的预测尝试</summary><ul>
                  {run.task.attempts.map(attempt=><li key={attempt.number}>第 {attempt.number} 次 · {stamp(attempt.begin)}
                    {attempt.acknowledged?' · 已确认 '+stamp(attempt.acknowledged):' · 确认未知'}
                    {attempt.finished?' · 结束 '+stamp(attempt.finished):''}
                    {attempt.status?' · '+({starting:'启动中',processing:'处理中',succeeded:'成功',failed:'失败',canceled:'已取消'}[attempt.status]??attempt.status):''}
                  </li>)}
                </ul></details>}
              </div>}
              {!run.events.length&&<p>暂无详细节点事件。</p>}
              <ol className="dc-timeline">
                {run.events.map((point,i)=>{
                  const item=graph.nodes.find(node=>node.id===point.node);
                  const neighbors=graph.edges.filter(edge=>edge.from===point.node||edge.to===point.node);
                  return <li key={i} data-status={point.status}>
                    <div className="dc-section-head"><strong>{label(point.node)}</strong><span>{moment(point)}</span></div>
                    <small>{stamp(point.at)}{point.elapsedMs!=null?' · '+point.elapsedMs+' ms':''}{point.httpStatus?' · HTTP '+point.httpStatus:''}</small>
                    {point.error&&<p>{point.error} · {graph.errors[point.error]}</p>}
                    {item&&<details><summary>代码定位与上下游</summary>
                      {item.references.map((ref,index)=><code key={index}>{sourceText(ref)}</code>)}
                      {!!neighbors.length&&<ul className="dc-connections">{neighbors.map(connected)}</ul>}
                    </details>}
                    {item&&nodeActions(item,point)}
                  </li>;
                })}
              </ol>
              <details><summary>本次暂无事件的节点</summary>
                <ul>{graph.nodes.filter(node=>node.entry&&node.parent&&run.events.some(event=>graph.nodes.find(item=>item.id===event.node)?.parent===node.parent)
                  &&!run.events.some(event=>event.node===node.id)).map(node=><li key={node.id}>{node.title} · 暂无运行记录</li>)}</ul>
              </details>
            </>:<p>{runId?'暂无运行记录':'选择最近运行或输入任务 ID。'}</p>}
          </section>
        </div>}
        {tab==='search'&&<section className="dc-panel dc-search">
          <h2>描述遇到的问题</h2>
          <form className="dc-inline" onSubmit={e=>{e.preventDefault();void search();}}>
            <input value={query} onChange={e=>setQuery(e.target.value)} maxLength={200}
              placeholder="例如：复刻生成结果下载失败" aria-label="业务问题描述" required/>
            <button type="submit" disabled={submitting}><Search size={16}/>{submitting?'检索中…':'检索'}</button>
          </form>
          {results&&(!results.length?<p>未找到相关节点。</p>:<ul className="dc-results">{results.map(result=>{
            const node=graph.nodes.find(node=>node.id===result.id);
            if(!node)return null;
            return <li key={node.id}><div className="dc-section-head"><h3>{node.title}</h3><ArrowDownLeft size={15}/></div>
              <p>{node.summary}</p><code>{node.id}</code>
              {node.references.map((ref,i)=><code key={i}>{sourceText(ref)}</code>)}
              {nodeActions(node)}
            </li>;
          })}</ul>)}
        </section>}
      </div>
    </main>
  </div>;
}
