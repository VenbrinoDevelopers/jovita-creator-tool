import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { writeFile } from 'node:fs/promises';
import { resourceInput, resourceOutput, resourceReference } from '@jovita-ai/runtime';
vi.mock('@aws-sdk/s3-request-presigner',()=>({getSignedUrl:vi.fn(async()=>`https://files.example.com/${randomUUID()}`)}));
import { UploadsService } from '../../src/cloud/media/uploads/uploads.service.js';
import { AttachmentUploadSchema, AttachmentUsageSchema } from '../../src/cloud/media/uploads/attachment-upload.schema.js';
import { BrokerExecutionSchema } from '../../src/catalog/broker-catalog.schema.js';
import { BrokerExecutionService } from '../../src/operations/broker-execution.service.js';
import { BrokerHttpTransport } from '../../src/operations/broker-http-transport.js';

const origin=process.env.RESOURCE_HANDOFF_TEST_MONGO;
if(origin && origin!=='mongodb://127.0.0.1:29556/?replicaSet=handoffTest')throw new Error('Resource integration test requires its isolated local replica set');
const database=`resource_handoff_test_${randomUUID().replaceAll('-','')}`;
let connection:mongoose.Connection;
let uploads:mongoose.Model<any>;let usage:mongoose.Model<any>;let executions:mongoose.Model<any>;
const pdf=Buffer.from('%PDF-1.7\nA controlled fictional CV\n%%EOF');
const sha=createHash('sha256').update(pdf).digest('hex');

