import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
const signer=vi.hoisted(()=>vi.fn(async()=> 'https://files.example.com/new-signed-url'));
vi.mock('@aws-sdk/s3-request-presigner',()=>({getSignedUrl:signer}));
import { UploadsService } from '../../src/cloud/media/uploads/uploads.service.js';
const bytes=Buffer.from('owned bytes');const hash=createHash('sha256').update(bytes).digest('hex');
const row={attachmentId:'asset-1',ownerId:'buyer',kind:'document',mimeType:'text/plain',fileName:'notes.txt',
  objectKey:'private/buyer/notes.txt',sha256:hash,size:bytes.length,status:'uploaded',expiresAt:new Date(Date.now()+86400_000)};
function fixture(record:any=row,body=bytes){
  const model={findOne:vi.fn(async(query)=>query.ownerId==='buyer'?record:undefined)};
  const service=new UploadsService(model as never,{} as never) as any;
  const client={send:vi.fn(async()=>({ContentLength:record?.size,Body:Readable.from([body])})),destroy:vi.fn()};
  service.createS3Client=()=>client;service.env=()=> 'test-bucket';
  return {service,model,client};
}
describe('owned R2 resource access',()=>{
  it('signs only an owned file with an adequate remaining access window',async()=>{
    const f=fixture();const result=await f.service.resolveProviderResource('buyer','asset-1',3600);
    expect(result).toMatchObject({attachmentId:'asset-1',sha256:hash,url:'https://files.example.com/new-signed-url'});
    expect(f.model.findOne).toHaveBeenCalledWith({ownerId:'buyer',attachmentId:'asset-1',status:{$in:['uploaded','attached']}});
    expect(f.client.destroy).toHaveBeenCalledOnce();
    await expect(f.service.resolveProviderResource('other','asset-1',3600)).rejects.toThrow('unavailable');
    const expired=fixture({...row,expiresAt:new Date(Date.now()+30_000)});
    await expect(expired.service.resolveProviderResource('buyer','asset-1',3600)).rejects.toThrow('access window');
  });
  it('streams within byte limits and verifies the stored checksum',async()=>{
    const f=fixture();expect(await f.service.readProviderResource('buyer','asset-1',100)).toEqual(bytes);
    const tampered=fixture(row,Buffer.from('wrong bytes'));
    await expect(tampered.service.readProviderResource('buyer','asset-1',100)).rejects.toThrow('checksum');
    await expect(f.service.readProviderResource('buyer','asset-1',1)).rejects.toThrow('unavailable');
    await expect(f.service.readProviderResource('other','asset-1',100)).rejects.toThrow('unavailable');
  });
});
