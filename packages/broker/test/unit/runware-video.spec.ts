import { describe, it, expect } from 'vitest';
import { RUNWARE_VIDEO_ROUTES, isRunwareVideoModel, runwareVideoCapMicros, runwareVideoRoute, runwareVideoTask } from '../../src/cloud/media/jobs/runware-video.client.js';

const UUID = '3f1c2a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const route = RUNWARE_VIDEO_ROUTES['kling/kling-4.5-preview']!;

describe('Runware video tasks (Kling 4.5 Preview)', () => {
  it('knows its route and no other', () => {
    expect(isRunwareVideoModel('kling/kling-4.5-preview')).toBe(true);
    expect(isRunwareVideoModel('sync/lipsync-2')).toBe(false);
    expect(() => runwareVideoRoute('kling/kling-4.0-flash-i2v')).toThrow('Unsupported');
  });
  it('sends words alone with an exact size for the shape', () => {
    expect(runwareVideoTask(route, { taskUUID: UUID, prompt: ' A cat. ', seconds: 3, resolution: '480p', aspectRatio: '9:16' })).toEqual({
      taskType: 'videoInference', taskUUID: UUID, model: 'klingai:kling-video@4.5-preview', positivePrompt: 'A cat.', duration: 3,
      deliveryMethod: 'async', outputType: 'URL', outputFormat: 'MP4', includeCost: true, numberResults: 1, width: 480, height: 848,
    });
    expect(runwareVideoTask(route, { taskUUID: UUID, prompt: 'A cat.', seconds: 45, resolution: '1080p' })).toMatchObject({ width: 1888, height: 1072 });
  });
  it('sends a first frame, or a first and last frame, with a resolution and no size', () => {
    const one = runwareVideoTask(route, { taskUUID: UUID, seconds: 4, resolution: '480p', firstFrameUrl: 'https://owned.example/a.jpg' });
    expect(one).toMatchObject({ resolution: '480p', inputs: { frameImages: [{ image: 'https://owned.example/a.jpg', frame: 'first' }] } });
    expect(one).not.toHaveProperty('width');
    expect(one).not.toHaveProperty('positivePrompt');
    const two = runwareVideoTask(route, { taskUUID: UUID, prompt: 'She turns.', seconds: 5, resolution: '1080p', firstFrameUrl: 'https://owned.example/a.jpg', lastFrameUrl: 'https://owned.example/b.jpg' });
    expect((two.inputs as { frameImages: unknown[] }).frameImages).toEqual([{ image: 'https://owned.example/a.jpg', frame: 'first' }, { image: 'https://owned.example/b.jpg', frame: 'last' }]);
  });
  it('refuses what the model cannot do', () => {
    const base = { taskUUID: UUID, prompt: 'A cat.', resolution: '480p' as const };
    expect(() => runwareVideoTask(route, { ...base, seconds: 2 })).toThrow('3 to 45');
    expect(() => runwareVideoTask(route, { ...base, seconds: 46 })).toThrow('3 to 45');
    expect(() => runwareVideoTask(route, { ...base, seconds: 4.5 })).toThrow('whole seconds');
    expect(() => runwareVideoTask(route, { ...base, seconds: 5, resolution: '720p' as never })).toThrow('resolution');
    expect(() => runwareVideoTask(route, { ...base, seconds: 5, aspectRatio: '2:3' })).toThrow('shape');
    expect(() => runwareVideoTask(route, { ...base, prompt: '', seconds: 5 })).toThrow('prompt');
    expect(() => runwareVideoTask(route, { ...base, seconds: 5, firstFrameUrl: 'http://x.example/a.jpg' })).toThrow('HTTPS');
    expect(() => runwareVideoTask(route, { ...base, seconds: 5, lastFrameUrl: 'https://x.example/b.jpg' })).toThrow('first frame');
    expect(() => runwareVideoTask(route, { ...base, seconds: 5, aspectRatio: '9:16', firstFrameUrl: 'https://x.example/a.jpg' })).toThrow('picture shape');
    expect(() => runwareVideoTask(route, { ...base, taskUUID: 'nope', seconds: 5 })).toThrow('task id');
  });
  it('caps the cost by resolution and seconds', () => {
    expect(runwareVideoCapMicros(route, '480p', 10)).toBe(660_000);
    expect(runwareVideoCapMicros(route, '1080p', 5)).toBe(1_230_000);
  });
});
