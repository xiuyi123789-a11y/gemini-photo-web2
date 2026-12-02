import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { studioViews } from '../../shared/studio-views.js';
import { ERROR_MESSAGES } from '../../shared/replication-contract.js';

const business = 'business', frontend = 'frontend', ai = 'ai', common = 'common', support = 'support';
const ref = (file, symbol) => ({ file, symbol });
const app = symbol => ref('server/app.js', symbol);
const replica = symbol => ref('server/replication.js', symbol);
const worker = symbol => ref('server/replication-worker.js', symbol);
const node = (id, parent, layer, title, summary, references = [], details = {}) =>
  ({ id, parent, layer, title, summary, references, ...details });
const route = (id, parent, layer, title, summary, options = {}) =>
  node(id, parent, layer, title, summary, options.references, { ...options, entry: 'route' });
const step = (id, parent, layer, title, summary, references, options = {}) =>
  node(id, parent, layer, title, summary, references, { ...options, entry: 'step' });
const flow = (id, parent, layer, title, summary) => node(id, parent, layer, title, summary);

const summaries = {
  home: '工作台画布、任务对话和快捷处理',
  analyze: '图片解析与提示词提取',
  generate: '理解需求、调用模型并取回作品',
  retouch: '修图、局部修改和放大',
  replicate: '素材、可选分析、生成及复核',
  knowledge: '风格灵感和用户收藏'
};
const studio = studioViews.map(({id, label, file}) => node(id, null, frontend, label, summaries[id], [ref(file)]));
const ui = parent => node(parent + '.ui', parent, frontend, studio.find(view => view.id === parent).title + '操作',
  summaries[parent], studio.find(view => view.id === parent).references);
const local = (id,parent,title,summary,file,symbol) => node(id,parent,frontend,title,summary,[ref(file,symbol)]);
const homeFile='components/HomeView.tsx';
const knowledgeService='services/knowledgeBaseService.ts';
const textAnalyzer = ref('server/text-analysis.js', 'createTextAnalyzer');
const provider = ref('server/replication-provider.js', 'createReplicationProvider');
const store = ref('server/replication-store.js', 'createPgReplicationStore');