describe.skipIf(!origin)('isolated Mongo resource pipeline with controlled object storage',()=>{
  beforeAll(async()=>{
    connection=await mongoose.createConnection(origin!,{dbName:database,serverSelectionTimeoutMS:3000}).asPromise();
    uploads=connection.model('AttachmentUpload',AttachmentUploadSchema);
    usage=connection.model('AttachmentUsage',AttachmentUsageSchema);
    executions=connection.model('BrokerExecution',BrokerExecutionSchema);
    await Promise.all([uploads.init(),usage.init(),executions.init()]);
  });
  afterAll(async()=>{if(connection){await connection.dropDatabase();await connection.close();}});

  function fixture(){
    let failStore=false;
    const objects=new Map<string,Buffer>([['source',pdf]]);
    const storage=new UploadsService(uploads,usage) as any;
    storage.env=()=> 'isolated-test-bucket';
    storage.createS3Client=()=>({destroy(){},send:async(command:any)=>{
      const input=command.input;
      if(command.constructor.name==='HeadObjectCommand')return {ContentLength:pdf.length,ContentType:'application/pdf',
        Metadata:{uploadid:'source-upload'},ChecksumSHA256:Buffer.from(sha,'hex').toString('base64')};
      if(command.constructor.name==='PutObjectCommand'){
        if(failStore){failStore=false;throw new Error('Controlled object-store interruption');}
        const chunks:Buffer[]=[];for await(const chunk of input.Body)chunks.push(Buffer.from(chunk));objects.set(input.Key,Buffer.concat(chunks));return {};
      }
      if(command.constructor.name==='DeleteObjectCommand'){objects.delete(input.Key);return {};}
      if(command.constructor.name==='GetObjectCommand'){const bytes=objects.get(input.Key)!;return {ContentLength:bytes.length,Body:Readable.from([bytes])};}
      throw new Error('Unexpected object command');
    }});
    const transport=new BrokerHttpTransport({decrypt:(value)=>value} as never);
    const provider=vi.spyOn(transport,'providerRequest').mockResolvedValue({file:'https://provider.example.com/CV.pdf'});
    vi.spyOn(transport,'stageResource').mockImplementation(async(_url,path)=>{
      await writeFile(path,pdf);return {path,size:pdf.length,sha256:sha};
    });
    const operation:any={capabilityId:'creator.test.make.v1',method:'POST',path:'/make',executionKind:'http-json',
      inputSchema:{type:'object',additionalProperties:false,properties:{file:resourceInput({kind:'document'})},required:['file']},
      outputSchema:{type:'object',additionalProperties:false,properties:{file:resourceOutput({kind:'document',mimeType:'application/pdf'})},required:['file']},
      maxRequestBytes:1000,maxResponseBytes:1000,evidenceCostMicros:4200};
    const profile:any={baseUrl:'https://provider.example.com/',status:'approved',authMethod:'bearer',timeoutMs:1000};
    const engine=new BrokerExecutionService(executions,{findOne:()=>({lean:async()=>operation})} as never,
      {findOne:async()=>profile} as never,{encrypt:value=>`encrypted:${value}`,decrypt:value=>value.slice(10)} as never,
      transport,undefined,undefined,undefined,undefined,storage);
    return {storage,engine,provider,operation,profile,interruptStorage:()=>{failStore=true;}};
  }

  it('promotes a verified upload transactionally, retains storage quota and releases its active slot once',async()=>{
    const f=fixture();
    await usage.create({ownerId:'buyer',storageBytes:pdf.length,activeUploads:1});
    await uploads.create({ownerId:'buyer',batchId:'batch-1',uploadId:'source-upload',attachmentId:'source-file',objectKey:'source',
      fileName:'source.pdf',kind:'document',mimeType:'application/pdf',size:pdf.length,sha256:sha,
      direction:'outbound',status:'initiated',activeSlotHeld:true,expiresAt:new Date(Date.now()+600_000)});
    await expect(f.storage.completeProviderResourceUploads('other','batch-1',['source-upload'])).rejects.toThrow('unavailable');
    await f.storage.completeProviderResourceUploads('buyer','batch-1',['source-upload']);
    const first=await uploads.findOne({attachmentId:'source-file'}).lean();
    expect(first).toMatchObject({status:'uploaded',activeSlotHeld:false,sourceKey:'broker:input:source-file'});
    expect(first!.expiresAt.getTime()).toBeGreaterThan(Date.now()+6*86400_000);
    await Promise.all([f.storage.completeProviderResourceUploads('buyer','batch-1',['source-upload']),
      f.storage.completeProviderResourceUploads('buyer','batch-1',['source-upload'])]);
    const second=await uploads.findOne({attachmentId:'source-file'}).lean();
    expect(second!.expiresAt).toEqual(first!.expiresAt);
    expect(await usage.findOne({ownerId:'buyer'}).lean()).toMatchObject({storageBytes:pdf.length,activeUploads:0});
    expect(await f.storage.resolveProviderResource('buyer','source-file',3600)).toMatchObject({attachmentId:'source-file',sha256:sha});
  });

  it('recovers an interrupted result import from Mongo without resubmitting, then reuses the result as input',async()=>{
    const f=fixture();f.interruptStorage();
    const input:any={ownerId:'buyer',environment:'development',packId:'example',capability:f.operation.capabilityId,
      invocationId:'inv-1',callId:'call-1',payload:{file:resourceReference('source-file')}};
    await expect(f.engine.invokePlan(input,f.profile,{} as never,f.operation)).rejects.toThrow('delivery needs recovery');
    expect(await executions.findOne({executionKey:'inv-1:call-1'}).lean()).toMatchObject({status:'started'});
    const result=await f.engine.invokePlan(input,f.profile,{} as never,f.operation);
    const replay=await f.engine.invokePlan(input,f.profile,{} as never,f.operation);
    expect(replay.result).toEqual(result.result);expect(f.provider).toHaveBeenCalledOnce();
    expect(result.providerCostMicros).toBe(4200);expect(result.quantity).toBe(1);
    const reference=(result.result as any).file;
    expect(reference).toMatchObject({resource:'jovita.resource.v1',sha256:sha,mimeType:'application/pdf'});
    expect(JSON.stringify(result)).not.toContain('https://');
    expect(await uploads.countDocuments({ownerId:'buyer',sourceKey:/^broker:resource:/})).toBe(1);
    expect(await usage.findOne({ownerId:'buyer'}).lean()).toMatchObject({storageBytes:pdf.length*2,activeUploads:0});
    await expect(f.storage.resolveProviderResource('other',reference.attachmentId,3600)).rejects.toThrow('unavailable');
    await f.engine.invokePlan({...input,callId:'call-2',payload:{file:reference}},f.profile,{} as never,f.operation);
    expect(f.provider).toHaveBeenCalledTimes(2);
    expect(f.provider.mock.calls[1]![3]).toMatchObject({file:expect.stringMatching(/^https:\/\/files\.example\.com/)});
  });
});
