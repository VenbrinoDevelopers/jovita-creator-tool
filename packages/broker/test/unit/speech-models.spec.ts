import { describe, it, expect, vi, afterEach } from 'vitest';
import { SPEECH_MODEL_SPECS, isSpeechModel, speechProviderPayload } from '../../src/cloud/media/jobs/speech-models.js';
import { compileMediaJob, PRESET_VOICES, SPEECH_ROUTE_MODELS } from '../../src/cloud/media/jobs/media-route-policy.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
afterEach(() => vi.unstubAllGlobals());

describe('speech model table', () => {
  it('lists the multilingual models needed for dubbing', () => {
    for (const model of ['elevenlabs/eleven-v3', 'elevenlabs/eleven-v4', 'elevenlabs/eleven-v4-turbo', 'elevenlabs/eleven-multilingual-v2',
      'elevenlabs/eleven-flash-v2.5', 'google/gemini-3.8-flash-tts', 'google/gemini-2.5-pro-tts', 'microsoft/mai-voice-2.1']) {
      expect(isSpeechModel(model)).toBe(true);
      expect(SPEECH_MODEL_SPECS[model]!.languages).toBe('multilingual');
    }
    expect(isSpeechModel('openai/gpt-audio')).toBe(false);
    expect(isSpeechModel('microsoft/anything-else')).toBe(false);
  });

  it('sends a preset-voice model only the fields it takes', () => {
    expect(speechProviderPayload({ model: 'elevenlabs/eleven-v3', input: 'Hola', voice: 'george', response_format: 'mp3',
      speed: 1, duration: 5, operation: 'generate', kind: 'audio', route_id: 'x' }))
      .toEqual({ model: 'elevenlabs/eleven-v3', input: 'Hola', voice: 'george', response_format: 'mp3' });
    expect(speechProviderPayload({ model: 'microsoft/mai-voice-2.1', input: 'Hi', voice: 'en-US-Harper:MAI-Voice-2.1', duration: 3 }))
      .toEqual({ model: 'microsoft/mai-voice-2.1', input: 'Hi', voice: 'en-US-Harper:MAI-Voice-2.1', response_format: 'mp3', speed: 1 });
    expect(speechProviderPayload({ model: 'microsoft/mai-voice-2', input: 'Hi', voice: 'v', speed: 1.5, provider: { options: { azure: { style: 'cheerful' } } } }))
      .toMatchObject({ speed: 1.5, provider: { options: { azure: { style: 'cheerful' } } } });
  });

  it('asks Gemini TTS for WAV, the only file it returns, even when the caller asked for MP3', () => {
    expect(speechProviderPayload({ model: 'google/gemini-3.8-flash-tts', input: 'Hola', voice: 'Kore', response_format: 'mp3' }))
      .toEqual({ model: 'google/gemini-3.8-flash-tts', input: 'Hola', voice: 'Kore', response_format: 'wav' });
  });

  it('refuses a speed or style the model does not take, instead of dropping it', () => {
    expect(() => speechProviderPayload({ model: 'elevenlabs/eleven-v3', input: 'x', voice: 'george', speed: 1.2 })).toThrow('speaking speed');
    expect(() => speechProviderPayload({ model: 'google/gemini-3.8-flash-tts', input: 'x', voice: 'Kore', provider: { options: { azure: { style: 'sad' } } } })).toThrow('speaking style');
    expect(() => speechProviderPayload({ model: 'microsoft/mai-voice-2', input: 'x', voice: 'v', speed: 3 })).toThrow('Invalid speaking speed');
    expect(() => speechProviderPayload({ model: 'openai/gpt-audio', input: 'x' })).toThrow('Unsupported speech model');
  });

  it('sends the saved-voice recording, not a voice name, to Fish', () => {
    const refs = [{ type: 'input_audio', input_audio: { data: 'data:audio/mpeg;base64,AAAA' } }];
    expect(speechProviderPayload({ model: 'fish-audio/s2.1-pro', input: 'x', input_references: refs, response_format: 'mp3', speed: 1 }))
      .toEqual({ model: 'fish-audio/s2.1-pro', input: 'x', input_references: refs, response_format: 'mp3' });
  });
});

