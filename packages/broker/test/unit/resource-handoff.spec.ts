import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resourceInput, resourceOutput, resourceReference } from '@jovita-ai/runtime';
import { BrokerResourceHandoff } from '../../src/operations/broker-resource-handoff.js';
import { BrokerHttpTransport } from '../../src/operations/broker-http-transport.js';
import { ProviderFile } from '../../src/operations/provider-file.js';
import { BrokerExecutionService } from '../../src/operations/broker-execution.service.js';
import { BrokerCatalogRules } from '../../src/catalog/broker-catalog.rules.js';

const content=Buffer.from('%PDF-1.7\nA fictional CV\n%%EOF');
const sha=createHash('sha256').update(content).digest('hex');
const stored={attachmentId:'file-1',kind:'document',mimeType:'application/pdf',fileName:'CV.pdf',size:content.length,sha256:sha,expiresAt:new Date(Date.now()+86400_000)};
function fixture(){
  const resources=new Map();
  const storage={resolveProviderResource:vi.fn(async(owner,id,ttl)=>{
    if(owner!=='buyer' || id!=='file-1')throw new Error('Resource is unavailable');
    return {...stored,url:`https://files.example.com/new-link?ttl=${ttl}`};
  }),readProviderResource:vi.fn(async()=>content),findProviderResource:vi.fn(async(_owner,key)=>resources.get(key)),
    storeWorkerOutput:vi.fn(async(_owner,input)=>{
      expect(await readFile(input.path)).toEqual(content);
      const result={...stored,...input,attachmentId:'output-1'};resources.set(input.sourceKey,result);return result;
    })};
  const transport=new BrokerHttpTransport({decrypt:(x)=>x} as never);
  vi.spyOn(transport,'stageResource').mockImplementation(async(_url,path,max,mime)=>{
    expect(max).toBe(20971520);expect(mime).toBe('application/pdf');await writeFile(path,content);
    return {path,size:content.length,sha256:sha};
  });
  return {storage,transport,handoff:new BrokerResourceHandoff(storage as never,transport),resources};
}
const schema=(field)=>({type:'object',properties:{file:field},required:['file'],additionalProperties:false});
const operation=(delivery='url',executionKind='http-json')=>({capabilityId:'creator.example.make.v1',method:'POST',path:'/make',
  executionKind,inputSchema:schema(resourceInput({kind:'document',delivery})),outputSchema:schema(resourceOutput({kind:'document',mimeType:'application/pdf'})),
  maxRequestBytes:5000,maxResponseBytes:5000} as any);

