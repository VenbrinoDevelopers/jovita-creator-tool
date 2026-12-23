import { BadGatewayException, BadRequestException, Injectable, Logger } from '@nestjs/common';
import { MiniappProviderCredentialService } from '../credentials/admin-credential.service.js';
import { reportedProviderCostMicros } from '../operations/provider-cost.js';

/**
 * Social data for unit-priced tool jobs (`data` compute kind), run on the tool
 * developer's own Monid connection. Only reviewed endpoints are allowed, and the
 * compute key must name the exact endpoint: `data:<provider>/<endpoint>:call`.
 */
/**
 * Each endpoint is pinned to one route (one fixed Monid price per call) with a
 * hard cap on results and on the reported cost. A run that reports more than
 * the cap fails the call instead of passing an unexpected charge on silently.
 *
 * 23 Dec 2026: Monid retired the routes giraffe, bison, owl, koala and (for YouTube captions) quokka, and answered
 * HTTP 400 "Unknown route" for them. Each replacement below was tried once on that day; the price it reported is in
 * the comment. `monid inspect -p anyapi -e /<endpoint>` lists the routes an endpoint has today.
 */
export const MONID_TOOL_ENDPOINTS: Readonly<Record<string, { route?: string; maxInputBytes: number; maxResults: number; maxCostMicros: number; listField?: string; outputList?: string }>> = {
  // armadillo: $0.00029, views, likes and creator followers on every row.
  'anyapi/tiktok.search_keyword': { route: 'armadillo', maxInputBytes: 2048, maxResults: 30, maxCostMicros: 1200, listField: 'videos' },
  // scrapecreators: $0.0012, with view counts (albatross at $0.00069 returned none; lemur returned no rows).
  'anyapi/youtube.search_shorts': { route: 'scrapecreators', maxInputBytes: 2048, maxResults: 30, maxCostMicros: 1200, listField: 'shorts' },
  'anyapi/tiktok.video_transcript': { route: 'flamingo', maxInputBytes: 2048, maxResults: 1, maxCostMicros: 1100 },
  // A short-lived MP4 link for one TikTok, so a video model can watch it in the same job.
  // armadillo: $0.00012, link on TikTok's own video servers (albatross gave a tiktok.com page link, which tools refuse).
  'anyapi/tiktok.video_download': { route: 'armadillo', maxInputBytes: 2048, maxResults: 1, maxCostMicros: 800 },
  'anyapi/youtube.video_transcript': { route: 'albatross', maxInputBytes: 2048, maxResults: 1, maxCostMicros: 1000 },
  // Instagram Reels by keyword ($0.00188 on lynx) and one account's recent reels ($0.0008 on quokka); both return view counts and a playable mp4 link.
  'anyapi/instagram.reels_search': { route: 'lynx', maxInputBytes: 2048, maxResults: 30, maxCostMicros: 1900, listField: 'reels' },
  'anyapi/instagram.user_reels': { route: 'quokka', maxInputBytes: 2048, maxResults: 30, maxCostMicros: 800, listField: 'reels' },
  // Find viral UGC search kinds (each tried once on 23 Dec 2026): a hashtag's videos ($0.0009 on bluejay), a sound's videos
  // ($0.00045 on flamingo), one creator's recent videos ($0.00025 on bluejay; osprey returned nothing) and a country's
  // trending hashtags ($0.000806, 29 Nov 2026).
  'anyapi/tiktok.hashtag_videos': { route: 'bluejay', maxInputBytes: 1024, maxResults: 20, maxCostMicros: 1200, listField: 'items' },
  'anyapi/tiktok.song_videos': { route: 'flamingo', maxInputBytes: 1024, maxResults: 30, maxCostMicros: 700, listField: 'videos' },
  'anyapi/tiktok.profile_videos': { route: 'bluejay', maxInputBytes: 1024, maxResults: 30, maxCostMicros: 600, listField: 'videos' },
  'everyinfra/tiktok/trending_hashtags': { maxInputBytes: 1024, maxResults: 20, maxCostMicros: 900, outputList: 'results' },
  // Free voice libraries, to find a voice id for Monid sound (voice change, dubbing, voiceover). Added 28 Nov 2026.
  'heygen/voices': { maxInputBytes: 1024, maxResults: 100, maxCostMicros: 0, outputList: 'data' },
  'fishaudio/voices': { maxInputBytes: 1024, maxResults: 100, maxCostMicros: 0, outputList: 'items' },
  'elevenlabs/voices': { maxInputBytes: 1024, maxResults: 200, maxCostMicros: 0, outputList: 'voices' },
};

const BASE_URL = 'https://api.monid.ai';
const POLL_MS = 1000;
const MAX_POLLS = 90;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

type Json = Record<string, unknown>;

/** Monid's own words for a refusal (`error.code: error.message`), cut short, so the log says why. Never holds a key. */
export function monidRefusalReason(json: Json): string {
  const error = json.error && typeof json.error === 'object' && !Array.isArray(json.error) ? json.error as Json : json;
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message : '';
  return [code, message].filter(Boolean).join(': ').replace(/\s+/g, ' ').slice(0, 300) || 'no reason given';
}

@Injectable()
export class ToolMonidService {
  private readonly logger = new Logger(ToolMonidService.name);

