import { describe, it, expect, vi } from 'vitest';
import {
  MonidVideoClient, MONID_VIDEO_ROUTES, isMonidVideoModel, monidListedMicrosPerSecond, monidRunCostMicros,
  monidTalkingSeconds, monidVideoEvidence, monidVideoState, monidVideoLink, monidVideoRoute,
} from '../../src/cloud/media/jobs/monid-video.client.js';
import { MediaProviderRejection } from '../../src/cloud/media/jobs/openrouter-media.client.js';
import { MediaJobWorker, MediaRouteCompatibilityError, MediaOutputValidationError } from '../../src/cloud/media/jobs/media-job.worker.js';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { ProviderOutcomeUnknownError } from '../../src/cloud/saas-store/capabilities/capability-operation.types.js';

const wan = MONID_VIDEO_ROUTES['alibaba/wan2.7-i2v']!;
const price = (perSecond: number) => ({ price: { type: 'PER_UNIT_MATRIX', variants: [
  { when: { resolution: '720P' }, price: { type: 'PER_UNIT', amount: { value: perSecond, currency: 'USD' }, per: 1, unit: 'second' } },
  { when: { resolution: '1080P' }, price: { type: 'PER_UNIT', amount: { value: 0.15, currency: 'USD' }, per: 1, unit: 'second' } },
] } });
const VIDEO_URL = 'https://dashscope-463f.oss-accelerate.aliyuncs.com/1d/4b/video.mp4?Expires=1&Signature=secret';
const completed = (extra: Record<string, unknown> = {}) => ({
  runId: '01M857Y90XPXVFB2QQMC7A3135', status: 'COMPLETED', cost: { value: 0.6, currency: 'USD' }, billedUnits: 6,
  output: { usage: { output_video_duration: 6 }, output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: VIDEO_URL } }, ...extra,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Monid video helpers', () => {
  it('knows only the reviewed Wan 2.7 route, at 720p, 2-15 s', () => {
    expect(isMonidVideoModel('alibaba/wan2.7-i2v')).toBe(true);
    expect(isMonidVideoModel('heygen/heygen-avatar-6')).toBe(false);
    expect(isMonidVideoModel('alibaba/wan-3.0')).toBe(false);
    expect(wan.resolutions['720p']).toEqual({ monid: '720P', maxMicrosPerSecond: 100_000 });
    expect([wan.minSeconds, wan.maxSeconds]).toEqual([2, 15]);
  });
  it('asks for the voice length in whole seconds, at least 2', () => {
    expect(monidTalkingSeconds(wan, 5_380)).toBe(6);
    expect(monidTalkingSeconds(wan, 6_000)).toBe(6);
    expect(monidTalkingSeconds(wan, 800)).toBe(2);
    expect(() => monidTalkingSeconds(wan, 0)).toThrow();
  });
  it('reads the reported USD cost and the listed per-second price', () => {
    expect(monidRunCostMicros(completed())).toBe(600_000);
    expect(monidRunCostMicros({ cost: { value: 0, currency: 'USD' } })).toBe(0);
    expect(monidRunCostMicros({ status: 'RUNNING' })).toBeNull();
    expect(monidRunCostMicros({ cost: { value: 1, currency: 'EUR' } })).toBeNull();
    expect(monidListedMicrosPerSecond(price(0.1), '720P')).toBe(100_000);
    expect(monidListedMicrosPerSecond(price(0.1), '1080P')).toBe(150_000);
    expect(monidListedMicrosPerSecond({}, '720P')).toBeNull();
  });
  it('is done only when the provider task succeeded with a video, and never keeps the link', () => {
    expect(monidVideoState({ status: 'RUNNING' })).toBe('running');
    expect(monidVideoState({ status: 'PENDING' })).toBe('running');
    expect(monidVideoState({ status: 'FAILED' })).toBe('failed');
    expect(monidVideoState(completed())).toBe('completed');
    expect(monidVideoState(completed({ output: { output: { task_status: 'FAILED', code: 'DataInspectionFailed' } } }))).toBe('failed');
    const evidence = monidVideoEvidence(completed());
    expect(evidence).toMatchObject({ id: '01M857Y90XPXVFB2QQMC7A3135', status: 'completed', cost_micros: 600_000, output_seconds: 6, task_id: 'task-1' });
    expect(JSON.stringify(evidence)).not.toContain('aliyuncs');
    expect(JSON.stringify(evidence)).not.toContain('Signature');
  });
});

