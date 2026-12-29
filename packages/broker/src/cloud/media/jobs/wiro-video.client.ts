import { ProviderOutcomeUnknownError } from '../../saas-store/capabilities/capability-operation.types.js';
import { MediaProviderRejection } from './openrouter-media.client.js';
import { MEDIA_PROVIDER_REQUEST_TIMEOUT_MS } from './media-job-timing.js';

/**
 * Wiro AI (wiro.ai) hosts ByteDance Seedance 2.5 "uncensored" models, which accept photoreal people that
 * ByteDance's own Seedance refuses. Development only for now (27 Nov 2026). Runs on the tool developer's own
 * Wiro connection (a built-in key saved on the Creator platform), never a platform key.
 *
 * Only the models below may run, each pinned to one Wiro slug with its own inputs, durations, resolutions
 * and a per-second cost cap. Wiro bills from token usage after the run and reports the real charge as
 * `chargedcost`; a run that reports more than its cap is flagged instead of passing an unexpected charge on.
 * Jovita's own checks (no famous people, nobody who looks under 18, only creators made in Jovita or who
 * agreed) still run before a request reaches here, whatever the model allows.
 */
export interface WiroVideoRoute {
  /** Path after /v1/Run/. */
  slug: string;
  /** Wiro input fields that carry files (hosted HTTPS links), with the most links each may hold. */
  fileInputs: Readonly<Record<string, number>>;
  /** Jovita resolution -> the most Wiro may charge per output second, in micro-dollars. */
  resolutions: Readonly<Record<string, { maxMicrosPerSecond: number }>>;
  minSeconds: number;
  maxSeconds: number;
  /** `auto` keeps a reference video's own length (video editing). */
  allowsAutoDuration: boolean;
}

export const WIRO_VIDEO_ROUTES: Readonly<Record<string, WiroVideoRoute>> = {
  // Text, first/last frame or reference pictures to video. 4-30 s. Wiro lists $1.16 for 5 s at 720p (0.232 $/s).
  // Caps carry about 30% headroom over the pixel-scaled estimate until a measured run replaces them.
  'bytedance/seedance-2-5-uncensored': {
    slug: 'bytedance/seedance-2-5-uncensored',
    fileInputs: { inputImage: 1, inputImageLast: 1, inputImageReference: 9 },
    resolutions: { '480p': { maxMicrosPerSecond: 140_000 }, '720p': { maxMicrosPerSecond: 300_000 }, '1080p': { maxMicrosPerSecond: 680_000 } },
    minSeconds: 4,
    maxSeconds: 30,
    allowsAutoDuration: false,
  },
  // Reference pictures, videos and audio: edits a video (duration auto, same length) or copies its motion. 480p/720p.
  // $7.00 per million tokens without a reference video, $4.30 with one (input video tokens counted too).
  'bytedance/seedance-v2-5-flash-reference-uncensored': {
    slug: 'bytedance/seedance-v2-5-flash-reference-uncensored',
    fileInputs: { inputImage: 9, inputVideo: 3, inputAudio: 3 },
    resolutions: { '480p': { maxMicrosPerSecond: 110_000 }, '720p': { maxMicrosPerSecond: 240_000 } },
    minSeconds: 4,
    maxSeconds: 30,
    allowsAutoDuration: true,
  },
};

const RATIOS = new Set(['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9']);
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FAILED = /cancel|kill|error|fail|reject|timeout|expired/i;
const API = 'https://api.wiro.ai/v1';

export function isWiroVideoModel(model: unknown): boolean {
  return typeof model === 'string' && Object.hasOwn(WIRO_VIDEO_ROUTES, model);
}

export function wiroVideoRoute(model: string, resolution: string): { route: WiroVideoRoute; maxMicrosPerSecond: number } {
  const route = isWiroVideoModel(model) ? WIRO_VIDEO_ROUTES[model]! : undefined;
  const setting = route && Object.hasOwn(route.resolutions, resolution) ? route.resolutions[resolution]! : undefined;
  if (!route || !setting) throw new Error('Unsupported Wiro video route');
  return { route, maxMicrosPerSecond: setting.maxMicrosPerSecond };
}

export interface WiroVideoRequest {
  model: string;
  resolution: string;
  /** Whole seconds, or 'auto' to keep a reference video's length. */
  duration: number | 'auto';
  prompt?: string;
  ratio?: string;
  generateAudio?: boolean;
  /** Wiro file field -> hosted HTTPS links (signed links to Jovita's own storage). */
  files?: Record<string, string[]>;
}

function httpsLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
}

