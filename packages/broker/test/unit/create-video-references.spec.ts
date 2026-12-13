import { describe, it, expect, vi } from 'vitest';
import { MediaJobWorker, assertHappyWanTask, happyWanSourceTask, openRouterVideoPayload } from '../../src/cloud/media/jobs/media-job.worker.js';

function worker() {
  const sources = { resolve: vi.fn(async (_owner: string, id: string, kind: string) => ({ attachmentId: id, size: 1000, url: `https://owned.example/${id}`, kind })), downloadTo: vi.fn(async () => undefined) };
  const instance = new (MediaJobWorker as any)({}, {}, {}, {}, sources, {}, {}, {}, {});
  instance.sources = sources;
  instance.processing = { probe: vi.fn(async () => ({ durationMs: 5000, width: 480, height: 854, hasAudio: true })) };
  return { instance, sources };
}
const refs = (images: number, videos = 0, audio = 0) => [
  ...Array.from({ length: images }, (_, i) => ({ kind: 'image', attachment_id: `img-${i}` })),
  ...Array.from({ length: videos }, (_, i) => ({ kind: 'video', attachment_id: `vid-${i}` })),
  ...Array.from({ length: audio }, (_, i) => ({ kind: 'audio', attachment_id: `aud-${i}` })),
];
const request = (model: string, reference_attachment_ids: unknown[]) => ({ kind: 'video', model, prompt: 'x', duration: 10, resolution: '720p', reference_attachment_ids });

describe('Create Video references (HappyWan)', () => {
  it('sends up to 50 pictures, 10 clips and 10 sound clips, in order, as input_references', async () => {
    const { instance, sources } = worker();
    const result = await instance.materializeVideoRequest({ ownerId: 'owner' }, request('alibaba/happywan', refs(50, 10, 10)));
    expect(result.input_references).toHaveLength(70);
    expect(result.input_references[0]).toEqual({ type: 'image_url', image_url: { url: 'https://owned.example/img-0' } });
    expect(result.input_references[50]).toEqual({ type: 'video_url', video_url: { url: 'https://owned.example/vid-0' } });
    expect(result.input_references[60]).toEqual({ type: 'audio_url', audio_url: { url: 'https://owned.example/aud-0' } });
    expect(result.reference_attachment_ids).toBeUndefined();
    expect(sources.resolve.mock.calls.every((call) => call[0] === 'owner')).toBe(true);
    expect(sources.resolve.mock.calls[60]![2]).toBe('audio');
  });
  it('refuses more of a kind than HappyWan takes, sound on other models, and frames with references', async () => {
    const { instance } = worker();
    await expect(instance.materializeVideoRequest({ ownerId: 'o' }, request('alibaba/happywan-prime', refs(51)))).rejects.toThrow('At most 50 image');
    await expect(instance.materializeVideoRequest({ ownerId: 'o' }, request('alibaba/happywan', refs(1, 11)))).rejects.toThrow('At most 10 video');
    await expect(instance.materializeVideoRequest({ ownerId: 'o' }, request('bytedance/seedance-2.5', refs(1, 0, 1)))).rejects.toThrow('guide kind');
    await expect(instance.materializeVideoRequest({ ownerId: 'o' }, request('bytedance/seedance-2.5', refs(5)))).rejects.toThrow('guide references');
    await expect(instance.materializeVideoRequest({ ownerId: 'o' }, { ...request('alibaba/happywan', refs(2)), first_frame_attachment_id: 'f' })).rejects.toThrow('guide references');
  });
  it('lets the live route check accept HappyWan references', () => {
    const { instance } = worker();
    const endpoint = { id: 'alibaba/happywan', supported_durations: [10], supported_resolutions: ['720p'], supported_aspect_ratios: ['9:16'], generate_audio: true,
      supported_frame_images: ['first_frame', 'last_frame'], pricing_skus: { duration_seconds_720p: '0.1', input_video_seconds_720p: '0.1' }, supported_tasks: ['generate', 'edit', 'extend'],
      input_modalities: [{ type: 'text' }, { type: 'image' }, { type: 'video' }, { type: 'audio' }] };
    const live = { model: 'alibaba/happywan', duration: 10, resolution: '720p', aspect_ratio: '9:16', reference_attachment_ids: refs(2, 1, 1) };
    expect(() => instance.assertLiveVideoRoute(live, [endpoint])).not.toThrow();
    expect(() => instance.assertLiveVideoRoute({ ...live, resolution: '1080p' }, [endpoint])).toThrow();
    expect(() => instance.assertLiveVideoRoute(live, [{ ...endpoint, pricing_skus: { duration_seconds_720p: '0.2' } }])).toThrow('pricing changed');
    // Reference clips are billed by their seconds too: a missing or higher input-video price pauses the run.
    expect(() => instance.assertLiveVideoRoute(live, [{ ...endpoint, pricing_skus: { duration_seconds_720p: '0.1' } }])).toThrow('pricing changed');
    expect(() => instance.assertLiveVideoRoute(live, [{ ...endpoint, pricing_skus: { duration_seconds_720p: '0.1', input_video_seconds_720p: '0.12' } }])).toThrow('pricing changed');
    expect(() => instance.assertLiveVideoRoute({ ...live, reference_attachment_ids: refs(2) }, [{ ...endpoint, pricing_skus: { duration_seconds_720p: '0.1' } }])).not.toThrow();
  });
});