describe('shared resource handoff',()=>{
  it('uses fresh links with owner checks and never mutates the stable input',async()=>{
    const {handoff,storage}=fixture();const input={file:resourceReference('file-1')};
    expect(await handoff.prepareInput(operation(),input,'buyer')).toEqual({file:'https://files.example.com/new-link?ttl=3600'});
    await handoff.prepareInput(operation(),input,'buyer');
    expect(storage.resolveProviderResource).toHaveBeenCalledTimes(2);
    expect(input.file).toEqual(resourceReference('file-1'));
    await expect(handoff.prepareInput(operation(),input,'another-buyer')).rejects.toThrow('unavailable');
    await expect(handoff.prepareInput(operation(),{file:'/work/CV.pdf'},'buyer')).rejects.toThrow('owned');
  });
  it('shares one resolution/read across repeated resources and adapts multipart without base64 inflation',async()=>{
    const {handoff,storage}=fixture();const op=operation('multipart','http-multipart');
    op.inputSchema=schema({type:'array',items:resourceInput({kind:'document',delivery:'multipart'})});
    const result=await handoff.prepareInput(op,{file:[resourceReference('file-1'),resourceReference('file-1')]},'buyer');
    expect(storage.resolveProviderResource).toHaveBeenCalledOnce();expect(storage.readProviderResource).toHaveBeenCalledOnce();
    expect((result.file as any[])[0]).toBeInstanceOf(ProviderFile);
    expect(((result.file as any[])[0] as ProviderFile).bytes).toEqual(content);
  });
  it('rejects wrong kinds, checksum changes, undeclared references and request overflows',async()=>{
    const {handoff,storage}=fixture();const op=operation();
    storage.resolveProviderResource.mockResolvedValueOnce({...stored,kind:'image',url:'https://example.com/a'});
    await expect(handoff.prepareInput(op,{file:resourceReference('file-1')},'buyer')).rejects.toThrow('declared');
    storage.readProviderResource.mockResolvedValueOnce(Buffer.from('tampered'));
    await expect(handoff.prepareInput(operation('base64'),{file:resourceReference('file-1')},'buyer')).rejects.toThrow('changed');
    await expect(handoff.prepareInput({...op,inputSchema:{type:'object'}},{file:resourceReference('file-1')},'buyer')).rejects.toThrow('not declared');
    await expect(handoff.prepareInput({...operation('base64'),maxRequestBytes:1},{file:resourceReference('file-1')},'buyer')).rejects.toThrow('limit');
  });
  it('imports a result once, returns no expiring URL, and reuses it in the next operation',async()=>{
    const {handoff,storage,transport}=fixture();const output=operation().outputSchema;
    const first=await handoff.persistOutputs(output,{file:'https://cdn.example.com/generated.pdf'},'buyer','inv:call');
    const second=await handoff.persistOutputs(output,{file:'https://cdn.example.com/generated.pdf'},'buyer','inv:call');
    expect(second).toEqual(first);expect(storage.storeWorkerOutput).toHaveBeenCalledOnce();expect(transport.stageResource).toHaveBeenCalledOnce();
    expect(first).toEqual({file:{...resourceReference('output-1'),kind:'document',mimeType:'application/pdf',size:content.length,sha256:sha}});
    storage.resolveProviderResource.mockResolvedValueOnce({...stored,attachmentId:'output-1',url:'https://files.example.com/fresh'});
    expect(await handoff.prepareInput(operation(),first as any,'buyer')).toEqual({file:'https://files.example.com/fresh'});
  });
  it('accepts valid base64 outputs and rejects malformed PDFs and oversized decoding',async()=>{
    const {handoff,storage}=fixture();const s=schema(resourceOutput({kind:'document',mimeType:'application/pdf',encoding:'base64'}));
    await handoff.persistOutputs(s,{file:content.toString('base64')},'buyer','base64');
    await expect(handoff.persistOutputs(s,{file:Buffer.from('not a PDF').toString('base64')},'buyer','bad')).rejects.toThrow('PDF');
    await expect(handoff.persistOutputs(s,{file:'AAAA===='},'buyer','bad2')).rejects.toThrow('base64');
    expect(storage.storeWorkerOutput).toHaveBeenCalledOnce();
  });
  it('imports multi-megabyte base64 resources without overflowing the validator stack',async()=>{
    const {handoff,storage}=fixture();
    const large=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(8*1024*1024,32),Buffer.from('\n%%EOF')]);
    storage.storeWorkerOutput.mockImplementationOnce(async(_owner,input)=>{
      expect((await readFile(input.path)).equals(large)).toBe(true);
      return {...stored,...input,attachmentId:'large-output'};
    });
    const s=schema(resourceOutput({kind:'document',mimeType:'application/pdf',encoding:'base64'}));
    const result=await handoff.persistOutputs(s,{file:large.toString('base64')},'buyer','large-base64');
    expect(result.file).toMatchObject({attachmentId:'large-output',size:large.length});
    for(const invalid of ['AA=A','Zg===','Zh==','data:application/pdf;base64,AAAA']){
      await expect(handoff.persistOutputs(s,{file:invalid},'buyer',`invalid-${invalid}`)).rejects.toThrow();
    }
    expect(storage.storeWorkerOutput).toHaveBeenCalledOnce();
  });
  it('validates resource contracts through the same catalog authoring rules',()=>{
    const rules=new BrokerCatalogRules();expect(rules.schema(operation().inputSchema,true)).toEqual(operation().inputSchema);
    expect(()=>rules.schema(schema({anyOf:[resourceInput({kind:'image'})]}),true)).toThrow('resource contract');
  });
});