describe('Monid video client', () => {
  it('starts one run with the exact Wan body and never retries an unproven POST', async () => {
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => json({ runId: 'run_1', status: 'RUNNING' }, 202));
    const client = new MonidVideoClient('test-only', fetcher as never);
    const body = { prompt: 'Talks', media: [{ type: 'first_frame', url: 'https://r2/face' }, { type: 'driving_audio', url: 'https://r2/voice' }], resolution: '720P', duration: 6, prompt_extend: false };
    expect((await client.submitVideo(wan, body)).runId).toBe('run_1');
    const [url, init] = fetcher.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.monid.ai/v1/run');
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'alibaba', endpoint: '/v1/video/wan2.7-i2v', input: { body } });
    await expect(new MonidVideoClient('k', (async () => json({}, 502)) as never).submitVideo(wan, body)).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
    await expect(new MonidVideoClient('k', (async () => { throw new Error('reset'); }) as never).submitVideo(wan, body)).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
    await expect(new MonidVideoClient('k', (async () => json({ status: 'RUNNING' })) as never).submitVideo(wan, body)).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
    const refused = new MonidVideoClient('k', (async () => json({ error: { code: 'INSUFFICIENT_BALANCE', message: 'Top up' } }, 402)) as never);
    await expect(refused.submitVideo(wan, body)).rejects.toMatchObject({ status: 402, providerCode: 'INSUFFICIENT_BALANCE' });
    await expect(refused.submitVideo(wan, body)).rejects.toBeInstanceOf(MediaProviderRejection);
  });
  it('reads a run that is not visible yet as still running', async () => {
    const client = new MonidVideoClient('k', (async () => json({}, 404)) as never);
    expect(monidVideoState(await client.videoStatus('run_1'))).toBe('running');
    await expect(client.videoStatus('../etc')).rejects.toThrow('Invalid');
  });
  it('downloads the video only from Alibaba result storage over HTTPS', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]), { headers: { 'content-type': 'video/mp4' } }));
    const client = new MonidVideoClient('k', fetcher as never);
    await client.videoContent(completed());
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toContain('aliyuncs.com');
    for (const link of ['http://x.aliyuncs.com/v.mp4', 'https://evil.example/v.mp4', 'https://aliyuncs.com.evil.example/v.mp4']) {
      await expect(client.videoContent(completed({ output: { output: { task_status: 'SUCCEEDED', video_url: link } } }))).rejects.toThrow();
    }
    await expect(client.videoContent({ status: 'RUNNING' })).rejects.toThrow('not ready');
  });
});