const errorCodes = {
  'analyze.image':['INPUT_INVALID','TOKEN_INVALID'],
  'analyze.sd':['INPUT_INVALID','ANALYSIS_SCHEMA_INVALID'],
  'text.submit':['TOKEN_INVALID','BALANCE_REQUIRED','PROVIDER_REJECTED','SUBMISSION_UNKNOWN'],
  'text.wait':['PREDICTION_TIMEOUT','PREDICTION_FAILED','OUTPUT_INVALID'],
  'replica.reserve':['IDEMPOTENCY_CONFLICT','INPUT_FINGERPRINT_MISMATCH'],
  'replica.close':['REQUEST_CLOSED'],
  'replica.materials':['ASSET_PREPARATION_FAILED','ANIMATED_IMAGE_UNSUPPORTED','INPUT_FINGERPRINT_MISMATCH'],
  'replica.analysis.output':['ANALYSIS_SCHEMA_INVALID'],
  'replica.generate':['TARGET_SELECTION_REQUIRED','ANALYSIS_STALE','FEATURE_DISABLED','REQUEST_PROCESSING','OUTPUT_OPTION_DISABLED'],
  'replica.prepare':['INPUT_PREPARATION_FAILED','PRE_SUBMISSION_INTERRUPTED'],
  'replica.prompt':['INPUT_PREPARATION_FAILED'],
  'replica.submit':['TOKEN_INVALID','BALANCE_REQUIRED','PROVIDER_REJECTED','SUBMISSION_UNKNOWN'],
  'replica.poll':['PREDICTION_FAILED','MODEL_UNAVAILABLE','PREDICTION_TIMEOUT','CANCEL_UNKNOWN','PROVIDER_UNREACHABLE','PREDICTION_MODEL_MISMATCH'],
  'replica.download':['RESULT_DOWNLOAD_INTERRUPTED','OUTPUT_INVALID'],
  'replica.composite':['QUALITY_FAILED','COMPOSITION_FAILED','SEGMENTATION_UNAVAILABLE','SEGMENTATION_TIMEOUT','CONTOUR_UNCERTAIN'],
  'replica.resume':['PROVIDER_ACCOUNT_MISMATCH','CREDENTIAL_REQUIRED','TASK_BUSY'],
};
const nodes = [
  ...studio,
  flow('accounts', null, common, '访问与会话', '登录、会话校验及退出'),
  flow('storage', null, support, '数据与交付', '健康检查、媒体与问题笔记'),
  ...studio.map(view => ui(view.id)),
  flow('home.canvas','home',frontend,'工作台画布','素材、图层、历史与导出'),
  local('home.import','home.canvas','导入素材','把文件放入画布并加入可用素材',homeFile,'importAssets'),
  local('home.layers','home.canvas','管理图层','调整选中图层的层级、可见性与透明度',homeFile,'moveLayerToIndex'),
  local('home.history','home.canvas','保存和恢复编辑','提交画布快照，支持撤销、重做与持久化',homeFile,'flushPresentToStorage'),
  local('home.export','home.canvas','下载选中图片','从画布选择并下载结果',homeFile,'handleDownloadSelection'),
  local('home.outpaint','home','准备扩图蒙版','按画布范围构造原始图和扩图遮罩',homeFile,'buildOutpaintInputs'),
  local('analyze.collect','analyze','收藏分析结果','送入知识库并保留相关图像', 'components/AnalysisView.tsx','handleSaveToKB'),
  local('generate.refs','generate','分析参考图','收集参考图片并逐张取得用于生成的分析','components/GenerationView.tsx','handleAnalyzeReferences'),
  local('generate.batch','generate','取得批量生成结果','按提示条目选择输入并更新该条目的图片','components/GenerationView.tsx','handleGenerate'),
  local('edit.learn','retouch','分析修图需求','依据源图准备分析并保存学习条目','components/SmartRetouchView.tsx','handleAnalyze'),
  local('knowledge.analyze','knowledge','分析导入图片','解析素材并整理知识库条目','components/KnowledgeBaseView.tsx','handleFileAnalyze'),
  local('knowledge.trash','knowledge','维护回收站','软删除选中条目、恢复或彻底删除','components/KnowledgeBaseView.tsx','handleBatchRestore'),
  local('replica.paint','replica.generation','确认涂抹范围','以场景原图坐标记录用户涂抹','components/ImageReplicationView.tsx','beginBrush'),
  local('replica.draft','replica.intake','恢复本地素材草稿','按用户从 IndexedDB 恢复未提交素材','services/replicationDraft.ts','loadReplicationDraft'),
  local('replica.export','replica.review','下载复刻图片','按选中的结果地址发起浏览器下载','components/ImageReplicationView.tsx','function download'),
  route('accounts.me', 'accounts', common, '读取会话', '有数据库时按会话 Cookie 读取账号', { outputs: '账号模式与当前用户' }),
  route('accounts.login', 'accounts', common, '验证登录', '校验账号密码、限制尝试并签发会话', { inputs: '用户名和密码', outputs: '会话 Cookie' }),
  route('accounts.logout', 'accounts', common, '退出登录', '删除服务端会话并清除 Cookie'),
  node('accounts.guard', 'accounts', common, '认证业务请求', '按运行模式验证会话，账号模式从会话取得身份', [ref('server/auth.js', 'authenticate')]),
  route('home.chat', 'home', ai, '工作台任务对话', '合并对话与显式设置，返回澄清或执行结果', { references: [textAnalyzer] }),
  route('analyze.image', 'analyze', ai, '解析图片', '规范化上传图，调用文本模型并整理分析', { inputs: '上传图片、可选提示词', outputs: '中文分析', references: [textAnalyzer] }),
  route('analyze.sd', 'analyze', ai, '提取生图提示词', '基于上传图提取结构化 Stable Diffusion 提示词', { references: [textAnalyzer] }),
  route('generate.merge', 'generate', ai, '整合生成理解', '把用户补充和已有理解合成为提示词', { references: [textAnalyzer] }),
  route('generate.submit', 'generate', business, '生成请求', '校验请求，选择模型并保存生成图片', { inputs: '模型标识及生成参数', outputs: '受控图片地址' }),
  route('edit.retouch', 'retouch', business, '修图请求', '按模型准备原图、文字与可选遮罩并保存结果', { inputs: '源图、模型、编辑指令和可选遮罩', outputs: '受控图片地址' }),
  route('edit.upscale', 'retouch', ai, '同步放大', '解析参数，运行放大模型并保存结果'),
  route('edit.start', 'retouch', business, '启动异步放大', '创建任务，返回任务 ID 后继续执行'),
  step('edit.background', 'retouch', ai, '执行放大任务', '运行放大模型，保存结果或记录失败', [app('UPSCALE_JOBS')]),
  route('edit.result', 'retouch', business, '读取放大任务结果', '按任务归属返回当前状态'),
  step('text.submit','storage',ai,'提交文本分析模型','根据输入建立一次预测，保留供应商确认',[textAnalyzer]),
  step('text.wait','storage',ai,'取得文本预测结果','查询已有预测，检查终态与非空文本',[textAnalyzer],{recovery:'失败后返回明确错误和已知预测标识'}),
  step('image.predict', 'storage', ai, '提交并轮询图像模型', '解析模型版本、发起预测并查询结果', [app('runReplicatePrediction')]),
  step('image.save', 'storage', support, '保存模型返回图片', '读取模型产物并保存到用户媒体目录', [app('saveReplicateOutput')]),
  route('knowledge.get', 'knowledge', business, '读取用户知识库', '从 PostgreSQL 或旧版文件读取知识库', { references:[ref(knowledgeService,'getKnowledgeBase')] }),
  route('knowledge.save', 'knowledge', business, '保存知识库', '归档内嵌图片并持久化条目', { references:[ref(knowledgeService,'saveKnowledgeBase')] }),
  route('storage.health', 'storage', support, '服务健康检查', '查询数据库是否可用'),
  route('storage.media', 'storage', support, '授权媒体读取', '校验归属，处理缓存与衍生图', { references: [ref('server/image-delivery.js')] }),
  route('storage.error.read', 'storage', support, '读取问题笔记', '读取当前用户的笔记'),
  route('storage.error.write', 'storage', support, '新增问题笔记', '保存问题、解决内容与标签'),
  node('storage.db', 'storage', support, '数据存储', '账号、会话、知识库、复刻任务与尝试记录', [ref('server/database.js', 'createStore'), store]),
  flow('replica.intake', 'replicate', business, '复刻接收与分析', '能力、接收回执、素材及可选分析'),
  flow('replica.generation', 'replicate', ai, '图像复刻生成', '涂抹确认、固定模板、预测与交付'),
  flow('replica.review', 'replicate', business, '任务恢复与复核', '查询、幂等恢复、取消、修订及复核'),
  route('replica.capabilities', 'replica.intake', common, '读取功能能力', '获取启用状态、可用模型与素材限制'),
  route('replica.connect', 'replica.intake', common, '检查供应商连接', '查询现有模型配置可用性'),
  route('replica.reserve', 'replica.intake', business, '登记请求回执', '按用户、请求 ID 与输入指纹防止重复接收', { references: [store] }),
  route('replica.receipt', 'replica.intake', business, '查询接收回执', '检查接收阶段和已绑定任务'),
  route('replica.close', 'replica.intake', business, '关闭接收回执', '封锁请求，阻止迟到请求继续发起预测'),
  route('replica.materials', 'replica.intake', business, '保存复刻素材', '规范化场景图与产品参考图并建立素材记录'),
  route('replica.analysis', 'replica.intake', business, '启动可选产品分析', '校验素材，创建异步分析任务', { inputs: '场景图、产品参考图、请求 ID' }),
  step('replica.analysis.output', 'replica.intake', business, '解析视觉证据', '验证参考图覆盖和目标结构，保留可用分析', [ref('server/replication-prompts.js', 'usableProductAnalysis')]),
  route('replica.generate', 'replica.generation', business, '接收复刻生成', '校验原图坐标、涂抹和请求身份，生成区域指引', { inputs: '素材任务 ID、图像指纹、涂抹及生成配置', outputs: '持久化任务与接收回执', references: [ref('server/replication-validation.js', 'validateGenerationInput')] }),
  step('replica.prepare', 'replica.generation', business, '准备预测输入', '读取已保存素材，组装分析或生成模型的入参', [worker('inputFor')]),
  step('replica.prompt', 'replica.generation', business, '应用复刻生成模板', '使用任务固定版本填入分析、替换范围和补充要求',
    [ref('server/replication-prompts.js', 'generationPrompt'), ref('server/replication-generation-prompt.txt')], { skill: 'replication-generation', outputs: '模型提示词' }),
  step('replica.submit', 'replica.generation', ai, '提交单次预测', '尝试记录持久化后发送创建请求并保存预测 ID', [provider, store], { recovery: '确认丢失时保留未知状态，恢复时不重复创建预测' }),
  step('replica.poll', 'replica.generation', ai, '等待供应商结果', '依据预测 ID 查询状态；达到期限后尝试取消', [provider]),
  step('replica.download', 'replica.generation', support, '保存原始预测图', '校验产物并持久化原始图', [ref('server/replication-assets.js')]),
  step('replica.deliver', 'replica.generation', business, '返回模型整图', '完整呈现供应商结果并标记待人工复核', [worker('model-output')]),
  step('replica.composite', 'replica.generation', business, '本地合成与质量判断', '高级输出或本地重组时依据涂抹与视觉结果合成', [ref('server/replication-composite.js', 'compositeReplicationImage')]),
  route('replica.workbench', 'replica.review', business, '恢复工作台', '加载用户素材与可继续的复刻任务'),
  route('replica.active', 'replica.review', business, '列出进行中任务', '读取指定条件下的活动任务'),
  route('replica.by-request', 'replica.review', business, '按请求恢复任务', '用原始请求 ID 找回任务'),
  route('replica.read', 'replica.review', business, '读取复刻任务', '返回实际阶段、产物及已有预测状态'),
  route('replica.legacy.read', 'replica.review', business, '兼容任务读取', '旧版路径读取同一任务'),
  route('replica.resume', 'replica.review', business, '继续已有任务', '检查租约与供应商账号，只恢复已创建的预测'),
  route('replica.cancel', 'replica.review', business, '取消任务', '设置取消状态，尝试停止已有预测'),
  route('replica.legacy.cancel', 'replica.review', business, '兼容任务取消', '旧版路径请求同一取消操作'),
  route('replica.revision', 'replica.review', business, '调整分析修订', '保存受支持的分析修订'),
  route('replica.review.result', 'replica.review', business, '人工复核产物', '根据人工决定保存质量状态'),
  route('replica.recompose', 'replica.review', business, '本地重组', '复用原始预测图创建独立任务并进行本地合成'),
  route('replica.reconcile', 'replica.review', business, '确认未知预测', '要求证据一致后关联预测并恢复'),
  route('replica.assets', 'replica.review', support, '读取复刻产物', '校验归属后交付素材或结果'),
];

