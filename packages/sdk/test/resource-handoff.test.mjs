import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileApp, defineApp, provider, ToolContext, resourceInput, resourceOutput,
  resourceReference } from '../dist/index.js';

function app() {
  const api=provider({name:'Image service',auth:'bearer',baseUrl:'https://images.example.com/'});
  return defineApp({id:'file-demo',name:'File demo',version:'1.0.0',tools:{
    edit:api.post('/edit',{description:'Edit a source image',creditsPerCall:5,
      input:{type:'object',properties:{image:resourceInput({kind:'image'})},required:['image'],additionalProperties:false},
      output:{type:'object',properties:{image:resourceOutput({kind:'image',mimeType:'image/png'})},required:['image'],additionalProperties:false}})
  }});
}

test('compilation automatically marks file-aware bundles for fail-closed broker compatibility',()=>{
  const manifest=compileApp(app());
  assert.equal(manifest.broker.resourceProtocolVersion,1);
  assert.match(manifest.broker.providers[0].operations[0].inputSchema.properties.image.$comment,/jovita:resource:v1/);
});

test('ordinary SDK workflow uploads, calls with references, and downloads through the authenticated control socket',async()=>{
  const root=await mkdtemp(join(tmpdir(),'sdk-file-control-'));const path=join(root,'broker.sock');
  const before={socket:process.env.JOVITA_CAPABILITY_SOCKET,token:process.env.JOVITA_CAPABILITY_TOKEN};
  const frames=[];
  const server=createServer(socket=>{
    let raw='';socket.on('data',chunk=>{
      raw+=chunk;if(!raw.includes('\n'))return;
      const frame=JSON.parse(raw);frames.push(frame);
      const result=frame.type==='context'?{invocation_id:'inv-1',resource_handoff:1}
        :frame.type==='resource'&&frame.action==='upload'?resourceReference('source-1')
          :frame.type==='resource'?{path:join(root,'result.png'),resource:frame.reference}
            :frame.type==='invoke'?{image:resourceReference('output-1')}:{acknowledged:true};
      socket.end(JSON.stringify({protocolVersion:2,ok:true,result})+'\n');
    });
  });
  try{
    await new Promise(resolve=>server.listen(path,resolve));
    process.env.JOVITA_CAPABILITY_SOCKET=path;process.env.JOVITA_CAPABILITY_TOKEN='invocation-token';
    const tool=app().tools()[0];const ctx=new ToolContext('file-demo','edit',tool.config.uses);
    const source=await ctx.files.upload('source.png',{kind:'image'});
    const result=await ctx.call(tool.apiOperation,{image:source});
    const file=await ctx.files.download(result.image,'result.png');
    assert.equal(file.path,join(root,'result.png'));
    assert.deepEqual(frames.find(frame=>frame.type==='invoke').payload,{image:resourceReference('source-1')});
    assert.equal(frames.filter(frame=>frame.type==='invoke').length,1);
    assert.equal(frames.filter(frame=>frame.type==='ack').length,1);
    assert.ok(frames.every(frame=>frame.token==='invocation-token'));
    assert.ok(!JSON.stringify(frames).includes('https://'));
  }finally{
    if(before.socket===undefined)delete process.env.JOVITA_CAPABILITY_SOCKET;else process.env.JOVITA_CAPABILITY_SOCKET=before.socket;
    if(before.token===undefined)delete process.env.JOVITA_CAPABILITY_TOKEN;else process.env.JOVITA_CAPABILITY_TOKEN=before.token;
    await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});
  }
});