/** Checks a request against its pinned route and returns Wiro's input body (Wiro takes every value as a string). */
export function wiroVideoInput(request: WiroVideoRequest): { route: WiroVideoRoute; body: Record<string, unknown>; maxMicrosPerSecond: number } {
  const { route, maxMicrosPerSecond } = wiroVideoRoute(request.model, request.resolution);
  const files = request.files ?? {};
  for (const [field, links] of Object.entries(files)) {
    const limit = Object.hasOwn(route.fileInputs, field) ? route.fileInputs[field]! : 0;
    if (!limit) throw new Error(`Wiro input ${field} is not allowed on this model`);
    if (!Array.isArray(links) || !links.length || links.length > limit || !links.every(httpsLink)) throw new Error(`Wiro input ${field} needs 1-${limit} HTTPS links`);
  }
  if (files.inputImageLast && !files.inputImage) throw new Error('A last frame needs a first frame');
  const hasVideo = Boolean(files.inputVideo?.length);
  if (request.duration === 'auto') {
    if (!route.allowsAutoDuration || !hasVideo) throw new Error('Duration auto is only for editing a reference video');
  } else if (!Number.isSafeInteger(request.duration) || request.duration < route.minSeconds || request.duration > route.maxSeconds) {
    throw new Error(`Duration must be ${route.minSeconds}-${route.maxSeconds} seconds`);
  }
  const prompt = request.prompt ?? '';
  if (typeof prompt !== 'string' || prompt.length > 5000) throw new Error('Invalid video prompt');
  if (!prompt.trim() && !Object.keys(files).length) throw new Error('A prompt or a reference is required');
  const ratio = request.ratio ?? 'adaptive';
  if (!RATIOS.has(ratio)) throw new Error('Unsupported aspect ratio');
  const body: Record<string, unknown> = {
    prompt,
    resolution: request.resolution,
    duration: String(request.duration),
    ratio,
    generateAudio: request.generateAudio ? 'true' : 'false',
    outputFormat: 'mp4',
    watermark: 'false',
  };
  for (const field of Object.keys(route.fileInputs)) body[field] = files[field]?.length ? files[field] : '';
  return { route, body, maxMicrosPerSecond };
}

/**
 * Turns the worker's prepared video request (owned files already turned into short-lived links, the same shape
 * OpenRouter gets: frame_images and input_references) into a Wiro request. A first or last frame becomes Wiro's
 * inputImage/inputImageLast; a reference picture goes to inputImageReference where the model has it, else inputImage;
 * reference videos and audio go to inputVideo/inputAudio. A duration that follows the clip (-1) or none is `auto`.
 * wiroVideoInput then refuses anything the pinned model does not take.
 */
export function wiroRequestFromPayload(payload: Record<string, unknown>): WiroVideoRequest {
  const model = String(payload.model ?? '');
  const { route } = wiroVideoRoute(model, String(payload.resolution ?? ''));
  const files: Record<string, string[]> = {};
  const add = (field: string, url: unknown) => {
    if (typeof url !== 'string') throw new Error('Invalid Wiro input link');
    (files[field] ??= []).push(url);
  };
  const frames = Array.isArray(payload.frame_images) ? payload.frame_images.map(object) : [];
  // Flash has no first/last frame. Founder decision (27 Nov 2026): a tool's start picture becomes a reference
  // picture ([Image 1]) there instead of being refused, so every tool can send Flash a plain photo.
  const framesSupported = Object.hasOwn(route.fileInputs, 'inputImageLast');
  for (const frame of frames) {
    add(!framesSupported ? 'inputImage' : frame.frame_type === 'last_frame' ? 'inputImageLast' : 'inputImage', object(frame.image_url).url);
  }
  for (const ref of Array.isArray(payload.input_references) ? payload.input_references.map(object) : []) {
    if (ref.type === 'image_url') add(Object.hasOwn(route.fileInputs, 'inputImageReference') ? 'inputImageReference' : 'inputImage', object(ref.image_url).url);
    else if (ref.type === 'video_url') add('inputVideo', object(ref.video_url).url);
    else if (ref.type === 'audio_url') add('inputAudio', object(ref.audio_url).url);
    else throw new Error('Unsupported Wiro reference');
  }
  const duration = Number(payload.duration);
  const ratio = typeof payload.aspect_ratio === 'string' && RATIOS.has(payload.aspect_ratio) ? payload.aspect_ratio : undefined;
  return {
    model,
    resolution: String(payload.resolution),
    duration: payload.duration === undefined || duration === -1 ? 'auto' : duration,
    ...(typeof payload.prompt === 'string' ? { prompt: payload.prompt } : {}),
    ...(ratio ? { ratio } : {}),
    generateAudio: payload.generate_audio === true,
    files,
  };
}

