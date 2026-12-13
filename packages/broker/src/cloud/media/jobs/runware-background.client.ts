import { randomUUID } from 'node:crypto';

/**
 * Background removal on Runware (pay as you go), on the tool developer's own Runware key. Added 9 Dec 2026 for the
 * Background remover tool. Pictures run as one synchronous `removeBackground` task and come back as a transparent PNG;
 * videos run as an asynchronous task (Bria Video Background Removal) and come back as a WebM with an alpha channel.
 * Caps are Runware's list prices on 9 Dec 2026 with headroom; a reported cost above the cap is refused (pictures) or
 * logged (videos), as for lip-sync.
 */
export interface RunwareBackgroundImageRoute {
  /** Runware AIR id. */
  model: string;
  /** Most one picture may cost, in micro-dollars. */
  maxMicros: number;
}

export const RUNWARE_BACKGROUND_IMAGE_ROUTES: Readonly<Record<string, RunwareBackgroundImageRoute>> = {
  // BiRefNet family: billed by compute time, about $0.0006-0.002 a picture.
  'runware/birefnet-general': { model: 'runware:112@5', maxMicros: 20_000 },
  'runware/birefnet-matting': { model: 'runware:112@9', maxMicros: 20_000 },
  'runware/birefnet-portrait': { model: 'runware:112@10', maxMicros: 20_000 },
  'runware/birefnet-hr': { model: 'runware:112@1', maxMicros: 20_000 },
  // Bria RMBG 2.0.
  'bria/rmbg-2.0': { model: 'runware:110@1', maxMicros: 20_000 },
  // Recraft Background Remover: $0.01 a picture, 256-4096 px, up to 20 MB.
  'recraft/remove-background': { model: 'recraft:remove-background@0', maxMicros: 15_000 },
};

export interface RunwareBackgroundVideoRoute {
  model: string;
  /** Most we expect per second of output, in micro-dollars. */
  maxMicrosPerSecond: number;
  /** Longest clip the route takes, in seconds. */
  maxSeconds: number;
}

export const RUNWARE_BACKGROUND_VIDEO_ROUTES: Readonly<Record<string, RunwareBackgroundVideoRoute>> = {
  // Bria Video Background Removal: $0.05 a second (Runware docs, 9 Dec 2026), WebM with alpha.
  'bria/video-background-removal': { model: 'bria:51@1', maxMicrosPerSecond: 60_000, maxSeconds: 120 },
};

export function isRunwareBackgroundImageModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_BACKGROUND_IMAGE_ROUTES, model);
}

export function isRunwareBackgroundVideoModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_BACKGROUND_VIDEO_ROUTES, model);
}

export function runwareBackgroundVideoRoute(model: unknown): RunwareBackgroundVideoRoute {
  if (!isRunwareBackgroundVideoModel(model)) throw new Error('Unsupported background removal route');
  return RUNWARE_BACKGROUND_VIDEO_ROUTES[model]!;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function httpsLink(link: string, what: string): void {
  let url: URL;
  try { url = new URL(link); } catch { throw new Error(`Background removal needs a ${what} link`); }
  if (url.protocol !== 'https:') throw new Error('Background removal links must be HTTPS');
}

/**
 * One picture in, one transparent PNG back as a Runware storage link in the same response. (Base64 answers ran over the
 * 2 MB response cap for a 1024 px picture, measured 9 Dec 2026.)
 */
export function runwareBackgroundImageTask(route: RunwareBackgroundImageRoute, input: { taskUUID: string; imageUrl: string }): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  httpsLink(input.imageUrl, 'picture');
  return {
    taskType: 'removeBackground', taskUUID: input.taskUUID, model: route.model,
    inputs: { image: input.imageUrl },
    outputType: 'URL', outputFormat: 'PNG', deliveryMethod: 'sync', includeCost: true,
  };
}

/**
 * One clip in; the same clip with the background painted green out. Runware's Bria returns no real alpha (WEBM and MOV both
 * came back plain VP9 on 10 Dec) and accepts only a fixed list of rgba colours, so the tool keys this green into a WebM with alpha.
 */
export function runwareBackgroundVideoTask(route: RunwareBackgroundVideoRoute, input: { taskUUID: string; videoUrl: string }): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  httpsLink(input.videoUrl, 'video');
  return {
    taskType: 'removeBackground', taskUUID: input.taskUUID, model: route.model,
    inputs: { video: input.videoUrl },
    outputType: 'URL', outputFormat: 'WEBM', outputQuality: 95, settings: { rgba: [0, 255, 0, 0] },
    deliveryMethod: 'async', includeCost: true,
  };
}

export const newRunwareTaskId = (): string => randomUUID();
