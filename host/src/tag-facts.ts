import type { DatabaseSync } from 'node:sqlite';
type DB = DatabaseSync;
export function initFacts(d:DB) {
  d.exec(`CREATE TABLE IF NOT EXISTS tag_facts(
    id INTEGER PRIMARY KEY AUTOINCREMENT, term TEXT NOT NULL, text TEXT NOT NULL, event TEXT NOT NULL,
    author TEXT NOT NULL, replaces INTEGER UNIQUE, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS fact_term ON tag_facts(term,id);
    CREATE TABLE IF NOT EXISTS fact_sources(
      fact INTEGER NOT NULL, message TEXT NOT NULL, quote TEXT NOT NULL, PRIMARY KEY(fact,message,quote));
    CREATE INDEX IF NOT EXISTS fact_message ON fact_sources(message);`);
  if(d.prepare("SELECT 1 FROM sqlite_master WHERE name='messages'").get())d.exec(`
    CREATE TRIGGER IF NOT EXISTS remove_fact_source AFTER DELETE ON messages BEGIN
      UPDATE tag_facts SET replaces=NULL WHERE replaces IN (SELECT fact FROM fact_sources WHERE message=OLD.id
        AND NOT EXISTS(SELECT 1 FROM fact_sources b WHERE b.fact=fact_sources.fact AND b.message<>OLD.id));
      DELETE FROM tag_facts WHERE id IN (SELECT fact FROM fact_sources WHERE message=OLD.id
        AND NOT EXISTS(SELECT 1 FROM fact_sources b WHERE b.fact=fact_sources.fact AND b.message<>OLD.id));
      DELETE FROM fact_sources WHERE message=OLD.id;
    END;`);
}
export const correction = /修正|更正|改为|改成|改一下|修改|纠正|记错|说错|记住|更新|冲突|矛盾|并非|其实是|不是.{0,48}而是|合并|correct\b|replace\b/i;
const visible = ` FROM tag_facts f JOIN fact_sources e ON e.fact=f.id JOIN messages m ON m.id=e.message
  JOIN sessions s ON s.id=m.session_id LEFT JOIN sessions a ON a.id=s.archive_parent
  WHERE f.term=? AND m.role='user' AND coalesce(a.searchable,s.searchable)=1 AND instr(m.content,e.quote)>0`;
export function readFacts(d:DB,term:string,history=false) {
  if(!d.prepare("SELECT 1 FROM sqlite_master WHERE name='tag_facts'").get())return [];
  const rows=d.prepare(`SELECT f.id,f.text,f.event,f.author,f.replaces,e.message,e.quote,m.at`+visible+
    ' ORDER BY f.id DESC,m.at DESC,e.message').all(term) as
    {id:number;text:string;event:string;author:string;replaces:number|null;message:string;quote:string;at:number}[];
  const hidden=new Set(rows.map(r=>r.replaces));
  const grouped=new Map<number,{id:number;text:string;event:string;author:string;previous:boolean;sources:{message:string;quote:string;at:number}[]}>();
  for(const {id,text,event,author,message,quote,at} of rows) {
    if(!history && (hidden.has(id)||author==='deleted'))continue;
    if(!grouped.has(id))grouped.set(id,{id,text,event,author,previous:hidden.has(id),sources:[]});
    grouped.get(id)!.sources.push({message,quote,at});
  }
  return [...grouped.values()].sort((a,b)=>Number(b.author==='user')-Number(a.author==='user'));
}
export function factPage(d:DB,term:string,timeline=false,offset=0,limit=8,query='') {
  const data=readFacts(d,term,timeline).filter(f=>(!timeline||f.event||f.author!=='auto'||f.previous) &&
    (!query||f.text.includes(query)||f.event.includes(query)));
  return {total:data.length,next:offset+limit<data.length?offset+limit:null,items:data.slice(offset,offset+limit)
    .map(({sources,...f})=>({...f,count:sources.length,source:sources[0]}))};
}
export type FactInput={text:string;event:string;quote:string;message:string};
export function saveFact(d:DB,term:string,input:FactInput,manual=false,previous?:number,remove=false) {
  const {text,event,quote,message}=input;
  if(!text?.trim()||text.length>240||!quote?.trim()||quote.length>400||event.length>60||
    !d.prepare(`SELECT 1 FROM messages m JOIN sessions s ON s.id=m.session_id LEFT JOIN sessions a ON a.id=s.archive_parent
      WHERE m.id=? AND m.role='user' AND instr(m.content,?) AND coalesce(a.searchable,s.searchable)=1`).get(message,quote))
    throw Error('原话无效或不可见');
  const all=readFacts(d,term,true);
  /* 删除可瞄准被取代的旧版本（timeline 读到并入了白名单），仅排除已撤回的；更正仍只针对当前事实。 */
  if(previous!==undefined && !all.some(f=>f.id===previous&&(remove?f.author!=='deleted':!f.previous&&f.author!=='deleted')))
    throw Error(remove?'找不到要删除的事实编号':'旧事实已变更，请重新读取');
  if(remove){
    /* 纯错误彻底撤回：连行带出处一起删，timeline 不留痕；被取代的旧版本同样可删。 */
    d.prepare('DELETE FROM fact_sources WHERE fact=?').run(previous);
    d.prepare('DELETE FROM tag_facts WHERE id=?').run(previous);
    return Number(previous);
  }
  const same=all.find(f=>f.author!=='deleted'&&f.text.trim()===text.trim()&&f.event===event&&!f.previous);
  if(!manual && (all.some(f=>f.author!=='auto'&&f.sources.some(s=>s.message===message)) ||
    all.some(f=>f.previous&&(f.text===text||f.sources.some(s=>s.message===message)))))return;
  if(previous && same && same.id!==previous)throw Error('目标事实已存在，请核对');
  const id=same?.id??Number(d.prepare('INSERT INTO tag_facts(term,text,event,author,replaces,created) VALUES(?,?,?,?,?,?)')
    .run(term,text.trim(),event,manual?'user':'auto',previous??null,Date.now()).lastInsertRowid);
  d.prepare('INSERT OR IGNORE INTO fact_sources VALUES(?,?,?)').run(id,message,quote);
  return id;
}
export function initPageEdits(d:DB) {
  d.exec(`CREATE TABLE IF NOT EXISTS sea_page_drafts(
    page TEXT PRIMARY KEY, model TEXT NOT NULL, draft TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sea_page_edits(
      id INTEGER PRIMARY KEY AUTOINCREMENT,page TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('note','summary')),
      text TEXT NOT NULL,message TEXT NOT NULL,quote TEXT NOT NULL,created INTEGER NOT NULL,
      UNIQUE(page,kind,message,text));
    CREATE INDEX IF NOT EXISTS sea_edits_page ON sea_page_edits(page,id);
    CREATE TRIGGER IF NOT EXISTS remove_page_edit AFTER DELETE ON messages BEGIN
      DELETE FROM sea_page_edits WHERE message=OLD.id;
    END;`);
}

