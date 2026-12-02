import React, { useEffect, useState } from 'react';
import { api, send, skillPath, stamp, type FlowNode, type SkillSummary } from './api';

type Preview={active:string;version:string;confirmation:string;previous:string;content:string;affected:string[]};

function diff(before:string,after:string) {
  const a=before.split(/\r?\n/),b=after.split(/\r?\n/);
  if(a.length*b.length>1_500_000) return [
    ...a.map(line=>({line,kind:'-'})),...b.map(line=>({line,kind:'+'}))
  ];
  const width=b.length+1;
  const score=new Uint16Array((a.length+1)*width);
  for(let i=a.length-1;i>=0;i--)for(let j=b.length-1;j>=0;j--) {
    score[i*width+j]=a[i]===b[j]?1+score[(i+1)*width+j+1]:Math.max(score[(i+1)*width+j],score[i*width+j+1]);
  }
  const result:{line:string;kind:string}[]=[];
  let i=0,j=0;
  while(i<a.length||j<b.length) {
    if(i<a.length&&j<b.length&&a[i]===b[j]){result.push({line:a[i++],kind:' '});j++;}
    else if(j===b.length||i<a.length&&score[(i+1)*width+j]>=score[i*width+j+1])result.push({line:a[i++],kind:'-'});
    else result.push({line:b[j++],kind:'+'});
  }
  return result;
}
export function SkillPanel({skill,nodes,onChange,onSelect}:{
  skill:SkillSummary;nodes:FlowNode[];onChange:(next:SkillSummary)=>void;onSelect:(id:string)=>void;
}) {
  const [version,setVersion]=useState(skill.active);
  const [content,setContent]=useState<string|null>(null), [preview,setPreview]=useState<Preview|null>(null);
  const [message,setMessage]=useState(''),[busy,setBusy]=useState(false),[rollback,setRollback]=useState(false);
  const catalog=new Map(nodes.map(node=>[node.id,node]));
  useEffect(()=>{setVersion(skill.active);setContent(null);setRollback(false);},[skill.active]);
  async function perform(action:()=>Promise<void>) {
    setBusy(true);setMessage('');
    try { await action(); }
    catch(error){setMessage(error instanceof Error?error.message:'模板操作失败。');}
    finally{setBusy(false);}
  }
  const resource=skillPath+'/'+version;
  return <section className="dc-skill">
    <h3>关联 Skill</h3>
    <p>复刻生成模板 · 运行时指令</p>
    <p className="dc-hash">生效版本 {skill.active}</p>
    <p>关联节点 {nodes.filter(node=>node.skill).map(node=><React.Fragment key={node.id}><button type="button" onClick={()=>onSelect(node.id)}>{node.title}</button> </React.Fragment>)}</p>
    <label className="dc-stack">历史版本
      <select value={version} onChange={e=>{setVersion(e.target.value);setContent(null);setRollback(false);}}>
        {skill.versions.map(item=><option key={item.version} value={item.version}>{item.version.slice(0,12)} · {item.createdAt?stamp(item.createdAt):'随应用提供'}{skill.active===item.version?' · 生效':''}</option>)}
      </select>
    </label>
    <div className="dc-actions">
      <button disabled={busy} onClick={()=>void perform(async()=>setContent((await api<{content:string}>(resource)).content))}>查看原文</button>
      <a className="dc-button" href={'/api/development'+resource+'?download=1'} download>下载所选版本</a>
      {version!==skill.active&&<button disabled={busy} onClick={()=>{setPreview(null);setRollback(true);}}>准备回滚</button>}
    </div>
    {content!==null&&<pre className="dc-code">{content}</pre>}
    {rollback&&<div className="dc-confirm">
      <p>将 {version.slice(0,12)} 恢复为新任务的生效版本。</p>
      <button disabled={busy} onClick={()=>void perform(async()=>{
        onChange(await send<SkillSummary>(skillPath+'/activate',{expected:skill.active,version}));setRollback(false);setMessage('已回滚。');
      })}>确认回滚</button> <button onClick={()=>setRollback(false)}>取消</button>
    </div>}
    <label className="dc-stack">上传 TXT 模板
      <input type="file" accept=".txt,text/plain" disabled={busy} onChange={e=>{
        const file=e.target.files?.[0];
        e.target.value='';
        if(!file)return;
        setRollback(false);setPreview(null);
        void perform(async()=>{
          if(!/\.txt$/i.test(file.name)||file.size>32768)throw new Error('请选择 32 KiB 以内的 UTF-8 TXT 文件。');
          const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
          setPreview(await send<Preview>(skillPath+'/preview',{content:text}));
        });
      }}/>
    </label>
    {preview&&<div className="dc-confirm">
      <p>预览版本 {preview.version.slice(0,12)} · 影响 {preview.affected.map(id=>catalog.get(id)?.title??id).join('、')}</p>
      <pre className="dc-code dc-diff">{diff(preview.previous,preview.content).map(({line,kind},i)=><span key={i} data-kind={kind}>{kind+' '+line+'\n'}</span>)}</pre>
      <button disabled={busy||preview.active!==skill.active||preview.version===skill.active} onClick={()=>void perform(async()=>{
        onChange(await send<SkillSummary>(skillPath+'/activate',{expected:preview.active,content:preview.content,confirmation:preview.confirmation}));
        setPreview(null);setMessage('新版本已生效。');
      })}>确认替换</button> <button onClick={()=>setPreview(null)}>取消</button>
      {preview.active!==skill.active&&<p>生效版本已变化，请重新上传预览。</p>}
    </div>}
    {message&&<p role="status">{message}</p>}
    {skill.audit.length>0&&<details><summary>操作审计</summary><ul>
      {skill.audit.map((item,i)=><li key={i}>{stamp(item.at)} · {item.actor??'应用构建'} · {item.action==='rollback'?'回滚':item.action==='build'?'同步内置版本':'替换'} · {item.from.slice(0,12)} → {item.to.slice(0,12)}</li>)}
    </ul></details>}
  </section>;
}
