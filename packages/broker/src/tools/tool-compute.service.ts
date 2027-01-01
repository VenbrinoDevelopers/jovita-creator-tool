import { approvedVideoWorkflow } from '../cloud/media/jobs/video-workflow.js';
import { isMonidVideoModel } from '../cloud/media/jobs/monid-video.client.js';
import { isMonidAudioModel } from '../cloud/media/jobs/monid-audio.client.js';
import { compileToolMusic, isToolMusicModel, TOOL_MUSIC_MODELS } from './tool-music.js';
import { elevenLabsTariffForOperation } from '../cloud/media/jobs/media-provider-tariffs.js';

/** ElevenLabs stem separation as measured on the tools team's account: $0.167 a minute (2,784 micro-dollars a second). */
export const TOOL_STEMS_TARIFF = { provider: 'elevenlabs', version: 'elevenlabs-stems-measured-2026-11-28', unit: 'second', usdMicrosPerUnit: 2_784 } as const;
import { isRunwareLipsyncModel } from '../cloud/media/jobs/runware-lipsync.client.js';
import { isRunwareBackgroundImageModel, isRunwareBackgroundVideoModel } from '../cloud/media/jobs/runware-background.client.js';
import { ToolRunwareImageService } from './tool-runware-image.service.js';
// Upscale (9 Dec 2026): pictures and clips on the developer's own Runware key.
import { isRunwareUpscaleImageModel, isRunwareUpscaleVideoModel, pictureSize } from '../cloud/media/jobs/runware-upscale.client.js';
import { isRunwareVideoModel } from '../cloud/media/jobs/runware-video.client.js';
// Sound Effects (1 Jan 2027): one sound from words, on the developer's own Runware key.
import { isRunwareSoundModel } from '../cloud/media/jobs/runware-sound.client.js';
import { ToolRunwareUpscaleService } from './tool-runware-upscale.service.js';
import { isWiroVideoModel } from '../cloud/media/jobs/wiro-video.client.js';
import { BadRequestException, ServiceUnavailableException, ConflictException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { resourceOutput } from '@jovita-ai/runtime';
import { MediaJobService } from '../cloud/media/jobs/media-job.service.js';
import { UploadsService } from '../cloud/media/uploads/uploads.service.js';
import { OpenRouterModelEngine } from '../providers/openrouter/openrouter-model.engine.js';
import { SecretCryptoService } from '../security/secret-crypto.service.js';
import { BrokerResourceHandoff } from '../operations/broker-resource-handoff.js';
import { BrokerHttpTransport } from '../operations/broker-http-transport.js';
import type { ResourceStorage, StoredResource } from '../contracts/platform-ports.js';
import { mediaRequestHash } from '../cloud/media/jobs/media-job.state.js';
import { ToolImageProviderService } from './tool-image-provider.service.js';
import { ToolMonidService } from './tool-monid.service.js';
import { STOCK_PROVIDERS, ToolStockService } from './tool-stock.service.js';
import { TOOL_COMPUTE_MODEL, type ToolComputeRecord } from './tool-compute.schema.js';

/**
 * Link lifetime for pictures sent to a synchronous image or vision call. The call
 * times out after 5 minutes, so 10 minutes is enough. An hour was too long: a
 * picture the chat agent just attached lives 15 minutes and was refused before the
 * model was called ("Resource expires before the provider access window").
 */
const TOOL_PICTURE_LINK_SECONDS = 300;
/** A tool downloading media its own job made, for post-processing. Uploads expire after 10 minutes; links live 5. */
const TOOL_OUTPUT_LINK_SECONDS = 300;

export interface ToolComputeRequest {
  environment: string;
  ownerId: string;
  jobId: string;
  callId: string;
  kind: string;
  provider: string;
  routeId?: string;
  key: string;
  request: Record<string, unknown>;
  allowance: { units: number; unitCostUsdMicros: number; ceilingUsdMicros: number };
  /**
   * Unit-priced tools run on their developer's own provider key (saved on the
   * creator platform), so the provider bills the developer, not the platform.
   */
  credentialCreatorId?: string;
}

/** Authenticated server approvals select compute directly. No pack, installation or signed pack operation is involved. */
/**
 * A picture answer with only what the tool path uses: each picture's bytes or link. Providers add large extras
 * (OpenAI's encrypted `image_edit_details`, as big as the picture itself); they are not stored or saved.
 */
export function toolImageResult<T extends { result: unknown }>(answer: T): T {
  const body = answer.result as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) return answer;
  const data = (body.data as unknown[]).map(item => {
    if (!item || typeof item !== 'object') return item;
    const { b64_json, url } = item as Record<string, unknown>;
    return { ...(b64_json !== undefined ? { b64_json } : {}), ...(url !== undefined ? { url } : {}) };
  });
  return { ...answer, result: { ...body, data } };
}