describe('HappyWan tasks (generate, edit, extend)', () => {
  const endpoint = { id: 'alibaba/happywan', supported_durations: [5, 10], supported_resolutions: ['720p'], supported_aspect_ratios: ['9:16'], generate_audio: true,
    supported_frame_images: ['first_frame', 'last_frame'], supported_tasks: ['generate', 'edit', 'extend'],
    pricing_skus: { duration_seconds_720p: '0.1', input_video_seconds_720p: '0.1' },
    input_modalities: [{ type: 'text' }, { type: 'image' }, { type: 'video' }, { type: 'audio' }] };
  const base = { model: 'alibaba/happywan', duration: 5, resolution: '720p', aspect_ratio: '9:16' };
  it('checks the task: edit and extend need one clip and no frames', () => {
    expect(() => assertHappyWanTask({ ...base })).not.toThrow();
    expect(() => assertHappyWanTask({ ...base, task: 'generate' })).not.toThrow();
    expect(() => assertHappyWanTask({ ...base, task: 'restyle' })).toThrow('generate, edit or extend');
    expect(() => assertHappyWanTask({ ...base, task: 'edit' })).toThrow('source video');
    expect(() => assertHappyWanTask({ ...base, task: 'extend', source_video_attachment_id: 'v', first_frame_attachment_id: 'f' })).toThrow('no frames');
    expect(() => assertHappyWanTask({ model: 'google/gemini-omni', task: 'anything' })).not.toThrow();
    expect(happyWanSourceTask({ ...base, task: 'extend' })).toBe('extend');
    expect(happyWanSourceTask({ ...base, task: 'generate' })).toBeUndefined();
    expect(happyWanSourceTask({ model: 'alibaba/wan-3.0', task: 'edit' })).toBeUndefined();
  });
  it('lets an edit skip the duration list, checks the input-clip price and the listed tasks', () => {
    const { instance } = worker();
    const edit = { ...base, duration: 7, task: 'edit', source_video_attachment_id: 'v' };
    expect(() => instance.assertLiveVideoRoute(edit, [endpoint])).not.toThrow();
    expect(() => instance.assertLiveVideoRoute({ ...edit, task: 'extend' }, [endpoint])).toThrow('supported_durations');
    expect(() => instance.assertLiveVideoRoute({ ...edit, task: 'extend', duration: 5 }, [endpoint])).not.toThrow();
    expect(() => instance.assertLiveVideoRoute(edit, [{ ...endpoint, supported_tasks: ['generate'] }])).toThrow('no longer supports edit');
    expect(() => instance.assertLiveVideoRoute(edit, [{ ...endpoint, pricing_skus: { duration_seconds_720p: '0.1', input_video_seconds_720p: '0.3' } }])).toThrow('pricing changed');
    expect(() => instance.assertLiveVideoRoute({ ...edit, task: 'edit', source_video_attachment_id: undefined }, [endpoint])).toThrow('source video');
  });
  it('refuses an edit clip longer than the approved seconds', async () => {
    const { instance } = worker();
    const job = { ownerId: 'o', toolJobId: 'job_1', pricingSnapshot: { allowance: { units: 4 } } };
    const edit = { kind: 'video', ...base, task: 'edit', source_video_attachment_id: 'v' };
    await expect(instance.materializeVideoRequest(job, edit)).rejects.toThrow('longer than the approved');
    const fits = await instance.materializeVideoRequest({ ...job, pricingSnapshot: { allowance: { units: 5 } } }, edit);
    expect(fits.input_references).toEqual([{ type: 'video_url', video_url: { url: 'https://owned.example/v' } }]);
  });
});

describe('OpenRouter video payload', () => {
  it('drops a HappyWan edit duration and a generate task, and FLUX Video Edit\'s sound switch', () => {
    expect(openRouterVideoPayload({ model: 'alibaba/happywan', task: 'edit', duration: 7, prompt: 'x' }, [])).toEqual({ model: 'alibaba/happywan', task: 'edit', prompt: 'x' });
    expect(openRouterVideoPayload({ model: 'alibaba/happywan-prime', task: 'extend', duration: 10 }, [])).toEqual({ model: 'alibaba/happywan-prime', task: 'extend', duration: 10 });
    expect(openRouterVideoPayload({ model: 'alibaba/happywan', task: 'generate', duration: 45 }, [])).toEqual({ model: 'alibaba/happywan', duration: 45 });
    expect(openRouterVideoPayload({ model: 'black-forest-labs/flux-video-edit', generate_audio: true }, [])).toEqual({ model: 'black-forest-labs/flux-video-edit' });
    // Edit Video's FLUX request: the clip sets length and resolution, so neither is sent.
    expect(openRouterVideoPayload({ model: 'black-forest-labs/flux-video-edit', duration: 4, resolution: 'source', prompt: 'x' }, [])).toEqual({ model: 'black-forest-labs/flux-video-edit', prompt: 'x' });
    expect(openRouterVideoPayload({ model: 'x/y', resolution: '720p' }, [])).toEqual({ model: 'x/y', resolution: '720p' });
    expect(openRouterVideoPayload({ model: 'alibaba/wan-3.0', generate_audio: false }, [{ id: 'alibaba/wan-3.0', generate_audio: true }])).toEqual({ model: 'alibaba/wan-3.0', generate_audio: false });
    expect(openRouterVideoPayload({ model: 'x/y', generate_audio: false }, [])).toEqual({ model: 'x/y' });
  });
});
