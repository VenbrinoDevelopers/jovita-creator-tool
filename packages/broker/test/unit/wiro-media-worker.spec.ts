import { describe, it, expect, vi, afterEach } from 'vitest';
import { MediaJobWorker, MediaRouteCompatibilityError } from '../../src/cloud/media/jobs/media-job.worker.js';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';

const T2V = 'bytedance/seedance-2-5-uncensored';
const REF = 'bytedance/seedance-v2-5-flash-reference-uncensored';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const done = (extra: Record<string, unknown> = {}) => ({ id: '7001', status: 'task_postprocess_end', elapsedseconds: '62', chargedcost: '0.339059',
  outputs: [{ name: '0.mp4', contenttype: 'video/mp4', url: 'https://cdn1.wiro.ai/x/0.mp4' }], ...extra });

afterEach(() => vi.unstubAllGlobals());

describe('tool compute on Wiro video', () => {
  function service() {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_w1', providerState: 'queued' })) };
    return { media, compute: new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  }
  const call = { ownerId: 'buyer', environment: 'testing', jobId: 'job_wiro12345', callId: 'video-1', kind: 'video', provider: 'wiro',
    key: `video:${T2V}:480p:second`, credentialCreatorId: 'dev-42',
    request: { model: T2V, resolution: '480p', duration: 5, prompt: 'She smiles', first_frame_attachment_id: 'att_face' },
    allowance: { units: 5, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
  it('queues Seedance 2.5 Uncensored as a Wiro media job on the developer\'s connection', async () => {
    const { media, compute } = service();
    expect(await compute.execute(call)).toEqual({ pending: 'media_w1', status: 'queued' });
    const queued = media.submit.mock.calls[0]![0] as any;
    expect([queued.provider, queued.model, queued.request.resolution]).toEqual(['wiro', T2V, '480p']);
    expect(queued.pricingSnapshot.credentialCreatorId).toBe('dev-42');
  });
  it('refuses Wiro models elsewhere, other models on Wiro, no developer connection, and unapproved seconds', async () => {
    const { media, compute } = service();
    await expect(compute.execute({ ...call, provider: 'openrouter' })).rejects.toThrow('Wiro only');
    await expect(compute.execute({ ...call, key: 'video:bytedance/seedance-2.5:480p:second', request: { ...call.request, model: 'bytedance/seedance-2.5' } })).rejects.toThrow('reviewed video models run on Wiro');
    await expect(compute.execute({ ...call, credentialCreatorId: undefined })).rejects.toThrow('own Wiro connection');
    await expect(compute.execute({ ...call, request: { ...call.request, duration: 6 } })).rejects.toThrow('approved');
    expect(media.submit).not.toHaveBeenCalled();
  });
});

describe('media worker on Wiro', () => {
  const baseJob = { jobId: 'media_w1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_wiro12345', provider: 'wiro', model: T2V,
    providerState: 'queued', assetState: 'pending', providerCostMicros: null, cancellationRequested: false,
    pricingSnapshot: { toolJob: true, allowance: { units: 5 }, credentialCreatorId: 'dev-42' } };
  const startPicture = { kind: 'video', model: T2V, resolution: '480p', duration: 5, prompt: 'She smiles', first_frame_attachment_id: 'att_face' };
  const edit = { kind: 'video', model: REF, resolution: '480p', duration: 5, prompt: 'Replace the person in [Video 1] with [Image 1]',
    source_video_attachment_id: 'att_clip', reference_attachment_ids: [{ kind: 'image', attachment_id: 'att_nova' }] };

  function harness(options: { task?: Record<string, unknown>; tasks?: Record<string, unknown>[]; request?: Record<string, unknown> } = {}) {
    const queue = [...(options.tasks ?? [])];
    const fetcher = vi.fn(async (url: unknown) => {
      const path = String(url);
      if (path.includes('/v1/Run/')) return json({ errors: [], taskid: '7001', socketaccesstoken: 't', result: true });
      if (path.endsWith('/v1/Task/Detail')) return json({ errors: [], tasklist: [queue.shift() ?? options.task ?? done()], result: true });
      if (path.endsWith('/v1/Task/Kill')) return json({ errors: [], result: true });
      if (path.startsWith('https://cdn1.wiro.ai/')) return new Response(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), { headers: { 'content-type': 'video/mp4' } });
      throw new Error(`unexpected ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const jobs = {
      transition: vi.fn(async (job: any, state: string, id?: string) => ({ ...job, providerState: state, ...(id ? { providerRequestId: id } : {}) })),
      terminal: vi.fn(async (job: any, state: string, evidence: any, code?: string) => ({ ...job, providerState: state, evidence, failureCode: code })),
      measure: vi.fn(async (job: any, micros: number, source: string) => ({ ...job, providerCostMicros: micros, costSource: source })),
      beginPoll: vi.fn(async (job: any) => ({ job })),
      finishPoll: vi.fn(async (job: any) => job),
      readWork: vi.fn(async () => ({ request: options.request ?? startPicture })),
      assetsReady: vi.fn(async (job: any, ids: string[]) => ({ ...job, assetState: 'ready', assetIds: ids })),
    };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const uploads = {
      storeWorkerOutput: vi.fn(async (_owner: string, file: any) => ({ attachmentId: `att_${String(file.sourceKey ?? 'out').split(':').pop()}` })),
      publishWorkerMediaMetadata: vi.fn(async () => undefined),
    };
    const sources = {
      resolve: vi.fn(async (_owner: string, id: string, kind: string) => ({ attachmentId: id, kind, url: `https://r2.example/${id}?sig=1`, mimeType: kind === 'video' ? 'video/mp4' : 'image/png', size: 10, sha256: 'a'.repeat(64) })),
      downloadTo: vi.fn(async () => undefined),
    };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: 5_000, width: 480, height: 854, hasAudio: true, hasVideo: true, container: 'mp4' })),
      prepare: vi.fn(async () => ({ metadata: { durationMs: 5_040, hasAudio: false, hasVideo: true, container: 'mp4' }, originalIsPlayback: true })),
    };
    const worker = new MediaJobWorker(jobs as never, credentials as never, uploads as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never);
    return { worker: worker as any, fetcher, jobs, credentials, processing };
  }
  const sent = (fetcher: ReturnType<typeof vi.fn>, part: string) => fetcher.mock.calls.filter(([url]) => String(url).includes(part));

  it('starts a start-picture run on the developer\'s Wiro key with a short-lived link', async () => {
    const h = harness();
    const job = await h.worker.dispatch(baseJob, startPicture);
    expect([job.providerState, job.providerRequestId]).toEqual(['running', '7001']);
    expect(h.credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'wiro');
    const [[url, init]] = sent(h.fetcher, '/v1/Run/') as [[string, RequestInit]];
    expect(url).toBe(`https://api.wiro.ai/v1/Run/${T2V}`);
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('test-only');
    expect(JSON.parse(String(init.body))).toMatchObject({ prompt: 'She smiles', resolution: '480p', duration: '5', generateAudio: 'false',
      inputImage: ['https://r2.example/att_face?sig=1'], inputImageLast: '', inputImageReference: '' });
    expect(h.jobs.transition.mock.calls.map(call => call[1])).toEqual(['dispatching', 'running']);
  });
  it('sends a clip and a reference picture to Flash Reference', async () => {
    const h = harness();
    await h.worker.dispatch({ ...baseJob, model: REF }, edit);
    const [[, init]] = sent(h.fetcher, '/v1/Run/') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body))).toMatchObject({ duration: '5', inputVideo: ['https://r2.example/att_clip?sig=1'], inputImage: ['https://r2.example/att_nova?sig=1'], inputAudio: '' });
  });
  it('sends a tool\'s single picture and voice to Flash as a reference picture and reference audio (talking video)', async () => {
    const h = harness();
    await h.worker.dispatch({ ...baseJob, model: REF }, { kind: 'video', model: REF, resolution: '480p', duration: 6, prompt: '[Image 1] says [Audio 1]',
      source_image_attachment_id: 'att_face', source_audio_attachment_id: 'att_voice' });
    const [[, init]] = sent(h.fetcher, '/v1/Run/') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body))).toMatchObject({ duration: '6', inputImage: ['https://r2.example/att_face?sig=1'], inputAudio: ['https://r2.example/att_voice?sig=1'], inputVideo: '' });
  });
  it('turns a start picture sent to Flash into a reference picture instead of refusing it', async () => {
    const h = harness();
    await h.worker.dispatch({ ...baseJob, model: REF }, { kind: 'video', model: REF, resolution: '480p', duration: 5, prompt: '[Image 1] smiles', first_frame_attachment_id: 'att_face' });
    const [[, init]] = sent(h.fetcher, '/v1/Run/') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body))).toMatchObject({ inputImage: ['https://r2.example/att_face?sig=1'], inputVideo: '', inputAudio: '' });
  });
  it('refuses before any paid run: wrong resolution, a clip on the start-picture model', async () => {
    const h = harness();
    await expect(h.worker.dispatch(baseJob, { ...startPicture, resolution: '360p' })).rejects.toMatchObject({ code: 'VIDEO_ROUTE_UNAVAILABLE' });
    await expect(h.worker.dispatch(baseJob, { ...startPicture, first_frame_attachment_id: undefined, source_video_attachment_id: 'att_clip' })).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_UNSUPPORTED' });
    expect(sent(h.fetcher, '/v1/Run/')).toHaveLength(0);
    expect(h.jobs.transition).not.toHaveBeenCalled();
  });
  it('records success at Wiro\'s real charge, without the output link', async () => {
    const h = harness();
    const job = await h.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '7001' });
    expect([job.providerState, job.providerCostMicros, job.costSource]).toEqual(['succeeded', 339_059, 'wiro_usage']);
    expect(JSON.stringify(h.jobs.terminal.mock.calls[0]![2])).not.toContain('cdn1.wiro.ai');
  });
  it('keeps waiting when Wiro says finished before attaching the video, and while the charge is not recorded', async () => {
    const early = harness({ task: done({ outputs: [], chargedcost: null }) });
    expect((await early.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '7001' })).providerState).toBe('running');
    const unpriced = harness({ task: done({ chargedcost: null }) });
    await expect(unpriced.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '7001' })).rejects.toThrow('not available yet');
  });
  it('settles a failed run at zero, and kills a running task the buyer cancelled', async () => {
    const failed = harness({ task: { id: '7001', status: 'task_cancel', chargedcost: '0' } });
    const job = await failed.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '7001' });
    expect([job.providerState, job.failureCode, job.providerCostMicros, job.costSource]).toEqual(['failed', 'PROVIDER_FAILED', 0, 'wiro_usage']);
    const cancelled = harness({ tasks: [{ id: '7001', status: 'task_start', chargedcost: null }, { id: '7001', status: 'task_cancel', chargedcost: '0' }] });
    const stopped = await cancelled.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '7001', cancellationRequested: true });
    expect(sent(cancelled.fetcher, '/v1/Task/Kill')).toHaveLength(1);
    expect([stopped.providerState, stopped.providerCostMicros]).toEqual(['cancelled', 0]);
  });
  it('downloads the finished video from Wiro storage and stores it', async () => {
    const h = harness();
    const job = await h.worker.persist({ ...baseJob, providerState: 'succeeded', providerRequestId: '7001', providerCostMicros: 339_059 }, startPicture);
    expect(job.assetState).toBe('ready');
    expect(sent(h.fetcher, 'https://cdn1.wiro.ai/')).toHaveLength(1);
    expect(h.processing.prepare).toHaveBeenCalledWith(expect.objectContaining({ kind: 'video', expectedDurationSeconds: 5 }));
  });
});
