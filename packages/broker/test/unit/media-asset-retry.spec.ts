import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEYGEN_AUDIO_HOST, MONID_AUDIO_ROUTES, MonidAudioClient } from '../../src/cloud/media/jobs/monid-audio.client.js';
import { MediaOutputLinkError } from '../../src/cloud/media/jobs/openrouter-media.client.js';
import { RunwareClient } from '../../src/cloud/media/jobs/runware-lipsync.client.js';
import { ASSET_PERSIST_MAX_ATTEMPTS, MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

afterEach(() => vi.unstubAllGlobals());

// Production, 21 Dec 2026: the only HeyGen voice change ever run there finished at the provider, its audio link was
// refused ("not on the expected storage") and the job was retried every ~12 s for two days (revision over 27,000).
describe('HeyGen audio delivery host', () => {
  it('accepts HeyGen\'s own site and its own S3 bucket, and nothing else', () => {
    for (const host of ['resource2.heygen.ai', 'heygen.ai', 'heygen-resources-prod.s3.amazonaws.com',
      'heygen-resources-prod.s3.us-west-2.amazonaws.com', 'heygen-resources-prod.s3-us-west-2.amazonaws.com']) expect(HEYGEN_AUDIO_HOST.test(host), host).toBe(true);
    for (const host of ['s3.amazonaws.com', 'evil.s3.amazonaws.com', 'heygen-resources-prod-evil.s3.amazonaws.com',
      'evil-heygen-resources-prod.s3.amazonaws.com', 'heygen-resources-prod.s3.amazonaws.com.evil.example',
      'heygen-resources-prod.evil.example', 'evilheygen.ai', 'heygen.ai.evil.example', 'x.heygen-resources-prod.s3.amazonaws.com']) expect(HEYGEN_AUDIO_HOST.test(host), host).toBe(false);
  });

  const run = (audio_url: string) => ({ runId: '01MAHC9S3ZWWKW2H8XSCTWX50Q', status: 'COMPLETED', output: { audio_url, duration: 5.4, billed_seconds: 6 } });
  const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);

  it('downloads a signed link on HeyGen\'s S3 bucket (the shape Monid returned on 23 Dec 2026)', async () => {
    const fetcher = vi.fn(async () => new Response(wav));
    const client = new MonidAudioClient('test-only', fetcher as never);
    const content = await client.audioContent(MONID_AUDIO_ROUTES['heygen/speech-to-speech']!,
      run('https://heygen-resources-prod.s3.amazonaws.com/speech_to_speech/a/b/id%3Dc.wav?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=604800&X-Amz-Signature=abc'));
    expect(content.mimeType).toBe('audio/wav');
    expect(content.bytes.length).toBe(wav.length);
    expect(new URL(String((fetcher.mock.calls[0] as unknown[])[0])).hostname).toBe('heygen-resources-prod.s3.amazonaws.com');
    expect(((fetcher.mock.calls[0] as unknown[])[1] as RequestInit).redirect).toBe('error');
  });

  it('refuses any other host with an error the worker does not retry', async () => {
    const fetcher = vi.fn(async () => new Response(wav));
    const client = new MonidAudioClient('test-only', fetcher as never);
    for (const link of ['https://someone-else.s3.amazonaws.com/a.wav', 'https://evil.example/a.wav', 'http://resource2.heygen.ai/a.wav',
      'https://user:pw@resource2.heygen.ai/a.wav']) {
      await expect(client.audioContent(MONID_AUDIO_ROUTES['heygen/speech-to-speech']!, run(link))).rejects.toBeInstanceOf(MediaOutputLinkError);
    }
    expect(fetcher).not.toHaveBeenCalled();
    await expect(new RunwareClient('test-only', fetcher as never).videoContent({ videoURL: 'https://evil.example/x.mp4' })).rejects.toBeInstanceOf(MediaOutputLinkError);
  });
});

