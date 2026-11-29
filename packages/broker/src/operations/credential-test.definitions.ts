import { BadRequestException, BadGatewayException } from '@nestjs/common';
import { builtinProviderBaseUrl } from '../catalog/builtin-provider-catalog.js';
import { wiroCredentials } from '../cloud/media/jobs/wiro-video.client.js';

type CredentialTestDefinition = Readonly<{
  providerId: string;
  method: 'GET' | 'HEAD' | 'POST';
  path: string;
  /** raw-authorization: the key itself in Authorization (Pexels); query-key: ?key= (Pixabay). */
  /** wiro-key: the key in x-api-key (a Wiro project set to "API Key Only"), sent as a POST with a JSON body. */
  auth: 'bearer' | 'xi-api-key' | 'raw-authorization' | 'query-key' | 'wiro-key' | 'runware-key';
  maxKeyLength: number;
  accountStatus?: { path: string; balanceField: string; currencyField: string;
    balanceScale: number; maxBalance: number };
}>;

/** Fixed, reviewed probes. A creator's test never supplies a URL or auth header. */
const DEFINITIONS: Readonly<Record<string, CredentialTestDefinition>> = {
  openai: { providerId: 'openai', method: 'GET', path: '/v1/models', auth: 'bearer', maxKeyLength: 500 },
  elevenlabs: { providerId: 'elevenlabs', method: 'GET', path: '/v1/user',
    auth: 'xi-api-key', maxKeyLength: 500 },
  recraft: { providerId: 'recraft', method: 'GET', path: '/users/me',
    auth: 'bearer', maxKeyLength: 500 },
  monid: { providerId: 'monid', method: 'GET', path: '/v1/auth/whoami', auth: 'bearer', maxKeyLength: 500 },
  // Free stock video search for tool jobs (Short Clips b-roll); one tiny search proves the key.
  pexels: { providerId: 'pexels', method: 'GET', path: '/v1/videos/popular?per_page=1', auth: 'raw-authorization', maxKeyLength: 200 },
  pixabay: { providerId: 'pixabay', method: 'GET', path: '/api/videos/?q=ocean&per_page=3', auth: 'query-key', maxKeyLength: 200 },
  // Seedance 2.5 Uncensored video on the developer's own Wiro account. A task lookup is free and proves the key.
  wiro: { providerId: 'wiro', method: 'POST', path: '/v1/Task/Detail', auth: 'wiro-key', maxKeyLength: 500 },
  // Lip-sync on the developer's own Runware account. Looking up a task that cannot exist is free and proves the key.
  runware: { providerId: 'runware', method: 'POST', path: '/v1', auth: 'runware-key', maxKeyLength: 500 },
};

export const credentialFields = [{ key: 'apiKey', label: 'API key', type: 'secret' as const, required: true }];

export function hasCredentialTest(providerId: string): boolean { return providerId in DEFINITIONS; }
export function hasAccountStatusDefinition(providerId: string): boolean {
  return Boolean(DEFINITIONS[providerId]?.accountStatus);
}

export function validateCredentialDefinition(providerId: string, config: Record<string, unknown>): void {
  const definition = DEFINITIONS[providerId];
  if (!definition) throw new BadRequestException(`Provider credential test is not registered: ${providerId}`);
  if (definition.auth === 'wiro-key') {
    try { wiroCredentials(config); } catch (error) { throw new BadRequestException((error as Error).message); }
    return;
  }
  const apiKey = config.apiKey;
  if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > definition.maxKeyLength || /[\r\n]/.test(apiKey)) {
    throw new BadRequestException(`${providerId} apiKey is required`);
  }
}

