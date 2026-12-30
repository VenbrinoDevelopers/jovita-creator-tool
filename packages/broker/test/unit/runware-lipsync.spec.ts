import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  RUNWARE_LIPSYNC_ROUTES, RunwareClient, isRunwareLipsyncModel, runwareCostMicros, runwareEvidence, runwareLipsyncTask, runwareTaskResult,
} from '../../src/cloud/media/jobs/runware-lipsync.client.js';
import { classifyMediaFailure } from '../../src/cloud/media/jobs/media-failure.js';
import { MediaProviderRejection } from '../../src/cloud/media/jobs/openrouter-media.client.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { runCredentialTest } from '../../src/operations/credential-test.definitions.js';
import { ProviderOutcomeUnknownError } from '../../src/cloud/saas-store/capabilities/capability-operation.types.js';

afterEach(() => vi.unstubAllGlobals());
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TASK = '13e17298-5017-431b-9530-1a080fe5833d';
const lipsync2 = RUNWARE_LIPSYNC_ROUTES['sync/lipsync-2']!;
const links = { taskUUID: TASK, videoUrl: 'https://r2.example/clip.mp4?sig=1', audioUrl: 'https://r2.example/voice.mp3?sig=1' };
// As Runware documents it (28 Nov 2026).
const success = { data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoUUID: 'b7db282d-2943-4f12-992f-77df3ad3ec71',
  videoURL: 'https://vm.runware.ai/video/os/a14d18/ws/2/vi/b7db282d.mp4', cost: 0.44 }] };

describe('Runware lip-sync routes', () => {
  it('knows the four reviewed lip-sync models', () => {
    for (const model of ['sync/lipsync-2', 'sync/lipsync-2-pro', 'sync/sync-3', 'prunaai/p-video-2-pro-lipsync']) expect(isRunwareLipsyncModel(model)).toBe(true);
    expect(isRunwareLipsyncModel('bytedance/seedance-2.0')).toBe(false);
    expect(RUNWARE_LIPSYNC_ROUTES['prunaai/p-video-2-pro-lipsync']!.maxSeconds).toBe(60);
  });
  it('builds the exact Runware task for each settings family', () => {
    expect(runwareLipsyncTask(lipsync2, links)).toEqual({ taskType: 'videoInference', taskUUID: TASK, model: 'sync:lipsync-2@1',
      inputs: { video: links.videoUrl, audio: links.audioUrl }, deliveryMethod: 'async', outputType: 'URL', outputFormat: 'MP4', includeCost: true, numberResults: 1,
      providerSettings: { sync: { syncMode: 'cut_off', activeSpeakerDetection: true, occlusionDetectionEnabled: true } } });
    expect(runwareLipsyncTask(RUNWARE_LIPSYNC_ROUTES['sync/sync-3']!, { ...links, syncMode: 'remap', temperature: 0.6 }).settings)
      .toEqual({ syncMode: 'remap', mode: 'lips', occlusionDetection: true, activeSpeakerDetection: { autoDetect: true }, temperature: 0.6 });
    const pvideo = runwareLipsyncTask(RUNWARE_LIPSYNC_ROUTES['prunaai/p-video-2-pro-lipsync']!, links);
    expect(pvideo.model).toBe('prunaai:p-video@2-pro-lipsync');
    expect('settings' in pvideo || 'providerSettings' in pvideo).toBe(false);
  });
  it('refuses bad settings and links', () => {
    expect(() => runwareLipsyncTask(lipsync2, { ...links, syncMode: 'loop' })).toThrow('sync mode');
    expect(() => runwareLipsyncTask(lipsync2, { ...links, temperature: 2 })).toThrow('between 0 and 1');
    expect(() => runwareLipsyncTask(lipsync2, { ...links, videoUrl: 'http://x/a.mp4' })).toThrow('HTTPS');
    expect(() => runwareLipsyncTask(RUNWARE_LIPSYNC_ROUTES['prunaai/p-video-2-pro-lipsync']!, { ...links, syncMode: 'remap' })).toThrow('no settings');
  });
  it('reads success, errors and processing for its own task, with the cost and no link in evidence', () => {
    expect(runwareTaskResult(success, TASK).state).toBe('completed');
    expect(runwareTaskResult({ data: [{ taskUUID: TASK, status: 'processing', progress: 40 }] }, TASK).state).toBe('running');
    expect(runwareTaskResult({ data: [], errors: [{ code: 'timeoutProvider', status: 'error', taskUUID: TASK }] }, TASK).state).toBe('failed');
    expect(runwareTaskResult({ data: [{ taskUUID: 'other', status: 'success', videoURL: 'https://vm.runware.ai/x.mp4' }] }, TASK).state).toBe('running');
    expect(runwareCostMicros(success.data[0]!)).toBe(440_000);
    const evidence = runwareEvidence('completed', success.data[0]!, TASK);
    expect(evidence).toEqual({ id: TASK, status: 'completed', cost_micros: 440_000 });
  });
});