/** Largest provider answer kept in a tool_compute_calls record (MongoDB allows 16 MB for the whole record). */
export const MAX_SAVED_PROVIDER_RESULT_CHARS = 15 * 1024 * 1024;

@Injectable()
export class ToolComputeService {
  constructor(private readonly media: MediaJobService, private readonly openrouter: OpenRouterModelEngine,
    private readonly uploads: UploadsService, private readonly crypto: SecretCryptoService,
    @InjectModel(TOOL_COMPUTE_MODEL) private readonly calls: Model<ToolComputeRecord>,
    private readonly images: ToolImageProviderService,
    private readonly monid: ToolMonidService,
    private readonly stock: ToolStockService,
    private readonly runwareImages: ToolRunwareImageService,
    private readonly runwareUpscales: ToolRunwareUpscaleService) {}

  async execute(input: ToolComputeRequest): Promise<Record<string, unknown>> {
    this.validate(input);
    const [kind, model, setting] = input.key.split(':');
    if (kind !== input.kind && !(kind === 'transcript' && input.kind === 'audio')) throw new BadRequestException('Compute kind does not match the approved key');
    if (kind !== 'data' && input.request.model !== undefined && input.request.model !== model) throw new BadRequestException('Model does not match the approved key');
    // Monid runs social data, and the reviewed Monid video models (Wan 2.7 talking videos); nothing else.
    const monidVideo = kind === 'video' && isMonidVideoModel(model);
    // Sound on Monid (voice change, dubbing, voiceover; approved 28 Nov 2026), also on the developer's own connection.
    const monidAudio = kind === 'audio' && isMonidAudioModel(model);
    // Stock video search runs on the developer's own Pexels or Pixabay key; the key names which.
    const stockData = kind === 'data' && STOCK_PROVIDERS.has(input.provider) && model?.startsWith(`${input.provider}/`);
    if (kind === 'data' && input.provider !== 'monid' && !stockData) throw new BadRequestException('Data calls run on Monid only (or a reviewed stock library)');
    if (input.provider === 'monid' && kind !== 'data' && !monidVideo && !monidAudio) throw new BadRequestException('Only data calls and reviewed video and sound models run on Monid');
    if (monidAudio && input.provider !== 'monid') throw new BadRequestException('This sound model runs on Monid only');
    if (monidAudio && !input.credentialCreatorId) throw new BadRequestException('Monid sound needs the tool developer\'s own Monid connection');
    if (monidVideo && input.provider !== 'monid') throw new BadRequestException('This video model runs on Monid only');
    if (monidVideo && !input.credentialCreatorId) throw new BadRequestException('Monid video needs the tool developer\'s own Monid connection');
    // Seedance 2.5 Uncensored (photoreal people) runs on Wiro, on the developer's own Wiro connection; Wiro runs nothing else.
    const wiroVideo = kind === 'video' && isWiroVideoModel(model);
    if (wiroVideo && input.provider !== 'wiro') throw new BadRequestException('This video model runs on Wiro only');
    if (input.provider === 'wiro' && !wiroVideo) throw new BadRequestException('Only reviewed video models run on Wiro');
    if (wiroVideo && !input.credentialCreatorId) throw new BadRequestException('Wiro video needs the tool developer\'s own Wiro connection');
    // Lip-sync for dubbing runs on Runware, on the developer's own Runware key; Runware runs nothing else.
    // Background removal (Background remover, 9 Dec 2026): pictures and clips on the developer's own Runware key too.
    const runwareLipsync = kind === 'video' && (isRunwareLipsyncModel(model) || isRunwareBackgroundVideoModel(model) || isRunwareUpscaleVideoModel(model)
      // Making a video on Runware (Kling 4.5 Preview, 17 Dec 2026), also on the developer's own Runware key.
      || isRunwareVideoModel(model));
    const runwareUpscale = kind === 'image' && isRunwareUpscaleImageModel(model);
    const runwareImage = kind === 'image' && (isRunwareBackgroundImageModel(model) || runwareUpscale);
    const runwareSound = kind === 'audio' && isRunwareSoundModel(model);
    if ((runwareLipsync || runwareImage || runwareSound) && input.provider !== 'runware') throw new BadRequestException('This model runs on Runware only');
    if (input.provider === 'runware' && !runwareLipsync && !runwareImage && !runwareSound) throw new BadRequestException('Only reviewed lip-sync, video, picture and sound models run on Runware');
    if ((runwareLipsync || runwareImage || runwareSound) && !input.credentialCreatorId) throw new BadRequestException('This model needs the tool developer\'s own Runware connection');
    // Music and stem separation reuse Music Studio's routes on the developer's own ElevenLabs or OpenRouter key.
    const music = kind === 'audio' && isToolMusicModel(model);
    if (music && input.provider !== TOOL_MUSIC_MODELS[model!]!.provider) throw new BadRequestException(`This music model runs on ${TOOL_MUSIC_MODELS[model!]!.provider} only`);
    if (input.provider === 'elevenlabs' && !music) throw new BadRequestException('Only reviewed music routes run on ElevenLabs');
    if (music && input.provider === 'elevenlabs' && !input.credentialCreatorId) throw new BadRequestException('Music needs the tool developer\'s own ElevenLabs connection');
    if (input.provider !== 'openrouter' && !(input.provider === 'openai' && kind === 'image') && input.provider !== 'monid' && !wiroVideo && !stockData && !music && !runwareLipsync && !runwareImage && !runwareSound) throw new BadRequestException('Unsupported approved provider');
    if (music) {
      let compiled: ReturnType<typeof compileToolMusic>;
      try { compiled = compileToolMusic(model!, input.request); }
      catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid music request'); }
      const unit = input.key.split(':').at(-1);
      const used = unit === 'minute' ? Math.ceil(compiled.seconds / 60) : unit === 'second' ? compiled.seconds : NaN;
      if (!Number.isFinite(used) || used < 1 || used > input.allowance.units) throw new BadRequestException('Media exceeds approved units');
      const queued = await this.media.submit({
        ownerId: input.ownerId, environment: input.environment, toolJobId: input.jobId, callId: input.callId,
        operationId: compiled.operationId, submissionId: `${input.jobId}:${input.callId}`, provider: compiled.provider, model: compiled.model,
        request: { ...compiled.request, kind: 'audio', route_id: input.routeId ?? input.key },
        pricingSnapshot: { toolJob: true, computeKey: input.key, allowance: input.allowance,
          // ElevenLabs reports no per-request cost, so its job is measured from a versioned tariff, as Music Studio's are.
          // Tool stems use the rate measured on the tools team's account (28 Nov 2026: 31 s + 221 s cost $0.70, i.e.
          // $0.167 a minute, with no 2-stem discount); the other operations use Music Studio's tariff.
          ...(compiled.provider === 'elevenlabs' ? { providerTariff: compiled.operationId.startsWith('separate-stems')
            ? TOOL_STEMS_TARIFF : elevenLabsTariffForOperation(compiled.operationId) } : {}),
          ...(input.credentialCreatorId ? { credentialCreatorId: input.credentialCreatorId } : {}) },
      });
      return { pending: queued.jobId, status: queued.providerState };
    }
    if (kind === 'data') {
      // Unit-priced tools only: the developer's own data connection pays.
      if (!input.credentialCreatorId) throw new BadRequestException(`Data calls need the tool developer's own ${stockData ? input.provider : 'Monid'} connection`);
      if (stockData) ToolStockService.prepare(input.key, input.request); else ToolMonidService.prepare(input.key, input.request);
    }
    const request: Record<string, unknown> = kind === 'data' ? { ...input.request } : { ...input.request, model };
    if (kind === 'video' || kind === 'audio' || kind === 'transcript') {
      if (kind === 'video') {
        approvedVideoWorkflow(request);
        const duration = Number(request.duration);
        const count = Number(request.count ?? 1);
        if (!Number.isSafeInteger(duration) || duration < 1 || count !== 1 || duration > input.allowance.units) throw new BadRequestException('Video exceeds approved units');
        if (request.resolution !== undefined && request.resolution !== setting) throw new BadRequestException('Resolution does not match the approved key');
      }
      if (kind !== 'video') {
        const unit = input.key.split(':').at(-1);
        const seconds = Number(request.duration ?? request.max_duration_seconds);
        // A whole song (MiniMax Music on Monid) is one unit, whatever its length.
        const used = unit === 'song' ? Number(request.count ?? 1) : unit === 'minute' ? Math.ceil(seconds / 60) : unit === 'second' ? seconds : NaN;
        if (!Number.isFinite(used) || used < 1 || used > input.allowance.units) throw new BadRequestException('Media exceeds approved units');
      }
      const queued = await this.media.submit({
        ownerId: input.ownerId, environment: input.environment, toolJobId: input.jobId, callId: input.callId,
        operationId: String(request.operation ?? (kind === 'transcript' ? 'transcribe' : 'generate')),
        submissionId: `${input.jobId}:${input.callId}`, provider: input.provider, model: model!,
        request: { ...request, kind, ...(kind === 'video' ? { resolution: setting } : {}), route_id: input.routeId ?? input.key },
        pricingSnapshot: { toolJob: true, computeKey: input.key, allowance: input.allowance,
          ...(input.credentialCreatorId ? { credentialCreatorId: input.credentialCreatorId } : {}) },
      });
      return { pending: queued.jobId, status: queued.providerState };
    }
    if (kind === 'image') {
      const count = Number(request.count ?? request.n ?? 1);
      if (!Number.isSafeInteger(count) || count < 1 || count > input.allowance.units || request.n !== undefined && Number(request.n) !== count) throw new BadRequestException('Image count exceeds approved units');
      request.n = count; delete request.count;
    }
    if (kind === 'llm') {
      const tokens = Number(request.max_tokens);
      const bound = Buffer.byteLength(JSON.stringify(request.messages ?? request.prompt ?? '')) + tokens;
      if (!Number.isSafeInteger(tokens) || tokens < 1 || Math.ceil(bound / 1000) > input.allowance.units) throw new BadRequestException('Token request exceeds approved units');
    }
    const capability = kind === 'image' ? 'openrouter.images.generate' : kind === 'llm' ? 'openrouter.chat.generate' : kind === 'data' ? (stockData ? `${input.provider}.videos.search` : 'monid.run') : undefined;
    if (!capability) throw new BadRequestException('Unsupported compute kind');
    const scope = { environment: input.environment, jobId: input.jobId, callId: input.callId };
    const requestHash = mediaRequestHash(input);
    try { await this.calls.create({ ...scope, ownerId: input.ownerId, requestHash, state: 'dispatching' }); }
    catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const prior = await this.calls.findOne(scope).select('+resultEncrypted +providerResultEncrypted').lean().exec();
      if (!prior || prior.ownerId !== input.ownerId || prior.requestHash !== requestHash) throw new ConflictException('Compute call id was reused with different input');
      if (prior.state === 'done' && prior.resultEncrypted) return JSON.parse(this.crypto.decrypt(prior.resultEncrypted));
      if (prior.providerResultEncrypted) return this.finishSynchronous(input, scope, JSON.parse(this.crypto.decrypt(prior.providerResultEncrypted)));
      throw new ConflictException({ code: 'COMPUTE_OUTCOME_PENDING', message: 'The original call is being reconciled. Do not submit it again.' });
    }
    let saved = false;
    try {
      if (kind === 'image' && input.provider === 'openrouter') {
        // Resolve only an owned stored input. Providers never receive an attachment id as a URL.
        if (request.input_references !== undefined) throw new BadRequestException('Use an owned source image attachment');
        if (request.source_image_attachment_ids !== undefined) {
          const ids = request.source_image_attachment_ids;
          if (request.source_image_attachment_id !== undefined || !Array.isArray(ids) || ids.length < 1 || ids.length > 2
              || ids.some(id => typeof id !== 'string' || !id.trim())) throw new BadRequestException('Invalid character and clothing references');
          const references = [];
          for (const id of ids) {
            const reference = await this.uploads.resolveProviderResource(input.ownerId, id, TOOL_PICTURE_LINK_SECONDS);
            if (reference.kind !== 'image') throw new BadRequestException('References must be images');
            references.push({type:'image_url', image_url:{url:reference.url}});
          }
          request.input_references = references;
          delete request.source_image_attachment_ids;
        }
        if (request.source_image_attachment_id !== undefined) {
          if (typeof request.source_image_attachment_id !== 'string') throw new BadRequestException('Invalid source image');
          const reference = await this.uploads.resolveProviderResource(input.ownerId, request.source_image_attachment_id, TOOL_PICTURE_LINK_SECONDS);
          if (reference.kind !== 'image') throw new BadRequestException('Source must be an image');
          request.input_references = [{ type: 'image_url', image_url: { url: reference.url } }];
          delete request.source_image_attachment_id;
        }
      }
      if (kind === 'llm' && request.source_image_attachment_ids !== undefined) {
        // A vision check before a paid edit: the job's own pictures, appended to the last user message.
        const ids = request.source_image_attachment_ids;
        const messages = request.messages;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 2 || ids.some(id => typeof id !== 'string' || !id.trim())
            || !Array.isArray(messages) || !messages.length || (messages.at(-1) as { role?: unknown })?.role !== 'user') throw new BadRequestException('Invalid pictures for a vision check');
        const parts: Record<string, unknown>[] = [];
        for (const [index, id] of ids.entries()) {
          const reference = await this.uploads.resolveProviderResource(input.ownerId, id, TOOL_PICTURE_LINK_SECONDS);
          if (reference.kind !== 'image') throw new BadRequestException('References must be images');
          parts.push({ type: 'text', text: `Picture ${index + 1}:` }, { type: 'image_url', image_url: { url: reference.url } });
        }
        const last = messages.at(-1) as { role: string; content?: unknown };
        const content = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : Array.isArray(last.content) ? last.content : [];
        request.messages = [...messages.slice(0, -1), { ...last, content: [...content, ...parts] }];
        delete request.source_image_attachment_ids;
      }
      let runwareImageUrl: string | undefined;
      let runwareBackground: { colour?: string; imageUrl?: string } | undefined;
      let upscaleImage: { imageUrl: string; factor: number; width: number; height: number; sourceBytes?: Buffer } | undefined;
      if (runwareUpscale) {
        // One owned picture (image_input) and a factor; the size is read from the stored picture when it is small enough.
        if (typeof request.source_image_attachment_id !== 'string' || request.source_image_attachment_ids !== undefined || request.input_references !== undefined)
          throw new BadRequestException('Upscale takes one owned picture');
        const reference = await this.uploads.resolveProviderResource(input.ownerId, request.source_image_attachment_id, TOOL_PICTURE_LINK_SECONDS);
        if (reference.kind !== 'image') throw new BadRequestException('Source must be an image');
        const bytes = await this.uploads.readProviderResource(input.ownerId, request.source_image_attachment_id, 8_000_000).catch(() => undefined);
        const size = (bytes && pictureSize(bytes)) ?? { width: Number(request.width), height: Number(request.height) };
        upscaleImage = { imageUrl: reference.url, factor: Number(request.factor), width: size.width, height: size.height, ...(bytes ? { sourceBytes: Buffer.from(bytes) } : {}) };
      } else if (runwareImage) {
        // One owned picture (image_input), or the picture then a new background picture (image_inputs); or a colour.
        const ids = typeof request.source_image_attachment_id === 'string' ? [request.source_image_attachment_id] : request.source_image_attachment_ids;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 2 || ids.some(id => typeof id !== 'string' || !id)
          || (request.source_image_attachment_id !== undefined && request.source_image_attachment_ids !== undefined) || request.input_references !== undefined)
          throw new BadRequestException('Background removal takes one owned picture and at most one background picture');
        const links: string[] = [];
        for (const id of ids as string[]) {
          const reference = await this.uploads.resolveProviderResource(input.ownerId, id, TOOL_PICTURE_LINK_SECONDS);
          if (reference.kind !== 'image') throw new BadRequestException('Pictures must be images');
          links.push(reference.url);
        }
        const colour = request.background_colour;
        if (colour !== undefined && (typeof colour !== 'string' || !/^#[0-9a-f]{6}$/i.test(colour) || links.length > 1)) throw new BadRequestException('Give a #RRGGBB colour or a background picture, not both');
        runwareImageUrl = links[0];
        runwareBackground = links[1] ? { imageUrl: links[1] } : typeof colour === 'string' ? { colour } : undefined;
      }
      const answered = upscaleImage
        ? await this.runwareUpscales.upscale({ environment: input.environment, creatorId: input.credentialCreatorId!, model: model!, ...upscaleImage })
        : runwareImage
        ? await this.runwareImages.removeBackground({ environment: input.environment, creatorId: input.credentialCreatorId!, model: model!, imageUrl: runwareImageUrl!, ...(runwareBackground ? { background: runwareBackground } : {}) })
        : stockData
        ? await this.stock.run({ environment: input.environment, creatorId: input.credentialCreatorId!, key: input.key, request })
        : input.provider === 'monid'
        ? await this.monid.run({ environment: input.environment, creatorId: input.credentialCreatorId!, key: input.key, request })
        : input.provider === 'openai'
        ? await this.images.generate({ environment: input.environment, ownerId: input.ownerId, key: input.key, request, credentialCreatorId: input.credentialCreatorId })
        : await this.openrouter.invokeTool({ environment: input.environment, ownerId: input.ownerId, capability, payload: request, credentialCreatorId: input.credentialCreatorId });
      const result = kind === 'image' ? toolImageResult(answered) : answered;
      // The paid answer is saved first, so a retry of this call can finish it without paying again. One database
      // record holds at most 16 MB; a bigger answer (a large inline picture) is stored straight away instead.
      const providerResultEncrypted = this.crypto.encrypt(JSON.stringify(result));
      if (providerResultEncrypted.length <= MAX_SAVED_PROVIDER_RESULT_CHARS) {
        await this.calls.updateOne(scope, { $set: { state: 'processing', providerResultEncrypted } }).exec();
        saved = true;
      }
      return await this.finishSynchronous(input, scope, result);
    } catch (error) {
      if (!saved) await this.calls.updateOne(scope, { $set: { state: 'unknown' } }).exec();
      throw error;
    }
  }

  private async finishSynchronous(input: ToolComputeRequest, scope: Record<string, string>, result: { result: unknown; providerCostMicros?: number }) {
    const body = result.result as Record<string, unknown>;
    const response: Record<string, unknown> = input.kind === 'image'
      ? { assets: await this.persistImages(input, body), providerCostMicros: result.providerCostMicros }
      : { ...body, providerCostMicros: result.providerCostMicros };
    await this.calls.updateOne(scope, { $set: { state: 'done', resultEncrypted: this.crypto.encrypt(JSON.stringify(response)) } }).exec();
    return response;
  }

  /**
   * A tool's status, download or cancel call for its own media job. These are quick reads; when the database is slow
   * (a network drop) the call answers 503 MEDIA_STATUS_BUSY within about 10 s instead of hanging, and the tool tries again.
   */
  async follow(input: { ownerId: string; environment: string; jobId: string; mediaJobId: string; action: string }) {
    let timer: NodeJS.Timeout | undefined;
    const busy = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ServiceUnavailableException({ code: 'MEDIA_STATUS_BUSY',
        message: 'Still checking this media job; try again in a few seconds', retryAfterSeconds: 5 })), ToolComputeService.FOLLOW_TIMEOUT_MS);
      timer.unref?.();
    });
    try { return await Promise.race([this.followNow(input), busy]); }
    finally { clearTimeout(timer); }
  }
  static FOLLOW_TIMEOUT_MS = 10_000;

  private async followNow(input: { ownerId: string; environment: string; jobId: string; mediaJobId: string; action: string }) {
    let job = await this.media.get(input.ownerId, input.environment, input.mediaJobId);
    if (job.toolJobId !== input.jobId) throw new BadRequestException('Media job belongs to another tool job');
    if (input.action === 'cancel') job = await this.media.cancel(input.ownerId, input.environment, job.jobId);
    if (!['status', 'download', 'cancel'].includes(input.action)) throw new BadRequestException('Unsupported media action');
    const attachmentIds = job.assetState === 'ready' ? job.assetIds : [];
    // A job the worker gave up on (dead-lettered) will never finish: say failed, so the tool stops waiting.
    const status = job.deadLetteredAt && !(job.providerState === 'succeeded' && job.assetState === 'ready') ? 'failed' : job.providerState;
    // Stem separation makes up to six files; each is named after its ElevenLabs part (vocals, drums, bass, ...).
    const stemJob = job.operationId.startsWith('separate-stems');
    const stems = stemJob && attachmentIds.length ? await this.stemNames(input.ownerId, attachmentIds) : undefined;
    // A tool reads the transcript its own media job made: working data for the tool, not a deliverable.
    if (input.action === 'download' && job.operationId === 'transcribe' && attachmentIds.length) {
      const documents = [];
      for (const attachmentId of attachmentIds.slice(0, 2)) {
        const bytes = await this.uploads.readProviderResource(input.ownerId, attachmentId, 4_000_000);
        documents.push({ attachmentId, text: bytes.toString('utf8') });
      }
      return { status, attachmentIds, errorCode: job.failureCode, documents };
    }
    // A tool may finish media its own job made (for example drawing captions on a swapped clip) before saving it.
    // Only this owner's media job for this tool job reaches here (media.get + toolJobId above), and links live 5 minutes.
    if (input.action === 'download' && attachmentIds.length) {
      const links = [];
      for (const attachmentId of attachmentIds.slice(0, stemJob ? 6 : 4)) {
        const resource = await this.uploads.resolveProviderResource(input.ownerId, attachmentId, TOOL_OUTPUT_LINK_SECONDS) as { url?: unknown };
        if (typeof resource?.url !== 'string') throw new BadRequestException('Media output is unavailable');
        links.push({ attachmentId, url: resource.url, expiresInSeconds: TOOL_OUTPUT_LINK_SECONDS });
      }
      return { status, attachmentIds, errorCode: job.failureCode, links, ...(stems ? { stems } : {}) };
    }
    // A provider refusal tells the tool its HTTP status only (402 = credit held by other in-flight videos, so wait and retry).
    const rejection = status === 'failed' ? await this.media.providerRejectionDetails(job) : null;
    return { status, attachmentIds, errorCode: job.failureCode, ...(rejection ? { provider_rejection: { status: rejection.status } } : {}),
      ...(stems ? { stems } : {}) };
  }

  /** `01-vocals.mp3` → `vocals`, in the same order as the attachment ids. */
  private async stemNames(ownerId: string, attachmentIds: string[]): Promise<Array<{ attachmentId: string; name: string }>> {
    const stems = [];
    for (const [index, attachmentId] of attachmentIds.entries()) {
      const resource = await this.uploads.resolveProviderResource(ownerId, attachmentId, TOOL_OUTPUT_LINK_SECONDS) as { fileName?: unknown };
      const name = typeof resource?.fileName === 'string' ? resource.fileName.replace(/^\d{2}-/, '').replace(/\.[A-Za-z0-9]+$/, '').slice(0, 60) : '';
      stems.push({ attachmentId, name: name || `part-${index + 1}` });
    }
    return stems;
  }

  private validate(input: ToolComputeRequest) {
    if (!input || !/^job_[A-Za-z0-9-]{8,80}$/.test(input.jobId) || !/^[A-Za-z0-9_-]{1,100}$/.test(input.callId)
      || typeof input.ownerId !== 'string' || !input.ownerId || !/^[A-Za-z0-9_-]{1,40}$/.test(input.environment)
      || typeof input.key !== 'string' || !/^[a-z]+:[A-Za-z0-9_./-]+(?::[A-Za-z0-9_.-]+){1,2}$/.test(input.key)
      || !input.request || typeof input.request !== 'object' || Array.isArray(input.request)
      || input.credentialCreatorId !== undefined && (typeof input.credentialCreatorId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.credentialCreatorId))) throw new BadRequestException('Invalid tool compute request');
    const a = input.allowance;
    if (!a || !Number.isSafeInteger(a.units) || a.units < 1 || !Number.isSafeInteger(a.unitCostUsdMicros) || a.unitCostUsdMicros < 0
      || !Number.isSafeInteger(a.ceilingUsdMicros) || a.ceilingUsdMicros < a.units * a.unitCostUsdMicros) throw new BadRequestException('Invalid compute allowance');
    if (Buffer.byteLength(JSON.stringify(input.request)) > 512 * 1024) throw new BadRequestException('Compute request is too large');
  }

  private async persistImages(input: ToolComputeRequest, body: Record<string, unknown>) {
    const data = Array.isArray(body.data) ? body.data as Record<string, unknown>[] : [];
    if (!data.length || data.length > input.allowance.units) throw new ConflictException('Provider returned an invalid image count');
    const storage: ResourceStorage = {
      resolveProviderResource: (...args) => this.uploads.resolveProviderResource(...args),
      readProviderResource: (...args) => this.uploads.readProviderResource(...args),
      findProviderResource: async (...args) => await this.uploads.findProviderResource(...args) as StoredResource | undefined,
      storeWorkerOutput: async (...args) => {
        const stored = await this.uploads.storeWorkerOutput(...args);
        if (!stored.attachmentId) throw new ConflictException('Stored output has no attachment id');
        return { ...stored, attachmentId: stored.attachmentId } as StoredResource;
      },
    };
    const handoff = new BrokerResourceHandoff(storage, new BrokerHttpTransport(this.crypto));
    const assets = [];
    for (const [index, image] of data.entries()) {
      const base64 = typeof image.b64_json === 'string';
      // Models answer in PNG, JPEG or WebP; store each in the format it really has.
      const mimeType = toolImageMimeType(base64 ? image.b64_json as string : undefined, base64 ? undefined : image.url as string | undefined);
      const schema = { type: 'object', properties: { file: resourceOutput({ kind: 'image', mimeType, encoding: base64 ? 'base64' : 'url' }) }, required: ['file'] };
      const stored = await handoff.persistOutputs(schema, { file: base64 ? image.b64_json : image.url }, input.ownerId, `tool:${input.jobId}:${input.callId}:${index}`) as { file: unknown };
      assets.push(stored.file);
    }
    return assets;
  }
}

/** The real format of a provider picture, from its first bytes or, for a link, its file extension. PNG when unknown. */
export function toolImageMimeType(base64?: string, url?: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (base64) {
    const head = Buffer.from(base64.slice(0, 24), 'base64');
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
    if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    return 'image/png';
  }
  let path = '';
  try { path = new URL(String(url)).pathname.toLowerCase(); } catch { return 'image/png'; }
  if (/\.jpe?g$/.test(path)) return 'image/jpeg';
  if (path.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}
