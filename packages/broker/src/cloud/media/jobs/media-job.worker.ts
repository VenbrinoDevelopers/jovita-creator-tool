import type { MediaFailure } from './media-failure.js';
import { approvedVideoWorkflow, assertLiveVideoWorkflow } from './video-workflow.js';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MediaJobService } from './media-job.service.js';
import { MediaOutputLinkError, MediaProviderRejection, OpenRouterMediaClient, openRouterMediaCost, stageProviderMedia, normalizeLyriaAudio } from './openrouter-media.client.js';
import { ElevenLabsMediaClient } from './elevenlabs-media.client.js';
import { WiroVideoClient, isWiroVideoModel, wiroChargedMicros, wiroCostCapMicros, wiroCredentials, wiroRequestFromPayload, wiroVideoEvidence, wiroVideoInput, wiroVideoRoute, wiroVideoState } from './wiro-video.client.js';
import { isSpeechModel, speechModelSpec, speechProviderPayload } from './speech-models.js';
import { RunwareClient, isRunwareLipsyncModel, runwareCostMicros, runwareEvidence, runwareLipsyncRoute, runwareLipsyncTask } from './runware-lipsync.client.js';
import { isRunwareBackgroundVideoModel, runwareBackgroundVideoRoute, runwareBackgroundVideoTask } from './runware-background.client.js';
import { isRunwareUpscaleVideoModel, runwareUpscaleCapMicros, runwareUpscaleVideoRoute, runwareUpscaleVideoTask } from './runware-upscale.client.js';
import { type RunwareVideoResolution, isRunwareVideoModel, runwareVideoCapMicros, runwareVideoRoute, runwareVideoTask } from './runware-video.client.js';
import { isRunwareSoundModel, runwareSoundRoute, runwareSoundTask } from './runware-sound.client.js';
import { MonidAudioClient, isMonidAudioModel, monidAudioBody, monidAudioEvidence, monidAudioRoute, monidAudioState, monidListedMicrosPerUnit, monidTextUnits } from './monid-audio.client.js';
import { MONID_EDIT_MAX_REFERENCES, MonidVideoClient, type MonidVideoRoute, isMonidVideoModel, monidListedMicrosPerSecond, monidRunCostMicros, monidTalkingSeconds, monidVideoEvidence, monidVideoRoute, monidVideoState } from './monid-video.client.js';
import { MiniappProviderCredentialService } from '../../saas-store/miniapp-provider-credential.service.js';
import { MiniappInvocationService } from '../../saas-store/miniapp-invocation.service.js';
import { AttachmentReservationException, UploadsService } from '../uploads/uploads.service.js';
import type { MediaJob } from './media-job.schema.js';
import { ProviderOutcomeUnknownError } from '../../saas-store/capabilities/capability-operation.types.js';
import { MediaProcessingService, type PreparedMedia, type ProcessedMediaFile } from './media-processing.service.js';
import { MediaSourceRejectedError, MediaSourceService, type ResolvedMediaSource } from './media-source.service.js';
import { VoiceLibraryService } from '../voice-library/voice-library.service.js';
import { MediaJobStepService } from './media-job-step.service.js';
import { MediaArchiveService } from './media-archive.service.js';
import { MEDIA_JOB_HEARTBEAT_MS } from './media-job-timing.js';
import { readElevenLabsTariff } from './media-provider-tariffs.js';

/**
 * Lip-synced talking-head models: a portrait plus a voice; the voice sets the video's length.
 * HeyGen was removed on 23 Nov 2026 (founder's decision); Talking Avatars runs on Alibaba Wan 2.7 through Monid.
 */
// A picture plus a voice recording gives a lip-synced video as long as the voice. Wan runs on Monid, HeyGen on OpenRouter.
const TALKING_VIDEO_MODELS = new Set(['alibaba/wan2.7-i2v', 'heygen/heygen-avatar-6-turbo']);
/**
 * Create Video references (9 Dec 2026): Alibaba HappyWan's reference-to-video takes up to 50 pictures, 10 clips and
 * 10 sound clips as `input_references` (frames win when both are sent, so a run sends one or the other).
 */
/** True when a sound file is already MP3 by both its type and its name; anything else is converted before a video model gets it. */
export function isMp3Source(source: { mimeType?: string; fileName?: string }): boolean {
  return String(source.mimeType ?? '').toLowerCase().split(';')[0]!.trim() === 'audio/mpeg' && /\.mp3$/i.test(String(source.fileName ?? ''));
}
/** HappyWan's tasks: generate (default), edit a clip by instruction (follows its length), extend a clip. */
const HAPPYWAN_MODELS = new Set(['alibaba/happywan', 'alibaba/happywan-prime']);
const HAPPYWAN_TASKS = new Set(['generate', 'edit', 'extend']);
/** The most OpenRouter may charge per second of a HappyWan input clip (edit, extend or reference clips). */
const HAPPYWAN_INPUT_VIDEO_LIMITS: Readonly<Record<string, number>> = {
  'alibaba/happywan:480p': 0.05, 'alibaba/happywan:720p': 0.1, 'alibaba/happywan:1080p': 0.2,
  'alibaba/happywan-prime:480p': 0.0408, 'alibaba/happywan-prime:720p': 0.084, 'alibaba/happywan-prime:1080p': 0.168,
};
/** A HappyWan edit or extend: the result's length follows the input clip, so it is not held to the approved seconds. */
export function happyWanSourceTask(request: Record<string, unknown>): 'edit' | 'extend' | undefined {
  return HAPPYWAN_MODELS.has(String(request.model)) && (request.task === 'edit' || request.task === 'extend') ? request.task : undefined;
}
/** Checks a HappyWan task: edit and extend need one input clip. Throws a plain message. */
export function assertHappyWanTask(request: Record<string, unknown>): void {
  // Other models' own task fields (for example Gemini Omni's) are checked by OpenRouter.
  if (!HAPPYWAN_MODELS.has(String(request.model))) return;
  const task = request.task ?? 'generate';
  if (typeof task !== 'string' || !HAPPYWAN_TASKS.has(task)) throw new Error('HappyWan task must be generate, edit or extend');
  if (task !== 'generate' && typeof request.source_video_attachment_id !== 'string') throw new Error(`HappyWan ${task} needs one source video`);
  if (task !== 'generate' && (request.first_frame_attachment_id !== undefined || request.last_frame_attachment_id !== undefined)) {
    throw new Error(`HappyWan ${task} takes no frames`);
  }
}

/** Fields OpenRouter refuses for some video models are dropped from the request sent to it. */
export function openRouterVideoPayload(payload: Record<string, unknown>, catalog: Record<string, unknown>[]): Record<string, unknown> {
  // OpenRouter does not advertise a generate_audio switch for H3 Max. Its
  // native soundtrack is qualified separately and checked on the result.
  if (payload.model === 'minimax/hailuo-3-max') delete payload.generate_audio;
  // FLUX Video Edit refuses the soundtrack switch (it keeps the clip's sound).
  if (payload.model === 'black-forest-labs/flux-video-edit') delete payload.generate_audio;
  // It also follows the source clip's length: a duration is not a FLUX edit field.
  if (payload.model === 'black-forest-labs/flux-video-edit') delete payload.duration;
  // "source" means keep the clip's own resolution; it is never a provider value.
  if (payload.resolution === 'source') delete payload.resolution;
  // HappyWan edit follows the source length and refuses a duration; the approved seconds still bound the price.
  // A plain generation sends no task.
  if (HAPPYWAN_MODELS.has(String(payload.model))) {
    if (payload.task === 'edit') delete payload.duration;
    if (payload.task === 'generate') delete payload.task;
  }
  // A Remix keeps the clip's own sound, so it asks for no soundtrack; models without the switch are not sent it.
  if (payload.generate_audio === false && catalog.find(model => model.id === payload.model)?.generate_audio !== true) delete payload.generate_audio;
  return payload;
}

/** The only clip sizes Muse Video 2 accepts as a reference (measured 17 Dec 2026), by shape. */
const MUSE_CLIP_SIZES: Readonly<Record<string, { width: number; height: number }>> = {
  '16:9': { width: 1280, height: 720 }, '9:16': { width: 720, height: 1280 }, '4:3': { width: 960, height: 720 },
  '3:4': { width: 720, height: 960 }, '1:1': { width: 720, height: 720 }, '21:9': { width: 1680, height: 720 },
};
const REFERENCE_LIMITS: Readonly<Record<string, { image: number; video: number; audio: number }>> = {
  'alibaba/happywan': { image: 50, video: 10, audio: 10 },
  'alibaba/happywan-prime': { image: 50, video: 10, audio: 10 },
  // Create Video (17 Dec 2026): Muse Video 2 follows pictures (1 tested; kept to 4). Its guide clips need exact sizes, so none here.
  'meta/muse-video-2': { image: 4, video: 0, audio: 0 },
};

export class MediaRouteCompatibilityError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MediaRouteCompatibilityError';
  }
}

/**
 * How many tries a finished provider result gets to be stored before the job ends as failed. Each try is about 10 s
 * apart. Kept below the store's 50-try dead-letter limit, because dead-lettered results are put back in the queue.
 */
export const ASSET_PERSIST_MAX_ATTEMPTS = 40;

export class MediaOutputValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MediaOutputValidationError';
  }
}

