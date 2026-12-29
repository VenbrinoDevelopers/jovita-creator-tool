import { describe, expect, it } from 'vitest';
import { classifyMediaFailure, cleanFailureReason, isMediaFailureKind } from '../../src/cloud/media/jobs/media-failure.js';

describe('classifyMediaFailure', () => {
  it('reads the three reasons seen in production', () => {
    // OpenRouter, Happy Wan, 28 Dec 2026: the prompt said 45 seconds and the length was 30.
    expect(classifyMediaFailure({ evidence: { status: 'failed', error: { message: 'Prompt timing conflicts with parameters.duration; adjust duration or prompt.' } } }))
      .toEqual({ kind: 'timing_conflict', reason: 'Prompt timing conflicts with parameters.duration; adjust duration or prompt.' });
    // OpenRouter, Happy Wan, 24 and 28 Dec 2026: an M4A sound guide.
    expect(classifyMediaFailure({ evidence: { status: 'failed', error: 'media[5]: Unsupported audio format' } }).kind).toBe('file_format');
    // Wiro, 28 Dec 2026.
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_FAILED', evidence: { status: 'failed',
      provider_message: '[BLOCKED] Prompt contains child-related keyword. Request blocked by safety guard.' } }).kind).toBe('safety');
  });

  it('sorts a reason it has never seen by whose side it is on', () => {
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 400, rejected: true, provider_message: 'seed must be an odd number' } }))
      .toEqual({ kind: 'request_invalid', reason: 'seed must be an odd number', status: 400 });
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 503, rejected: true } })).toEqual({ kind: 'provider_busy', status: 503 });
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 429, rejected: true } }).kind).toBe('provider_busy');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 403, rejected: true } }).kind).toBe('provider_access');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_FAILED', evidence: { status: 'failed', provider_message: 'zxqv' } }))
      .toEqual({ kind: 'unknown', reason: 'zxqv' });
    expect(classifyMediaFailure({})).toEqual({ kind: 'unknown' });
  });

  it('never blames the person when our account is the problem', () => {
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 402, rejected: true, provider_message: 'Your prompt is too long' } }).kind).toBe('provider_balance');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 400, rejected: true, provider_message: 'Insufficient balance, please top up' } }).kind).toBe('provider_balance');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 429, rejected: true, provider_message: 'You exceeded your current quota' } }).kind).toBe('provider_balance');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 401, rejected: true, provider_message: 'content policy' } }).kind).toBe('provider_access');
  });

  it('lets the provider\'s words beat the status number', () => {
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 403, rejected: true, provider_message: 'Request violates our content policy' } }).kind).toBe('safety');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 400, rejected: true, provider_message: 'Video duration exceeds the maximum of 10 seconds' } }).kind).toBe('file_limit');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { status: 400, rejected: true, provider_code: 'server_overloaded' } }).kind).toBe('provider_busy');
  });

  it('uses the broker\'s own codes when the provider said nothing', () => {
    expect(classifyMediaFailure({ failureCode: 'VIDEO_TOO_LONG', evidence: { code: 'VIDEO_TOO_LONG', rejected: true, reason: 'The clip is 40 s; this model takes 10 s' } }))
      .toEqual({ kind: 'file_limit', reason: 'The clip is 40 s; this model takes 10 s' });
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_RESULT_PERSISTENCE_LOST' })).toEqual({ kind: 'result_lost' });
    expect(classifyMediaFailure({ failureCode: 'TIMED_OUT' }).kind).toBe('timeout');
    expect(classifyMediaFailure({ failureCode: 'VIDEO_REFERENCE_UNSUPPORTED' }).kind).toBe('file_format');
  });

  it('sorts every reason found in the development database on 29 Dec 2026', () => {
    const rejected = (status: number, provider_message?: string) => classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED',
      evidence: { status, rejected: true, ...(provider_message ? { provider_message } : {}) } }).kind;
    const failed = (error: string) => classifyMediaFailure({ evidence: { id: 'x', status: 'failed', error } }).kind;
    // Our money.
    expect(rejected(402, 'This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests finish.')).toBe('provider_balance');
    expect(rejected(402, 'Insufficient credits. Add more using [URL]')).toBe('provider_balance');
    expect(rejected(400, 'HTTP 400: Your prepayment credits are depleted. Please go to AI Studio at [URL] to manage your project and billing.')).toBe('provider_balance');
    expect(rejected(400, 'Not enough wallet balance: this run requires ~$0.5, but your wallet has $0.1. Top up the workspace wallet to continue.')).toBe('provider_balance');
    // Wiro lowers how many tasks may run at once when the balance is low (26 Dec 2026): money, not a busy provider.
    expect(rejected(429, 'You have reached your concurrent task limit. With your current balance of $4.2, you can run up to 1 tasks at the same time.')).toBe('provider_balance');
    expect(rejected(401, 'Invalid API key. Get one at [URL]')).toBe('provider_access');
    // The person's content.
    expect(rejected(400, "HTTP 400: The request failed because the input image 'content[1]' may contain real person.")).toBe('safety');
    expect(rejected(400, 'HTTP 400: {"error":{"code":"InputImageSensitiveContentDetected.PrivacyInformation","message":"The request failed"}}')).toBe('safety');
    expect(failed("Veo could not generate videos because the input image violates Vertex AI's usage guidelines.")).toBe('safety');
    expect(failed('The request failed because the output audio may be related to copyright restrictions. Request id: 0217')).toBe('safety');
    // The request as written.
    expect(rejected(400, 'resolution: Invalid option: expected one of "480p"|"720p"')).toBe('request_invalid');
    expect(rejected(400, 'The selected model does not support large audio inputs')).toBe('request_invalid');
    expect(rejected(400, "task extend keeps the source video's aspect ratio; omit aspect_ratio and size")).toBe('request_invalid');
    expect(failed('The parameter `duration` specified in the request is not valid. Seedance identified your task as video editing')).toBe('request_invalid');
    expect(classifyMediaFailure({ failureCode: 'VIDEO_DURATION_UNSUPPORTED', evidence: { code: 'VIDEO_DURATION_UNSUPPORTED', rejected: true, reason: 'Selected video route no longer supports supported_durations' } }).kind).toBe('request_invalid');
    // Our side.
    expect(rejected(404, 'No endpoints found for minimax/hailuo-3.')).toBe('provider_busy');
    expect(classifyMediaFailure({ failureCode: 'PROVIDER_REJECTED', evidence: { rejected: true, reason: 'Media job lease or revision changed' } }).kind).toBe('provider_busy');
    expect(classifyMediaFailure({ failureCode: 'VIDEO_ROUTE_UNAVAILABLE', evidence: { code: 'VIDEO_ROUTE_UNAVAILABLE', rejected: true, reason: 'Selected video route is currently unavailable' } }).kind).toBe('provider_busy');
    expect(classifyMediaFailure({ failureCode: 'REMIX_TIMING_CHANGED', evidence: { id: '1', status: 'failed' } }).kind).toBe('result_lost');
    // Said nothing we can use.
    expect(failed('Video generation failed')).toBe('unknown');
  });

  it('keeps links, keys and blobs out of the reason', () => {
    const reason = classifyMediaFailure({ evidence: { provider_message: `fetch https://cdn.example.com/a.mp4?sig=abc failed with Bearer abc.def and sk-live_123 ${'A'.repeat(140)}` } }).reason!;
    expect(reason).toBe('fetch [URL] failed with [CREDENTIAL] and [CREDENTIAL] [DATA]');
    expect(cleanFailureReason('x'.repeat(40) + ' ' + 'y '.repeat(400))!.length).toBe(300);
    expect(cleanFailureReason('  ')).toBeUndefined();
    expect(isMediaFailureKind('safety')).toBe(true);
    expect(isMediaFailureKind('nope')).toBe(false);
  });

  it('reads Alibaba\'s picture check as the safety check, not as unknown', () => {
    // Production, 29 Dec 2026: one person ran three times, was told to try again each time, and it was their pictures.
    const error = '{"name": "DataInspectionFailed", "code": 400, "message": "Green net check rejected image (input)", "internal_name": "DataInspectionError"}';
    expect(classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence: { error } })).toMatchObject({ kind: 'safety' });
    expect(classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence: { provider_message: 'Green net check rejected image (input)', status: 400 } }).kind).toBe('safety');
    expect(classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence: { error: 'DataInspectionFailed' } }).kind).toBe('safety');
  });

  it('sorts the codes providers publish, before it has ever met them', () => {
    const kind = (evidence: Record<string, unknown>) => classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence }).kind;
    // Alibaba, as text inside an OpenRouter failed-video answer.
    expect(kind({ error: '{"name": "InvalidFile.NoHuman", "code": 400, "message": "No human detected in the image"}' })).toBe('request_invalid');
    expect(kind({ error: '{"name": "InvalidFile.Duration", "code": 400, "message": "bad file"}' })).toBe('file_limit');
    expect(kind({ error: '{"name": "InvalidFile.Format", "code": 400, "message": "bad file"}' })).toBe('file_format');
    expect(kind({ error: '{"name": "Arrearage", "code": 400, "message": "Access denied, please make sure your account is in good standing."}' })).toBe('provider_balance');
    expect(kind({ error: '{"name": "Throttling.RateQuota", "code": 429, "message": "Requests rate limit exceeded"}' })).toBe('provider_busy');
    expect(kind({ error: '{"name": "InternalError.Timeout", "code": 500, "message": "no result"}' })).toBe('timeout');
    // The safety service failing is not the person's picture being unsafe.
    expect(kind({ error: '{"name": "InvalidParameter.DataInspection", "code": 400, "message": "Unable to download the media resource during the data inspection process."}' })).toBe('request_invalid');
    expect(kind({ error: 'throttling.data_inspection' })).toBe('provider_busy');
    expect(kind({ error: 'timeout.data_inspection' })).toBe('timeout');
    // OpenRouter's provider metadata, Runware and ElevenLabs, in the code field.
    expect(kind({ provider_code: 'content_policy_violation', provider_message: 'x' })).toBe('safety');
    expect(kind({ provider_code: 'image_too_large', provider_message: 'x' })).toBe('file_limit');
    expect(kind({ provider_code: 'rejectedContent', provider_message: 'x' })).toBe('safety');
    expect(kind({ provider_code: 'conflictParameters', provider_message: 'x' })).toBe('timing_conflict');
    expect(kind({ provider_code: 'serviceOverloaded', provider_message: 'x' })).toBe('provider_busy');
    expect(kind({ provider_code: 'insufficient_credits', provider_message: 'x' })).toBe('provider_balance');
    expect(kind({ provider_code: 'invalid_api_key', provider_message: 'x' })).toBe('provider_access');
    expect(kind({ provider_code: 'audio_too_long', provider_message: 'x' })).toBe('file_limit');
  });

  it('does not take an ordinary word in a sentence for a code', () => {
    expect(classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence: { error: 'Video generation failed' } }).kind).toBe('unknown');
    expect(classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence: { error: 'A refusal was returned by throttling logic' } }).kind).toBe('provider_busy');
    expect(classifyMediaFailure({ failureCode: 'MEDIA_FAILED', evidence: { error: 'An odd refusal came back from the model' } }).kind).toBe('unknown');
  });
});
