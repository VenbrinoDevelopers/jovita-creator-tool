import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { ToolImageProviderService } from '../../src/tools/tool-image-provider.service.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

function fixture() {
  const records = new Map<string, any>();
  const scopeKey = (scope: any) => `${scope.environment}:${scope.jobId}:${scope.callId}`;
  const calls = {
    create: vi.fn(async (row) => { const key = scopeKey(row); if (records.has(key)) throw { code: 11000 }; records.set(key, { ...row }); }),
    findOne: (scope: any) => ({ select: () => ({ lean: () => ({ exec: async () => records.get(scopeKey(scope)) }) }) }),
    updateOne: (scope: any, update: any) => ({ exec: async () => Object.assign(records.get(scopeKey(scope)), update.$set) }),
  };
  const media = { submit: vi.fn(async () => ({ jobId: 'media_native123', providerState: 'queued' })),
    get: vi.fn(async () => ({ jobId: 'media_native123', toolJobId: 'job_native123', providerState: 'running' })), cancel: vi.fn(), providerRejectionDetails: vi.fn(async () => null) };
  const provider = { invokeTool: vi.fn(async () => ({ result: { choices: [{ message: { content: 'Ready' } }] }, providerCostMicros: 10 })) };
  const uploads = { resolveProviderResource: vi.fn(async () => ({kind:'image',url:'https://owned.example/reference.png'})), findProviderResource: vi.fn(async () => undefined), storeWorkerOutput: vi.fn(async (_owner: string, staged: any) => ({...staged,attachmentId:'att_generated'})) };
  const service = new ToolComputeService(media as never, provider as never, uploads as never, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never, calls as never, {} as never);
  return { service, media, provider, records, uploads };
}
const video = { ownerId: 'buyer', environment: 'testing', jobId: 'job_native123', callId: 'call-1', kind: 'video', provider: 'openrouter', key: 'video:bytedance/seedance-2.0:720p:second', request: { prompt: 'A whale', duration: 5 }, allowance: { units: 5, unitCostUsdMicros: 10, ceilingUsdMicros: 50 } };

