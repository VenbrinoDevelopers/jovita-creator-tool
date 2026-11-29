import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Agent } from 'undici';
import { MiniappProviderCredentialService } from '../credentials/admin-credential.service.js';
import { fetchJson, required } from '../cloud/saas-store/capabilities/capability-utils.js';

const dispatcher = new Agent({ pipelining: 0 });

/** Direct image execution with an approved price key, on the developer's key when given, else the environment's. */
@Injectable()
export class ToolImageProviderService {
  constructor(private readonly credentials: MiniappProviderCredentialService) {}

  async generate(input: { environment: string; ownerId: string; key: string; request: Record<string, unknown>; credentialCreatorId?: string }) {
    const [, model, setting] = input.key.split(':');
    const match = /^(low|medium|high)-(1024)$/.exec(setting ?? '');
    if (!model?.startsWith('openai/gpt-image-') || !match) throw new BadRequestException('Unsupported direct image price item');
    const request = input.request;
    const allowed = new Set(['model', 'prompt', 'n', 'quality', 'size', 'background']);
    if (Object.keys(request).some((key) => !allowed.has(key))) throw new BadRequestException('Unsupported direct image field');
    const quality = match[1]!;
    const size = '1024x1024';
    if (request.quality !== undefined && request.quality !== quality || request.size !== undefined && request.size !== size) throw new BadRequestException('Image settings differ from the approved price item');
    if (typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 32000) throw new BadRequestException('An image prompt is required');
    if (request.background !== undefined && !['auto', 'opaque', 'transparent'].includes(String(request.background))) throw new BadRequestException('Invalid image background');
    const config = input.credentialCreatorId
      ? await this.credentials.resolveCreator(input.environment, input.credentialCreatorId, 'openai')
      : await this.credentials.resolveEnvironment(input.environment, 'openai');
    const response = await fetchJson('https://api.openai.com/v1/images/generations', {
      method: 'POST', headers: { Authorization: `Bearer ${required(config.apiKey, 'OpenAI apiKey')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model.slice('openai/'.length), prompt: request.prompt, n: request.n,
        quality, size, background: request.background ?? 'auto', output_format: 'png',
        safety_identifier: createHash('sha256').update(input.ownerId).digest('hex') }),
    }, { timeoutMs: 300000, maxResponseBytes: 10 * 1024 * 1024, dispatcher });
    // Image API usage contains token counts, not a dollar amount. Do not invent
    // an actual provider bill; the server retains its approved cost ceiling.
    return { result: response.body };
  }
}
