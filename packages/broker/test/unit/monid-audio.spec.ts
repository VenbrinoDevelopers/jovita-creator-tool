import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  MONID_AUDIO_ROUTES, isMonidAudioModel, monidAudioBody, monidAudioEvidence, monidAudioState, monidListedMicrosPerUnit, monidTextUnits,
} from '../../src/cloud/media/jobs/monid-audio.client.js';
import { monidRunCostMicros } from '../../src/cloud/media/jobs/monid-video.client.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { ToolMonidService } from '../../src/tools/tool-monid.service.js';

afterEach(() => vi.unstubAllGlobals());
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const heygenS2S = MONID_AUDIO_ROUTES['heygen/speech-to-speech']!;
const elevenS2S = MONID_AUDIO_ROUTES['elevenlabs/speech-to-speech']!;
const fish = MONID_AUDIO_ROUTES['fishaudio/s2.1-pro']!;
const HEYGEN_VOICE = '80b17a1be1594e578b92c0ddf4a37fc8';
const ELEVEN_VOICE = 'JBFqnCBsd6RMkjVDRZzb';

// Price listings as Monid returned them on 28 Nov 2026.
const perMinute = (key: string, value: string, usd = 0.12) => ({ price: { type: 'PER_UNIT_MATRIX', variants: [
  { when: { [key]: value }, price: { type: 'PER_UNIT', amount: { value: usd, currency: 'USD' }, per: 60, unit: 'second' } }] } });
const fishPrice = (usd = 0.015) => ({ price: { type: 'PER_UNIT_MATRIX', variants: [
  { when: { model: 's2.1-pro' }, price: { type: 'PER_UNIT', amount: { value: usd, currency: 'USD' }, per: 1000, unit: 'byte' } },
  { when: { model: 'drama-3' }, price: { type: 'PER_UNIT', amount: { value: 0.05, currency: 'USD' }, per: 1000, unit: 'byte' } }] } });
const heygenDone = { runId: '01M8GM6PW3WCV1JDY1TFVYBMCA', status: 'COMPLETED', cost: { value: 0.0224, currency: 'USD' }, billedUnits: 14,
  output: { audio_url: 'https://resource2.heygen.ai/speech_to_speech/a/b/id=c.wav', duration: 13.9, billed_seconds: 14 } };
const monidFileDone = { runId: '01M8GM6PWBSMKDNSCV0BVY43E4', status: 'COMPLETED', billing: { reportedCost: { currency: 'USD', value: 20000, unit: 'MICRO_DOLLAR' } }, billedUnits: 10,
  output: { content_type: 'audio/mpeg', billed_seconds: 10, audio: { download_link: 'https://sfs.monid.ai/f6iIpdVt?e=1', content_type: 'audio/mpeg' } } };