describe('tool compute on Monid video', () => {
  function service() {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_wan1', providerState: 'queued' })) };
    return { media, compute: new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  }
  const call = { ownerId: 'buyer', environment: 'testing', jobId: 'job_native123', callId: 'talking-avatar-1', kind: 'video', provider: 'monid',
    key: 'video:alibaba/wan2.7-i2v:720p:second', credentialCreatorId: 'dev-42',
    request: { model: 'alibaba/wan2.7-i2v', resolution: '720p', duration: 6, prompt: 'Talks', source_image_attachment_id: 'att_f', source_audio_attachment_id: 'att_v' },
    allowance: { units: 6, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
  it('queues a Wan talking video as a Monid media job on the developer\'s connection', async () => {
    const { media, compute } = service();
    expect(await compute.execute(call)).toEqual({ pending: 'media_wan1', status: 'queued' });
    const queued = media.submit.mock.calls[0]![0] as any;
    expect([queued.provider, queued.model, queued.request.resolution]).toEqual(['monid', 'alibaba/wan2.7-i2v', '720p']);
    expect(queued.pricingSnapshot.credentialCreatorId).toBe('dev-42');
  });
  it('refuses Wan off Monid, Monid for other video models, and Monid video without the developer\'s connection', async () => {
    const { media, compute } = service();
    await expect(compute.execute({ ...call, provider: 'openrouter' })).rejects.toThrow('Monid only');
    await expect(compute.execute({ ...call, key: 'video:kwaivgi/kling-v3.0-std:720p:second', request: { ...call.request, model: 'kwaivgi/kling-v3.0-std' } })).rejects.toThrow('reviewed video and sound models');
    await expect(compute.execute({ ...call, credentialCreatorId: undefined })).rejects.toThrow('own Monid connection');
    await expect(compute.execute({ ...call, request: { ...call.request, duration: 7 } })).rejects.toThrow('approved');
    expect(media.submit).not.toHaveBeenCalled();
  });
});

describe('media worker on Monid Wan 2.7', () => {
  const baseJob = { jobId: 'media_wan1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_native123', provider: 'monid', model: 'alibaba/wan2.7-i2v',
    providerState: 'queued', assetState: 'pending', providerCostMicros: null,
    pricingSnapshot: { toolJob: true, allowance: { units: 6 }, credentialCreatorId: 'dev-42' } };
  const request = { kind: 'video', model: 'alibaba/wan2.7-i2v', resolution: '720p', duration: 6, prompt: 'Talks to camera',
    source_image_attachment_id: 'att_face', source_audio_attachment_id: 'att_voice' };

  function harness(options: { voiceMs?: number; listed?: number; run?: Record<string, unknown>; hasAudio?: boolean } = {}) {
    const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith('/v1/inspect')) return json(price(options.listed ?? 0.1));
      if (path.endsWith('/v1/run')) return json({ runId: 'run_wan1', status: 'RUNNING' }, 202);
      if (path.includes('/v1/runs/')) return json(options.run ?? completed({ runId: 'run_wan1' }));
      if (path.includes('aliyuncs.com')) return new Response(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), { headers: { 'content-type': 'video/mp4' } });
      throw new Error(`unexpected ${path} ${init?.method}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const jobs = {
      transition: vi.fn(async (job: any, state: string, id?: string) => ({ ...job, providerState: state, ...(id ? { providerRequestId: id } : {}) })),
      terminal: vi.fn(async (job: any, state: string, evidence: any, code?: string) => ({ ...job, providerState: state, evidence, failureCode: code })),
      measure: vi.fn(async (job: any, micros: number, source: string) => ({ ...job, providerCostMicros: micros, costSource: source })),
      beginPoll: vi.fn(async (job: any) => ({ job })),
      finishPoll: vi.fn(async (job: any) => job),
      readWork: vi.fn(async () => ({ request })),
      assetsReady: vi.fn(async (job: any, ids: string[]) => ({ ...job, assetState: 'ready', assetIds: ids })),
    };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const uploads = {
      storeWorkerOutput: vi.fn(async (_owner: string, file: any) => ({ attachmentId: file.sourceKey.endsWith('driving-voice') ? 'att_mp3' : `att_${file.sourceKey.split(':').pop()}` })),
      publishWorkerMediaMetadata: vi.fn(async () => undefined),
    };
    const sources = {
      resolve: vi.fn(async (_owner: string, id: string, kind: string) => ({ attachmentId: id, kind, url: `https://r2.example/${id}?sig=1`, mimeType: kind === 'audio' ? 'audio/mp4' : 'image/png', size: 10, sha256: 'a'.repeat(64) })),
      downloadTo: vi.fn(async () => undefined),
    };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: options.voiceMs ?? 5_380, hasAudio: true, hasVideo: false, container: 'mov' })),
      drivingVoice: vi.fn(async (_path: string, directory: string) => ({ path: `${directory}/driving-voice.mp3`, fileName: 'driving-voice.mp3', mimeType: 'audio/mpeg', kind: 'audio', size: 5, sha256: 'b'.repeat(64) })),
      prepare: vi.fn(async () => ({ metadata: { durationMs: 6_040, hasAudio: options.hasAudio ?? true, hasVideo: true, container: 'mp4' }, originalIsPlayback: true })),
    };
    const worker = new MediaJobWorker(jobs as never, credentials as never, uploads as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never);
    return { worker: worker as any, fetcher, jobs, credentials, uploads, sources, processing };
  }
  const sent = (fetcher: ReturnType<typeof vi.fn>, suffix: string) => fetcher.mock.calls.filter(([url]) => String(url).endsWith(suffix));

  it('checks the live price, converts the voice to MP3 and asks for the voice length in whole seconds', async () => {
    const h = harness();
    const job = await h.worker.dispatch(baseJob, request);
    expect(job.providerState).toBe('running');
    expect(job.providerRequestId).toBe('run_wan1');
    expect(h.credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'monid');
    expect(h.processing.drivingVoice).toHaveBeenCalledWith(expect.any(String), expect.any(String), 2);
    expect(h.uploads.storeWorkerOutput).toHaveBeenCalledWith('buyer', expect.objectContaining({ sourceKey: 'media_wan1:driving-voice', mimeType: 'audio/mpeg', kind: 'audio' }));
    const [[, init]] = sent(h.fetcher, '/v1/run') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'alibaba', endpoint: '/v1/video/wan2.7-i2v', input: { body: {
      prompt: 'Talks to camera',
      media: [{ type: 'first_frame', url: 'https://r2.example/att_face?sig=1' }, { type: 'driving_audio', url: 'https://r2.example/att_mp3?sig=1' }],
      resolution: '720P', duration: 6, prompt_extend: false,
    } } });
    expect(h.jobs.transition.mock.calls.map(call => call[1])).toEqual(['dispatching', 'running']);
  });
  it('pauses before any paid run when the listed price rises above $0.10 a second', async () => {
    const h = harness({ listed: 0.15 });
    await expect(h.worker.dispatch(baseJob, request)).rejects.toMatchObject({ code: 'VIDEO_PRICE_CHANGED' });
    expect(sent(h.fetcher, '/v1/run')).toHaveLength(0);
    expect(h.jobs.transition).not.toHaveBeenCalled();
  });
  it('refuses a voice over 15 seconds, or a voice longer than the approved seconds, before any paid run', async () => {
    const long = harness({ voiceMs: 15_200 });
    await expect(long.worker.dispatch({ ...baseJob, pricingSnapshot: { ...baseJob.pricingSnapshot, allowance: { units: 16 } } }, request)).rejects.toMatchObject({ code: 'VOICE_TOO_LONG' });
    const over = harness({ voiceMs: 9_100 });
    await expect(over.worker.dispatch(baseJob, request)).rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    for (const h of [long, over]) expect(sent(h.fetcher, '/v1/run')).toHaveLength(0);
  });
  it('a 1-second note still runs: the approved second covers the 2-second minimum', async () => {
    const h = harness({ voiceMs: 900 });
    await h.worker.dispatch({ ...baseJob, pricingSnapshot: { ...baseJob.pricingSnapshot, allowance: { units: 1 } } }, request);
    const [[, init]] = sent(h.fetcher, '/v1/run') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body)).input.body.duration).toBe(2);
  });
  it('needs exactly one photo and one voice', async () => {
    const h = harness();
    await expect(h.worker.dispatch(baseJob, { ...request, source_audio_attachment_id: undefined })).rejects.toBeInstanceOf(MediaRouteCompatibilityError);
    await expect(h.worker.dispatch(baseJob, { ...request, source_video_attachment_id: 'att_clip' })).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_UNSUPPORTED' });
    await expect(h.worker.dispatch(baseJob, { ...request, resolution: '1080p' })).rejects.toMatchObject({ code: 'VIDEO_ROUTE_UNAVAILABLE' });
    expect(sent(h.fetcher, '/v1/inspect')).toHaveLength(0);
  });
  it('edits a clip with Wan 2.7 video edit: one clip, up to four pictures, cut to the approved seconds', async () => {
    const editJob = { ...baseJob, model: 'alibaba/wan2.7-videoedit', pricingSnapshot: { ...baseJob.pricingSnapshot, allowance: { units: 5 } } };
    const edit = { kind: 'video', model: 'alibaba/wan2.7-videoedit', resolution: '1080p', duration: 5, prompt: 'Make it claymation',
      source_video_attachment_id: 'att_clip', reference_attachment_ids: ['att_ref1', { attachment_id: 'att_ref2', kind: 'image' }], audio_setting: 'origin' };
    const h = harness();
    expect((await h.worker.dispatch(editJob, edit)).providerRequestId).toBe('run_wan1');
    const [[, init]] = sent(h.fetcher, '/v1/run') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'alibaba', endpoint: '/v1/video/wan2.7-videoedit', input: { body: {
      prompt: 'Make it claymation',
      media: [{ type: 'video', url: 'https://r2.example/att_clip?sig=1' }, { type: 'reference_image', url: 'https://r2.example/att_ref1?sig=1' },
        { type: 'reference_image', url: 'https://r2.example/att_ref2?sig=1' }],
      resolution: '1080P', duration: 5, audio_setting: 'origin',
    } } });
    const refused = harness();
    await expect(refused.worker.dispatch(editJob, { ...edit, source_video_attachment_id: undefined })).rejects.toMatchObject({ code: 'VIDEO_SOURCE_REQUIRED' });
    await expect(refused.worker.dispatch(editJob, { ...edit, reference_attachment_ids: ['a', 'b', 'c', 'd', 'e'] })).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_UNSUPPORTED' });
    await expect(refused.worker.dispatch(editJob, { ...edit, reference_attachment_ids: [{ attachment_id: 'v', kind: 'video' }] })).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_UNSUPPORTED' });
    await expect(refused.worker.dispatch(editJob, { ...edit, duration: 11 })).rejects.toMatchObject({ code: 'VIDEO_DURATION_UNSUPPORTED' });
    await expect(refused.worker.dispatch(editJob, { ...edit, duration: 6 })).rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    await expect(refused.worker.dispatch(editJob, { ...edit, first_frame_attachment_id: 'att_face' })).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_UNSUPPORTED' });
    await expect(refused.worker.dispatch(editJob, { ...edit, resolution: '480p' })).rejects.toMatchObject({ code: 'VIDEO_ROUTE_UNAVAILABLE' });
    expect(sent(refused.fetcher, '/v1/run')).toHaveLength(0);
    const pricey = harness({ listed: 0.11 });
    await expect(pricey.worker.dispatch(editJob, { ...edit, resolution: '720p' })).rejects.toMatchObject({ code: 'VIDEO_PRICE_CHANGED' });
    expect(sent(pricey.fetcher, '/v1/run')).toHaveLength(0);
  });
  it('records success with Monid\'s reported cost and without the video link', async () => {
    const h = harness();
    const job = await h.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: 'run_wan1' });
    expect(job.providerState).toBe('succeeded');
    expect([job.providerCostMicros, job.costSource]).toEqual([600_000, 'monid_usage']);
    expect(JSON.stringify(h.jobs.terminal.mock.calls[0]![2])).not.toContain('aliyuncs');
  });
  it('keeps polling while running, and settles a failed run at its reported cost (zero when none)', async () => {
    const running = harness({ run: { runId: 'run_wan1', status: 'RUNNING' } });
    expect((await running.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: 'run_wan1' })).providerState).toBe('running');
    expect(running.jobs.finishPoll).toHaveBeenCalledTimes(1);
    const failed = harness({ run: { runId: 'run_wan1', status: 'FAILED' } });
    const job = await failed.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: 'run_wan1' });
    expect([job.providerState, job.failureCode, job.providerCostMicros, job.costSource]).toEqual(['failed', 'PROVIDER_FAILED', 0, 'monid_usage']);
  });
  it('stores the finished video right away, expecting the voice length, and refuses one without the voice track', async () => {
    const h = harness();
    const done = { ...baseJob, providerState: 'succeeded', providerRequestId: 'run_wan1', providerCostMicros: 600_000 };
    const job = await h.worker.persist(done, request);
    expect(job.assetState).toBe('ready');
    expect(h.processing.prepare).toHaveBeenCalledWith(expect.objectContaining({ kind: 'video', expectedDurationSeconds: 6 }));
    expect(sent(h.fetcher, '/v1/runs/run_wan1')).toHaveLength(1);
    const silent = harness({ hasAudio: false });
    await expect(silent.worker.persist(done, request)).rejects.toBeInstanceOf(MediaOutputValidationError);
    vi.unstubAllGlobals();
  });
});