const noWrite = /(?:别|不要|不用|禁止|不准|暂不|先不).{0,6}(?:删|移除|撤回|清除|忘掉|去掉)|(?:别|勿|无需|不必|不用|禁止|不要|先不|暂不|不准|不需要)(?:给我|再|直接|帮我|去|做|执行|进行|你|任何|自动|把.{0,24}){0,4}(?:删|移除|撤回|记|改|修|写|存|保存|更新|更正|补充|添加|记录|操作)|只(?:是|想)?(?:问问|看看|讨论)|先别动/;
const actionGuard = /(?:吗|么|呢)[。！! ]*$/;
export function factTurn(d:DB,session:string,message:string,typed:string,allowed:boolean,resolve:(tag:string)=>string|null|undefined,
  sea?:{enabled:boolean;pages:Set<string>}) {
  const seen=new Set<number>();
  /* fact 依据可分散在近三轮：quote 只要逐字命中其中任一轮用户原话即可，优先取本轮。 */
  const recentUsers=d.prepare(`SELECT id,content FROM messages WHERE session_id=? AND role='user' AND kind='msg' AND status<>'interrupted' ORDER BY at DESC, rowid DESC LIMIT 3`).all(session) as {id:string;content:string}[];
  const quoteMatch=(quote:string)=>recentUsers.find(m=>m.content.includes(quote));
  const canWrite=()=>allowed && !!typed.trim() && !!d.prepare(`SELECT 1 FROM sessions s JOIN messages m ON m.session_id=s.id
    WHERE s.id=? AND s.searchable=1 AND s.memory_search=1 AND m.id=? AND m.role='user' AND instr(m.content,?)>0`).get(session,message,typed);
  const str={type:'string'};
  const quote={type:'string',description:'近三轮内用户连续原话，保留原字，包含事实或操作意图。指代可由上下文消解。'};
  const fact={tag:str,text:str,quote,event:{type:'string',description:'原话明确提到的演变时间，未注明省略'}};
  const previous={type:'integer',description:'read_personal_tag 返回的事实编号；删除时可用 view=timeline 读到的被取代旧版本编号'};
  const spec=(name:string,description:string,properties:Record<string,unknown>,required:string[])=>({
    type:'function' as const,function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
  const tools=canWrite()?[
    spec('add_tag_fact','补充已有标签的新事实，不覆盖其他事实。仅限用户明确陈述，可忠实归纳，不推断。',fact,['tag','text','quote']),
    spec('correct_tag_fact','用户明确纠正旧事实时先查 read_personal_tag，传 previous 替换并保留历史。无 previous 仅追加。',{...fact,previous},['tag','text','quote']),
    spec('delete_tag_fact','仅在用户明确要求删除某条事实时按编号彻底撤回；纯错误连时间线也不留。',{tag:str,quote,previous},['tag','previous','quote']),
    ...(sea?.enabled?[spec('save_page_note','时间海扫描页，先 sea_read 核对页 ID。用户同意写入时用 note 追加说明，只有明确要求改写摘要时用 summary 传完整新摘要。保留初稿。',{
      id:str,kind:{type:'string',enum:['note','summary']},text:str,quote},['id','kind','text','quote'])]:[])
  ]:[];
  return {tools,observe(result:string) {
    try {
      const r=JSON.parse(result);
      /* facts 视图只返回当前条目；timeline 视图会带 previous 旧版本，编号一并入白名单，删除才能瞄准被取代的纯错误。 */
      for(const f of r.items ?? r.facts ?? [])if(Number.isSafeInteger(f.id))seen.add(f.id);
    } catch { /* 未命中标签 */ }
  },call(a:Record<string,unknown>,name='correct_tag_fact'){
    try {
      if(!tools.some(t=>t.function.name===name)||!canWrite())throw Error('当前对话未开放此写入工具');
      const {tag,previous,quote,event=''}=a;
      const qSrc=typeof quote==='string'&&quote.trim()&&quote.length<=400?quoteMatch(quote):undefined;
      if(!qSrc)throw Error('quote 需为近三轮内用户连续原话，最长400字');
      const adding=name==='add_tag_fact'||(name==='save_page_note'&&a.kind==='note');
      const intent=adding?typed.replace(/(?:不要|不用|别|无需|先不)(?:修改|更改|改写|改|替换|覆盖)(?:原有|原|已有|旧)?(?:摘要|事实|简介|内容)[，,。； ]*(?=(?:只|但|可以|请|再|帮我)*(?:加|补充|追加|添|写))/g,''):typed;
      if(noWrite.test(intent)||actionGuard.test(typed.trim())||/[?？]$/.test(typed.trim())||/^(?:怎么|如何|能否|是否|能不能|可不可以).{0,60}(?:删|修正|写入|修改|更新)/.test(typed.trim()))throw Error('本轮为询问或限制写入，未修改');
      const remove=name==='delete_tag_fact';
      const text=remove?'已撤回':typeof a.text==='string'?a.text.trim():'';
      if(remove&&/(?:不想|不能|还没|没说|不可以|先别|别|不要|不用|无需).{0,12}(?:删|移除|撤回|清除|忘掉|去掉|delete|remove)/i.test(typed))throw Error('未授权删除');
      if(!text)throw Error('请提供非空内容');
      if(name==='save_page_note'){
        const {id,kind}=a;
        if(typeof id!=='string'||!sea?.pages.has(id)||!/^page:[a-f0-9]{20}$/.test(id))throw Error('请先用 sea_read 读取目标扫描页');
        if(kind!=='note'&&kind!=='summary'||text.length>1600)throw Error('kind 需为 note 或 summary，最多1600字');
        if(!/写|补|加|记|注|保存|存入|录入|改|修|更新|纠正|更正|放进|放到|可以|同意|就这样/.test(typed))throw Error('需用户同意写入页面');
        if(kind==='summary'&&!/(?:改|修|重写|替换|更新|更正|纠正).{0,18}(摘要|简介)|(摘要|简介).{0,18}(改|修|重写|替换|更新|更正|纠正)/.test(typed))
          throw Error('未明确要求替换摘要，补充说明请用 note');
        const row=d.prepare(`INSERT INTO sea_page_edits(page,kind,text,message,quote,created) VALUES(?,?,?,?,?,?)
          ON CONFLICT(page,kind,message,text) DO NOTHING RETURNING id`).get(id,kind,text,message,quote,Date.now());
        return JSON.stringify({saved:true,page:id,kind,duplicate:!row,text});
      }
      if(typeof tag!=='string'||typeof event!=='string'||!quote.includes(event))throw Error('请提供已有标签，时间仅限原话');
      const term=resolve(tag);
      if(!term||!d.prepare('SELECT 1 FROM personal_terms WHERE id=?').get(term))throw Error('请先确认已有标签');
      if(name==='add_tag_fact'&&previous!==undefined)throw Error('补充不能覆盖旧事实');
      if(previous!==undefined&&!Number.isSafeInteger(previous))throw Error('previous 需为数字编号');
      if(previous!==undefined && !seen.has(Number(previous)))throw Error('先用 read_personal_tag 读取所选事实（被取代的旧版本用 view=timeline）');
      if(remove&&(!previous||!/(删除|删去|删掉|移除|撤回|清除|忘掉|去掉|抹掉|删了|删这|删第|delete\b|remove\b)/i.test(quote)))
        throw Error('删除需明确的删除原话及事实编号');
      d.exec('BEGIN IMMEDIATE');
      try {
        const id=saveFact(d,term,{message:qSrc.id,text,quote,event},true,previous as number|undefined,remove);
        d.exec('COMMIT');return JSON.stringify({saved:true,id,text,previous});
      } catch(e){d.exec('ROLLBACK');throw e;}
    } catch(e){return JSON.stringify({saved:false,error:String(e)});}
  }};
}
