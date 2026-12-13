import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { MiniappProviderCredentialService } from '../credentials/admin-credential.service.js';
import { RunwareClient, runwareCostMicros } from '../cloud/media/jobs/runware-lipsync.client.js';
import { RUNWARE_UPSCALE_IMAGE_ROUTES, isRunwareUpscaleImageModel, newRunwareUpscaleTaskId, runwareUpscaleImageTask, upscaleImageFactor } from '../cloud/media/jobs/runware-upscale.client.js';

/**
 * Upscaling one picture on the tool developer's own Runware key (Upscale, 9 Dec 2026). Answers in the shape of an
 * OpenRouter picture (`data[0].url`), so the stored result goes through the same picture handoff as every other
 * tool picture. The factor is lowered so the picture stays within 16.8 MP (the price the user was quoted).
 */
@Injectable()
export class ToolRunwareUpscaleService {
  constructor(private readonly credentials: MiniappProviderCredentialService) {}

  async upscale(input: { environment: string; creatorId: string; model: string; imageUrl: string; factor: number; width: number; height: number; signal?: AbortSignal }):
    Promise<{ result: Record<string, unknown>; providerCostMicros: number; providerRequestId: string }> {
    if (!isRunwareUpscaleImageModel(input.model)) throw new BadRequestException('Only reviewed upscale models run on Runware');
    const route = RUNWARE_UPSCALE_IMAGE_ROUTES[input.model]!;
    let factor: number;
    try { factor = upscaleImageFactor(route, input.factor, input.width, input.height); }
    catch (error) { throw new BadRequestException({ code: 'UPSCALE_SIZE_INVALID', message: error instanceof Error ? error.message : 'Invalid picture size' }); }
    const config = await this.credentials.resolveCreator(input.environment, input.creatorId, 'runware');
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey : '';
    if (!apiKey) throw new BadRequestException('The tool developer has no Runware connection');
    const taskUUID = newRunwareUpscaleTaskId();
    let task: Record<string, unknown>;
    try { task = runwareUpscaleImageTask(route, { taskUUID, imageUrl: input.imageUrl, factor }); }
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
    if (cost > route.maxMicros) throw new BadGatewayException({ code: 'IMAGE_COST_OVER_CAP', message: `Runware reported $${(cost / 1e6).toFixed(4)} for one picture` });
    return { result: { data: [{ url }], factor }, providerCostMicros: cost, providerRequestId: taskUUID };
  }
}
