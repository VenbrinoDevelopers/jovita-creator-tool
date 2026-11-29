import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { MiniappProviderCredentialService } from '../credentials/admin-credential.service.js';

/**
 * Free stock video search (Pexels, Pixabay) for unit-priced tool jobs (`data` compute
 * kind), run on the tool developer's own key. Searches only: the tool downloads the
 * chosen file itself from the provider's public file link. Each endpoint is pinned,
 * with capped input and results; the APIs are free, so the reported cost is 0.
 */
export const STOCK_TOOL_ENDPOINTS: Readonly<Record<string, { maxResults: number; listField: 'videos' | 'hits' }>> = {
  'pexels/videos.search': { maxResults: 10, listField: 'videos' },
  'pixabay/videos.search': { maxResults: 10, listField: 'hits' },
};
export const STOCK_PROVIDERS = new Set(['pexels', 'pixabay']);

const ORIGINS: Record<string, string> = { pexels: 'https://api.pexels.com', pixabay: 'https://pixabay.com' };
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ORIENTATIONS = new Set(['portrait', 'landscape', 'square']);

type Json = Record<string, unknown>;

@Injectable()
export class ToolStockService {
  constructor(private readonly credentials: MiniappProviderCredentialService) {}

  /** Checks the request against the key and returns the provider URL (without the key). */
  static prepare(key: string, request: Json): { provider: 'pexels' | 'pixabay'; url: URL; rule: (typeof STOCK_TOOL_ENDPOINTS)[string] } {
    const [, path] = key.split(':');
    if (!path || !(path in STOCK_TOOL_ENDPOINTS)) throw new BadRequestException('Data endpoint is not approved for tools');
    const provider = path.slice(0, path.indexOf('/')) as 'pexels' | 'pixabay';
    if (request.provider !== provider || request.endpoint !== `/${path.slice(provider.length + 1)}`) throw new BadRequestException('Data request does not match the approved key');
    const input = request.input as Json | undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Data request needs an input object');
    const allowed = new Set(['query', 'orientation', 'per_page']);
    if (Object.keys(input).some((field) => !allowed.has(field))) throw new BadRequestException('Stock search takes query, orientation and per_page only');
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query || query.length > 100 || /[\r\n]/.test(query)) throw new BadRequestException('Stock search needs a short query');
    if (input.orientation !== undefined && !ORIENTATIONS.has(String(input.orientation))) throw new BadRequestException('Unknown orientation');
    const rule = STOCK_TOOL_ENDPOINTS[path];
    const perPage = Math.max(3, Math.min(rule.maxResults, Number(input.per_page ?? 8) || 8));
    const url = provider === 'pexels'
      ? new URL(`${ORIGINS.pexels}/v1/videos/search`)
      : new URL(`${ORIGINS.pixabay}/api/videos/`);
    if (provider === 'pexels') {
      url.search = new URLSearchParams({ query, per_page: String(perPage), size: 'medium', ...(input.orientation ? { orientation: String(input.orientation) } : {}) }).toString();
    } else {
      url.search = new URLSearchParams({ q: query, per_page: String(perPage), safesearch: 'true', video_type: 'film' }).toString();
    }
    return { provider, url, rule };
  }

  async run(input: { environment: string; creatorId: string; key: string; request: Json; signal?: AbortSignal }): Promise<{ result: Json; providerCostMicros: number }> {
    const call = ToolStockService.prepare(input.key, input.request);
    const config = await this.credentials.resolveCreator(input.environment, input.creatorId, call.provider);
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey : '';
    if (!apiKey) throw new BadRequestException(`The tool developer has no ${call.provider} connection`);
    const url = new URL(call.url);
    if (call.provider === 'pixabay') url.searchParams.set('key', apiKey);
    const response = await fetch(url, {
      redirect: 'error',
      headers: { 'user-agent': 'jovita-broker', ...(call.provider === 'pexels' ? { authorization: apiKey } : {}) },
      signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    if (response.status === 429) throw new BadGatewayException({ code: 'DATA_PROVIDER_RATE_LIMITED', message: `${call.provider} rate limit reached` });
    if (!response.ok) throw new BadGatewayException({ code: 'DATA_PROVIDER_FAILED', message: `${call.provider} search failed (HTTP ${response.status})` });
    if (text.length > MAX_RESPONSE_BYTES) throw new BadGatewayException('Stock search response is too large');
    let body: Json;
    try { body = JSON.parse(text) as Json; } catch { throw new BadGatewayException('Stock search returned invalid JSON'); }
    const list = Array.isArray(body[call.rule.listField]) ? (body[call.rule.listField] as unknown[]).slice(0, call.rule.maxResults) : [];
    // Only the results list goes back; paging links (which can carry the key for Pixabay) are dropped.
    return { result: { [call.rule.listField]: list, total: Number(body.total_results ?? body.totalHits ?? list.length) || 0 }, providerCostMicros: 0 };
  }
}
