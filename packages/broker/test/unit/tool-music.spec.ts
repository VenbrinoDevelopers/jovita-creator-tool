import { describe, it, expect, vi, afterEach } from 'vitest';
import { compileToolMusic, isToolMusicModel } from '../../src/tools/tool-music.js';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { MONID_AUDIO_ROUTES, monidAudioBody, monidAudioState, monidAudioEvidence, monidListedMicrosPerUnit, MonidAudioClient } from '../../src/cloud/media/jobs/monid-audio.client.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

afterEach(() => vi.unstubAllGlobals());

describe('tool music routes', () => {
  it('knows the stems, ElevenLabs music and Lyria keys only', () => {
    for (const model of ['elevenlabs/stems', 'elevenlabs/music_v2', 'google/lyria-3-clip-preview', 'google/lyria-3-pro-preview']) expect(isToolMusicModel(model)).toBe(true);
    expect(isToolMusicModel('elevenlabs/eleven-v3')).toBe(false);
  });
  it('compiles stems like Music Studio, billing the source length', () => {
    expect(compileToolMusic('elevenlabs/stems', { source_audio_attachment_id: 'att_song', stem_count: 2, duration: 95 })).toMatchObject({
      provider: 'elevenlabs', model: 'music_v2', operationId: 'separate-stems-tool', seconds: 95,
      request: { source_audio_attachment_id: 'att_song', stem_count: 2, duration: 95, model: 'music_v2' } });
    expect(() => compileToolMusic('elevenlabs/stems', { source_audio_attachment_id: 'att_song', stem_count: 4, duration: 30 })).toThrow('2 or 6');
    expect(() => compileToolMusic('elevenlabs/stems', { operation: 'generate', prompt: 'x' })).toThrow('does not do generate');
  });
  it('compiles ElevenLabs make and edit operations', () => {
    expect(compileToolMusic('elevenlabs/music_v2', { operation: 'generate', prompt: 'Upbeat pop', duration: 45 })).toMatchObject({ operationId: 'generate-tool', seconds: 45, model: 'music_v2' });
    expect(compileToolMusic('elevenlabs/music_v2', { operation: 'extend', prompt: 'Keep going', source_audio_attachment_id: 'att_song', additional_duration: 20 })).toMatchObject({ operationId: 'extend-tool', seconds: 20 });
    expect(compileToolMusic('elevenlabs/music_v2', { operation: 'replace-section', prompt: 'Bigger chorus', source_audio_attachment_id: 'att_song', start_ms: 30000, end_ms: 45000, section_name: 'Chorus', duration: 15 }))
      .toMatchObject({ operationId: 'replace-section-tool', seconds: 15 });
    expect(compileToolMusic('elevenlabs/music_v2', { operation: 'score-video', prompt: 'Tense', source_video_attachment_id: 'att_clip', duration: 12 })).toMatchObject({ seconds: 12 });
  });
  it('compiles Lyria: the clip is exactly 30 seconds', () => {
    expect(compileToolMusic('google/lyria-3-clip-preview', { prompt: 'Lo-fi', duration: 30 })).toMatchObject({ provider: 'openrouter', model: 'google/lyria-3-clip-preview', seconds: 30 });
    expect(() => compileToolMusic('google/lyria-3-clip-preview', { prompt: 'Lo-fi', duration: 40 })).toThrow('30 seconds');
    expect(compileToolMusic('google/lyria-3-pro-preview', { prompt: 'Orchestral', duration: 90 })).toMatchObject({ seconds: 90 });
  });
  it('refuses unknown fields and more than one result', () => {
    expect(() => compileToolMusic('elevenlabs/music_v2', { operation: 'generate', prompt: 'x', provider: 'other' })).toThrow('Unsupported music field');
    expect(() => compileToolMusic('elevenlabs/music_v2', { operation: 'generate', prompt: 'x', count: 2 })).toThrow('one result');
  });
});

