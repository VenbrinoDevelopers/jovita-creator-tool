import { randomUUID } from 'node:crypto';

/**
 * Upscaling on Runware (pay as you go), on the tool developer's own Runware key. Added 9 Dec 2026 for the Upscale tool.
 * Pictures run as one synchronous `upscale` task and come back as a link to a JPEG; videos run as an asynchronous
 * `upscale` task and come back as an MP4. Every route is pinned to one Runware AIR id with its own size rules.
 * Caps are Runware's list prices on 9 Dec 2026 with headroom; a reported cost above the cap is refused (pictures) or
 * logged (videos), as for lip-sync.
 */

/** How a picture model is told the output size. */
type ImageSizing = 'factor-int' | 'factor-number' | 'factor-2-4';

export interface RunwareUpscaleImageRoute {
  /** Runware AIR id. */
  model: string;
  sizing: ImageSizing;
  /** Largest factor the model takes. */
  maxFactor: number;
  /** Largest input picture the model takes, in pixels (width x height). */
  maxInputPixels: number;
  /** Most one picture may cost for each 8 million pixels of output (rounded up), in micro-dollars. */
  maxMicrosPerBlock: number;
  /** Fixed model settings, sent as `settings`. */
  settings?: Record<string, unknown>;
}

export const RUNWARE_UPSCALE_IMAGE_ROUTES: Readonly<Record<string, RunwareUpscaleImageRoute>> = {
  // Topaz Labs Wonder 4: $0.0428 for each 8 MP of output ($0.0856 up to 16 MP, $0.3424 up to 64 MP).
  'topazlabs/wonder-4': { model: 'topazlabs:wonder@4', sizing: 'factor-int', maxFactor: 6, maxInputPixels: 64_000_000, maxMicrosPerBlock: 46_000 },
  // Pruna P-Image Upscale: $0.005 up to 4 MP out, $0.01 up to 8 MP, $0.02 up to 16 MP, $0.04 up to 32 MP, $0.06 up to 64 MP.
  'prunaai/p-image-upscale': { model: 'prunaai:p-image@upscale', sizing: 'factor-int', maxFactor: 16, maxInputPixels: 64_000_000, maxMicrosPerBlock: 15_000, settings: { enhanceDetails: true } },
  // Clarity (runware:500@1) was tested on 9 Dec 2026 and changed faces, so it is not a route.
  // Real-ESRGAN: billed by compute time, about $0.001 a picture; 2x or 4x only.
  'runware/real-esrgan': { model: 'runware:504@1', sizing: 'factor-2-4', maxFactor: 4, maxInputPixels: 16_000_000, maxMicrosPerBlock: 20_000 },
};

/** How a video model is told the output size. */
type VideoSizing = 'envelope' | 'preset';

export interface RunwareUpscaleVideoRoute {
  model: string;
  sizing: VideoSizing;
  /** Jovita target -> most we expect per second of output, in micro-dollars. */
  maxMicrosPerSecond: Readonly<Record<string, number>>;
  /** Longest clip the route takes at each target, in seconds. */
  maxSeconds: Readonly<Record<string, number>>;
  /** Largest output box the model takes (envelope models). */
  maxWidth?: number;
  maxHeight?: number;
}

export const RUNWARE_UPSCALE_VIDEO_ROUTES: Readonly<Record<string, RunwareUpscaleVideoRoute>> = {
  // Topaz Starlight Precise 2.5: $0.08 a second at 1K, $0.175 at 4K (Runware docs, 9 Dec 2026). Up to 3840x2160.
  'topazlabs/starlight-precise-2.5': { model: 'topazlabs:starlight-precise@2.5', sizing: 'envelope', maxWidth: 3840, maxHeight: 2160,
    maxMicrosPerSecond: { '1080p': 100_000, '4k': 210_000 }, maxSeconds: { '1080p': 60, '4k': 30 } },
  // Topaz Proteus 4: billed by compute time; measured $0.0428 for 5 s at 4K (9 Dec 2026); Runware lists $0.05 for 4.8 s at 1080p.
  'topazlabs/proteus-4': { model: 'topazlabs:proteus@4', sizing: 'envelope', maxWidth: 8192, maxHeight: 8192,
    maxMicrosPerSecond: { '1080p': 30_000, '4k': 60_000 }, maxSeconds: { '1080p': 60, '4k': 30 } },
  // 4K results run about 4-7 MB a second, so 4K stays within 30 s to keep under the 250 MB download limit.
  // Pruna P-Video Upscale: $0.02 a second at 1080p, $0.08 at 4K (up to 30 fps; double above 30 fps).
  'prunaai/p-video-upscale': { model: 'prunaai:p-video@upscale', sizing: 'preset',
    maxMicrosPerSecond: { '1080p': 45_000, '4k': 170_000 }, maxSeconds: { '1080p': 60, '4k': 60 } },
};