/** The most a run may cost: the per-second cap times the seconds billed (output, plus the input video when editing). */
export function wiroCostCapMicros(maxMicrosPerSecond: number, outputSeconds: number, inputVideoSeconds = 0): number {
  if (!Number.isFinite(outputSeconds) || outputSeconds <= 0 || !Number.isFinite(inputVideoSeconds) || inputVideoSeconds < 0) throw new Error('Invalid seconds for the cost cap');
  return Math.ceil(maxMicrosPerSecond * Math.max(outputSeconds, inputVideoSeconds));
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The one task in a Task/Detail answer. */
export function wiroTask(detail: Record<string, unknown>): Record<string, unknown> {
  const list = Array.isArray(detail.tasklist) ? detail.tasklist : [];
  return object(list[0]);
}

/** Real charge in micro-dollars. Null until Wiro records it (shortly after the run ends); "0" for failed or cancelled runs. */
export function wiroChargedMicros(task: Record<string, unknown>): number | null {
  const raw = task.chargedcost;
  if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  const micros = Math.round(value * 1_000_000);
  return Number.isSafeInteger(micros) ? micros : null;
}

/** Finished video links in a task's outputs. */
export function wiroVideoOutputs(task: Record<string, unknown>): string[] {
  const outputs = Array.isArray(task.outputs) ? task.outputs.map(object) : [];
  return outputs
    .filter(row => (typeof row.contenttype === 'string' && row.contenttype.startsWith('video/')) || /\.(mp4|mov|webm)(\?|$)/i.test(String(row.url ?? '')))
    .map(row => String(row.url))
    .filter(httpsLink);
}

export type WiroVideoState = 'running' | 'completed' | 'failed';

/**
 * Done only when Wiro finished post-processing with a video. Wiro can report task_postprocess_end a few seconds before
 * it attaches the output (seen on 27 Nov 2026: no output on the first read, the video on the next), so a finish with no
 * video yet keeps waiting unless Wiro reported an error or a zero charge. A cancel or any other status is a failure.
 */
export function wiroVideoState(task: Record<string, unknown>): WiroVideoState {
  const status = String(task.status ?? '');
  // Wiro has steps its docs do not list (a post-processing step between generating and finishing was seen on
  // 27 Nov 2026). An unknown step is still running; only a cancel, kill, error or failure ends a task as failed.
  if (FAILED.test(status)) return 'failed';
  if (status !== 'task_postprocess_end') return 'running';
  if (wiroVideoOutputs(task).length) return 'completed';
  // Wiro says a refused task failed only in its output log, and records the zero charge a little later.
  const errored = (typeof task.debugerror === 'string' && task.debugerror.trim().length > 0)
    || (typeof task.debugoutput === 'string' && /^\s*task failed\.?\s*$/im.test(task.debugoutput));
  return errored || wiroChargedMicros(task) === 0 ? 'failed' : 'running';
}

/**
 * Why a task failed, when Wiro left debugerror empty. A refusal by the model's content check is written only in
 * the task's output log (production, 29 Dec 2026, two Remix runs: "Request started. / Task failed / The request
 * could not be processed because the prompt or reference media did not meet the content policy..."), so the person
 * was told to try again. The log's own step lines say nothing and are dropped; what is left is the reason.
 */
export function wiroFailureFromOutput(task: Record<string, unknown>): string | undefined {
  if (typeof task.debugoutput !== 'string') return undefined;
  const lines = task.debugoutput.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !/^(?:request started|task (?:failed|started|ended|cancell?ed)|process(?:ing)? (?:started|ended))\.?$/i.test(line));
  // The end of the log is where the failure is; an earlier progress line is not the reason.
  const reason = lines.slice(-3).join(' ').trim();
  return reason || undefined;
}

/** Evidence kept on a job: identity, status, timing and cost. Output links are never stored. */
export function wiroVideoEvidence(task: Record<string, unknown>): Record<string, unknown> {
  const charged = wiroChargedMicros(task);
  const state = wiroVideoState(task);
  const error = (typeof task.debugerror === 'string' && task.debugerror.trim() ? task.debugerror : undefined)
    ?? (state === 'failed' ? wiroFailureFromOutput(task) : undefined);
  return {
    id: typeof task.id === 'string' || typeof task.id === 'number' ? String(task.id) : undefined,
    status: state,
    wiro_status: typeof task.status === 'string' ? task.status : undefined,
    ...(Number.isFinite(Number(task.elapsedseconds)) ? { elapsed_seconds: Number(task.elapsedseconds) } : {}),
    ...(charged !== null ? { cost_micros: charged } : {}),
    ...(error ? { provider_message: error.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 300) } : {}),
  };
}

