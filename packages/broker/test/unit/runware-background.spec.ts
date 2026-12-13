import sharp from 'sharp';
import { describe, it, expect, vi } from 'vitest';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { ToolRunwareImageService } from '../../src/tools/tool-runware-image.service.js';
import { RUNWARE_BACKGROUND_IMAGE_ROUTES, RUNWARE_BACKGROUND_VIDEO_ROUTES, runwareBackgroundImageTask, runwareBackgroundVideoTask } from '../../src/cloud/media/jobs/runware-background.client.js';

const UUID = '3f1c2a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b';

describe('Runware background removal tasks', () => {
  it('asks for one transparent PNG back in the same answer', () => {
    expect(runwareBackgroundImageTask(RUNWARE_BACKGROUND_IMAGE_ROUTES['runware/birefnet-general']!, { taskUUID: UUID, imageUrl: 'https://owned.example/p.jpg' })).toEqual({
      taskType: 'removeBackground', taskUUID: UUID, model: 'runware:112@5', inputs: { image: 'https://owned.example/p.jpg' },
      outputType: 'URL', outputFormat: 'PNG', deliveryMethod: 'sync', includeCost: true,
    });
  });
  it('asks Bria for a fully transparent WebM, asynchronously', () => {
    const task = runwareBackgroundVideoTask(RUNWARE_BACKGROUND_VIDEO_ROUTES['bria/video-background-removal']!, { taskUUID: UUID, videoUrl: 'https://owned.example/c.mp4' });
    expect(task).toMatchObject({ taskType: 'removeBackground', model: 'bria:51@1', inputs: { video: 'https://owned.example/c.mp4' }, outputFormat: 'WEBM', deliveryMethod: 'async', settings: { rgba: [0, 255, 0, 0] } });
  });
  it('refuses links that are not HTTPS', () => {
    expect(() => runwareBackgroundImageTask(RUNWARE_BACKGROUND_IMAGE_ROUTES['bria/rmbg-2.0']!, { taskUUID: UUID, imageUrl: 'http://x.example/p.jpg' })).toThrow('HTTPS');
  });
});

function compute(runwareImages: unknown) {
  const records = new Map<string, any>();
  const key = (s: any) => `${s.environment}:${s.jobId}:${s.callId}`;
  const calls = {
    create: vi.fn(async (row) => { records.set(key(row), { ...row }); }),
    findOne: (s: any) => ({ select: () => ({ lean: () => ({ exec: async () => records.get(key(s)) }) }) }),
    updateOne: (s: any, u: any) => ({ exec: async () => Object.assign(records.get(key(s)), u.$set) }),
  };
  const uploads = { resolveProviderResource: vi.fn(async () => ({ kind: 'image', url: 'https://owned.example/p.jpg' })), findProviderResource: vi.fn(async () => undefined),
    storeWorkerOutput: vi.fn(async (_o: string, staged: any) => ({ ...staged, attachmentId: 'att_cut' })) };
  const service = new ToolComputeService({} as never, {} as never, uploads as never, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never, calls as never, {} as never, {} as never, {} as never, runwareImages as never);
  return { service, uploads };
}
const picture = { ownerId: 'buyer', environment: 'testing', jobId: 'job_cutout1234', callId: 'cut-1', kind: 'image', provider: 'runware', key: 'image:runware/birefnet-general:source',
  request: { model: 'runware/birefnet-general', source_image_attachment_id: 'att_photo' }, allowance: { units: 1, unitCostUsdMicros: 0, ceilingUsdMicros: 0 }, credentialCreatorId: 'dev_1' };

describe('picture background removal through tool compute', () => {
  it('sends a short-lived link of the owned picture to Runware on the developer key', async () => {
    const png = (await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()).toString('base64');
    const removeBackground = vi.fn(async () => ({ result: { data: [{ b64_json: png }] }, providerCostMicros: 900, providerRequestId: UUID }));
    const { service, uploads } = compute({ removeBackground });
    const result = await service.execute(picture as never) as any;
    expect(uploads.resolveProviderResource).toHaveBeenCalledWith('buyer', 'att_photo', 300);
    expect(removeBackground).toHaveBeenCalledWith({ environment: 'testing', creatorId: 'dev_1', model: 'runware/birefnet-general', imageUrl: 'https://owned.example/p.jpg' });
    expect(result.providerCostMicros).toBe(900);
    expect(result.assets).toHaveLength(1);
  });
  it('never runs a background model on another provider or without the developer key', async () => {
    const removeBackground = vi.fn();
    const { service } = compute({ removeBackground });
    await expect(service.execute({ ...picture, provider: 'openrouter' } as never)).rejects.toThrow('Runware only');
    await expect(service.execute({ ...picture, credentialCreatorId: undefined } as never)).rejects.toThrow('Runware connection');
    expect(removeBackground).not.toHaveBeenCalled();
  });
  it('passes a background colour or a second owned picture, never both', async () => {
    const png = (await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()).toString('base64');
    const removeBackground = vi.fn(async () => ({ result: { data: [{ b64_json: png }] }, providerCostMicros: 900, providerRequestId: UUID }));
    const { service } = compute({ removeBackground });
    await service.execute({ ...picture, request: { ...picture.request, background_colour: '#00B140' } } as never);
    expect((removeBackground.mock.calls[0] as any)[0].background).toEqual({ colour: '#00B140' });
    await service.execute({ ...picture, callId: 'cut-2', request: { model: 'runware/birefnet-general', source_image_attachment_ids: ['att_photo', 'att_bg'] } } as never);
    expect((removeBackground.mock.calls[1] as any)[0].background).toEqual({ imageUrl: 'https://owned.example/p.jpg' });
    await expect(service.execute({ ...picture, callId: 'cut-3', request: { model: 'runware/birefnet-general', source_image_attachment_ids: ['att_photo', 'att_bg'], background_colour: '#000000' } } as never)).rejects.toThrow('not both');
  });
  it('puts the cut-out on a flat colour at its own size', async () => {
    const cut = (await sharp({ create: { width: 6, height: 3, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()).toString('base64');
    const out = Buffer.from(await ToolRunwareImageService.placeOn(cut, { colour: '#ff0000' }), 'base64');
    const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([6, 3]);
    expect([data[0], data[1], data[2]]).toEqual([255, 0, 0]);
  });
  it('downloads the picture only from Runware storage', async () => {
    const fetcher = vi.fn(async () => new Response(Buffer.from('png')));
    await expect(ToolRunwareImageService.download('https://evil.example/x.png', undefined, fetcher as never)).rejects.toThrow('expected storage');
    await expect(ToolRunwareImageService.download('http://im.runware.ai/x.png', undefined, fetcher as never)).rejects.toThrow('expected storage');
    expect((await ToolRunwareImageService.download('https://im.runware.ai/image/x.png', undefined, fetcher as never)).toString()).toBe('png');
  });
  it('refuses a model that is not reviewed', async () => {
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'k' })) };
    const svc = new ToolRunwareImageService(credentials as never);
    await expect(svc.removeBackground({ environment: 'testing', creatorId: 'dev_1', model: 'not/a-model', imageUrl: 'https://owned.example/p.jpg' })).rejects.toThrow('reviewed');
  });
});