describe('Monid sound routes', () => {
  it('lists voice change, dubbing and voiceover routes and nothing else', () => {
    for (const model of ['heygen/speech-to-speech', 'elevenlabs/speech-to-speech', 'fishaudio/s2.1-pro', 'elevenlabs/tts-eleven-v3', 'heygen/tts-voice-1-turbo']) expect(isMonidAudioModel(model)).toBe(true);
    expect(isMonidAudioModel('alibaba/wan2.7-i2v')).toBe(false);
    expect(isMonidAudioModel('elevenlabs/eleven-v3')).toBe(false);
  });
  it('reads the live price per unit for the pinned variant', () => {
    expect(monidListedMicrosPerUnit(perMinute('rate', 'standard'), heygenS2S)).toBe(2_000);
    expect(monidListedMicrosPerUnit(perMinute('model_id', 'eleven_multilingual_sts_v2'), elevenS2S)).toBe(2_000);
    expect(monidListedMicrosPerUnit(perMinute('model_id', 'eleven_english_sts_v2'), elevenS2S)).toBeNull();
    expect(monidListedMicrosPerUnit(fishPrice(), fish)).toBe(15);
    expect(monidListedMicrosPerUnit({ price: { variants: [{ when: { model: 's2.1-pro' }, price: { amount: { value: 1, currency: 'USD' }, per: 1, unit: 'call' } }] } }, fish)).toBeNull();
  });
  it('counts Fish text in UTF-8 bytes and the rest in characters', () => {
    expect(monidTextUnits(fish, 'Hola, ñandú')).toBe(13);
    expect(monidTextUnits(MONID_AUDIO_ROUTES['elevenlabs/tts-eleven-v3']!, 'Hola, ñandú')).toBe(11);
  });
  it('builds exactly the body each provider takes', () => {
    expect(monidAudioBody(heygenS2S, { voice: HEYGEN_VOICE, audioUrl: 'https://r2.example/a.mp3?sig=1', seconds: 14 }))
      .toEqual({ voice_id: HEYGEN_VOICE, audio: { type: 'url', url: 'https://r2.example/a.mp3?sig=1' } });
    expect(monidAudioBody(elevenS2S, { voice: ELEVEN_VOICE, audioUrl: 'https://r2.example/a.mp3', seconds: 14, removeBackgroundNoise: true }))
      .toEqual({ audio_url: 'https://r2.example/a.mp3', voice_id: ELEVEN_VOICE, model_id: 'eleven_multilingual_sts_v2', remove_background_noise: true, expected_duration_minutes: 14 / 60 });
    expect(monidAudioBody(fish, { voice: '8d2c17a9b26d4d83888ea67a1ee565b2', text: ' Hola ' }))
      .toEqual({ text: 'Hola', voice_id: '8d2c17a9b26d4d83888ea67a1ee565b2', model: 's2.1-pro' });
    expect(monidAudioBody(MONID_AUDIO_ROUTES['heygen/tts-voice-1']!, { voice: HEYGEN_VOICE, text: 'Hi', language: 'en' }))
      .toEqual({ text: 'Hi', voice_id: HEYGEN_VOICE, model: 'heygen-voice-1', language: 'en' });
  });
  it('refuses wrong voices, long or empty input and non-HTTPS links', () => {
    expect(() => monidAudioBody(heygenS2S, { voice: ELEVEN_VOICE, audioUrl: 'https://x/a', seconds: 5 })).toThrow('Invalid voice');
    expect(() => monidAudioBody(heygenS2S, { voice: HEYGEN_VOICE, audioUrl: 'http://x/a', seconds: 5 })).toThrow('HTTPS');
    expect(() => monidAudioBody(heygenS2S, { voice: HEYGEN_VOICE, audioUrl: 'https://x/a', seconds: 301 })).toThrow('limits');
    expect(() => monidAudioBody(fish, { voice: '8d2c17a9b26d4d83888ea67a1ee565b2', text: 'x'.repeat(5001) })).toThrow('1-5000');
    expect(() => monidAudioBody(fish, { voice: '8d2c17a9b26d4d83888ea67a1ee565b2', text: 'x', language: 'es' })).toThrow('language');
  });
  it('is done only with audio, keeps no links in evidence, and reads both cost formats', () => {
    expect(monidAudioState(heygenDone)).toBe('completed');
    expect(monidAudioState(monidFileDone)).toBe('completed');
    expect(monidAudioState({ status: 'RUNNING' })).toBe('running');
    expect(monidAudioState({ status: 'COMPLETED', output: { error: { message: 'voice not found' } } })).toBe('failed');
    expect(monidAudioState({ status: 'FAILED' })).toBe('failed');
    const evidence = monidAudioEvidence(heygenDone);
    expect(evidence).toMatchObject({ status: 'completed', cost_micros: 22_400, billed_seconds: 14 });
    expect(JSON.stringify(evidence)).not.toContain('heygen.ai');
    expect(monidRunCostMicros(monidFileDone)).toBe(20_000);
  });
});