@Injectable()
export class MediaJobWorker implements OnApplicationBootstrap {
  private readonly logger = new Logger(MediaJobWorker.name);
  /** When a failed run was first seen without a billing record. */
  private readonly unbilledSince = new Map<string, number>();
  private busy = false;
  private reconciling = false;
  constructor(
    private readonly jobs: MediaJobService,
    private readonly credentials: MiniappProviderCredentialService,
    private readonly uploads: UploadsService,
    private readonly invocations: MiniappInvocationService,
    private readonly processing: MediaProcessingService,
    private readonly sources: MediaSourceService,
    private readonly voices: VoiceLibraryService,
    private readonly steps: MediaJobStepService,
    private readonly archives: MediaArchiveService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.JOVITA_BROKER_PLATFORM_WORKERS === 'false') return;
    await this.reconcileLegacyOutputSlots();
  }

  @Interval(60_000)
  async reconcileLegacyOutputSlots(): Promise<void> {
    if (process.env.JOVITA_BROKER_PLATFORM_WORKERS === 'false') return;
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const released = await this.uploads.releaseLegacyWorkerOutputSlots();
      const recoverable = await this.jobs.listRecoverableAssetDeadLetters();
      let requeued = 0;
      for (const job of recoverable) {
        await this.jobs.requeueForReconciliation(job.ownerId, job.environment, job.jobId);
        requeued += 1;
      }
      const preDispatch = await this.jobs.listTerminalizablePreDispatchDeadLetters();
      let finalized = 0;
      for (const candidate of preDispatch) {
        const job = await this.jobs.finalizePreDispatchDeadLetter(candidate.ownerId, candidate.environment, candidate.jobId);
        if (!job) continue;
        await this.settle(job);
        finalized += 1;
      }
      if (released || requeued || finalized) {
        this.logger.log(`media_output_reconciliation releasedSlots=${released} requeuedJobs=${requeued} finalizedPreDispatchJobs=${finalized}`);
      }
    } catch (error) {
      this.logger.warn(`media_output_reconciliation_failed reason=${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.reconciling = false;
    }
  }

  @Interval(2_000)
  async tick(): Promise<void> {
    if (process.env.JOVITA_BROKER_PLATFORM_WORKERS === 'false') return;
    // Accepted jobs must be processed without an additional deployment switch.
    // Mongo leases fence replicas; this guard prevents overlapping local ticks.
    if (this.busy) return;
    this.busy = true;
    try { const job = await this.jobs.lease(); if (job) await this.process(job); }
    catch (error) { this.logger.error(`media_worker_failed reason=${error instanceof Error ? error.message : String(error)}`); }
    finally { this.busy = false; }
  }

  async process(input: MediaJob): Promise<void> {
    let job = input;
    const heartbeat = setInterval(() => {
      void this.jobs.heartbeat(job).catch(error => {
        this.logger.warn(`media_job_heartbeat_lost jobId=${job.jobId} reason=${error instanceof Error ? error.message : String(error)}`);
      });
    }, MEDIA_JOB_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      const work = await this.jobs.readWork(job);
      if (this.isRecoverableSynchronousAudio(job)
        && ['dispatching', 'running', 'unknown'].includes(job.providerState)) {
        const saved = await this.jobs.readAudioResult(job);
        if (!saved) throw new ProviderOutcomeUnknownError('Synchronous audio response is not recoverable; generation was not repeated');
        if (job.providerState === 'dispatching') {
          const resultId = this.savedAudioResultId(saved.evidence);
          job = await this.jobs.transition(job, 'running', resultId);
        }
        job = await this.jobs.terminal(job, 'succeeded', saved.evidence);
      }
      if (this.isDialogue(work.request)) {
        job = await this.processDialogue(job, work.request);
        if (['succeeded', 'failed', 'cancelled'].includes(job.providerState)) await this.settle(job);
        else await this.jobs.release(job);
        return;
      }
      if (this.isElevenCompound(job, work.request)) {
        job = await this.processElevenCompound(job, work.request);
        if (['succeeded', 'failed', 'cancelled'].includes(job.providerState)) await this.settle(job);
        else await this.jobs.release(job);
        return;
      }
      if (job.providerState === 'queued') job = await this.dispatch(job, work.request);
      // Video, and sound on Monid or Runware, run asynchronously: poll until the provider finishes.
      const asynchronous = work.request.kind === 'video' || this.isMonidAudio(job) || this.isRunwareSound(job);
      if (asynchronous && (job.providerState === 'running' || (job.providerState === 'unknown' && job.providerRequestId))) job = await this.poll(job);
      if (job.providerState === 'succeeded' && job.assetState !== 'failed') {
        job = work.request.kind === 'video'
          ? await this.persist(await this.measureCompletedVideo(job, work.result), work.request)
          : this.isMonidAudio(job)
            ? await this.persistMonidAudio(await this.measureMonidAudio(job, work.result ?? {}), work.request)
            : this.isRunwareSound(job)
            ? await this.persistRunwareSound(await this.measureRunwareLipsync(job, work.result ?? {}))
            : await this.recoverSynchronousPersistence(job, work.request);
      }
      if (work.request.kind === 'video' && ['failed', 'cancelled'].includes(job.providerState))
        job = await this.measureFailedVideo(job, work.result);
      if (['succeeded', 'failed', 'cancelled'].includes(job.providerState)) await this.settle(job);
      else await this.jobs.release(job);
    } catch (error) {
      // dispatch() can commit several fenced transitions before a later local
      // finalization step throws. Recover the authoritative revision/state so
      // error handling never acts on the stale pre-dispatch object.
      try { job = await this.jobs.get(job.ownerId, job.environment, job.jobId); } catch { /* retain the last fenced state */ }
      if (error instanceof ProviderOutcomeUnknownError) {
        this.logger.warn(`media_dispatch_outcome_unknown jobId=${job.jobId} provider=${job.provider} state=${job.providerState} reason=${error.message.slice(0, 300)}`);
        if (job.providerState === 'dispatching' && this.isRecoverableSynchronousAudio(job)) {
          // A synchronous response may have been journaled immediately before a
          // local state write failed. Promote that durable evidence instead of
          // quarantining a result we can prove and recover.
          const saved = await this.jobs.readAudioResult(job).catch(() => null);
          if (saved) {
            job = await this.jobs.transition(job, 'running', this.savedAudioResultId(saved.evidence));
            job = await this.jobs.terminal(job, 'succeeded', saved.evidence);
            await this.jobs.release(job, 1_000).catch(() => undefined);
            return;
          }
          await this.jobs.quarantineUnknownDispatch(job);
        } else if (job.providerState === 'dispatching') await this.jobs.quarantineUnknownDispatch(job);
        else if (job.providerState === 'running') {
          const unknown = await this.jobs.transition(job, 'unknown').catch(() => undefined);
          if (unknown) await this.jobs.release(unknown, 60_000).catch(() => undefined);
        } else await this.jobs.release(job, 60_000).catch(() => undefined);
        return;
      }
      if (error instanceof MediaProviderRejection && job.providerState === 'dispatching') {
        this.logger.warn(`media_provider_rejected jobId=${job.jobId} provider=${job.provider} status=${error.status} code=${error.providerCode ?? 'none'} message=${JSON.stringify(error.providerMessage ?? '')}`);
        job = await this.jobs.terminal(job, 'failed', {
          status: error.status, rejected: true,
          ...(error.providerCode ? { provider_code: error.providerCode } : {}),
          ...(error.providerMessage ? { provider_message: error.providerMessage } : {}),
        }, 'PROVIDER_REJECTED');
        const source = this.usageSource(job);
        job = await this.jobs.measure(job, 0, source, source === 'account_tariff' ? readElevenLabsTariff(job.pricingSnapshot, job.operationId).version : undefined);
        await this.settle(job);
        return;
      }
      // Nothing was sent to a provider yet and the source can never work as given: fail now instead of retrying every few seconds.
      if ((error instanceof MediaRouteCompatibilityError || error instanceof MediaSourceRejectedError) && job.providerState === 'queued') {
        job = await this.jobs.terminal(job, 'failed', { code: error.code, rejected: true, reason: error.message }, error.code);
        job = await this.jobs.measure(job, 0, this.usageSource(job));
        await this.settle(job);
        return;
      }
      if (error instanceof MediaOutputValidationError && job.providerState === 'succeeded' && job.assetState !== 'ready') {
        job = await this.jobs.assetFailed(job, error.code);
        await this.settle(job);
        return;
      }
      if (error instanceof AttachmentReservationException && job.providerState === 'succeeded' && job.assetState !== 'ready') {
        if (error.code === 'attachment_storage_quota_exceeded') {
          job = await this.jobs.assetFailed(job, 'ATTACHMENT_STORAGE_QUOTA_EXCEEDED');
          await this.settle(job);
        } else {
          await this.jobs.release(job, error.retryAfterMs ?? 60_000).catch(() => undefined);
        }
        return;
      }
      // The provider finished and its cost is known, but the result cannot be stored. End the job instead of retrying
      // for ever: at once for a link we will never accept or when the caller has already given up, otherwise after
      // ASSET_PERSIST_MAX_ATTEMPTS tries. (Before 23 Dec 2026 such a job was retried every 10 s without end.)
      if (job.providerState === 'succeeded' && job.assetState === 'pending'
        && job.providerCostMicros !== null && job.providerCostMicros !== undefined) {
        const code = error instanceof MediaOutputLinkError ? error.code
          : job.cancellationRequested ? 'CANCELLED_BEFORE_DELIVERY'
          : job.attempts >= ASSET_PERSIST_MAX_ATTEMPTS ? 'ASSET_PERSISTENCE_FAILED' : undefined;
        if (code) {
          this.logger.warn(`media_asset_failed jobId=${job.jobId} provider=${job.provider} code=${code} attempts=${job.attempts} reason=${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
          job = await this.jobs.assetFailed(job, code);
          await this.settle(job);
          return;
        }
      }
      if (job.providerState === 'dispatching') {
        job = await this.jobs.terminal(job, 'failed', { rejected: true, reason: error instanceof Error ? error.message : 'provider rejection' }, 'PROVIDER_REJECTED');
        const voiceTariff = job.pricingSnapshot.voiceTariff as Record<string, unknown> | undefined;
        job = await this.jobs.measure(job, 0, this.usageSource(job),
          job.packId === 'voice-studio' && job.provider === 'elevenlabs'
            ? String(voiceTariff?.version ?? '')
            : job.provider === 'elevenlabs' ? this.tariffVersion(job, this.operation(job.operationId)) : undefined);
        await this.settle(job);
        return;
      }
      this.logger.warn(`media_job_retry jobId=${job.jobId} state=${job.providerState} reason=${error instanceof Error ? error.message : String(error)}`);
      await this.jobs.release(job, 10_000).catch(() => undefined);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async dispatch(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    if (job.provider === 'elevenlabs' && request.kind === 'audio' && request.model === 'eleven_multilingual_v2') {
      const config = await this.jobCredentials(job, 'elevenlabs');
      const client = new ElevenLabsMediaClient(this.key(config));
      job = await this.jobs.transition(job, 'dispatching');
      return this.dispatchQualifiedSpeech(job, request, () => client.speech(String(request.input), String(request.voice), Number(request.speed)));
    }
    if (job.provider === 'monid') {
      if (request.kind === 'audio' && isMonidAudioModel(request.model)) return this.dispatchMonidAudio(job, request);
      if (request.kind !== 'video' || !isMonidVideoModel(request.model)) throw new MediaRouteCompatibilityError('VIDEO_ROUTE_UNAVAILABLE', 'Selected Monid media route is not supported');
      return this.dispatchMonidVideo(job, request);
    }
    if (job.provider === 'runware') {
      if (request.kind === 'video' && isRunwareBackgroundVideoModel(request.model)) return this.dispatchRunwareBackground(job, request);
      if (request.kind === 'video' && isRunwareUpscaleVideoModel(request.model)) return this.dispatchRunwareUpscale(job, request);
      if (request.kind === 'video' && isRunwareVideoModel(request.model)) return this.dispatchRunwareVideo(job, request);
      if (request.kind === 'audio' && isRunwareSoundModel(request.model)) return this.dispatchRunwareSound(job, request);
      if (request.kind !== 'video' || !isRunwareLipsyncModel(request.model)) throw new MediaRouteCompatibilityError('VIDEO_ROUTE_UNAVAILABLE', 'Selected Runware media route is not supported');
      return this.dispatchRunwareLipsync(job, request);
    }
    if (job.provider === 'wiro') {
      if (request.kind !== 'video' || !isWiroVideoModel(request.model)) throw new MediaRouteCompatibilityError('VIDEO_ROUTE_UNAVAILABLE', 'Selected Wiro media route is not supported');
      return this.dispatchWiroVideo(job, request);
    }
    if (job.provider === 'openrouter') {
      const config = await this.jobCredentials(job, 'openrouter');
      const client = new OpenRouterMediaClient(this.key(config));
      const videoCatalog = request.kind === 'video' ? await client.discover('video') : [];
      if (request.kind === 'video') this.assertLiveVideoRoute(request, videoCatalog);
      if (request.kind === 'audio' && this.isSpeechModel(String(request.model))) {
        this.assertLiveSpeechRoute(request, await client.discover('speech'));
        const endpoints = await client.modelEndpoints(String(request.model));
        // A model can stay in the catalogue with no serving endpoint (BYOK-only, as MiniMax HD became): fail once.
        if (!endpoints.length) throw new MediaRouteCompatibilityError('SPEECH_ROUTE_UNAVAILABLE', 'Selected speech route is currently unavailable');
        if (speechModelSpec(request.model).shape === 'stateless-clone'
          && !endpoints.some(endpoint => endpoint.supports_voice_cloning === true)) {
          throw new Error('Selected speech route no longer supports stateless voice cloning');
        }
      }
      if (request.kind === 'transcript' && !(await client.discover('transcription')).some(model => model.id === request.model)) {
        throw new Error('Selected transcription route is currently unavailable');
      }
      if (request.kind === 'audio' && String(request.model).startsWith('google/lyria-3-')
        && !(await client.discover('audio')).some(model => model.id === request.model)) {
        throw new Error('Selected music route is currently unavailable');
      }
      const providerRequest = request.kind === 'video'
        ? await this.materializeVideoRequest(job, request)
        : request.kind === 'audio' && this.isSpeechModel(String(request.model))
          ? await this.materializeSpeechRequest(job, request)
          : request.kind === 'transcript'
            ? await this.materializeTranscriptionRequest(job, request)
            : request;
      job = await this.jobs.transition(job, 'dispatching');
      if (providerRequest.kind === 'video') {
        const payload = openRouterVideoPayload(this.withoutInternal(providerRequest), videoCatalog);
        const receipt = await client.submitVideo(payload);
        const id = String(receipt.id);
        job = await this.jobs.transition(job, receipt.status === 'completed' ? 'running' : 'running', id);
        if (receipt.status === 'completed') job = await this.jobs.terminal(job, 'succeeded', receipt);
        return job;
      }
      if (providerRequest.kind === 'audio' && this.isSpeechModel(String(providerRequest.model))) {
        const speechPayload = speechProviderPayload(providerRequest);
        const format = speechPayload.response_format as 'mp3' | 'wav';
        const generated = await client.speech(speechPayload);
        try {
          const directory = await mkdtemp(join(tmpdir(), 'jovita-media-'));
          try {
            const staged = await stageProviderMedia(generated.response, join(directory, `voice.${format}`), 'audio');
            const bytes = await readFile(staged.path);
            const evidence = {
              generation_id: generated.generationId,
              audio_format: format,
              sha256: staged.sha256,
              size: staged.size,
              mime_type: staged.mimeType,
            };
            // The provider response is synchronous and cannot be downloaded again.
            // Journal the validated bytes before recording provider success so a
            // lease loss or process restart can resume persistence without a new POST.
            await this.jobs.saveAudioResult(job, bytes, evidence);
            job = await this.jobs.transition(job, 'running', generated.generationId ?? undefined);
            job = await this.jobs.terminal(job, 'succeeded', evidence);
            // Hand the voice over first: OpenRouter's cost record for a speech generation can take minutes to appear
            // (404 until then), and a tool waiting on its voice must not time out over bookkeeping. The cost is
            // measured on a later lease (recoverSynchronousPersistence) before the job settles.
            job = await this.persistSpeechAudio(job, bytes, format);
            const micros = generated.generationId ? await this.speechCostIfReady(client, generated.generationId) : null;
            if (micros !== null) job = await this.jobs.measure(job, micros, 'openrouter_usage');
            return job;
          } finally { await rm(directory, { recursive: true, force: true }); }
        } catch (error) {
          // A response was already received from the paid synchronous POST.
          // Any later storage/state error is not a provider rejection and must
          // never cause the POST to be repeated. Journal evidence, when present,
          // is recovered by the next lease.
          throw new ProviderOutcomeUnknownError('Speech completed but durable finalization was interrupted', error);
        }
      }
      if (providerRequest.kind === 'transcript') return this.dispatchTranscription(job, providerRequest, client);
      if (providerRequest.kind === 'audio' && String(providerRequest.model).startsWith('google/lyria-3-')) {
        return this.dispatchLyria(job, providerRequest, client);
      }
      throw new Error('OpenRouter media route has no qualified worker implementation');
    }
    if (job.provider === 'elevenlabs') {
      const config = await this.jobCredentials(job, 'elevenlabs');
      const client = new ElevenLabsMediaClient(this.key(config));
      const operation = this.operation(job.operationId);
      const directory = await mkdtemp(join(tmpdir(), 'jovita-media-'));
      try {
        let source: ResolvedMediaSource | undefined;
        let sourcePath: string | undefined;
        if (operation === 'separate-stems' || operation === 'score-video') {
          // Stems also take a video (tools: "keep the background music" on a clip); its soundtrack is split.
          const stemsFromVideo = operation === 'separate-stems' && request.source_audio_attachment_id === undefined
            && typeof request.source_video_attachment_id === 'string';
          const kind = operation === 'score-video' || stemsFromVideo ? 'video' : 'audio';
          const attachmentId = request[kind === 'video' ? 'source_video_attachment_id' : 'source_audio_attachment_id'];
          if (typeof attachmentId !== 'string') throw new Error('ElevenLabs source is required');
          source = await this.sources.resolve(job.ownerId, attachmentId, kind);
          sourcePath = join(directory, `source-${kind}`);
          await this.sources.downloadTo(source, sourcePath);
          const probed = await this.processing.probe(sourcePath, kind);
          if (stemsFromVideo) {
            if (!probed.hasAudio) throw new MediaRouteCompatibilityError('STEMS_SOURCE_SILENT', 'The video has no sound to separate');
            const soundtrack = await this.processing.soundtrack(sourcePath, directory);
            sourcePath = soundtrack.path;
            source = { ...source, mimeType: 'audio/mpeg' };
          }
          // A tool priced the source length it declared; a longer source would cost more than was approved.
          if (job.toolJobId && probed.durationMs > (Number(request.duration) + 1) * 1000) {
            throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The recording is longer than the approved length');
          }
        }
        job = await this.jobs.transition(job, 'dispatching');
        const response = operation === 'generate'
          ? await client.compose(request)
          : operation === 'separate-stems'
            ? await client.stemSeparation(sourcePath!, source!.mimeType, Number(request.stem_count) as 2 | 6)
            : operation === 'score-video'
              ? await client.videoToMusic(sourcePath!, source!.mimeType, String(request.prompt))
              : (() => { throw new Error('ElevenLabs route has no qualified worker implementation'); })();
        if (operation === 'separate-stems') {
          job = await this.jobs.transition(job, 'running', response.headers.get('request-id') ?? undefined);
          const count = Number(request.stem_count) as 2 | 6;
          const files = await this.archives.extractStemZip(response, directory, count);
          const sourceProbe = await this.processing.probe(sourcePath!, 'audio');
          job = await this.jobs.terminal(job, 'succeeded', { stem_count: files.length, source_sha256: source!.sha256 });
          const verifiedSeconds = Math.max(1, Math.ceil(sourceProbe.durationMs / 1000));
          job = await this.jobs.measure(job, this.elevenLabsTariffMicros(job, verifiedSeconds, 'separate-stems'), 'account_tariff', this.tariffVersion(job, 'separate-stems'), verifiedSeconds);
          const assets: string[] = [];
          for (let index = 0; index < files.length; index += 1) {
            await this.processing.probe(files[index]!.path, 'audio', sourceProbe.durationMs / 1000);
            const prepared = await this.processing.prepare({ path: files[index]!.path, kind: 'audio', directory,
              expectedDurationSeconds: sourceProbe.durationMs / 1000 });
            const asset = await this.persistPrepared(job, { ...files[index]!, kind: 'audio' }, prepared, `stem-${index + 1}`);
            assets.push(String(asset.attachmentId));
          }
          return await this.jobs.assetsReady(job, assets);
        }
        try {
          const staged = await stageProviderMedia(response, join(directory, 'music.mp3'), 'audio');
          const bytes = await readFile(staged.path);
          const providerRequestId = response.headers.get('request-id') ?? response.headers.get('song-id') ?? undefined;
          const evidence = {
            provider_request_id: providerRequestId,
            audio_format: 'mp3',
            sha256: staged.sha256,
            size: staged.size,
            mime_type: staged.mimeType,
          };
          // Direct ElevenLabs audio is synchronous and cannot be fetched later.
          // Commit the bytes before terminal success; never persist a temp path as
          // the sole evidence for a paid result.
          await this.jobs.saveAudioResult(job, bytes, evidence);
          job = await this.jobs.transition(job, 'running', providerRequestId);
          job = await this.jobs.terminal(job, 'succeeded', evidence);
          return this.persistElevenLabsAudio(job, request, bytes, operation, sourcePath);
        } catch (error) {
          throw new ProviderOutcomeUnknownError('ElevenLabs audio completed but durable finalization was interrupted', error);
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    throw new Error('Unsupported media provider');
  }

  private async dispatchQualifiedSpeech(job: MediaJob, request: Record<string, unknown>, generate: () => Promise<Response>): Promise<MediaJob> {
    const response = await generate();
    try {
      const directory = await mkdtemp(join(tmpdir(), 'jovita-qualified-speech-'));
      try {
        const staged = await stageProviderMedia(response, join(directory, 'voice.mp3'), 'audio');
        const bytes = await readFile(staged.path);
        const evidence = { audio_format: 'mp3', sha256: staged.sha256, size: staged.size, mime_type: staged.mimeType };
        await this.jobs.saveAudioResult(job, bytes, evidence);
        job = await this.jobs.transition(job, 'running');
        job = await this.jobs.terminal(job, 'succeeded', evidence);
        const cost = this.qualifiedSpeechCost(job, request);
        job = await this.jobs.measure(job, cost.micros, 'account_tariff', cost.version);
        return this.persistSpeechAudio(job, bytes);
      } finally { await rm(directory, { recursive: true, force: true }); }
    } catch (error) { throw new ProviderOutcomeUnknownError('Speech completed but durable finalization was interrupted', error); }
  }

  private qualifiedSpeechCost(job: MediaJob, request: Record<string, unknown>): { micros: number; version: string } {
    const tariff = job.pricingSnapshot.voiceTariff as Record<string, unknown> | undefined;
    const rate = Number(tariff?.usdMicrosPerCharacter);
    const version = String(tariff?.version ?? '');
    if (tariff?.provider !== job.provider || !Number.isSafeInteger(rate) || rate < 1 || !version || typeof request.input !== 'string') throw new Error('Qualified speech tariff is missing');
    const micros = Array.from(request.input).length * rate;
    if (!Number.isSafeInteger(micros)) throw new Error('Qualified speech tariff overflow');
    return { micros, version };
  }

  /**
   * A talking video on Monid (Alibaba Wan 2.7): one photo and one voice. The voice is converted to MP3 (the model takes only
   * WAV or MP3; phone notes are M4A/AAC), stored privately, and both go to Monid as signed links. The voice sets the length:
   * whole seconds, at least the model minimum, refused above the model maximum. The live price is checked before the paid run.
   */
  private async dispatchMonidVideo(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    let selected: ReturnType<typeof monidVideoRoute>;
    try { selected = monidVideoRoute(String(request.model), String(request.resolution ?? '')); }
    catch { throw new MediaRouteCompatibilityError('VIDEO_ROUTE_UNAVAILABLE', 'Selected video route is currently unavailable'); }
    const { route, resolution } = selected;
    if (route.mode === 'edit') return this.dispatchMonidEditVideo(job, request, route, resolution);
    if (route.mode !== 'talking') return this.dispatchMonidFrameVideo(job, request, route, resolution);
    if (request.video_workflow !== undefined || request.first_frame_attachment_id !== undefined || request.last_frame_attachment_id !== undefined
      || request.source_video_attachment_id !== undefined || request.reference_attachment_ids !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'This talking video route takes one photo and one voice');
    }
    if (typeof request.source_image_attachment_id !== 'string') throw new MediaRouteCompatibilityError('TALKING_FACE_REQUIRED', 'A talking video needs one photo of the face');
    if (typeof request.source_audio_attachment_id !== 'string') throw new MediaRouteCompatibilityError('TALKING_VOICE_REQUIRED', 'A talking video needs one voice recording');
    const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
    if (!prompt || prompt.length > 5000) throw new MediaRouteCompatibilityError('VIDEO_PROMPT_INVALID', 'The talking video direction must be 1-5000 characters');
    const client = new MonidVideoClient(this.key(await this.jobCredentials(job, 'monid')));
    const listed = monidListedMicrosPerSecond(await client.inspect(route), resolution.monid);
    if (listed === null || listed > resolution.maxMicrosPerSecond) {
      throw new MediaRouteCompatibilityError('VIDEO_PRICE_CHANGED', 'Selected video route pricing changed; submission is paused');
    }
    const image = await this.sources.resolve(job.ownerId, request.source_image_attachment_id, 'image');
    const voice = await this.sources.resolve(job.ownerId, request.source_audio_attachment_id, 'audio');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-monid-voice-'));
    let body: Record<string, unknown>;
    try {
      const voicePath = join(directory, 'voice-source');
      await this.sources.downloadTo(voice, voicePath);
      const probe = await this.processing.probe(voicePath, 'audio');
      if (probe.durationMs > route.maxSeconds * 1000) {
        throw new MediaRouteCompatibilityError('VOICE_TOO_LONG', `The voice recording is longer than ${route.maxSeconds} seconds`);
      }
      const seconds = monidTalkingSeconds(route, probe.durationMs);
      const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
      if (job.toolJobId && (!Number.isFinite(units) || seconds > Math.max(units, route.minSeconds))) {
        throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The voice is longer than the approved seconds');
      }
      const mp3 = await this.processing.drivingVoice(voicePath, directory, route.minSeconds);
      const stored = await this.uploads.storeWorkerOutput(job.ownerId, { ...mp3, kind: 'audio', sourceKey: `${job.jobId}:driving-voice` });
      const driving = await this.sources.resolve(job.ownerId, String(stored.attachmentId), 'audio');
      body = {
        prompt,
        media: [{ type: 'first_frame', url: image.url }, { type: 'driving_audio', url: driving.url }],
        resolution: resolution.monid,
        duration: seconds,
        prompt_extend: false,
      };
    } finally { await rm(directory, { recursive: true, force: true }); }
    job = await this.jobs.transition(job, 'dispatching');
    const receipt = await client.submitVideo(route, body);
    return this.jobs.transition(job, 'running', String(receipt.runId));
  }

  /**
   * Wan 2.7 video edit on Monid, on the developer's own Monid connection: one source clip (2-10 s) plus an instruction,
   * with up to four reference pictures. The output is cut to the requested seconds, which must fit the approved allowance.
   * `audio_setting: origin` keeps the clip's own sound; anything else lets the model decide.
   */
  private async dispatchMonidEditVideo(job: MediaJob, request: Record<string, unknown>, route: MonidVideoRoute,
    resolution: { monid: string; maxMicrosPerSecond: number }): Promise<MediaJob> {
    if (request.video_workflow !== undefined || request.first_frame_attachment_id !== undefined || request.last_frame_attachment_id !== undefined
      || request.source_image_attachment_id !== undefined || request.source_audio_attachment_id !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'This video edit takes one clip and up to four reference pictures');
    }
    if (typeof request.source_video_attachment_id !== 'string') throw new MediaRouteCompatibilityError('VIDEO_SOURCE_REQUIRED', 'A video edit needs one source clip');
    const references = request.reference_attachment_ids === undefined ? [] : request.reference_attachment_ids;
    if (!Array.isArray(references) || references.length > MONID_EDIT_MAX_REFERENCES) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', `A video edit takes at most ${MONID_EDIT_MAX_REFERENCES} reference pictures`);
    }
    const referenceIds = references.map(item => typeof item === 'string' ? item : (item as { attachment_id?: unknown; kind?: unknown } | null)?.kind === undefined
      || (item as { kind?: unknown }).kind === 'image' ? (item as { attachment_id?: unknown } | null)?.attachment_id : undefined);
    if (referenceIds.some(id => typeof id !== 'string')) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Video edit references must be pictures');
    }
    const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
    if (!prompt || prompt.length > 5000) throw new MediaRouteCompatibilityError('VIDEO_PROMPT_INVALID', 'The edit instruction must be 1-5000 characters');
    const seconds = Number(request.duration);
    if (!Number.isSafeInteger(seconds) || seconds < route.minSeconds || seconds > route.maxSeconds) {
      throw new MediaRouteCompatibilityError('VIDEO_DURATION_UNSUPPORTED', `This video edit makes ${route.minSeconds}-${route.maxSeconds} second clips`);
    }
    const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
    if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
      throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The video is longer than the approved seconds');
    }
    const ratio = request.aspect_ratio;
    if (ratio !== undefined && !['16:9', '9:16', '1:1', '4:3', '3:4'].includes(String(ratio))) {
      throw new MediaRouteCompatibilityError('VIDEO_ASPECT_RATIO_UNSUPPORTED', 'This video edit makes 16:9, 9:16, 1:1, 4:3 or 3:4 videos');
    }
    const client = new MonidVideoClient(this.key(await this.jobCredentials(job, 'monid')));
    const listed = monidListedMicrosPerSecond(await client.inspect(route), resolution.monid);
    if (listed === null || listed > resolution.maxMicrosPerSecond) {
      throw new MediaRouteCompatibilityError('VIDEO_PRICE_CHANGED', 'Selected video route pricing changed; submission is paused');
    }
    const source = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
    const pictures = [];
    for (const id of referenceIds) pictures.push(await this.sources.resolve(job.ownerId, String(id), 'image'));
    const body: Record<string, unknown> = {
      prompt,
      media: [{ type: 'video', url: source.url }, ...pictures.map(picture => ({ type: 'reference_image', url: picture.url }))],
      resolution: resolution.monid,
      duration: seconds,
      audio_setting: request.audio_setting === 'origin' ? 'origin' : 'auto',
      ...(ratio !== undefined ? { ratio: String(ratio) } : {}),
    };
    job = await this.jobs.transition(job, 'dispatching');
    const receipt = await client.submitVideo(route, body);
    return this.jobs.transition(job, 'running', String(receipt.runId));
  }

  /**
   * Kling on Monid, on the developer's own Monid connection: a start picture and a prompt (frame routes), or a
   * prompt in a chosen shape (text routes). A picture becomes a short-lived link; the seconds must fit the route
   * and the approved allowance.
   */
  private async dispatchMonidFrameVideo(job: MediaJob, request: Record<string, unknown>, route: MonidVideoRoute,
    resolution: { monid: string; maxMicrosPerSecond: number }): Promise<MediaJob> {
    if (request.video_workflow !== undefined || request.last_frame_attachment_id !== undefined || request.source_video_attachment_id !== undefined
      || request.source_audio_attachment_id !== undefined || request.reference_attachment_ids !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'This video route takes one start picture');
    }
    const frameId = request.first_frame_attachment_id ?? request.source_image_attachment_id;
    if (route.mode === 'frame' && typeof frameId !== 'string') throw new MediaRouteCompatibilityError('VIDEO_FRAME_REQUIRED', 'This video route needs one start picture');
    if (route.mode === 'text' && frameId !== undefined) throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'This video route makes a video from words only');
    const ratio = typeof request.aspect_ratio === 'string' ? request.aspect_ratio : '16:9';
    if (route.mode === 'text' && !['21:9', '16:9', '9:16', '1:1'].includes(ratio)) {
      throw new MediaRouteCompatibilityError('VIDEO_ASPECT_RATIO_UNSUPPORTED', 'This video route makes 21:9, 16:9, 9:16 or 1:1 videos');
    }
    const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
    if (!prompt || prompt.length > 3000) throw new MediaRouteCompatibilityError('VIDEO_PROMPT_INVALID', 'The video description must be 1-3000 characters');
    const seconds = Number(request.duration);
    if (!Number.isSafeInteger(seconds) || seconds < route.minSeconds || seconds > route.maxSeconds) {
      throw new MediaRouteCompatibilityError('VIDEO_DURATION_UNSUPPORTED', `This video route makes ${route.minSeconds}-${route.maxSeconds} second clips`);
    }
    const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
    if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
      throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The video is longer than the approved seconds');
    }
    const client = new MonidVideoClient(this.key(await this.jobCredentials(job, 'monid')));
    if (route.priceGuard !== false) {
      const listed = monidListedMicrosPerSecond(await client.inspect(route), resolution.monid);
      if (listed === null || listed > resolution.maxMicrosPerSecond) {
        throw new MediaRouteCompatibilityError('VIDEO_PRICE_CHANGED', 'Selected video route pricing changed; submission is paused');
      }
    }
    const image = route.mode === 'frame' ? await this.sources.resolve(job.ownerId, String(frameId), 'image') : undefined;
    const body: Record<string, unknown> = {
      prompt,
      ...(image ? { media: [{ type: 'first_frame', url: image.url }] } : { aspect_ratio: ratio }),
      resolution: resolution.monid,
      duration: seconds,
      ...(route.audio === 'field' ? { audio: request.generate_audio === false ? 'off' : 'native', multi_shot: false } : {}),
    };
    job = await this.jobs.transition(job, 'dispatching');
    const receipt = await client.submitVideo(route, body);
    return this.jobs.transition(job, 'running', String(receipt.runId));
  }

  /**
   * Sound on Monid (voice change, dubbing, voiceover), on the developer's own Monid connection. The live price is checked
   * first. Text-to-speech sends the text and a voice id. Speech-to-speech converts the recording (or a video's sound) to
   * MP3, stores it privately and sends a short-lived link; its length must fit the route and the approved seconds.
   */
  private async dispatchMonidAudio(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    let route: ReturnType<typeof monidAudioRoute>;
    try { route = monidAudioRoute(request.model); }
    catch { throw new MediaRouteCompatibilityError('SPEECH_ROUTE_UNAVAILABLE', 'Selected speech route is currently unavailable'); }
    const savedVoiceId = request.saved_voice_id;
    let voice = typeof request.voice === 'string' ? request.voice.trim() : '';
    if (savedVoiceId !== undefined) {
      // A user's saved voice: speech is changed into it on HeyGen, from a copy made once (see savedVoiceAtHeygen).
      if (route.provider !== 'heygen' || route.operation !== 'speech-to-speech') {
        throw new MediaRouteCompatibilityError('SAVED_VOICE_ROUTE_UNSUPPORTED', 'A saved voice can change speech only on heygen/speech-to-speech');
      }
      if (typeof savedVoiceId !== 'string' || request.voice !== undefined) {
        throw new MediaRouteCompatibilityError('SPEECH_VOICE_UNAVAILABLE', 'Choose one saved voice or one library voice');
      }
    } else if (route.operation !== 'music' && route.operation !== 'sound' && !route.voice.test(voice)) throw new MediaRouteCompatibilityError('SPEECH_VOICE_UNAVAILABLE', 'Choose a voice id from this provider\'s voice library');
    const client = new MonidAudioClient(this.key(await this.jobCredentials(job, 'monid')));
    const listed = monidListedMicrosPerUnit(await client.inspectAudio(route), route);
    if (listed === null || listed > route.maxMicrosPerUnit) {
      throw new MediaRouteCompatibilityError('SPEECH_PRICE_CHANGED', 'Selected speech route pricing changed; submission is paused');
    }
    if (typeof savedVoiceId === 'string') voice = await this.savedVoiceAtHeygen(job, client, savedVoiceId, request.clone_consent === true);
    let body: Record<string, unknown>;
    if (route.operation === 'music') {
      if (request.source_audio_attachment_id !== undefined || request.source_video_attachment_id !== undefined || request.voice !== undefined) {
        throw new MediaRouteCompatibilityError('MUSIC_INPUT_UNSUPPORTED', 'A song takes a prompt and lyrics only');
      }
      try {
        body = monidAudioBody(route, { voice: '', prompt: typeof request.prompt === 'string' ? request.prompt : undefined,
          lyrics: typeof request.lyrics === 'string' ? request.lyrics : undefined, instrumental: request.instrumental === true,
          seconds: Number(request.duration) });
      } catch (error) { throw new MediaRouteCompatibilityError('MUSIC_INPUT_INVALID', error instanceof Error ? error.message : 'Invalid song request'); }
    } else if (route.operation === 'sound') {
      if (request.source_audio_attachment_id !== undefined || request.source_video_attachment_id !== undefined || request.voice !== undefined) {
        throw new MediaRouteCompatibilityError('SOUND_INPUT_UNSUPPORTED', 'A sound effect takes a description only');
      }
      try {
        body = monidAudioBody(route, { voice: '', prompt: typeof request.prompt === 'string' ? request.prompt : undefined,
          seconds: Number(request.duration), loop: request.loop === true });
      } catch (error) { throw new MediaRouteCompatibilityError('SOUND_INPUT_INVALID', error instanceof Error ? error.message : 'Invalid sound request'); }
    } else if (route.operation === 'text-to-speech') {
      if (request.source_audio_attachment_id !== undefined || request.source_video_attachment_id !== undefined) {
        throw new MediaRouteCompatibilityError('SPEECH_INPUT_UNSUPPORTED', 'Text-to-speech takes text, not a recording');
      }
      try {
        body = monidAudioBody(route, { voice, text: typeof request.input === 'string' ? request.input : '',
          ...(typeof request.language === 'string' ? { language: request.language } : {}) });
      } catch (error) { throw new MediaRouteCompatibilityError('SPEECH_INPUT_INVALID', error instanceof Error ? error.message : 'Invalid speech request'); }
    } else {
      const audioId = request.source_audio_attachment_id;
      const videoId = request.source_video_attachment_id;
      if ((typeof audioId === 'string') === (typeof videoId === 'string')) {
        throw new MediaRouteCompatibilityError('SPEECH_SOURCE_REQUIRED', 'Voice change needs exactly one recording or video');
      }
      const kind = typeof audioId === 'string' ? 'audio' : 'video';
      const source = await this.sources.resolve(job.ownerId, String(audioId ?? videoId), kind);
      const directory = await mkdtemp(join(tmpdir(), 'jovita-monid-speech-'));
      try {
        const sourcePath = join(directory, 'speech-source');
        await this.sources.downloadTo(source, sourcePath);
        const probe = await this.processing.probe(sourcePath, kind);
        if (kind === 'video' && !probe.hasAudio) throw new MediaRouteCompatibilityError('SPEECH_SOURCE_SILENT', 'The video has no sound to change');
        const seconds = Math.ceil(probe.durationMs / 1000);
        if (!Number.isFinite(seconds) || seconds < 1) throw new MediaRouteCompatibilityError('SPEECH_SOURCE_INVALID', 'The recording length is unknown');
        if (seconds > (route.maxInputSeconds ?? 300)) {
          throw new MediaRouteCompatibilityError('VOICE_TOO_LONG', `The recording is longer than ${route.maxInputSeconds ?? 300} seconds`);
        }
        const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
        if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
          throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The recording is longer than the approved seconds');
        }
        const mp3 = await this.processing.drivingVoice(sourcePath, directory, 0);
        const stored = await this.uploads.storeWorkerOutput(job.ownerId, { ...mp3, kind: 'audio', sourceKey: `${job.jobId}:speech-source` });
        const sent = await this.sources.resolve(job.ownerId, String(stored.attachmentId), 'audio');
        body = monidAudioBody(route, { voice, audioUrl: sent.url, seconds, removeBackgroundNoise: request.remove_background_noise === true });
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    job = await this.jobs.transition(job, 'dispatching');
    const receipt = await client.submitAudio(route, body);
    return this.jobs.transition(job, 'running', String(receipt.runId));
  }

  /**
   * HeyGen's id for a user's saved voice, on this tool developer's Monid connection. The first time, the voice is copied
   * to HeyGen (free) — only when the user ticked consent for that — and the copy is remembered on the saved voice so it is
   * made once and deleted when the user deletes the voice. A copy that is not ready yet is retried on the next pass.
   */
  private async savedVoiceAtHeygen(job: MediaJob, client: MonidAudioClient, savedVoiceId: string, consent: boolean): Promise<string> {
    const creatorId = (job.pricingSnapshot as { credentialCreatorId?: unknown }).credentialCreatorId;
    if (typeof creatorId !== 'string' || !creatorId) {
      throw new MediaRouteCompatibilityError('SAVED_VOICE_ROUTE_UNSUPPORTED', 'A saved voice needs the tool developer\'s own Monid connection');
    }
    const key = { provider: 'heygen' as const, environment: job.environment, creatorId };
    let clone = await this.voices.providerClone(job.ownerId, savedVoiceId, key);
    if (clone?.status === 'failed') throw new MediaRouteCompatibilityError('VOICE_CLONE_FAILED', 'HeyGen could not use this saved voice; record it again');
    if (!clone) {
      if (!consent) throw new MediaRouteCompatibilityError('VOICE_CLONE_CONSENT_REQUIRED', 'The user must agree to their voice being copied to HeyGen first');
      const saved = await this.voices.resolveForSynthesis(job.ownerId, savedVoiceId);
      const reference = await this.sources.resolve(job.ownerId, String(saved.reference.attachmentId), 'audio');
      const providerVoiceId = await client.cloneHeygenVoice(reference.url, `jovita ${savedVoiceId}`);
      const made = { ...key, providerVoiceId, status: 'pending' as const, consentedAt: new Date() };
      if (await this.voices.recordProviderClone(job.ownerId, savedVoiceId, made)) clone = made;
      else {
        // Another job copied it first, or the voice was deleted meanwhile: never keep a second copy.
        await client.deleteHeygenVoice(providerVoiceId).catch(() => undefined);
        clone = await this.voices.providerClone(job.ownerId, savedVoiceId, key);
        if (!clone) throw new MediaRouteCompatibilityError('SPEECH_VOICE_UNAVAILABLE', 'Saved voice not found');
      }
    }
    for (let attempt = 0; clone.status === 'pending' && attempt < 10; attempt++) {
      const status = await client.heygenVoiceStatus(clone.providerVoiceId);
      if (status === 'active' || status === 'failed') {
        await this.voices.setProviderCloneStatus(job.ownerId, savedVoiceId, key, status);
        clone = { ...clone, status };
      } else await new Promise(resolve => setTimeout(resolve, this.cloneWaitMs));
    }
    if (clone.status === 'failed') throw new MediaRouteCompatibilityError('VOICE_CLONE_FAILED', 'HeyGen could not use this saved voice; record it again');
    if (clone.status !== 'active') throw new Error('The saved voice copy is not ready yet');
    return clone.providerVoiceId;
  }
  private cloneWaitMs = 2_000;

  private async pollMonidAudio(job: MediaJob): Promise<MediaJob> {
    const client = new MonidAudioClient(this.key(await this.jobCredentials(job, 'monid')));
    const begun = await this.jobs.beginPoll(job); job = begun.job;
    const run = await client.videoStatus(job.providerRequestId!);
    const state = monidAudioState(run);
    if (state === 'running') return this.jobs.finishPoll(job);
    const evidence = monidAudioEvidence(run);
    if (state === 'completed') {
      job = await this.jobs.terminal(job, 'succeeded', evidence);
      return this.measureMonidAudio(job, evidence);
    }
    job = await this.jobs.terminal(job, 'failed', evidence, 'PROVIDER_FAILED');
    // A run that ends with a provider error is not charged; Monid bills only what it reports.
    return this.jobs.measure(job, monidRunCostMicros(run) ?? 0, 'monid_usage');
  }

  private async measureMonidAudio(job: MediaJob, evidence: Record<string, unknown>): Promise<MediaJob> {
    if (job.providerCostMicros !== null && job.providerCostMicros !== undefined) return job;
    let micros = Number.isSafeInteger(evidence.cost_micros) ? Number(evidence.cost_micros) : null;
    if (micros === null && job.providerRequestId) {
      const client = new MonidAudioClient(this.key(await this.jobCredentials(job, 'monid')));
      micros = monidRunCostMicros(await client.videoStatus(job.providerRequestId));
    }
    if (micros === null) throw new Error('Completed speech cost is not available yet');
    const route = monidAudioRoute(job.model);
    const request = (await this.jobs.readWork(job)).request;
    const units = route.unit === 'song' ? 1 : route.unit === 'second'
      ? Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units ?? route.maxInputSeconds ?? 300)
      : monidTextUnits(route, String(request.input ?? ''));
    if (micros > Math.ceil(route.maxMicrosPerUnit * Math.max(1, units))) {
      this.logger.warn(`media_cost_over_cap jobId=${job.jobId} provider=monid costMicros=${micros}`);
    }
    return this.jobs.measure(job, micros, 'monid_usage');
  }

  /** The audio link is short-lived, so the run is read again and the sound stored right after it finishes. */
  private async persistMonidAudio(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    if (job.assetState === 'ready') return job;
    const route = monidAudioRoute(request.model ?? job.model);
    const client = new MonidAudioClient(this.key(await this.jobCredentials(job, 'monid')));
    const content = await client.audioContent(route, await client.videoStatus(job.providerRequestId!));
    const format = content.mimeType === 'audio/wav' ? 'wav' : 'mp3';
    const directory = await mkdtemp(join(tmpdir(), 'jovita-monid-audio-'));
    try {
      const response = new Response(Uint8Array.from(content.bytes), { headers: { 'content-type': content.mimeType, 'content-length': String(content.bytes.length) } });
      const staged = await stageProviderMedia(response, join(directory, `voice.${format}`), 'audio');
      const prepared = await this.processing.prepare({ path: staged.path, kind: 'audio', directory });
      const asset = await this.persistPrepared(job, { ...staged, fileName: `voice.${format}`, kind: 'audio' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  /**
   * Lip-sync for dubbing on Runware, on the developer's own Runware key: the real clip plus a new voice track, and only
   * the mouth is redrawn. The voice is converted to MP3 and stored privately; both go as short-lived links. Runware bills
   * the seconds of video it returns, which is at most the clip's length, so the clip must fit the approved seconds.
   */
  private async dispatchRunwareLipsync(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const route = runwareLipsyncRoute(request.model);
    if (typeof request.source_video_attachment_id !== 'string') throw new MediaRouteCompatibilityError('LIPSYNC_VIDEO_REQUIRED', 'Lip-sync needs the video of the person speaking');
    if (typeof request.source_audio_attachment_id !== 'string') throw new MediaRouteCompatibilityError('LIPSYNC_VOICE_REQUIRED', 'Lip-sync needs the new voice track');
    if (request.video_workflow !== undefined || request.first_frame_attachment_id !== undefined || request.last_frame_attachment_id !== undefined
      || request.source_image_attachment_id !== undefined || request.reference_attachment_ids !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Lip-sync takes one video and one voice track');
    }
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const video = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
    const voice = await this.sources.resolve(job.ownerId, request.source_audio_attachment_id, 'audio');
    if (Number(video.size) > 100 * 1024 * 1024) throw new MediaRouteCompatibilityError('VIDEO_TOO_LARGE', 'The video is larger than 100 MB');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-lipsync-'));
    let task: Record<string, unknown>;
    const taskUUID = RunwareClient.newTaskId();
    try {
      const videoPath = join(directory, 'lipsync-video');
      const voicePath = join(directory, 'lipsync-voice');
      await this.sources.downloadTo(video, videoPath);
      await this.sources.downloadTo(voice, voicePath);
      const videoProbe = await this.processing.probe(videoPath, 'video');
      const voiceProbe = await this.processing.probe(voicePath, 'audio');
      const seconds = Math.ceil(videoProbe.durationMs / 1000);
      if (!Number.isFinite(seconds) || seconds < 1) throw new MediaRouteCompatibilityError('LIPSYNC_VIDEO_INVALID', 'The video length is unknown');
      if (seconds > route.maxSeconds) throw new MediaRouteCompatibilityError('VIDEO_TOO_LONG', `This lip-sync model takes up to ${route.maxSeconds} seconds of video`);
      if (voiceProbe.durationMs > 300_000) throw new MediaRouteCompatibilityError('VOICE_TOO_LONG', 'The voice track is longer than 5 minutes');
      const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
      if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
        throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The video is longer than the approved seconds');
      }
      const mp3 = await this.processing.drivingVoice(voicePath, directory, 0);
      const stored = await this.uploads.storeWorkerOutput(job.ownerId, { ...mp3, kind: 'audio', sourceKey: `${job.jobId}:lipsync-voice` });
      const sent = await this.sources.resolve(job.ownerId, String(stored.attachmentId), 'audio');
      try {
        task = runwareLipsyncTask(route, { taskUUID, videoUrl: video.url, audioUrl: sent.url, syncMode: request.sync_mode, temperature: request.expressiveness });
      } catch (error) { throw new MediaRouteCompatibilityError('LIPSYNC_SETTINGS_INVALID', error instanceof Error ? error.message : 'Invalid lip-sync settings'); }
    } finally { await rm(directory, { recursive: true, force: true }); }
    job = await this.jobs.transition(job, 'dispatching');
    await client.submit(task);
    return this.jobs.transition(job, 'running', taskUUID);
  }

  /**
   * Background removal of one clip on Runware (Bria Video Background Removal), on the developer's own key. The clip goes
   * as a short-lived link; the result is a WebM with an alpha channel. Runware bills the seconds of the clip.
   */
  private async dispatchRunwareBackground(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const route = runwareBackgroundVideoRoute(request.model);
    if (typeof request.source_video_attachment_id !== 'string') throw new MediaRouteCompatibilityError('BACKGROUND_VIDEO_REQUIRED', 'Background removal needs a video');
    if (request.source_audio_attachment_id !== undefined || request.video_workflow !== undefined || request.first_frame_attachment_id !== undefined
      || request.last_frame_attachment_id !== undefined || request.source_image_attachment_id !== undefined
      || request.reference_attachment_ids !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Background removal takes one video');
    }
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const video = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
    if (Number(video.size) > 100 * 1024 * 1024) throw new MediaRouteCompatibilityError('VIDEO_TOO_LARGE', 'The video is larger than 100 MB');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-background-'));
    const taskUUID = RunwareClient.newTaskId();
    let task: Record<string, unknown>;
    try {
      const videoPath = join(directory, 'background-video');
      await this.sources.downloadTo(video, videoPath);
      const probe = await this.processing.probe(videoPath, 'video');
      const seconds = Math.ceil(probe.durationMs / 1000);
      if (!Number.isFinite(seconds) || seconds < 1) throw new MediaRouteCompatibilityError('BACKGROUND_VIDEO_INVALID', 'The video length is unknown');
      if (seconds > route.maxSeconds) throw new MediaRouteCompatibilityError('VIDEO_TOO_LONG', `Background removal takes up to ${route.maxSeconds} seconds of video`);
      const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
      if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
        throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The video is longer than the approved seconds');
      }
      task = runwareBackgroundVideoTask(route, { taskUUID, videoUrl: video.url });
    } finally { await rm(directory, { recursive: true, force: true }); }
    job = await this.jobs.transition(job, 'dispatching');
    await client.submit(task);
    return this.jobs.transition(job, 'running', taskUUID);
  }

  /**
   * Upscaling one clip on Runware (Topaz Starlight or Proteus, Pruna P-Video Upscale), on the developer's own key
   * (Upscale, 9 Dec 2026). The clip goes as a short-lived link; the result keeps its length and frame rate, and its
   * short side becomes 1080 or 2160. Runware bills the seconds of the result.
   */
  private async dispatchRunwareUpscale(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const route = runwareUpscaleVideoRoute(request.model);
    const target = String(request.resolution ?? '');
    if (!route.maxSeconds[target]) throw new MediaRouteCompatibilityError('UPSCALE_TARGET_INVALID', 'Choose 1080p or 4K');
    if (typeof request.source_video_attachment_id !== 'string') throw new MediaRouteCompatibilityError('UPSCALE_VIDEO_REQUIRED', 'Upscale needs a video');
    if (request.source_audio_attachment_id !== undefined || request.video_workflow !== undefined || request.first_frame_attachment_id !== undefined
      || request.last_frame_attachment_id !== undefined || request.source_image_attachment_id !== undefined
      || request.reference_attachment_ids !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Upscale takes one video');
    }
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const video = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
    if (Number(video.size) > 250 * 1024 * 1024) throw new MediaRouteCompatibilityError('VIDEO_TOO_LARGE', 'The video is larger than 250 MB');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-upscale-'));
    const taskUUID = RunwareClient.newTaskId();
    let task: Record<string, unknown>;
    try {
      const videoPath = join(directory, 'upscale-video');
      await this.sources.downloadTo(video, videoPath);
      const probe = await this.processing.probe(videoPath, 'video');
      const seconds = Math.ceil(probe.durationMs / 1000);
      if (!Number.isFinite(seconds) || seconds < 1) throw new MediaRouteCompatibilityError('UPSCALE_VIDEO_INVALID', 'The video length is unknown');
      if (seconds > route.maxSeconds[target]!) throw new MediaRouteCompatibilityError('VIDEO_TOO_LONG', `Upscale takes up to ${route.maxSeconds[target]} seconds of video at this size`);
      const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
      if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
        throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The video is longer than the approved seconds');
      }
      try { task = runwareUpscaleVideoTask(route, { taskUUID, videoUrl: video.url, target, width: Number(probe.width), height: Number(probe.height) }); }
      catch (error) { throw new MediaRouteCompatibilityError('UPSCALE_SIZE_INVALID', error instanceof Error ? error.message : 'This clip cannot be upscaled to that size'); }
    } finally { await rm(directory, { recursive: true, force: true }); }
    job = await this.jobs.transition(job, 'dispatching');
    await client.submit(task);
    return this.jobs.transition(job, 'running', taskUUID);
  }

  /**
   * Making a video on Runware (Kling 4.5 Preview), on the developer's own Runware key: words alone, a start picture,
   * or a start and end picture. Pictures go as short-lived links. Sound is always on. Runware bills the seconds made;
   * the seconds must fit the route and the approved allowance. Polling, storing and measuring are the lip-sync ones.
   */
  private async dispatchRunwareVideo(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const route = runwareVideoRoute(request.model);
    if (request.video_workflow !== undefined || request.source_video_attachment_id !== undefined || request.source_audio_attachment_id !== undefined
      || request.reference_attachment_ids !== undefined || request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'This video route takes words, a start picture, or a start and end picture');
    }
    const firstId = request.first_frame_attachment_id ?? request.source_image_attachment_id;
    const lastId = request.last_frame_attachment_id;
    if (firstId !== undefined && typeof firstId !== 'string' || lastId !== undefined && typeof lastId !== 'string') {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Frame pictures must be saved pictures');
    }
    if (lastId !== undefined && firstId === undefined) throw new MediaRouteCompatibilityError('VIDEO_FRAME_REQUIRED', 'An end picture needs a start picture');
    const resolution = String(request.resolution ?? '');
    if (!Object.hasOwn(route.sizes, resolution)) throw new MediaRouteCompatibilityError('VIDEO_RESOLUTION_UNSUPPORTED', 'This video route makes 480p or 1080p videos');
    const ratio = typeof request.aspect_ratio === 'string' ? request.aspect_ratio : '16:9';
    if (firstId === undefined && !Object.hasOwn(route.sizes[resolution as RunwareVideoResolution], ratio)) {
      throw new MediaRouteCompatibilityError('VIDEO_ASPECT_RATIO_UNSUPPORTED', 'This video route makes 21:9, 16:9, 4:3, 1:1, 3:4 or 9:16 videos');
    }
    const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
    if (prompt.length > 5000 || (!prompt && firstId === undefined)) throw new MediaRouteCompatibilityError('VIDEO_PROMPT_INVALID', 'The video description must be 1-5000 characters');
    const seconds = Number(request.duration);
    if (!Number.isSafeInteger(seconds) || seconds < route.minSeconds || seconds > route.maxSeconds) {
      throw new MediaRouteCompatibilityError('VIDEO_DURATION_UNSUPPORTED', `This video route makes ${route.minSeconds}-${route.maxSeconds} second clips`);
    }
    const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
    if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
      throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The video is longer than the approved seconds');
    }
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const first = firstId !== undefined ? await this.sources.resolve(job.ownerId, String(firstId), 'image') : undefined;
    const last = lastId !== undefined ? await this.sources.resolve(job.ownerId, String(lastId), 'image') : undefined;
    const taskUUID = RunwareClient.newTaskId();
    let task: Record<string, unknown>;
    try {
      task = runwareVideoTask(route, { taskUUID, prompt, seconds, resolution: resolution as RunwareVideoResolution,
        ...(first ? { firstFrameUrl: first.url, ...(last ? { lastFrameUrl: last.url } : {}) } : { aspectRatio: ratio }) });
    } catch (error) { throw new MediaRouteCompatibilityError('VIDEO_REQUEST_INVALID', error instanceof Error ? error.message : 'Invalid video request'); }
    job = await this.jobs.transition(job, 'dispatching');
    await client.submit(task);
    return this.jobs.transition(job, 'running', taskUUID);
  }

  /**
   * One sound effect from words on Runware (Sound Effects tool), on the developer's own Runware key. The seconds must
   * fit the route and the approved allowance. Polling and measuring are the lip-sync ones.
   */
  private async dispatchRunwareSound(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const route = runwareSoundRoute(request.model);
    if (request.source_audio_attachment_id !== undefined || request.source_video_attachment_id !== undefined || request.voice !== undefined) {
      throw new MediaRouteCompatibilityError('SOUND_INPUT_UNSUPPORTED', 'A sound effect takes a description and a length only');
    }
    const seconds = Number(request.duration);
    const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
    if (job.toolJobId && (!Number.isFinite(units) || seconds > units)) {
      throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The sound is longer than the approved seconds');
    }
    const taskUUID = RunwareClient.newTaskId();
    let task: Record<string, unknown>;
    try { task = runwareSoundTask(route, { taskUUID, prompt: typeof request.prompt === 'string' ? request.prompt : '', seconds }); }
    catch (error) { throw new MediaRouteCompatibilityError('SOUND_INPUT_INVALID', error instanceof Error ? error.message : 'Invalid sound request'); }
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    job = await this.jobs.transition(job, 'dispatching');
    await client.submit(task);
    return this.jobs.transition(job, 'running', taskUUID);
  }

  /** The sound link is read again from the task (never stored) and the WAV stored right after it finishes. */
  private async persistRunwareSound(job: MediaJob): Promise<MediaJob> {
    if (job.assetState === 'ready') return job;
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const { state, item } = await client.status(job.providerRequestId!);
    if (state !== 'completed') throw new Error('Runware sound is not ready');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-sound-'));
    try {
      const staged = await stageProviderMedia(await client.audioContent(item), join(directory, 'sound.wav'), 'audio');
      const prepared = await this.processing.prepare({ path: staged.path, kind: 'audio', directory });
      const asset = await this.persistPrepared(job, { ...staged, fileName: 'sound.wav', kind: 'audio' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async pollRunwareLipsync(job: MediaJob): Promise<MediaJob> {
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const begun = await this.jobs.beginPoll(job); job = begun.job;
    const { state, item } = await client.status(job.providerRequestId!);
    if (state === 'running') return this.jobs.finishPoll(job);
    const evidence = runwareEvidence(state, item, job.providerRequestId!);
    if (state === 'completed') {
      job = await this.jobs.terminal(job, 'succeeded', evidence);
      return this.measureRunwareLipsync(job, evidence);
    }
    job = await this.jobs.terminal(job, 'failed', evidence, 'PROVIDER_FAILED');
    // Runware does not charge failed generations.
    return this.jobs.measure(job, runwareCostMicros(item) ?? 0, 'runware_usage');
  }

  private async measureRunwareLipsync(job: MediaJob, evidence: Record<string, unknown>): Promise<MediaJob> {
    if (job.providerCostMicros !== null && job.providerCostMicros !== undefined) return job;
    let micros = Number.isSafeInteger(evidence.cost_micros) ? Number(evidence.cost_micros) : null;
    if (micros === null && job.providerRequestId) {
      const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
      micros = runwareCostMicros((await client.status(job.providerRequestId)).item);
    }
    if (micros === null) throw new Error('Completed lip-sync cost is not available yet');
    const units = Number((job.pricingSnapshot.allowance as { units?: unknown } | undefined)?.units);
    const upscale = isRunwareUpscaleVideoModel(job.model);
    const made = isRunwareVideoModel(job.model);
    const route = upscale || made ? undefined : isRunwareSoundModel(job.model) ? runwareSoundRoute(job.model) : isRunwareBackgroundVideoModel(job.model) ? runwareBackgroundVideoRoute(job.model) : runwareLipsyncRoute(job.model);
    const cap = made
      ? runwareVideoCapMicros(runwareVideoRoute(job.model), String((await this.jobs.readWork(job)).request.resolution ?? '') === '1080p' ? '1080p' : '480p', Number.isFinite(units) ? units : runwareVideoRoute(job.model).maxSeconds)
      : upscale
      ? runwareUpscaleCapMicros(job.model, String((await this.jobs.readWork(job)).request.resolution ?? ''), Number.isFinite(units) ? units : 60)
      : route!.maxMicrosPerSecond * Math.max(1, Number.isFinite(units) ? units : route!.maxSeconds);
    if (micros > cap) {
      this.logger.warn(`media_cost_over_cap jobId=${job.jobId} provider=runware costMicros=${micros}`);
    }
    return this.jobs.measure(job, micros, 'runware_usage');
  }

  /** The video link is read again from the task (never stored) and the result stored right after it finishes. */
  private async persistRunwareLipsync(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const client = new RunwareClient(this.key(await this.jobCredentials(job, 'runware')));
    const { state, item } = await client.status(job.providerRequestId!);
    if (state !== 'completed') throw new Error('Runware lip-sync is not ready');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-lipsync-out-'));
    try {
      if (isRunwareUpscaleVideoModel(job.model)) {
        // Some upscalers return the picture only: the clip's own sound is put back, unchanged.
        const staged = await stageProviderMedia(await client.videoContent(item), join(directory, 'upscaled.mp4'), 'video');
        let original: { path: string; size: number; sha256: string } = staged;
        const result = await this.processing.probe(staged.path, 'video');
        if (!result.hasAudio && typeof request.source_video_attachment_id === 'string') {
          const source = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
          const sourcePath = join(directory, 'upscale-source');
          await this.sources.downloadTo(source, sourcePath);
          if ((await this.processing.probe(sourcePath, 'video')).hasAudio) {
            // A failed put-back keeps the silent picture rather than failing a paid result.
            original = await this.processing.preserveSourceAudio(staged.path, sourcePath, directory).catch(() => staged);
          }
        }
        const prepared = await this.processing.prepare({ path: original.path, kind: 'video', directory });
        const asset = await this.persistPrepared(job, { path: original.path, size: original.size, sha256: original.sha256, fileName: 'upscaled.mp4', mimeType: 'video/mp4', kind: 'video' }, prepared);
        return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
      }
      if (isRunwareBackgroundVideoModel(job.model)) {
        // The original WebM keeps its alpha channel; the stored playback copy is an ordinary MP4 for previews.
        const staged = await stageProviderMedia(await client.videoContent(item), join(directory, 'cutout.webm'), 'video');
        const prepared = await this.processing.prepare({ path: staged.path, kind: 'video', directory });
        const asset = await this.persistPrepared(job, { ...staged, fileName: 'cutout.webm', mimeType: 'video/webm', kind: 'video' }, prepared);
        return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
      }
      const staged = await stageProviderMedia(await client.videoContent(item), join(directory, 'video.mp4'), 'video');
      const prepared = await this.processing.prepare({ path: staged.path, kind: 'video', directory });
      if (!prepared.metadata.hasAudio) throw new MediaOutputValidationError('LIPSYNC_AUDIO_MISSING', 'The lip-synced video came back without the voice track');
      const asset = await this.persistPrepared(job, { ...staged, fileName: 'video.mp4', kind: 'video' }, prepared);
      void request;
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async pollMonidVideo(job: MediaJob): Promise<MediaJob> {
    const client = new MonidVideoClient(this.key(await this.jobCredentials(job, 'monid')));
    const begun = await this.jobs.beginPoll(job); job = begun.job;
    const run = await client.videoStatus(job.providerRequestId!);
    const state = monidVideoState(run);
    if (state === 'running') return this.jobs.finishPoll(job);
    const evidence = monidVideoEvidence(run);
    if (state === 'completed') {
      job = await this.jobs.terminal(job, 'succeeded', evidence);
      return this.measureMonidVideo(job, evidence);
    }
    job = await this.jobs.terminal(job, 'failed', evidence, 'PROVIDER_FAILED');
    // Monid bills only what the run reports; a failed run with no reported cost was not billed.
    return this.jobs.measure(job, monidRunCostMicros(run) ?? 0, 'monid_usage');
  }

  private async measureMonidVideo(job: MediaJob, evidence: Record<string, unknown>): Promise<MediaJob> {
    if (job.providerCostMicros !== null && job.providerCostMicros !== undefined) return job;
    let micros = Number.isSafeInteger(evidence.cost_micros) ? Number(evidence.cost_micros) : null;
    if (micros === null && job.providerRequestId) {
      const client = new MonidVideoClient(this.key(await this.jobCredentials(job, 'monid')));
      micros = monidRunCostMicros(await client.videoStatus(job.providerRequestId));
    }
    if (micros === null) throw new Error('Completed video cost is not available yet');
    const resolution = String((await this.jobs.readWork(job)).request.resolution ?? '');
    const cap = monidVideoRoute(job.model, resolution);
    if (micros > cap.resolution.maxMicrosPerSecond * cap.route.maxSeconds) {
      this.logger.warn(`media_cost_over_cap jobId=${job.jobId} provider=monid costMicros=${micros}`);
    }
    return this.jobs.measure(job, micros, 'monid_usage');
  }

  /** The video link lasts 24 h, so the result is fetched again from the run and stored right after it finishes. */
  private async persistMonidVideo(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const client = new MonidVideoClient(this.key(await this.jobCredentials(job, 'monid')));
    const run = await client.videoStatus(job.providerRequestId!);
    const directory = await mkdtemp(join(tmpdir(), 'jovita-monid-video-'));
    try {
      const staged = await stageProviderMedia(await client.videoContent(run), join(directory, 'video.mp4'), 'video');
      let expectedDuration: number | undefined;
      if (typeof request.source_audio_attachment_id === 'string') {
        const { route } = monidVideoRoute(String(request.model), String(request.resolution ?? ''));
        const voice = await this.sources.resolve(job.ownerId, request.source_audio_attachment_id, 'audio');
        const voicePath = join(directory, 'talking-source-audio');
        await this.sources.downloadTo(voice, voicePath);
        expectedDuration = monidTalkingSeconds(route, (await this.processing.probe(voicePath, 'audio')).durationMs);
      }
      const prepared = await this.processing.prepare({ path: staged.path, kind: 'video', directory,
        ...(expectedDuration !== undefined ? { expectedDurationSeconds: expectedDuration } : {}) });
      if (TALKING_VIDEO_MODELS.has(String(request.model)) && !prepared.metadata.hasAudio) {
        throw new MediaOutputValidationError('TALKING_AUDIO_MISSING', 'The talking video came back without the voice track');
      }
      const asset = await this.persistPrepared(job, { ...staged, fileName: 'video.mp4', kind: 'video' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  /**
   * Seedance 2.5 Uncensored on Wiro, on the developer's own Wiro connection. Owned files become short-lived links and
   * the request takes the same preparation as OpenRouter video (an approved Remix workflow included), then is mapped to
   * Wiro's fields. Wiro bills from tokens after the run; its real charge is recorded when the run ends.
   */
  private async dispatchWiroVideo(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    try { wiroVideoRoute(String(request.model), String(request.resolution ?? '')); }
    catch { throw new MediaRouteCompatibilityError('VIDEO_ROUTE_UNAVAILABLE', 'Selected video route is currently unavailable'); }
    // A tool's single picture (source_image_attachment_id) is sent as a reference picture: Flash's inputImage, or
    // Seedance 2.5's inputImageReference. Keyframes are a Runway feature Wiro does not have.
    if (request.keyframe_attachment_ids !== undefined) {
      throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'This video route takes frames, reference pictures, videos and audio only');
    }
    const client = await this.wiroClient(job);
    const prepared = this.withoutInternal(await this.materializeVideoRequest(job, request));
    let wiroRequest: ReturnType<typeof wiroRequestFromPayload>;
    try { wiroRequest = wiroRequestFromPayload(prepared); wiroVideoInput(wiroRequest); }
    catch (error) { throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', error instanceof Error ? error.message : 'Unsupported Wiro request'); }
    job = await this.jobs.transition(job, 'dispatching');
    const receipt = await client.submitVideo(wiroRequest);
    return this.jobs.transition(job, 'running', receipt.taskId);
  }

  private async wiroClient(job: MediaJob): Promise<WiroVideoClient> {
    let apiKey: string;
    try { apiKey = wiroCredentials(await this.jobCredentials(job, 'wiro')).apiKey; }
    catch { throw new Error('Provider credential missing'); }
    return new WiroVideoClient(apiKey);
  }

  private async pollWiroVideo(job: MediaJob): Promise<MediaJob> {
    const client = await this.wiroClient(job);
    const begun = await this.jobs.beginPoll(job); job = begun.job;
    let task = await client.videoStatus(job.providerRequestId!);
    // Wiro bills only finished tasks, so a buyer's cancel stops the task instead of paying for it.
    if (job.cancellationRequested && wiroVideoState(task) === 'running') {
      await client.kill(job.providerRequestId!).catch(() => undefined);
      task = await client.videoStatus(job.providerRequestId!);
    }
    const state = wiroVideoState(task);
    if (state === 'running') return this.jobs.finishPoll(job);
    const evidence = wiroVideoEvidence(task);
    if (state === 'completed') {
      job = await this.jobs.terminal(job, 'succeeded', evidence);
      return this.measureWiroVideo(job, evidence);
    }
    job = await this.jobs.terminal(job, job.cancellationRequested ? 'cancelled' : 'failed', evidence, job.cancellationRequested ? undefined : 'PROVIDER_FAILED');
    // Failed and cancelled tasks are not billed; Wiro reports them as 0.
    return this.jobs.measure(job, wiroChargedMicros(task) ?? 0, 'wiro_usage');
  }

  /** Wiro records the charge a few seconds after the end; until then the job waits and is measured on a later pass. */
  private async measureWiroVideo(job: MediaJob, evidence: Record<string, unknown>): Promise<MediaJob> {
    if (job.providerCostMicros !== null && job.providerCostMicros !== undefined) return job;
    let micros = Number.isSafeInteger(evidence.cost_micros) ? Number(evidence.cost_micros) : null;
    if (micros === null && job.providerRequestId) micros = wiroChargedMicros(await (await this.wiroClient(job)).videoStatus(job.providerRequestId));
    if (micros === null) throw new Error('Completed video cost is not available yet');
    const request = (await this.jobs.readWork(job)).request;
    const { route, maxMicrosPerSecond } = wiroVideoRoute(job.model, String(request.resolution ?? ''));
    const workflow = approvedVideoWorkflow(request);
    const seconds = Number(request.duration) > 0 ? Number(request.duration) : route.maxSeconds;
    const cap = wiroCostCapMicros(maxMicrosPerSecond, seconds, workflow ? workflow.source.durationMs / 1000 : 0);
    if (micros > cap) this.logger.warn(`media_cost_over_cap jobId=${job.jobId} provider=wiro costMicros=${micros} capMicros=${cap}`);
    return this.jobs.measure(job, micros, 'wiro_usage');
  }

  private async poll(job: MediaJob): Promise<MediaJob> {
    if (job.provider === 'monid' && job.providerRequestId) return this.isMonidAudio(job) ? this.pollMonidAudio(job) : this.pollMonidVideo(job);
    if (job.provider === 'wiro' && job.providerRequestId) return this.pollWiroVideo(job);
    if (job.provider === 'runware' && job.providerRequestId) return this.pollRunwareLipsync(job);
    if (job.provider !== 'openrouter' || !job.providerRequestId) return job;
    const config = await this.jobCredentials(job, 'openrouter');
    const client = new OpenRouterMediaClient(this.key(config));
    const begun = await this.jobs.beginPoll(job); job = begun.job;
    const status = await client.videoStatus(job.providerRequestId);
    if (status.status === 'completed') {
      job = await this.jobs.terminal(job, 'succeeded', status);
      return this.measureCompletedVideo(job, status, client);
    }
    if (['failed', 'cancelled', 'expired'].includes(String(status.status))) {
      const state = status.status === 'cancelled' ? 'cancelled' : 'failed';
      job = await this.jobs.terminal(job, state, status);
      const micros = openRouterMediaCost(status);
      if (micros !== null) job = await this.jobs.measure(job, micros, 'openrouter_usage');
      return job;
    }
    return this.jobs.finishPoll(job);
  }

  private async persist(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    if (job.assetState === 'ready') return job;
    if (job.provider === 'monid' && job.providerRequestId) return this.persistMonidVideo(job, request);
    if (job.provider === 'runware' && job.providerRequestId) return this.persistRunwareLipsync(job, request);
    if (!['openrouter', 'wiro'].includes(job.provider) || !job.providerRequestId) throw new Error('Completed provider result is not downloadable');
    const providerRequestId = job.providerRequestId;
    // Wiro's output link is read again from the task (never stored) and must be on Wiro's own storage.
    const content = job.provider === 'wiro'
      ? async () => { const wiro = await this.wiroClient(job); return wiro.videoContent(await wiro.videoStatus(providerRequestId)); }
      : async () => new OpenRouterMediaClient(this.key(await this.jobCredentials(job, 'openrouter'))).videoContent(providerRequestId);
    const directory = await mkdtemp(join(tmpdir(), 'jovita-media-'));
    try {
      const staged = await stageProviderMedia(await content(), join(directory, 'video.mp4'), 'video');
      if (request.model === 'bytedance/seedance-2.5' && !request.video_workflow && typeof request.source_video_attachment_id === 'string') {
        const source = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
        const sourcePath = join(directory, 'source-video');
        await this.sources.downloadTo(source, sourcePath);
        const continuationPrepared = await this.processing.prepare({ path: staged.path, kind: 'video', directory,
          expectedDurationSeconds: Number(request.duration) });
        const continuationPath = continuationPrepared.originalIsPlayback ? staged.path : continuationPrepared.playback!.path;
        await this.uploads.storeWorkerOutput(job.ownerId, {
          ...(continuationPrepared.originalIsPlayback ? { ...staged, fileName: 'continuation.mp4', kind: 'video' as const } : continuationPrepared.playback!),
          sourceKey: `${job.jobId}:continuation`,
        });
        const joined = await this.processing.appendVideos(sourcePath, continuationPath, directory);
        const prepared = await this.processing.prepare({ path: joined.file.path, kind: 'video', directory,
          expectedDurationSeconds: (joined.originalDurationMs + joined.continuationDurationMs) / 1000 });
        const asset = await this.persistPrepared(job, { ...joined.file, kind: 'video' }, prepared);
        return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
      }
      let expectedDuration: number | undefined;
      let expectedDimensions: { width?: number; height?: number } | undefined;
      // A Remix shows the size that came back; only plain edits promise the source canvas.
      if (request.model === 'runway/aleph-2' && !request.video_workflow && typeof request.source_video_attachment_id === 'string') {
        const source = await this.sources.resolve(job.ownerId, request.source_video_attachment_id, 'video');
        const sourcePath = join(directory, 'remix-source-video');
        await this.sources.downloadTo(source, sourcePath);
        const sourceProbe = await this.processing.probe(sourcePath, 'video');
        expectedDuration = sourceProbe.durationMs / 1000;
        expectedDimensions = { width: sourceProbe.width, height: sourceProbe.height };
      } else if (TALKING_VIDEO_MODELS.has(String(request.model)) && typeof request.source_audio_attachment_id === 'string') {
        const source = await this.sources.resolve(job.ownerId, request.source_audio_attachment_id, 'audio');
        const sourcePath = join(directory, 'lip-sync-source-audio');
        await this.sources.downloadTo(source, sourcePath);
        expectedDuration = (await this.processing.probe(sourcePath, 'audio')).durationMs / 1000;
      } else if (request.duration !== undefined && !happyWanSourceTask(request)) {
        // A HappyWan edit follows its clip, and an extend may return the clip with the new part; the tool trims it.
        expectedDuration = Number(request.duration);
      }
      let output = request.model === 'minimax/hailuo-3-max' && request.generate_audio === false
        ? await this.processing.stripVideoAudio(staged.path, directory) : staged;
      const workflow = approvedVideoWorkflow(request);
      if (workflow) {
        // Retain the provider success even if local processing/delivery needs recovery.
        await this.uploads.storeWorkerOutput(job.ownerId, { ...staged, fileName: 'provider-original.mp4', kind: 'video', sourceKey: `${job.jobId}:provider-original` });
        const source = await this.sources.resolve(job.ownerId, workflow.source.attachmentId, 'video');
        const sourcePath = join(directory, 'remix-audio-source');
        await this.sources.downloadTo(source, sourcePath);
        let lengthMs: number | undefined;
        // Models make whole seconds. The extra end of a result is cut; a result that misses part of the clip is not stretched.
        let fitted = await this.processing.fitToLength(staged.path, workflow.source.durationMs, directory);
        if (!fitted) {
          // A result that stops up to a second early is kept at its own length (the sound is cut to match), not refunded.
          lengthMs = await this.processing.shortResultLength(staged.path, workflow.source.durationMs);
          if (lengthMs !== undefined) fitted = staged.path;
        }
        if (!fitted) throw new MediaOutputValidationError('REMIX_TIMING_CHANGED', 'The result changed the source timing. The original provider result was retained for review.');
        expectedDuration = (lengthMs ?? workflow.source.durationMs) / 1000;
        output = workflow.preserveAudio
          ? await this.processing.preserveSourceAudio(fitted, sourcePath, directory, lengthMs)
          : await this.processing.stripVideoAudio(fitted, directory);
      }
      const prepared = await this.processing.prepare({ path: output.path, kind: 'video', directory,
        ...(expectedDuration !== undefined ? { expectedDurationSeconds: expectedDuration } : {}) });
      if (request.model === 'minimax/hailuo-3-max' && request.generate_audio === true && !prepared.metadata.hasAudio) {
        throw new MediaOutputValidationError('H3_AUDIO_MISSING', 'H3 Max returned a video without the requested audio track');
      }
      if (expectedDimensions && (prepared.metadata.width !== expectedDimensions.width
        || prepared.metadata.height !== expectedDimensions.height)) {
        throw new Error('Video remix changed the source canvas unexpectedly');
      }
      const asset = await this.persistPrepared(job, { ...output,
        fileName: output.mimeType === 'video/webm' ? 'video.webm' : 'video.mp4', kind: 'video' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  /**
   * Some models report a failure without its cost. The generation record has it, so the user's hold is released
   * now instead of at the retry limit. A run that OpenRouter reports as failed and still has no billing record for
   * two minutes later was not billed. Any other problem with the lookup leaves the job waiting as before.
   */
  private async measureFailedVideo(job: MediaJob, evidence: Record<string, unknown> | undefined): Promise<MediaJob> {
    if (job.provider !== 'openrouter' || (job.providerCostMicros !== null && job.providerCostMicros !== undefined)) return job;
    const generationId = typeof evidence?.generation_id === 'string' ? evidence.generation_id.trim() : '';
    if (!generationId) return job;
    let micros: number | null = null;
    try {
      const config = await this.jobCredentials(job, 'openrouter');
      micros = await new OpenRouterMediaClient(this.key(config)).generationCost(generationId);
    } catch (error) {
      const status = error instanceof MediaProviderRejection ? error.status : undefined;
      this.logger.warn(`media_failed_cost_unavailable jobId=${job.jobId} status=${status ?? 'none'}`);
      if (status !== 404 || job.providerState !== 'failed' || evidence?.status !== 'failed') return job;
      const first = this.unbilledSince.get(job.jobId) ?? Date.now();
      this.unbilledSince.set(job.jobId, first);
      if (Date.now() - first < 120_000) return job;
      micros = 0;
    }
    if (micros === null) return job;
    this.unbilledSince.delete(job.jobId);
    return this.jobs.measure(job, micros, 'openrouter_usage');
  }

  private async measureCompletedVideo(
    job: MediaJob,
    evidence: Record<string, unknown> | undefined,
    existingClient?: OpenRouterMediaClient,
  ): Promise<MediaJob> {
    if (job.providerCostMicros !== null && job.providerCostMicros !== undefined) return job;
    const terminal = evidence ?? {};
    if (job.provider === 'monid') return this.measureMonidVideo(job, terminal);
    if (job.provider === 'wiro') return this.measureWiroVideo(job, terminal);
    if (job.provider === 'runware') return this.measureRunwareLipsync(job, terminal);
    let micros = openRouterMediaCost(terminal);
    if (micros === null) {
      const generationId = typeof terminal.generation_id === 'string' ? terminal.generation_id.trim() : '';
      if (!generationId) throw new Error('Completed video response has no cost or generation identity');
      let client = existingClient;
      if (!client) {
        const config = await this.jobCredentials(job, 'openrouter');
        client = new OpenRouterMediaClient(this.key(config));
      }
      micros = await client.generationCost(generationId);
    }
    if (micros === null) throw new Error('Completed video cost is not available yet');
    return this.jobs.measure(job, micros, 'openrouter_usage');
  }

  private async recoverSynchronousPersistence(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    if ((job.assetState === 'ready' && job.providerCostMicros !== null)
      || (job.assetState === 'failed' && job.failureCode !== 'PROVIDER_RESULT_PERSISTENCE_LOST')) return job;
    if (job.toolJobId && request.kind === 'transcript') {
      const work = await this.jobs.readWork(job);
      if (!work.result) throw new Error('Transcript recovery evidence is missing');
      if (job.providerCostMicros === null) {
        const config = await this.jobCredentials(job, 'openrouter');
        const micros = openRouterMediaCost(work.result) ?? (job.providerRequestId ? await new OpenRouterMediaClient(this.key(config)).generationCost(job.providerRequestId) : null);
        if (micros === null) return this.jobs.release(job, 30000);
        job = await this.jobs.measure(job, micros, 'openrouter_usage');
      }
      return this.persistTranscript(job, work.result, String(request.output_format ?? 'txt'));
    }
    if (job.packId === 'voice-studio' && job.operationId === 'speak-auto'  && job.provider === 'elevenlabs') {
      const saved = await this.jobs.readAudioResult(job);
      if (saved) {
        if (job.providerCostMicros === null) {
          const cost = this.qualifiedSpeechCost(job, request);
          job = await this.jobs.measure(job, cost.micros, 'account_tariff', cost.version);
        }
        if (job.assetState === 'ready') return job;
        return this.persistSpeechAudio(job, saved.bytes);
      }
      if (job.providerCostMicros === null) {
        const cost = this.qualifiedSpeechCost(job, request);
        job = await this.jobs.measure(job, cost.micros, 'account_tariff', cost.version);
      }
      return this.jobs.assetFailed(job, 'PROVIDER_RESULT_PERSISTENCE_LOST');
    }
    if (this.isRecoverableOpenRouterAudio(job)) {
      const saved = await this.jobs.readAudioResult(job);
      if (saved) {
        // The saved audio goes to the tool first; the cost lookup only gates settlement, never delivery.
        if (job.assetState !== 'ready') {
          job = job.model.startsWith('google/lyria-3-')
            ? await this.persistLyriaAudio(job, request, saved.bytes, String(saved.evidence.audio_format))
            : await this.persistSpeechAudio(job, saved.bytes, saved.evidence.audio_format === 'wav' ? 'wav' : 'mp3');
        }
        if (job.providerCostMicros === null) {
          let micros = openRouterMediaCost(saved.evidence);
          if (micros === null && job.providerRequestId) {
            const config = await this.jobCredentials(job, 'openrouter');
            micros = await this.speechCostIfReady(new OpenRouterMediaClient(this.key(config)), job.providerRequestId);
          }
          if (micros !== null) job = await this.jobs.measure(job, micros, 'openrouter_usage');
        }
        return job;
      }
    }
    if (job.provider === 'elevenlabs' && ['generate', 'score-video'].includes(this.operation(job.operationId))) {
      const saved = await this.jobs.readAudioResult(job);
      if (saved) {
        if (job.assetState === 'ready') return job;
        const operation = this.operation(job.operationId);
        if (operation === 'generate') return this.persistElevenLabsAudio(job, request, saved.bytes, operation);
        const sourceId = request.source_video_attachment_id;
        if (typeof sourceId !== 'string') throw new ProviderOutcomeUnknownError('Video score source evidence is unavailable');
        const source = await this.sources.resolve(job.ownerId, sourceId, 'video');
        const directory = await mkdtemp(join(tmpdir(), 'jovita-eleven-recovery-'));
        try {
          const sourcePath = join(directory, 'source-video');
          await this.sources.downloadTo(source, sourcePath);
          return await this.persistElevenLabsAudio(job, request, saved.bytes, operation, sourcePath);
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
    }
    // Synchronous audio responses cannot be fetched a second time. If the
    // worker crashes after receiving bytes but before durable persistence,
    // preserve the known provider cost and settle cost-only; never repeat the
    // paid POST.
    if (job.provider === 'openrouter' && job.providerRequestId && job.providerCostMicros === null) {
      const config = await this.jobCredentials(job, 'openrouter');
      const micros = await new OpenRouterMediaClient(this.key(config)).generationCost(job.providerRequestId);
      if (micros === null) return this.jobs.release(job, 30_000);
      job = await this.jobs.measure(job, micros, 'openrouter_usage');
    }
    if (job.provider === 'elevenlabs' && job.providerCostMicros === null) {
      const operation = this.operation(job.operationId);
      let duration = Number(request.duration);
      if (operation === 'separate-stems' || operation === 'score-video') {
        const sourceId = request[operation === 'score-video' ? 'source_video_attachment_id' : 'source_audio_attachment_id'];
        if (typeof sourceId !== 'string') throw new ProviderOutcomeUnknownError('ElevenLabs source evidence is unavailable');
        const kind = operation === 'score-video' ? 'video' : 'audio';
        const source = await this.sources.resolve(job.ownerId, sourceId, kind);
        const directory = await mkdtemp(join(tmpdir(), 'jovita-eleven-recovery-'));
        try {
          const path = join(directory, 'source');
          await this.sources.downloadTo(source, path);
          duration = Math.max(1, Math.ceil((await this.processing.probe(path, kind)).durationMs / 1000));
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
      job = await this.jobs.measure(job, this.elevenLabsTariffMicros(job, duration, operation),
        'account_tariff', this.tariffVersion(job, operation), duration);
    }
    return this.jobs.assetFailed(job, 'PROVIDER_RESULT_PERSISTENCE_LOST');
  }

  /** OpenRouter's cost for a finished synchronous generation, or null while its record is not there yet (404). */
  private async speechCostIfReady(client: OpenRouterMediaClient, generationId: string): Promise<number | null> {
    try { return await client.generationCost(generationId); }
    catch (error) {
      if (error instanceof MediaProviderRejection && error.status === 404) return null;
      throw error;
    }
  }

  private isRecoverableOpenRouterAudio(job: MediaJob): boolean {
    return job.provider === 'openrouter'
      && (job.model.startsWith('google/lyria-3-') || this.isSpeechModel(job.model));
  }

  private isRecoverableSynchronousAudio(job: MediaJob): boolean {
    return this.isRecoverableOpenRouterAudio(job)
      || (job.provider === 'elevenlabs' && job.packId === 'voice-studio' && job.operationId === 'speak-auto')
      || (job.provider === 'elevenlabs' && ['generate', 'score-video'].includes(this.operation(job.operationId)));
  }

  private savedAudioResultId(evidence: Record<string, unknown>): string | undefined {
    const value = evidence.generation_id ?? evidence.provider_request_id ?? evidence.id;
    return typeof value === 'string' && value.trim() ? value : undefined;
  }

  private async persistSpeechAudio(job: MediaJob, bytes: Buffer, format: 'mp3' | 'wav' = 'mp3'): Promise<MediaJob> {
    const directory = await mkdtemp(join(tmpdir(), 'jovita-voice-'));
    try {
      const response = new Response(Uint8Array.from(bytes), {
        headers: { 'content-type': format === 'wav' ? 'audio/wav' : 'audio/mpeg', 'content-length': String(bytes.length) },
      });
      const staged = await stageProviderMedia(response, join(directory, `voice.${format}`), 'audio');
      const prepared = await this.processing.prepare({ path: staged.path, kind: 'audio', directory });
      const asset = await this.persistPrepared(job, { ...staged, fileName: `voice.${format}`, kind: 'audio' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async persistElevenLabsAudio(
    job: MediaJob,
    request: Record<string, unknown>,
    bytes: Buffer,
    operation: string,
    sourcePath?: string,
  ): Promise<MediaJob> {
    const directory = await mkdtemp(join(tmpdir(), 'jovita-eleven-audio-'));
    try {
      const response = new Response(Uint8Array.from(bytes), {
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(bytes.length) },
      });
      const staged = await stageProviderMedia(response, join(directory, 'music.mp3'), 'audio');
      const expectedDuration = operation === 'score-video'
        ? (sourcePath ? (await this.processing.probe(sourcePath, 'video')).durationMs / 1000 : Number(request.duration))
        : Number(request.duration);
      const prepared = await this.processing.prepare({
        path: staged.path,
        kind: 'audio',
        directory,
        expectedDurationSeconds: expectedDuration,
      });
      const verifiedSeconds = Math.max(1, Math.ceil(prepared.metadata.durationMs / 1000));
      if (job.providerCostMicros === null) {
        job = await this.jobs.measure(
          job,
          this.elevenLabsTariffMicros(job, verifiedSeconds, operation),
          'account_tariff',
          this.tariffVersion(job, operation),
          verifiedSeconds,
        );
      }
      const asset = await this.persistPrepared(job, { ...staged, fileName: 'music.mp3', kind: 'audio' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async dispatchTranscription(job: MediaJob, request: Record<string, unknown>, client: OpenRouterMediaClient): Promise<MediaJob> {
    const generated = await client.transcribe(this.withoutInternal(request));
    job = await this.jobs.transition(job, 'running', generated.generationId ?? undefined);
    job = await this.jobs.terminal(job, 'succeeded', generated.body);
    const micros = openRouterMediaCost(generated.body)
      ?? (generated.generationId ? await client.generationCost(generated.generationId) : null);
    if (micros !== null) {
      const usageSeconds = Math.max(1, Math.ceil(Number((generated.body.usage as Record<string, unknown> | undefined)?.seconds ?? generated.body.duration ?? 1)));
      job = await this.jobs.measure(job, micros, 'openrouter_usage', undefined, usageSeconds);
    }
    return this.persistTranscript(job, generated.body, String(request.transcript_output_format ?? 'txt'));
  }

  private async persistTranscript(job: MediaJob, body: Record<string, unknown>, outputFormat: string): Promise<MediaJob> {
    if (!['txt', 'json', 'vtt', 'srt'].includes(outputFormat)) throw new Error('Unsupported transcript format');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-transcript-'));
    try {
      const rendered = this.renderTranscript(body, outputFormat);
      const extension = outputFormat;
      const path = join(directory, `transcript.${extension}`);
      await writeFile(path, rendered, { flag: 'wx', mode: 0o600 });
      const details = await stat(path);
      const sha256 = createHash('sha256').update(rendered).digest('hex');
      const mimeType = outputFormat === 'json' ? 'application/json'
        : outputFormat === 'vtt' ? 'text/vtt'
          : outputFormat === 'srt' ? 'application/x-subrip' : 'text/plain';
      const asset = await this.uploads.storeWorkerOutput(job.ownerId, {
        path, fileName: `transcript.${extension}`, mimeType, kind: 'document', size: details.size, sha256,
        sourceKey: `${job.jobId}:transcript`,
      });
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async dispatchLyria(job: MediaJob, request: Record<string, unknown>, client: OpenRouterMediaClient): Promise<MediaJob> {
    const prompt = this.musicPrompt(request);
    const generated = await client.music({
      model: request.model,
      messages: [{ role: 'user', content: prompt }],
      modalities: ['text', 'audio'],
      audio: { format: 'pcm16' },
      stream: true,
      stream_options: { include_usage: true },
    });
    const resultId = generated.generationId ?? (typeof generated.body.id === 'string' ? generated.body.id : undefined);
    // Commit raw bytes BEFORE terminal state, validation, transcoding or attachment storage.
    const evidence = { ...generated.body, ...(resultId ? { id: resultId } : {}), audio_format: 'pcm16' };
    await this.jobs.saveAudioResult(job, generated.bytes, evidence);
    job = await this.jobs.transition(job, 'running', resultId);
    job = await this.jobs.terminal(job, 'succeeded', evidence);
    const micros = openRouterMediaCost(generated.body)
      ?? (resultId ? await client.generationCost(resultId) : null);
    if (micros !== null) job = await this.jobs.measure(job, micros, 'openrouter_usage');
    return this.persistLyriaAudio(job, request, generated.bytes, 'pcm16');
  }

  private async persistLyriaAudio(job: MediaJob, request: Record<string, unknown>, bytes: Buffer, format: string): Promise<MediaJob> {
    const audio = normalizeLyriaAudio(bytes, format);
    const directory = await mkdtemp(join(tmpdir(), 'jovita-music-'));
    try {
      const response = new Response(Uint8Array.from(audio.bytes), { headers: { 'content-type': audio.mimeType, 'content-length': String(audio.bytes.length) } });
      const staged = await stageProviderMedia(response, join(directory, audio.fileName), 'audio');
      const expected = Number(request.duration);
      const actual = await this.processing.probe(staged.path, 'audio');
      let output = { ...staged, fileName: audio.fileName, kind: 'audio' as const };
      let role = 'original';
      if (Number.isFinite(expected) && Math.abs(actual.durationMs / 1000 - expected) > Math.max(2, expected * 0.1)) {
        if (request.instrumental !== true || request.lyrics) {
          // Deterministic failure: keep the journal, settle cost-only, and do not process the same bytes forever.
          return this.jobs.assetFailed(job, 'MEDIA_DURATION_REQUIRES_EDIT');
        }
        // Keep the full provider original privately as well as in the recovery journal.
        await this.uploads.storeWorkerOutput(job.ownerId, { ...output, sourceKey: `${job.jobId}:provider-original` });
        if (actual.durationMs >= expected * 1000) {
          output = { ...await this.processing.instrumentalExcerpt(staged.path, directory, expected), kind: 'audio' };
          role = 'instrumental-excerpt-v1';
        } else if (request.loop_to_duration === true) {
          output = { ...await this.processing.loopInstrumentalToDuration(staged.path, directory, expected), kind: 'audio' };
          role = 'instrumental-loop-v1';
        } else {
          return this.jobs.assetFailed(job, 'MEDIA_DURATION_REQUIRES_EDIT');
        }
      }
      const prepared = await this.processing.prepare({ path: output.path, kind: 'audio', directory,
        expectedDurationSeconds: expected });
      const asset = await this.persistPrepared(job, output, prepared, role);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async materializeTranscriptionRequest(job: MediaJob, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sourceField = request.source_audio_attachment_id !== undefined ? 'source_audio_attachment_id' : 'source_video_attachment_id';
    const expected = sourceField === 'source_audio_attachment_id' ? 'audio' : 'video';
    const sourceId = request[sourceField];
    if (typeof sourceId !== 'string') throw new Error('Invalid transcription source');
    const source = await this.sources.resolve(job.ownerId, sourceId, expected, 'transcription');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-transcription-input-'));
    try {
      const inputPath = join(directory, expected === 'audio' ? 'source-audio' : 'source-video');
      const flacPath = join(directory, 'source.flac');
      await this.sources.downloadTo(source, inputPath);
      if (job.toolJobId) {
        const probe = await this.processing.probe(inputPath, expected, undefined, 30 * 60);
        const allowance = job.pricingSnapshot.allowance as { units?: number } | undefined;
        if (!allowance?.units || probe.durationMs > allowance.units * 60000) throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'Source media exceeds approved minutes');
      }
      const limit = 24 * 1024 * 1024;
      let audioPath = flacPath, audioFormat: 'flac' | 'mp3' = 'flac';
      let normalized = await this.processing.transcriptionInput(inputPath, flacPath);
      if (normalized.size > limit) {
        // About 11 minutes of speech fits as FLAC; longer sources go as 64 kbps MP3 (about 50 minutes fit).
        audioPath = join(directory, 'source.mp3'); audioFormat = 'mp3';
        normalized = await this.processing.transcriptionInput(inputPath, audioPath, 'mp3');
      }
      if (normalized.size > limit) throw new MediaRouteCompatibilityError('SOURCE_TOO_LONG', 'Normalized transcription input exceeds provider limits');
      const bytes = await readFile(audioPath);
      const timestamps = String(request.timestamps ?? 'segment');
      return {
        kind: 'transcript',
        route_id: request.route_id,
        model: request.model,
        input_audio: { data: bytes.toString('base64'), format: audioFormat },
        response_format: 'verbose_json',
        timestamp_granularities: timestamps === 'word' ? ['segment', 'word'] : timestamps === 'segment' ? ['segment'] : [],
        ...(String(request.model).startsWith('deepgram/') ? { provider: { options: { deepgram: {
          diarize: request.diarize === true, smart_format: true, punctuate: true, detect_language: request.language === undefined,
        } } } } : {}),
        ...(request.language ? { language: request.language } : {}),
        transcript_output_format: request.output_format,
      };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private jobCredentials(job: MediaJob, provider: string) {
    const creatorId = (job.pricingSnapshot as { credentialCreatorId?: unknown } | undefined)?.credentialCreatorId;
    if (job.toolJobId && typeof creatorId === 'string') return this.credentials.resolveCreator(job.environment, creatorId, provider);
    return job.toolJobId ? this.credentials.resolveEnvironment(job.environment, provider)
      : this.credentials.resolve(job.environment, job.packId, provider);
  }

  /**
   * The kind and the provider's own words travel with a failure, so the app can say why and Admin can show it.
   * Reading the reason must never stand between a failed job and its refund: any problem here is 'unknown'.
   */
  private failureOf(job: MediaJob): Promise<MediaFailure> {
    return (async () => this.jobs.failureDetails(job))().catch(() => ({ kind: 'unknown' as const }));
  }

  private failureFields(job: MediaJob, failure: MediaFailure): Record<string, unknown> {
    return { errorKind: failure.kind, provider: job.provider, model: job.model,
      // Whose provider account it was: a tool developer's own connection from Creator, or Jovita's own key.
      keyOwner: typeof (job.pricingSnapshot as { credentialCreatorId?: unknown } | undefined)?.credentialCreatorId === 'string' ? 'creator' : 'jovita',
      ...(failure.reason ? { errorReason: failure.reason } : {}), ...(failure.status ? { providerStatus: failure.status } : {}) };
  }

  /**
   * A provider that fails a video does not always say what it charged, and the broker asks for up to two minutes
   * before it takes the answer to be "nothing" (measureFailedVideo). Until 29 Dec 2026 the person waited through
   * that: a refusal 50 seconds in reached them at about three minutes. A failed creation is never charged to the
   * person, whatever it cost us, so their server is told at once, with the cost marked as still to come. The cost
   * check carries on and the usual settlement sends the real figure later. Told once; never blocks the job.
   */
  private async announceFailure(job: MediaJob): Promise<MediaJob> {
    if (!job.toolJobId || job.providerState !== 'failed' || job.failureAnnouncedAt) return job;
    try {
      const failure = await this.failureOf(job);
      await this.invocations.completeToolMedia({ jobId: job.toolJobId, ownerId: job.ownerId, environment: job.environment, mediaJobId: job.jobId, callId: job.callId,
        state: 'failed', attachmentIds: [], providerCostMicros: 0, costPending: true, errorCode: job.failureCode, ...this.failureFields(job, failure) });
      this.logger.warn(`media_failure_announced jobId=${job.jobId} provider=${job.provider} model=${job.model} code=${job.failureCode ?? 'none'} kind=${failure.kind} reason=${JSON.stringify(failure.reason ?? '')}`);
      return await this.jobs.failureAnnounced(job);
    } catch (error) {
      // The server was away or the job moved on: the next pass tries again, and the settlement tells it in any case.
      this.logger.warn(`media_failure_announce_failed jobId=${job.jobId} reason=${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
      return job;
    }
  }

  private async settle(job: MediaJob): Promise<void> {
    if (job.billingState === 'settled') return;
    if (job.providerCostMicros === null) {
      job = await this.announceFailure(job);
      await this.jobs.release(job, 30_000);
      return;
    }
    if (job.toolJobId) {
      if (job.providerState === 'succeeded' && !['ready', 'failed'].includes(job.assetState)) { await this.jobs.release(job, 10000); return; }
      const done = job.providerState === 'succeeded' && job.assetState === 'ready';
      const failure = done || job.providerState === 'cancelled' ? undefined : await this.failureOf(job);
      if (failure) this.logger.warn(`media_failure jobId=${job.jobId} provider=${job.provider} model=${job.model} code=${job.failureCode ?? 'none'} kind=${failure.kind} status=${failure.status ?? 'none'} reason=${JSON.stringify(failure.reason ?? '')}`);
      await this.invocations.completeToolMedia({ jobId: job.toolJobId, ownerId: job.ownerId, environment: job.environment, mediaJobId: job.jobId, callId: job.callId,
        state: done ? 'done' : 'failed', attachmentIds: job.assetIds, providerCostMicros: job.providerCostMicros, errorCode: job.failureCode,
        ...(failure ? this.failureFields(job, failure) : {}) });
      if (job.assetState === 'ready' && job.deliveryState !== 'delivered') job = await this.jobs.delivered(job);
      job = await this.jobs.settled(job, `tool:${job.toolJobId}:${job.jobId}`);
      await this.jobs.release(job).catch(() => undefined);
      return;
    }
    if (job.providerState === 'succeeded' && job.assetState === 'ready' && job.deliveryState === 'pending') {
      if (!job.deliveryDeadlineAt || job.deliveryDeadlineAt.getTime() > Date.now()) {
        await this.jobs.waitForDelivery(job);
        return;
      }
      job = await this.jobs.deliveryFailed(job);
    }
    const delivered = job.providerState === 'succeeded' && job.assetState === 'ready' && job.deliveryState === 'delivered';
    await this.invocations.settleDeferredCall({ invocationId: job.invocationId, callId: job.callId, jobId: job.jobId,
      providerOutcome: job.providerState === 'succeeded' ? 'succeeded' : 'failed', deliveryStatus: delivered ? 'acknowledged' : job.providerState === 'succeeded' ? 'failed' : 'not_required',
      providerCostMicros: job.providerCostMicros, quantity: delivered ? Number(job.billableQuantity ?? 1) : 0, providerRequestId: job.providerRequestId,
      costSource: job.costSource === 'account_tariff' ? 'account_tariff' : 'provider_usage',
      tariffVersion: job.tariffVersion,
      billableQuantity: job.billableQuantity,
      billableUnit: job.billableUnit,
      executionOutcome: delivered ? 'succeeded' : job.providerState === 'cancelled' ? 'cancelled' : 'failed' });
    job = await this.jobs.settled(job, `miniapp:${job.invocationId}:media:${job.jobId}`);
    await this.jobs.release(job).catch(() => undefined);
  }

  private async processDialogue(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    if (job.provider !== 'openrouter' || request.model !== 'fish-audio/s2.1-pro') throw new Error('Invalid dialogue route');
    const speakers = Array.isArray(request.speakers) ? request.speakers as Record<string, unknown>[] : [];
    const segments = Array.isArray(request.segments) ? request.segments as Record<string, unknown>[] : [];
    if (speakers.length < 2 || speakers.length > 4 || segments.length < 2 || segments.length > 40) throw new Error('Invalid dialogue plan');
    const voiceBySpeaker = new Map<string, string>();
    for (const speaker of speakers) {
      const id = String(speaker.id ?? '');
      const voice = String(speaker.voice ?? '');
      if (!id || !/^voice_[a-f0-9-]{36}$/i.test(voice) || voiceBySpeaker.has(id)) throw new Error('Invalid dialogue speaker');
      voiceBySpeaker.set(id, voice);
      // Resolve every reference before the first paid segment is dispatched.
      await this.voices.resolveForSynthesis(job.ownerId, voice);
    }
    const config = await this.jobCredentials(job, 'openrouter');
    const client = new OpenRouterMediaClient(this.key(config));
    if (!(await client.discover('speech')).some(model => model.id === request.model)
      || !(await client.modelEndpoints(String(request.model))).some(endpoint => endpoint.supports_voice_cloning === true)) {
      throw new Error('Dialogue voice-cloning route is currently unavailable');
    }
    if (job.providerState === 'queued') {
      job = await this.jobs.transition(job, 'dispatching');
      job = await this.jobs.transition(job, 'running');
    }
    if (job.providerState !== 'running') return job;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      const speakerId = String(segment.speaker_id ?? '');
      const voiceId = voiceBySpeaker.get(speakerId);
      const input = String(segment.text ?? '').trim();
      if (!voiceId || !input || input.length > 2_000 || Number(segment.index) !== index) throw new Error('Invalid dialogue segment');
      const stepId = `segment-${String(index).padStart(2, '0')}`;
      let step = await this.steps.ensure({
        jobId: job.jobId, stepId, ownerId: job.ownerId, type: 'speech-segment', provider: 'openrouter',
        operation: 'dialogue', routeId: String(request.route_id), request: { model: request.model, input, saved_voice_id: voiceId, response_format: 'mp3' },
      });
      if (step.state === 'dispatching') {
        await this.steps.unknown(step);
        throw new ProviderOutcomeUnknownError('A dialogue segment dispatch was interrupted and will not be repeated');
      }
      if (step.state === 'unknown') throw new ProviderOutcomeUnknownError('A dialogue segment has an unknown provider outcome');
      if (step.state === 'pending_provider' || step.state === 'provider_succeeded') {
        if (!step.providerRequestId) throw new ProviderOutcomeUnknownError('A dialogue segment result was lost without a provider identity');
        if (step.providerCostMicros === null || step.providerCostMicros === undefined) {
          const cost = await client.generationCost(step.providerRequestId);
          if (cost === null) throw new ProviderOutcomeUnknownError('Dialogue segment cost evidence is pending');
          step = await this.steps.recordCost(step, { providerCostMicros: cost, costSource: 'openrouter_usage' });
        }
        step = await this.steps.failed(step, { code: 'SYNCHRONOUS_RESULT_PERSISTENCE_LOST' });
      }
      if (step.state === 'failed' || step.state === 'cancelled') {
        const partial = await this.steps.aggregate(job.jobId);
        if (!partial.complete) throw new ProviderOutcomeUnknownError('Dialogue segment cost evidence is incomplete');
        job = await this.jobs.terminal(job, 'failed', { code: 'DIALOGUE_SEGMENT_FAILED', step_id: stepId });
        return this.jobs.measure(job, partial.providerCostMicros, 'openrouter_usage');
      }
      if (step.state === 'persisted') {
        if ((step.providerCostMicros === null || step.providerCostMicros === undefined) && step.providerRequestId) {
          const cost = await client.generationCost(step.providerRequestId);
          if (cost === null) throw new ProviderOutcomeUnknownError('Dialogue segment cost evidence is pending');
          await this.steps.recordCost(step, { providerCostMicros: cost, costSource: 'openrouter_usage' });
        }
        continue;
      }
      step = await this.steps.beginDispatch(step);
      let generated: Awaited<ReturnType<OpenRouterMediaClient['speech']>>;
      try {
        const payload = await this.materializeSpeechRequest(job, { model: request.model, input, saved_voice_id: voiceId, response_format: 'mp3' });
        generated = await client.speech(payload);
      } catch (error) {
        if (step.state === 'dispatching') await this.steps.unknown(step);
        if (error instanceof ProviderOutcomeUnknownError) throw error;
        throw new ProviderOutcomeUnknownError('Dialogue provider outcome lacks replay-safe evidence', error);
      }
      step = await this.steps.accepted(step, generated.generationId ?? undefined);
      const directory = await mkdtemp(join(tmpdir(), 'jovita-dialogue-segment-'));
      try {
        const staged = await stageProviderMedia(generated.response, join(directory, `${stepId}.mp3`), 'audio');
        step = await this.steps.providerSucceeded(step, { generation_id: generated.generationId, sha256: staged.sha256, size: staged.size });
        const cost = generated.generationId ? await client.generationCost(generated.generationId) : null;
        if (cost !== null) step = await this.steps.recordCost(step, { providerCostMicros: cost, costSource: 'openrouter_usage' });
        const asset = await this.uploads.storeWorkerOutput(job.ownerId, {
          ...staged, fileName: `${stepId}.mp3`, kind: 'audio', sourceKey: `${job.jobId}:${stepId}`,
        });
        await this.steps.persisted(step, [String(asset.attachmentId)], { sha256: staged.sha256 });
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    const aggregate = await this.steps.aggregate(job.jobId);
    if (!aggregate.complete || aggregate.assetIds.length !== segments.length) throw new ProviderOutcomeUnknownError('Dialogue segment settlement evidence is incomplete');
    job = await this.jobs.terminal(job, 'succeeded', { steps: segments.length, evidence: createHash('sha256').update(aggregate.assetIds.join('\0')).digest('hex') });
    job = await this.jobs.measure(job, aggregate.providerCostMicros, 'openrouter_usage');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-dialogue-'));
    try {
      const paths: string[] = [];
      for (let index = 0; index < aggregate.assetIds.length; index += 1) {
        const source = await this.sources.resolve(job.ownerId, aggregate.assetIds[index]!, 'audio');
        const path = join(directory, `segment-${String(index).padStart(2, '0')}.mp3`);
        await this.sources.downloadTo(source, path);
        paths.push(path);
      }
      const assembled = await this.processing.assembleDialogue(paths, directory);
      const prepared = await this.processing.prepare({ path: assembled.path, kind: 'audio', directory });
      const asset = await this.persistPrepared(job, { ...assembled, kind: 'audio' }, prepared);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async processElevenCompound(job: MediaJob, request: Record<string, unknown>): Promise<MediaJob> {
    const operation = this.operation(job.operationId);
    if (job.provider !== 'elevenlabs' || !['extend', 'remix', 'replace-section', 'insert-section'].includes(operation)) throw new Error('Invalid compound music route');
    const sourceId = request.source_audio_attachment_id;
    if (typeof sourceId !== 'string') throw new Error('Music editing requires private source audio');
    const source = await this.sources.resolve(job.ownerId, sourceId, 'audio');
    const config = await this.jobCredentials(job, 'elevenlabs');
    const client = new ElevenLabsMediaClient(this.key(config));
    const directory = await mkdtemp(join(tmpdir(), 'jovita-music-edit-'));
    try {
      const sourcePath = join(directory, 'source-audio');
      await this.sources.downloadTo(source, sourcePath);
      const sourceProbe = await this.processing.probe(sourcePath, 'audio');
      if (operation === 'replace-section' && (Number(request.end_ms) > sourceProbe.durationMs || Number(request.start_ms) >= Number(request.end_ms))) {
        throw new Error('Replacement section is outside the source song');
      }
      if (operation === 'insert-section' && (Number(request.insert_at_ms) > sourceProbe.durationMs || sourceProbe.durationMs + Number(request.duration) * 1000 > 600000)) {
        throw new Error('Insertion point or final song duration is invalid');
      }
      if (job.providerState === 'queued') {
        job = await this.jobs.transition(job, 'dispatching');
        job = await this.jobs.transition(job, 'running');
      }
      if (job.providerState !== 'running') return job;

      let upload = await this.steps.ensure({
        jobId: job.jobId, stepId: '01-upload', ownerId: job.ownerId, type: 'music-upload', provider: 'elevenlabs', operation,
        routeId: String(request.route_id), request: { source_sha256: source.sha256, source_size: source.size },
      });
      if (upload.state === 'dispatching' || upload.state === 'unknown') {
        if (upload.state === 'dispatching') await this.steps.unknown(upload);
        throw new ProviderOutcomeUnknownError('Music upload outcome is unknown and will not be repeated');
      }
      if (upload.state === 'queued') {
        upload = await this.steps.beginDispatch(upload);
        try {
          const receipt = await client.uploadMusic(sourcePath, source.mimeType);
          upload = await this.steps.accepted(upload, receipt.songId);
          upload = await this.steps.providerSucceeded(upload, { song_id: receipt.songId });
        } catch (error) {
          if (error instanceof ProviderOutcomeUnknownError) await this.steps.unknown(upload);
          throw error;
        }
      }
      if (['pending_provider', 'provider_succeeded'].includes(upload.state)) {
        if (!upload.providerRequestId) throw new ProviderOutcomeUnknownError('Stored music upload has no provider identity');
        const uploadSeconds = Math.max(1, Math.ceil(sourceProbe.durationMs / 1000));
        if (upload.providerCostMicros === null || upload.providerCostMicros === undefined) {
          upload = await this.steps.recordCost(upload, { providerCostMicros: this.elevenLabsTariffMicros(job, uploadSeconds, 'upload'), costSource: 'account_tariff', tariffVersion: this.tariffVersion(job, 'upload'), billableQuantity: uploadSeconds, billableUnit: 'second' });
        }
        upload = await this.steps.persisted(upload, [source.attachmentId], { song_id: upload.providerRequestId });
      }
      if (upload.state !== 'persisted' || !upload.providerRequestId) throw new Error('Music upload did not become reusable');

      const editRequest = { ...request, operation, source_duration_ms: sourceProbe.durationMs };
      let edit = await this.steps.ensure({
        jobId: job.jobId, stepId: '02-inpaint', ownerId: job.ownerId, type: 'music-inpainting', provider: 'elevenlabs', operation,
        routeId: String(request.route_id), request: editRequest,
      });
      if (edit.state === 'dispatching' || edit.state === 'unknown') {
        if (edit.state === 'dispatching') await this.steps.unknown(edit);
        throw new ProviderOutcomeUnknownError('Music edit outcome is unknown and will not be repeated');
      }
      if (edit.state === 'pending_provider' || edit.state === 'provider_succeeded') {
        const seconds = Math.max(1, Number(request.duration));
        if (edit.providerCostMicros === null || edit.providerCostMicros === undefined) {
          edit = await this.steps.recordCost(edit, { providerCostMicros: this.elevenLabsTariffMicros(job, seconds, operation), costSource: 'account_tariff', tariffVersion: this.tariffVersion(job, operation), billableQuantity: seconds, billableUnit: 'second' });
        }
        edit = await this.steps.failed(edit, { code: 'SYNCHRONOUS_RESULT_PERSISTENCE_LOST' });
      }
      if (edit.state === 'failed' || edit.state === 'cancelled') {
        const aggregate = await this.steps.aggregate(job.jobId);
        if (!aggregate.complete || !Number.isSafeInteger(aggregate.billableQuantity) || aggregate.billableQuantity < 1) throw new ProviderOutcomeUnknownError('Music edit settlement evidence is incomplete');
        job = await this.jobs.terminal(job, 'failed', { code: 'MUSIC_EDIT_RESULT_LOST' });
        return this.jobs.measure(job, aggregate.providerCostMicros, 'account_tariff', this.tariffVersion(job, operation), aggregate.billableQuantity);
      }
      if (edit.state === 'persisted') {
        const aggregate = await this.steps.aggregate(job.jobId);
        if (!aggregate.complete || edit.assetIds.length !== 1 || !Number.isSafeInteger(aggregate.billableQuantity) || aggregate.billableQuantity < 1) throw new ProviderOutcomeUnknownError('Music edit evidence is incomplete');
        job = await this.jobs.terminal(job, 'succeeded', { steps: 2, output: edit.assetIds[0] });
        job = await this.jobs.measure(job, aggregate.providerCostMicros, 'account_tariff', this.tariffVersion(job, operation), aggregate.billableQuantity);
        return this.jobs.assetsReady(job, edit.assetIds);
      }
      edit = await this.steps.beginDispatch(edit);
      let response: Response;
      try { response = await client.inpaint(upload.providerRequestId, editRequest); }
      catch (error) { if (error instanceof ProviderOutcomeUnknownError) await this.steps.unknown(edit); throw error; }
      edit = await this.steps.accepted(edit, response.headers.get('request-id') ?? undefined);
      const staged = await stageProviderMedia(response, join(directory, 'edited-music.mp3'), 'audio');
      edit = await this.steps.providerSucceeded(edit, { sha256: staged.sha256, size: staged.size });
      const expectedDuration = ['extend', 'insert-section'].includes(operation) ? sourceProbe.durationMs / 1000 + Number(request.duration) : operation === 'replace-section' ? sourceProbe.durationMs / 1000 : Number(request.duration);
      const prepared = await this.processing.prepare({ path: staged.path, kind: 'audio', directory, expectedDurationSeconds: expectedDuration });
      const billedSeconds = Math.max(1, Number(request.duration));
      edit = await this.steps.recordCost(edit, { providerCostMicros: this.elevenLabsTariffMicros(job, billedSeconds, operation), costSource: 'account_tariff', tariffVersion: this.tariffVersion(job, operation), billableQuantity: billedSeconds, billableUnit: 'second' });
      const asset = await this.persistPrepared(job, { ...staged, fileName: 'edited-music.mp3', kind: 'audio' }, prepared, 'edit');
      edit = await this.steps.persisted(edit, [String(asset.attachmentId)], { sha256: staged.sha256 });
      const aggregate = await this.steps.aggregate(job.jobId);
      if (!aggregate.complete || !Number.isSafeInteger(aggregate.billableQuantity) || aggregate.billableQuantity < 1) throw new ProviderOutcomeUnknownError('Music edit cost evidence is incomplete');
      job = await this.jobs.terminal(job, 'succeeded', { steps: 2, output: asset.attachmentId });
      job = await this.jobs.measure(job, aggregate.providerCostMicros, 'account_tariff', this.tariffVersion(job, operation), aggregate.billableQuantity);
      return this.jobs.assetsReady(job, [String(asset.attachmentId)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private renderTranscript(body: Record<string, unknown>, format: string): Buffer {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('Provider transcript is empty or oversized');
    const segments = Array.isArray(body.segments) ? body.segments.map(value => value as Record<string, unknown>) : [];
    if (format === 'json') return Buffer.from(`${JSON.stringify({ text, language: body.language, duration: body.duration, segments, words: body.words }, null, 2)}\n`);
    if (format === 'txt') return Buffer.from(`${text}\n`);
    if (!segments.length) throw new Error('Timed transcript output requires segment timestamps');
    const cue = segments.map((segment, index) => {
      const start = Number(segment.start); const end = Number(segment.end); const value = String(segment.text ?? '').trim();
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !value) throw new Error('Provider returned invalid transcript timestamps');
      return `${format === 'srt' ? `${index + 1}\n` : ''}${this.timestamp(start, format)} --> ${this.timestamp(end, format)}\n${value}`;
    }).join('\n\n');
    return Buffer.from(format === 'vtt' ? `WEBVTT\n\n${cue}\n` : `${cue}\n`);
  }

  private timestamp(seconds: number, format: string): string {
    const ms = Math.max(0, Math.round(seconds * 1000));
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    const secs = Math.floor((ms % 60_000) / 1000);
    const millis = ms % 1000;
    const separator = format === 'srt' ? ',' : '.';
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}${separator}${String(millis).padStart(3, '0')}`;
  }

  private musicPrompt(request: Record<string, unknown>): string {
    const prompt = String(request.prompt ?? '').trim();
    if (!prompt) throw new Error('Music prompt is required');
    const duration = Number(request.duration);
    const lyrics = typeof request.lyrics === 'string' ? request.lyrics.trim() : '';
    const mode = request.instrumental === false ? 'Include original vocals.' : 'Instrumental only; do not add vocals.';
    return `${prompt}\nTarget duration: ${duration} seconds. ${mode}${lyrics ? `\nAuthorized lyrics:\n${lyrics}` : ''}`;
  }

  private async materializeVideoRequest(job: MediaJob, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const workflow = approvedVideoWorkflow(request);
    const frames: Array<Record<string, unknown>> = [];
    for (const [field, frameType] of [
      ['first_frame_attachment_id', 'first_frame'],
      ['last_frame_attachment_id', 'last_frame'],
    ] as const) {
      const attachmentId = request[field];
      if (attachmentId === undefined) continue;
      if (typeof attachmentId !== 'string') throw new Error('Invalid video frame attachment');
      const source = await this.sources.resolve(job.ownerId, attachmentId, 'image');
      await this.validateProviderSource(source, 'image', String(request.model));
      frames.push({ type: 'image_url', image_url: { url: source.url }, frame_type: frameType });
    }
    const references: Array<Record<string, unknown>> = [];
    for (const [field, kind, type, property] of [
      ['source_video_attachment_id', 'video', 'video_url', 'video_url'],
      ['source_image_attachment_id', 'image', 'image_url', 'image_url'],
      ['source_audio_attachment_id', 'audio', 'audio_url', 'audio_url'],
    ] as const) {
      const attachmentId = request[field];
      if (attachmentId === undefined) continue;
      if (typeof attachmentId !== 'string') throw new Error('Invalid video reference attachment');
      let source = await this.sources.resolve(job.ownerId, attachmentId, kind);
      await this.validateProviderSource(source, kind, String(request.model));
      if (workflow && kind === 'video') {
        const directory = await mkdtemp(join(tmpdir(), 'jovita-remix-source-'));
        try {
          const path = join(directory, 'source');
          await this.sources.downloadTo(source, path);
          const probe = await this.processing.probe(path, 'video');
          // Clips measured before rotation was read have their two sides the other way round.
          const sides = (a?: number, b?: number) => [a, b].sort((x, y) => Number(x) - Number(y)).join('x');
          if (source.size !== workflow.source.size || probe.durationMs !== workflow.source.durationMs
            || sides(probe.width, probe.height) !== sides(workflow.source.width, workflow.source.height) || probe.hasAudio !== workflow.source.hasAudio)
            throw new MediaRouteCompatibilityError('VIDEO_SOURCE_CHANGED', 'Source clip changed after its quote; no paid request was submitted');
          // Phones record formats providers may refuse, or store portrait sideways. Providers get an upright MP4; the owner's clip stays as it is.
          // A model that follows the clip's length can return a few frames less (Seedance: 4.71 s from 5.04 s). It gets the
          // last frame held a little longer, and the result is cut back to the clip, so nothing of the performance is lost.
          const target = workflow.durationMapping === 'explicit' ? workflow.seconds
            : workflow.durationMapping === 'follow' ? Math.min(workflow.maxSeconds, (workflow.source.durationMs + 400) / 1000) : undefined;
          // Muse Video 2 (19 Dec 2026) only takes a clip at one of its own sizes: the copy it gets is fitted to the approved shape.
          const exact = request.model === 'meta/muse-video-2' ? MUSE_CLIP_SIZES[String(request.aspect_ratio)] : undefined;
          if (request.model === 'meta/muse-video-2' && !exact) throw new MediaRouteCompatibilityError('VIDEO_ASPECT_RATIO_UNSUPPORTED', 'Selected video route cannot take a clip of this shape');
          const ready = await this.processing.providerCopy(path, probe, directory, target, exact);
          if (ready) {
            const stored = await this.uploads.storeWorkerOutput(job.ownerId, { ...ready, kind: 'video', sourceKey: `${job.jobId}:remix-source` });
            source = await this.sources.resolve(job.ownerId, String(stored.attachmentId), 'video');
          }
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
      // A HappyWan edit follows the clip's length and sends no duration: a clip longer than the approved seconds would cost more.
      if (kind === 'video' && !workflow && job.toolJobId && happyWanSourceTask(request) === 'edit') {
        const units = Number((job.pricingSnapshot?.allowance as { units?: unknown } | undefined)?.units);
        const directory = await mkdtemp(join(tmpdir(), 'jovita-edit-source-'));
        try {
          const path = join(directory, 'source');
          await this.sources.downloadTo(source, path);
          const probe = await this.processing.probe(path, 'video');
          if (!Number.isFinite(units) || probe.durationMs > (units + 0.5) * 1000) {
            throw new MediaRouteCompatibilityError('COMPUTE_ALLOWANCE_EXCEEDED', 'The clip is longer than the approved seconds');
          }
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
      references.push({ type, [property]: { url: source.url } });
    }
    const guideIds = request.reference_attachment_ids;
    if (guideIds !== undefined) {
      // Create Video's HappyWan takes many more guides, sound included (REFERENCE_LIMITS); other routes keep 4 pictures or clips.
      const limits = workflow ? undefined : REFERENCE_LIMITS[String(request.model)];
      const most = workflow ? Math.min(8, workflow.maxReferences) : limits ? limits.image + limits.video + limits.audio : 4;
      if (!Array.isArray(guideIds) || guideIds.length < 1 || guideIds.length > most || frames.length) {
        throw new Error('Invalid video guide references');
      }
      const counts: Record<string, number> = {};
      for (const entry of guideIds) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid video guide reference');
        const row = entry as Record<string, unknown>;
        if (row.kind !== 'image' && row.kind !== 'video' && !(row.kind === 'audio' && limits)) throw new Error('Invalid video guide kind');
        if (typeof row.attachment_id !== 'string') throw new Error('Invalid video guide attachment');
        const kind = row.kind as 'image' | 'video' | 'audio';
        counts[kind] = (counts[kind] ?? 0) + 1;
        if (limits && counts[kind]! > limits[kind]) throw new Error(`At most ${limits[kind]} ${kind} references`);
        let source = await this.sources.resolve(job.ownerId, row.attachment_id, kind);
        await this.validateProviderSource(source, kind, String(request.model));
        // Phones save sound as M4A, which the provider refuses ("Unsupported audio format"). It gets an MP3 copy; the owner's file stays as it is.
        if (kind === 'audio' && !isMp3Source(source)) source = await this.mp3ReferenceCopy(job, source, counts[kind]!);
        const property = kind === 'image' ? 'image_url' : kind === 'video' ? 'video_url' : 'audio_url';
        references.push({ type: property, [property]: { url: source.url } });
      }
    }
    const keyframeIds = request.keyframe_attachment_ids;
    let providerKeyframes: Array<{ uri: string; at: number }> = [];
    if (keyframeIds !== undefined) {
      if (!Array.isArray(keyframeIds) || keyframeIds.length > 5) throw new Error('Invalid video keyframes');
      for (let index = 0; index < keyframeIds.length; index += 1) {
        const row = keyframeIds[index];
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid video keyframe');
        const attachmentId = (row as Record<string, unknown>).attachment_id;
        const at = Number((row as Record<string, unknown>).at);
        if (typeof attachmentId !== 'string' || !Number.isFinite(at) || at < 0 || at > 1) throw new Error('Invalid video keyframe');
        const source = await this.sources.resolve(job.ownerId, attachmentId, 'image');
        if (source.size > 5 * 1024 * 1024) throw new Error('A video keyframe exceeds the qualified provider limit');
        await this.validateProviderSource(source, 'image', String(request.model));
        providerKeyframes.push({ uri: source.url, at });
      }
    }
    const {
      first_frame_attachment_id: _first, last_frame_attachment_id: _last,
      source_video_attachment_id: _video, source_image_attachment_id: _image,
      source_audio_attachment_id: _audio, keyframe_attachment_ids: _keyframes,
      reference_attachment_ids: _guides,
      schema_version: _schema, output_format: _format, real_person_consent: _consent,
      audio_mode: _audioMode, video_workflow: _workflow, ...rest
    } = request;
    // Source-duration editors do not accept a generated duration/resolution. Internal allowance stays fixed.
    if (workflow?.durationMapping === 'source') delete rest.duration;
    // Talking videos last as long as the voice; the approved duration only bounds the price.
    if (TALKING_VIDEO_MODELS.has(String(rest.model))) delete rest.duration;
    if (workflow?.durationMapping === 'follow') rest.duration = -1;
    // The clip's own sound is put back afterwards (or left out); a made-up soundtrack is wasted and can be refused.
    // Muse Video 2 always makes sound and refuses the switch; its sound is replaced or removed afterwards like any other.
    if (workflow && workflow.audio === 'local-source' && rest.model !== 'meta/muse-video-2') rest.generate_audio = false;
    if (workflow?.resolution === 'source') delete rest.resolution;
    return {
      ...rest,
      ...(frames.length ? { frame_images: frames } : {}),
      ...(references.length ? { input_references: references } : {}),
      ...(providerKeyframes.length ? { provider: { options: { runway: { keyframes: providerKeyframes } } } } : {}),
    };
  }

  /** Stores an MP3 copy of a sound guide and returns it as the source to send. */
  private async mp3ReferenceCopy(job: MediaJob, source: ResolvedMediaSource, index: number): Promise<ResolvedMediaSource> {
    const directory = await mkdtemp(join(tmpdir(), 'jovita-reference-audio-'));
    try {
      const path = join(directory, 'source');
      await this.sources.downloadTo(source, path);
      const mp3 = await this.processing.referenceAudioMp3(path, directory, `reference-audio-${index}`);
      const stored = await this.uploads.storeWorkerOutput(job.ownerId, { ...mp3, kind: 'audio', sourceKey: `${job.jobId}:reference-audio-${index}` });
      return await this.sources.resolve(job.ownerId, String(stored.attachmentId), 'audio');
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async validateProviderSource(source: ResolvedMediaSource, kind: 'image' | 'audio' | 'video', model: string): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), 'jovita-provider-source-'));
    try {
      const path = join(directory, 'source');
      await this.sources.downloadTo(source, path);
      if (kind === 'image') return;
      const probe = await this.processing.probe(path, kind);
      if (model === 'runway/aleph-2' && kind === 'video'
        && (source.size > 16 * 1024 * 1024 || probe.durationMs < 2_000 || probe.durationMs > 30_000)) {
        throw new Error('Aleph remix requires a 2-30 second source video within 16 MiB');
      }
      if (model === 'bytedance/seedance-2.5' && kind === 'video'
        && (probe.durationMs < 2_000 || probe.durationMs > 30_000)) {
        throw new Error('Seedance extension requires a 2-30 second source video');
      }
      if (TALKING_VIDEO_MODELS.has(model) && kind === 'audio' && probe.durationMs > 600_000) {
        throw new Error('Avatar lip-sync audio cannot exceed ten minutes');
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async materializeSpeechRequest(job: MediaJob, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (request.reference_audio_attachment_id !== undefined || request.reference_video_attachment_id !== undefined
      || request.reference_kept_attachment_id !== undefined) return this.materializeJobVoiceReference(job, request);
    const savedVoiceId = request.saved_voice_id;
    if (savedVoiceId === undefined) return request;
    if (typeof savedVoiceId !== 'string' || request.model !== 'fish-audio/s2.1-pro') throw new Error('Invalid saved voice route');
    const saved = await this.voices.resolveForSynthesis(job.ownerId, savedVoiceId);
    const source = await this.sources.resolve(job.ownerId, String(saved.reference.attachmentId), 'audio');
    if (source.size > 20 * 1024 * 1024) throw new Error('Saved voice reference exceeds the stateless route limit');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-voice-ref-'));
    try {
      const path = join(directory, 'reference');
      await this.sources.downloadTo(source, path);
      const bytes = await readFile(path);
      const references: Record<string, unknown>[] = [{
        type: 'input_audio', input_audio: { data: `data:${source.mimeType};base64,${bytes.toString('base64')}` },
      }];
      if (saved.referenceTranscript) references.push({ type: 'text', text: saved.referenceTranscript });
      const { saved_voice_id: _saved, ...rest } = request;
      return { ...rest, input_references: references };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  /**
   * Dubbing that keeps each speaker's own voice (founder: "Yes, with consent", 28 Nov 2026). The voice reference is a
   * stretch of a recording THIS tool job made (for example the clip's vocal stem), taken only when the uploader ticked
   * consent in the job's inputs. It is cut to 3-30 s, sent with this one request to Fish (stateless: nothing is saved at
   * the provider), and never stored here: the excerpt lives only in a temporary folder that is removed straight after.
   */
  private async materializeJobVoiceReference(job: MediaJob, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (speechModelSpec(request.model).shape !== 'stateless-clone') {
      throw new MediaRouteCompatibilityError('VOICE_REFERENCE_UNSUPPORTED', 'A voice reference works with fish-audio/s2.1-pro only');
    }
    if (request.saved_voice_id !== undefined || request.voice !== undefined) {
      throw new MediaRouteCompatibilityError('VOICE_REFERENCE_UNSUPPORTED', 'Choose a voice reference, a saved voice or a preset, not several');
    }
    if (request.clone_consent !== true) {
      throw new MediaRouteCompatibilityError('VOICE_CLONE_CONSENT_REQUIRED', 'The uploader must agree to the speakers\' voices being copied');
    }
    // One of: audio a media job of this tool job made (checked here); a file the tool job kept (ctx.keep), or the job's
    // own uploaded clip (both vouched for by the server, which alone knows a job's kept files and inputs).
    const fromVideo = request.reference_video_attachment_id !== undefined;
    const fromKept = request.reference_kept_attachment_id !== undefined;
    if (Number(fromVideo) + Number(fromKept) + Number(request.reference_audio_attachment_id !== undefined) !== 1) {
      throw new MediaRouteCompatibilityError('VOICE_REFERENCE_INVALID', 'Give one voice reference: this job\'s audio, a kept file or its uploaded clip');
    }
    const attachmentId = fromVideo ? request.reference_video_attachment_id : fromKept ? request.reference_kept_attachment_id : request.reference_audio_attachment_id;
    if (!job.toolJobId || typeof attachmentId !== 'string'
      || (!fromVideo && !fromKept && !(await this.jobs.toolJobOwnsAsset(job.ownerId, job.environment, job.toolJobId, attachmentId)))) {
      throw new MediaRouteCompatibilityError('VOICE_REFERENCE_NOT_JOB_OUTPUT', 'A voice reference must be audio this job made');
    }
    const transcript = request.reference_text;
    if (transcript !== undefined && (typeof transcript !== 'string' || !transcript.trim() || transcript.length > 10_000)) {
      throw new MediaRouteCompatibilityError('VOICE_REFERENCE_INVALID', 'The reference transcript must be 1-10,000 characters');
    }
    const source = await this.sources.resolve(job.ownerId, attachmentId, fromVideo ? 'video' : 'audio');
    const directory = await mkdtemp(join(tmpdir(), 'jovita-job-voice-'));
    try {
      const sourcePath = join(directory, 'reference-source');
      await this.sources.downloadTo(source, sourcePath);
      const probe = await this.processing.probe(sourcePath, fromVideo ? 'video' : 'audio');
      if (fromVideo && !probe.hasAudio) throw new MediaRouteCompatibilityError('VOICE_REFERENCE_INVALID', 'The clip has no sound to take a voice from');
      const startMs = request.reference_start_ms === undefined ? 0 : Number(request.reference_start_ms);
      const endMs = request.reference_end_ms === undefined ? Math.min(probe.durationMs, startMs + 30_000) : Number(request.reference_end_ms);
      let excerpt: Awaited<ReturnType<MediaProcessingService['voiceExcerpt']>>;
      try { excerpt = await this.processing.voiceExcerpt(sourcePath, directory, Math.round(startMs), Math.round(endMs)); }
      catch (error) { throw new MediaRouteCompatibilityError('VOICE_REFERENCE_INVALID', error instanceof Error ? error.message : 'Invalid voice reference'); }
      const bytes = await readFile(excerpt.path);
      const references: Record<string, unknown>[] = [{ type: 'input_audio', input_audio: { data: `data:audio/mpeg;base64,${bytes.toString('base64')}` } }];
      if (typeof transcript === 'string') references.push({ type: 'text', text: transcript.trim() });
      const { reference_kept_attachment_id: _kept, reference_video_attachment_id: _video, reference_audio_attachment_id: _ref, reference_start_ms: _start, reference_end_ms: _end, reference_text: _text, clone_consent: _consent, ...rest } = request;
      return { ...rest, input_references: references };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async persistPrepared(
    job: MediaJob,
    original: { path: string; fileName: string; mimeType: string; kind: 'audio' | 'video'; size: number; sha256: string },
    prepared: PreparedMedia,
    sourceRole = 'original',
  ) {
    const storedOriginal = await this.uploads.storeWorkerOutput(job.ownerId, {
      ...original,
      sourceKey: `${job.jobId}:${sourceRole}`,
    });
    const playback = prepared.originalIsPlayback
      ? storedOriginal
      : await this.storeProcessed(job, prepared.playback, `${sourceRole}:playback`);
    const poster = prepared.poster ? await this.storeProcessed(job, prepared.poster, `${sourceRole}:poster`) : undefined;
    await this.uploads.publishWorkerMediaMetadata(job.ownerId, String(storedOriginal.attachmentId), {
      ...prepared.metadata,
      processingStatus: 'ready',
      playbackAttachmentId: String(playback.attachmentId),
      ...(poster ? { posterAttachmentId: String(poster.attachmentId) } : {}),
    });
    return storedOriginal;
  }
  private storeProcessed(job: MediaJob, file: ProcessedMediaFile | undefined, role: string) {
    if (!file) throw new Error(`Media processor did not create ${role}`);
    return this.uploads.storeWorkerOutput(job.ownerId, { ...file, sourceKey: `${job.jobId}:${role}` });
  }
  private assertLiveVideoRoute(request: Record<string, unknown>, catalog: Record<string, unknown>[]): void {
    const endpoint = catalog.find(item => item.id === request.model);
    if (!endpoint) throw new MediaRouteCompatibilityError('VIDEO_ROUTE_UNAVAILABLE', 'Selected video route is currently unavailable');
    if (request.video_workflow) {
      try { assertLiveVideoWorkflow(request, endpoint); }
      catch (error) { throw new MediaRouteCompatibilityError('VIDEO_REMIX_INCOMPATIBLE', error instanceof Error ? error.message : 'Remix route is no longer compatible'); }
      return;
    }
    const model = String(request.model);
    const resolution = String(request.resolution ?? '');
    const priceLimits: Record<string, { sku: string; maximum: number }> = {
      'bytedance/seedance-2.0-mini:480p': { sku: 'video_tokens', maximum: 0.000007 },
      'bytedance/seedance-2.0:720p': { sku: 'video_tokens', maximum: 0.000014 },
      'bytedance/seedance-2.0:1080p': { sku: 'video_tokens_1080p', maximum: 0.0000154 },
      'bytedance/seedance-2.0:4K': { sku: 'video_tokens_4k', maximum: 0.000008 },
      'bytedance/seedance-2.5:480p': { sku: 'video_tokens', maximum: 0.0000214 },
      'bytedance/seedance-2.5:720p': { sku: 'video_tokens', maximum: 0.0000214 },
      'minimax/hailuo-3:2K': { sku: 'duration_seconds', maximum: 0.30 },
      'minimax/hailuo-3-max:480p': { sku: 'duration_seconds_480p', maximum: 0.05 },
      'minimax/hailuo-3-max:768p': { sku: 'duration_seconds_768p', maximum: 0.08 },
      // Create Video prices are set from these; a higher provider price pauses submission instead of selling at a loss.
      'google/veo-3.1-lite:720p': { sku: 'duration_seconds_with_audio_720p', maximum: 0.05 },
      // AI Podcast talking shots (5 Dec 2026): $0.05 a second at 1080p on OpenRouter.
      'heygen/heygen-avatar-6-turbo:1080p': { sku: 'duration_seconds_1080p', maximum: 0.05 },
      'bytedance/seedance-2.0-fast:720p': { sku: 'video_tokens', maximum: 0.0000056 },
      'kwaivgi/kling-v3.0-std:720p': { sku: 'duration_seconds_with_audio', maximum: 0.126 },
      // Create Video qualities and lengths (9 Dec 2026). Prices are set from these, about 2.4x.
      'google/veo-3.1-lite:1080p': { sku: 'duration_seconds_with_audio', maximum: 0.08 },
      'bytedance/seedance-2.0-fast:480p': { sku: 'video_tokens', maximum: 0.0000056 },
      'bytedance/seedance-2.5:1080p': { sku: 'video_tokens_1080p', maximum: 0.0000117 },
      'alibaba/wan-3.0:480p': { sku: 'duration_seconds_480p', maximum: 0.05 },
      'alibaba/wan-3.0:720p': { sku: 'duration_seconds_720p', maximum: 0.1 },
      'alibaba/wan-3.0:1080p': { sku: 'duration_seconds_1080p', maximum: 0.2 },
      'alibaba/happywan:480p': { sku: 'duration_seconds_480p', maximum: 0.05 },
      'alibaba/happywan:720p': { sku: 'duration_seconds_720p', maximum: 0.1 },
      'alibaba/happywan:1080p': { sku: 'duration_seconds_1080p', maximum: 0.2 },
      'alibaba/happywan-prime:480p': { sku: 'duration_seconds_480p', maximum: 0.068 },
      'alibaba/happywan-prime:720p': { sku: 'duration_seconds_720p', maximum: 0.14 },
      'alibaba/happywan-prime:1080p': { sku: 'duration_seconds_1080p', maximum: 0.28 },
      // Create Video (17 Dec 2026): Muse Video 2 is $0.08 a second at 720p; a higher price pauses submission.
      'meta/muse-video-2:720p': { sku: 'video_output_seconds_720p', maximum: 0.08 },
      // Talking Avatars runs on Monid (Wan 2.7); its price guard is in dispatchMonidVideo.
    };
    const priceLimit = priceLimits[`${model}:${resolution}`];
    if (priceLimit) {
      const skus = endpoint.pricing_skus as Record<string, unknown> | undefined;
      const price = Number(skus?.[priceLimit.sku]);
      if (!Number.isFinite(price) || price < 0 || price > priceLimit.maximum) {
        throw new MediaRouteCompatibilityError('VIDEO_PRICE_CHANGED', 'Selected video route pricing changed; submission is paused');
      }
    }
    const happyTask = happyWanSourceTask(request);
    try { assertHappyWanTask(request); }
    catch (error) { throw new MediaRouteCompatibilityError('VIDEO_TASK_UNSUPPORTED', error instanceof Error ? error.message : 'Unsupported video task'); }
    if (happyTask && (!Array.isArray(endpoint.supported_tasks) || !endpoint.supported_tasks.includes(happyTask))) {
      throw new MediaRouteCompatibilityError('VIDEO_TASK_UNSUPPORTED', `Selected video route no longer supports ${happyTask}`);
    }
    // An input clip (edit, extend, reference clips) is billed by its seconds too: pause if that price rose.
    const inputVideoLimit = HAPPYWAN_INPUT_VIDEO_LIMITS[`${model}:${resolution}`];
    const hasInputVideo = typeof request.source_video_attachment_id === 'string' || (Array.isArray(request.reference_attachment_ids)
      && request.reference_attachment_ids.some(row => (row as Record<string, unknown> | null)?.kind === 'video'));
    if (inputVideoLimit !== undefined && hasInputVideo) {
      const price = Number((endpoint.pricing_skus as Record<string, unknown> | undefined)?.[`input_video_seconds_${resolution}`]);
      if (!Number.isFinite(price) || price < 0 || price > inputVideoLimit) {
        throw new MediaRouteCompatibilityError('VIDEO_PRICE_CHANGED', 'Selected video route pricing changed; submission is paused');
      }
    }
    for (const [field, value] of [
      ['supported_durations', TALKING_VIDEO_MODELS.has(model) || happyTask === 'edit' ? undefined : request.duration],
      ['supported_resolutions', request.resolution],
      ['supported_aspect_ratios', request.aspect_ratio],
    ] as const) {
      // A source-video edit route (e.g. FLUX video edit) may publish no durations, resolutions or
      // aspect ratios: the source clip sets them, so an unpublished list is not a refusal.
      if (endpoint[field] == null && typeof request.source_video_attachment_id === 'string') continue;
      if (value !== undefined && (!Array.isArray(endpoint[field]) || !endpoint[field].includes(value))) {
        const code = field === 'supported_durations' ? 'VIDEO_DURATION_UNSUPPORTED'
          : field === 'supported_resolutions' ? 'VIDEO_RESOLUTION_UNSUPPORTED'
            : 'VIDEO_ASPECT_RATIO_UNSUPPORTED';
        throw new MediaRouteCompatibilityError(code, `Selected video route no longer supports ${field}`);
      }
    }
    // H3 Max currently advertises generate_audio=false, but its native output
    // includes a soundtrack. The exact brokered request shape has been verified;
    // persist() rejects a silent H3 result instead of delivering it as audio-on.
    if (request.generate_audio === true && endpoint.generate_audio !== true
      && model !== 'minimax/hailuo-3-max') {
      throw new MediaRouteCompatibilityError('VIDEO_AUDIO_UNSUPPORTED', 'Selected video route no longer supports generated audio');
    }
    if (request.first_frame_attachment_id !== undefined
      && (!Array.isArray(endpoint.supported_frame_images) || !endpoint.supported_frame_images.includes('first_frame'))) {
      throw new MediaRouteCompatibilityError('VIDEO_FIRST_FRAME_UNSUPPORTED', 'Selected video route no longer supports a first frame');
    }
    if (request.last_frame_attachment_id !== undefined
      && (!Array.isArray(endpoint.supported_frame_images) || !endpoint.supported_frame_images.includes('last_frame'))) {
      throw new MediaRouteCompatibilityError('VIDEO_LAST_FRAME_UNSUPPORTED', 'Selected video route no longer supports a last frame');
    }
    if (Array.isArray(request.reference_attachment_ids) && request.reference_attachment_ids.length) {
      if (!['bytedance/seedance-2.0', 'bytedance/seedance-2.5'].includes(model) && !REFERENCE_LIMITS[model]) {
        throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Selected video route cannot honor guide references');
      }
      const modalities = endpoint.input_modalities;
      if (Array.isArray(modalities) && request.reference_attachment_ids.some(value => {
        const kind = value && typeof value === 'object' ? (value as Record<string, unknown>).kind : undefined;
        return typeof kind !== 'string' || !modalities.some(item =>
          item === kind || (typeof item === 'object' && item !== null && (item as Record<string, unknown>).type === kind));
      })) {
        throw new MediaRouteCompatibilityError('VIDEO_REFERENCE_UNSUPPORTED', 'Selected video route no longer supports the supplied reference type');
      }
    }
    if (model === 'runway/aleph-2' && typeof request.source_video_attachment_id !== 'string') {
      throw new Error('Aleph remix requires one source video');
    }
    if (String(request.route_id).startsWith('video-studio:extend:auto:')
      && model === 'bytedance/seedance-2.5' && typeof request.source_video_attachment_id !== 'string') {
      throw new Error('Seedance extension requires one source video');
    }
    if (TALKING_VIDEO_MODELS.has(model) && typeof request.source_audio_attachment_id !== 'string') {
      throw new Error('A talking video needs one voice recording');
    }
    if (TALKING_VIDEO_MODELS.has(model) && typeof request.source_image_attachment_id !== 'string' && typeof request.source_video_attachment_id !== 'string') {
      throw new Error('A talking video needs one portrait or short clip of the face');
    }
  }
  private assertLiveSpeechRoute(request: Record<string, unknown>, catalog: Record<string, unknown>[]): void {
    const endpoint = catalog.find(item => item.id === request.model);
    // Missing from the key's live list means this key cannot use the route (for example a BYOK-only model):
    // fail once, like an unavailable video route, instead of retrying for minutes.
    if (!endpoint) throw new MediaRouteCompatibilityError('SPEECH_ROUTE_UNAVAILABLE', 'Selected speech route is currently unavailable');
    if (speechModelSpec(request.model).shape === 'preset-voice' && Array.isArray(endpoint.supported_voices) && !endpoint.supported_voices.includes(request.voice)) {
      throw new MediaRouteCompatibilityError('SPEECH_VOICE_UNAVAILABLE', 'Selected speech voice is currently unavailable');
    }
  }
  private isSpeechModel(model: string) { return isSpeechModel(model); }
  private isMonidAudio(job: MediaJob) { return job.provider === 'monid' && isMonidAudioModel(job.model); }
  private isRunwareSound(job: MediaJob) { return job.provider === 'runware' && isRunwareSoundModel(job.model); }
  private isDialogue(request: Record<string, unknown>) { return request.kind === 'audio' && request.model === 'fish-audio/s2.1-pro' && Array.isArray(request.segments); }
  private isElevenCompound(job: MediaJob, request: Record<string, unknown>) { return job.provider === 'elevenlabs' && request.kind === 'audio' && ['extend', 'remix', 'replace-section', 'insert-section'].includes(this.operation(job.operationId)); }
  private withoutInternal(request: Record<string, unknown>) {
    const { kind: _kind, route_id: _route, count: _count, transcript_output_format: _transcript, ...payload } = request;
    return payload;
  }
  private operation(operationId: string) { return operationId.split('-').slice(0, -1).join('-') || operationId; }
  private usageSource(job: MediaJob): 'openrouter_usage' | 'monid_usage' | 'wiro_usage' | 'runware_usage' | 'account_tariff' {
    return job.provider === 'openrouter' ? 'openrouter_usage' : job.provider === 'monid' ? 'monid_usage' : job.provider === 'wiro' ? 'wiro_usage' : job.provider === 'runware' ? 'runware_usage' : 'account_tariff';
  }
  private key(config: Record<string, unknown>) { if (typeof config.apiKey !== 'string' || !config.apiKey.trim()) throw new Error('Provider credential missing'); return config.apiKey; }
  private tariffVersion(job: MediaJob, operationId: string) {
    return readElevenLabsTariff(job.pricingSnapshot, operationId).version;
  }
  private elevenLabsTariffMicros(job: MediaJob, seconds: number, operationId: string) {
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Invalid ElevenLabs billing quantity for ${operationId}`);
    const tariff = readElevenLabsTariff(job.pricingSnapshot, operationId);
    return Math.ceil(seconds * tariff.usdMicrosPerUnit);
  }
}