  constructor(private readonly credentials: MiniappProviderCredentialService) {}

  /** Validates the request against the key and returns `{ endpoint, input }` for Monid. */
  static prepare(key: string, request: Json): { provider: string; endpoint: string; input: Json; rule: (typeof MONID_TOOL_ENDPOINTS)[string] } {
    const [, path] = key.split(':');
    if (!path || !(path in MONID_TOOL_ENDPOINTS)) throw new BadRequestException('Data endpoint is not approved for tools');
    const slash = path.indexOf('/');
    const provider = path.slice(0, slash);
    const endpoint = `/${path.slice(slash + 1)}`;
    if (request.provider !== provider || request.endpoint !== endpoint) throw new BadRequestException('Data request does not match the approved key');
    const input = request.input;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Data request needs an input object');
    if (Buffer.byteLength(JSON.stringify(input)) > MONID_TOOL_ENDPOINTS[path].maxInputBytes) throw new BadRequestException('Data request input is too large');
    if ('cursor' in (input as Json)) throw new BadRequestException('Paging is not allowed in tool data requests');
    const rule = MONID_TOOL_ENDPOINTS[path];
    const asked = (input as Json).route;
    if (asked !== undefined && asked !== rule.route) throw new BadRequestException('Only the approved data route is allowed');
    return { provider, endpoint, input: { ...(input as Json), ...(rule.route ? { route: rule.route } : {}) }, rule };
  }

  async run(input: { environment: string; creatorId: string; key: string; request: Json; signal?: AbortSignal }): Promise<{ result: Json; providerCostMicros: number; providerRequestId?: string }> {
    const call = ToolMonidService.prepare(input.key, input.request);
    const config = await this.credentials.resolveCreator(input.environment, input.creatorId, 'monid');
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey : '';
    if (!apiKey) throw new BadRequestException('The tool developer has no Monid connection');
    const send = async (method: 'GET' | 'POST', path: string, body?: Json): Promise<{ status: number; json: Json }> => {
      const response = await fetch(`${BASE_URL}${path}`, {
        method, redirect: 'error',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'x-monid-client': 'jovita-broker' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new BadGatewayException('Monid response is too large');
      let json: Json = {};
      try { json = text ? JSON.parse(text) as Json : {}; } catch { throw new BadGatewayException('Monid returned invalid JSON'); }
      return { status: response.status, json };
    };
    const started = await send('POST', '/v1/run', { provider: call.provider, endpoint: call.endpoint, input: { body: call.input } });
    if (started.status >= 400) {
      this.logger.warn(`tool_data_refused endpoint=${call.provider}${call.endpoint} route=${call.rule.route ?? 'default'} status=${started.status} reason=${monidRefusalReason(started.json)}`);
      throw new BadGatewayException({ code: 'DATA_PROVIDER_FAILED', message: `Monid refused the run (HTTP ${started.status})` });
    }
    let run = started.json;
    const runId = typeof run.runId === 'string' ? run.runId : undefined;
    for (let i = 0; i < MAX_POLLS && runId && !['COMPLETED', 'FAILED'].includes(String(run.status)); i++) {
      await new Promise(resolve => setTimeout(resolve, POLL_MS));
      const polled = await send('GET', `/v1/runs/${encodeURIComponent(runId)}`);
      if (polled.status === 404) continue;
      if (polled.status >= 400) throw new BadGatewayException({ code: 'DATA_PROVIDER_FAILED', message: `Monid run lookup failed (HTTP ${polled.status})` });
      run = polled.json;
    }
    if (String(run.status) === 'FAILED') {
      this.logger.warn(`tool_data_failed endpoint=${call.provider}${call.endpoint} route=${call.rule.route ?? 'default'} run=${runId ?? 'none'} reason=${monidRefusalReason(run)}`);
      throw new BadGatewayException({ code: 'DATA_PROVIDER_FAILED', message: 'Monid run failed' });
    }
    if (String(run.status) !== 'COMPLETED') throw new BadGatewayException({ code: 'DATA_PROVIDER_TIMEOUT', message: 'Monid run did not finish in time' });
    const cost = reportedProviderCostMicros(run);
    if (cost > call.rule.maxCostMicros) throw new BadGatewayException({ code: 'DATA_COST_OVER_CAP', message: `Monid reported $${(cost / 1e6).toFixed(4)} for one call; the cap is $${(call.rule.maxCostMicros / 1e6).toFixed(4)}` });
    const output = run.output && typeof run.output === 'object' && !Array.isArray(run.output) ? { ...(run.output as Json) } : { found: false, data: null };
    const data = output.data && typeof output.data === 'object' && !Array.isArray(output.data) ? { ...(output.data as Json) } : undefined;
    if (data && call.rule.listField && Array.isArray(data[call.rule.listField])) {
      const { nextCursor: _ignored, ...kept } = data;
      kept[call.rule.listField] = (data[call.rule.listField] as unknown[]).slice(0, call.rule.maxResults);
      output.data = kept;
    }
    if (call.rule.outputList && Array.isArray(output[call.rule.outputList])) {
      output[call.rule.outputList] = (output[call.rule.outputList] as unknown[]).slice(0, call.rule.maxResults);
    }
    return { result: output, providerCostMicros: cost, providerRequestId: runId };
  }
}
