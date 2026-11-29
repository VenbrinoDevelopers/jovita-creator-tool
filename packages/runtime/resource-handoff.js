import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

/** Stable file identity on the broker boundary. Never carries a URL or local path. */
export const RESOURCE_PROTOCOL = 'jovita.resource.v1';
const PREFIX = 'jovita:resource:v1:';
const KINDS = ['image', 'audio', 'video', 'document'];
const LIMITS = { image: 20 * 1024 * 1024, audio: 100 * 1024 * 1024,
  video: 250 * 1024 * 1024, document: 20 * 1024 * 1024 };
const ID = '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$';

export function resourceReference(attachmentId) {
  if (typeof attachmentId !== 'string' || !new RegExp(ID).test(attachmentId)) {
    throw new Error('Use an owned Jovita attachment ID for this resource');
  }
  return { resource: RESOURCE_PROTOCOL, attachmentId };
}

export function isResourceReference(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && value.resource === RESOURCE_PROTOCOL && typeof value.attachmentId === 'string'
    && new RegExp(ID).test(value.attachmentId)
    && Object.keys(value).every(key => ['resource', 'attachmentId', 'kind', 'mimeType', 'size', 'sha256'].includes(key));
}

function referenceSchema() {
  return { type: 'object', properties: {
    resource: { const: RESOURCE_PROTOCOL }, attachmentId: { type: 'string', pattern: ID },
    kind: { enum: KINDS }, mimeType: { type: 'string', maxLength: 128 },
    size: { type: 'integer', minimum: 1, maximum: 250 * 1024 * 1024 },
    sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  }, required: ['resource', 'attachmentId'], additionalProperties: false };
}

function contract(direction, options) {
  const allowed = direction === 'input' ? ['kind', 'delivery', 'maxBytes', 'urlTtlSeconds']
    : ['kind', 'encoding', 'mimeType', 'maxBytes', 'retentionSeconds'];
  if (!options || Object.keys(options).some(key => !allowed.includes(key)) || !KINDS.includes(options.kind)) {
    throw new Error('Invalid resource contract');
  }
  const maxBytes = options.maxBytes ?? LIMITS[options.kind];
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > LIMITS[options.kind]) {
    throw new Error('Resource byte limit is invalid');
  }
  if (direction === 'input') {
    const delivery = options.delivery ?? 'url';
    const urlTtlSeconds = options.urlTtlSeconds ?? 3600;
    if (!['url', 'multipart', 'base64', 'binary'].includes(delivery)
      || !Number.isSafeInteger(urlTtlSeconds) || urlTtlSeconds < 60 || urlTtlSeconds > 86400) {
      throw new Error('Resource delivery or link lifetime is invalid');
    }
    return { direction, kind: options.kind, delivery, maxBytes, urlTtlSeconds };
  }
  const encoding = options.encoding ?? 'url';
  const retentionSeconds = options.retentionSeconds ?? 7 * 86400;
  const supported = { image: ['image/png', 'image/jpeg', 'image/webp'],
    audio: ['audio/mpeg', 'audio/wav', 'audio/mp4'], video: ['video/mp4', 'video/webm'],
    document: ['application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json'] };
  if (!['url', 'base64'].includes(encoding)
    || !supported[options.kind].includes(options.mimeType)
    || !Number.isSafeInteger(retentionSeconds) || retentionSeconds < 3600 || retentionSeconds > 7 * 86400) {
    throw new Error('Resource encoding, MIME type or retention is invalid');
  }
  if (options.kind !== 'document' && !options.mimeType.startsWith(`${options.kind}/`)) {
    throw new Error('Resource MIME type does not match its kind');
  }
  return { direction, kind: options.kind, encoding, mimeType: options.mimeType, maxBytes, retentionSeconds };
}

/** A file input. The default provider representation is a fresh signed URL. */
export function resourceInput(options) {
  return { anyOf: [referenceSchema(), { type: 'string', minLength: 1, maxLength: 4096,
    description: 'Path to a file already attached to this work. The SDK resolves its owned resource before dispatch.' }],
    $comment: PREFIX + JSON.stringify(contract('input', options)) };
}

