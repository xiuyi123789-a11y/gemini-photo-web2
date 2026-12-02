import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { businessMounts } from '../server/business-mounts.js';
import { studioViews } from '../shared/studio-views.js';
import { architecture, checkArchitecture } from '../server/development/architecture.js';

const mounts = {
  'server/app.js': '',
  'server/replication.js': businessMounts.replication,
  'server/auth.js': businessMounts.auth
};
const observed=new Map();
const endpoints=new Set();
const sources=new Map();
const root=new URL('../',import.meta.url);
const read=file=>{
  if (!sources.has(file)) sources.set(file,readFileSync(new URL(file,root),'utf8').replaceAll('\r\n','\n'));
  return sources.get(file);
};
const ids=checkArchitecture(architecture);
function mark(id,file,source,position,type,endpoint) {
  if(ids.get(id)?.entry!==type)throw new Error('Unregistered '+type+': '+id+' in '+file);
  const entries=observed.get(id)??[];
  entries.push({file,line: source.getLineAndCharacterOfPosition(position).line+1,endpoint});
  observed.set(id,entries);
}
for(const file of [...Object.keys(mounts),'server/replication-worker.js','server/text-analysis.js']) {
  const source=ts.createSourceFile(file,read(file),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  function visit(ast) {
    if(ts.isCallExpression(ast)) {
      const name=ast.expression.getText(source);
      const [id,method,route]=ast.arguments.map(arg=>ts.isStringLiteral(arg)?arg.text:null);
      if(name==='businessRoute') {
        if(!id||!['get','post'].includes(method)||!route?.startsWith('/'))throw new Error('Use one literal ID, method and path for '+file);
        if(observed.has(id))throw new Error('Duplicate API registration: '+id);
        const endpoint=method.toUpperCase()+' '+mounts[file]+route;
        if(endpoints.has(endpoint))throw new Error('Duplicate API endpoint: '+endpoint);
        endpoints.add(endpoint);
        mark(id,file,source,ast.getStart(source),'route',endpoint);
      } else if(/^(?:app|router)\.(?:get|post|put|patch|delete|all|route)$/.test(name) &&
        (file==='server/app.js'?id?.startsWith('/api/'):Object.hasOwn(mounts,file))) {
        throw new Error('Unregistered API entry in '+file+': '+ast.getText(source).split('\n')[0]);
      } else if(name==='observed' || /^trace(?:\?\.|\.)(step|point)$/.test(name)) {
        const step=name==='observed'?id:method;
        if(step)mark(step,file,source,ast.getStart(source),'step');
      }
    }
    ts.forEachChild(ast,visit);
  }
  visit(source);
}
const frontend=read('App.tsx');
const displayed=new Set([...frontend.matchAll(/currentView\s*===\s*'([^']+)'/g)].map(match=>match[1]));
if (!frontend.includes('studioViews.map(') || studioViews.some(view=>!displayed.delete(view.id)) || displayed.size) {
  throw new Error('Studio navigation does not match rendered views: '+[...displayed].join(', '));
}
const nodes=architecture.nodes.map(node=>{
  const uses=observed.get(node.id)??[];
  if (node.entry&&!uses.length)throw new Error('Missing business implementation: '+node.id);
  const references=node.references.map(ref=>{
    const source=read(ref.file);
    if(!ref.symbol)return {...ref,line:1};
    const definition=/^[\w$]+$/.test(ref.symbol)
      ?new RegExp('\\b(?:function|const|class)\\s+'+ref.symbol+'\\b').exec(source):null;
    const index=definition?.index??source.indexOf(ref.symbol);
    if(index<0)throw new Error('Unresolved source location: '+ref.file+' '+ref.symbol);
    return {...ref,line:source.slice(0,index).split('\n').length};
  });
  return {...node,references:[...uses.map(({file,line})=>({file,line})),...references],endpoints:uses.map(use=>use.endpoint).filter(Boolean)};
});
read('server/development/architecture.js');
read('server/business-mounts.js');
read('shared/studio-views.js');
read('server/replication-generation-prompt.txt');
read('shared/replication-contract.js');
const revision=createHash('sha256').update(JSON.stringify([...sources])).digest('hex');
const runtime=Object.fromEntries([...sources].filter(([file])=>/^(server|shared)\//.test(file))
  .map(([file,source])=>[file,createHash('sha256').update(source).digest('hex')]));
const index=JSON.stringify({revision,nodes,runtime,registry:JSON.stringify(architecture)});
if(process.argv.includes('--emit'))writeFileSync(new URL('dist/.architecture.json',root),index);
if(process.argv.includes('--dev')) {
  mkdirSync(new URL('.local/',root),{recursive:true});
  writeFileSync(new URL('.local/architecture-dev.json',root),index);
}
console.log('Architecture checked: '+nodes.length+' nodes, '+endpoints.size+' APIs, '+architecture.edges.length+' connections');
