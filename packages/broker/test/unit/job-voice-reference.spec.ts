import { describe, it, expect, vi, afterEach } from 'vitest';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

afterEach(() => vi.unstubAllGlobals());

describe('voice reference from audio this tool job made (dubbing keeps each speaker\'s voice)', () => {
  const job = { jobId: 'media_d1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_dub123456', provider: 'openrouter', model: 'fish-audio/s2.1-pro',
    providerState: 'queued', pricingSnapshot: { toolJob: true, allowance: { units: 5 }, credentialCreatorId: 'dev-42' } };
  const request = { kind: 'audio', model: 'fish-audio/s2.1-pro', input: 'Hola a todos', duration: 3, response_format: 'mp3',
    reference_audio_attachment_id: 'att_vocals', reference_start_ms: 2000, reference_end_ms: 10000, clone_consent: true };
  function harness(options: { owned?: boolean; durationMs?: number } = {}) {
    const removed: string[] = [];
    const jobs = { toolJobOwnsAsset: vi.fn(async () => options.owned ?? true) };
    const sources = { resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: 'https://r2.example/x', mimeType: 'audio/mpeg' })), downloadTo: vi.fn(async () => undefined) };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: options.durationMs ?? 40_000, hasAudio: true })),
      voiceExcerpt: vi.fn(async (_p: string, directory: string) => {
        const { writeFile } = await import('node:fs/promises');
        const path = `${directory}/voice-reference.mp3`;
        await writeFile(path, Buffer.from('ID3fake'));
        removed.push(directory);
        return { path, fileName: 'voice-reference.mp3', mimeType: 'audio/mpeg', kind: 'audio', size: 7, sha256: 'c'.repeat(64) };
      }),
    };
    const worker = new MediaJobWorker(jobs as never, {} as never, {} as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never) as any;
    return { worker, jobs, processing, removed };
  }

  it('cuts the chosen stretch of the job\'s own vocal stem and sends it with this one request', async () => {
    const h = harness();
    const payload = await h.worker.materializeSpeechRequest(job, { ...request, reference_text: 'Hello everyone' });
    expect(h.jobs.toolJobOwnsAsset).toHaveBeenCalledWith('buyer', 'testing', 'job_dub123456', 'att_vocals');
    expect(h.processing.voiceExcerpt).toHaveBeenCalledWith(expect.any(String), expect.any(String), 2000, 10000);
    expect(payload.input_references[0].input_audio.data).toMatch(/^data:audio\/mpeg;base64,/);
    expect(payload.input_references[1]).toEqual({ type: 'text', text: 'Hello everyone' });
    for (const key of ['reference_audio_attachment_id', 'reference_start_ms', 'reference_end_ms', 'clone_consent', 'reference_text']) expect(key in payload).toBe(false);
    const { existsSync } = await import('node:fs');
    expect(existsSync(h.removed[0]!)).toBe(false);
  });
  it('defaults to the first 30 seconds', async () => {
    const h = harness();
    await h.worker.materializeSpeechRequest(job, { ...request, reference_start_ms: undefined, reference_end_ms: undefined });
    expect(h.processing.voiceExcerpt).toHaveBeenCalledWith(expect.any(String), expect.any(String), 0, 30000);
  });
  it('refuses without consent, for audio another job made, or on other models', async () => {
    const h = harness();
    await expect(h.worker.materializeSpeechRequest(job, { ...request, clone_consent: false })).rejects.toMatchObject({ code: 'VOICE_CLONE_CONSENT_REQUIRED' });
    await expect(harness({ owned: false }).worker.materializeSpeechRequest(job, request)).rejects.toMatchObject({ code: 'VOICE_REFERENCE_NOT_JOB_OUTPUT' });
    await expect(h.worker.materializeSpeechRequest(job, { ...request, model: 'elevenlabs/eleven-v3' })).rejects.toMatchObject({ code: 'VOICE_REFERENCE_UNSUPPORTED' });
    await expect(h.worker.materializeSpeechRequest(job, { ...request, voice: 'george' })).rejects.toMatchObject({ code: 'VOICE_REFERENCE_UNSUPPORTED' });
    await expect(h.worker.materializeSpeechRequest({ ...job, toolJobId: undefined }, request)).rejects.toMatchObject({ code: 'VOICE_REFERENCE_NOT_JOB_OUTPUT' });
    expect(h.processing.voiceExcerpt).not.toHaveBeenCalled();
  });
});

