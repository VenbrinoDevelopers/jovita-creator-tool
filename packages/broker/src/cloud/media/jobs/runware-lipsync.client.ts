import { randomUUID } from 'node:crypto';
import { ProviderOutcomeUnknownError } from '../../saas-store/capabilities/capability-operation.types.js';
import { MediaOutputLinkError, MediaProviderRejection } from './openrouter-media.client.js';
import { MEDIA_PROVIDER_REQUEST_TIMEOUT_MS } from './media-job-timing.js';

/**
 * Lip-sync for dubbing on Runware (pay as you go), on the tool developer's own Runware key. Added 28 Nov 2026.
 * The real clip keeps everything as filmed; only the mouth is redrawn to match a new voice track.
 * Runware bills each second of the video it returns. Prices are Runware's list prices on 28 Nov 2026; a reported
 * cost above the cap is logged (Runware has no free price lookup before a run).
 */
export interface RunwareLipsyncRoute {
  model: string;
  /** Most we expect per second of output, in micro-dollars. */
  maxMicrosPerSecond: number;
  /** Longest output the route makes, in seconds. */
  maxSeconds: number;
  /** Where lip-sync settings go: Sync 2 models use providerSettings.sync, Sync 3 uses settings, P-Video takes none. */
  settings: 'sync-2' | 'sync-3' | 'none';
}

export const RUNWARE_LIPSYNC_ROUTES: Readonly<Record<string, RunwareLipsyncRoute>> = {
  // Sync lipsync-2: the standard real-footage lip-sync. $0.044 per second.
  'sync/lipsync-2': { model: 'sync:lipsync-2@1', maxMicrosPerSecond: 44_000, maxSeconds: 300, settings: 'sync-2' },
  // Sharper, studio quality. $0.0733 per second.
  'sync/lipsync-2-pro': { model: 'sync:lipsync-2-pro@1', maxMicrosPerSecond: 73_300, maxSeconds: 300, settings: 'sync-2' },
  // Newest and best; up to 300 s of audio. $0.133 per second.
  'sync/sync-3': { model: 'sync:3@0', maxMicrosPerSecond: 133_000, maxSeconds: 300, settings: 'sync-3' },
  // Pruna P-Video 2 Pro Lipsync: much cheaper ($0.0125 on sale, $0.025 list), up to 60 s and 1080p at 24 fps.
  'prunaai/p-video-2-pro-lipsync': { model: 'prunaai:p-video@2-pro-lipsync', maxMicrosPerSecond: 25_000, maxSeconds: 60, settings: 'none' },
};

export function isRunwareLipsyncModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(RUNWARE_LIPSYNC_ROUTES, model);
}

export function runwareLipsyncRoute(model: unknown): RunwareLipsyncRoute {
  if (!isRunwareLipsyncModel(model)) throw new Error('Unsupported lip-sync route');
  return RUNWARE_LIPSYNC_ROUTES[model]!;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SYNC_MODES = ['cut_off', 'remap', 'silence', 'bounce'] as const;
export type RunwareSyncMode = typeof SYNC_MODES[number];

/**
 * The exact Runware task. `cut_off` (default) keeps the clip's length and stops the voice at the end; `remap` stretches
 * or squeezes the voice to the clip's length (useful when a translation runs longer); `silence` lets the clip play on.
 * The speaking face is found automatically; obstructed faces are handled.
 */
export function runwareLipsyncTask(route: RunwareLipsyncRoute, input: { taskUUID: string; videoUrl: string; audioUrl: string; syncMode?: unknown; temperature?: unknown }): Record<string, unknown> {
  if (!UUID.test(input.taskUUID)) throw new Error('Invalid task id');
  for (const link of [input.videoUrl, input.audioUrl]) {
    let url: URL;
    try { url = new URL(link); } catch { throw new Error('Lip-sync needs video and voice links'); }
    if (url.protocol !== 'https:') throw new Error('Lip-sync links must be HTTPS');
  }
  const syncMode = input.syncMode === undefined ? 'cut_off' : String(input.syncMode);
  if (!(SYNC_MODES as readonly string[]).includes(syncMode)) throw new Error('Unsupported sync mode');
  const temperature = input.temperature === undefined ? undefined : Number(input.temperature);
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 1)) throw new Error('Expressiveness must be between 0 and 1');
  if (route.settings === 'none' && (input.syncMode !== undefined || temperature !== undefined)) throw new Error('This lip-sync model takes no settings');
  const base = {
    taskType: 'videoInference', taskUUID: input.taskUUID, model: route.model,
    inputs: { video: input.videoUrl, audio: input.audioUrl },
    deliveryMethod: 'async', outputType: 'URL', outputFormat: 'MP4', includeCost: true, numberResults: 1,
  };
  if (route.settings === 'sync-2') {
    return { ...base, providerSettings: { sync: { syncMode, activeSpeakerDetection: true, occlusionDetectionEnabled: true,
      ...(temperature !== undefined ? { temperature } : {}) } } };
  }
  if (route.settings === 'sync-3') {
    return { ...base, settings: { syncMode, mode: 'lips', occlusionDetection: true, activeSpeakerDetection: { autoDetect: true },
      ...(temperature !== undefined ? { temperature } : {}) } };
  }
  return base;
}

