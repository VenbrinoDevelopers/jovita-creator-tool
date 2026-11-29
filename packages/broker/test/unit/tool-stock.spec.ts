import { describe, it, expect, vi, afterEach } from 'vitest';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { ToolStockService } from '../../src/tools/tool-stock.service.js';
import { runCredentialTest } from '../../src/operations/credential-test.definitions.js';

const key = 'data:pexels/videos.search:call';
const request = { provider: 'pexels', endpoint: '/videos.search', input: { query: 'coffee', orientation: 'portrait', per_page: 8 } };
const base = { ownerId: 'buyer', environment: 'testing', jobId: 'job_stock12345', callId: 'stock-1', kind: 'data', provider: 'pexels', key, request,
  allowance: { units: 1, unitCostUsdMicros: 0, ceilingUsdMicros: 0 }, credentialCreatorId: 'creator_1' };

function compute(stock: { run: ReturnType<typeof vi.fn> }) {
  const records = new Map<string, any>();
  const k = (s: any) => `${s.environment}:${s.jobId}:${s.callId}`;
  const calls = {
    create: vi.fn(async (row) => { if (records.has(k(row))) throw { code: 11000 }; records.set(k(row), { ...row }); }),
    findOne: (s: any) => ({ select: () => ({ lean: () => ({ exec: async () => records.get(k(s)) }) }) }),
    updateOne: (s: any, u: any) => ({ exec: async () => Object.assign(records.get(k(s)), u.$set) }),
  };
  return new ToolComputeService({} as never, {} as never, {} as never, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never, calls as never, {} as never, { run: vi.fn() } as never, stock as never);
}
const credentials = (apiKey = 'stock-key') => ({ resolveCreator: vi.fn(async () => ({ apiKey })) });

afterEach(() => vi.unstubAllGlobals());

describe('tool stock video search (Pexels, Pixabay)', () => {
  it('runs a pinned search on the developer connection, at no cost', async () => {
    const stock = { run: vi.fn(async () => ({ result: { videos: [{ id: 1 }], total: 1 }, providerCostMicros: 0 })) };
    expect(await compute(stock).execute(base)).toEqual({ videos: [{ id: 1 }], total: 1, providerCostMicros: 0 });
    expect(stock.run.mock.calls[0]![0]).toMatchObject({ creatorId: 'creator_1', key });
  });

  it('refuses other endpoints, a mismatched provider, extra fields, long queries and platform keys', async () => {
    const stock = { run: vi.fn() };
    const s = compute(stock);
    await expect(s.execute({ ...base, key: 'data:pexels/photos.search:call' })).rejects.toThrow('not approved');
    await expect(s.execute({ ...base, provider: 'pixabay' })).rejects.toThrow('Monid only');
    await expect(s.execute({ ...base, request: { ...request, provider: 'pixabay' } })).rejects.toThrow('does not match');
    await expect(s.execute({ ...base, request: { ...request, input: { query: 'x', page: 9 } } })).rejects.toThrow('query, orientation and per_page');
    await expect(s.execute({ ...base, request: { ...request, input: { query: 'x'.repeat(101) } } })).rejects.toThrow('short query');
    await expect(s.execute({ ...base, request: { ...request, input: { query: 'x', orientation: 'diagonal' } } })).rejects.toThrow('orientation');
    await expect(s.execute({ ...base, credentialCreatorId: undefined })).rejects.toThrow('own pexels connection');
    expect(stock.run).not.toHaveBeenCalled();
  });

  it('sends the Pexels key in Authorization and caps results', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ videos: Array.from({ length: 20 }, (_, id) => ({ id })), total_results: 500, next_page: 'https://api.pexels.com/next' })));
    vi.stubGlobal('fetch', fetch);
    const out = await new ToolStockService(credentials() as never).run({ environment: 'testing', creatorId: 'creator_1', key, request });
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://api.pexels.com/v1/videos/search?query=coffee&per_page=8&size=medium&orientation=portrait');
    expect((init.headers as Record<string, string>).authorization).toBe('stock-key');
    expect((out.result.videos as unknown[]).length).toBe(10);
    expect(out.result).not.toHaveProperty('next_page');
    expect(out.providerCostMicros).toBe(0);
  });

  it('puts the Pixabay key in the query only, and never returns it', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ totalHits: 2, hits: [{ id: 1 }, { id: 2 }] })));
    vi.stubGlobal('fetch', fetch);
    const out = await new ToolStockService(credentials('pb-key') as never).run({ environment: 'testing', creatorId: 'creator_1',
      key: 'data:pixabay/videos.search:call', request: { provider: 'pixabay', endpoint: '/videos.search', input: { query: 'ocean waves' } } });
    const url = new URL(String((fetch.mock.calls[0] as unknown as [URL])[0]));
    expect(url.origin + url.pathname).toBe('https://pixabay.com/api/videos/');
    expect(url.searchParams.get('key')).toBe('pb-key');
    expect(url.searchParams.get('q')).toBe('ocean waves');
    expect(JSON.stringify(out)).not.toContain('pb-key');
  });

  it('reports a rate limit and a missing connection clearly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429 })));
    await expect(new ToolStockService(credentials() as never).run({ environment: 'testing', creatorId: 'c', key, request })).rejects.toThrow('rate limit');
    await expect(new ToolStockService(credentials('') as never).run({ environment: 'testing', creatorId: 'c', key, request })).rejects.toThrow('no pexels connection');
  });

  it('tests a Pexels or Pixabay key with one fixed tiny search', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    await runCredentialTest('pexels', { apiKey: 'k1' });
    expect(String(fetch.mock.calls[0]![0])).toBe('https://api.pexels.com/v1/videos/popular?per_page=1');
    expect(new Headers((fetch.mock.calls[0] as any)[1].headers).get('authorization')).toBe('k1');
    await runCredentialTest('pixabay', { apiKey: 'k2' });
    expect(new URL(String(fetch.mock.calls[1]![0])).searchParams.get('key')).toBe('k2');
  });
});
