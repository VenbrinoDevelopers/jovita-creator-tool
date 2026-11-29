import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
const mocks = vi.hoisted(() => ({ send: vi.fn(), probe: vi.fn() }));
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...await original<typeof import('@aws-sdk/client-s3')>(),
  S3Client: class { send = mocks.send; destroy() {} },
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn(async () => 'https://storage.invalid/owned') }));
vi.mock('../../src/cloud/media/uploads/probe-owned-media.js', () => ({ probeOwnedMedia: mocks.probe }));
import { UploadsService } from '../../src/cloud/media/uploads/uploads.service.js';

describe('owner-scoped source duration for paid edits', () => {
  const bytes = Buffer.from('owned source bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ['R2_BUCKET', 'R2_S3_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) process.env[key] = key === 'R2_S3_ENDPOINT' ? 'https://storage.invalid' : 'test';
    mocks.send.mockResolvedValue({ ContentLength: bytes.length, Body: { transformToByteArray: async () => bytes } });
    mocks.probe.mockResolvedValue(15024);
  });
  function setup(extra = {}) {
    const row = { _id: 'row', kind: 'audio', objectKey: 'private/source', fileName: 'source.mp3', mimeType: 'audio/mpeg', size: bytes.length, sha256: hash, ...extra };
    const model = { findOne: vi.fn(async () => row), updateOne: vi.fn(() => ({ exec: async () => ({ modifiedCount: 1 }) })) };
    return { service: new UploadsService(model as never, {} as never), model };
  }
  it('probes checksum-verified original bytes, persists the duration and returns it', async () => {
    const { service, model } = setup();
    expect(await service.resolveRuntimeAttachment('buyer', 'source')).toMatchObject({ durationMs: 15024, kind: 'audio', sha256: hash });
    expect(model.findOne).toHaveBeenCalledWith({ ownerId: 'buyer', attachmentId: 'source', status: { $in: ['uploaded', 'attached'] } });
    expect(mocks.probe).toHaveBeenCalledWith(bytes, 'audio');
    expect(model.updateOne).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'buyer', sha256: hash }), { $set: { 'mediaMetadata.durationMs': 15024 } });
  });
  it('does not trust corrupt bytes or manufacture an unverifiable duration', async () => {
    const { service, model } = setup({ sha256: '0'.repeat(64) });
    expect((await service.resolveRuntimeAttachment('buyer', 'source'))?.durationMs).toBeUndefined();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(model.updateOne).not.toHaveBeenCalled();
  });
  it('reuses verified metadata without downloading the source again', async () => {
    const { service } = setup({ mediaMetadata: { durationMs: 15024 } });
    expect((await service.resolveRuntimeAttachment('buyer', 'source'))?.durationMs).toBe(15024);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
