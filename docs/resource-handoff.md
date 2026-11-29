# Shared file handoff

Jovita owns the resource identity and storage. Provider adapters own the external representation. Neither creators nor the agent need to invent public URLs, embed files in prompts, or send sandbox paths to a remote provider.

## File fields in a provider definition

```ts
import { JovitaProvider, resourceInput, resourceOutput } from '@jovita-ai/sdk';

const images = new JovitaProvider({ id: 'images', name: 'Images', authMethod: 'bearer', baseUrl: 'https://api.example.com/' });
const edit = images.operation({
  id: 'edit', method: 'POST', path: '/edit', purpose: 'Edit an image',
  creditsPerCall: 10,
  input: {
    type: 'object', additionalProperties: false, required: ['image_url', 'prompt'],
    properties: {
      image_url: resourceInput({ kind: 'image' }),
      prompt: { type: 'string', maxLength: 2000 },
    },
  },
  output: {
    type: 'object', additionalProperties: false, required: ['image'],
    properties: { image: resourceOutput({ kind: 'image', mimeType: 'image/png' }) },
  },
});
```

These helpers produce ordinary draft-7 JSON Schemas with a versioned `$comment` contract. They work at named properties and array items, including nested objects. Ambiguous annotations inside unions, refs or schema definitions are rejected. The compiler adds `broker.resourceProtocolVersion: 1`; older brokers reject this bundle before publication instead of passing unresolved file objects to a provider. Credentials, grants, prices and normal confirmations remain separate.

The field names and nesting match the provider API; existing request mappings can rename or wrap them. There is no provider-name switch and no mandatory Remix export/restore declaration.

## Runtime flow

```ts
// Existing attachment: no upload. Typed ctx.call() also resolves an attached
// workspace path automatically from the verified inbox manifest.
const source = await ctx.files.fromAttachment('attachments/photo.png');

// Newly created local file: upload once through Jovita's authenticated control
// socket. The agent streams directly to R2 using a signed PUT and verifies completion.
const generated = await ctx.files.upload('output/board.pdf');

// Provider calls carry stable IDs. No signed URL participates in call identity.
const result = await ctx.call(edit, { image_url: source, prompt: 'Change the background' });

// Another typed operation can consume result.image directly.
// Download only when local editing or delivery needs the actual bytes.
const local = await ctx.files.download(result.image, 'output/image.png');
```

The `output` directory must already exist. Download never overwrites different buyer work. Public request JSON contains only resource identity and optional checksum/type metadata. The broker checks the authenticated owner independently; possessing an attachment ID does not grant access. Library sharing must still copy permitted resources into buyer-owned bindings through its existing review/preparation path.

Attached-path resolution requires a cached inbox entry with matching canonical path, size and SHA-256. URLs, outside paths, ambiguous entries and changed bytes fail before provider dispatch. Explicit uploads are restricted to supported file extensions inside the workspace and existing server quotas. A private content-hash cache reuses completed uploads only after fresh owner authorization; it stores no tokens or signed links.

## Provider transport

`resourceInput` defaults to `delivery: 'url'`. The broker mints a fresh owner-scoped R2 link for the dispatch, defaulting to one hour. `urlTtlSeconds` supports 60 seconds to one day, and storage must cover that entire fetch window. The stored file and its download link have separate lifetimes.

For APIs that require bytes, use `delivery: 'multipart'`, `'binary'` or `'base64'`. Multipart uses actual file bytes rather than base64 JSON. Binary requires a single file field in the request body. Byte-based requests remain bounded by the operation's `maxRequestBytes` (up to 8 MB); larger source files should use URL delivery. Input reads verify the stored size and SHA-256. Provider-specific permanent file-ID services are not automatically guessed; those APIs still need their declared upload operation.

`resourceOutput` imports a URL string by default, or an explicitly declared base64 string with `encoding: 'base64'`. Supported results are PNG/JPEG/WebP, MP3/WAV/M4A, MP4/WebM, PDF, UTF-8 text/Markdown/CSV and JSON. MIME type, byte limits and media validation are enforced; audio/video also require the broker's media probe. Result downloads require public HTTPS, pin public DNS addresses, refuse redirects, and never forward provider credentials to a CDN.

Saved results return `{ resource: 'jovita.resource.v1', attachmentId, kind, mimeType, size, sha256 }`. Each result position has a deterministic storage source key so recovery reuses an already imported file. Storage uses the existing owner quota and retention lifecycle: default seven days, configurable from one hour to seven days. Publishing a Library resource still makes its separate durable copy. This is private storage with temporary access, not a permanently public bucket.

## Recovery and compatibility

The broker encrypts and journals a successful provider response **before** importing its files. If object download or storage fails, the call remains uncertain/pending and recovery resumes delivery from that response. It does not submit the paid provider operation again. Malformed resources fail without successful-delivery evidence. Saved responses expire after 48 hours; expired delivery fails while retaining the permanent call-ID tombstone. Final receipt lifetime never exceeds the imported resource lifetime.

This cannot renew another provider's expired result URL. Providers with short-lived URLs should expose their existing job/download route (the broker already supports that polling/artifact path), or a provider-specific refresh operation. No generic handoff layer can infer an unknown refresh API.

Existing signed apps and legacy URL/base64 schemas retain their current behavior. Adoption requires the updated runtime/SDK and broker, plus rebuilding affected provider declarations with typed file fields. The agent control handshake reports `resource_handoff: 1`; older images fail an explicit upload/download with an update-required error. No production image or installed miniapp is changed by building this code locally.
