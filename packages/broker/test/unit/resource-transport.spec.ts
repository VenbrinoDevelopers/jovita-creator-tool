import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const mocks=vi.hoisted(()=>({fetch:vi.fn(),lookup:vi.fn()}));
vi.mock('undici',async(importOriginal)=>({...await importOriginal<typeof import('undici')>(),fetch:mocks.fetch}));
vi.mock('node:dns/promises',()=>({lookup:mocks.lookup}));
import { BrokerHttpTransport } from '../../src/operations/broker-http-transport.js';
import { ProviderFile } from '../../src/operations/provider-file.js';
let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'resource-http-'));mocks.fetch.mockReset();mocks.lookup.mockResolvedValue([{address:'93.184.216.34',family:4}]);});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
const transport=()=>new BrokerHttpTransport({decrypt:()=> 'provider-secret'} as never);
const profile={baseUrl:'https://api.example.com/',authMethod:'bearer',timeoutMs:10000} as any;
const op={method:'POST',path:'/upload',executionKind:'http-multipart',maxRequestBytes:5000,maxResponseBytes:1000} as any;
describe('provider file transport',()=>{
  it('delivers actual multipart bytes and a raw binary file body',async()=>{
    mocks.fetch.mockResolvedValue(new Response('{"ok":true}',{headers:{'content-type':'application/json'}}));
    const file=new ProviderFile(Buffer.from('hello'),'source.txt','text/plain');
    await transport().providerRequest(profile,{} as never,op,{file});
    const options=mocks.fetch.mock.calls[0][1];
    expect(await options.body.get('file').text()).toBe('hello');
    expect(options.body.get('file').type).toBe('text/plain');
    mocks.fetch.mockResolvedValueOnce(new Response('ok'));
    await transport().providerRequest(profile,{} as never,{...op,executionKind:'http-binary'},{file});
    expect(mocks.fetch.mock.calls[1][1].body).toEqual(Buffer.from('hello'));
  });
  it('downloads signed URLs without provider credentials and verifies complete delivery',async()=>{
    mocks.fetch.mockResolvedValue(new Response('%PDF-sample',{headers:{'content-type':'application/pdf','content-length':'11'}}));
    const result=await transport().stageResource('https://cdn.example.com/result?signature=temporary',join(root,'result'),100,'application/pdf');
    expect(result.size).toBe(11);expect(await readFile(result.path,'utf8')).toBe('%PDF-sample');
    expect(mocks.fetch.mock.calls[0][1]).toMatchObject({method:'GET',redirect:'error'});
    expect(mocks.fetch.mock.calls[0][1]).not.toHaveProperty('headers');
  });
  it('rejects local hosts, non-HTTPS URLs, redirects, oversized and truncated responses',async()=>{
    for(const url of ['http://cdn.example.com/a','https://127.0.0.1/a','https://user:pass@cdn.example.com/a']){
      await expect(transport().stageResource(url,join(root,'blocked'),100,'text/plain')).rejects.toThrow();
    }
    mocks.lookup.mockResolvedValueOnce([{address:'10.0.0.2',family:4}]);
    await expect(transport().stageResource('https://private.example.com/a',join(root,'blocked'),100,'text/plain')).rejects.toThrow('restricted');
    mocks.fetch.mockResolvedValueOnce(new Response('redirect',{status:302,headers:{location:'https://other.example.com/a'}}));
    await expect(transport().stageResource('https://cdn.example.com/a',join(root,'redirect'),100,'text/plain')).rejects.toThrow('delivered');
    mocks.fetch.mockResolvedValueOnce(new Response('too big',{headers:{'content-length':'7'}}));
    await expect(transport().stageResource('https://cdn.example.com/a',join(root,'big'),2,'text/plain')).rejects.toThrow();
    mocks.fetch.mockResolvedValueOnce(new Response('short',{headers:{'content-length':'10'}}));
    await expect(transport().stageResource('https://cdn.example.com/a',join(root,'short'),100,'text/plain')).rejects.toThrow();
    await expect(readFile(join(root,'short'))).rejects.toThrow();
  });
});