describe('tool compute for music', () => {
  const service = () => {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_m1', providerState: 'queued' })) };
    return { media, compute: new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  };
  const stems = { ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', callId: 'stems-1', kind: 'audio', provider: 'elevenlabs',
    key: 'audio:elevenlabs/stems:minute', credentialCreatorId: 'dev-42',
    request: { stem_count: 2, source_audio_attachment_id: 'att_song', duration: 95 }, allowance: { units: 2, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
  it('queues stems on the developer\'s ElevenLabs key with Music Studio\'s operation', async () => {
    const { media, compute } = service();
    expect(await compute.execute(stems)).toEqual({ pending: 'media_m1', status: 'queued' });
    expect(media.submit.mock.calls[0]![0]).toMatchObject({ provider: 'elevenlabs', model: 'music_v2', operationId: 'separate-stems-tool',
      request: { kind: 'audio', stem_count: 2, source_audio_attachment_id: 'att_song' }, pricingSnapshot: { credentialCreatorId: 'dev-42' } });
  });
  it('refuses music off its provider, without the developer\'s key, over the approved minutes, and other models on ElevenLabs', async () => {
    const { media, compute } = service();
    await expect(compute.execute({ ...stems, provider: 'openrouter' })).rejects.toThrow('elevenlabs only');
    await expect(compute.execute({ ...stems, credentialCreatorId: undefined })).rejects.toThrow('own ElevenLabs connection');
    await expect(compute.execute({ ...stems, request: { ...stems.request, duration: 130 } })).rejects.toThrow('approved units');
    await expect(compute.execute({ ...stems, key: 'audio:elevenlabs/eleven-v3:second', request: { input: 'x', duration: 2 } })).rejects.toThrow('Only reviewed music routes');
    expect(media.submit).not.toHaveBeenCalled();
  });
  it('queues Lyria on OpenRouter and a MiniMax song on Monid as one unit', async () => {
    const { media, compute } = service();
    await compute.execute({ ...stems, provider: 'openrouter', key: 'audio:google/lyria-3-pro-preview:second', request: { prompt: 'Calm piano', duration: 60 }, allowance: { units: 60, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } });
    expect(media.submit.mock.calls[0]![0]).toMatchObject({ provider: 'openrouter', model: 'google/lyria-3-pro-preview', operationId: 'generate-tool' });
    await compute.execute({ ...stems, callId: 'song-1', provider: 'monid', key: 'audio:minimax/music-3.0:song', request: { prompt: 'Summer pop', lyrics: '[Verse]\nla la' }, allowance: { units: 1, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } });
    expect(media.submit.mock.calls[1]![0]).toMatchObject({ provider: 'monid', model: 'minimax/music-3.0' });
  });
});

describe('MiniMax Music on Monid', () => {
  const route = MONID_AUDIO_ROUTES['minimax/music-3.0']!;
  // As Monid returned it on 28 Nov 2026.
  const listing = { price: { type: 'PER_UNIT_MATRIX', variants: [{ when: { model: 'music-3.0' }, price: { type: 'PER_CALL', amount: { value: 0.15, currency: 'USD' } } }] } };
  const done = { runId: '01M8GNY18985M968FRV1NA8FT5', status: 'COMPLETED', cost: { value: 0.15, currency: 'USD' },
    output: { data: { audio: 'https://minimax-algeng-chat-tts-us.oss-us-east-1.aliyuncs.com/audio%2Fa.mp3?Expires=1&Signature=x', status: 2 }, extra_info: { music_duration: 124395 } } };
  it('reads the per-song price and builds the song body', () => {
    expect(monidListedMicrosPerUnit(listing, route)).toBe(150_000);
    expect(monidAudioBody(route, { voice: '', prompt: 'Lo-fi beat', instrumental: true })).toEqual({ model: 'music-3.0', prompt: 'Lo-fi beat', is_instrumental: true });
    expect(monidAudioBody(route, { voice: '', prompt: 'Summer pop' })).toEqual({ model: 'music-3.0', prompt: 'Summer pop', is_instrumental: false, lyrics_optimizer: true });
    expect(() => monidAudioBody(route, { voice: '', instrumental: true })).toThrow('needs a prompt');
    expect(() => monidAudioBody(route, { voice: '' })).toThrow('prompt or lyrics');
  });
  it('is done with its song link, keeps the length and cost, not the link', () => {
    expect(monidAudioState(done)).toBe('completed');
    const evidence = monidAudioEvidence(done);
    expect(evidence).toMatchObject({ output_seconds: 124.395, cost_micros: 150_000 });
    expect(JSON.stringify(evidence)).not.toContain('aliyuncs');
  });
  it('downloads only from MiniMax\'s storage', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 4]), { headers: { 'content-type': 'audio/mpeg' } }));
    const client = new MonidAudioClient('test-only', fetcher as never);
    expect((await client.audioContent(route, done)).mimeType).toBe('audio/mpeg');
    await expect(client.audioContent(route, { ...done, output: { data: { audio: 'https://evil.aliyuncs.com/a.mp3' } } })).rejects.toThrow('expected storage');
    // As Monid returned it on 25 Dec 2026: MiniMax's own CDN.
    expect((await client.audioContent(route, { ...done, output: { data: { audio: 'https://speech.cdn.minimax.io/music/a.mp3?Expires=1&Signature=x', status: 2 } } })).mimeType).toBe('audio/mpeg');
    for (const bad of ['https://minimax.io.evil.example/a.mp3', 'https://evilminimax.io/a.mp3', 'http://speech.cdn.minimax.io/a.mp3', 'https://user:pw@speech.cdn.minimax.io/a.mp3']) {
      await expect(client.audioContent(route, { ...done, output: { data: { audio: bad } } })).rejects.toThrow();
    }
  });
});