describe('native tool compute', () => {
  it('queues by tool job and exact model without a pack or signed operation', async () => {
    const { service, media } = fixture();
    expect(await service.execute(video)).toEqual({ pending: 'media_native123', status: 'queued' });
    const call = media.submit.mock.calls[0]![0] as any;
    expect(call.toolJobId).toBe(video.jobId);
    expect(call.packId).toBeUndefined(); expect(call.invocationId).toBeUndefined();
    expect(call.operationId).toBe('generate');
    expect(call.request.model).toBe('bytedance/seedance-2.0');
    expect(call.request.resolution).toBe('720p');
    expect(call.submissionId).toBe('job_native123:call-1');
  });
  it('rejects a request that exceeds the signed allowance before dispatch', async () => {
    const { service, media } = fixture();
    await expect(service.execute({ ...video, request: { ...video.request, duration: 10 } })).rejects.toThrow('approved');
    await expect(service.execute({ ...video, request: { ...video.request, resolution: '1080p' } })).rejects.toThrow('approved');
    expect(media.submit).not.toHaveBeenCalled();
  });
  it('checks media ownership and job identity on follow-up', async () => {
    const { service, media } = fixture();
    await expect(service.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_other1234', mediaJobId: 'media_native123', action: 'cancel' })).rejects.toThrow('another tool job');
    expect(media.cancel).not.toHaveBeenCalled();
  });
  it('gives a tool 5-minute links to media its own job made, and nothing for another job or user', async () => {
    const { service, media, uploads } = fixture();
    media.get.mockImplementation(async (owner: string) => {
      if (owner !== 'buyer') throw new Error('Media job not found');
      return { jobId: 'media_native123', toolJobId: 'job_native123', providerState: 'succeeded', operationId: 'generate', assetState: 'ready', assetIds: ['att_swap'] } as any;
    });
    uploads.resolveProviderResource.mockImplementation(async (_owner: string, id: string) => ({ kind: 'video', url: `https://owned.example/${id}.mp4` }));
    const own = await service.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_native123', mediaJobId: 'media_native123', action: 'download' }) as any;
    expect(own.links).toEqual([{ attachmentId: 'att_swap', url: 'https://owned.example/att_swap.mp4', expiresInSeconds: 300 }]);
    expect(uploads.resolveProviderResource).toHaveBeenCalledWith('buyer', 'att_swap', 300);
    uploads.resolveProviderResource.mockClear();
    await expect(service.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_other1234', mediaJobId: 'media_native123', action: 'download' })).rejects.toThrow('another tool job');
    await expect(service.follow({ ownerId: 'someone-else', environment: 'testing', jobId: 'job_native123', mediaJobId: 'media_native123', action: 'download' })).rejects.toThrow('not found');
    expect(uploads.resolveProviderResource).not.toHaveBeenCalled();
    const status = await service.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_native123', mediaJobId: 'media_native123', action: 'status' }) as any;
    expect(status.links).toBeUndefined();
  });
  it('tells the tool a media job the worker gave up on has failed, so it stops waiting', async () => {
    const { service, media } = fixture();
    media.get.mockResolvedValue({ jobId: 'media_native123', toolJobId: 'job_native123', providerState: 'running', operationId: 'generate',
      assetState: 'pending', assetIds: [], deadLetteredAt: new Date(), failureCode: 'RETRY_LIMIT_EXCEEDED' } as any);
    const status = await service.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_native123', mediaJobId: 'media_native123', action: 'status' }) as any;
    expect(status).toMatchObject({ status: 'failed', errorCode: 'RETRY_LIMIT_EXCEEDED' });
  });
  it('tells the tool only the HTTP status of a provider refusal, so it can wait out a 402 credit hold', async () => {
    const { service, media } = fixture();
    media.get.mockResolvedValue({ jobId: 'media_native123', toolJobId: 'job_native123', providerState: 'failed', operationId: 'generate',
      assetState: 'pending', assetIds: [], failureCode: 'PROVIDER_REJECTED' } as any);
    (media as any).providerRejectionDetails.mockResolvedValue({ status: 402, message: 'would exceed your available credits' });
    const status = await service.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_native123', mediaJobId: 'media_native123', action: 'status' }) as any;
    expect(status).toEqual({ status: 'failed', attachmentIds: [], errorCode: 'PROVIDER_REJECTED', provider_rejection: { status: 402 } });
  });
  it('uses native model execution and returns a cached synchronous result on retry', async () => {
    const { service, provider } = fixture();
    const input = { ...video, kind: 'llm', key: 'llm:openai/gpt-4.1-mini:1k-tokens', request: { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 100 }, allowance: { units: 1, unitCostUsdMicros: 100, ceilingUsdMicros: 100 } };
    const result = await service.execute(input);
    expect(await service.execute(input)).toEqual(result);
    expect(provider.invokeTool).toHaveBeenCalledTimes(1);
    expect(provider.invokeTool.mock.calls[0]![0]).toMatchObject({ environment: 'testing', ownerId: 'buyer' });
    expect((provider.invokeTool.mock.calls[0]![0] as any).packId).toBeUndefined();
    await expect(service.execute({ ...input, request: { messages: [], max_tokens: 100 } })).rejects.toThrow('different input');
  });
  it('gives a vision check the job\'s own pictures as signed links, never as ids', async () => {
    const { service, provider, uploads } = fixture();
    uploads.resolveProviderResource.mockImplementation(async (_owner: string, id: string) => ({ kind: 'image', url: `https://owned.example/${id}.png` }));
    const input = { ...video, kind: 'llm', key: 'llm:google/gemini-3.1-flash-lite:check:1k-tokens', request: { messages: [{ role: 'user', content: 'Check these' }], max_tokens: 300, source_image_attachment_ids: ['att_scene', 'att_face'] }, allowance: { units: 3, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
    await service.execute(input);
    const payload = (provider.invokeTool.mock.calls[0]![0] as any).payload;
    expect(payload.source_image_attachment_ids).toBeUndefined();
    expect(payload.messages).toEqual([{ role: 'user', content: [
      { type: 'text', text: 'Check these' },
      { type: 'text', text: 'Picture 1:' }, { type: 'image_url', image_url: { url: 'https://owned.example/att_scene.png' } },
      { type: 'text', text: 'Picture 2:' }, { type: 'image_url', image_url: { url: 'https://owned.example/att_face.png' } },
    ] }]);
    const foreign = fixture();
    foreign.uploads.resolveProviderResource.mockImplementation(async () => { throw new Error('Not owned'); });
    await expect(foreign.service.execute(input)).rejects.toThrow('Not owned');
    expect(foreign.provider.invokeTool).not.toHaveBeenCalled();
    const bad = fixture();
    await expect(bad.service.execute({ ...input, request: { ...input.request, source_image_attachment_ids: ['a', 'b', 'c'] } })).rejects.toThrow('vision check');
  });
  it('never repeats a synchronous paid call whose outcome is unknown', async () => {
    const { service, provider } = fixture();
    provider.invokeTool.mockRejectedValue(new Error('Connection lost'));
    const input = { ...video, kind: 'llm', key: 'llm:openai/gpt-4.1-mini:1k-tokens', request: { messages: [], max_tokens: 100 }, allowance: { units: 1, unitCostUsdMicros: 100, ceilingUsdMicros: 100 } };
    await expect(service.execute(input)).rejects.toThrow('Connection lost');
    await expect(service.execute(input)).rejects.toThrow('original call');
    expect(provider.invokeTool).toHaveBeenCalledTimes(1);
  });
  it('delivers tool media to the server without waiting for a tool process', async () => {
    const delivered = vi.fn(async (job) => ({ ...job, deliveryState: 'delivered' }));
    const settled = vi.fn(async (job) => ({ ...job, billingState: 'settled' }));
    const callback = vi.fn(async () => ({}));
    const legacy = vi.fn();
    const environmentCredentials = vi.fn(async () => ({ apiKey: 'test-only' }));
    const worker = new MediaJobWorker({ delivered, settled, release: vi.fn(async () => undefined) } as never,
      { resolveEnvironment: environmentCredentials, resolve: legacy } as never, {} as never,
      { completeToolMedia: callback, settleDeferredCall: legacy } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const job = { ...video, jobId: 'media_native123', toolJobId: video.jobId, providerState: 'succeeded', assetState: 'ready', assetIds: ['att_video'], providerCostMicros: 40, billingState: 'measured', deliveryState: 'pending', provider: 'openrouter' };
    await (worker as any).jobCredentials(job, 'openrouter');
    await (worker as any).settle(job);
    expect(environmentCredentials).toHaveBeenCalledWith('testing', 'openrouter');
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ jobId: video.jobId, mediaJobId: 'media_native123', attachmentIds: ['att_video'], state: 'done' }));
    expect(legacy).not.toHaveBeenCalled();
    expect(delivered).toHaveBeenCalledTimes(1); expect(settled).toHaveBeenCalledTimes(1);
  });
  it('settles terminal output-validation failures instead of leaving the tool hold running forever', async () => {
    const callback = vi.fn(async () => ({}));
    const settled = vi.fn(async job => ({ ...job, billingState: 'settled' }));
    const release = vi.fn(async () => undefined);
    const delivered = vi.fn();
    const worker = new MediaJobWorker({ settled, release, delivered } as never, {} as never, {} as never,
      { completeToolMedia: callback } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const job = { ...video, jobId: 'media_timing_failure', toolJobId: video.jobId, providerState: 'succeeded',
      assetState: 'failed', assetIds: [], providerCostMicros: 350000, billingState: 'measured', deliveryState: 'failed',
      failureCode: 'REMIX_TIMING_CHANGED' };
    await (worker as any).settle(job);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ state: 'failed', errorCode: 'REMIX_TIMING_CHANGED', providerCostMicros: 350000, attachmentIds: [] }));
    expect(settled).toHaveBeenCalledTimes(1);expect(delivered).not.toHaveBeenCalled();
    await (worker as any).settle({ ...job, billingState: 'settled' });
    expect(callback).toHaveBeenCalledTimes(1);
    callback.mockClear();settled.mockClear();release.mockClear();
    await (worker as any).settle({ ...job, assetState: 'pending' });
    expect(callback).not.toHaveBeenCalled();expect(settled).not.toHaveBeenCalled();expect(release).toHaveBeenCalledWith(expect.anything(),10000);
  });

});


