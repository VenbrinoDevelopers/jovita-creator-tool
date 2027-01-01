import { describe, it, expect, vi, afterEach } from 'vitest';
import { RUNWARE_SOUND_ROUTES, isRunwareSoundModel, runwareSoundTask } from '../../src/cloud/media/jobs/runware-sound.client.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';

afterEach(() => vi.unstubAllGlobals());
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TASK = '13e17298-5017-431b-9530-1a080fe5833d';
const route = RUNWARE_SOUND_ROUTES['mirelo/sfx-1.5']!;

describe('Runware sound-effect tasks', () => {
  it('knows its route and builds the exact task', () => {
    expect(isRunwareSoundModel('mirelo/sfx-1.5')).toBe(true);
    expect(isRunwareSoundModel('sync/lipsync-2')).toBe(false);
    expect(runwareSoundTask(route, { taskUUID: TASK, prompt: ' A door closes. ', seconds: 3 })).toEqual({
      taskType: 'audioInference', taskUUID: TASK, model: 'mirelo:1@1', positivePrompt: 'A door closes.', duration: 3,
      deliveryMethod: 'async', outputType: 'URL', outputFormat: 'WAV', audioSettings: { sampleRate: 44100, channels: 2 }, includeCost: true, numberResults: 1,
    });
  });
  it('refuses lengths and descriptions the model cannot take', () => {
    const base = { taskUUID: TASK, prompt: 'Rain', seconds: 5 };
    for (const seconds of [0, 11, 2.5, NaN]) expect(() => runwareSoundTask(route, { ...base, seconds })).toThrow('1 to 10 whole seconds');
    expect(() => runwareSoundTask(route, { ...base, prompt: ' ' })).toThrow('2-3000 characters');
    expect(() => runwareSoundTask(route, { ...base, prompt: 'x'.repeat(3001) })).toThrow('2-3000 characters');
    expect(() => runwareSoundTask(route, { ...base, taskUUID: 'nope' })).toThrow('task id');
  });
});

