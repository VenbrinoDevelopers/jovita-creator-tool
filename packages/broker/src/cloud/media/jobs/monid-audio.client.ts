import { ProviderOutcomeUnknownError } from '../../saas-store/capabilities/capability-operation.types.js';
import { MediaOutputLinkError, MediaProviderRejection } from './openrouter-media.client.js';
import { MEDIA_PROVIDER_REQUEST_TIMEOUT_MS } from './media-job-timing.js';
import { MonidVideoClient, monidRunCostMicros } from './monid-video.client.js';

/**
 * Sound models that run on Monid with the tool developer's own Monid connection (approved 28 Nov 2026).
 * Each Jovita model id is pinned to one Monid endpoint, one price variant and a price cap per unit.
 * A live price above the cap pauses submission instead of selling at a loss. Prices checked 28 Nov 2026.
 */
export interface MonidAudioRoute {
  provider: 'heygen' | 'elevenlabs' | 'fishaudio' | 'minimax';
  endpoint: string;
  operation: 'speech-to-speech' | 'text-to-speech' | 'music' | 'sound';
  /** The Monid price variant: `when[key] === value`. `send` puts the value in the body (model choice). */
  variant?: { key: string; value: string; send: boolean };
  /** What Monid bills: seconds of input audio, characters of text, or UTF-8 bytes of text. */
  unit: 'second' | 'character' | 'byte' | 'song';
  /** Most we accept per single unit, in micro-dollars. */
  maxMicrosPerUnit: number;
  /** Voice ids this provider issues. */
  voice: RegExp;
  /** Where the finished audio is: HeyGen's own WAV link, or a Monid file link (MP3). */
  output: 'heygen-wav' | 'monid-mp3' | 'minimax-mp3';
  maxInputSeconds?: number;
}

const HEYGEN_VOICE = /^[0-9a-f]{32}$/;
const ELEVEN_VOICE = /^[A-Za-z0-9]{20}$/;
const FISH_VOICE = /^[0-9a-f]{32}$/;

