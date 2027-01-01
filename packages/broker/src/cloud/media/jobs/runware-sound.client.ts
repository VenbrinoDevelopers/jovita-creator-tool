/**
 * Sound effects from words on Runware (Sound Effects tool, 1 Jan 2027), on the tool developer's own Runware key.
 * One sound per job, stored as WAV so the tool can trim or loop it without a second lossy step.
 * Runware bills each second asked for. Limits and price read from runware.ai/docs/models/mirelo-sfx-1-5 on 1 Jan 2027.
 */
export interface RunwareSoundRoute {
  model: string;
  /** Most we expect per second of sound, in micro-dollars. */
  maxMicrosPerSecond: number;
  minSeconds: number;
  maxSeconds: number;
  maxPromptLength: number;
}

export const RUNWARE_SOUND_ROUTES: Readonly<Record<string, RunwareSoundRoute>> = {
  // Mirelo SFX 1.5: effects and ambience from a description. $0.01 per second, 1-10 s, no loop setting.
  'mirelo/sfx-1.5': { model: 'mirelo:1@1', maxMicrosPerSecond: 10_000, minSeconds: 1, maxSeconds: 10, maxPromptLength: 3000 },
};

export function isRunwareSoundModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_SOUND_ROUTES, model);
}

export function runwareSoundRoute(model: unknown): RunwareSoundRoute {
  if (!isRunwareSoundModel(model)) throw new Error('Unsupported sound-effects route');
  return RUNWARE_SOUND_ROUTES[model]!;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The exact Runware task. Nothing else from the tool request reaches the provider. */
export function runwareSoundTask(route: RunwareSoundRoute, input: { taskUUID: string; prompt: string; seconds: number }): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  const prompt = input.prompt.trim();
  if (prompt.length < 2 || prompt.length > route.maxPromptLength) throw new Error(`The sound description must be 2-${route.maxPromptLength} characters`);
  if (!Number.isInteger(input.seconds) || input.seconds < route.minSeconds || input.seconds > route.maxSeconds) {
    throw new Error(`A sound must be ${route.minSeconds} to ${route.maxSeconds} whole seconds`);
  }
  return {
    taskType: 'audioInference', taskUUID: input.taskUUID, model: route.model, positivePrompt: prompt, duration: input.seconds,
    deliveryMethod: 'async', outputType: 'URL', outputFormat: 'WAV', audioSettings: { sampleRate: 44100, channels: 2 },
    includeCost: true, numberResults: 1,
  };
}
