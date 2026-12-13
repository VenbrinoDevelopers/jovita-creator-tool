import { ProviderOutcomeUnknownError } from '../../saas-store/capabilities/capability-operation.types.js';
import { MediaProviderRejection } from './openrouter-media.client.js';
import { MEDIA_PROVIDER_REQUEST_TIMEOUT_MS } from './media-job-timing.js';

/**
 * Video models that run on Monid with the tool developer's own Monid connection.
 * Each is pinned to one Monid endpoint, one resolution map and a per-second price cap.
 * A live price above the cap pauses submission instead of selling at a loss.
 */
export interface MonidVideoRoute {
  provider: string;
  endpoint: string;
  /**
   * `talking`: a photo plus a driving voice (Wan 2.7). `frame`: a start picture and a prompt (Kling).
   * `text`: words only. `edit`: one source clip plus an instruction, with up to four reference pictures (Wan 2.7 video edit).
   */
  mode: 'talking' | 'frame' | 'text' | 'edit';
  /**
   * How a frame route asks for sound: `field` sends `audio: native|off`; `always` has no switch (sound is always on).
   */
  audio?: 'field' | 'always';
  /** False skips the live price check before a run (founder decision, 29 Nov 2026, for Kling on Monid). */
  priceGuard?: boolean;
  /** HTTPS hosts the finished video may be downloaded from. */
  resultHosts: RegExp;
  /** Jovita resolution (from the compute key) -> Monid value and the most we accept per second, in micro-dollars. */
  resolutions: Readonly<Record<string, { monid: string; maxMicrosPerSecond: number }>>;
  minSeconds: number;
  maxSeconds: number;
}

export const MONID_VIDEO_ROUTES: Readonly<Record<string, MonidVideoRoute>> = {
  // Alibaba Wan 2.7 image-to-video. A first frame plus a driving voice (WAV/MP3, 2-30 s) gives a lip-synced talking video
  // that keeps the voice. 2-15 s per run, billed per output second ($0.10 at 720P on 23 Nov 2026). Talking Avatars uses it.
  'alibaba/wan2.7-i2v': {
    provider: 'alibaba',
    endpoint: '/v1/video/wan2.7-i2v',
    mode: 'talking',
    resultHosts: /(^|\.)aliyuncs\.com$/i,
    resolutions: { '720p': { monid: '720P', maxMicrosPerSecond: 100_000 } },
    minSeconds: 2,
    maxSeconds: 15,
  },
  // Kling image-to-video on Monid (founder decision, 29 Nov 2026: Kling left OpenRouter, so Create Video and
  // AI Influencer run it here). A start picture and a prompt; the output keeps the picture's shape.
  // Kling 3.0 Standard: 720p, 3-15 s, $0.126 a second with sound ($0.084 silent). Tested from a saved character.
  'kling/kling-3.0-i2v': {
    provider: 'kling',
    endpoint: '/v1/video/kling-3.0-i2v',
    mode: 'frame',
    audio: 'field',
    priceGuard: false,
    resultHosts: /(^|\.)klingai\.com$/i,
    resolutions: { '720p': { monid: '720p', maxMicrosPerSecond: 126_000 } },
    minSeconds: 3,
    maxSeconds: 15,
  },
  // Kling 4.0 Flash: 720p only, 3-20 s, sound always on, $0.0942 a second.
  'kling/kling-4.0-flash-i2v': {
    provider: 'kling',
    endpoint: '/v1/video/kling-4.0-flash-i2v',
    mode: 'frame',
    audio: 'always',
    priceGuard: false,
    resultHosts: /(^|\.)klingai\.com$/i,
    resolutions: { '720p': { monid: '720p', maxMicrosPerSecond: 94_200 } },
    minSeconds: 3,
    maxSeconds: 20,
  },
  // Kling 4.0 Flash from words alone: 720p, 3-20 s, sound always on, $0.0942 a second, 21:9, 16:9, 9:16 or 1:1.
  'kling/kling-4.0-flash-t2v': {
    provider: 'kling',
    endpoint: '/v1/video/kling-4.0-flash-t2v',
    mode: 'text',
    audio: 'always',
    priceGuard: false,
    resultHosts: /(^|\.)klingai\.com$/i,
    resolutions: { '720p': { monid: '720p', maxMicrosPerSecond: 94_200 } },
    minSeconds: 3,
    maxSeconds: 20,
  },
  // Alibaba Wan 2.7 video edit: restyle a 2-10 s clip or replace subjects, clothing or objects by instruction, with up to
  // four reference pictures. Billed per output second: $0.10 at 720P, $0.15 at 1080P (Monid listing, 9 Dec 2026).
  'alibaba/wan2.7-videoedit': {
    provider: 'alibaba',
    endpoint: '/v1/video/wan2.7-videoedit',
    mode: 'edit',
    resultHosts: /(^|\.)aliyuncs\.com$/i,
    resolutions: { '720p': { monid: '720P', maxMicrosPerSecond: 100_000 }, '1080p': { monid: '1080P', maxMicrosPerSecond: 150_000 } },
    minSeconds: 2,
    maxSeconds: 10,
  },
};