export const UPSCALE_VIDEO_TARGETS: Readonly<Record<string, { shortSide: number }>> = { '1080p': { shortSide: 1080 }, '4k': { shortSide: 2160 } };

export function isRunwareUpscaleImageModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_UPSCALE_IMAGE_ROUTES, model);
}

export function isRunwareUpscaleVideoModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_UPSCALE_VIDEO_ROUTES, model);
}

export function runwareUpscaleVideoRoute(model: unknown): RunwareUpscaleVideoRoute {
  if (!isRunwareUpscaleVideoModel(model)) throw new Error('Unsupported upscale route');
  return RUNWARE_UPSCALE_VIDEO_ROUTES[model]!;
}

/** The most an upscaled clip may cost: the per-second cap for its target times the seconds. */
export function runwareUpscaleCapMicros(model: string, target: string, seconds: number): number {
  const route = runwareUpscaleVideoRoute(model);
  const perSecond = route.maxMicrosPerSecond[target] ?? Math.max(...Object.values(route.maxMicrosPerSecond));
  return Math.ceil(perSecond * Math.max(1, seconds));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * The largest picture the tool returns: 64 MP (8192 x 8192). Until 15 Dec 2026 this was 16.8 MP, which refused every
 * phone photo; the tool now prices by the size of the result. Larger results are asked for at a lower JPEG quality
 * (see upscaleImageQuality) so one stays under the 20 MB picture limit.
 */
export const UPSCALE_MAX_OUTPUT_PIXELS = 67_108_864;

/** JPEG quality asked of Runware: 95 up to 16.8 MP as before, lower for larger results so the file stays storable. */
export function upscaleImageQuality(outputPixels: number): number {
  return outputPixels <= 16_777_216 ? 95 : outputPixels <= 33_554_432 ? 90 : 85;
}

/**
 * The most one picture may cost at its output size. Blocks are counted in millions of pixels (not 1024 x 1024), the
 * reading that gives more blocks, so the guard never refuses a correct bill whichever way Runware counts.
 */
export function upscaleImageCostCap(route: RunwareUpscaleImageRoute, outputPixels: number): number {
  return route.maxMicrosPerBlock * Math.max(1, Math.ceil(outputPixels / 8_000_000));
}

function httpsLink(link: string, what: string): void {
  let url: URL;
  try { url = new URL(link); } catch { throw new Error(`Upscale needs a ${what} link`); }
  if (url.protocol !== 'https:') throw new Error('Upscale links must be HTTPS');
}

/**
 * The factor actually sent: the asked factor, lowered so the output stays within 64 MP and the model's own limits.
 * Integer-only models round down; a picture that would not grow at all is refused.
 */
export function upscaleImageFactor(route: RunwareUpscaleImageRoute, asked: number, width: number, height: number): number {
  if (![2, 4].includes(asked)) throw new Error('Choose 2x or 4x');
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 16 || height < 16) throw new Error('The picture size is unknown');
  if (width * height > route.maxInputPixels) throw new Error('This picture is too large for this model');
  const fit = Math.sqrt(UPSCALE_MAX_OUTPUT_PIXELS / (width * height));
  let factor = Math.min(asked, route.maxFactor, fit);
  if (route.sizing === 'factor-int') factor = Math.floor(factor);
  else if (route.sizing === 'factor-2-4') factor = factor >= 4 ? 4 : factor >= 2 ? 2 : 0;
  else factor = Math.floor(factor * 100) / 100;
  if (factor < 1.25 && route.sizing !== 'factor-int') throw new Error('This picture is already large; it cannot be made bigger here');
  if (factor < 2 && route.sizing === 'factor-int') throw new Error('This picture is already large; it cannot be made bigger here');
  return factor;
}

