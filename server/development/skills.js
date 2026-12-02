import { createHash } from 'node:crypto';
import { GENERATION_PROMPT_TEMPLATE } from '../replication-prompts.js';

const ID='replication-generation';
export const skillId=ID;
const placeholders=['产品特征分析','待替换主体及其位置','用户补充要求'];
const digest = text => createHash('sha256').update(text).digest('hex');
export const builtinSkill = { version:digest(GENERATION_PROMPT_TEMPLATE), content:GENERATION_PROMPT_TEMPLATE };
const issue = (status,message)=>Object.assign(new Error(message),{status});
const schema = 'CREATE TABLE IF NOT EXISTS runtime_skills (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state JSONB NOT NULL)';
const suspicious = /(?:\b(?:REPLICATE_API_TOKEN|GOOGLE_API_KEY|GEMINI_API_KEY|PGPASSWORD|DATABASE_URL|POSTGRES_PASSWORD|api[-_ ]?key|access[-_ ]?token|password|secret)\s*["']?\s*[:=]|\b(?:r8_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9_-]{16,})|-----BEGIN [A-Z ]*PRIVATE KEY-----|:\/\/[^\s:/]+:[^\s@]+@)/i;

export function validateTemplate(content) {
  if(typeof content!=='string' || Buffer.byteLength(content)>32768 || !content.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]/u.test(content) ||
    /^\s*#!/m.test(content) || /<\/?(?:script|iframe|object)\b/i.test(content) || suspicious.test(content)) {
    throw issue(422,'上传必须是 32 KiB 以内的 UTF-8 纯文本模板，禁止上传脚本或凭据。');
  }
  if (content.split('\n').length>1000)throw issue(422,'模板最多包含 1000 行。');
  const keys=[...content.matchAll(/\{\{([^{}]*)\}\}/g)].map(match=>match[1]);
  if(keys.length!==placeholders.length || placeholders.some(key=>!keys.includes(key)) || /\{\{|\}\}/.test(content.replace(/\{\{[^{}]*\}\}/g,''))) {
    throw issue(422,'模板必须各保留一次三个原始输入占位符。');
  }
  return content;
}

const packaged = () => ({
  active:builtinSkill.version,mode:'packaged',
  versions:[{...builtinSkill,createdAt:null,actor:null}],
  audit:[]
});

export function createSkillStore(pool) {
  async function record() {
    const {rows}=await pool.query('SELECT revision,state FROM runtime_skills WHERE id=$1',[ID]);
    return rows[0];
  }
  function verify(state) {
    if(!state.versions.some(item=>item.version===state.active) ||
      state.versions.some(item=>typeof item.content!=='string' || digest(item.content)!==item.version) ||
      new Set(state.versions.map(item=>item.version)).size!==state.versions.length) {
      throw issue(503,'运行时模板版本与内容不一致。');
    }
    return state;
  }
  async function read() {
    for(let retry=0;retry<4;retry++) {
      const row=await record();
      if(!row)return packaged();
      const state=verify(row.state);
      const known=state.versions.some(item=>item.version===builtinSkill.version);
      const followsBuild=state.mode==='packaged'&&state.active!==builtinSkill.version;
      if(known&&!followsBuild)return state;
      if(!known)state.versions.unshift({...builtinSkill,createdAt:null,actor:null});
      if(followsBuild) {
        state.audit.unshift({from:state.active,to:builtinSkill.version,actor:null,action:'build',at:new Date().toISOString()});
        state.active=builtinSkill.version;
      }
      if(await save(state,row.revision))return state;
    }
    throw issue(409,'生效版本已变更，请重试。');
  }
  async function save(state,revision) {
    const result=await pool.query('UPDATE runtime_skills SET revision=revision+1,state=$1::jsonb WHERE id=$2 AND revision=$3',[JSON.stringify(state),ID,revision]);
    return result.rowCount===1;
  }
  async function pin() {
    const row=await record();
    if(row)return (await read()).active;
    await pool.query('INSERT INTO runtime_skills(id,revision,state) VALUES($1,0,$2::jsonb) ON CONFLICT (id) DO NOTHING',[ID,JSON.stringify(packaged())]);
    return (await read()).active;
  }
  return {
    init:()=>pool.query(schema),
    read,pin,
    async content(version) {
      const state=await read();
      const item=state.versions.find(item=>item.version===version);
      if (!item)throw issue(404,'指定模板版本不存在。');
      return item.content;
    },
    async activate({expected,version,content,actor}) {
      await pin();
      const {revision,state:stored}=await record();
      const state=verify(stored);
      if(expected!==state.active)throw issue(409,'生效版本已变更，请重新查看差异。');
      if(content!==undefined) {
        validateTemplate(content);
        version=digest(content);
        if(!state.versions.some(item=>item.version===version))state.versions.unshift({version,content,actor,createdAt:new Date().toISOString()});
      }
      if(!state.versions.some(item=>item.version===version))throw issue(404,'指定模板版本不存在。');
      if(version===state.active)return version;
      state.audit.unshift({from:state.active,to:version,actor,action:content===undefined?'rollback':'replace',at:new Date().toISOString()});
      state.active=version;
      state.mode=version===builtinSkill.version?'packaged':'override';
      if(!await save(state,revision))throw issue(409,'生效版本已变更，请重新查看差异。');
      return version;
    }
  };
}

export function createPackagedSkillStore() {
  return {
    read:async()=>packaged(),
    pin:async()=>builtinSkill.version,
    async content(version) {
      if(version!==builtinSkill.version)throw issue(404,'指定模板版本不存在。');
      return builtinSkill.content;
    }
  };
}
