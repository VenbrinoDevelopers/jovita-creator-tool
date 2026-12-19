/**
 * Making a video on Runware, on the tool developer's own Runware key. Added 17 Dec 2026 for Kling 4.5 Preview.
 * Words alone, a first frame, or a first and last frame; 3-45 s; 480p or 1080p (no 720p); sound is always on.
 * Runware bills each second of the result. Caps are Runware's list prices on 17 Dec 2026 ($0.066 and $0.246 a second;
 * 20% lower until 21 Dec). Measured 17 Dec: 3 s at 480p cost $0.147, 4 s from a first frame cost $0.196.
 * Sending and polling use RunwareClient from the lip-sync client.
 */
export type RunwareVideoResolution = '480p' | '1080p';

export interface RunwareVideoRoute {
  model: string;
  minSeconds: number;
  maxSeconds: number;
  /** Most we expect per second of result, in micro-dollars, by resolution. */
  maxMicrosPerSecond: Readonly<Record<RunwareVideoResolution, number>>;
  /** Width and height for words-only runs, by resolution and shape. With a frame the result follows the picture. */
  sizes: Readonly<Record<RunwareVideoResolution, Readonly<Record<string, readonly [number, number]>>>>;
  maxPromptLength: number;
}

export const RUNWARE_VIDEO_ROUTES: Readonly<Record<string, RunwareVideoRoute>> = {
  'kling/kling-4.5-preview': {
    model: 'klingai:kling-video@4.5-preview',
    minSeconds: 3,
    maxSeconds: 45,
    maxMicrosPerSecond: { '480p': 66_000, '1080p': 246_000 },
    sizes: {
      '480p': { '21:9': [976, 416], '16:9': [848, 480], '4:3': [720, 544], '1:1': [640, 640], '3:4': [544, 720], '9:16': [480, 848] },
      '1080p': { '21:9': [2176, 928], '16:9': [1888, 1072], '4:3': [1648, 1248], '1:1': [1440, 1440], '3:4': [1248, 1648], '9:16': [1072, 1888] },
    },
    maxPromptLength: 52_000,
  },
};

export function isRunwareVideoModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_VIDEO_ROUTES, model);
}

export function runwareVideoRoute(model: unknown): RunwareVideoRoute {
  if (!isRunwareVideoModel(model)) throw new Error('Unsupported Runware video route');
  return RUNWARE_VIDEO_ROUTES[model]!;
}

/** The most one run may cost, in micro-dollars. */
export function runwareVideoCapMicros(route: RunwareVideoRoute, resolution: RunwareVideoResolution, seconds: number): number {
  return route.maxMicrosPerSecond[resolution] * seconds;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function httpsLink(link: string): string {
  let url: URL;
  try { url = new URL(link); } catch { throw new Error('A frame picture needs a link'); }
  if (url.protocol !== 'https:') throw new Error('Frame picture links must be HTTPS');
  return link;
}

export interface RunwareVideoInput {
  taskUUID: string;
  prompt?: string;
  seconds: number;
  resolution: RunwareVideoResolution;
  /** Shape for a words-only run, for example 9:16. Not allowed with a frame: the result follows the first frame. */
  aspectRatio?: string;
  firstFrameUrl?: string;
  lastFrameUrl?: string;
}

/** The exact Runware task. One result, MP4, cost reported. */
export function runwareVideoTask(route: RunwareVideoRoute, input: RunwareVideoInput): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  if (!Number.isInteger(input.seconds) || input.seconds < route.minSeconds || input.seconds > route.maxSeconds) {
    throw new Error(`Length must be ${route.minSeconds} to ${route.maxSeconds} whole seconds`);
  }
  if (!Object.hasOwn(route.sizes, input.resolution)) throw new Error('Unsupported resolution');
  const prompt = (input.prompt ?? '').trim();
  if (prompt.length > route.maxPromptLength) throw new Error('The prompt is too long');
  if (input.lastFrameUrl !== undefined && input.firstFrameUrl === undefined) throw new Error('A last frame needs a first frame');
  const base = {
    taskType: 'videoInference', taskUUID: input.taskUUID, model: route.model,
    ...(prompt ? { positivePrompt: prompt } : {}),
    duration: input.seconds,
    deliveryMethod: 'async', outputType: 'URL', outputFormat: 'MP4', includeCost: true, numberResults: 1,
  };
  if (input.firstFrameUrl !== undefined) {
    if (input.aspectRatio !== undefined) throw new Error('With a frame the video follows the picture shape');
    const frameImages = [{ image: httpsLink(input.firstFrameUrl), frame: 'first' },
      ...(input.lastFrameUrl !== undefined ? [{ image: httpsLink(input.lastFrameUrl), frame: 'last' }] : [])];
    return { ...base, resolution: input.resolution, inputs: { frameImages } };
  }
  if (!prompt) throw new Error('A video from words needs a prompt');
  const size = route.sizes[input.resolution][input.aspectRatio ?? '16:9'];
  if (!size) throw new Error('Unsupported shape');
  return { ...base, width: size[0], height: size[1] };
}
