export const layerNames = {
  frontend: '前端交互层', common: '公共能力层', business: '业务执行层', ai: 'AI 执行层', support: '基础支撑层'
};
const cardWidth=216;
export function svgLines(text,width) {
  const result=[];
  let line='', size=0;
  for(const character of text) {
    const length=/[\u0000-\u00ff]/.test(character)?0.66:1;
    if(size+length>width){result.push(line);line='';size=0;}
    line+=character;size+=length;
  }
  if(line)result.push(line);
  return result;
}
const pitch = 274, gap = 24, left = 32;
export function layoutFlow({nodes,edges}, parent) {
  const children = nodes.filter(node=>node.parent===parent);
  const card={width:cardWidth,height:Math.max(68,...children.map(node=>
    29+svgLines(node.title,12).length*17+svgLines(node.summary,15).length*14))};
  const ids = new Set(children.map(node=>node.id));
  const local = edges.filter(edge=>ids.has(edge.from)&&ids.has(edge.to));
  // Only execution and event edges may move a node to a later column. Dependencies
  // connect supporting lanes to the execution path without changing its ordering.
  const columns = new Map(children.map(node=>[node.id,0]));
  const causal = local.filter(edge=>edge.kind!=='dependency');
  for(let pass=0;pass<children.length-1;pass++) {
    let changed = false;
    for(const edge of causal) {
      const target = columns.get(edge.from)+1;
      if(columns.get(edge.to)<target && target<children.length) {columns.set(edge.to,target);changed=true;}
    }
    if(!changed)break;
  }
  // Spread independent branches horizontally within their causal rank.
  const byRank=new Map();
  for(const node of children) {
    const rank=columns.get(node.id);
    const layer=byRank.get(rank)??new Map();
    const group=layer.get(node.layer)??[];
    group.push(node.id);
    layer.set(node.layer,group);
    byRank.set(rank,layer);
  }
  let offset=0;
  for(const rank of [...byRank.keys()].sort((a,b)=>a-b)) {
    const groups=[...byRank.get(rank).values()];
    for(const group of groups)group.forEach((id,index)=>columns.set(id,offset+Math.floor(index/2)));
    offset+=Math.max(...groups.map(group=>Math.ceil(group.length/2)));
  }
  if(parent===null)for(const node of children)if(node.layer==='common'||node.layer==='support')columns.set(node.id,Math.max(0,offset-1));
  let y=16;
  let width=660;
  const lanes=[], positions=[];
  for(const [id,title] of Object.entries(layerNames)) {
    const members=children.filter(node=>node.layer===id);
    if(!members.length)continue;
    const rows=new Map();
    for(const node of members) {
      const col=columns.get(node.id);
      const row=rows.get(col)??0;
      rows.set(col,row+1);
      const x=left+col*pitch;
      positions.push({...node,x,y:y+53+row*(card.height+gap)});
      width=Math.max(width,x+card.width+left+26);
    }
    const height=61+Math.max(...rows.values())*(card.height+gap);
    lanes.push({ id,title,y,height });
    y+=height+12;
  }
  const placed=new Map(positions.map(node=>[node.id,node]));
  const links=local.map((edge,index)=>{
    const a=placed.get(edge.from), b=placed.get(edge.to);
    const start=[a.x+card.width,a.y+card.height/2], end=[b.x,b.y+card.height/2];
    const channel=13+(index%5)*5;
    const entry=end[0]-12-(edge.kind==='dependency'?0:(index%3)*5);
    const gutter=b.y-7-(edge.kind==='dependency'?8:(index%4)*4);
    const sameRow=start[1]===end[1] && b.x===a.x+pitch;
    const via=sameRow?[]:[[start[0]+channel,start[1]],[start[0]+channel,gutter],[entry,gutter],[entry,end[1]]];
    return {...edge,path:[start,...via,end].map(([x,y],i)=>(i?'L':'M')+x+','+y).join(' ')};
  });
  return {width,height:y+16,card,nodes:positions,edges:links,lanes};
}
