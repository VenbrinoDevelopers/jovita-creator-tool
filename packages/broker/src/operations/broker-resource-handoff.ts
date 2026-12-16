import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { isResourceReference, readResourceContract, resourceReference, validateResourceSchema,
  type ResourceContract } from '@jovita-ai/runtime';
import type { ResourceStorage, StoredResource, MediaProcessingService } from '../contracts/platform-ports.js';
import type { RuntimeOperationPlan } from './broker-operation-plan.js';
import { BrokerHttpTransport } from './broker-http-transport.js';
import { ProviderFile } from './provider-file.js';
import { validMediaSourceSignature } from '../cloud/media/jobs/media-source.service.js';

const MAX_RESOURCES = 32;
export class ProviderResourceInvalidError extends BadGatewayException {
  constructor(message = 'Provider resource does not match its declared format') {
    super({ code: 'PROVIDER_INVALID_RESOURCE', message });
  }
}
const MIME_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf',
  'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json',
};

/** File transfer is independent of any named provider, tool, or Remix workflow. */
export class BrokerResourceHandoff {
  constructor(private readonly storage: ResourceStorage, private readonly transport: BrokerHttpTransport,
    private readonly processing?: MediaProcessingService) {}

  async prepareInput(operation: RuntimeOperationPlan, payload: Record<string, unknown>, ownerId?: string, requestTimeoutMs = 0) {
    validateResourceSchema(operation.inputSchema, 'input');
    const resolved = new Map<string, Promise<StoredResource & { url: string }>>();
    const bytes = new Map<string, Promise<Buffer>>();
    let count = 0;
    let byteBudget = 0;
    return await this.walk(operation.inputSchema, payload, async (spec, value) => {
      if (spec.direction !== 'input' || !ownerId || !isResourceReference(value) || ++count > MAX_RESOURCES) {
        throw new BadRequestException('Use an owned Jovita resource for this file input');
      }
      const key = `${value.attachmentId}:${spec.urlTtlSeconds}`;
      const fetchWindow = Math.ceil((requestTimeoutMs + (operation.poll
        ? operation.poll.intervalMs * operation.poll.maxAttempts : 0)) / 1000) + 60;
      if (spec.delivery === 'url' && spec.urlTtlSeconds < fetchWindow) {
        throw new BadRequestException('Resource link lifetime does not cover the provider execution window');
      }
      if (!resolved.has(key)) resolved.set(key,
        this.storage.resolveProviderResource(ownerId, value.attachmentId, spec.urlTtlSeconds));
      const source = await resolved.get(key)!;
      this.assertSource(source, spec);
      if (spec.delivery === 'url') return source.url;
      byteBudget += source.size;
      if (byteBudget > operation.maxRequestBytes) throw new BadRequestException('Resource files exceed the operation request limit');
      if (!bytes.has(value.attachmentId)) bytes.set(value.attachmentId,
        this.storage.readProviderResource(ownerId, value.attachmentId, Math.min(spec.maxBytes, operation.maxRequestBytes)));
      const content = await bytes.get(value.attachmentId)!;
      if (content.length !== source.size || createHash('sha256').update(content).digest('hex') !== source.sha256) {
        throw new BadRequestException('Resource contents changed');
      }
      if (spec.delivery === 'base64') return content.toString('base64');
      if (spec.delivery === 'multipart' && operation.executionKind !== 'http-multipart'
        || spec.delivery === 'binary' && operation.executionKind !== 'http-binary') {
        throw new BadRequestException('Resource delivery does not match the operation transport');
      }
      return new ProviderFile(content, source.fileName, source.mimeType);
    }) as Record<string, unknown>;
  }

  hasOutputs(schema: Record<string, unknown>) { return validateResourceSchema(schema, 'output') > 0; }