describe('Runware client', () => {
  it('sends one task with the developer\'s key and never resends an unproven one', async () => {
    const fetcher = vi.fn(async () => json({ data: [{ taskUUID: TASK, status: 'processing' }] }));
    const client = new RunwareClient('test-only', fetcher as never);
    await client.submit(runwareLipsyncTask(lipsync2, links));
    const [[url, init]] = fetcher.mock.calls as unknown as [[string, RequestInit]];
    expect(url).toBe('https://api.runware.ai/v1');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-only');
    expect(JSON.parse(String(init.body))).toHaveLength(1);
    const lost = new RunwareClient('test-only', vi.fn(async () => { throw new Error('socket'); }) as never);
    await expect(lost.submit(runwareLipsyncTask(lipsync2, links))).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
    const down = new RunwareClient('test-only', vi.fn(async () => json({}, 502)) as never);
    await expect(down.submit(runwareLipsyncTask(lipsync2, links))).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
  });
  it('reads a refused task (no balance) as a rejection, and a not-yet-listed task as running', async () => {
    const broke = new RunwareClient('test-only', vi.fn(async () => json({ errors: [{ code: 'insufficientCredits', message: 'Top up' }] }, 402)) as never);
    await expect(broke.submit(runwareLipsyncTask(lipsync2, links))).rejects.toMatchObject({ status: 402, providerCode: 'insufficientCredits' });
    const early = new RunwareClient('test-only', vi.fn(async () => json({ errors: [{ code: 'taskNotFound', taskUUID: TASK }] })) as never);
    expect((await early.status(TASK)).state).toBe('running');
  });
  it('reads a failed task answered with HTTP 400 as the task failing, with its reason', async () => {
    // Production, 29 Dec 2026: read as a refusal of the question, this was retried 50 times and the job parked.
    const failed = new RunwareClient('test-only', vi.fn(async () => json({ errors: [{ code: 'rejectedContent', message: 'The input was flagged by moderation. See https://runware.ai/docs', taskUUID: TASK, taskType: 'videoInference' }] }, 400)) as never);
    const result = await failed.status(TASK);
    expect(result.state).toBe('failed');
    expect(runwareEvidence(result.state, result.item, TASK)).toEqual({ id: TASK, status: 'failed', provider_code: 'rejectedContent', provider_message: 'The input was flagged by moderation. See [URL]' });
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_FAILED', evidence: runwareEvidence(result.state, result.item, TASK) }).kind).toBe('safety');
    // A task Runware does not list yet is still starting, whatever status the answer carries.
    const early = new RunwareClient('test-only', vi.fn(async () => json({ errors: [{ code: 'taskNotFound', taskUUID: TASK }] }, 400)) as never);
    expect((await early.status(TASK)).state).toBe('running');
    // Our key, our money, a rate limit, a server fault or an answer with nothing in it are not the task failing.
    for (const [status, body] of [[401, { errors: [{ code: 'invalidApiKey', message: 'x' }] }], [402, { errors: [{ code: 'insufficientCredits', message: 'x' }] }],
      [429, { errors: [{ code: 'serviceOverloaded', message: 'x' }] }], [502, { errors: [{ code: 'unavailableProvider', message: 'x' }] }], [400, {}]] as const) {
      const client = new RunwareClient('test-only', vi.fn(async () => json(body, status)) as never);
      await expect(client.status(TASK)).rejects.toBeInstanceOf(MediaProviderRejection);
    }
  });

  it('downloads only from Runware storage', async () => {
    const client = new RunwareClient('test-only', vi.fn(async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'video/mp4' } })) as never);
    await expect(client.videoContent({ videoURL: 'https://evil.example/x.mp4' })).rejects.toThrow('expected storage');
    expect((await client.videoContent(success.data[0]!)).ok).toBe(true);
  });
});