export const MONID_AUDIO_ROUTES: Readonly<Record<string, MonidAudioRoute>> = {
  // Voice change and dubbing: the words, timing and delivery stay; the voice changes. $0.12 per minute of input, up to 5 minutes.
  'heygen/speech-to-speech': { provider: 'heygen', endpoint: '/speech-to-speech', operation: 'speech-to-speech',
    variant: { key: 'rate', value: 'standard', send: false }, unit: 'second', maxMicrosPerUnit: 2_000, voice: HEYGEN_VOICE, output: 'heygen-wav', maxInputSeconds: 300 },
  // Keeps emotion as well; 29 languages. $0.12 per minute of input, up to 5 minutes.
  'elevenlabs/speech-to-speech': { provider: 'elevenlabs', endpoint: '/v1/speech-to-speech', operation: 'speech-to-speech',
    variant: { key: 'model_id', value: 'eleven_multilingual_sts_v2', send: true }, unit: 'second', maxMicrosPerUnit: 2_000, voice: ELEVEN_VOICE, output: 'monid-mp3', maxInputSeconds: 300 },
  // Voiceover with any of Fish Audio's 2M+ library voices, 83 languages. $0.015 per 1,000 bytes of text.
  'fishaudio/s2.1-pro': { provider: 'fishaudio', endpoint: '/text-to-speech', operation: 'text-to-speech',
    variant: { key: 'model', value: 's2.1-pro', send: true }, unit: 'byte', maxMicrosPerUnit: 15, voice: FISH_VOICE, output: 'monid-mp3' },
  // ElevenLabs with its whole voice library (OpenRouter has only 21 preset voices). Per character.
  'elevenlabs/tts-eleven-v3': { provider: 'elevenlabs', endpoint: '/text-to-speech', operation: 'text-to-speech',
    variant: { key: 'model_id', value: 'eleven_v3', send: true }, unit: 'character', maxMicrosPerUnit: 80, voice: ELEVEN_VOICE, output: 'monid-mp3' },
  'elevenlabs/tts-multilingual-v2': { provider: 'elevenlabs', endpoint: '/text-to-speech', operation: 'text-to-speech',
    variant: { key: 'model_id', value: 'eleven_multilingual_v2', send: true }, unit: 'character', maxMicrosPerUnit: 80, voice: ELEVEN_VOICE, output: 'monid-mp3' },
  'elevenlabs/tts-flash-v2.5': { provider: 'elevenlabs', endpoint: '/text-to-speech', operation: 'text-to-speech',
    variant: { key: 'model_id', value: 'eleven_flash_v2_5', send: true }, unit: 'character', maxMicrosPerUnit: 40, voice: ELEVEN_VOICE, output: 'monid-mp3' },
  // HeyGen voices (public and cloned). $0.03 or $0.004 (Turbo) per 1,000 characters.
  'heygen/tts-voice-1': { provider: 'heygen', endpoint: '/text-to-speech', operation: 'text-to-speech',
    variant: { key: 'model', value: 'heygen-voice-1', send: true }, unit: 'character', maxMicrosPerUnit: 30, voice: HEYGEN_VOICE, output: 'heygen-wav' },
  'heygen/tts-voice-1-turbo': { provider: 'heygen', endpoint: '/text-to-speech', operation: 'text-to-speech',
    variant: { key: 'model', value: 'heygen-voice-1-turbo', send: true }, unit: 'character', maxMicrosPerUnit: 4, voice: HEYGEN_VOICE, output: 'heygen-wav' },
  // A whole song with vocals and lyrics (or instrumental), $0.15 per song. MiniMax picks the length (about 2 minutes in a test).
  // ElevenLabs Music (v2) through Monid, on the tools team's Monid key (founder, 28 Nov 2026: no ElevenLabs key of its own).
  // Prompt-only generation, 3-300 s, billed per second of the length asked for ($0.15 a minute). No edits.
  'monid-elevenlabs/music': { provider: 'elevenlabs', endpoint: '/v1/music', operation: 'music',
    variant: { key: 'model_id', value: 'music_v2', send: true }, unit: 'second', maxMicrosPerUnit: 2_500, voice: /^$/, output: 'monid-mp3', maxInputSeconds: 300 },
  // One sound effect from words (Sound Effects, founder, 2 Jan 2027): $0.12 a minute, billed for the exact length asked for.
  // ElevenLabs removes this model on 1 March 2027; Monid listed no newer one on 2 Jan 2027.
  'monid-elevenlabs/sound-v2': { provider: 'elevenlabs', endpoint: '/v1/sound-generation', operation: 'sound',
    variant: { key: 'model_id', value: 'eleven_text_to_sound_v2', send: true }, unit: 'second', maxMicrosPerUnit: 2_000, voice: /^$/, output: 'monid-mp3', maxInputSeconds: 30 },
  'minimax/music-3.0': { provider: 'minimax', endpoint: '/v1/music_generation', operation: 'music',
    variant: { key: 'model', value: 'music-3.0', send: true }, unit: 'song', maxMicrosPerUnit: 150_000, voice: /^$/, output: 'minimax-mp3' },
};

export function isMonidAudioModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(MONID_AUDIO_ROUTES, model);
}