/** Reference pictures a Wan 2.7 video edit takes besides its one source clip. */
export const MONID_EDIT_MAX_REFERENCES = 4;

export function isMonidVideoModel(model: unknown): boolean {
  return typeof model === 'string' && Object.hasOwn(MONID_VIDEO_ROUTES, model);
}

export function monidVideoRoute(model: string, resolution: string): { route: MonidVideoRoute; resolution: { monid: string; maxMicrosPerSecond: number } } {
  const route = isMonidVideoModel(model) ? MONID_VIDEO_ROUTES[model]! : undefined;
  const setting = route && Object.hasOwn(route.resolutions, resolution) ? route.resolutions[resolution] : undefined;
  if (!route || !setting) throw new Error('Unsupported Monid video route');
  return { route, resolution: setting };
}

/** Seconds a talking run asks for: the voice length rounded up, at least the route minimum. */
export function monidTalkingSeconds(route: MonidVideoRoute, voiceMs: number): number {
  if (!Number.isFinite(voiceMs) || voiceMs <= 0) throw new Error('Voice length is unknown');
  return Math.max(route.minSeconds, Math.ceil(voiceMs / 1000));
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

/** Monid reports what the run cost in USD. Absent cost is pending (null); a reported zero is a real zero. */
export function monidRunCostMicros(run: Record<string, unknown>): number | null {
  // Some endpoints report the charge as billing.reportedCost in micro-dollars instead of cost in dollars.
  const reported = object(object(run.billing).reportedCost);
  if (reported.unit === 'MICRO_DOLLAR' && (reported.currency === undefined || reported.currency === 'USD')) {
    const micros = Number(reported.value);
    return Number.isSafeInteger(Math.ceil(micros)) && micros >= 0 ? Math.ceil(micros) : null;
  }
  const cost = object(run.cost);
  if (cost.currency !== undefined && cost.currency !== 'USD') return null;
  const raw = cost.value;
  if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  const micros = Math.round(value * 1_000_000);
  return Number.isSafeInteger(micros) ? micros : null;
}

/** The live per-second price Monid lists for one resolution, in micro-dollars, or null if it is not listed. */
export function monidListedMicrosPerSecond(details: Record<string, unknown>, monidResolution: string): number | null {
  const price = object(details.price);
  const variants = Array.isArray(price.variants) ? price.variants.map(object) : [];
  const variant = variants.find(row => object(row.when).resolution === monidResolution);
  const chosen = object(variant?.price);
  const amount = object(chosen.amount);
  if (chosen.unit !== 'second' || Number(chosen.per ?? 1) !== 1 || amount.currency !== 'USD') return null;
  const value = Number(amount.value);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 1_000_000);
}

/**
 * The finished video's link: Kling reports `output.status: succeeded` with `output.outputs[0].url`;
 * Alibaba reports `output.output.task_status: SUCCEEDED` with `video_url`.
 */
export function monidVideoLink(run: Record<string, unknown>): string | undefined {
  const output = object(run.output);
  if (String(output.status ?? '').toLowerCase() === 'succeeded' && Array.isArray(output.outputs)) {
    const video = output.outputs.map(object).find(item => item.type === undefined || item.type === 'video');
    if (typeof video?.url === 'string' && video.url) return video.url;
  }
  const task = object(output.output);
  if (String(task.task_status ?? '').toUpperCase() === 'SUCCEEDED' && typeof task.video_url === 'string' && task.video_url) return task.video_url;
  return undefined;
}

export type MonidVideoState = 'running' | 'completed' | 'failed';

/** A run is done only when Monid finished it and the provider task succeeded with a video. */
export function monidVideoState(run: Record<string, unknown>): MonidVideoState {
  const status = String(run.status ?? '').toUpperCase();
  if (['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'TIMED_OUT'].includes(status)) return 'failed';
  if (status !== 'COMPLETED') return 'running';
  if (monidVideoLink(run)) return 'completed';
  const task = object(object(run.output).output);
  const taskStatus = String(task.task_status ?? '').toUpperCase();
  if (taskStatus === 'SUCCEEDED' && typeof task.video_url === 'string' && task.video_url) return 'completed';
  return 'failed';
}

/** Evidence kept on the job: identity, status and cost only. The video link (a 24 h signed URL) is never stored. */
export function monidVideoEvidence(run: Record<string, unknown>): Record<string, unknown> {
  const output = object(run.output);
  const task = object(output.output);
  const usage = object(output.usage);
  const cost = monidRunCostMicros(run);
  return {
    id: typeof run.runId === 'string' ? run.runId : undefined,
    status: monidVideoState(run),
    monid_status: typeof run.status === 'string' ? run.status : undefined,
    ...(typeof task.task_id === 'string' ? { task_id: task.task_id } : {}),
    ...(typeof task.task_status === 'string' ? { task_status: task.task_status } : {}),
    ...(typeof task.code === 'string' ? { provider_code: task.code.slice(0, 80) } : {}),
    ...(typeof task.message === 'string' ? { provider_message: task.message.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 300) } : {}),
    ...(Number.isFinite(Number(usage.output_video_duration)) ? { output_seconds: Number(usage.output_video_duration) }
      : Array.isArray(output.outputs) && Number.isFinite(Number(object(output.outputs[0]).duration)) ? { output_seconds: Number(object(output.outputs[0]).duration) } : {}),
    ...(typeof output.status === 'string' && !task.task_status ? { task_status: output.status } : {}),
    ...(typeof output.message === 'string' && output.message ? { provider_message: output.message.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 300) } : {}),
    ...(Number.isFinite(Number(run.billedUnits)) ? { billed_units: Number(run.billedUnits) } : {}),
    ...(cost !== null ? { cost_micros: cost } : {}),
  };
}

