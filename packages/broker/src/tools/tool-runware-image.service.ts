import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { MiniappProviderCredentialService } from '../credentials/admin-credential.service.js';
import { RunwareClient, runwareCostMicros } from '../cloud/media/jobs/runware-lipsync.client.js';
import { RUNWARE_BACKGROUND_IMAGE_ROUTES, isRunwareBackgroundImageModel, newRunwareTaskId, runwareBackgroundImageTask } from '../cloud/media/jobs/runware-background.client.js';

/**
 * Background removal for one picture on the tool developer's own Runware key (Background remover, 9 Dec 2026).
 * Answers in the shape of an OpenRouter picture (`data[0].b64_json`), so the stored result goes through the same
 * picture handoff as every other tool picture.
 */
@Injectable()
export class ToolRunwareImageService {
  constructor(private readonly credentials: MiniappProviderCredentialService) {}

  async removeBackground(input: { environment: string; creatorId: string; model: string; imageUrl: string; background?: { colour?: string; imageUrl?: string }; signal?: AbortSignal }):
    Promise<{ result: Record<string, unknown>; providerCostMicros: number; providerRequestId: string }> {
    if (!isRunwareBackgroundImageModel(input.model)) throw new BadRequestException('Only reviewed background removal models run on Runware');
    const route = RUNWARE_BACKGROUND_IMAGE_ROUTES[input.model]!;
    const config = await this.credentials.resolveCreator(input.environment, input.creatorId, 'runware');
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey : '';
    if (!apiKey) throw new BadRequestException('The tool developer has no Runware connection');
    const taskUUID = newRunwareTaskId();
    let task: Record<string, unknown>;
    try { task = runwareBackgroundImageTask(route, { taskUUID, imageUrl: input.imageUrl }); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid background removal request'); }
    const row = await new RunwareClient(apiKey).runSync(task, input.signal);
    const cost = runwareCostMicros(row) ?? 0;
    const base64 = (await ToolRunwareImageService.download(row.imageURL, input.signal)).toString('base64');
    if (cost > route.maxMicros) throw new BadGatewayException({ code: 'IMAGE_COST_OVER_CAP', message: `Runware reported $${(cost / 1e6).toFixed(4)} for one picture` });
    const finished = input.background?.colour || input.background?.imageUrl ? await ToolRunwareImageService.placeOn(base64, input.background, input.signal) : base64;
    return { result: { data: [{ b64_json: finished }] }, providerCostMicros: cost, providerRequestId: taskUUID };
  }

  /** The finished picture, only from Runware's own storage over HTTPS. */
  static async download(link: unknown, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<Buffer> {
    let url: URL;
    try { url = new URL(String(link)); } catch { throw new BadGatewayException({ code: 'BACKGROUND_REMOVAL_EMPTY', message: 'Runware returned no picture' }); }
    if (url.protocol !== 'https:' || !/(^|\.)runware\.ai$/i.test(url.hostname) || url.username || url.password) {
      throw new BadGatewayException({ code: 'BACKGROUND_REMOVAL_EMPTY', message: 'Runware picture link is not on the expected storage' });
    }
    const response = await fetcher(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
    if (!response.ok) throw new BadGatewayException({ code: 'BACKGROUND_REMOVAL_EMPTY', message: `Runware picture download failed (${response.status})` });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 40 * 1024 * 1024) throw new BadGatewayException({ code: 'BACKGROUND_REMOVAL_EMPTY', message: 'Runware picture is empty or too large' });
    return bytes;
  }

  /**
   * The cut-out subject on a new background, at the cut-out's own size: a flat colour (#RRGGBB) or the user's own
   * picture, scaled to cover and centred. Done here because a tool cannot read a stored picture back.
   */
  static async placeOn(cutout: string, background: { colour?: string; imageUrl?: string }, signal?: AbortSignal): Promise<string> {
    const subject = Buffer.from(cutout, 'base64');
    const { width, height } = await sharp(subject).metadata();
    if (!width || !height) throw new BadGatewayException({ code: 'BACKGROUND_REMOVAL_EMPTY', message: 'The cut-out picture is unreadable' });
    if (background.colour) {
      if (!/^#[0-9a-f]{6}$/i.test(background.colour)) throw new BadRequestException('Background colour must be #RRGGBB');
      return (await sharp(subject).flatten({ background: background.colour }).png().toBuffer()).toString('base64');
    }
    let url: URL;
    try { url = new URL(String(background.imageUrl)); } catch { throw new BadRequestException('Invalid background picture'); }
    if (url.protocol !== 'https:') throw new BadRequestException('Background picture link must be HTTPS');
    const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
    if (!response.ok) throw new BadGatewayException({ code: 'BACKGROUND_PICTURE_UNREADABLE', message: `The background picture could not be read (${response.status})` });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 40 * 1024 * 1024) throw new BadRequestException('The background picture is too large');
    const base = await sharp(bytes).rotate().resize(width, height, { fit: 'cover', position: 'centre' }).toBuffer();
    return (await sharp(base).composite([{ input: subject }]).png().toBuffer()).toString('base64');
  }
}