describe('approved providers and compute kinds', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('routes transcription and generated audio by their native model with bounded duration', async () => {
    const { service, media } = fixture();
    await service.execute({ ...video, kind: 'audio', key: 'transcript:deepgram/nova-3:minute', request: { max_duration_seconds: 60, source_video_attachment_id: 'owned' }, allowance: { units: 1, unitCostUsdMicros: 4300, ceilingUsdMicros: 4300 } });
    expect(media.submit.mock.calls[0]![0]).toMatchObject({ provider: 'openrouter', model: 'deepgram/nova-3', toolJobId: video.jobId, request: { kind: 'transcript' } });
    await service.execute({ ...video, kind: 'audio', key: 'audio:google/lyria-3-pro:second', request: { duration: 5, prompt: 'Rain' } });
    expect(media.submit.mock.calls[1]![0]).toMatchObject({ model: 'google/lyria-3-pro', request: { kind: 'audio' } });
    await expect(service.execute({ ...video, kind: 'audio', key: 'transcript:deepgram/nova-3:minute', request: { duration: 3600 } })).rejects.toThrow('approved units');
    await expect(service.execute({ ...video, provider: 'invented-provider' })).rejects.toThrow('approved provider');
  });
  it('uses OpenAI environment credentials and the exact priced image settings', async () => {
    const credentials = { resolveEnvironment: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    const images = new ToolImageProviderService(credentials as never);
    const input = { environment: 'testing', ownerId: 'buyer', key: 'image:openai/gpt-image-1-mini:low-1024:image', request: { model: 'openai/gpt-image-1-mini', prompt: 'A whale', n: 1 } };
    await images.generate(input);
    expect(credentials.resolveEnvironment).toHaveBeenCalledWith('testing', 'openai');
    expect(fetcher.mock.calls[0]![0]).toBe('https://api.openai.com/v1/images/generations');
    const body = JSON.parse((fetcher.mock.calls[0] as any)[1].body);
    expect(body).toMatchObject({ model: 'gpt-image-1-mini', quality: 'low', size: '1024x1024', output_format: 'png', n: 1 });
    await expect(images.generate({ ...input, request: { ...input.request, quality: 'high' } })).rejects.toThrow('approved price item');
    await expect(images.generate({ ...input, request: { ...input.request, size: '1536x1024' } })).rejects.toThrow('approved price item');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects an image count outside the approved quantity before provider execution', async () => {
    const { service, provider } = fixture();
    await expect(service.execute({ ...video, kind: 'image', key: 'image:openai/gpt-image-1-mini:low-1024:image', request: { n: 6, prompt: 'Whale' } })).rejects.toThrow('approved units');
    expect(provider.invokeTool).not.toHaveBeenCalled();
  });
});