export function monidAudioRoute(model: unknown): MonidAudioRoute {
  if (!isMonidAudioModel(model)) throw new Error('Unsupported Monid audio route');
  return MONID_AUDIO_ROUTES[model]!;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const MONID_UNIT: Record<MonidAudioRoute['unit'], string> = { second: 'second', character: 'character', byte: 'byte', song: 'call' };

/** The live price Monid lists for this route's variant, per single unit in micro-dollars, or null if it does not match. */
export function monidListedMicrosPerUnit(details: Record<string, unknown>, route: MonidAudioRoute): number | null {
  const price = object(details.price);
  const variants = Array.isArray(price.variants) ? price.variants.map(object) : [];
  const chosen = route.variant
    ? object(variants.find(row => object(row.when)[route.variant!.key] === route.variant!.value)?.price)
    : price;
  const amount = object(chosen.amount);
  const per = Number(chosen.per ?? 1);
  // A song is priced per call (PER_CALL, no unit); the others per unit.
  const unit = chosen.unit ?? (chosen.type === 'PER_CALL' ? 'call' : undefined);
  if (unit !== MONID_UNIT[route.unit] || !Number.isFinite(per) || per <= 0 || amount.currency !== 'USD') return null;
  const value = Number(amount.value);
  if (!Number.isFinite(value) || value < 0) return null;
  return (value * 1_000_000) / per;
}

/** How many units a text costs on this route (UTF-8 bytes for Fish; characters otherwise). */
export function monidTextUnits(route: MonidAudioRoute, text: string): number {
  return route.unit === 'byte' ? Buffer.byteLength(text, 'utf8') : Array.from(text).length;
}

/**
 * The exact Monid body. Text-to-speech takes text and a voice; speech-to-speech takes a short-lived HTTPS link to the
 * recording and the target voice. Nothing else from the tool request reaches the provider.
 */
export function monidAudioBody(route: MonidAudioRoute, input: { voice: string; text?: string; audioUrl?: string; seconds?: number; language?: string; removeBackgroundNoise?: boolean; prompt?: string; lyrics?: string; instrumental?: boolean; loop?: boolean }): Record<string, unknown> {
  const model = route.variant?.send ? { [route.variant.key]: route.variant.value } : {};
  if (route.operation === 'sound') {
    const text = input.prompt?.trim() ?? '';
    if (text.length < 2 || text.length > 450) throw new Error('The sound description must be 2-450 characters');
    const seconds = Number(input.seconds);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > (route.maxInputSeconds ?? 30)) throw new Error('A sound must be 1-30 whole seconds');
    return { text, duration_seconds: seconds, ...model, ...(input.loop === true ? { loop: true } : {}) };
  }
  if (route.operation === 'music' && route.provider === 'elevenlabs') {
    const prompt = input.prompt?.trim() ?? '';
    if (!prompt || prompt.length > 2000) throw new Error('A music prompt of 1-2000 characters is required');
    if (input.lyrics !== undefined) throw new Error('ElevenLabs music here takes a prompt only (describe any vocals in it)');
    const seconds = Number(input.seconds);
    if (!Number.isInteger(seconds) || seconds < 3 || seconds > (route.maxInputSeconds ?? 300)) throw new Error('Music length must be 3-300 whole seconds');
    return { prompt, music_length_ms: seconds * 1000, ...model, ...(input.instrumental === true ? { force_instrumental: true } : {}) };
  }
  if (route.operation === 'music') {
    const prompt = input.prompt?.trim() ?? '';
    const lyrics = input.lyrics?.trim() ?? '';
    if (prompt.length > 2000 || lyrics.length > 3500) throw new Error('Music prompt or lyrics are too long');
    if (input.instrumental === true && (!prompt || lyrics)) throw new Error('An instrumental needs a prompt and no lyrics');
    if (input.instrumental !== true && !prompt && !lyrics) throw new Error('A song needs a prompt or lyrics');
    // Without lyrics, MiniMax writes them from the prompt.
    return { ...model, ...(prompt ? { prompt } : {}), ...(lyrics ? { lyrics } : {}), is_instrumental: input.instrumental === true,
      ...(input.instrumental !== true && !lyrics ? { lyrics_optimizer: true } : {}) };
  }
  if (!route.voice.test(input.voice)) throw new Error('Invalid voice for this route');
  if (route.operation === 'text-to-speech') {
    const text = input.text?.trim() ?? '';
    if (!text || text.length > 5000) throw new Error('Speech text must be 1-5000 characters');
    if (input.language !== undefined && (route.provider !== 'heygen' || !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(input.language))) throw new Error('Invalid speech language');
    return { text, voice_id: input.voice, ...model, ...(input.language ? { language: input.language } : {}) };
  }
  let url: URL;
  try { url = new URL(String(input.audioUrl)); } catch { throw new Error('Speech-to-speech needs a recording link'); }
  if (url.protocol !== 'https:') throw new Error('Speech-to-speech needs an HTTPS recording link');
  const seconds = Number(input.seconds);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > (route.maxInputSeconds ?? 300)) throw new Error('Recording length is outside the route limits');
  const noise = input.removeBackgroundNoise === true ? { remove_background_noise: true } : {};
  if (route.provider === 'heygen') return { voice_id: input.voice, audio: { type: 'url', url: url.href }, ...noise };
  // ElevenLabs holds five minutes unless told the length; the hint is Monid-only and never sent upstream.
  return { audio_url: url.href, voice_id: input.voice, ...model, ...noise, expected_duration_minutes: Math.min(5, Math.ceil(seconds) / 60) };
}

export type MonidAudioState = 'running' | 'completed' | 'failed';

