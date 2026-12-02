import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Camera, Expand, Minus, Plus, ScanLine } from 'lucide-react';
import { layoutFlow, svgLines } from '../../shared/development-layout.js';
import type { Architecture } from './api';

export type Viewport={left:number;top:number;scale:number};
const base={left:0,top:0,scale:1};
const tone={frontend:'#ffffff', business:'#ffffff', support:'#f6f6f6', common:'#26282b', ai:'#e0e9ee'};

export function FlowCanvas({graph,parent,selected,focusId,failed,positions,onSelect,onError}:{
  graph:Architecture; parent:string|null; selected:string|null; focusId:number; failed:string|null;
  positions:Map<string|null,Viewport>; onSelect:(id:string)=>void; onError:(message:string)=>void;
}) {
  const diagram=useMemo(()=>layoutFlow(graph,parent),[graph.nodes,graph.edges,parent]);
  const { card }=diagram;
  const [scale,setScale]=useState(()=>positions.get(parent)?.scale??1);
  const scroll=useRef<HTMLDivElement>(null), frame=useRef<HTMLDivElement>(null), svg=useRef<SVGSVGElement>(null);
  const drag=useRef<{x:number;y:number;left:number;top:number}|null>(null);
  const token=useId().replace(/[^a-z0-9]/gi,'');
  function remember() {
    if(scroll.current)positions.set(parent,{scale,left:scroll.current.scrollLeft,top:scroll.current.scrollTop});
  }
  useLayoutEffect(()=>{
    const view=positions.get(parent)??base;
    if(scroll.current){
      scroll.current.scrollLeft=view.left;scroll.current.scrollTop=view.top;
      if(parent===null&&!positions.has(parent))fit();
    }
  },[parent]);
  useLayoutEffect(()=>{
    const position=focusId&&diagram.nodes.find(node=>node.id===selected);
    if(position&&scroll.current) {
      if(position.x*scale<scroll.current.scrollLeft || (position.x+card.width)*scale>scroll.current.scrollLeft+scroll.current.clientWidth ||
        position.y*scale<scroll.current.scrollTop || (position.y+card.height)*scale>scroll.current.scrollTop+scroll.current.clientHeight) {
        scroll.current.scrollTo({left:Math.max(0,(position.x-28)*scale),top:Math.max(0,(position.y-55)*scale),behavior:'smooth'});
      }
    }
  },[focusId,parent,selected]);

  function zoom(next:number) {
    setScale(Math.max(0.35,Math.min(2.4,Math.round(next*100)/100)));
  }
  useLayoutEffect(remember,[scale]);
  function fit() {
    if(!scroll.current)return;
    zoom(Math.min(1,(scroll.current.clientWidth-16)/diagram.width,(scroll.current.clientHeight-16)/diagram.height));
    scroll.current.scrollTo(0,0);
  }
  async function screenshot() {
    if(!svg.current)return;
    let uri:string|undefined;
    try {
      const copy=svg.current.cloneNode(true) as SVGSVGElement;
      copy.setAttribute('width',String(diagram.width));
      copy.setAttribute('height',String(diagram.height));
      uri=URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)],{type:'image/svg+xml;charset=utf-8'}));
      const image=new Image();
      image.src=uri;
      await image.decode();
      const canvas=document.createElement('canvas');
      const ratio=Math.min(2,4096/Math.max(diagram.width,diagram.height));
      canvas.width=Math.ceil(diagram.width*ratio);canvas.height=Math.ceil(diagram.height*ratio);
      const context=canvas.getContext('2d');
      if(!context)throw new Error();
      context.drawImage(image,0,0,canvas.width,canvas.height);
      const png=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/png'));
      if(!png)throw new Error();
      const link=document.createElement('a');
      link.href=URL.createObjectURL(png);
      link.download='架构-'+(parent??'全局')+'.png';
      link.click();
      window.setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    } catch { onError('截图导出失败。'); }
    finally { if(uri)URL.revokeObjectURL(uri); }
  }
  const kinds=[
    {id:'sequence',label:'执行顺序',color:'#68727d',dash:undefined},
    {id:'event',label:'事件触发',color:'#567388',dash:'8 4'},
    {id:'dependency',label:'支撑依赖',color:'#74777e',dash:'2 5'}
  ];
  return <div ref={frame} className="dc-frame">
    <div className="dc-tools">
      <div className="dc-legend">{kinds.map(kind=><span key={kind.id}><i data-kind={kind.id}/>{kind.label}</span>)}</div>
      <div className="dc-zooms">
        <button title="缩小" aria-label="缩小" onClick={()=>zoom(scale-0.15)}><Minus size={16}/></button>
        <span>{Math.round(scale*100)}%</span>
        <button title="放大" aria-label="放大" onClick={()=>zoom(scale+0.15)}><Plus size={16}/></button>
        <button title="适应画布" aria-label="适应画布" onClick={fit}><ScanLine size={16}/></button>
        <button title="全屏" aria-label="切换全屏" onClick={()=>void (document.fullscreenElement?document.exitFullscreen():frame.current?.requestFullscreen())?.catch(()=>onError('此浏览器无法全屏。'))}><Expand size={16}/></button>
        <button title="下载截图" aria-label="下载截图" onClick={screenshot}><Camera size={16}/></button>
      </div>
    </div>
    <div ref={scroll} className="dc-scroll" onScroll={remember}
      onPointerDown={event=>{
        if(event.button!==0 || (event.target as Element).closest('[role="button"]'))return;
        drag.current={x:event.clientX,y:event.clientY,left:event.currentTarget.scrollLeft,top:event.currentTarget.scrollTop};
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event=>{
        if(!drag.current)return;
        event.currentTarget.scrollLeft=drag.current.left+drag.current.x-event.clientX;
        event.currentTarget.scrollTop=drag.current.top+drag.current.y-event.clientY;
      }} onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}}>
      <svg ref={svg} width={diagram.width*scale} height={diagram.height*scale} viewBox={'0 0 '+diagram.width+' '+diagram.height}
        xmlns="http://www.w3.org/2000/svg" fontFamily="system-ui, sans-serif" aria-label="业务逻辑架构图">
        <defs>
          {kinds.map(kind=><marker key={kind.id} id={token+kind.id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L10 5 L0 10 Z" fill={kind.color}/></marker>)}
        </defs>
        <rect width={diagram.width} height={diagram.height} fill="#f7f8f9"/>
        {diagram.lanes.map(lane=><g key={lane.id}>
          <rect x="12" y={lane.y} width={diagram.width-24} height={lane.height} rx="10" fill={lane.id==='ai'?'#ecf2f5':'#eef0f2'}/>
          <text x="30" y={lane.y+25} fontSize="14" fontWeight="700" fill="#454b55">{lane.title}</text>
        </g>)}
        {diagram.edges.map(edge=>{
          const kind=kinds.find(item=>item.id===edge.kind);
          return <path key={edge.from+'-'+edge.to+'-'+edge.kind} fill="none" stroke={kind.color} strokeWidth="1.65" strokeDasharray={kind.dash}
            d={edge.path} markerEnd={'url(#'+token+kind.id+')'}><title>{kind.label+(edge.label?' · '+edge.label:'')}</title></path>;
        })}
        {diagram.nodes.map(node=>{
          const hasChildren=graph.nodes.some(item=>item.parent===node.id);
          const error=failed===node.id;
          const titleLines=svgLines(node.title,12);
          const ink=error||node.layer==='common'?'#fff':'#23282e';
          return <g key={node.id} role="button" tabIndex={0} aria-label={node.title+(hasChildren?'，打开子流程':'，查看详情')}
            onClick={()=>onSelect(node.id)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();onSelect(node.id);}}} style={{cursor:'pointer'}}>
            <title>{node.title+' · '+node.summary}</title>
            <rect x={node.x} y={node.y} width={card.width} height={card.height} rx="9"
              fill={error?'#a52f37':tone[node.layer]} stroke={selected===node.id?'#275372':'#adb3b9'} strokeWidth={selected===node.id?3:1}/>
            {titleLines.map((line,i)=><text key={i} x={node.x+13} y={node.y+23+i*17} fill={ink} fontSize="14" fontWeight="750">{line}</text>)}
            {svgLines(node.summary,15).map((line,i)=><text key={i} x={node.x+13} y={node.y+30+titleLines.length*17+i*14} fill={ink} opacity=".83" fontSize="12">{line}</text>)}
            <text x={node.x+card.width-13} y={node.y+23} textAnchor="end" fill={ink} fontSize="15">{hasChildren?'›':'↗'}</text>
          </g>;
        })}
      </svg>
    </div>
  </div>;
}