describe('Kling on Monid (picture to video)', () => {
  const kling = {
    runId: '01M8KKQ55YJKAM6378BDV2MP0X', provider: 'kling', endpoint: '/v1/video/kling-3.0-i2v', status: 'COMPLETED',
    cost: { value: 0.63, currency: 'USD' }, billedUnits: 5,
    output: { id: '955981726517054222', status: 'succeeded', message: '',
      outputs: [{ type: 'video', id: '1', url: 'https://v16-kling-fdl.klingai.com/bs2/upload/video.mp4?x=1', duration: '5.041' }] },
  };

  it('routes Kling 3.0 and 4.0 Flash as frame models without a price check', () => {
    expect(isMonidVideoModel('kling/kling-3.0-i2v')).toBe(true);
    expect(isMonidVideoModel('kling/kling-4.0-flash-i2v')).toBe(true);
    const { route, resolution } = monidVideoRoute('kling/kling-3.0-i2v', '720p');
    expect(route.mode).toBe('frame');
    expect(route.audio).toBe('field');
    expect(route.priceGuard).toBe(false);
    expect(resolution.monid).toBe('720p');
    expect(monidVideoRoute('kling/kling-4.0-flash-i2v', '720p').route.audio).toBe('always');
  });

  it('reads a finished Kling run: link, state, cost and seconds', () => {
    expect(monidVideoLink(kling)).toContain('klingai.com');
    expect(monidVideoState(kling)).toBe('completed');
    expect(monidRunCostMicros(kling)).toBe(630_000);
    expect(monidVideoEvidence(kling)).toMatchObject({ status: 'completed', output_seconds: 5.041, cost_micros: 630_000, task_status: 'succeeded' });
  });

  it('treats a Kling run without a video as failed and a running one as running', () => {
    expect(monidVideoState({ ...kling, output: { status: 'failed', outputs: [], message: 'rejected' } })).toBe('failed');
    expect(monidVideoState({ ...kling, status: 'RUNNING', output: undefined })).toBe('running');
  });

  it('downloads Kling results only from Kling storage', async () => {
    const seen: string[] = [];
    const fetcher = (async (url: URL) => { seen.push(String(url)); return new Response('video', { status: 200 }); }) as unknown as typeof fetch;
    const client = new MonidVideoClient('key', fetcher);
    await client.videoContent(kling);
    expect(seen[0]).toContain('klingai.com');
    const bad = { ...kling, output: { ...kling.output, outputs: [{ type: 'video', url: 'https://evil.example.com/v.mp4' }] } };
    await expect(client.videoContent(bad)).rejects.toThrow(/expected result storage/);
  });
});

describe('Kling 4.0 Flash from words on Monid', () => {
  it('is a text route with sound always on', () => {
    const { route } = monidVideoRoute('kling/kling-4.0-flash-t2v', '720p');
    expect(route.mode).toBe('text');
    expect(route.audio).toBe('always');
    expect([route.minSeconds, route.maxSeconds]).toEqual([3, 20]);
  });
  it('sends no picture for a text route and needs one for a frame route', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetcher = (async (_url: URL, init: RequestInit) => { posted.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ runId: '01M8KMTEXT0000000000000000' }), { status: 200 }); }) as unknown as typeof fetch;
    const client = new MonidVideoClient('key', fetcher);
    await client.submitVideo(monidVideoRoute('kling/kling-4.0-flash-t2v', '720p').route, { prompt: 'a city at night', resolution: '720p', duration: 5, aspect_ratio: '9:16' });
    expect((posted[0]!.input as { body: Record<string, unknown> }).body.media).toBeUndefined();
    await expect(client.submitVideo(monidVideoRoute('kling/kling-4.0-flash-i2v', '720p').route, { prompt: 'x', resolution: '720p' })).rejects.toThrow(/Invalid video request/);
  });
});