describe('Voice Studio Pro on ElevenLabs v3', () => {
  it('routes Pro to ElevenLabs v3 with its preset voices', () => {
    expect(SPEECH_ROUTE_MODELS.pro).toBe('elevenlabs/eleven-v3');
    expect([PRESET_VOICES.narrator.providerId, PRESET_VOICES.calm.providerId, PRESET_VOICES.storyteller.providerId]).toEqual(['george', 'sarah', 'brian']);
    const compiled = compileMediaJob({ studio: 'voice-studio', operation: 'speak', profile: 'pro', request: { schema_version: '1', text: 'Once upon a time', voice: 'storyteller' } });
    expect(compiled).toMatchObject({ provider: 'openrouter', model: 'elevenlabs/eleven-v3', routeId: 'voice-studio:speak:pro:elevenlabs/eleven-v3' });
    expect(speechProviderPayload({ ...compiled.request, kind: 'audio' })).toEqual({ model: 'elevenlabs/eleven-v3', input: 'Once upon a time', voice: 'brian', response_format: 'mp3' });
  });
  it('still refuses speed and style changes in Pro', () => {
    expect(() => compileMediaJob({ studio: 'voice-studio', operation: 'speak', profile: 'pro', request: { schema_version: '1', text: 'x', voice: 'narrator', speed: 1.2 } })).toThrow('unavailable in Pro');
  });
});

describe('media worker speech live checks', () => {
  const job = { jobId: 'media_s1', ownerId: 'buyer', environment: 'testing', toolJobId: 'job_s1', provider: 'openrouter', model: 'elevenlabs/eleven-v3',
    providerState: 'queued', assetState: 'pending', providerCostMicros: null, cancellationRequested: false,
    pricingSnapshot: { toolJob: true, allowance: { units: 5 }, credentialCreatorId: 'dev-42' } };
  const request = { kind: 'audio', model: 'elevenlabs/eleven-v3', input: 'Bonjour', voice: 'george', duration: 5, route_id: 'audio:elevenlabs/eleven-v3:second' };

  function harness(options: { endpoints?: unknown[]; voices?: string[] } = {}) {
    const fetcher = vi.fn(async (url: unknown, _init?: RequestInit) => {
      const path = String(url);
      if (path.includes('/models?output_modalities=speech')) return json({ data: [{ id: 'elevenlabs/eleven-v3', supported_voices: options.voices ?? ['george', 'sarah'] }] });
      if (path.includes('/models/elevenlabs/eleven-v3/endpoints')) return json({ data: { id: 'elevenlabs/eleven-v3', endpoints: options.endpoints ?? [{ provider_name: 'ElevenLabs' }] } });
      // Stop at the paid call: the test only checks what was sent.
      if (path.endsWith('/audio/speech')) return json({ error: { code: 'test_stop', message: 'stop' } }, 400);
      throw new Error(`unexpected ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const jobs = { transition: vi.fn(async (j: any, state: string) => ({ ...j, providerState: state })) };
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
    const worker = new MediaJobWorker(jobs as never, credentials as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    return { worker: worker as any, fetcher, credentials };
  }

  it('sends a tool\'s ElevenLabs v3 call on the developer\'s key without its bookkeeping fields', async () => {
    const h = harness();
    await expect(h.worker.dispatch(job, request)).rejects.toThrow();
    expect(h.credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'openrouter');
    const post = h.fetcher.mock.calls.find(([url]) => String(url).endsWith('/audio/speech'))!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ model: 'elevenlabs/eleven-v3', input: 'Bonjour', voice: 'george', response_format: 'mp3' });
  });

  it('fails once, before any paid call, when the model has no serving endpoint (BYOK-only)', async () => {
    const h = harness({ endpoints: [] });
    await expect(h.worker.dispatch(job, request)).rejects.toMatchObject({ code: 'SPEECH_ROUTE_UNAVAILABLE' });
    expect(h.fetcher.mock.calls.some(([url]) => String(url).endsWith('/audio/speech'))).toBe(false);
  });

  it('fails once when the voice is not one the model lists', async () => {
    const h = harness({ voices: ['sarah'] });
    await expect(h.worker.dispatch(job, request)).rejects.toMatchObject({ code: 'SPEECH_VOICE_UNAVAILABLE' });
    expect(h.fetcher.mock.calls.some(([url]) => String(url).endsWith('/audio/speech'))).toBe(false);
  });
});
