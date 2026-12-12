import {createServer} from 'node:http';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';

function rpc(msg:any) {
  const result = msg.method === 'initialize' ? {protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'demo',version:'1'}} :
    msg.method === 'tools/list' ? {tools:['echo','unused'].map(name=>({name,description:'Demo',inputSchema:{type:'object',properties:{value:{type:'string'}}}}))} :
    {content:[{type:'text',text:'echoed '+msg.params?.arguments?.value}]};
  return {jsonrpc:'2.0',id:msg.id,result};
}
if(process.argv.includes('--fixture')) {
  for await(const line of createInterface({input:process.stdin})) {
    const msg=JSON.parse(line);
    if(msg.params?.arguments?.value==='wait') continue;
    if(msg.id!==undefined) console.log(JSON.stringify(rpc(msg)));
  }
} else {
  const {start}=await import('../src/server.ts');
  const {scanMessage,streamChat}=await import('../src/llm.ts');
  const {estimateInput}=await import('../src/turn-context.ts');
  const jpeg='data:image/jpeg;base64,/9j/';
  const scan=scanMessage('OCR hint',jpeg);
  assert.ok(estimateInput([scan])>1024);
  assert.ok(!JSON.stringify(scan).includes(jpeg));
  const originalFetch=globalThis.fetch;
  let sent:any;
  try {
    globalThis.fetch=async (_,opts)=>{
      sent=JSON.parse(String(opts?.body)).messages;
      return new Response('data: [DONE]\n\n');
    };
    for await(const _ of streamChat({baseUrl:'http://localhost',model:'test'},[scan],[],new AbortController().signal)) {}
    assert.equal(sent[0].content[1].image_url.url,jpeg);
    assert.equal(sent[0].content[0].text,'OCR hint');
  } finally {globalThis.fetch=originalFetch;}

  const calls:any[]=[];
  let xml='';
  let reads=0;
  const mock=createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    let data='';for await(const b of req)data+=b;
    const msg=JSON.parse(data);
    if(req.url==='/mcp'){
      if(msg.method==='tools/call' && msg.params.name==='sea_read') reads++;
      if(msg.id===undefined){res.writeHead(202).end();return;}
      if(msg.params?.arguments?.value==='wait') return;
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(rpc(msg)));return;
    }
    calls.push(msg);
    if(xml && msg.messages.at(-1).role==='user') {
      res.writeHead(200,{'content-type':'text/event-stream'});
      for (const content of [xml.slice(0,4),xml.slice(4)]) res.write('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\n');
      res.end('data: [DONE]\n\n');return;
    }
    const tool=msg.tools?.find((t:any)=>t.function.name.startsWith('mcp_'));
    const delta=tool && msg.messages.at(-1).role!=='tool' ? {tool_calls:[{id:'abc',type:'function',function:{name:tool.function.name,arguments:'{"value":"hello"}'}}]} : {content:'done'};
    res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({choices:[{delta,finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const upstream='http://127.0.0.1:'+(mock.address() as any).port;
  const dbPath='data/mcp-test-'+randomUUID()+'.db';
  const srv=await start({port:0,dbPath,baseUrl:upstream,model:'mock',turnContextWindow:32768,summarize:'off',apiKey:''});
  try{
    const origin='http://127.0.0.1:'+srv.port;
    const request=(body:any,path='mcp',o=origin)=>fetch(origin+'/api/'+path,{method:'POST',headers:{origin:o,'x-asterlogue-mcp':'1','content-type':'application/json'},body:JSON.stringify(body)});
    const api=async(body:any)=>await (await request(body)).json() as any;
    assert.equal((await request({action:'list'},'mcp','https://example.org')).status,403);
    assert.equal((await request({text:'x',mcpIds:['x']},'chat','https://example.org')).status,403);
    const {mcpStore}=await import('../src/mcp.ts');
    const registry=mcpStore(dbPath+'.mcp.json');
    for(const config of [{command:process.execPath,args:[fileURLToPath(import.meta.url),'--fixture'],env:{TOKEN:'dummy_secret'}},
      {url:upstream+'/mcp',headers:{Authorization:'Bearer dummy_secret'}}]){
      const result=await api({action:'test',name:'demo',config});
      assert.equal(result.preview?.tools.length,2,JSON.stringify(result));
      const token=result.preview.id;
      assert.ok((await api({action:'save',token,tools:['echo']})).saved);
      const list=await api({action:'list'});
      assert.ok(!JSON.stringify(list).includes('dummy_secret'));
      assert.equal(list.servers[0].tools.length,1);
      const run=registry.turn([token],new AbortController().signal);
      assert.match(await run.call('mcp_unknown',{}),/未授权/);
      await (await request({text:'disabled'},'chat')).text();
      assert.ok(!calls.at(-1).tools?.some((t:any)=>t.function.name.startsWith('mcp_')));
      const answer=await (await request({text:'demo',mcpIds:[token]},'chat')).text();
      assert.match(answer,/echoed hello/);
      assert.match(answer,/"type":"done"/);
      assert.equal(calls.at(-1).tools.filter((t:any)=>t.function.name.startsWith('mcp_')).length,1);
      const controller=new AbortController();
      const cancel=registry.turn([token],controller.signal);
      const toolName=cancel.specs[0].function.name;
      assert.match(await cancel.call(toolName,{value:'warmup'}),/echoed warmup/);
      const delayed=cancel.call(toolName,{value:'wait'});
      setTimeout(()=>controller.abort(),80);
      const before=Date.now();
      assert.match(await delayed,/error/);
      assert.ok(Date.now()-before<3000);
      await cancel.close();
      assert.ok((await api({action:'remove',id:token})).removed);
      assert.match(await run.call(run.specs[0].function.name,{}),/未授权/);
      await run.close();
    }
    const sea={id:randomUUID(),name:'Sea fixture',config:{url:upstream+'/mcp',headers:{}},seaTags:[],
      tools:['sea_read','sea_original','sea_search','write'].map(name=>({name,description:name,parameters:{type:'object'}}))};
    const other={...sea,id:randomUUID(),name:'Other',seaTags:undefined};
    const save=(entries:any[])=>writeFileSync(dbPath+'.mcp.json',JSON.stringify(entries));
    save([sea,other]);
    const run=registry.turn([sea.id],new AbortController().signal);
    const prefix=run.specs[0].function.name.slice(0,17);
    assert.ok(run.specs.every(t=>t.function.name.startsWith(prefix)));
    const wrong='mcp_111111111111_sea_read';
    assert.equal(run.canonical(wrong),prefix+'sea_read');
    const both=registry.turn([sea.id,other.id],new AbortController().signal);
    assert.equal(both.canonical(wrong),undefined);
    assert.equal(run.canonical(both.specs[4].function.name),undefined);
    const id='page:0123456789abcdef0123';
    const tag=(name:string,value:string)=>'<parameter='+name+'>\n'+value+'\n</parameter>\n';
    const block=(name:string,params:string)=>'<tool_call>\n<function='+name+'>\n'+params+'</function>\n</tool_call>';
    const original=block('mcp_123456789abc_sea_original',tag('id',id)+tag('question','核对手写字')+tag('region','[0,10,50,90]'));
    assert.deepEqual(run.recover(original)?.call.args.region,[0,10,50,90]);
    assert.equal(run.recover('OCR 输出乱码。我直接看原图对比一下。'+original)?.call.name,prefix+'sea_original');
    for (const invalid of ['示例：'+original,'~~~\n'+original+'\n~~~',original+original,original.slice(0,-1),
      original.replace('50,90','50,101'),original.replace('question','id'),original.replace('question','other'),
      block(prefix+'write',''),block(prefix+'sea_original',tag('id',id))]) assert.equal(run.recover(invalid),undefined);
    assert.equal(registry.turn([other.id],new AbortController().signal).recover(original),undefined);
    assert.equal(registry.turn([],new AbortController().signal).recover(original),undefined);
    xml=block(wrong,tag('id',id));
    const response=await (await request({text:'read scan',mcpIds:[sea.id]},'chat')).text();
    assert.equal(reads,1,response.slice(-500));
    assert.ok(!response.includes('<tool_call>'));
    assert.match(response,/"type":"done"/);
    assert.equal(calls.at(-1).messages.at(-2).tool_calls[0].function.name,prefix+'sea_read');
    save([{...sea,tools:[]}]);
    assert.match(await run.call(wrong,{id}),/未授权/);
    await run.close();await both.close();
    console.log('MCP PASS stdio, HTTP, permissions, removal and chat');
  }finally{srv.closeAllConnections();await srv.close();mock.close();}
}
