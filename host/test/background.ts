import {open,addPersonalTerm,createSession} from '../src/db.ts';
import {start} from '../src/server.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import {setTimeout as wait} from 'node:timers/promises';

const db=open(':memory:');
createSession(db,'后台验证','test');
for(let i=0;i<10;i++) addPersonalTerm(db,'测试标签'+i);
const batches:number[]=[];
const model=http.createServer(async(req,res)=>{
  if(!req.url?.endsWith('completions'))return res.end('{"data":[]}');
  let raw='';for await(const chunk of req) raw+=chunk;
  const request=JSON.parse(raw);
  assert.equal(request.chat_template_kwargs?.enable_thinking,undefined);
  const {dictionary,words}=JSON.parse(request.messages.at(-1).content);
  assert.ok(dictionary.length<=10);
  assert.equal(new Set(dictionary.map((r:any)=>r[0])).size,dictionary.length);
  for(const word of words) for(const [id] of word.candidates) assert.ok(dictionary[id-1]);
  batches.push(words.length);
  const content=JSON.stringify(words.map((w:any)=>({word:w.word,merge:0,parent:0,classic:[],links:[]})));
  await wait(180);
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
});
await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
const host=await start({baseUrl:'http://127.0.0.1:'+(model.address() as {port:number}).port+'/v1',
  model:'qwen-test',port:0,dbPath:'data/background-test.db',summarize:'on',apiKey:'',settingsPath:'data/empty-bg-'+Date.now()+'.json'});
try {
  const url='http://127.0.0.1:'+host.port;
  const state=async()=>await (await fetch(url+'/api/background')).json();
  let active=false;
  for(let i=0;i<100;i++){
    const s=await state();
    if(s.active) {active=true; assert.ok(s.tasks[0].names.length<=4);}
    if(s.history.length>=3 || s.history.some((r:any)=>!r.result.startsWith('已处理'))) break;
    await wait(50);
  }
  const end=await state();
  assert.ok(active);
  assert.deepEqual(batches,[4,4,2]);
  assert.equal(end.active,false);
  assert.equal(end.terms,0);
  assert.equal(end.history.length,3);
  console.log('Background PASS',batches);
}finally{host.closeAllConnections();await host.close();model.close();db.close()}