it('Sunburst uses the exact OpenRouter id, resolves owned references and returns stored image assets once',async()=>{
 const {service,provider,uploads}=fixture();
 const png=await sharp({create:{width:16,height:16,channels:3,background:'red'}}).png().toBuffer();
 provider.invokeTool.mockResolvedValue({result:{data:[{b64_json:png.toString('base64')}]},providerCostMicros:1000} as never);
 const input={...video,kind:'image',key:'image:openai/gpt-image-2.6-sunburst:high-2048x2048-budget:image',request:{prompt:'Adult presenter',size:'2048x2048',quality:'high',output_format:'png',source_image_attachment_id:'att_owned'},allowance:{units:1,unitCostUsdMicros:1000000,ceilingUsdMicros:1000000}};
 const result=await service.execute(input);
 expect((result.assets as any[])[0].attachmentId).toBe('att_generated');
 expect(uploads.resolveProviderResource).toHaveBeenCalledWith('buyer','att_owned',300);
 expect(provider.invokeTool).toHaveBeenCalledWith(expect.objectContaining({capability:'openrouter.images.generate',payload:expect.objectContaining({model:'openai/gpt-image-2.6-sunburst',quality:'high',size:'2048x2048',n:1,input_references:[{type:'image_url',image_url:{url:'https://owned.example/reference.png'}}]})}));
 expect((provider.invokeTool.mock.calls[0]![0] as any).payload.source_image_attachment_id).toBeUndefined();
 expect(await service.execute(input)).toEqual(result);
 expect(provider.invokeTool).toHaveBeenCalledTimes(1);expect(uploads.storeWorkerOutput).toHaveBeenCalledTimes(1);
});
it('a JPEG or WebP picture from the model is stored in its own format, not refused as a bad PNG',async()=>{
 for (const format of ['jpeg','webp'] as const) {
  const {service,provider,uploads}=fixture();
  const bytes=await sharp({create:{width:16,height:16,channels:3,background:'blue'}})[format]().toBuffer();
  provider.invokeTool.mockResolvedValue({result:{data:[{b64_json:bytes.toString('base64')}]},providerCostMicros:1000} as never);
  const result=await service.execute({...video,kind:'image',callId:`fmt-${format}`,key:'image:google/gemini-nano-banana-2.1:1k-4x5:image',request:{prompt:'A cat',aspect_ratio:'4:5',resolution:'1K'},allowance:{units:1,unitCostUsdMicros:0,ceilingUsdMicros:0}});
  expect((result.assets as any[])[0].attachmentId).toBe('att_generated');
  expect((uploads.storeWorkerOutput.mock.calls[0]![1] as any).mimeType).toBe(`image/${format}`);
 }
});
it('the provider\'s extra encrypted copy of a picture (image_edit_details) is dropped before the answer is saved',async()=>{
 // OpenAI picture models, from 19 Dec 2026: the copy is as big as the picture and nothing here uses it.
 const {service,provider,uploads,records}=fixture();
 const png=await sharp({create:{width:16,height:16,channels:3,background:'red'}}).png().toBuffer();
 provider.invokeTool.mockResolvedValue({result:{created:1,data:[{b64_json:png.toString('base64'),media_type:'image/png',image_edit_details:[{type:'image_edit.encrypted',data:'g'.repeat(100000)}]}]},providerCostMicros:89715} as never);
 const result=await service.execute({...video,kind:'image',callId:'edit-details',key:'image:openai/gpt-image-2.6-sunburst:medium-2048x2048-budget:image',request:{prompt:'Armour sheet',size:'2048x2048',quality:'medium',output_format:'png'},allowance:{units:1,unitCostUsdMicros:1000000,ceilingUsdMicros:1000000}});
 expect((result.assets as any[])[0]).toMatchObject({attachmentId:'att_generated',size:png.length});
 expect(result.providerCostMicros).toBe(89715);
 const saved=records.get('testing:job_native123:edit-details').providerResultEncrypted as string;
 expect(saved).not.toContain('image_edit_details');
 expect(JSON.parse(saved)).toEqual({result:{created:1,data:[{b64_json:png.toString('base64')}]},providerCostMicros:89715});
 expect(uploads.storeWorkerOutput).toHaveBeenCalledTimes(1);
});
it('a picture answer too big for one database record is stored at once, not saved for a retry',async()=>{
 // A 16 MB database record cannot hold it; before 19 Dec 2026 the save failed and the paid picture was lost.
 const {service,provider,uploads,records}=fixture();
 const noise=randomBytes(2048*2048*3);
 const png=await sharp(noise,{raw:{width:2048,height:2048,channels:3}}).png({compressionLevel:0}).toBuffer();
 expect(png.length).toBeGreaterThan(12*1000*1000);
 provider.invokeTool.mockResolvedValue({result:{data:[{b64_json:png.toString('base64')}]},providerCostMicros:95000} as never);
 const input={...video,kind:'image',callId:'big-sheet',key:'image:openai/gpt-image-2.6-sunburst:medium-2048x2048-budget:image',request:{prompt:'Armour sheet',size:'2048x2048',quality:'medium',output_format:'png'},allowance:{units:1,unitCostUsdMicros:1000000,ceilingUsdMicros:1000000}};
 const result=await service.execute(input);
 expect((result.assets as any[])[0]).toMatchObject({attachmentId:'att_generated',size:png.length});
 const record=records.get('testing:job_native123:big-sheet');
 expect(record.state).toBe('done');
 expect(record.providerResultEncrypted).toBeUndefined();
 expect(await service.execute(input)).toEqual(result);
 expect(provider.invokeTool).toHaveBeenCalledTimes(1);expect(uploads.storeWorkerOutput).toHaveBeenCalledTimes(1);
});
it('a picture the agent just attached (10-minute upload life, job starts seconds later) is accepted for an image call',async()=>{
 const {service,provider,uploads}=fixture();
 const png=await sharp({create:{width:16,height:16,channels:3,background:'green'}}).png().toBuffer();
 provider.invokeTool.mockResolvedValue({result:{data:[{b64_json:png.toString('base64')}]},providerCostMicros:1000} as never);
 await service.execute({...video,kind:'image',callId:'fresh-still',key:'image:openai/gpt-image-2.6-sunburst:medium-16x9:image',request:{prompt:'A thumbnail',source_image_attachment_id:'att_fresh'},allowance:{units:1,unitCostUsdMicros:0,ceilingUsdMicros:0}});
 const ttl=(uploads.resolveProviderResource.mock.calls[0] as unknown[])[2] as number;
 // Seen 23 Nov 2026: a still made 13 s before the job had 587 s left, so a 600 s window was refused.
 expect(ttl).toBeLessThanOrEqual(10*60-120);
 expect(ttl).toBeGreaterThanOrEqual(240);
});
it('a missing or foreign image reference never reaches image generation',async()=>{
 const {service,provider,uploads}=fixture();
 uploads.resolveProviderResource.mockRejectedValue(new Error('Resource is unavailable'));
 await expect(service.execute({...video,kind:'image',key:'image:openai/gpt-image-2.6-sunburst:medium-1024x1024-budget:image',request:{prompt:'Adult presenter',source_image_attachment_id:'att_foreign'}})).rejects.toThrow('unavailable');
 expect(provider.invokeTool).not.toHaveBeenCalled();
});

