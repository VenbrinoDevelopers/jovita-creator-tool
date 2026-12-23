import { describe, it, expect, vi, afterEach } from 'vitest';
import { ToolComputeService } from '../../src/tools/tool-compute.service.js';
import { ToolMonidService, monidRefusalReason } from '../../src/tools/tool-monid.service.js';

const key = 'data:anyapi/tiktok.search_keyword:call';
const request = { provider: 'anyapi', endpoint: '/tiktok.search_keyword', input: { query: 'easy dinner' } };
const base = { ownerId: 'buyer', environment: 'testing', jobId: 'job_monid12345', callId: 'tt-1', kind: 'data', provider: 'monid', key, request,
  allowance: { units: 1, unitCostUsdMicros: 0, ceilingUsdMicros: 0 }, credentialCreatorId: 'creator_1' };

function service(monid: { run: ReturnType<typeof vi.fn> }) {
  const records = new Map<string, any>();
  const k = (s: any) => `${s.environment}:${s.jobId}:${s.callId}`;
  const calls = {
    create: vi.fn(async (row) => { if (records.has(k(row))) throw { code: 11000 }; records.set(k(row), { ...row }); }),
    findOne: (s: any) => ({ select: () => ({ lean: () => ({ exec: async () => records.get(k(s)) }) }) }),
    updateOne: (s: any, u: any) => ({ exec: async () => Object.assign(records.get(k(s)), u.$set) }),
  };
  return new ToolComputeService({} as never, {} as never, {} as never, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never, calls as never, {} as never, monid as never);
}

afterEach(() => vi.unstubAllGlobals());