describe('voice reference from the job\'s own uploaded clip', () => {
  it('takes the stretch from the clip\'s sound, with consent, and refuses two references', async () => {
    const jobs = { toolJobOwnsAsset: vi.fn(async () => false) };
    const sources = { resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: 'https://r2.example/x', mimeType: 'video/mp4' })), downloadTo: vi.fn(async () => undefined) };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: 20_000, hasAudio: true, hasVideo: true })),
      voiceExcerpt: vi.fn(async (_p: string, directory: string) => { const { writeFile } = await import('node:fs/promises'); const path = `${directory}/v.mp3`; await writeFile(path, Buffer.from('ID3')); return { path }; }),
    };
    const worker = new MediaJobWorker(jobs as never, {} as never, {} as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never) as any;
    const job = { jobId: 'media_d2', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_dub123456', provider: 'openrouter', model: 'fish-audio/s2.1-pro' };
    const request = { kind: 'audio', model: 'fish-audio/s2.1-pro', input: 'Hola', reference_video_attachment_id: 'att_clip', reference_start_ms: 1000, reference_end_ms: 9000, clone_consent: true };
    const payload = await worker.materializeSpeechRequest(job, request);
    expect(sources.resolve).toHaveBeenCalledWith('buyer', 'att_clip', 'video');
    expect(jobs.toolJobOwnsAsset).not.toHaveBeenCalled();
    expect('reference_video_attachment_id' in payload).toBe(false);
    await expect(worker.materializeSpeechRequest(job, { ...request, reference_audio_attachment_id: 'att_vocals' })).rejects.toMatchObject({ code: 'VOICE_REFERENCE_INVALID' });
    await expect(worker.materializeSpeechRequest(job, { ...request, clone_consent: undefined })).rejects.toMatchObject({ code: 'VOICE_CLONE_CONSENT_REQUIRED' });
  });
});

describe('voice reference from a file the tool job kept', () => {
  it('uses the kept file the server vouched for, as audio, without the media-output check', async () => {
    const jobs = { toolJobOwnsAsset: vi.fn(async () => false) };
    const sources = { resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: 'https://r2.example/x', mimeType: 'audio/mpeg' })), downloadTo: vi.fn(async () => undefined) };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: 12_000, hasAudio: true })),
      voiceExcerpt: vi.fn(async (_p: string, directory: string) => { const { writeFile } = await import('node:fs/promises'); const path = `${directory}/v.mp3`; await writeFile(path, Buffer.from('ID3')); return { path }; }),
    };
    const worker = new MediaJobWorker(jobs as never, {} as never, {} as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never) as any;
    const job = { jobId: 'media_d3', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_dub123456', provider: 'openrouter', model: 'fish-audio/s2.1-pro' };
    const request = { kind: 'audio', model: 'fish-audio/s2.1-pro', input: 'Hola', reference_kept_attachment_id: 'att_kept1', clone_consent: true };
    const payload = await worker.materializeSpeechRequest(job, request);
    expect(sources.resolve).toHaveBeenCalledWith('buyer', 'att_kept1', 'audio');
    expect(jobs.toolJobOwnsAsset).not.toHaveBeenCalled();
    expect(processing.voiceExcerpt).toHaveBeenCalledWith(expect.any(String), expect.any(String), 0, 12000);
    expect('reference_kept_attachment_id' in payload).toBe(false);
    await expect(worker.materializeSpeechRequest(job, { ...request, reference_audio_attachment_id: 'att_vocals' })).rejects.toMatchObject({ code: 'VOICE_REFERENCE_INVALID' });
  });
});
