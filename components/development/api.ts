export type Source = { file:string; symbol?:string; line?:number };
export type FlowNode = {
  id:string; title:string; parent:string|null; layer:string; summary:string;
  entry?:'route'|'step'; references:Source[]; endpoints?:string[]; inputs?:string; outputs?:string;
  recovery?:string; skill?:string;
};
export type FlowEdge = { from:string; to:string; kind:'sequence'|'event'|'dependency'; label:string };
export type SkillSummary = {
  active:string;
  versions:{version:string;actor:string|null;createdAt:string|null}[];
  audit:{from:string;to:string;actor:string;action:string;at:string}[];
};
export type Architecture = {
  nodes:FlowNode[]; edges:FlowEdge[]; revision:string|null; errors:Record<string,string>; skill:SkillSummary;
};
export type Point = {
  node:string; status:string; at:number; elapsedMs:number|null; error:string|null; httpStatus:number|null;
};
export type RunItem = { id:string; keys:string[]; last:Point; count:number; createdAt:number; updatedAt:number };
export type Task = {
  id:string;kind:string;status:string;stage:string;updatedAt:number;skillVersion:string|null;errorCode:string|null;
  attempts:{number:number;begin:number;acknowledged:number|null;finished:string|null;status:string|null;version:string}[];
};
export type Run = Omit<RunItem,'last'|'count'> & { events:Point[]; task?:Task };
export const taskLabels:Record<string,string>={
  queued:'未执行',submitting:'执行中',running:'等待外部结果',postprocessing:'执行中',
  succeeded:'执行成功',completed_needs_review:'等待人工复核',failed:'执行失败',quality_failed:'质量检查失败',
  cancel_requested:'取消处理中',canceled:'已取消',submission_unknown:'提交结果未知',cancel_unknown:'取消结果未知'
};
export class ApiError extends Error {
  constructor(message:string, public status:number) { super(message); }
}
export async function api<T>(path:string, options?:RequestInit):Promise<T> {
  const response=await fetch('/api/development'+path,options);
  if(!response.ok) {
    const body=await response.json().catch(()=>null);
    throw new ApiError(body?.error||'后台请求未完成。',response.status);
  }
  return response.json();
}
export function send<T>(path:string,body:object) {
  return api<T>(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
}
export const skillPath='/skills/replication-generation';
export const statuses:Record<string,string>={
  running:'执行中',succeeded:'执行成功',failed:'执行失败',skipped:'已跳过',
  waiting:'等待外部结果',unknown:'结果未知',canceled:'已取消'
};
export function sourceText(ref:Source) {
  return ref.file+(ref.line?':'+ref.line:'')+(ref.symbol?' · '+ref.symbol:'');
}
export const stamp=(date:number|string)=>new Date(date).toLocaleString('zh-CN',{hour12:false});