export type RunwareTaskState = 'running' | 'completed' | 'failed';

/** Reads one task out of a Runware response: success with a video or a sound, an error for it, or still processing. */
export function runwareTaskResult(body: Record<string, unknown>, taskUUID: string): { state: RunwareTaskState; item: Record<string, unknown> } {
  const errors = (Array.isArray(body.errors) ? body.errors : []).map(object).filter(row => row.taskUUID === taskUUID || row.taskUUID === undefined);
  if (errors.length) return { state: 'failed', item: errors[0]! };
  const rows = (Array.isArray(body.data) ? body.data : []).map(object).filter(row => row.taskUUID === taskUUID);
  const done = rows.find(row => row.status === 'success' && (typeof row.videoURL === 'string' || typeof row.audioURL === 'string'));
  if (done) return { state: 'completed', item: done };
  if (rows.some(row => row.status === 'error')) return { state: 'failed', item: rows.find(row => row.status === 'error')! };
  return { state: 'running', item: rows.at(-1) ?? {} };
}

/** Runware reports the charge in US dollars as `cost`. Absent is pending (null). */
export function runwareCostMicros(item: Record<string, unknown>): number | null {
  const value = Number(item.cost);
  if (item.cost === undefined || item.cost === null || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 1_000_000);
}

/** Evidence kept on the job: identity, state, cost and error code. The video link is never stored. */
export function runwareEvidence(state: RunwareTaskState, item: Record<string, unknown>, taskUUID: string): Record<string, unknown> {
  const cost = runwareCostMicros(item);
  return {
    id: taskUUID, status: state,
    ...(typeof item.code === 'string' ? { provider_code: item.code.slice(0, 80) } : {}),
    ...(typeof item.message === 'string' ? { provider_message: item.message.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 300) } : {}),
    ...(cost !== null ? { cost_micros: cost } : {}),
  };
}

/** Worker-only Runware client. One paid task per job, never resent: resending starts and bills a second generation. */
export class RunwareClient {
  private readonly base = 'https://api.runware.ai/v1';

  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {
    if (!apiKey.trim()) throw new Error('Runware credential required');
  }

  static newTaskId(): string { return randomUUID(); }