describe('tool compute and credentials for Runware', () => {
  const service = () => {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_l1', providerState: 'queued' })) };
    return { media, compute: new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  };
  const call = { ownerId: 'buyer', environment: 'testing', jobId: 'job_dub123456', callId: 'lipsync-1', kind: 'video', provider: 'runware',
    key: 'video:sync/lipsync-2:source:second', credentialCreatorId: 'dev-42',
    request: { model: 'sync/lipsync-2', duration: 20, source_video_attachment_id: 'att_clip', source_audio_attachment_id: 'att_voice' },
    allowance: { units: 20, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
  it('queues lip-sync on the developer\'s Runware key', async () => {
    const { media, compute } = service();
    expect(await compute.execute(call)).toEqual({ pending: 'media_l1', status: 'queued' });
    expect(media.submit.mock.calls[0]![0]).toMatchObject({ provider: 'runware', model: 'sync/lipsync-2', pricingSnapshot: { credentialCreatorId: 'dev-42' } });
  });
  it('refuses lip-sync elsewhere, other models on Runware, no developer key, and too many seconds', async () => {
    const { media, compute } = service();
    await expect(compute.execute({ ...call, provider: 'openrouter' })).rejects.toThrow('Runware only');
    await expect(compute.execute({ ...call, key: 'video:bytedance/seedance-2.0:720p:second', request: { ...call.request, model: 'bytedance/seedance-2.0' } })).rejects.toThrow('reviewed lip-sync');
    await expect(compute.execute({ ...call, credentialCreatorId: undefined })).rejects.toThrow('own Runware connection');
    await expect(compute.execute({ ...call, request: { ...call.request, duration: 21 } })).rejects.toThrow('approved units');
    expect(media.submit).not.toHaveBeenCalled();
  });
  it('tests a Runware key with a free task lookup', async () => {
    const fetcher = vi.fn(async () => json({ errors: [{ code: 'taskNotFound' }] }));
    vi.stubGlobal('fetch', fetcher);
    await runCredentialTest('runware', { apiKey: 'key' });
    const [[url, init]] = fetcher.mock.calls as unknown as [[string, RequestInit]];
    expect(url).toBe('https://api.runware.ai/v1');
    expect(JSON.parse(String(init.body))[0].taskType).toBe('getResponse');
    vi.stubGlobal('fetch', vi.fn(async () => json({ errors: [{ code: 'invalidApiKey' }] }, 401)));
    await expect(runCredentialTest('runware', { apiKey: 'bad' })).rejects.toThrow('HTTP 401');
  });
});

describe('media worker on Runware lip-sync', () => {
  const baseJob = { jobId: 'media_l1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_dub123456', provider: 'runware', model: 'sync/lipsync-2',
    providerState: 'queued', assetState: 'pending', providerCostMicros: null, pricingSnapshot: { toolJob: true, allowance: { units: 20 }, credentialCreatorId: 'dev-42' } };
  const request = { kind: 'video', model: 'sync/lipsync-2', resolution: 'source', duration: 20, source_video_attachment_id: 'att_clip', source_audio_attachment_id: 'att_voice' };
  function harness(options: { videoMs?: number; status?: Record<string, unknown>; hasAudio?: boolean } = {}) {
    const sent: any[] = [];
    const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = String(url);
      if (path === 'https://api.runware.ai/v1') {
        const tasks = JSON.parse(String(init!.body));
        sent.push(tasks[0]);
        if (tasks[0].taskType === 'getResponse') return json(options.status ?? { data: [{ ...success.data[0], taskUUID: tasks[0].taskUUID }] });
        return json({ data: [{ taskUUID: tasks[0].taskUUID, status: 'processing' }] });
      }
      if (path.startsWith('https://vm.runware.ai/')) return new Response(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), { headers: { 'content-type': 'video/mp4' } });
      throw new Error(`unexpected ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const jobs = {
      transition: vi.fn(async (job: any, state: string, id?: string) => ({ ...job, providerState: state, ...(id ? { providerRequestId: id } : {}) })),
      terminal: vi.fn(async (job: any, state: string, evidence: any, code?: string) => ({ ...job, providerState: state, evidence, failureCode: code })),
      measure: vi.fn(async (job: any, micros: number, source: string) => ({ ...job, providerCostMicros: micros, costSource: source })),
      beginPoll: vi.fn(async (job: any) => ({ job })), finishPoll: vi.fn(async (job: any) => job),
      readWork: vi.fn(async () => ({ request })),
      assetsReady: vi.fn(async (job: any, ids: string[]) => ({ ...job, assetState: 'ready', assetIds: ids })),
    };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const uploads = { storeWorkerOutput: vi.fn(async (_o: string, file: any) => ({ attachmentId: `att_${String(file.sourceKey).split(':').pop()}` })), publishWorkerMediaMetadata: vi.fn(async () => undefined) };
    const sources = {
      resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: `https://r2.example/${id}?sig=1`, mimeType: kind === 'video' ? 'video/mp4' : 'audio/mpeg', size: 10, sha256: 'a'.repeat(64) })),
      downloadTo: vi.fn(async () => undefined),
    };
    const processing = {
      probe: vi.fn(async (_p: string, kind: string) => ({ durationMs: kind === 'video' ? options.videoMs ?? 19_600 : 21_000, hasAudio: true, hasVideo: kind === 'video' })),
      drivingVoice: vi.fn(async (_p: string, directory: string) => ({ path: `${directory}/driving-voice.mp3`, fileName: 'driving-voice.mp3', mimeType: 'audio/mpeg', kind: 'audio', size: 5, sha256: 'b'.repeat(64) })),
      prepare: vi.fn(async () => ({ metadata: { durationMs: 19_600, hasAudio: options.hasAudio ?? true, hasVideo: true, container: 'mp4' }, originalIsPlayback: true })),
    };
    const worker = new MediaJobWorker(jobs as never, credentials as never, uploads as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never) as any;
    return { worker, sent, jobs, credentials, uploads };
  }

  it('sends the clip and the voice as MP3 with the developer\'s key, and remembers the task id', async () => {
    const h = harness();
    const job = await h.worker.dispatch(baseJob, { ...request, sync_mode: 'remap' });
    expect(h.credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'runware');
    expect(h.sent[0]).toMatchObject({ taskType: 'videoInference', model: 'sync:lipsync-2@1',
      inputs: { video: 'https://r2.example/att_clip?sig=1', audio: 'https://r2.example/att_lipsync-voice?sig=1' }, providerSettings: { sync: { syncMode: 'remap' } } });
    expect([job.providerState, job.providerRequestId]).toEqual(['running', h.sent[0].taskUUID]);
  });
  it('refuses a clip longer than the approved seconds or the model, before any paid task', async () => {
    const over = harness({ videoMs: 25_000 });
    await expect(over.worker.dispatch(baseJob, request)).rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    const pvideo = harness({ videoMs: 61_000 });
    await expect(pvideo.worker.dispatch({ ...baseJob, model: 'prunaai/p-video-2-pro-lipsync', pricingSnapshot: { ...baseJob.pricingSnapshot, allowance: { units: 90 } } },
      { ...request, model: 'prunaai/p-video-2-pro-lipsync' })).rejects.toMatchObject({ code: 'VIDEO_TOO_LONG' });
    const noVoice = harness();
    await expect(noVoice.worker.dispatch(baseJob, { ...request, source_audio_attachment_id: undefined })).rejects.toMatchObject({ code: 'LIPSYNC_VOICE_REQUIRED' });
    for (const h of [over, pvideo, noVoice]) expect(h.sent).toHaveLength(0);
  });
  it('polls to success with Runware\'s cost, and settles a failed task at zero', async () => {
    const h = harness();
    const job = await h.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: TASK });
    expect([job.providerState, job.providerCostMicros, job.costSource]).toEqual(['succeeded', 440_000, 'runware_usage']);
    const failed = harness({ status: { data: [], errors: [{ code: 'timeoutProvider', status: 'error', taskUUID: TASK }] } });
    const lost = await failed.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: TASK });
    expect([lost.providerState, lost.failureCode, lost.providerCostMicros]).toEqual(['failed', 'PROVIDER_FAILED', 0]);
  });
  it('stores the finished video and refuses one without its voice track', async () => {
    const done = { ...baseJob, providerState: 'succeeded', providerRequestId: TASK, providerCostMicros: 440_000 };
    expect((await harness().worker.persist(done, request)).assetState).toBe('ready');
    await expect(harness({ hasAudio: false }).worker.persist(done, request)).rejects.toMatchObject({ code: 'LIPSYNC_AUDIO_MISSING' });
  });
});