function executionFixture(){
  const {storage,transport}=fixture();let row:any;
  const executions={create:vi.fn(async(input)=>{if(row)throw {code:11000};row={...input};}),
    updateOne:vi.fn(async(filter,update)=>{
      if(filter.encryptedProviderResult?.$exists===false && row.encryptedProviderResult)return {modifiedCount:0};
      if(filter.status && filter.status!==row.status)return {modifiedCount:0};
      Object.assign(row,update.$set);for(const key of Object.keys(update.$unset??{}))delete row[key];return {modifiedCount:1};
    }),findOne:vi.fn(()=>({select:()=>({lean:async()=>row})}))};
  const op=operation();const profiles={findOne:vi.fn(async()=>profile)};
  const service=new BrokerExecutionService(executions as never,{findOne:()=>({lean:async()=>op})} as never,profiles as never,
    {encrypt:x=>x,decrypt:x=>x} as never,transport,undefined,undefined,undefined,undefined,storage as never);
  const provider=vi.spyOn(transport,'providerRequest').mockResolvedValue({file:'https://cdn.example.com/file.pdf'});
  const profile={profileId:'example',baseUrl:'https://api.example.com/',status:'approved',timeoutMs:30000,authMethod:'bearer'} as any;
  const input={ownerId:'buyer',packId:'tool',environment:'development',invocationId:'inv',callId:'call',capability:op.capabilityId,payload:{file:resourceReference('file-1')}};
  return {service,provider,storage,op,profile,input,executions,row:()=>row};
}
describe('resource delivery recovery without paid resubmission',()=>{
  it('retries storage from the saved response; duplicate calls return the same resource',async()=>{
    const f=executionFixture();f.storage.storeWorkerOutput.mockRejectedValueOnce(new Error('R2 unavailable'));
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('delivery needs recovery');
    expect(f.row().status).toBe('started');expect(f.row().encryptedProviderResult).toContain('cdn.example.com');
    const result=await f.service.invokePlan(f.input,f.profile,{} as never,f.op);
    const replay=await f.service.invokePlan(f.input,f.profile,{} as never,f.op);
    expect(JSON.parse(JSON.stringify(replay))).toEqual(JSON.parse(JSON.stringify(result)));expect(f.provider).toHaveBeenCalledOnce();
    expect(f.row().status).toBe('succeeded');expect(f.row().encryptedProviderResult).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('https://');
  });
  it('rejects changed call input and cross-owner replay before any second provider request',async()=>{
    const f=executionFixture();await f.service.invokePlan(f.input,f.profile,{} as never,f.op);
    await expect(f.service.invokePlan({...f.input,ownerId:'other'},f.profile,{} as never,f.op)).rejects.toThrow('reused');
    await expect(f.service.invokePlan({...f.input,payload:{file:resourceReference('different')}},f.profile,{} as never,f.op)).rejects.toThrow('reused');
    expect(f.provider).toHaveBeenCalledOnce();
  });
  it('reconciles synchronous output delivery without submitting or polling again',async()=>{
    const f=executionFixture();f.storage.storeWorkerOutput.mockRejectedValueOnce(new Error('offline'));
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('recovery');
    const recovered=await f.service.reconcile({...f.input});
    expect(recovered.status).toBe('succeeded');expect(f.provider).toHaveBeenCalledOnce();
  });
  it('keeps a failed-call tombstone for malformed resources and never resubmits it',async()=>{
    const f=executionFixture();
    f.provider.mockResolvedValueOnce({file:'not canonical base64'});
    f.op.outputSchema=schema(resourceOutput({kind:'document',mimeType:'application/pdf',encoding:'base64'}));
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('base64');
    expect(f.row()).toMatchObject({status:'failed',errorCode:'PROVIDER_INVALID_RESOURCE'});
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('previously failed');
    expect(f.provider).toHaveBeenCalledOnce();
  });
  it('expires an undelivered response without making another paid submission',async()=>{
    const f=executionFixture();f.storage.storeWorkerOutput.mockRejectedValueOnce(new Error('offline'));
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('recovery');
    f.row().providerResultExpiresAt=new Date(Date.now()-1000);
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('expired');
    expect(f.row().status).toBe('failed');
    await expect(f.service.invokePlan(f.input,f.profile,{} as never,f.op)).rejects.toThrow('previously failed');
    expect(f.provider).toHaveBeenCalledOnce();
  });
});