it('keeps character then clothing order and verifies ownership for both references', async()=>{
 const {service,provider,uploads}=fixture();
 uploads.resolveProviderResource.mockImplementation(async (_owner:string,id:string)=>({kind:'image',url:`https://owned.example/${id}.png`}));
 const png=await sharp({create:{width:16,height:16,channels:3,background:'red'}}).png().toBuffer();
 provider.invokeTool.mockResolvedValue({result:{data:[{b64_json:png.toString('base64')}]},providerCostMicros:1000} as never);
 const input={...video,kind:'image',key:'image:openai/gpt-image-2.6-sunburst:high-2048x2048-budget:image',request:{prompt:'Character in referenced coat',source_image_attachment_ids:['att_person','att_coat']},allowance:{units:1,unitCostUsdMicros:1000000,ceilingUsdMicros:1000000}};
 await service.execute(input);
 expect(uploads.resolveProviderResource.mock.calls.map(c=>c.slice(0,2))).toEqual([['buyer','att_person'],['buyer','att_coat']]);
 expect(provider.invokeTool).toHaveBeenCalledWith(expect.objectContaining({payload:expect.objectContaining({input_references:[{type:'image_url',image_url:{url:'https://owned.example/att_person.png'}},{type:'image_url',image_url:{url:'https://owned.example/att_coat.png'}}]})}));
 const second=fixture();second.uploads.resolveProviderResource.mockImplementation(async (_owner:string,id:string)=>{if(id==='att_coat')throw new Error('Not owned');return {kind:'image',url:'https://owned.example/person.png'};});
 await expect(second.service.execute(input)).rejects.toThrow('Not owned');
 expect(second.provider.invokeTool).not.toHaveBeenCalled();
});