describe('tool social data (Monid)', () => {
  it('runs an approved endpoint on the developer connection and reports cost', async () => {
    const monid = { run: vi.fn(async () => ({ result: { found: true, data: { videos: [] } }, providerCostMicros: 1200 })) };
    expect(await service(monid).execute(base)).toEqual({ found: true, data: { videos: [] }, providerCostMicros: 1200 });
    expect(monid.run.mock.calls[0]![0]).toMatchObject({ creatorId: 'creator_1', key });
  });
  it('refuses unapproved endpoints, mismatched requests, paging, other providers and platform keys', async () => {
    const monid = { run: vi.fn() };
    const s = service(monid);
    await expect(s.execute({ ...base, key: 'data:apify/some-scraper:call' })).rejects.toThrow('not approved');
    await expect(s.execute({ ...base, request: { ...request, endpoint: '/youtube.search_shorts' } })).rejects.toThrow('does not match');
    await expect(s.execute({ ...base, request: { ...request, input: { query: 'x', cursor: 'abc' } } })).rejects.toThrow('Paging');
    await expect(s.execute({ ...base, request: { ...request, input: { query: 'x', route: 'fox' } } })).rejects.toThrow('approved data route');
    await expect(s.execute({ ...base, provider: 'openrouter' })).rejects.toThrow('Monid only');
    await expect(s.execute({ ...base, credentialCreatorId: undefined })).rejects.toThrow('own Monid');
    expect(monid.run).not.toHaveBeenCalled();
  });
  it('wraps the body for Monid and polls until the run completes', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ runId: 'r1', status: 'RUNNING' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ runId: 'r1', status: 'COMPLETED', cost: { value: 0.0012, currency: 'USD' }, output: { found: true, data: { shorts: [] } } })));
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'k' })) };
    const out = await new ToolMonidService(credentials as never).run({ environment: 'testing', creatorId: 'creator_1', key: 'data:anyapi/youtube.search_shorts:call',
      request: { provider: 'anyapi', endpoint: '/youtube.search_shorts', input: { query: 'cats' } } });
    vi.useRealTimers();
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ provider: 'anyapi', endpoint: '/youtube.search_shorts', input: { body: { query: 'cats', route: 'scrapecreators' } } });
    expect(out).toEqual({ result: { found: true, data: { shorts: [] } }, providerCostMicros: 1200, providerRequestId: 'r1' });
    expect(credentials.resolveCreator).toHaveBeenCalledWith('testing', 'creator_1', 'monid');
  });
  it('caps results and refuses a run that costs more than the cap', async () => {
    const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'k' })) };
    const videos = Array.from({ length: 50 }, (_, i) => ({ id: String(i) }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ runId: 'r2', status: 'COMPLETED', cost: { value: 0.0012, currency: 'USD' }, output: { found: true, data: { videos, nextCursor: 'c' } } }))));
    const svc = new ToolMonidService(credentials as never);
    const out = await svc.run({ environment: 'testing', creatorId: 'c', key, request });
    expect((out.result.data as any).videos).toHaveLength(30);
    expect((out.result.data as any).nextCursor).toBeUndefined();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ runId: 'r3', status: 'COMPLETED', cost: { value: 0.0032, currency: 'USD' }, output: { found: true, data: { videos: [] } } }))));
    await expect(svc.run({ environment: 'testing', creatorId: 'c', key, request })).rejects.toThrow('cap');
  });
  it('allows the Instagram Reels search and user reels on their pinned routes and caps', () => {
    const search = ToolMonidService.prepare('data:anyapi/instagram.reels_search:call', { provider: 'anyapi', endpoint: '/instagram.reels_search', input: { query: 'fitness app' } });
    expect(search.input).toEqual({ query: 'fitness app', route: 'lynx' });
    expect(search.rule.maxCostMicros).toBe(1900);
    const user = ToolMonidService.prepare('data:anyapi/instagram.user_reels:call', { provider: 'anyapi', endpoint: '/instagram.user_reels', input: { handle: 'tjuicce' } });
    expect(user.input).toEqual({ handle: 'tjuicce', route: 'quokka' });
    expect(() => ToolMonidService.prepare('data:anyapi/instagram.user_reels:call', { provider: 'anyapi', endpoint: '/instagram.user_reels', input: { handle: 'x', route: 'fox' } })).toThrow('approved data route');
  });
  it('allows hashtag, sound, creator and trending searches on their pinned routes', () => {
    const tag = ToolMonidService.prepare('data:anyapi/tiktok.hashtag_videos:call', { provider: 'anyapi', endpoint: '/tiktok.hashtag_videos', input: { hashtag: 'dancechallenge' } });
    expect(tag.input).toEqual({ hashtag: 'dancechallenge', route: 'bluejay' });
    expect(ToolMonidService.prepare('data:anyapi/tiktok.song_videos:call', { provider: 'anyapi', endpoint: '/tiktok.song_videos', input: { clipId: '7458097603197029150' } }).input.route).toBe('flamingo');
    expect(ToolMonidService.prepare('data:anyapi/tiktok.profile_videos:call', { provider: 'anyapi', endpoint: '/tiktok.profile_videos', input: { handle: 'angelaandchelsea' } }).input.route).toBe('bluejay');
    const trending = ToolMonidService.prepare('data:everyinfra/tiktok/trending_hashtags:call', { provider: 'everyinfra', endpoint: '/tiktok/trending_hashtags', input: { country: 'US', time_window: '7d' } });
    expect(trending).toMatchObject({ provider: 'everyinfra', endpoint: '/tiktok/trending_hashtags', input: { country: 'US', time_window: '7d' } });
    expect(() => ToolMonidService.prepare('data:anyapi/tiktok.hashtag_videos:call', { provider: 'anyapi', endpoint: '/tiktok.hashtag_videos', input: { hashtag: 'x', route: 'fox' } })).toThrow('approved data route');
  });
  it('allows the TikTok download endpoint on its pinned cheap route', () => {
    const prepared = ToolMonidService.prepare('data:anyapi/tiktok.video_download:call', { provider: 'anyapi', endpoint: '/tiktok.video_download', input: { url: 'https://www.tiktok.com/@a/video/1' } });
    expect(prepared.input).toEqual({ url: 'https://www.tiktok.com/@a/video/1', route: 'armadillo' });
    expect(prepared.rule.maxCostMicros).toBe(800);
  });
  it("keeps Monid's own reason for a refusal, cut short", () => {
    expect(monidRefusalReason({ error: { code: 'VALIDATION_FAILED', message: 'Invalid input: Unknown route for /tiktok.search_keyword; one of: osprey' } }))
      .toBe('VALIDATION_FAILED: Invalid input: Unknown route for /tiktok.search_keyword; one of: osprey');
    expect(monidRefusalReason({})).toBe('no reason given');
    expect(monidRefusalReason({ error: { message: 'x'.repeat(900) } }).length).toBe(300);
  });
});