const edge = (from,to,kind='sequence',label='') => ({from,to,kind,label});
const sequence = (...ids) => ids.slice(1).map((id,index)=>edge(ids[index],id));
const trigger = (from,to,label) => edge(from,to,'event',label);
const depends = (from,to,label) => edge(from,to,'dependency',label);
const edges = [
  ...studio.map(({id}) => depends(id,'accounts','会话访问')),
  trigger('home','generate','任务生成'), trigger('home','retouch','画布改图或放大'),
  depends('home','storage','图像交付'), depends('generate','storage','图像交付'),
  depends('retouch','storage','图像交付'), depends('replicate','storage','历史与媒体'),
  depends('knowledge','storage','条目与图片'),
  ...sequence('accounts.login','accounts.me','accounts.guard'), trigger('accounts.me','accounts.logout','退出操作'),
  trigger('home.ui','home.canvas','打开工作台画布'),
  ...sequence('home.import','home.layers','home.history'), trigger('home.layers','home.export','选择后下载'),
  trigger('home.ui','home.outpaint','AI 扩图'), trigger('home.outpaint','edit.retouch','原图 + 遮罩'),
  trigger('analyze.image','analyze.collect','收藏分析'), trigger('analyze.collect','knowledge.save','持久化条目'),
  trigger('generate.ui','generate.refs','上传参考图'), trigger('generate.refs','analyze.image','解析参考'),
  trigger('generate.ui','generate.batch','按提示发起'), trigger('generate.batch','generate.submit','提交生成'),
  trigger('retouch.ui','edit.learn','学习原图'), trigger('edit.learn','analyze.image','请求解析'),
  trigger('knowledge.ui','knowledge.analyze','导入分析'), trigger('knowledge.analyze','analyze.image','分析素材'),
  trigger('knowledge.analyze','knowledge.save','保存条目'), trigger('knowledge.ui','knowledge.trash','管理选中条目'),
  trigger('knowledge.trash','knowledge.save','写回条目'),
  trigger('replica.draft','replica.materials','草稿确认上传'), trigger('replica.paint','replica.generate','确认生成'),
  trigger('replica.assets','replica.export','已选复刻结果'),
  trigger('home.ui','home.chat','发送对话'), trigger('home.ui','generate.ui','工作台生成'), trigger('home.ui','retouch.ui','画布编辑'),
  trigger('analyze.ui','analyze.image','解析图片'), trigger('analyze.ui','analyze.sd','提取提示词'),
  trigger('generate.ui','generate.merge','调整理解'), trigger('generate.ui','generate.submit','执行生成'),
  trigger('retouch.ui','edit.retouch','修图'), trigger('retouch.ui','edit.upscale','同步放大'),
  trigger('retouch.ui','edit.start','异步放大'), trigger('edit.start','edit.background','任务已受理'),
  trigger('edit.start','edit.result','按任务 ID 查询'),
  ...sequence('text.submit','text.wait'),
  ...['home.chat','analyze.image','analyze.sd','generate.merge'].map(id=>depends(id,'text.submit','调用文本模型')),
  ...['generate.submit','edit.retouch'].flatMap(id=>[depends(id,'image.predict','模型调用'),depends(id,'image.save','保存结果')]),
  ...['edit.upscale','edit.background'].map(id=>depends(id,'image.save','保存结果')),
  trigger('knowledge.ui','knowledge.get','加载'), trigger('knowledge.ui','knowledge.save','修改收藏'),
  depends('knowledge.get','storage.db','存储'), depends('knowledge.save','storage.db','存储'),
  ...['storage.health','storage.error.read','storage.error.write'].map(id=>depends(id,'storage.db')),
  trigger('replicate.ui','replica.intake','上传或可选分析'), trigger('replicate.ui','replica.generation','提交涂抹'),
  trigger('replicate.ui','replica.review','恢复、查看与复核'),
  edge('replica.intake','replica.generation','sequence','素材就绪'), edge('replica.generation','replica.review','sequence','读取状态与产物'),
  ...sequence('replica.reserve','replica.materials'), edge('replica.reserve','replica.analysis','sequence','用户选择分析'),
  trigger('replica.reserve','replica.receipt','查询回执'), trigger('replica.receipt','replica.close','关闭未完成接收'),
  trigger('replica.analysis','replica.prepare','分析任务受理'), edge('replica.poll','replica.analysis.output','sequence','分析预测成功'),
  ...sequence('replica.generate','replica.prepare','replica.prompt','replica.submit','replica.poll','replica.download'),
  edge('replica.prepare','replica.submit','sequence','分析任务无需生成模板'),
  edge('replica.download','replica.deliver','sequence','整图输出'), edge('replica.download','replica.composite','sequence','高级输出'),
  trigger('replica.workbench','replica.read','打开任务'), trigger('replica.active','replica.read','打开活动任务'),
  trigger('replica.by-request','replica.read','恢复原始请求'),
  ...['replica.resume','replica.cancel','replica.revision','replica.review.result','replica.recompose','replica.reconcile','replica.assets'].map(id=>trigger('replica.read',id)),
  trigger('replica.recompose','replica.composite','复用原始预测图'),
  trigger('replica.resume','replica.poll','已确认预测'), trigger('replica.reconcile','replica.poll','关联预测'),
  depends('replica.generate','storage.db','回执、任务及租约'),
];
export const architecture = { nodes:nodes.map(item=>errorCodes[item.id]?{...item,errorCodes:errorCodes[item.id]}:item), edges };
const nodeId = /^[a-z][a-z0-9.-]*$/;
export function checkArchitecture({nodes,edges}) {
  const ids = new Map();
  for (const item of nodes) {
    if (!nodeId.test(item.id) || ids.has(item.id) || ![frontend,common,business,ai,support].includes(item.layer) || !item.title || !item.summary) {
      throw new Error('Invalid or duplicate architecture node: '+item.id);
    }
    if (item.skill && item.skill !== 'replication-generation') throw new Error('Unknown skill: '+item.skill);
    for(const code of item.errorCodes??[])if(!Object.hasOwn(ERROR_MESSAGES,code))throw new Error('Unresolved error code: '+code);
    ids.set(item.id,item);
  }
  for(const item of nodes) {
    const seen = new Set([item.id]);
    let parent = item.parent;
    while(parent !== null) {
      if(!ids.has(parent) || seen.has(parent)) throw new Error('Invalid architecture parent: '+parent);
      seen.add(parent);
      parent=ids.get(parent).parent;
    }
  }
  const keys = new Set();
  for(const {from,to,kind} of edges) {
    const key = [from,to,kind].join(':');
    if (!ids.has(from) || !ids.has(to) || from===to || keys.has(key) || !['sequence','event','dependency'].includes(kind)) {
      throw new Error('Invalid architecture connection: '+key);
    }
    keys.add(key);
  }
  for (const parent of [null,...new Set(nodes.map(n=>n.parent).filter(Boolean))]) {
    const children = new Set(nodes.filter(n=>n.parent===parent).map(n=>n.id));
    const inbound = new Map([...children].map(id=>[id,0]));
    const connections = edges.filter(e=>e.kind==='sequence' && children.has(e.from) && children.has(e.to));
    for (const e of connections) inbound.set(e.to,inbound.get(e.to)+1);
    const ready = [...children].filter(id=>inbound.get(id)===0);
    for (let index=0;index<ready.length;index++) {
      for(const e of connections.filter(e=>e.from===ready[index])) {
        inbound.set(e.to,inbound.get(e.to)-1);
        if(inbound.get(e.to)===0)ready.push(e.to);
      }
    }
    if(ready.length!==children.size)throw new Error('Circular execution sequence: '+(parent??'root'));
  }
  return ids;
}
export const registeredNodes = checkArchitecture(architecture);
for(const id of Object.keys(errorCodes))if(!registeredNodes.has(id))throw new Error('Unresolved diagnostic node: '+id);

// The server checks that the built client manifest describes its loaded registry.
export function loadArchitecture() {
  const options=process.env.NODE_ENV==='production'?['../../dist/.architecture.json']:['../../.local/architecture-dev.json','../../dist/.architecture.json'];
  for(const path of options)try {
    const built = JSON.parse(readFileSync(new URL(path,import.meta.url),'utf8'));
    if (built.registry !== JSON.stringify(architecture)) throw new Error('Architecture manifest version mismatch');
    for (const [file,hash] of Object.entries(built.runtime)) {
      const source=readFileSync(new URL('../../'+file,import.meta.url),'utf8').replaceAll('\r\n','\n');
      if(createHash('sha256').update(source).digest('hex')!==hash)throw new Error('Architecture source version mismatch');
    }
    return { ...architecture, nodes:built.nodes, revision:built.revision, errors:ERROR_MESSAGES };
  } catch (error) {
    if(error.code!=='ENOENT' || process.env.NODE_ENV==='production') throw error;
  }
  return { ...architecture, revision:null, errors:ERROR_MESSAGES };
}