describe('a finished provider result that cannot be stored', () => {
  const stuck = { jobId: 'media_da792598', ownerId: 'buyer', environment: 'testing', provider: 'monid', model: 'heygen/speech-to-speech',
    providerState: 'succeeded', assetState: 'pending', deliveryState: 'pending', billingState: 'measured', providerCostMicros: 326_000,
    providerRequestId: '01MAHC9S3ZWWKW2H8XSCTWX50Q', toolJobId: 'job_voice1', callId: 'voice-1', attempts: 2, revision: 9,
    cancellationRequested: false, leaseToken: 'lease', pricingSnapshot: {}, assetIds: [] };

  function harness(job: Record<string, unknown>, error: Error) {
    const jobs = {
      readWork: vi.fn(async () => ({ request: { kind: 'audio', model: 'heygen/speech-to-speech' }, result: { cost_micros: 326_000 } })),
      heartbeat: vi.fn(async () => undefined),
      get: vi.fn(async () => job),
      release: vi.fn(async (current: any) => current),
      assetFailed: vi.fn(async (current: any, failureCode: string) => ({ ...current, assetState: 'failed', deliveryState: 'failed', failureCode })),
      settled: vi.fn(async (current: any) => ({ ...current, billingState: 'settled' })),
    };
    const invocations = { completeToolMedia: vi.fn(async () => ({})) };
    const worker = new MediaJobWorker(jobs as never, {} as never, {} as never, invocations as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
    worker.persistMonidAudio = vi.fn(async () => { throw error; });
    return { worker, jobs, invocations };
  }

  it('ends at once when the link is on storage we never accept', async () => {
    const h = harness(stuck, new MediaOutputLinkError('Monid audio link is not on the expected storage'));
    await h.worker.process(stuck);
    expect(h.jobs.assetFailed).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'media_da792598' }), 'PROVIDER_OUTPUT_LINK_REJECTED');
    expect(h.invocations.completeToolMedia).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job_voice1', state: 'failed', errorCode: 'PROVIDER_OUTPUT_LINK_REJECTED', providerCostMicros: 326_000 }));
    expect(h.jobs.settled).toHaveBeenCalledTimes(1);
    expect(h.jobs.release.mock.calls.some(call => call[1] === 10_000)).toBe(false);
  });

  it('tells the server why it failed, and a problem reading the reason never blocks the refund', async () => {
    const told = harness(stuck, new MediaOutputLinkError('Monid audio link is not on the expected storage'));
    (told.jobs as any).failureDetails = vi.fn(async () => ({ kind: 'result_lost', reason: 'link refused' }));
    await told.worker.process(stuck);
    expect(told.invocations.completeToolMedia).toHaveBeenCalledWith(expect.objectContaining({
      state: 'failed', errorKind: 'result_lost', errorReason: 'link refused', provider: stuck.provider, model: stuck.model, keyOwner: 'jovita' }));

    const broken = harness(stuck, new MediaOutputLinkError('Monid audio link is not on the expected storage'));
    (broken.jobs as any).failureDetails = vi.fn(async () => { throw new Error('database gone'); });
    await broken.worker.process(stuck);
    expect(broken.invocations.completeToolMedia).toHaveBeenCalledWith(expect.objectContaining({ state: 'failed', errorKind: 'unknown' }));
    expect(broken.jobs.settled).toHaveBeenCalledTimes(1);
  });

  it('retries an ordinary error a bounded number of times, then ends', async () => {
    const early = harness(stuck, new Error('Monid audio download failed (503)'));
    await early.worker.process(stuck);
    expect(early.jobs.assetFailed).not.toHaveBeenCalled();
    expect(early.jobs.release).toHaveBeenCalledWith(expect.anything(), 10_000);

    const last = { ...stuck, attempts: ASSET_PERSIST_MAX_ATTEMPTS };
    const late = harness(last, new Error('Monid audio download failed (503)'));
    await late.worker.process(last);
    expect(late.jobs.assetFailed).toHaveBeenCalledWith(expect.anything(), 'ASSET_PERSISTENCE_FAILED');
    expect(late.invocations.completeToolMedia).toHaveBeenCalledWith(expect.objectContaining({ state: 'failed', errorCode: 'ASSET_PERSISTENCE_FAILED' }));
    expect(ASSET_PERSIST_MAX_ATTEMPTS).toBeLessThan(50);
  });

  it('stops retrying once the caller has cancelled (the production job: cancelled, link long expired)', async () => {
    const cancelled = { ...stuck, cancellationRequested: true, attempts: 1, revision: 27_000 };
    const h = harness(cancelled, new Error('Monid audio download failed (403)'));
    await h.worker.process(cancelled);
    expect(h.jobs.assetFailed).toHaveBeenCalledWith(expect.anything(), 'CANCELLED_BEFORE_DELIVERY');
    expect(h.jobs.settled).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting while the provider cost is still unknown, so nothing is settled without a real cost', async () => {
    const unpriced = { ...stuck, providerCostMicros: null, cancellationRequested: true, attempts: ASSET_PERSIST_MAX_ATTEMPTS };
    const h = harness(unpriced, new Error('Completed speech cost is not available yet'));
    h.worker.measureMonidAudio = vi.fn(async () => { throw new Error('Completed speech cost is not available yet'); });
    await h.worker.process(unpriced);
    expect(h.jobs.assetFailed).not.toHaveBeenCalled();
    expect(h.jobs.release).toHaveBeenCalledWith(expect.anything(), 10_000);
  });
});
