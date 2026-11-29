/**
 * OpenRouter text-to-speech models the broker will call, and the request shape each one takes.
 * Adding a model here is the whole change: the client, the worker and the live check all read this table.
 * A model listed here is still called only when the key's live `discover('speech')` lists it (and its voice);
 * a BYOK-only model drops out of that list and fails once with SPEECH_ROUTE_UNAVAILABLE.
 *
 * Prices are OpenRouter's list prices on 28 Nov 2026, per character of input (kept for reference; the job
 * is measured from OpenRouter's reported usage, never from this table).
 */
export type SpeechShape =
  /** A named preset voice from the model's live `supported_voices`. */
  | 'preset-voice'
  /** No preset voice: one private voice recording (and optional transcript) is sent with each request. */
  | 'stateless-clone';

export interface SpeechModelSpec {
  shape: SpeechShape;
  /** The provider takes `speed` (0.5-2). Others are sent no speed, and a speed other than 1 is refused. */
  speed: boolean;
  /** Azure speaking styles (`provider.options.azure.style`) apply. */
  azureStyle: boolean;
  /** Languages the model speaks well enough for dubbing, as the provider states it. */
  languages: 'english' | 'multilingual';
  /** USD per 1,000 characters on OpenRouter, for reference only. */
  usdPer1kChars: number;
  /** Audio the provider returns. Gemini TTS returns only WAV or PCM (checked live 28 Nov 2026); the rest MP3. */
  format?: 'mp3' | 'wav';
}

const MAI = { shape: 'preset-voice', speed: true, azureStyle: true } as const;
const ELEVEN = { shape: 'preset-voice', speed: false, azureStyle: false, languages: 'multilingual' } as const;
const GEMINI = { shape: 'preset-voice', speed: false, azureStyle: false, languages: 'multilingual', format: 'wav' } as const;

export const SPEECH_MODEL_SPECS: Readonly<Record<string, SpeechModelSpec>> = {
  // Microsoft MAI-Voice (Azure-served). 2.1 has 97 voices across 23 languages.
  'microsoft/mai-voice-2-flash': { ...MAI, languages: 'multilingual', usdPer1kChars: 0.015 },
  'microsoft/mai-voice-2': { ...MAI, languages: 'multilingual', usdPer1kChars: 0.022 },
  'microsoft/mai-voice-2.1': { ...MAI, languages: 'multilingual', usdPer1kChars: 0.022 },
  'microsoft/mai-voice-2.1-flash': { ...MAI, languages: 'multilingual', usdPer1kChars: 0.015 },
  // MiniMax HD is BYOK-only on OpenRouter since Nov 2026 (no serving endpoint): calls fail once with SPEECH_ROUTE_UNAVAILABLE.
  'minimax/speech-2.8-hd': { shape: 'preset-voice', speed: false, azureStyle: false, languages: 'multilingual', usdPer1kChars: 0.1 },
  // ElevenLabs on OpenRouter: 21 preset voices. Voice Studio Pro uses v3 (narrator george, calm sarah, storyteller brian) (no custom voices), 5,000 characters per request.
  'elevenlabs/eleven-v3': { ...ELEVEN, usdPer1kChars: 0.08 },
  'elevenlabs/eleven-v4': { ...ELEVEN, usdPer1kChars: 0.08 },
  'elevenlabs/eleven-v4-turbo': { ...ELEVEN, usdPer1kChars: 0.04 },
  'elevenlabs/eleven-multilingual-v2': { ...ELEVEN, usdPer1kChars: 0.08 },
  'elevenlabs/eleven-flash-v2.5': { ...ELEVEN, usdPer1kChars: 0.04 },
  // Google Gemini TTS: 30 preset voices, many languages, billed per token (about $0.015 and $0.03 per spoken minute).
  'google/gemini-3.8-flash-tts': { ...GEMINI, usdPer1kChars: 0.015 },
  'google/gemini-2.5-pro-tts': { ...GEMINI, usdPer1kChars: 0.03 },
  // Fish Audio S2.1 Pro: speaks in a saved voice from its private recording.
  'fish-audio/s2.1-pro': { shape: 'stateless-clone', speed: false, azureStyle: false, languages: 'multilingual', usdPer1kChars: 0.015 },
};

export function isSpeechModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(SPEECH_MODEL_SPECS, model);
}

export function speechModelSpec(model: unknown): SpeechModelSpec {
  if (!isSpeechModel(model)) throw new Error('Unsupported speech model');
  return SPEECH_MODEL_SPECS[model]!;
}

/**
 * The exact body sent to OpenRouter `audio/speech`: only the fields this model takes.
 * Tool bookkeeping (duration, operation, ...) never reaches the provider.
 */
export function speechFormat(model: unknown): 'mp3' | 'wav' { return speechModelSpec(model).format ?? 'mp3'; }

export function speechProviderPayload(request: Record<string, unknown>): Record<string, unknown> {
  const spec = speechModelSpec(request.model);
  // The format is the model's own, whatever the caller asked for: the stored file keeps it and playback is made from it.
  const payload: Record<string, unknown> = { model: request.model, input: request.input, response_format: speechFormat(request.model) };
  if (spec.shape === 'preset-voice') payload.voice = request.voice;
  else payload.input_references = request.input_references;
  const speed = request.speed === undefined ? 1 : Number(request.speed);
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error('Invalid speaking speed');
  if (spec.speed) payload.speed = speed;
  else if (speed !== 1) throw new Error('Selected speech model does not take a speaking speed');
  const style = (request.provider as { options?: { azure?: { style?: unknown } } } | undefined)?.options?.azure?.style;
  if (style !== undefined) {
    if (!spec.azureStyle) throw new Error('Selected speech model does not take a speaking style');
    payload.provider = { options: { azure: { style } } };
  }
  return payload;
}
