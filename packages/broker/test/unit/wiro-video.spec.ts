import { describe, it, expect, vi } from 'vitest';
import {
  WiroVideoClient, WIRO_VIDEO_ROUTES, isWiroVideoModel, wiroChargedMicros, wiroCostCapMicros, wiroCredentials,
  wiroRequestFromPayload, wiroVideoEvidence, wiroVideoInput, wiroVideoState, wiroVideoRoute,
} from '../../src/cloud/media/jobs/wiro-video.client.js';
import { classifyMediaFailure } from '../../src/cloud/media/jobs/media-failure.js';
import { MediaProviderRejection } from '../../src/cloud/media/jobs/openrouter-media.client.js';
import { ProviderOutcomeUnknownError } from '../../src/cloud/saas-store/capabilities/capability-operation.types.js';

const T2V = 'bytedance/seedance-2-5-uncensored';
const REF = 'bytedance/seedance-v2-5-flash-reference-uncensored';
const PIC = 'https://store.example.com/u/face.jpg?sig=1';
const VID = 'https://store.example.com/u/clip.mp4?sig=1';
const OUT = 'https://cdn1.wiro.ai/xyz/0.mp4';
const done = (extra: Record<string, unknown> = {}) => ({ id: '2221', status: 'task_postprocess_end', elapsedseconds: '61', chargedcost: '0.512',
  outputs: [{ name: '0.mp4', contenttype: 'video/mp4', url: OUT }], ...extra });
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('Wiro allowlist', () => {
  it('allows only the two pinned Seedance 2.5 models and their resolutions', () => {
    expect(Object.keys(WIRO_VIDEO_ROUTES).sort()).toEqual([T2V, REF].sort());
    expect(isWiroVideoModel(T2V)).toBe(true);
    expect(isWiroVideoModel('bytedance/seedance-2-5')).toBe(false);
    expect(isWiroVideoModel('constructor')).toBe(false);
    expect(wiroVideoRoute(T2V, '1080p').maxMicrosPerSecond).toBe(680_000);
    expect(() => wiroVideoRoute(REF, '1080p')).toThrow('Unsupported');
  });

  it('builds a start-picture body with every value as Wiro expects', () => {
    const { body } = wiroVideoInput({ model: T2V, resolution: '480p', duration: 5, prompt: 'She smiles', files: { inputImage: [PIC] } });
    expect(body).toEqual({ prompt: 'She smiles', resolution: '480p', duration: '5', ratio: 'adaptive', generateAudio: 'false', outputFormat: 'mp4', watermark: 'false',
      inputImage: [PIC], inputImageLast: '', inputImageReference: '' });
  });

  it('refuses inputs a model does not take, bad links, bad durations and auto without a video', () => {
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 5, files: { inputVideo: [VID] } })).toThrow('not allowed');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 5, files: { inputImage: ['http://x.test/a.jpg'] } })).toThrow('HTTPS');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 5, files: { inputImage: [PIC, PIC] } })).toThrow('1-1');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 5, files: { inputImageLast: [PIC] } })).toThrow('first frame');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 3, prompt: 'x' })).toThrow('4-30');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 31, prompt: 'x' })).toThrow('4-30');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 'auto', prompt: 'x' })).toThrow('auto');
    expect(() => wiroVideoInput({ model: REF, resolution: '480p', duration: 'auto', files: { inputImage: [PIC] } })).toThrow('auto');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 5 })).toThrow('prompt or a reference');
    expect(() => wiroVideoInput({ model: T2V, resolution: '480p', duration: 5, prompt: 'x', ratio: '2:1' })).toThrow('ratio');
  });

  it('lets the reference model edit a video at its own length', () => {
    const { body } = wiroVideoInput({ model: REF, resolution: '480p', duration: 'auto', prompt: 'Replace [Video 1] person with [Image 1]',
      files: { inputVideo: [VID], inputImage: [PIC] } });
    expect(body).toMatchObject({ duration: 'auto', inputVideo: [VID], inputImage: [PIC], inputAudio: '' });
  });

  it('caps cost by the longer of output and input video seconds', () => {
    expect(wiroCostCapMicros(110_000, 5)).toBe(550_000);
    expect(wiroCostCapMicros(110_000, 5, 6)).toBe(660_000);
    expect(() => wiroCostCapMicros(110_000, 0)).toThrow();
  });
});

