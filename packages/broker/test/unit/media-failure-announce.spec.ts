import { describe, expect, it, vi } from 'vitest';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

/**
 * Production, 28 Dec 2026: Happy Wan refused three videos about 50 seconds in, and the person was told at about
 * three minutes each time, because the broker first spent two minutes asking what the failed video had cost.
 */
describe('a failed video whose cost is not known yet', () => {
  const failed = { jobId: 'media_1', ownerId: 'buyer', environment: 'testing', provider: 'openrouter', model: 'alibaba/happywan',
    providerState: 'failed', assetState: 'pending', deliveryState: 'pending', billingState: 'pending', providerCostMicros: null,
    providerRequestId: 'vid_1', toolJobId: 'job_1', callId: 'video-1', attempts: 1, revision: 4, leaseToken: 'lease',
    pricingSnapshot: {}, assetIds: [] as string[] };

  function harness(callback: () => Promise<unknown> = async () => ({})) {
    const jobs = {
      release: vi.fn(async (current: any) => current),
      failureDetails: vi.fn(async () => ({ kind: 'timing_conflict', reason: 'Prompt timing conflicts with parameters.duration' })),
      failureAnnounced: vi.fn(async (current: any) => ({ ...current, failureAnnouncedAt: new Date(), revision: current.revision + 1 })),
      settled: vi.fn(async (current: any) => ({ ...current, billingState: 'settled' })),
    };
    const invocations = { completeToolMedia: vi.fn(callback) };
    const worker = new MediaJobWorker(jobs as never, {} as never, {} as never, invocations as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
    return { worker, jobs, invocations };
  }

  it('tells the tool\'s server at once, with the reason, and keeps waiting for the cost', async () => {
    const h = harness();
    await h.worker.settle(failed);
    expect(h.invocations.completeToolMedia).toHaveBeenCalledTimes(1);
    expect(h.invocations.completeToolMedia).toHaveBeenCalledWith({ jobId: 'job_1', ownerId: 'buyer', environment: 'testing', mediaJobId: 'media_1', callId: 'video-1',
      state: 'failed', attachmentIds: [], providerCostMicros: 0, costPending: true, errorCode: undefined,
      errorKind: 'timing_conflict', errorReason: 'Prompt timing conflicts with parameters.duration', provider: 'openrouter', model: 'alibaba/happywan', keyOwner: 'jovita' });
    expect(h.jobs.failureAnnounced).toHaveBeenCalledTimes(1);
    // Not settled: the cost check goes on, and the job comes back in 30 seconds.
    expect(h.jobs.settled).not.toHaveBeenCalled();
    expect(h.jobs.release).toHaveBeenCalledWith(expect.objectContaining({ failureAnnouncedAt: expect.any(Date) }), 30_000);
  });

  it('tells it once, however many times the cost check comes round', async () => {
    const h = harness();
    await h.worker.settle({ ...failed, failureAnnouncedAt: new Date() });
    expect(h.invocations.completeToolMedia).not.toHaveBeenCalled();
    expect(h.jobs.release).toHaveBeenCalledWith(expect.anything(), 30_000);
  });

  it('sends the real cost later with the usual settlement, without the pending mark', async () => {
    const h = harness();
    await h.worker.settle({ ...failed, failureAnnouncedAt: new Date(), providerCostMicros: 120_000, billingState: 'measured' });
    expect(h.invocations.completeToolMedia).toHaveBeenCalledTimes(1);
    const sent = h.invocations.completeToolMedia.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toMatchObject({ state: 'failed', providerCostMicros: 120_000, errorKind: 'timing_conflict' });
    expect('costPending' in sent).toBe(false);
    expect(h.jobs.settled).toHaveBeenCalledWith(expect.anything(), 'tool:job_1:media_1');
  });

  it('tries again on the next pass when the server could not be reached, and never throws', async () => {
    const h = harness(async () => { throw new Error('connect ECONNREFUSED'); });
    await expect(h.worker.settle(failed)).resolves.toBeUndefined();
    expect(h.jobs.failureAnnounced).not.toHaveBeenCalled();
    expect(h.jobs.release).toHaveBeenCalledWith(expect.not.objectContaining({ failureAnnouncedAt: expect.anything() }), 30_000);
  });

  it('says nothing early for a job that is still running, succeeded, was cancelled, or is not a tool\'s', async () => {
    for (const job of [{ ...failed, providerState: 'running' }, { ...failed, providerState: 'succeeded' }, { ...failed, providerState: 'cancelled' },
      { ...failed, toolJobId: undefined }]) {
      const h = harness();
      await h.worker.settle(job);
      expect(h.invocations.completeToolMedia).not.toHaveBeenCalled();
      expect(h.jobs.release).toHaveBeenCalledWith(expect.anything(), 30_000);
    }
  });
});