/** A provider URL/base64 result that Jovita imports into owner-scoped storage. */
export function resourceOutput(options) {
  return { anyOf: [{ type: 'string', minLength: 1 }, referenceSchema()],
    $comment: PREFIX + JSON.stringify(contract('output', options)) };
}

export function readResourceContract(schema) {
  if (!schema || typeof schema !== 'object' || typeof schema.$comment !== 'string'
    || !schema.$comment.startsWith(PREFIX)) return undefined;
  let row;
  try { row = JSON.parse(schema.$comment.slice(PREFIX.length)); }
  catch { throw new Error('Invalid resource contract metadata'); }
  const { direction, ...options } = row ?? {};
  if (direction !== 'input' && direction !== 'output') throw new Error('Invalid resource direction');
  return contract(direction, options);
}

/** Contracts must be at explicit properties/items, never ambiguous union/ref branches. */
export function validateResourceSchema(schema, direction) {
  let count = 0;
  function walk(node, explicit = true, depth = 0) {
    if (!node || typeof node !== 'object') return;
    if (depth > 32) throw new Error('Resource schema is too deeply nested');
    const spec = readResourceContract(node);
    if (spec) {
      if (!explicit || spec.direction !== direction || ++count > 32) throw new Error('Ambiguous resource schema');
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'properties' && child && typeof child === 'object') {
        for (const value of Object.values(child)) walk(value, explicit, depth + 1);
      } else if (key === 'items' && !Array.isArray(child)) walk(child, explicit, depth + 1);
      else if (child && typeof child === 'object') {
        // Disallow hidden annotations in refs, unions, additionalProperties or definitions.
        if (Array.isArray(child)) for (const value of child) walk(value, false, depth + 1);
        else walk(child, false, depth + 1);
      }
    }
  }
  walk(schema);
  return count;
}

/** Resolve a materialized attachment, never upload arbitrary workspace files implicitly. */
export async function resourceFromAttachment(filePath, workspace = process.env.JOVITA_WORKSPACE ?? process.cwd()) {
  if (typeof filePath !== 'string' || !filePath || /^[a-z][a-z0-9+.-]*:/i.test(filePath)) {
    throw new Error('Attach the source file to this work before using it');
  }
  const root = await realpath(workspace);
  const path = await realpath(resolve(root, filePath));
  if (!path.startsWith(root + sep)) throw new Error('Resource is outside this workspace');
  const manifest = JSON.parse(await readFile(resolve(root, '.jovita/inbox/.manifest.json'), 'utf8'));
  const matching = [];
  for (const entry of Array.isArray(manifest.entries) ? manifest.entries : []) {
    if (entry.cached !== true || typeof entry.path !== 'string') continue;
    try { if (await realpath(resolve(root, entry.path)) === path) matching.push(entry); } catch { /* unavailable entry */ }
  }
  const entry = matching[0];
  if (!entry || matching.some(item => item.attachmentId !== entry.attachmentId)
    || !/^[a-f0-9]{64}$/.test(String(entry.sha256))) throw new Error('File is not an unambiguous attachment to this work');
  const info = await stat(path);
  if (!info.isFile() || info.size !== entry.size || info.size < 1 || info.size > 250 * 1024 * 1024) {
    throw new Error('Attached file changed; attach it again');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== entry.sha256) throw new Error('Attached file changed; attach it again');
  return resourceReference(entry.attachmentId);
}

export async function prepareResourceInputs(schema, input, workspace) {
  validateResourceSchema(schema, 'input');
  const cache = new Map();
  async function walk(node, value, depth = 0) {
    if (depth > 32) throw new Error('Resource input is too deeply nested');
    const spec = readResourceContract(node);
    if (spec) {
      if (typeof value === 'string') {
        if (!cache.has(value)) cache.set(value, resourceFromAttachment(value, workspace));
        return cache.get(value);
      }
      if (!isResourceReference(value)) throw new Error('Use an attached file or Jovita resource reference');
      return value;
    }
    if (Array.isArray(value)) {
      const items = [];
      for (const item of value) items.push(await walk(node?.items, item, depth + 1));
      return items;
    }
    if (value && typeof value === 'object') return Object.fromEntries(await Promise.all(
      Object.entries(value).map(async ([key, item]) => [key, await walk(node?.properties?.[key], item, depth + 1)])));
    return value;
  }
  return walk(schema, input);
}