describe('Wiro task reading', () => {
  it('reads chargedcost: null while pending, 0 on failure, dollars otherwise', () => {
    expect(wiroChargedMicros({ chargedcost: null })).toBeNull();
    expect(wiroChargedMicros({ chargedcost: '' })).toBeNull();
    expect(wiroChargedMicros({ chargedcost: '0' })).toBe(0);
    expect(wiroChargedMicros({ chargedcost: '0.002808' })).toBe(2808);
    expect(wiroChargedMicros({ chargedcost: -1 })).toBeNull();
  });

  it('is done only after post-processing with a video', () => {
    expect(wiroVideoState({ status: 'task_start' })).toBe('running');
    expect(wiroVideoState({})).toBe('running');
    expect(wiroVideoState(done())).toBe('completed');
    // Wiro can mark the task finished just before it attaches the video: keep waiting.
    expect(wiroVideoState(done({ outputs: [], chargedcost: null }))).toBe('running');
    expect(wiroVideoState(done({ outputs: [], chargedcost: '0.52' }))).toBe('running');
    expect(wiroVideoState(done({ outputs: [], chargedcost: '0' }))).toBe('failed');
    expect(wiroVideoState(done({ outputs: [], debugerror: 'Content rejected' }))).toBe('failed');
    expect(wiroVideoState({ status: 'task_cancel' })).toBe('failed');
    expect(wiroVideoState({ status: 'task_error' })).toBe('failed');
    // Steps Wiro does not document are still running, never a failure.
    expect(wiroVideoState({ status: 'task_postprocess_start' })).toBe('running');
    expect(wiroVideoState({ status: 'task_something_new' })).toBe('running');
    expect(wiroVideoState({ status: 'task_killed' })).toBe('failed');
  });

  it('keeps evidence without output links', () => {
    const evidence = wiroVideoEvidence(done({ debugerror: 'face rejected see https://x.test/log' }));
    expect(evidence).toEqual({ id: '2221', status: 'completed', wiro_status: 'task_postprocess_end', elapsed_seconds: 61, cost_micros: 512_000,
      provider_message: 'face rejected see [URL]' });
    expect(JSON.stringify(evidence)).not.toContain('cdn1.wiro.ai');
  });

  it('takes the reason from the output log when Wiro leaves the error empty', () => {
    // Production, 29 Dec 2026: two Remix runs refused by the content check, reported to the person with no reason.
    const refused = { id: '10347620', status: 'task_postprocess_end', elapsedseconds: 22, debugerror: '', outputs: [],
      debugoutput: 'Request started.\nTask failed\nThe request could not be processed because the prompt or reference media did not meet the content policy. Try different reference media or revise the prompt.\n' };
    // Failed at once, before Wiro has recorded the zero charge.
    expect(wiroVideoState(refused)).toBe('failed');
    expect(wiroVideoEvidence(refused)).toEqual({ id: '10347620', status: 'failed', wiro_status: 'task_postprocess_end', elapsed_seconds: 22,
      provider_message: 'The request could not be processed because the prompt or reference media did not meet the content policy. Try different reference media or revise the prompt.' });
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_FAILED', evidence: wiroVideoEvidence(refused) }).kind).toBe('safety');
    // The error field still wins when Wiro fills it, and a link in the log never rides along.
    expect(wiroVideoEvidence({ ...refused, debugerror: 'GPU out of memory' }).provider_message).toBe('GPU out of memory');
    expect(wiroVideoEvidence({ ...refused, debugoutput: 'Task failed\nCould not read https://cdn1.wiro.ai/x/in.mp4' }).provider_message).toBe('Could not read [URL]');
    // A log with only step lines gives no reason, and a finished or running task never takes one from its log.
    expect('provider_message' in wiroVideoEvidence({ ...refused, debugoutput: 'Request started.\nTask failed\n' })).toBe(false);
    expect('provider_message' in wiroVideoEvidence(done({ debugoutput: 'Request started.\nDownloading inputs\n' }))).toBe(false);
    expect('provider_message' in wiroVideoEvidence({ id: '1', status: 'task_start', debugoutput: 'Request started.\nGenerating\n' })).toBe(false);
    expect(wiroVideoState({ status: 'task_postprocess_end', outputs: [], debugoutput: 'Request started.\nSaving the video\n' })).toBe('running');
  });

  it('reads the key from the saved connection', () => {
    expect(() => wiroCredentials({})).toThrow('Wiro needs an API key');
    expect(() => wiroCredentials({ apiKey: 'k\nx' })).toThrow();
    expect(wiroCredentials({ apiKey: ' k ' })).toEqual({ apiKey: 'k' });
  });
});