describe('tool sound effects', () => {
  const call = { ownerId: 'buyer', environment: 'testing', jobId: 'job_sound12345', callId: 'sound-1', kind: 'audio', provider: 'runware',
    key: 'audio:mirelo/sfx-1.5:second', request: { prompt: 'Rain', duration: 5 }, allowance: { units: 5, unitCostUsdMicros: 0, ceilingUsdMicros: 0 }, credentialCreatorId: 'dev-42' };
  function service() {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_s1', providerState: 'queued' })) };
    return { media, compute: new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  }
  it('queues on the developer\'s Runware key', async () => {
    const { media, compute } = service();
    expect(await compute.execute(call as never)).toEqual({ pending: 'media_s1', status: 'queued' });
    expect((media.submit.mock.calls as any)[0][0]).toMatchObject({ provider: 'runware', model: 'mirelo/sfx-1.5', request: { kind: 'audio', prompt: 'Rain', duration: 5 }, pricingSnapshot: { credentialCreatorId: 'dev-42' } });
  });
  it('refuses another provider, no developer key, and more seconds than approved', async () => {
    const { media, compute } = service();
    await expect(compute.execute({ ...call, provider: 'openrouter' } as never)).rejects.toThrow('Runware only');
    await expect(compute.execute({ ...call, credentialCreatorId: undefined } as never)).rejects.toThrow('own Runware connection');
    await expect(compute.execute({ ...call, request: { prompt: 'Rain', duration: 6 } } as never)).rejects.toThrow('approved units');
    expect(media.submit).not.toHaveBeenCalled();
  });
});

describe('media worker on Runware sound effects', () => {
  const baseJob = { jobId: 'media_s1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_sound12345', provider: 'runware', model: 'mirelo/sfx-1.5', operationId: 'generate',
    providerState: 'queued', assetState: 'pending', providerCostMicros: null, pricingSnapshot: { toolJob: true, allowance: { units: 5 }, credentialCreatorId: 'dev-42' } };
  const request = { kind: 'audio', model: 'mirelo/sfx-1.5', prompt: 'Rain on a window', duration: 5, route_id: 'x' };
  function harness(link = 'https://am.runware.ai/audio/sound.wav', status?: unknown) {
    const sent: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url) === 'https://api.runware.ai/v1') {
        const [task] = JSON.parse(String(init!.body)); sent.push(task);
        return task.taskType === 'getResponse' ? json(status ?? { data: [{ taskType: 'audioInference', taskUUID: task.taskUUID, status: 'success', audioURL: link, cost: 0.05 }] })
          : json({ data: [{ taskUUID: task.taskUUID, status: 'processing' }] });
      }
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), { headers: { 'content-type': 'audio/wav' } });
    }));
    const jobs = {
      transition: vi.fn(async (job: any, state: string, id?: string) => ({ ...job, providerState: state, ...(id ? { providerRequestId: id } : {}) })),
      terminal: vi.fn(async (job: any, state: string, evidence: any, code?: string) => ({ ...job, providerState: state, evidence, failureCode: code })),
      measure: vi.fn(async (job: any, micros: number, source: string) => ({ ...job, providerCostMicros: micros, costSource: source })),
      beginPoll: vi.fn(async (job: any) => ({ job })), finishPoll: vi.fn(async (job: any) => job),
      readWork: vi.fn(async () => ({ request })), release: vi.fn(async () => undefined), heartbeat: vi.fn(async () => undefined),
      assetsReady: vi.fn(async (job: any, ids: string[]) => ({ ...job, assetState: 'ready', assetIds: ids })),
    };
    const uploads = { storeWorkerOutput: vi.fn(async () => ({ attachmentId: 'att_sound' })), publishWorkerMediaMetadata: vi.fn(async () => undefined) };
    const processing = { prepare: vi.fn(async () => ({ metadata: { durationMs: 5000, hasAudio: true, hasVideo: false, container: 'wav' }, originalIsPlayback: true })) };
    const worker = new MediaJobWorker(jobs as never, { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) } as never, uploads as never, {} as never, processing as never, {} as never, {} as never, {} as never, {} as never) as any;
    worker.settle = vi.fn(async () => undefined);
    return { worker, sent, jobs, uploads };
  }
  it('runs a queued job all the way to a stored WAV with Runware\'s cost', async () => {
    const h = harness();
    await h.worker.process(baseJob);
    expect(h.sent[0]).toMatchObject({ taskType: 'audioInference', positivePrompt: 'Rain on a window', duration: 5 });
    expect(h.jobs.measure).toHaveBeenCalledWith(expect.anything(), 50_000, 'runware_usage');
    expect((h.uploads.storeWorkerOutput.mock.calls as any)[0][1]).toMatchObject({ fileName: 'sound.wav', kind: 'audio', mimeType: 'audio/wav' });
    expect(h.jobs.assetsReady).toHaveBeenCalledWith(expect.anything(), ['att_sound']);
    expect(h.worker.settle).toHaveBeenCalledWith(expect.objectContaining({ providerState: 'succeeded', assetState: 'ready' }));
  });
  it('sends nothing paid for a source file or too many seconds', async () => {
    const h = harness();
    await expect(h.worker.dispatch(baseJob, { ...request, source_audio_attachment_id: 'att_x' })).rejects.toMatchObject({ code: 'SOUND_INPUT_UNSUPPORTED' });
    await expect(h.worker.dispatch(baseJob, { ...request, duration: 6 })).rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    await expect(h.worker.dispatch(baseJob, { ...request, prompt: '' })).rejects.toMatchObject({ code: 'SOUND_INPUT_INVALID' });
    expect(h.sent).toHaveLength(0);
  });
  it('settles a failed task at zero and refuses a link outside Runware\'s storage', async () => {
    const failed = harness(undefined, { data: [], errors: [{ code: 'timeoutProvider', status: 'error', taskUUID: TASK }] });
    const lost = await failed.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: TASK });
    expect([lost.providerState, lost.providerCostMicros]).toEqual(['failed', 0]);
    const elsewhere = harness('https://evil.example/sound.wav');
    await expect(elsewhere.worker.persistRunwareSound({ ...baseJob, providerRequestId: TASK })).rejects.toThrow('expected storage');
  });
});