/**
 * Where HeyGen delivers finished audio: its own site (resource2.heygen.ai, seen 28 Nov 2026) or its own Amazon S3
 * bucket as a signed link (heygen-resources-prod.s3.amazonaws.com, seen 23 Dec 2026). A bucket name belongs to one
 * owner, so only that exact bucket passes; no other amazonaws.com host does.
 */
export const HEYGEN_AUDIO_HOST = /^(?:(?:[a-z0-9-]+\.)*heygen\.ai|heygen-resources-prod\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com)$/i;

/**
 * Where MiniMax delivers a finished song: its Alibaba storage bucket (minimax-….oss-….aliyuncs.com, seen 28 Nov 2026)
 * or its own CDN (speech.cdn.minimax.io, seen 25 Dec 2026). Only bucket names that start with "minimax-" and hosts
 * under minimax.io pass; no other aliyuncs.com host does.
 */
export const MINIMAX_AUDIO_HOST = /^(?:minimax-[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com|(?:[a-z0-9-]+\.)*minimax\.io)$/i;

function audioLink(run: Record<string, unknown>): { url?: string; base64?: string } {
  const output = object(run.output);
  const minimax = object(output.data);
  if (typeof minimax.audio === 'string' && /^https:/i.test(minimax.audio)) return { url: minimax.audio };
  if (typeof output.audio_url === 'string' && output.audio_url) return { url: output.audio_url };
  const audio = object(output.audio);
  if (typeof audio.download_link === 'string' && audio.download_link && audio.expired !== true) return { url: audio.download_link };
  if (typeof output.audio_base64 === 'string' && output.audio_base64) return { base64: output.audio_base64 };
  return {};
}

/** Done only when Monid finished the run and it carries audio; a finished run without audio was a provider error. */
export function monidAudioState(run: Record<string, unknown>): MonidAudioState {
  const status = String(run.status ?? '').toUpperCase();
  if (['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'TIMED_OUT'].includes(status)) return 'failed';
  if (status !== 'COMPLETED') return 'running';
  const link = audioLink(run);
  return link.url || link.base64 ? 'completed' : 'failed';
}

/** Evidence kept on the job: identity, status, length and cost. Audio links (signed, short-lived) are never stored. */
export function monidAudioEvidence(run: Record<string, unknown>): Record<string, unknown> {
  const output = object(run.output);
  const error = object(output.error);
  const cost = monidRunCostMicros(run);
  const message = [error.message, output.message, typeof output.error === 'string' ? output.error : undefined].find(value => typeof value === 'string') as string | undefined;
  return {
    id: typeof run.runId === 'string' ? run.runId : undefined,
    status: monidAudioState(run),
    monid_status: typeof run.status === 'string' ? run.status : undefined,
    ...(Number.isFinite(Number(output.duration)) ? { output_seconds: Number(output.duration) } : {}),
    ...(Number.isFinite(Number(object(output.extra_info).music_duration)) ? { output_seconds: Number(object(output.extra_info).music_duration) / 1000 } : {}),
    ...(Number.isFinite(Number(output.billed_seconds)) ? { billed_seconds: Number(output.billed_seconds) } : {}),
    ...(Number.isFinite(Number(run.billedUnits)) ? { billed_units: Number(run.billedUnits) } : {}),
    ...(message ? { provider_message: message.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 300) } : {}),
    ...(cost !== null ? { cost_micros: cost } : {}),
  };
}

const MAX_AUDIO_BYTES = 100 * 1024 * 1024;

/** Worker-only Monid client for sound runs. Same rules as video: price check first, one paid POST, never retried. */
export class MonidAudioClient extends MonidVideoClient {
  async inspectAudio(route: MonidAudioRoute, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { status, json } = await this.call('POST', '/v1/inspect', { provider: route.provider, endpoint: route.endpoint }, signal);
    if (status === 404) throw new Error('Monid audio endpoint is not listed');
    return json;
  }

  async submitAudio(route: MonidAudioRoute, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { status, json } = await this.call('POST', '/v1/run', { provider: route.provider, endpoint: route.endpoint, input: { body } }, signal);
    if (status === 404) throw new MediaProviderRejection(404, undefined, 'Monid audio endpoint or voice was not found');
    if (typeof json.runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(json.runId)) {
      throw new ProviderOutcomeUnknownError('Monid run receipt has no run id; do not resubmit');
    }
    return json;
  }

  /** A free Monid run (voice clone, status, delete), polled until it finishes. */
  private async runFree(provider: string, endpoint: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const started = await this.call('POST', '/v1/run', { provider, endpoint, input: { body } }, signal);
    if (started.status === 404) throw new MediaProviderRejection(404, undefined, 'Monid voice was not found');
    let run = started.json;
    const runId = typeof run.runId === 'string' ? run.runId : '';
    for (let i = 0; i < 30 && runId && !['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(String(run.status)); i++) {
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
      run = await this.videoStatus(runId, signal);
    }
    if (String(run.status) !== 'COMPLETED') throw new Error(`Monid ${endpoint} did not finish`);
    const cost = monidRunCostMicros(run);
    if (cost !== null && cost > 0) throw new Error(`Monid ${endpoint} is no longer free`);
    return object(run.output);
  }
  protected pollMs = 1_000;

  /** Copies a voice into HeyGen from one recording link. Free. Returns HeyGen's voice id. */
  async cloneHeygenVoice(recordingUrl: string, label: string, signal?: AbortSignal): Promise<string> {
    const url = new URL(recordingUrl);
    if (url.protocol !== 'https:') throw new Error('Voice recording link must be HTTPS');
    const output = await this.runFree('heygen', '/voices/clone', { name: label.slice(0, 100), audio: [{ type: 'url', url: url.href }], similarity: 'max' }, signal);
    if (typeof output.voice_id !== 'string' || !/^[0-9a-f]{32}$/.test(output.voice_id)) throw new Error('HeyGen returned no voice id');
    return output.voice_id;
  }

  /** HeyGen's status for a voice: ACTIVE when it can speak, FAILED when the recording could not be used. */
  async heygenVoiceStatus(voiceId: string, signal?: AbortSignal): Promise<'active' | 'pending' | 'failed'> {
    if (!/^[0-9a-f]{32}$/.test(voiceId)) throw new Error('Invalid HeyGen voice id');
    const status = String((await this.runFree('heygen', '/voices/get', { voice_id: voiceId }, signal)).status ?? '').toUpperCase();
    return status === 'ACTIVE' ? 'active' : status === 'FAILED' ? 'failed' : 'pending';
  }

  /** Deletes a voice copied into HeyGen. A voice that is already gone counts as deleted. */
  async deleteHeygenVoice(voiceId: string, signal?: AbortSignal): Promise<void> {
    if (!/^[0-9a-f]{32}$/.test(voiceId)) throw new Error('Invalid HeyGen voice id');
    try { await this.runFree('heygen', '/voices/delete', { voice_id: voiceId }, signal); }
    catch (error) { if (!(error instanceof MediaProviderRejection && error.status === 404)) throw error; }
  }

  /**
   * The finished audio as bytes with its type. HeyGen links must be on HeyGen's storage, Monid file links on Monid's.
   * The run is read again just before, because Monid file links last about an hour.
   */
  async audioContent(route: MonidAudioRoute, run: Record<string, unknown>, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: 'audio/wav' | 'audio/mpeg' }> {
    if (monidAudioState(run) !== 'completed') throw new Error('Monid audio is not ready');
    const mimeType = route.output === 'heygen-wav' ? 'audio/wav' : 'audio/mpeg';
    const link = audioLink(run);
    if (link.base64) {
      const bytes = Buffer.from(link.base64, 'base64');
      if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) throw new Error('Monid audio is empty or too large');
      return { bytes, mimeType };
    }
    let url: URL;
    try { url = new URL(String(link.url)); } catch { throw new Error('Monid returned an invalid audio link'); }
    const host = route.output === 'heygen-wav' ? HEYGEN_AUDIO_HOST : route.output === 'minimax-mp3' ? MINIMAX_AUDIO_HOST : /^sfs\.monid\.ai$/i;
    if (url.protocol !== 'https:' || !host.test(url.hostname) || url.username || url.password) {
      throw new MediaOutputLinkError('Monid audio link is not on the expected storage');
    }
    const response = await this.fetcher(url, {
      redirect: 'error', headers: { 'User-Agent': 'jovita-media-worker/1.0' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Monid audio download failed (${response.status})`); }
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_AUDIO_BYTES) { await response.body?.cancel(); throw new Error('Monid audio is too large'); }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) throw new Error('Monid audio is empty or too large');
    return { bytes, mimeType };
  }
}
