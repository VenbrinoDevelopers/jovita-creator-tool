import { describe, it, expect, vi, afterEach } from 'vitest';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

/**
 * OpenRouter's cost record for a speech generation can take minutes to appear (its /generation lookup answers 404
 * until then). The voice is handed to the tool first; the cost only gates settlement (5 Dec 2026: an AI Podcast
 * run timed out waiting on a voice that was already made and saved).
 */
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(253, 1)]);
afterEach(() => vi.unstubAllGlobals());

const job = { jobId: 'media_v1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_v1', provider: 'openrouter', model: 'elevenlabs/eleven-v3',
  providerState: 'queued', assetState: 'pending', assetIds: [], providerCostMicros: null, providerRequestId: null, cancellationRequested: false,
  pricingSnapshot: { toolJob: true, allowance: { units: 5 }, credentialCreatorId: 'dev-42' } };
const request = { kind: 'audio', model: 'elevenlabs/eleven-v3', input: 'Okay, real talk.', voice: 'george', duration: 5, route_id: 'audio:elevenlabs/eleven-v3:second' };

function harness(costReady: () => boolean) {
  const order: string[] = [];
  const fetcher = vi.fn(async (url: unknown) => {
    const path = String(url);
    if (path.includes('/models?output_modalities=speech')) return json({ data: [{ id: 'elevenlabs/eleven-v3', supported_voices: ['george'] }] });
    if (path.includes('/models/elevenlabs/eleven-v3/endpoints')) return json({ data: { id: 'elevenlabs/eleven-v3', endpoints: [{ provider_name: 'ElevenLabs' }] } });
    if (path.endsWith('/audio/speech')) {
      return new Response(Uint8Array.from(mp3), { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(mp3.length), 'x-generation-id': 'gen-tts-1' } });
    }
    if (path.includes('/generation?id=gen-tts-1')) {
      order.push('cost');
      return costReady() ? json({ data: { id: 'gen-tts-1', total_cost: 0.0125 } }) : json({ error: { code: 404, message: 'Generation not found' } }, 404);
    }
    throw new Error(`unexpected ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  let saved: { bytes: Buffer; evidence: Record<string, unknown> } | null = null;
  const jobs = {
    transition: vi.fn(async (j: any, state: string, providerRequestId?: string) => ({ ...j, providerState: state, ...(providerRequestId ? { providerRequestId } : {}) })),
    terminal: vi.fn(async (j: any, state: string) => ({ ...j, providerState: state })),
    saveAudioResult: vi.fn(async (_j: any, bytes: Buffer, evidence: Record<string, unknown>) => { saved = { bytes, evidence }; }),
    readAudioResult: vi.fn(async () => saved),
    measure: vi.fn(async (j: any, micros: number) => ({ ...j, providerCostMicros: micros, billingState: 'measured' })),
  };
  const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
  const worker = new MediaJobWorker(jobs as never, credentials as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
  worker.persistSpeechAudio = vi.fn(async (j: any) => { order.push('persist'); return { ...j, assetState: 'ready', assetIds: ['att_voice'] }; });
  return { worker, jobs, order };
}

describe('speech is delivered before its cost is known', () => {
  it('a 404 from the cost lookup still hands the saved voice over, unmeasured', async () => {
    const h = harness(() => false);
    const done = await h.worker.dispatch(job, request);
    expect(done.assetState).toBe('ready');
    expect(done.assetIds).toEqual(['att_voice']);
    expect(done.providerCostMicros).toBeNull();
    expect(h.order).toEqual(['persist', 'cost']);
    expect(h.jobs.measure).not.toHaveBeenCalled();
  });

  it('a later lease measures the cost once OpenRouter has it, without saving the voice again', async () => {
    let ready = false;
    const h = harness(() => ready);
    const delivered = await h.worker.dispatch(job, request);
    // Still not there on the next lease: nothing breaks, nothing is re-sent.
    const again = await h.worker.recoverSynchronousPersistence(delivered, request);
    expect(again.providerCostMicros).toBeNull();
    ready = true;
    const measured = await h.worker.recoverSynchronousPersistence(again, request);
    expect(measured.providerCostMicros).toBe(12500);
    expect(h.worker.persistSpeechAudio).toHaveBeenCalledTimes(1);
  });

  it('a voice saved before a crash is delivered on recovery even while the cost lookup says 404', async () => {
    const h = harness(() => false);
    await h.jobs.saveAudioResult(job, mp3, { generation_id: 'gen-tts-1', audio_format: 'mp3' });
    const recovered = await h.worker.recoverSynchronousPersistence({ ...job, providerState: 'succeeded', providerRequestId: 'gen-tts-1' }, request);
    expect(recovered.assetState).toBe('ready');
    expect(recovered.providerCostMicros).toBeNull();
  });
});
