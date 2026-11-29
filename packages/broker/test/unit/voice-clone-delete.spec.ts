import { describe, it, expect, vi, afterEach } from 'vitest';
import { VoiceLibraryService } from '../../src/cloud/media/voice-library/voice-library.service.js';

afterEach(() => vi.unstubAllGlobals());
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const VOICE = 'voice_0f8fad5b-d9cb-469f-a165-70867728950e';
const clone = (providerVoiceId: string) => ({ provider: 'heygen', environment: 'testing', creatorId: 'dev-42', providerVoiceId, status: 'active', consentedAt: new Date() });

function service(clones: ReturnType<typeof clone>[], deleteOk = true) {
  const row = { ownerId: 'buyer', voiceId: VOICE, referenceAssetIds: ['att_ref'], providerClones: clones };
  const voices = {
    findOneAndUpdate: vi.fn(() => ({ select: () => ({ lean: async () => row }) })),
    updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
    deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
  };
  const uploads = { deleteLibraryAttachments: vi.fn(async () => undefined) };
  const credentials = { resolveCreator: vi.fn(async () => ({ apiKey: 'test-only' })) };
  const deleted: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    if (!deleteOk) return new Response('', { status: 500 });
    deleted.push(body.input.body.voice_id);
    return json({ runId: 'run_del', status: 'COMPLETED', output: { status: 'release_scheduled' } });
  }));
  const library = new VoiceLibraryService(voices as never, {} as never, uploads as never, {} as never, {} as never, credentials as never);
  return { library, voices, uploads, credentials, deleted };
}

describe('deleting a saved voice with provider copies', () => {
  it('deletes the HeyGen copy on the developer\'s connection before the voice itself', async () => {
    const h = service([clone('a'.repeat(32))]);
    expect(await h.library.delete('buyer', VOICE, VOICE)).toEqual({ status: 'deleted', voice_id: VOICE });
    expect(h.credentials.resolveCreator).toHaveBeenCalledWith('testing', 'dev-42', 'monid');
    expect(h.deleted).toEqual(['a'.repeat(32)]);
    expect(h.uploads.deleteLibraryAttachments).toHaveBeenCalled();
    expect(h.voices.deleteOne).toHaveBeenCalled();
  });
  it('keeps the voice hidden and says so when the copy could not be deleted, so deleting again finishes it', async () => {
    const h = service([clone('b'.repeat(32))], false);
    await expect(h.library.delete('buyer', VOICE, VOICE)).rejects.toMatchObject({ response: { code: 'VOICE_CLONE_DELETE_PENDING' } });
    expect(h.voices.deleteOne).not.toHaveBeenCalled();
    expect(h.uploads.deleteLibraryAttachments).not.toHaveBeenCalled();
    expect(h.voices.findOneAndUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: { $in: ['active', 'deleting'] } }), expect.anything(), expect.anything());
  });
  it('deletes a voice without copies as before', async () => {
    const h = service([]);
    await h.library.delete('buyer', VOICE, VOICE);
    expect(h.credentials.resolveCreator).not.toHaveBeenCalled();
    expect(h.voices.deleteOne).toHaveBeenCalled();
  });
});