/**
 * The Wiro key from a saved connection. Tool developers add it as a built-in "Wiro" key on the Creator platform, so
 * their own Wiro account pays, like Monid. The Wiro project must use "API Key Only" authentication (x-api-key header,
 * no signature). Values are never logged.
 */
export function wiroCredentials(config: Record<string, unknown>): { apiKey: string } {
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!apiKey || apiKey.length > 500 || /[\r\n]/.test(apiKey)) throw new Error('Wiro needs an API key');
  return { apiKey };
}

/** Worker-only Wiro client for asynchronous video runs. Never retries a paid Run. */
export class WiroVideoClient {
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {
    if (!apiKey.trim()) throw new Error('Wiro credential required');
  }

  /** "API Key Only" project authentication: the key alone, no signature or nonce. */
  private headers(): Record<string, string> {
    return { 'x-api-key': this.apiKey, 'content-type': 'application/json' };
  }

  private async call(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const paid = path.startsWith('/Run/');
    let response: Response;
    try {
      response = await this.fetcher(`${API}${path}`, {
        method: 'POST', redirect: 'error', headers: this.headers(), body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (paid) throw new ProviderOutcomeUnknownError('Wiro run response was lost; do not resubmit', error);
      throw error;
    }
    const text = await response.text().catch(() => '');
    if (text.length > 2 * 1024 * 1024) {
      if (paid) throw new ProviderOutcomeUnknownError('Wiro run response was oversized; do not resubmit');
      throw new Error('Wiro response is too large');
    }
    let json: Record<string, unknown> = {};
    try { json = text ? object(JSON.parse(text)) : {}; } catch { /* an unstructured body is not kept */ }
    if (paid && (response.status >= 500 || response.status === 408 || (response.status === 429 && !text))) {
      throw new ProviderOutcomeUnknownError('Wiro did not prove the run outcome');
    }
    const errors = Array.isArray(json.errors) ? json.errors : [];
    if (response.status >= 400 || json.result === false || errors.length) {
      const first = object(errors[0]);
      const message = [first.message, typeof errors[0] === 'string' ? errors[0] : undefined, json.message].find(value => typeof value === 'string') as string | undefined;
      const code = [first.code].find(value => (typeof value === 'string' || typeof value === 'number') && /^[A-Za-z0-9_.:-]{1,80}$/.test(String(value)));
      throw new MediaProviderRejection(response.status >= 400 ? response.status : 422, code === undefined ? undefined : String(code),
        message?.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 500));
    }
    return json;
  }

  /** Starts a run. Returns Wiro's task id. */
  async submitVideo(request: WiroVideoRequest, signal?: AbortSignal): Promise<{ taskId: string; maxMicrosPerSecond: number }> {
    const { route, body, maxMicrosPerSecond } = wiroVideoInput(request);
    const json = await this.call(`/Run/${route.slug}`, body, signal);
    const taskId = typeof json.taskid === 'string' || typeof json.taskid === 'number' ? String(json.taskid) : '';
    if (!TASK_ID.test(taskId)) throw new ProviderOutcomeUnknownError('Wiro run receipt has no task id; do not resubmit');
    return { taskId, maxMicrosPerSecond };
  }

  /** The task as Wiro reports it now. */
  async videoStatus(taskId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!TASK_ID.test(taskId)) throw new Error('Invalid Wiro task id');
    const task = wiroTask(await this.call('/Task/Detail', { taskid: taskId }, signal));
    if (task.id !== undefined && String(task.id) !== taskId) throw new Error('Wiro task identity mismatch');
    return task;
  }

  /** Stops a running task (cancel/abandon). */
  async kill(taskId: string, signal?: AbortSignal): Promise<void> {
    if (!TASK_ID.test(taskId)) throw new Error('Invalid Wiro task id');
    await this.call('/Task/Kill', { taskid: taskId }, signal);
  }

  /** Downloads the finished video. Its link must be HTTPS on Wiro's own CDN. */
  async videoContent(task: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    if (wiroVideoState(task) !== 'completed') throw new Error('Wiro video is not ready');
    const url = new URL(wiroVideoOutputs(task)[0]!);
    if (!/(^|\.)wiro\.ai$/i.test(url.hostname)) throw new Error('Wiro video link is not on the expected result storage');
    const response = await this.fetcher(url, {
      redirect: 'error', headers: { 'User-Agent': 'jovita-media-worker/1.0' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Wiro video download failed (${response.status})`); }
    return response;
  }
}