/** Worker-only Monid client for asynchronous video runs. Never retries a paid POST. */
export class MonidVideoClient {
  private readonly base = 'https://api.monid.ai';

  constructor(private readonly apiKey: string, protected readonly fetcher: typeof fetch = fetch) {
    if (!apiKey.trim()) throw new Error('Monid credential required');
  }

  protected async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<{ status: number; json: Record<string, unknown> }> {
    const paid = method === 'POST' && path === '/v1/run';
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, {
        method, redirect: 'error',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json', 'x-monid-client': 'jovita-media-worker' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (paid) throw new ProviderOutcomeUnknownError('Monid run response was lost; do not resubmit', error);
      throw error;
    }
    const text = await response.text().catch(() => '');
    if (text.length > 2 * 1024 * 1024) {
      if (paid) throw new ProviderOutcomeUnknownError('Monid run response was oversized; do not resubmit');
      throw new Error('Monid response is too large');
    }
    let json: Record<string, unknown> = {};
    try { json = text ? object(JSON.parse(text)) : {}; } catch { /* an unstructured body is not kept */ }
    if (paid && (response.status >= 500 || response.status === 408 || response.status === 429 && !text)) {
      throw new ProviderOutcomeUnknownError('Monid did not prove the run outcome');
    }
    if (response.status >= 400 && response.status !== 404) {
      const error = object(json.error);
      const code = [error.code, json.code].find(value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)) as string | undefined;
      const message = [error.message, json.message, typeof json.error === 'string' ? json.error : undefined].find(value => typeof value === 'string') as string | undefined;
      throw new MediaProviderRejection(response.status, code, message?.replace(/https?:\/\/\S+/gi, '[URL]').replace(/\bBearer\s+\S+/gi, '[CREDENTIAL]').slice(0, 500));
    }
    return { status: response.status, json };
  }

  /** The endpoint's live listing (price included). Free; used as the price guard before a paid run. */
  async inspect(route: MonidVideoRoute, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { status, json } = await this.call('POST', '/v1/inspect', { provider: route.provider, endpoint: route.endpoint }, signal);
    if (status === 404) throw new Error('Monid video endpoint is not listed');
    return json;
  }

  async submitVideo(route: MonidVideoRoute, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 5000
      || (route.mode !== 'text' && !Array.isArray(body.media)) || (route.mode === 'text' && body.media !== undefined)) throw new Error('Invalid video request');
    const { status, json } = await this.call('POST', '/v1/run', { provider: route.provider, endpoint: route.endpoint, input: { body } }, signal);
    if (status === 404) throw new MediaProviderRejection(404, undefined, 'Monid video endpoint was not found');
    if (typeof json.runId !== 'string' || !RUN_ID.test(json.runId)) throw new ProviderOutcomeUnknownError('Monid run receipt has no run id; do not resubmit');
    return json;
  }

  /** The run as Monid reports it now. A run not visible yet reads as still running. */
  async videoStatus(runId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!RUN_ID.test(runId)) throw new Error('Invalid Monid run id');
    const { status, json } = await this.call('GET', `/v1/runs/${encodeURIComponent(runId)}`, undefined, signal);
    if (status === 404) return { runId, status: 'PENDING' };
    if (json.runId !== undefined && json.runId !== runId) throw new Error('Monid run identity mismatch');
    return json;
  }

  /** Downloads the finished video. Its link is short-lived and must point at the route's result storage over HTTPS. */
  async videoContent(run: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    if (monidVideoState(run) !== 'completed') throw new Error('Monid video is not ready');
    const link = String(monidVideoLink(run) ?? '');
    let url: URL;
    try { url = new URL(link); } catch { throw new Error('Monid returned an invalid video link'); }
    const route = Object.values(MONID_VIDEO_ROUTES).find(item => item.endpoint === run.endpoint);
    const hosts = route?.resultHosts ?? /(^|\.)aliyuncs\.com$/i;
    if (url.protocol !== 'https:' || !hosts.test(url.hostname) || url.username || url.password) {
      throw new Error('Monid video link is not on the expected result storage');
    }
    const response = await this.fetcher(url, {
      redirect: 'error', headers: { 'User-Agent': 'jovita-media-worker/1.0' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Monid video download failed (${response.status})`); }
    return response;
  }
}