describe('tool compute on Monid sound', () => {
  const compute = () => {
    const media = { submit: vi.fn(async () => ({ jobId: 'media_s1', providerState: 'queued' })) };
    return { media, compute: new ToolComputeService(media as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  };
  const call = { ownerId: 'buyer', environment: 'testing', jobId: 'job_dub12345', callId: 'dub-1', kind: 'audio', provider: 'monid',
    key: 'audio:heygen/speech-to-speech:second', credentialCreatorId: 'dev-42',
    request: { voice: HEYGEN_VOICE, source_audio_attachment_id: 'att_voice', duration: 14 }, allowance: { units: 14, unitCostUsdMicros: 0, ceilingUsdMicros: 0 } };
  it('queues voice change as a Monid media job on the developer\'s connection', async () => {
    const { media, compute: service } = compute();
    expect(await service.execute(call)).toEqual({ pending: 'media_s1', status: 'queued' });
    expect(media.submit.mock.calls[0]![0]).toMatchObject({ provider: 'monid', model: 'heygen/speech-to-speech', pricingSnapshot: { credentialCreatorId: 'dev-42' } });
  });
  it('refuses Monid sound off Monid, without the developer\'s connection, and over the approved seconds', async () => {
    const { media, compute: service } = compute();
    await expect(service.execute({ ...call, provider: 'openrouter' })).rejects.toThrow('Monid only');
    await expect(service.execute({ ...call, credentialCreatorId: undefined })).rejects.toThrow('own Monid connection');
    await expect(service.execute({ ...call, request: { ...call.request, duration: 15 } })).rejects.toThrow('approved units');
    await expect(service.execute({ ...call, key: 'audio:elevenlabs/eleven-v3:second' })).rejects.toThrow('Only data calls');
    expect(media.submit).not.toHaveBeenCalled();
  });
  it('allows the free voice libraries as data calls', () => {
    expect(ToolMonidService.prepare('data:heygen/voices:call', { provider: 'heygen', endpoint: '/voices', input: { limit: 20 } }).input).toEqual({ limit: 20 });
    expect(ToolMonidService.prepare('data:fishaudio/voices:call', { provider: 'fishaudio', endpoint: '/voices', input: { language: 'es' } }).rule.maxCostMicros).toBe(0);
  });
});

describe('media worker on Monid sound', () => {
  const baseJob = { jobId: 'media_s1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_dub12345', provider: 'monid', model: 'heygen/speech-to-speech',
    providerState: 'queued', assetState: 'pending', providerCostMicros: null, pricingSnapshot: { toolJob: true, allowance: { units: 14 }, credentialCreatorId: 'dev-42' } };
  const s2s = { kind: 'audio', model: 'heygen/speech-to-speech', voice: HEYGEN_VOICE, source_audio_attachment_id: 'att_voice', duration: 14, route_id: 'x' };
  const tts = { kind: 'audio', model: 'fishaudio/s2.1-pro', voice: '8d2c17a9b26d4d83888ea67a1ee565b2', input: 'Hola, bienvenidos.', duration: 3 };

  function harness(options: { listed?: unknown; run?: Record<string, unknown>; sourceMs?: number; request?: Record<string, unknown> } = {}) {
    const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith('/v1/inspect')) {
        const body = JSON.parse(String(init!.body));
        return json(options.listed ?? (body.provider === 'fishaudio' ? fishPrice() : perMinute('rate', 'standard')));
      }
      if (path.endsWith('/v1/run')) return json({ runId: 'run_s1', status: 'RUNNING' }, 202);
      if (path.includes('/v1/runs/')) return json(options.run ?? heygenDone);
      if (path.startsWith('https://resource2.heygen.ai/')) return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), { headers: { 'content-type': 'application/octet-stream' } });
      throw new Error(`unexpected ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const jobs = {
      transition: vi.fn(async (job: any, state: string, id?: string) => ({ ...job, providerState: state, ...(id ? { providerRequestId: id } : {}) })),
      terminal: vi.fn(async (job: any, state: string, evidence: any, code?: string) => ({ ...job, providerState: state, evidence, failureCode: code })),
      measure: vi.fn(async (job: any, micros: number, source: string) => ({ ...job, providerCostMicros: micros, costSource: source })),
      beginPoll: vi.fn(async (job: any) => ({ job })),
      finishPoll: vi.fn(async (job: any) => job),
      readWork: vi.fn(async () => ({ request: options.request ?? s2s })),
      assetsReady: vi.fn(async (job: any, ids: string[]) => ({ ...job, assetState: 'ready', assetIds: ids })),
    };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const uploads = {
      storeWorkerOutput: vi.fn(async (_owner: string, file: any) => ({ attachmentId: `att_${String(file.sourceKey).split(':').pop()}` })),
      publishWorkerMediaMetadata: vi.fn(async () => undefined),
    };
    const sources = {
      resolve: vi.fn(async (_owner: string, id: string, kind: string) => ({ attachmentId: id, kind, url: `https://r2.example/${id}?sig=1`, mimeType: 'audio/mp4', size: 10, sha256: 'a'.repeat(64) })),
      downloadTo: vi.fn(async () => undefined),
    };
    const processing = {
      probe: vi.fn(async () => ({ durationMs: options.sourceMs ?? 13_900, hasAudio: true, hasVideo: false, container: 'mov' })),
      drivingVoice: vi.fn(async (_path: string, directory: string) => ({ path: `${directory}/driving-voice.mp3`, fileName: 'driving-voice.mp3', mimeType: 'audio/mpeg', kind: 'audio', size: 5, sha256: 'b'.repeat(64) })),
      prepare: vi.fn(async () => ({ metadata: { durationMs: 13_900, hasAudio: true, hasVideo: false, container: 'wav' }, playback: undefined, originalIsPlayback: true })),
    };
    const worker = new MediaJobWorker(jobs as never, credentials as never, uploads as never, {} as never, processing as never, sources as never, {} as never, {} as never, {} as never);
    return { worker: worker as any, fetcher, jobs, credentials, uploads, processing };
  }
  const sent = (fetcher: ReturnType<typeof vi.fn>, suffix: string) => fetcher.mock.calls.filter(([url]) => String(url).endsWith(suffix));

  describe('in a user\'s saved voice', () => {
    const SAVED = 'voice_0f8fad5b-d9cb-469f-a165-70867728950e';
    const CLONE = 'f480cd84ec3c446a9a46bf06a043e51e';
    const savedRequest = { ...s2s, voice: undefined, saved_voice_id: SAVED, clone_consent: true };
    function savedHarness(options: { clone?: Record<string, unknown>; recorded?: boolean; statuses?: string[] } = {}) {
      const h = harness();
      const statuses = [...(options.statuses ?? ['ACTIVE'])];
      const runs: Array<{ endpoint: string; body: any }> = [];
      const base = h.fetcher.getMockImplementation()!;
      h.fetcher.mockImplementation(async (url: unknown, init?: RequestInit) => {
        const path = String(url);
        if (path.endsWith('/v1/run')) {
          const body = JSON.parse(String(init!.body));
          runs.push({ endpoint: body.endpoint, body: body.input.body });
          if (body.endpoint === '/voices/clone') return json({ runId: 'run_clone', status: 'COMPLETED', output: { voice_id: CLONE }, billing: { reportedCost: { value: 0, unit: 'MICRO_DOLLAR' } } });
          if (body.endpoint === '/voices/get') return json({ runId: 'run_get', status: 'COMPLETED', output: { voice_id: CLONE, status: statuses.shift() ?? 'PENDING' } });
          if (body.endpoint === '/voices/delete') return json({ runId: 'run_del', status: 'COMPLETED', output: { status: 'release_scheduled' } });
        }
        return base(url, init);
      });
      const voices = {
        providerClone: vi.fn(async () => options.clone),
        resolveForSynthesis: vi.fn(async () => ({ reference: { attachmentId: 'att_ref' } })),
        recordProviderClone: vi.fn(async () => options.recorded ?? true),
        setProviderCloneStatus: vi.fn(async () => undefined),
      };
      h.worker.voices = voices;
      h.worker.cloneWaitMs = 0;
      return { ...h, voices, runs };
    }

    it('copies the voice to HeyGen once, with consent, then changes the speech into it', async () => {
      const h = savedHarness();
      await h.worker.dispatch(baseJob, savedRequest);
      expect(h.runs.map(run => run.endpoint)).toEqual(['/voices/clone', '/voices/get', '/speech-to-speech']);
      expect(h.runs[0]!.body).toEqual({ name: `jovita ${SAVED}`, audio: [{ type: 'url', url: 'https://r2.example/att_ref?sig=1' }], similarity: 'max' });
      expect(h.voices.recordProviderClone).toHaveBeenCalledWith('buyer', SAVED, expect.objectContaining({ provider: 'heygen', environment: 'testing', creatorId: 'dev-42', providerVoiceId: CLONE, status: 'pending' }));
      expect(h.voices.setProviderCloneStatus).toHaveBeenCalledWith('buyer', SAVED, expect.objectContaining({ creatorId: 'dev-42' }), 'active');
      expect(h.runs[2]!.body.voice_id).toBe(CLONE);
    });
    it('reuses the copy it already made, without asking again', async () => {
      const h = savedHarness({ clone: { provider: 'heygen', environment: 'testing', creatorId: 'dev-42', providerVoiceId: CLONE, status: 'active' } });
      await h.worker.dispatch(baseJob, { ...savedRequest, clone_consent: undefined });
      expect(h.runs.map(run => run.endpoint)).toEqual(['/speech-to-speech']);
    });
    it('never copies a voice without consent, and refuses saved voices on other routes', async () => {
      const h = savedHarness();
      await expect(h.worker.dispatch(baseJob, { ...savedRequest, clone_consent: false })).rejects.toMatchObject({ code: 'VOICE_CLONE_CONSENT_REQUIRED' });
      await expect(h.worker.dispatch({ ...baseJob, model: 'elevenlabs/speech-to-speech' }, { ...savedRequest, model: 'elevenlabs/speech-to-speech' })).rejects.toMatchObject({ code: 'SAVED_VOICE_ROUTE_UNSUPPORTED' });
      await expect(h.worker.dispatch(baseJob, { ...savedRequest, voice: HEYGEN_VOICE })).rejects.toMatchObject({ code: 'SPEECH_VOICE_UNAVAILABLE' });
      expect(h.runs).toHaveLength(0);
    });
    it('deletes its own copy when another job copied the voice first', async () => {
      const h = savedHarness({ recorded: false });
      h.voices.providerClone.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ provider: 'heygen', environment: 'testing', creatorId: 'dev-42', providerVoiceId: 'a'.repeat(32), status: 'active' });
      await h.worker.dispatch(baseJob, savedRequest);
      expect(h.runs.map(run => run.endpoint)).toEqual(['/voices/clone', '/voices/delete', '/speech-to-speech']);
      expect(h.runs[1]!.body).toEqual({ voice_id: CLONE });
      expect(h.runs[2]!.body.voice_id).toBe('a'.repeat(32));
    });
    it('stops before paying when HeyGen could not use the recording, and waits when the copy is not ready', async () => {
      const failed = savedHarness({ statuses: ['FAILED'] });
      await expect(failed.worker.dispatch(baseJob, savedRequest)).rejects.toMatchObject({ code: 'VOICE_CLONE_FAILED' });
      expect(failed.voices.setProviderCloneStatus).toHaveBeenCalledWith('buyer', SAVED, expect.anything(), 'failed');
      const slow = savedHarness({ statuses: [] });
      await expect(slow.worker.dispatch(baseJob, savedRequest)).rejects.toThrow('not ready yet');
      for (const h of [failed, slow]) expect(h.runs.some(run => run.endpoint === '/speech-to-speech')).toBe(false);
    });
  });

  it('checks the price, converts the recording to MP3 and sends a short-lived link with the target voice', async () => {
    const h = harness();
    const job = await h.worker.dispatch(baseJob, s2s);
    expect([job.providerState, job.providerRequestId]).toEqual(['running', 'run_s1']);
    expect(h.credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'monid');
    expect(h.processing.drivingVoice).toHaveBeenCalledWith(expect.any(String), expect.any(String), 0);
    const [[, init]] = sent(h.fetcher, '/v1/run') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'heygen', endpoint: '/speech-to-speech', input: { body: {
      voice_id: HEYGEN_VOICE, audio: { type: 'url', url: 'https://r2.example/att_speech-source?sig=1' } } } });
  });
  it('sends a video\'s sound for dubbing', async () => {
    const h = harness();
    await h.worker.dispatch(baseJob, { ...s2s, source_audio_attachment_id: undefined, source_video_attachment_id: 'att_clip' });
    expect(h.processing.probe).toHaveBeenCalledWith(expect.any(String), 'video');
    expect(sent(h.fetcher, '/v1/run')).toHaveLength(1);
  });
  it('sends text and a library voice for voiceover, and nothing from the tool\'s bookkeeping', async () => {
    const h = harness({ request: tts });
    await h.worker.dispatch({ ...baseJob, model: 'fishaudio/s2.1-pro' }, tts);
    const [[, init]] = sent(h.fetcher, '/v1/run') as [[string, RequestInit]];
    expect(JSON.parse(String(init.body)).input.body).toEqual({ text: 'Hola, bienvenidos.', voice_id: '8d2c17a9b26d4d83888ea67a1ee565b2', model: 's2.1-pro' });
    expect(h.processing.drivingVoice).not.toHaveBeenCalled();
  });
  it('pauses before any paid run when the price rises, the voice is wrong, or the recording is too long', async () => {
    const pricey = harness({ listed: perMinute('rate', 'standard', 0.2) });
    await expect(pricey.worker.dispatch(baseJob, s2s)).rejects.toMatchObject({ code: 'SPEECH_PRICE_CHANGED' });
    const wrongVoice = harness();
    await expect(wrongVoice.worker.dispatch(baseJob, { ...s2s, voice: ELEVEN_VOICE })).rejects.toMatchObject({ code: 'SPEECH_VOICE_UNAVAILABLE' });
    const over = harness({ sourceMs: 20_000 });
    await expect(over.worker.dispatch(baseJob, s2s)).rejects.toMatchObject({ code: 'COMPUTE_ALLOWANCE_EXCEEDED' });
    const long = harness({ sourceMs: 301_000 });
    await expect(long.worker.dispatch({ ...baseJob, pricingSnapshot: { ...baseJob.pricingSnapshot, allowance: { units: 400 } } }, s2s)).rejects.toMatchObject({ code: 'VOICE_TOO_LONG' });
    const both = harness();
    await expect(both.worker.dispatch(baseJob, { ...s2s, source_video_attachment_id: 'att_clip' })).rejects.toMatchObject({ code: 'SPEECH_SOURCE_REQUIRED' });
    for (const h of [pricey, wrongVoice, over, long, both]) expect(sent(h.fetcher, '/v1/run')).toHaveLength(0);
  });
  it('polls to success with the reported cost, and settles a failed run at zero', async () => {
    const h = harness();
    const job = await h.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '01M8GM6PW3WCV1JDY1TFVYBMCA' });
    expect([job.providerState, job.providerCostMicros, job.costSource]).toEqual(['succeeded', 22_400, 'monid_usage']);
    const failed = harness({ run: { runId: '01M8GM6PW3WCV1JDY1TFVYBMCA', status: 'COMPLETED', output: { error: { message: 'Voice not found' } } } });
    const lost = await failed.worker.poll({ ...baseJob, providerState: 'running', providerRequestId: '01M8GM6PW3WCV1JDY1TFVYBMCA' });
    expect([lost.providerState, lost.failureCode, lost.providerCostMicros]).toEqual(['failed', 'PROVIDER_FAILED', 0]);
  });
  it('stores the finished sound from HeyGen\'s storage as WAV', async () => {
    const h = harness();
    const job = await h.worker.persistMonidAudio({ ...baseJob, providerState: 'succeeded', providerRequestId: '01M8GM6PW3WCV1JDY1TFVYBMCA', providerCostMicros: 22_400 }, s2s);
    expect(job.assetState).toBe('ready');
    expect(h.uploads.storeWorkerOutput).toHaveBeenCalledWith('buyer', expect.objectContaining({ fileName: 'voice.wav', mimeType: 'audio/wav' }));
  });
  describe('a sound effect from words', () => {
    const model = 'monid-elevenlabs/sound-v2';
    const route = MONID_AUDIO_ROUTES[model]!;
    const listed = perMinute('model_id', 'eleven_text_to_sound_v2');
    const request = { kind: 'audio', model, prompt: ' Rain on a window ', duration: 5, loop: true, route_id: 'audio:monid-elevenlabs/sound-v2:second' };
    it('pins the price, the model and the limits', () => {
      expect(monidListedMicrosPerUnit(listed, route)).toBe(2_000);
      expect(monidAudioBody(route, { voice: '', prompt: 'Door knock', seconds: 3 })).toEqual({ text: 'Door knock', duration_seconds: 3, model_id: 'eleven_text_to_sound_v2' });
      for (const bad of [{ prompt: '', seconds: 3 }, { prompt: 'x'.repeat(451), seconds: 3 }]) expect(() => monidAudioBody(route, { voice: '', ...bad })).toThrow('2-450');
      for (const seconds of [0, 2.5, 31, Number.NaN]) expect(() => monidAudioBody(route, { voice: '', prompt: 'rain', seconds })).toThrow('1-30');
    });
    it('makes one paid run with the description, length and loop only', async () => {
      const h = harness({ listed });
      const job = await h.worker.dispatch({ ...baseJob, model }, request);
      expect(job.providerState).toBe('running');
      const runs = sent(h.fetcher, '/v1/run') as [string, RequestInit][];
      expect(runs).toHaveLength(1);
      expect(JSON.parse(String(runs[0]![1].body))).toEqual({ provider: 'elevenlabs', endpoint: '/v1/sound-generation',
        input: { body: { text: 'Rain on a window', duration_seconds: 5, loop: true, model_id: 'eleven_text_to_sound_v2' } } });
    });
    it('pays for nothing when the price rises or the input is wrong', async () => {
      const pricey = harness({ listed: perMinute('model_id', 'eleven_text_to_sound_v2', 0.2) });
      await expect(pricey.worker.dispatch({ ...baseJob, model }, request)).rejects.toMatchObject({ code: 'SPEECH_PRICE_CHANGED' });
      const wrong = harness({ listed });
      await expect(wrong.worker.dispatch({ ...baseJob, model }, { ...request, source_audio_attachment_id: 'att_x' })).rejects.toMatchObject({ code: 'SOUND_INPUT_UNSUPPORTED' });
      await expect(wrong.worker.dispatch({ ...baseJob, model }, { ...request, prompt: '' })).rejects.toMatchObject({ code: 'SOUND_INPUT_INVALID' });
      for (const h of [pricey, wrong]) expect(sent(h.fetcher, '/v1/run')).toHaveLength(0);
    });
    it('counts a refused run as failed, with no cost', async () => {
      const refused = { runId: '01M8GM6PW3WCV1JDY1TFVYBMCA', status: 'COMPLETED', outcome: 'FAILED', output: null, cost: { value: 0, currency: 'USD' } };
      const h = harness({ listed, run: refused });
      const lost = await h.worker.poll({ ...baseJob, model, providerState: 'running', providerRequestId: '01M8GM6PW3WCV1JDY1TFVYBMCA' });
      expect([lost.providerState, lost.providerCostMicros]).toEqual(['failed', 0]);
    });
  });
  it('refuses an audio link that is not on the expected storage', async () => {
    const h = harness({ run: { ...heygenDone, output: { audio_url: 'https://evil.example/a.wav' } } });
    await expect(h.worker.persistMonidAudio({ ...baseJob, providerState: 'succeeded', providerRequestId: '01M8GM6PW3WCV1JDY1TFVYBMCA' }, s2s)).rejects.toThrow('expected storage');
  });
});