export async function runCredentialTest(providerId: string, config: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  validateCredentialDefinition(providerId, config);
  const definition = DEFINITIONS[providerId]!;
  if (definition.auth === 'wiro-key') return runWiroCredentialTest(definition, config, signal);
  if (definition.auth === 'runware-key') return runRunwareCredentialTest(definition, config, signal);
  const url = new URL(`${builtinProviderBaseUrl(providerId)}${definition.path}`);
  if (definition.auth === 'query-key') url.searchParams.set('key', String(config.apiKey));
  const headers: Record<string, string> = definition.auth === 'bearer'
    ? { authorization: `Bearer ${String(config.apiKey)}` }
    : definition.auth === 'raw-authorization' ? { authorization: String(config.apiKey) }
    : definition.auth === 'xi-api-key' ? { 'xi-api-key': String(config.apiKey) } : {};
  const response = await fetch(String(url), { method: definition.method, headers, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  await response.body?.cancel();
  if (!response.ok) throw new BadGatewayException({ code: 'PROVIDER_CREDENTIAL_TEST_FAILED',
    message: `${providerId} credential test returned HTTP ${response.status}` });
}

/**
 * Looks up a task id that cannot exist. A good key gets an ordinary answer (no task); a bad key gets HTTP 401
 * or an error about the key. Nothing is run or billed.
 */
/** A free task lookup with the key. A good key gets an ordinary answer (no such task); a bad key gets HTTP 401/403. */
async function runRunwareCredentialTest(definition: CredentialTestDefinition, config: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`${builtinProviderBaseUrl('runware')}${definition.path}`, {
    method: 'POST', redirect: 'error', body: JSON.stringify([{ taskType: 'getResponse', taskUUID: '00000000-0000-4000-8000-000000000000' }]),
    headers: { authorization: `Bearer ${String(config.apiKey)}`, 'content-type': 'application/json' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  const text = (await response.text().catch(() => '')).slice(0, 4096);
  if (response.status === 401 || response.status === 403 || /invalid ?api ?key|unauthori[sz]ed|authenticat/i.test(text)) {
    throw new BadGatewayException({ code: 'PROVIDER_CREDENTIAL_TEST_FAILED', message: `runware credential test returned HTTP ${response.status}` });
  }
}

async function runWiroCredentialTest(definition: CredentialTestDefinition, config: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  const { apiKey } = wiroCredentials(config);
  const response = await fetch(`${builtinProviderBaseUrl('wiro')}${definition.path}`, {
    method: 'POST', redirect: 'error', body: JSON.stringify({ taskid: '0' }),
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  const text = (await response.text().catch(() => '')).slice(0, 4096);
  if (!response.ok || /unauthori[sz]ed|signature|invalid (api )?key|api ?key (is )?(invalid|not)|forbidden|authenticat/i.test(text)) {
    throw new BadGatewayException({ code: 'PROVIDER_CREDENTIAL_TEST_FAILED', message: `wiro credential test returned HTTP ${response.status}` });
  }
}

export async function readProviderAccountStatus(providerId: string, config: Record<string, unknown>, signal?: AbortSignal) {
  validateCredentialDefinition(providerId, config);
  const definition = DEFINITIONS[providerId];
  const status = definition?.accountStatus;
  if (!status) throw new BadRequestException(`Provider account status is not registered: ${providerId}`);
  const response = await fetch(`${builtinProviderBaseUrl(providerId)}${status.path}`, {
    method: 'GET', headers: { authorization: `Bearer ${String(config.apiKey)}` }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) { await response.body?.cancel(); throw new BadGatewayException('Provider account status failed'); }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 32_768) { await response.body?.cancel(); throw new BadGatewayException('Provider account response is too large'); }
    parts.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new BadGatewayException('Provider returned invalid account status'); }
  const field = (path: string) => path.split('.').reduce<unknown>((value, key) => value
    && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)[key] : undefined, body);
  const balance = Number(field(status.balanceField));
  if (!Number.isFinite(balance) || balance < 0 || balance > status.maxBalance) {
    throw new BadGatewayException('Provider returned an invalid account balance');
  }
  return { providerId, balanceMicros: Math.ceil(balance * status.balanceScale),
    currency: String(field(status.currencyField) ?? 'USD') };
}
