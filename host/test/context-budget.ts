import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { dynamicHistoryForTurn, estimateInput, previousExchange } from '../src/turn-context.ts';
import { contextSettings } from '../src/settings.ts';
import type { ReplayRow } from '../src/db.ts';
const db = new DatabaseSync(':memory:');
db.exec("CREATE TABLE round_summaries(id TEXT,session_id TEXT,source_ids TEXT,text TEXT,status TEXT,at INTEGER)");
const rows: ReplayRow[] = [];
function push(role:string,content:string,kind='msg',meta='') {
  const id=String(rows.length);
  rows.push({id,session_id:'s',role,kind,seq:rows.length,content,meta,status:'',call_id:'pair'} as ReplayRow);
  return id;
}
function add(size:number,tools=0) {
  const u=push('user','问');
  if(tools) {
    push('assistant','','tool_call',JSON.stringify({calls:[{id:'pair',name:'read_message',args:{}}]}));
    push('tool','文'.repeat(tools),'tool_result');
  }
  const a=push('assistant','答'.repeat(size));
  db.prepare('INSERT INTO round_summaries VALUES (?,?,?,?,?,?)').run(a,'s',JSON.stringify([u,a]),'旧摘要','done',rows.length);
}
function run(rawTokens=512,rawRounds=10,searchable=true) {
  const out=dynamicHistoryForTurn(db,'s',rows,previousExchange(rows),
    row=>({role:row.role as 'assistant'|'user',content:row.content}),[],'','接着说',[],[],131072,searchable,contextSettings({rawTokens,rawRounds}),false);
  assert.ok(estimateInput(out.messages)-estimateInput([])<=rawTokens);
  assert.equal(out.messages.some(m=>m.role==='assistant' && m.content?.includes('旧摘要')),false);
  assert.equal(out.messages.filter(m=>m.role==='tool').length,out.messages.flatMap(m=>m.tool_calls??[]).length);
  return out;
}
add(25);add(2000);
assert.equal(run().prior.length,0);
assert.ok(run().messages[0].content?.includes('旧摘要'));
assert.equal(run(512,10,false).messages.length,0);
add(120,20000);
assert.deepEqual(run().prior.map(r=>r.id),['4','7']);
assert.equal(run().messages.some(m=>m.role==='tool'),false);
assert.equal(run(32768,2).prior.length,4);
assert.equal(run(32768,2).messages.filter(m=>m.role==='tool').length,1);
assert.equal(run(32768,1).prior.length,2);
console.log('bounded history PASS');