/** One picture in, one larger JPEG back as a link (base64 would pass Runware's response size the broker reads). */
export function runwareUpscaleImageTask(route: RunwareUpscaleImageRoute, input: { taskUUID: string; imageUrl: string; factor: number; outputPixels?: number }): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  httpsLink(input.imageUrl, 'picture');
  return {
    taskType: 'upscale', taskUUID: input.taskUUID, model: route.model,
    inputs: { image: input.imageUrl }, upscaleFactor: input.factor,
    ...(route.settings ? { settings: route.settings } : {}),
    outputType: 'URL', outputFormat: 'JPG', outputQuality: upscaleImageQuality(input.outputPixels ?? 0), deliveryMethod: 'sync', includeCost: true,
  };
}

/**
 * The output box for a clip: its short side becomes the target's (1080 or 2160), the long side follows the clip's
 * shape, both even. A clip already at or above the target is refused (nothing to gain).
 */
export function upscaleVideoSize(route: RunwareUpscaleVideoRoute, target: string, width: number, height: number): { width: number; height: number } {
  const goal = UPSCALE_VIDEO_TARGETS[target];
  if (!goal) throw new Error('Choose 1080p or 4K');
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 16 || height < 16) throw new Error('The clip size is unknown');
  const short = Math.min(width, height);
  if (short >= goal.shortSide) throw new Error(`This clip is already ${target === '4k' ? '4K' : target} or larger`);
  const scale = goal.shortSide / short;
  let w = Math.round((width * scale) / 2) * 2;
  let h = Math.round((height * scale) / 2) * 2;
  // Keep inside the model's box (Starlight: 3840 x 2160, either way round).
  const maxLong = Math.max(route.maxWidth ?? 8192, route.maxHeight ?? 8192), maxShort = Math.min(route.maxWidth ?? 8192, route.maxHeight ?? 8192);
  const fit = Math.min(1, maxLong / Math.max(w, h), maxShort / Math.min(w, h));
  if (fit < 1) { w = Math.floor((w * fit) / 2) * 2; h = Math.floor((h * fit) / 2) * 2; }
  return { width: w, height: h };
}

/** One clip in; an upscaled MP4 out, same length and frame rate. */
export function runwareUpscaleVideoTask(route: RunwareUpscaleVideoRoute, input: { taskUUID: string; videoUrl: string; target: string; width: number; height: number }): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  httpsLink(input.videoUrl, 'video');
  const size = route.sizing === 'envelope'
    ? (() => {
      const box = upscaleVideoSize(route, input.target, input.width, input.height);
      // Starlight takes width up to 3840 and height up to 2160 and keeps the clip's shape by its short side:
      // for a portrait clip the box is given landscape-sized and the model fits the clip inside it.
      return route.maxWidth === 3840 && box.height > 2160 ? { width: box.height, height: box.width } : box;
    })()
    : (upscaleVideoSize(route, input.target, input.width, input.height), { resolution: input.target === '4k' ? '4k' : '1080p' });
  return {
    taskType: 'upscale', taskUUID: input.taskUUID, model: route.model,
    inputs: { video: input.videoUrl }, ...size,
    outputType: 'URL', outputFormat: 'MP4', deliveryMethod: 'async', includeCost: true,
  };
}

export const newRunwareUpscaleTaskId = (): string => randomUUID();

/** Width and height from the first bytes of a PNG, JPEG or WebP picture; undefined when unknown. */
export function pictureSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length >= 30 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('latin1', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    if (chunk === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') { const b = bytes.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
    return undefined;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const length = bytes.readUInt16BE(i + 2);
      // Start of frame (baseline, progressive, ...), not DHT (c4), JPG (c8) or DAC (cc).
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
      i += 2 + length;
    }
  }
  return undefined;
}
