import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProviderAccountStatus, runCredentialTest } from '../../src/operations/credential-test.definitions.js';

describe('approved credential-test definitions', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('tests a Monid key with an identity call only, never a wallet probe', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    await runCredentialTest('monid', { apiKey: 'key' });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.monid.ai/v1/auth/whoami');
    await expect(readProviderAccountStatus('monid', { apiKey: 'key' })).rejects.toThrow('not registered');
  });

  it.each([
    ['elevenlabs', 'https://api.elevenlabs.io/v1/user', 'xi-api-key'],
    ['recraft', 'https://external.api.recraft.ai/v1/users/me', 'authorization'],
  ])('uses the fixed %s host and configured authentication', async (provider, url, header) => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    await runCredentialTest(provider, { apiKey: 'secret' });
    expect(fetch.mock.calls[0]?.[0]).toBe(url);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has(header)).toBe(true);
  });

  it('tests a Wiro key with a free task lookup and refuses a missing key', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ errors: [], tasklist: [], result: true })));
    vi.stubGlobal('fetch', fetch);
    await runCredentialTest('wiro', { apiKey: 'key' });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.wiro.ai/v1/Task/Detail');
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-api-key')).toBe('key');
    expect(headers.has('x-signature')).toBe(false);
    await expect(runCredentialTest('wiro', {})).rejects.toThrow('API key');
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'Invalid API key' }], result: false })));
    await expect(runCredentialTest('wiro', { apiKey: 'bad' })).rejects.toThrow('credential test');
    fetch.mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(runCredentialTest('wiro', { apiKey: 'bad' })).rejects.toThrow('HTTP 401');
  });
});
