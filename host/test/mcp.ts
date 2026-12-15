import {createServer} from 'node:http';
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
  const calls:any[]=[];
  const mock=createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    let data='';for await(const b of req)data+=b;
    const msg=JSON.parse(data);
    if(req.url==='/mcp'){
      if(msg.id===undefined){res.writeHead(202).end();return;}
      if(msg.params?.arguments?.value==='wait') return;
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(rpc(msg)));return;
    }
    calls.push(msg);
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
    console.log('MCP PASS stdio, HTTP, permissions, removal and chat');
  }finally{srv.closeAllConnections();await srv.close();mock.close();}
}
