import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { MiniappProviderCredentialService } from '../credentials/admin-credential.service.js';
import { RunwareClient, runwareCostMicros } from '../cloud/media/jobs/runware-lipsync.client.js';
import { RUNWARE_UPSCALE_IMAGE_ROUTES, isRunwareUpscaleImageModel, newRunwareUpscaleTaskId, runwareUpscaleImageTask, upscaleImageCostCap, upscaleImageFactor } from '../cloud/media/jobs/runware-upscale.client.js';

/**
 * Upscaling one picture on the tool developer's own Runware key (Upscale, 9 Dec 2026). Answers in the shape of an
 * OpenRouter picture (`data[0].url`), so the stored result goes through the same picture handoff as every other
 * tool picture. The factor is lowered so the picture stays within 64 MP; the tool prices by the size of the result and refuses a
 * larger one before this is reached.
 */
@Injectable()
export class ToolRunwareUpscaleService {
  constructor(private readonly credentials: MiniappProviderCredentialService) {}

  async upscale(input: { environment: string; creatorId: string; model: string; imageUrl: string; factor: number; width: number; height: number; sourceBytes?: Buffer; signal?: AbortSignal }):
    Promise<{ result: Record<string, unknown>; providerCostMicros: number; providerRequestId: string }> {
    if (!isRunwareUpscaleImageModel(input.model)) throw new BadRequestException('Only reviewed upscale models run on Runware');
    const route = RUNWARE_UPSCALE_IMAGE_ROUTES[input.model]!;
    let factor: number;
    try { factor = upscaleImageFactor(route, input.factor, input.width, input.height); }
    catch (error) { throw new BadRequestException({ code: 'UPSCALE_SIZE_INVALID', message: error instanceof Error ? error.message : 'Invalid picture size' }); }
    const outputPixels = Math.round(input.width * factor) * Math.round(input.height * factor);
    const config = await this.credentials.resolveCreator(input.environment, input.creatorId, 'runware');
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey : '';
    if (!apiKey) throw new BadRequestException('The tool developer has no Runware connection');
    const taskUUID = newRunwareUpscaleTaskId();
    let task: Record<string, unknown>;
    try { task = runwareUpscaleImageTask(route, { taskUUID, imageUrl: input.imageUrl, factor, outputPixels }); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid upscale request'); }
    const client = new RunwareClient(apiKey);
    let row = await client.runSync(task, input.signal);
    // Runware answers a sync task that takes longer than its 120 s window with "processing": follow it, never resend.
    for (let i = 0; row.status === 'processing' && typeof row.imageURL !== 'string' && i < 60; i++) {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      const { state, item } = await client.status(taskUUID, input.signal);
      if (state === 'failed') throw new BadGatewayException({ code: 'UPSCALE_FAILED', message: typeof item.message === 'string' ? item.message.slice(0, 300) : 'Runware could not upscale this picture' });
      row = item;
    }
    const url = typeof row.imageURL === 'string' ? row.imageURL : '';
    if (!url) throw new BadGatewayException({ code: 'UPSCALE_EMPTY', message: 'Runware returned no picture' });
    const cost = runwareCostMicros(row) ?? 0;
    if (cost > upscaleImageCostCap(route, outputPixels)) throw new BadGatewayException({ code: 'IMAGE_COST_OVER_CAP', message: `Runware reported $${(cost / 1e6).toFixed(4)} for one picture` });
    // Upscalers answer a flat JPEG. A cut-out keeps its original pixels under the see-through parts, so the old
    // background would come back: put the source's transparency back on the larger picture (14 Dec 2026).
    const transparent = input.sourceBytes ? await keepTransparency(input.sourceBytes, url, input.signal) : undefined;
    if (transparent) return { result: { data: [{ b64_json: transparent }], factor }, providerCostMicros: cost, providerRequestId: taskUUID };
    return { result: { data: [{ url }], factor }, providerCostMicros: cost, providerRequestId: taskUUID };
  }
}

/** Under the 20 MB tool picture limit, leaving room for base64. */
const MAX_TRANSPARENT_BYTES = 19 * 1024 * 1024;

/** True when the picture has an alpha channel with at least one pixel that is not fully opaque. */
export async function hasTransparency(bytes: Buffer): Promise<boolean> {
  try {
    const meta = await sharp(bytes).metadata();
    if (!meta.hasAlpha) return false;
    const stats = await sharp(bytes).stats();
    return (stats.channels[3]?.min ?? 255) < 255;
  } catch { return false; }
}

/** The source's alpha, resized to the upscaled picture, joined onto it; base64 PNG (WebP when PNG is too big). */
export async function applySourceAlpha(sourceBytes: Buffer, upscaled: Buffer): Promise<string> {
  const { width, height } = await sharp(upscaled).metadata();
  if (!width || !height) throw new Error('The upscaled picture has no size');
  const alpha = await sharp(sourceBytes).ensureAlpha().extractChannel(3)
    .resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
  const rgb = await sharp(upscaled).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0, k = 0; k < alpha.length; i += 4, j += 3, k++) {
    pixels[i] = rgb[j]!; pixels[i + 1] = rgb[j + 1]!; pixels[i + 2] = rgb[j + 2]!; pixels[i + 3] = alpha[k]!;
  }
  const rgba = sharp(pixels, { raw: { width, height, channels: 4 } });
  let out = await rgba.clone().png({ compressionLevel: 9 }).toBuffer();
  if (out.length > MAX_TRANSPARENT_BYTES) out = await rgba.clone().webp({ quality: 95, alphaQuality: 100 }).toBuffer();
  if (out.length > MAX_TRANSPARENT_BYTES) throw new Error('The transparent picture is too large');
  return out.toString('base64');
}

async function keepTransparency(sourceBytes: Buffer, url: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!await hasTransparency(sourceBytes)) return undefined;
  const response = await fetch(url, { signal: signal ?? AbortSignal.timeout(60_000) });
  if (!response.ok) throw new BadGatewayException({ code: 'UPSCALE_EMPTY', message: 'The upscaled picture could not be read' });
  const upscaled = Buffer.from(await response.arrayBuffer());
  try { return await applySourceAlpha(sourceBytes, upscaled); }
  catch (error) { throw new BadGatewayException({ code: 'UPSCALE_FAILED', message: error instanceof Error ? error.message : 'Transparency could not be kept' }); }
}