describe('stems in the worker for tools', () => {
  it('refuses a source longer than the approved length before calling ElevenLabs', async () => {
    const fetcher = vi.fn(async () => { throw new Error('no provider call expected'); });
    vi.stubGlobal('fetch', fetcher);
    const jobs = { transition: vi.fn() };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const sources = { resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: 'https://r2.example/x', mimeType: 'audio/mpeg' })), downloadTo: vi.fn(async () => undefined) };
    const processing = { probe: vi.fn(async () => ({ durationMs: 140_000, hasAudio: true })) };
    const worker = new MediaJobWorker(jobs as never, credentials as never, {} as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never) as any;
    const job = { jobId: 'media_m1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_music1234', provider: 'elevenlabs', model: 'music_v2',
      operationId: 'separate-stems-tool', providerState: 'queued', pricingSnapshot: { toolJob: true, allowance: { units: 2 }, credentialCreatorId: 'dev-42' } };
    await expect(worker.dispatch(job, { kind: 'audio', model: 'music_v2', stem_count: 2, source_audio_attachment_id: 'att_song', duration: 95 }))
      .rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    expect(credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'elevenlabs');
    expect(jobs.transition).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('stems from a video', () => {
  it('compiles a video source for stems, keeping the same limits', () => {
    const compiled = compileToolMusic('elevenlabs/stems', { source_video_attachment_id: 'att_clip', stem_count: 2, duration: 40 });
    expect(compiled.request.source_video_attachment_id).toBe('att_clip');
    expect(compiled.request.source_audio_attachment_id).toBeUndefined();
    expect(compiled.seconds).toBe(40);
  });
  function stemsHarness(options: { videoMs?: number; hasAudio?: boolean } = {}) {
    const fetcher = vi.fn(async () => new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetcher);
    const jobs = { transition: vi.fn(async (job: any, state: string) => ({ ...job, providerState: state })) };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const sources = { resolve: vi.fn(async (_o: string, id: string, kind: string) => ({ attachmentId: id, kind, url: 'https://r2.example/x', mimeType: 'video/mp4', sha256: 'a'.repeat(64) })), downloadTo: vi.fn(async () => undefined) };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: options.videoMs ?? 39_500, hasAudio: options.hasAudio ?? true, hasVideo: true })),
      soundtrack: vi.fn(async (_p: string, directory: string) => ({ path: `${directory}/soundtrack.mp3`, fileName: 'soundtrack.mp3', mimeType: 'audio/mpeg', kind: 'audio', size: 5, sha256: 'b'.repeat(64) })),
    };
    const worker = new MediaJobWorker(jobs as never, credentials as never, {} as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never) as any;
    const job = { jobId: 'media_m2', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_music1234', provider: 'elevenlabs', model: 'music_v2',
      operationId: 'separate-stems-tool', providerState: 'queued', pricingSnapshot: { toolJob: true, allowance: { units: 1 }, credentialCreatorId: 'dev-42' } };
    return { worker, job, sources, processing, fetcher };
  }
  const request = { kind: 'audio', model: 'music_v2', stem_count: 2, source_video_attachment_id: 'att_clip', duration: 40 };
  it('splits the video\'s soundtrack, sending stereo MP3 to ElevenLabs', async () => {
    const h = stemsHarness();
    await expect(h.worker.dispatch(h.job, request)).rejects.toThrow();
    expect(h.sources.resolve).toHaveBeenCalledWith('buyer', 'att_clip', 'video');
    expect(h.processing.soundtrack).toHaveBeenCalled();
    // It got as far as sending (the mock soundtrack file does not exist, so the upload itself stops there).
    expect(h.worker.jobs.transition).toHaveBeenCalledWith(expect.anything(), 'dispatching');
  });
  it('refuses a silent video or one longer than approved, before calling ElevenLabs', async () => {
    const silent = stemsHarness({ hasAudio: false });
    await expect(silent.worker.dispatch(silent.job, request)).rejects.toMatchObject({ code: 'STEMS_SOURCE_SILENT' });
    const long = stemsHarness({ videoMs: 45_000 });
    await expect(long.worker.dispatch(long.job, request)).rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    for (const h of [silent, long]) expect(h.fetcher).not.toHaveBeenCalled();
  });
});

