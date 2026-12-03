import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';
import { MediaProcessingService, parseProbeDocument } from '../../src/cloud/media/jobs/media-processing.service.js';
import { MediaSourceRejectedError, MediaSourceService } from '../../src/cloud/media/jobs/media-source.service.js';

const ffmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

const job = {
  jobId: 'media_long', ownerId: 'owner-1', environment: 'testing', toolJobId: 'job_long', provider: 'openrouter', model: 'elevenlabs/scribe-v2',
  providerState: 'queued', pricingSnapshot: { allowance: { units: 20 } },
};
const request = { kind: 'transcript', route_id: 'r', model: 'elevenlabs/scribe-v2', source_audio_attachment_id: 'att-long', timestamps: 'word', output_format: 'json' };

describe.runIf(ffmpeg)('speech-to-text input for long recordings', () => {
  async function materialize(minutes: number) {
    const directory = await mkdtemp(join(tmpdir(), 'jovita-long-speech-'));
    try {
      // Noise barely compresses, so 15 minutes of it is well past the 24 MB FLAC limit (about 11 minutes of speech).
      const file = join(directory, 'talk.m4a');
      execFileSync('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `anoisesrc=d=${minutes * 60}:a=0.3`, '-ac', '1', '-c:a', 'aac', '-b:a', '64k', file]);
      const sources = {
        resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: 'https://r2.example/x', mimeType: 'audio/mp4', size: 1, sha256: 'a'.repeat(64) })),
        downloadTo: vi.fn(async (_s: unknown, destination: string) => copyFile(file, destination)),
      };
      const worker = new MediaJobWorker({} as never, {} as never, {} as never, {} as never, new MediaProcessingService() as never, sources as never, {} as never, {} as never, {} as never) as any;
      const built = await worker.materializeTranscriptionRequest(job, request);
      return { built, sources };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  it('sends a 15-minute recording as MP3 under the provider limit, and asks for the speech length limit', async () => {
    const { built, sources } = await materialize(15);
    expect(built.input_audio.format).toBe('mp3');
    expect(Buffer.from(built.input_audio.data, 'base64').length).toBeLessThan(24 * 1024 * 1024);
    expect(sources.resolve).toHaveBeenCalledWith('owner-1', 'att-long', 'audio', 'transcription');
  }, 180_000);

  it('keeps lossless FLAC when it fits', async () => {
    const { built } = await materialize(1);
    expect(built.input_audio.format).toBe('flac');
  }, 60_000);
});

describe('media source length limits', () => {
  const service = (durationMs: number, kind = 'video') => new MediaSourceService({
    resolveRuntimeAttachment: async () => ({ url: 'https://r2.example/x', kind, mimeType: kind === 'video' ? 'video/mp4' : 'audio/mpeg', size: 1000, sha256: 'a'.repeat(64), durationMs, fileName: 'f' }),
  } as never);

  it('lets speech-to-text read the soundtrack of a video up to 30 minutes', async () => {
    await expect(service(12 * 60_000).resolve('o', 'att', 'video', 'transcription')).resolves.toMatchObject({ durationMs: 12 * 60_000 });
    await expect(service(31 * 60_000).resolve('o', 'att', 'video', 'transcription')).rejects.toMatchObject({ code: 'SOURCE_TOO_LONG' });
  });

  it('keeps the ten-minute limit for video models', async () => {
    await expect(service(12 * 60_000).resolve('o', 'att', 'video')).rejects.toBeInstanceOf(MediaSourceRejectedError);
    await expect(service(9 * 60_000).resolve('o', 'att', 'video')).resolves.toBeTruthy();
  });
});

describe('a source that can never work', () => {
  function harness(error: Error) {
    const jobs = {
      readWork: vi.fn(async () => ({ request })),
      get: vi.fn(async () => job),
      terminal: vi.fn(async (j: any, state: string, evidence: any, code?: string) => ({ ...j, providerState: state, evidence, failureCode: code })),
      measure: vi.fn(async (j: any) => j),
      release: vi.fn(async () => undefined),
      heartbeat: vi.fn(async () => undefined),
    };
    const worker = new MediaJobWorker(jobs as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
    worker.dispatch = vi.fn(async () => { throw error; });
    worker.settle = vi.fn(async () => undefined);
    worker.usageSource = () => 'provider_usage';
    return { worker, jobs };
  }

  it('fails at once with its reason instead of retrying every few seconds', async () => {
    const h = harness(new MediaSourceRejectedError('SOURCE_TOO_LONG', 'Video source exceeds 30 minutes'));
    await h.worker.process(job);
    expect(h.jobs.terminal).toHaveBeenCalledWith(expect.anything(), 'failed', expect.objectContaining({ code: 'SOURCE_TOO_LONG', rejected: true }), 'SOURCE_TOO_LONG');
    expect(h.jobs.release).not.toHaveBeenCalled();
  });

  it('still retries a storage hiccup', async () => {
    const h = harness(new Error('Private media source could not be read'));
    await h.worker.process(job);
    expect(h.jobs.terminal).not.toHaveBeenCalled();
    expect(h.jobs.release).toHaveBeenCalled();
  });
});

describe('measuring the downloaded video for speech-to-text', () => {
  const video = (seconds: number) => ({ format: { duration: String(seconds), format_name: 'mov,mp4' }, streams: [{ codec_type: 'video', width: 1280, height: 720 }, { codec_type: 'audio' }] });

  it('accepts a 12-minute video when asked for the 30-minute speech limit', () => {
    expect(parseProbeDocument(video(708), 'video', undefined, 30 * 60).durationMs).toBe(708_000);
    expect(() => parseProbeDocument(video(31 * 60), 'video', undefined, 30 * 60)).toThrow('Media duration is invalid');
  });

  it('keeps ten minutes as the default for video', () => {
    expect(() => parseProbeDocument(video(708), 'video')).toThrow('Media duration is invalid');
  });
});

describe('saving a long transcript', () => {
  it('accepts a word-timed transcript of a 12-minute talk, which is far bigger than any request', async () => {
    const { mediaRequestHash, MEDIA_RESULT_LIMIT_BYTES } = await import('../../src/cloud/media/jobs/media-job.state.js');
    const words = Array.from({ length: 2400 }, (_, i) => ({ text: 'something', start: i * 0.3, end: i * 0.3 + 0.25, speaker_id: 'speaker_0', type: 'word', logprob: -0.01 }));
    const result = { transcript: { text: 'something '.repeat(2400), words }, receipts: [] };
    expect(() => mediaRequestHash(result)).toThrow('Media request exceeds limit');
    expect(mediaRequestHash(result, MEDIA_RESULT_LIMIT_BYTES)).toMatch(/^[a-f0-9]{64}$/);
  });
});