describe('Wiro client', () => {
  it('sends the key alone in x-api-key (API Key Only projects), with no signature', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ errors: [], taskid: '2221', socketaccesstoken: 'tok', result: true }));
    const client = new WiroVideoClient('key-1', fetcher as never);
    expect(await client.submitVideo({ model: T2V, resolution: '480p', duration: 5, prompt: 'x', files: { inputImage: [PIC] } }))
      .toEqual({ taskId: '2221', maxMicrosPerSecond: 140_000 });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://api.wiro.ai/v1/Run/bytedance/seedance-2-5-uncensored');
    expect(init.headers).toEqual({ 'x-api-key': 'key-1', 'content-type': 'application/json' });
    expect(init.redirect).toBe('error');
  });

  it('polls Task/Detail and kills by task id', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ errors: [], tasklist: [done()], result: true }))
      .mockResolvedValueOnce(ok({ errors: [], result: true }));
    const client = new WiroVideoClient('k', fetcher as never);
    expect(wiroVideoState(await client.videoStatus('2221'))).toBe('completed');
    await client.kill('2221');
    expect(fetcher.mock.calls[0]![0]).toBe('https://api.wiro.ai/v1/Task/Detail');
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({ taskid: '2221' });
    expect(fetcher.mock.calls[1]![0]).toBe('https://api.wiro.ai/v1/Task/Kill');
    await expect(client.videoStatus('../x')).rejects.toThrow('Invalid');
  });

  it('refuses a mismatched task, and turns Wiro errors into rejections', async () => {
    const client = new WiroVideoClient('k', vi.fn().mockResolvedValue(ok({ errors: [], tasklist: [done({ id: '9' })], result: true })) as never);
    await expect(client.videoStatus('2221')).rejects.toThrow('mismatch');
    const refusing = new WiroVideoClient('k', vi.fn().mockResolvedValue(ok({ errors: [{ code: 3, message: 'Insufficient balance' }], result: false })) as never);
    await expect(refusing.submitVideo({ model: T2V, resolution: '480p', duration: 5, prompt: 'x' })).rejects.toBeInstanceOf(MediaProviderRejection);
  });

  it('never resubmits a run whose outcome is unknown', async () => {
    const lost = new WiroVideoClient('k', vi.fn().mockRejectedValue(new Error('socket hang up')) as never);
    await expect(lost.submitVideo({ model: T2V, resolution: '480p', duration: 5, prompt: 'x' })).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
    const noId = new WiroVideoClient('k', vi.fn().mockResolvedValue(ok({ errors: [], result: true })) as never);
    await expect(noId.submitVideo({ model: T2V, resolution: '480p', duration: 5, prompt: 'x' })).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
    const down = new WiroVideoClient('k', vi.fn().mockResolvedValue(new Response('', { status: 502 })) as never);
    await expect(down.submitVideo({ model: T2V, resolution: '480p', duration: 5, prompt: 'x' })).rejects.toBeInstanceOf(ProviderOutcomeUnknownError);
  });

  it('downloads only from Wiro storage', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('mp4'));
    const client = new WiroVideoClient('k', fetcher as never);
    await client.videoContent(done());
    expect(String(fetcher.mock.calls[0]![0])).toBe(OUT);
    await expect(client.videoContent(done({ outputs: [{ contenttype: 'video/mp4', url: 'https://evil.test/0.mp4' }] }))).rejects.toThrow('expected result storage');
  });
});

describe('worker request to Wiro', () => {
  const frame = (url: string, type = 'first_frame') => ({ type: 'image_url', image_url: { url }, frame_type: type });
  it('maps frames, reference pictures, a clip and audio to the pinned model fields', () => {
    expect(wiroRequestFromPayload({ model: T2V, resolution: '480p', duration: 5, prompt: 'p', aspect_ratio: '9:16', generate_audio: true,
      frame_images: [frame(PIC), frame(VID.replace('mp4', 'png'), 'last_frame')] }))
      .toEqual({ model: T2V, resolution: '480p', duration: 5, prompt: 'p', ratio: '9:16', generateAudio: true,
        files: { inputImage: [PIC], inputImageLast: [VID.replace('mp4', 'png')] } });
    expect(wiroRequestFromPayload({ model: T2V, resolution: '720p', duration: 6, prompt: 'p', input_references: [{ type: 'image_url', image_url: { url: PIC } }] }).files)
      .toEqual({ inputImageReference: [PIC] });
    const edit = wiroRequestFromPayload({ model: REF, resolution: '480p', duration: -1, prompt: 'swap', aspect_ratio: '2:1',
      input_references: [{ type: 'video_url', video_url: { url: VID } }, { type: 'image_url', image_url: { url: PIC } }, { type: 'audio_url', audio_url: { url: PIC } }] });
    expect(edit).toEqual({ model: REF, resolution: '480p', duration: 'auto', prompt: 'swap', generateAudio: false,
      files: { inputVideo: [VID], inputImage: [PIC], inputAudio: [PIC] } });
    expect(() => wiroVideoInput(edit)).not.toThrow();
  });
  it('leaves refusals to the pinned model: no clip on the start-picture model; a start picture on Flash becomes a reference', () => {
    expect(() => wiroVideoInput(wiroRequestFromPayload({ model: T2V, resolution: '480p', duration: 5, input_references: [{ type: 'video_url', video_url: { url: VID } }] }))).toThrow('not allowed');
    // A start picture on Flash becomes a reference picture (founder decision), not a refusal.
    expect(wiroRequestFromPayload({ model: REF, resolution: '480p', duration: 5, frame_images: [frame(PIC)] }).files).toEqual({ inputImage: [PIC] });
    expect(() => wiroRequestFromPayload({ model: REF, resolution: '1080p', duration: 5 })).toThrow('Unsupported');
  });
});