describe('stem names on status', () => {
  it('names each stem from its stored file and gives all six links', async () => {
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    const names = ['01-vocals.mp3', '02-drums.mp3', '03-bass.mp3', '04-guitar.mp3', '05-piano.mp3', ''];
    const media = { get: vi.fn(async () => ({ jobId: 'media_m3', toolJobId: 'job_music1234', operationId: 'separate-stems-tool', providerState: 'succeeded', assetState: 'ready', assetIds: ids })) };
    const uploads = { resolveProviderResource: vi.fn(async (_o: string, id: string) => ({ url: `https://r2.example/${id}`, fileName: names[ids.indexOf(id)] })) };
    const compute = new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
    compute.uploads = uploads;
    const status = await compute.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', mediaJobId: 'media_m3', action: 'status' });
    expect(status.stems.map((stem: any) => stem.name)).toEqual(['vocals', 'drums', 'bass', 'guitar', 'piano', 'part-6']);
    expect(status.stems.map((stem: any) => stem.attachmentId)).toEqual(ids);
    const download = await compute.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', mediaJobId: 'media_m3', action: 'download' });
    expect(download.links).toHaveLength(6);
  });
});

describe('ElevenLabs music through Monid', () => {
  const route = MONID_AUDIO_ROUTES['monid-elevenlabs/music']!;
  // As Monid listed it on 28 Nov 2026.
  const listing = { price: { type: 'PER_UNIT_MATRIX', variants: [
    { when: { model_id: 'music_v1' }, price: { type: 'PER_UNIT', amount: { value: 0.15, currency: 'USD' }, per: 60, unit: 'second' } },
    { when: { model_id: 'music_v2' }, price: { type: 'PER_UNIT', amount: { value: 0.15, currency: 'USD' }, per: 60, unit: 'second' } }] } };
  it('reads $0.15 a minute for Music v2 and builds the prompt-only body', () => {
    expect(monidListedMicrosPerUnit(listing, route)).toBe(2_500);
    expect(monidAudioBody(route, { voice: '', prompt: 'Calm piano', seconds: 45, instrumental: true }))
      .toEqual({ prompt: 'Calm piano', music_length_ms: 45_000, model_id: 'music_v2', force_instrumental: true });
    expect(() => monidAudioBody(route, { voice: '', prompt: 'x', seconds: 301 })).toThrow('3-300');
    expect(() => monidAudioBody(route, { voice: '', prompt: 'x', seconds: 30, lyrics: 'la' })).toThrow('prompt only');
    expect(() => monidAudioBody(route, { voice: '', seconds: 30 })).toThrow('prompt');
  });
  it('queues on the developer\'s Monid connection within the approved seconds', async () => {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_e1', providerState: 'queued' })) };
    const compute = new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const call = { ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', callId: 'track-1', kind: 'audio', provider: 'monid',
      key: 'audio:monid-elevenlabs/music:second', credentialCreatorId: 'dev-42', request: { prompt: 'Calm piano', duration: 45 }, allowance: { units: 45, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
    await compute.execute(call);
    expect(media.submit.mock.calls[0]![0]).toMatchObject({ provider: 'monid', model: 'monid-elevenlabs/music' });
    await expect(compute.execute({ ...call, callId: 'track-2', request: { prompt: 'x', duration: 46 } })).rejects.toThrow('approved units');
  });
});

describe('stem jobs: price snapshot and ElevenLabs rejections', () => {
  it('gives a tool\'s ElevenLabs job the versioned tariff, so it can be measured', async () => {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_t1', providerState: 'queued' })) };
    const compute = new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await compute.execute({ ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', callId: 'stems-9', kind: 'audio', provider: 'elevenlabs',
      key: 'audio:elevenlabs/stems:minute', credentialCreatorId: 'dev-42', request: { stem_count: 2, source_audio_attachment_id: 'att_song', duration: 60 },
      allowance: { units: 1, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } });
    expect((media.submit.mock.calls[0]![0] as any).pricingSnapshot.providerTariff).toMatchObject({ provider: 'elevenlabs', unit: 'second', usdMicrosPerUnit: 2_784, version: 'elevenlabs-stems-measured-2026-11-28' });
  });
  it('records a clear stem rejection as a $0 failure with ElevenLabs\' reason', async () => {
    const { ElevenLabsMediaClient } = await import('../../src/cloud/media/jobs/elevenlabs-media.client.js');
    const { writeFile, mkdtemp } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'stems-'));
    const file = join(dir, 'song.mp3');
    await writeFile(file, Buffer.from('ID3song'));
    const refused = new ElevenLabsMediaClient('test-only', (async () => new Response(JSON.stringify({ detail: { status: 'missing_permissions', message: 'The API key lacks music permission' } }), { status: 401 })) as never);
    await expect(refused.stemSeparation(file, 'audio/mpeg', 2)).rejects.toMatchObject({ status: 401, providerCode: 'missing_permissions', providerMessage: 'The API key lacks music permission' });
    const unclear = new ElevenLabsMediaClient('test-only', (async () => new Response(JSON.stringify({ detail: { status: 'internal' } }), { status: 500 })) as never);
    await expect(unclear.stemSeparation(file, 'audio/mpeg', 2)).rejects.toThrow('(500 internal)');
  });
});


describe('media follow-ups never hang', () => {
  it('answers 503 MEDIA_STATUS_BUSY when the lookup is slow, and normally otherwise', async () => {
    const slow = { get: vi.fn(() => new Promise(() => undefined)) };
    const compute = new ToolComputeService(slow as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
    const saved = ToolComputeService.FOLLOW_TIMEOUT_MS;
    ToolComputeService.FOLLOW_TIMEOUT_MS = 30;
    try {
      await expect(compute.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', mediaJobId: 'media_x', action: 'status' }))
        .rejects.toMatchObject({ status: 503, response: { code: 'MEDIA_STATUS_BUSY', retryAfterSeconds: 5 } });
      const quick = { get: vi.fn(async () => ({ jobId: 'media_x', toolJobId: 'job_music1234', operationId: 'generate-tool', providerState: 'running', assetState: 'pending', assetIds: [] })) };
      const fast = new ToolComputeService(quick as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) as any;
      expect(await fast.follow({ ownerId: 'buyer', environment: 'testing', jobId: 'job_music1234', mediaJobId: 'media_x', action: 'status' })).toMatchObject({ status: 'running' });
    } finally { ToolComputeService.FOLLOW_TIMEOUT_MS = saved; }
  });
});