  async persistOutputs(schema: Record<string, unknown>, result: unknown, ownerId: string, executionKey: string,
    onStored?: (source: StoredResource) => void) {
    validateResourceSchema(schema, 'output');
    if (!ownerId || !executionKey) throw new BadGatewayException('Provider resource delivery requires an owner and call ID');
    let count = 0;
    return this.walk(schema, result, async (spec, value, path) => {
      if (spec.direction !== 'output' || ++count > MAX_RESOURCES || typeof value !== 'string') {
        throw new ProviderResourceInvalidError();
      }
      if (!MIME_EXT[spec.mimeType]) throw new ProviderResourceInvalidError();
      const sourceKey = `broker:resource:${createHash('sha256').update(executionKey).update('\0').update(JSON.stringify(path)).digest('hex')}`;
      const existing = await this.storage.findProviderResource(ownerId, sourceKey);
      if (existing) { this.assertSource(existing, spec); onStored?.(existing); return this.reference(existing); }
      const directory = await mkdtemp(join(tmpdir(), 'jovita-resource-'));
      try {
        const filePath = join(directory, 'result');
        let size: number;
        let sha256: string;
        if (spec.encoding === 'url') {
          const staged = await this.transport.stageResource(value, filePath, spec.maxBytes, spec.mimeType);
          size = staged.size; sha256 = staged.sha256;
        } else {
          // Bound before decoding; reject non-canonical base64 and data URLs.
          // A repeated capture-group validator overflows V8's regexp stack on
          // otherwise valid large images. Scan the alphabet without nested
          // repetition; the round-trip below enforces canonical padding/bits.
          if (value.length > Math.ceil(spec.maxBytes / 3) * 4 || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) {
            throw new ProviderResourceInvalidError('Provider resource exceeds its limit or is not base64');
          }
          const content = Buffer.from(value, 'base64');
          if (!content.length || content.length > spec.maxBytes || content.toString('base64') !== value) {
            throw new ProviderResourceInvalidError('Provider resource exceeds its limit or is not canonical base64');
          }
          size = content.length; sha256 = createHash('sha256').update(content).digest('hex');
          await writeFile(filePath, content, { flag: 'wx', mode: 0o600 });
        }
        try { await this.validateFile(filePath, spec); }
        catch { throw new ProviderResourceInvalidError(`Provider ${spec.mimeType === 'application/pdf' ? 'PDF' : spec.kind} is invalid`); }
        const stored = await this.storage.storeWorkerOutput(ownerId, { path: filePath,
          size, sha256, kind: spec.kind, mimeType: spec.mimeType,
          fileName: `result.${MIME_EXT[spec.mimeType]}`, sourceKey,
          expiresAt: new Date(Date.now() + spec.retentionSeconds * 1000) });
        this.assertSource(stored, spec);
        onStored?.(stored);
        return this.reference(stored);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }

  private reference(source: StoredResource) {
    return { ...resourceReference(source.attachmentId), kind: source.kind, mimeType: source.mimeType,
      size: source.size, sha256: source.sha256 };
  }

  private assertSource(source: StoredResource, spec: ResourceContract) {
    if (!source || source.kind !== spec.kind || !Number.isSafeInteger(source.size)
      || source.size < 1 || source.size > spec.maxBytes || !/^[a-f0-9]{64}$/.test(source.sha256)
      || (spec.direction === 'output' && source.mimeType !== spec.mimeType)) {
      throw new BadRequestException('Resource is unavailable or does not match the declared file type and limit');
    }
  }

  private async validateFile(path: string, spec: Extract<ResourceContract, { direction: 'output' }>) {
    if (spec.kind === 'image') {
      // Only the header is read here. Upscale makes pictures up to 64 MP (8192 x 8192), so the limit sits just above that.
      const metadata = await sharp(path, { limitInputPixels: 70_000_000 }).metadata();
      const format = spec.mimeType === 'image/jpeg' ? 'jpeg' : spec.mimeType.split('/')[1];
      if (!metadata.width || !metadata.height || metadata.format !== format) throw new BadGatewayException('Provider image format is invalid');
    } else if (spec.kind === 'audio' || spec.kind === 'video') {
      const file = await open(path, 'r');
      const bytes = Buffer.alloc(16);
      try { await file.read(bytes, 0, bytes.length, 0); }
      finally { await file.close(); }
      if (!validMediaSourceSignature(spec.mimeType, bytes) || !this.processing) throw new BadGatewayException('Provider media format is invalid');
      await this.processing.probe(path, spec.kind);
    } else {
      const bytes = await readFile(path);
      if (spec.mimeType === 'application/pdf') {
        if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-' || !bytes.subarray(-1024).includes(Buffer.from('%%EOF'))) {
          throw new BadGatewayException('Provider PDF is invalid');
        }
      } else {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) throw new BadGatewayException('Provider text document is invalid');
        if (spec.mimeType === 'application/json') JSON.parse(text);
      }
    }
  }

  private async walk(schema: any, value: unknown,
    visit: (spec: ResourceContract, value: unknown, path: Array<string | number>) => Promise<unknown>,
    path: Array<string | number> = []): Promise<unknown> {
    if (path.length > 32) throw new BadRequestException('Resource input is too deeply nested');
    const spec = readResourceContract(schema);
    if (spec) return visit(spec, value, path);
    if (isResourceReference(value)) throw new BadRequestException('Resource field is not declared in the operation schema');
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let index = 0; index < value.length; index++) items.push(await this.walk(schema?.items, value[index], visit, [...path, index]));
      return items;
    }
    if (value && typeof value === 'object') {
      const entries: Array<[string, unknown]> = [];
      // Sequential traversal bounds resource memory and provider downloads.
      for (const [key, item] of Object.entries(value)) entries.push([key,
        await this.walk(schema?.properties?.[key], item, visit, [...path, key])]);
      return Object.fromEntries(entries);
    }
    return value;
  }
}
