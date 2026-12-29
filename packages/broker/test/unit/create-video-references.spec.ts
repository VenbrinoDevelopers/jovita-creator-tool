import { describe, it, expect, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaProcessingService } from '../../src/cloud/media/jobs/media-processing.service.js';
import { MediaJobWorker, assertHappyWanTask, happyWanSourceTask, isMp3Source, openRouterVideoPayload } from '../../src/cloud/media/jobs/media-job.worker.js';

function worker() {
  // A sound file is an MP3 unless its id says it is a phone recording (m4a-...).
  const sources = { resolve: vi.fn(async (_owner: string, id: string, kind: string) => ({ attachmentId: id, size: 1000, url: `https://owned.example/${id}`, kind,
    ...(kind === 'audio' ? (id.startsWith('m4a-') ? { mimeType: 'audio/mp4', fileName: 'voice note.m4a' } : { mimeType: 'audio/mpeg', fileName: 'song.mp3' }) : {}) })), downloadTo: vi.fn(async () => undefined) };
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
  it('sends a phone recording (M4A) as an MP3 copy and leaves an MP3 as it is', async () => {
    const { instance, sources } = worker();
    instance.processing.referenceAudioMp3 = vi.fn(async (_path: string, _dir: string, name: string) => ({ path: `/tmp/${name}.mp3`, fileName: `${name}.mp3`, mimeType: 'audio/mpeg', size: 10, sha256: 'x' }));
    instance.uploads = { storeWorkerOutput: vi.fn(async (_owner: string, file: { sourceKey: string }) => ({ attachmentId: `copy-of-${file.sourceKey.split(':')[1]}` })) };
    const guides = [{ kind: 'image', attachment_id: 'img-0' }, { kind: 'audio', attachment_id: 'aud-0' }, { kind: 'audio', attachment_id: 'm4a-0' }];
    const result = await instance.materializeVideoRequest({ ownerId: 'owner', jobId: 'media_1' }, request('alibaba/happywan', guides));
    expect(result.input_references).toEqual([
      { type: 'image_url', image_url: { url: 'https://owned.example/img-0' } },
      { type: 'audio_url', audio_url: { url: 'https://owned.example/aud-0' } },
      { type: 'audio_url', audio_url: { url: 'https://owned.example/copy-of-reference-audio-2' } },
    ]);
    expect(instance.processing.referenceAudioMp3).toHaveBeenCalledTimes(1);
    expect(instance.uploads.storeWorkerOutput).toHaveBeenCalledWith('owner', expect.objectContaining({ kind: 'audio', mimeType: 'audio/mpeg', sourceKey: 'media_1:reference-audio-2' }));
    expect(sources.resolve.mock.calls.at(-1)).toEqual(['owner', 'copy-of-reference-audio-2', 'audio']);
  });
  it('counts a file as MP3 only when both its type and its name say so', () => {
    expect(isMp3Source({ mimeType: 'audio/mpeg', fileName: 'a.MP3' })).toBe(true);
    expect(isMp3Source({ mimeType: 'audio/mp4', fileName: 'a.m4a' })).toBe(false);
    expect(isMp3Source({ mimeType: 'audio/mpeg', fileName: 'a.m4a' })).toBe(false);
    expect(isMp3Source({ mimeType: 'audio/wav', fileName: 'a.wav' })).toBe(false);
    expect(isMp3Source({})).toBe(false);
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

describe('reference audio as MP3, with a real file', () => {
  it('turns a stereo M4A phone recording into an MP3 of the same length and channels, and keeps the original', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'jovita-reference-audio-test-'));
    const run = promisify(execFile), processing = new MediaProcessingService();
    try {
      const source = join(directory, 'voice note.m4a');
      await run('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3.05', '-ac', '2', '-c:a', 'aac', source]);
      const before = await processing.probe(source, 'audio');
      const mp3 = await processing.referenceAudioMp3(source, directory, 'reference-audio-1');
      expect(mp3.fileName).toBe('reference-audio-1.mp3');
      expect(mp3.mimeType).toBe('audio/mpeg');
      const after = await processing.probe(mp3.path, 'audio');
      expect(after.audioCodec).toBe('mp3');
      expect(Math.abs(after.durationMs - before.durationMs)).toBeLessThanOrEqual(250);
      const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', mp3.path]);
      expect(stdout.trim()).toBe('2');
      expect((await processing.probe(source, 'audio')).audioCodec).toBe(before.audioCodec);
      await expect(processing.referenceAudioMp3(source, directory, '../escape')).rejects.toThrow('Invalid reference audio name');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