  private async post(tasks: Record<string, unknown>[], paid: boolean, signal?: AbortSignal): Promise<{ status: number; json: Record<string, unknown> }> {
    let response: Response;
    try {
      response = await this.fetcher(this.base, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(tasks),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (paid) throw new ProviderOutcomeUnknownError('Runware task response was lost; do not resubmit', error);
      throw error;
    }
    const text = await response.text().catch(() => '');
    if (text.length > 2 * 1024 * 1024) {
      if (paid) throw new ProviderOutcomeUnknownError('Runware response was oversized; do not resubmit');
      throw new Error('Runware response is too large');
    }
    let json: Record<string, unknown> = {};
    try { json = text ? object(JSON.parse(text)) : {}; } catch { /* an unstructured body is not kept */ }
    if (paid && (response.status >= 500 || response.status === 408)) throw new ProviderOutcomeUnknownError('Runware did not prove the task outcome');
    if (response.status >= 400) {
      const error = object((Array.isArray(json.errors) ? json.errors : [])[0]);
      const code = typeof error.code === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(error.code) ? error.code : undefined;
      const message = typeof error.message === 'string' ? error.message.replace(/https?:\/\/\S+/gi, '[URL]').replace(/\bBearer\s+\S+/gi, '[CREDENTIAL]').slice(0, 500) : undefined;
      throw new MediaProviderRejection(response.status, code, message);
    }
    return { status: response.status, json };
  }

  /** Starts the lip-sync task. A task the provider refused at once (bad input, no balance) is a plain rejection. */
  async submit(task: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    const taskUUID = String(task.taskUUID);
    const { json } = await this.post([task], true, signal);
    const { state, item } = runwareTaskResult(json, taskUUID);
    if (state === 'failed') throw new MediaProviderRejection(400, typeof item.code === 'string' ? item.code : undefined, typeof item.message === 'string' ? item.message.slice(0, 500) : undefined);
  }

  /**
   * A synchronous task (background removal of one picture): the finished row, or a rejection. A lost answer is an
   * unknown outcome and is never resent.
   */
  async runSync(task: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const taskUUID = String(task.taskUUID);
    const { json } = await this.post([task], true, signal);
    const errors = (Array.isArray(json.errors) ? json.errors : []).map(object);
    if (errors.length) {
      const error = errors[0]!;
      throw new MediaProviderRejection(400, typeof error.code === 'string' ? error.code.slice(0, 80) : undefined, typeof error.message === 'string' ? error.message.replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 500) : undefined);
    }
    const row = (Array.isArray(json.data) ? json.data : []).map(object).find(item => item.taskUUID === taskUUID);
    if (!row) throw new ProviderOutcomeUnknownError('Runware did not return the task result');
    return row;
  }

  /** The task as Runware reports it now. */
  async status(taskUUID: string, signal?: AbortSignal): Promise<{ state: RunwareTaskState; item: Record<string, unknown> }> {
    if (!UUID.test(taskUUID)) throw new Error('Invalid Runware task id');
    let json: Record<string, unknown>;
    try {
      ({ json } = await this.post([{ taskType: 'getResponse', taskUUID }], false, signal));
    } catch (error) {
      // Runware answers a status question about a failed task with HTTP 400 and the task's own error. That is the
      // task's result, not a refusal of the question: read as a refusal it was asked again and again until the job
      // was parked, with the reason thrown away each time (production, 29 Dec 2026: a Kling 4.5 video asked 50 times
      // in ten minutes, then left "running" with the person's money held). A key, money or rate answer is about us
      // and is still retried.
      if (!(error instanceof MediaProviderRejection) || error.status < 400 || error.status >= 500
        || [401, 402, 403, 408, 429].includes(error.status) || (!error.providerCode && !error.providerMessage)) throw error;
      json = { errors: [{ taskUUID, ...(error.providerCode ? { code: error.providerCode } : {}), ...(error.providerMessage ? { message: error.providerMessage } : {}) }] };
    }
    const result = runwareTaskResult(json, taskUUID);
    // A task Runware has not listed yet is still starting, not failed.
    if (result.state === 'failed' && typeof result.item.code === 'string' && /not ?found/i.test(result.item.code)) return { state: 'running', item: {} };
    return result;
  }

  /** Downloads the finished video, only from Runware's own storage over HTTPS. */
  async videoContent(item: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    let url: URL;
    try { url = new URL(String(item.videoURL)); } catch { throw new Error('Runware returned an invalid video link'); }
    if (url.protocol !== 'https:' || !/(^|\.)runware\.ai$/i.test(url.hostname) || url.username || url.password) {
      throw new MediaOutputLinkError('Runware video link is not on the expected storage');
    }
    const response = await this.fetcher(url, {
      redirect: 'error', headers: { 'User-Agent': 'jovita-media-worker/1.0' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(MEDIA_PROVIDER_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Runware video download failed (${response.status})`); }
    return response;
  }

  /** Downloads the finished sound, under the same storage rule as a video. */
  async audioContent(item: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.videoContent({ videoURL: item.audioURL }, signal);
  }
}
