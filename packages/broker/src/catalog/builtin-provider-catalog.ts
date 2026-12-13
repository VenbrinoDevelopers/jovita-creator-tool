import { providerCatalog } from '@jovita-ai/provider-catalog';

/** Broker metadata comes from the same reviewed catalog that generates SDK names. */
export const BUILTIN_PROVIDER_CATALOG = [
  ...providerCatalog.providers.map(provider => ({
    profileId: provider.brokerProviderId,
    name: provider.name,
    category: provider.category,
    summary: provider.summary,
    docsUrl: provider.docsUrl,
    baseUrl: provider.baseUrl,
    authMethod: provider.authMethod,
    timeoutMs: provider.timeoutMs,
    providerCostNote: provider.providerCostNote,
  })),
  { ...providerCatalog.providers.find(provider => provider.id === 'cloudflare')!,
    profileId: 'jovita-product-capture', name: 'Product Capture' },
  { profileId: 'openai', name: 'OpenAI', category: 'image', summary: 'Direct GPT Image generation for tool jobs.', docsUrl: 'https://developers.openai.com/api/docs/guides/image-generation', baseUrl: 'https://api.openai.com', authMethod: 'bearer', timeoutMs: 300000, providerCostNote: 'Use the approved versioned image price item.' },
  { profileId: 'monid', name: 'Monid', category: 'data', summary: 'Real TikTok and YouTube posts and numbers for tool jobs.', docsUrl: 'https://monid.ai/', baseUrl: 'https://api.monid.ai', authMethod: 'bearer', timeoutMs: 120_000, providerCostNote: 'Monid bills the connected account per run.' },
  { profileId: 'pexels', name: 'Pexels', category: 'data', summary: 'Free stock video search for tool jobs (b-roll).', docsUrl: 'https://www.pexels.com/api/documentation/', baseUrl: 'https://api.pexels.com', authMethod: 'header', timeoutMs: 30_000, providerCostNote: 'Free API; 200 requests an hour by default.' },
  { profileId: 'pixabay', name: 'Pixabay', category: 'data', summary: 'Free stock video search for tool jobs (b-roll).', docsUrl: 'https://pixabay.com/api/docs/', baseUrl: 'https://pixabay.com', authMethod: 'header', timeoutMs: 30_000, providerCostNote: 'Free API; 100 requests a minute.' },
  { profileId: 'wiro', name: 'Wiro', category: 'video', summary: 'Seedance 2.5 Uncensored video (photoreal people) for tool jobs.', docsUrl: 'https://wiro.ai/models/bytedance/seedance-2-5-uncensored', baseUrl: 'https://api.wiro.ai', authMethod: 'header', timeoutMs: 120_000, providerCostNote: 'Wiro bills the connected account from token usage per run.' },
  { profileId: 'runware', name: 'Runware', category: 'video', summary: 'Lip-sync for dubbing (Sync lipsync-2, 2 Pro, Sync 3, P-Video) and background removal (BiRefNet, Bria RMBG 2.0, Recraft; Bria video) for tool jobs.', docsUrl: 'https://runware.ai/docs/models/sync-lipsync-2', baseUrl: 'https://api.runware.ai', authMethod: 'bearer', timeoutMs: 120_000, providerCostNote: 'Runware bills the connected account per second of video returned (pay as you go).' },
  { profileId: 'elevenlabs', name: 'ElevenLabs', category: 'voice',
    summary: 'Voice and audio generation.', docsUrl: 'https://elevenlabs.io/docs',
    baseUrl: 'https://api.elevenlabs.io/', authMethod: 'header', timeoutMs: 120_000,
    providerCostNote: 'Audio routes can bill by seconds or provider credits.' },
];

export function builtinProviderBaseUrl(profileId: string): string {
  const profile = BUILTIN_PROVIDER_CATALOG.find(item => item.profileId === profileId);
  if (!profile?.baseUrl) throw new Error(`Built-in provider has no approved origin: ${profileId}`);
  return profile.baseUrl.replace(/\/$/, '');
}
