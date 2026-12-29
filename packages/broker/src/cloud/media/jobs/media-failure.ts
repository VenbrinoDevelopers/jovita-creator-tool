/**
 * Why a media job failed, sorted into a small set of kinds the app can explain to a person.
 *
 * Until 29 Dec 2026 every failure reached the person as "The generation failed": the provider's own reason
 * ("Prompt timing conflicts with parameters.duration", "media[5]: Unsupported audio format", a blocked word)
 * stayed encrypted on the media job. The kind says whose side the problem is on, so a reason never seen before
 * still tells the person the one thing that matters: change something, or just try again.
 */
export type MediaFailureKind =
  /** The prompt names a length that disagrees with the chosen length. */
  | 'timing_conflict'
  /** A file the model cannot read (M4A sound, an odd picture or video format). */
  | 'file_format'
  /** A file that is too long, too large or too small for the model. */
  | 'file_limit'
  /** The provider's safety check refused the prompt or a file. */
  | 'safety'
  /** The provider refused the request for a reason the person can change, not covered above. */
  | 'request_invalid'
  /** Our account at the provider has no money or no quota left. */
  | 'provider_balance'
  /** Our key was refused. */
  | 'provider_access'
  /** The provider is overloaded, rate limited or broken on its side. */
  | 'provider_busy'
  /** The provider or our own wait ran out of time. */
  | 'timeout'
  /** The provider made a result and we could not keep it. */
  | 'result_lost'
  | 'unknown';

export interface MediaFailure {
  kind: MediaFailureKind;
  /** The provider's or the broker's own words, cleaned and cut short. For Admin, never shown to the person. */
  reason?: string;
  /** The provider's HTTP status, when it refused the request outright. */
  status?: number;
}

const KINDS: readonly MediaFailureKind[] = ['timing_conflict', 'file_format', 'file_limit', 'safety', 'request_invalid',
  'provider_balance', 'provider_access', 'provider_busy', 'timeout', 'result_lost', 'unknown'];

export function isMediaFailureKind(value: unknown): value is MediaFailureKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}

/** Broker codes whose meaning is fixed, whatever the provider said. */
const CODE_KINDS: Record<string, MediaFailureKind> = {
  VIDEO_TOO_LONG: 'file_limit', VIDEO_TOO_LARGE: 'file_limit', VOICE_TOO_LONG: 'file_limit', SOURCE_TOO_LONG: 'file_limit',
  MEDIA_DURATION_REQUIRES_EDIT: 'file_limit', UPSCALE_SIZE_INVALID: 'file_limit', UPSCALE_TARGET_INVALID: 'file_limit',
  VIDEO_REFERENCE_UNSUPPORTED: 'file_format', SOURCE_UNSUPPORTED: 'file_format', SOURCE_INVALID: 'file_format',
  VOICE_REFERENCE_UNSUPPORTED: 'file_format', VOICE_REFERENCE_INVALID: 'file_format', SPEECH_INPUT_UNSUPPORTED: 'file_format',
  SPEECH_SOURCE_INVALID: 'file_format', MUSIC_INPUT_UNSUPPORTED: 'file_format', UPSCALE_VIDEO_INVALID: 'file_format',
  LIPSYNC_VIDEO_INVALID: 'file_format', VIDEO_AUDIO_UNSUPPORTED: 'file_format',
  TIMED_OUT: 'timeout', RETRY_LIMIT_EXCEEDED: 'timeout', PRE_DISPATCH_RETRY_LIMIT_EXCEEDED: 'provider_busy',
  DISPATCH_OUTCOME_UNKNOWN: 'provider_busy',
  PROVIDER_RESULT_PERSISTENCE_LOST: 'result_lost', SYNCHRONOUS_RESULT_PERSISTENCE_LOST: 'result_lost',
  ASSET_PERSISTENCE_FAILED: 'result_lost', PROVIDER_OUTPUT_LINK_REJECTED: 'result_lost', MUSIC_EDIT_RESULT_LOST: 'result_lost',
  H3_AUDIO_MISSING: 'result_lost', ATTACHMENT_STORAGE_QUOTA_EXCEEDED: 'request_invalid',
  // The result came back but did not fit what was asked (a join or a remix whose timing moved): ours, not the person's.
  MEDIA_JOIN_INCOMPATIBLE: 'result_lost', REMIX_TIMING_CHANGED: 'result_lost',
  // The model's route is switched off or gone for now.
  VIDEO_ROUTE_UNAVAILABLE: 'provider_busy', SPEECH_ROUTE_UNAVAILABLE: 'provider_busy', MEDIA_ROUTE_NOT_QUALIFIED: 'provider_busy',
  // The model no longer takes this length, size or kind of file: another setting or model will work.
  VIDEO_RESOLUTION_UNSUPPORTED: 'request_invalid', VIDEO_DURATION_UNSUPPORTED: 'request_invalid', VIDEO_ASPECT_RATIO_UNSUPPORTED: 'request_invalid',
  VIDEO_REMIX_INCOMPATIBLE: 'request_invalid', VIDEO_TASK_UNSUPPORTED: 'request_invalid', VIDEO_REQUEST_INVALID: 'request_invalid',
  VIDEO_PROMPT_INVALID: 'request_invalid',
};

/**
 * Words providers use, checked in this order: money first (a "quota" refusal can also carry a 429), then safety,
 * then the person's own input. Read from real failures: production on 24 to 28 Dec 2026, and the 221 failed media
 * jobs in the development database on 29 Dec 2026 (every reason there is covered by a test).
 */
const TEXT_KINDS: readonly (readonly [MediaFailureKind, RegExp])[] = [
  ['provider_balance', /insufficient (?:balance|credit|fund|quota)|not enough (?:credit|balance|fund)|out of credit|credit(?:s)? (?:exhausted|depleted|limit)|balance (?:is )?(?:too low|low|insufficient|not enough)|payment required|billing (?:hard )?limit|quota (?:exceeded|exhausted)|exceeded your (?:current )?quota|top ?up|recharge|within its available credit|requires more credits|arrearage|account (?:is )?(?:overdue|in arrears)|available credits|credits are depleted|not enough \w+ balance|with your current balance/i],
  ['safety', /\[blocked\]|safety (?:guard|check|filter|system|polic)|content (?:polic|filter|moderat|violat|safety)|moderation|inappropriate|sensitive (?:content|information|word)|nsfw|flagged|prohibited|not allowed by (?:our|the) polic|violat\w* (?:our|the)? ?(?:usage |content )?polic|data_inspection_failed|risk control|child-related|real person|public figure|celebrity|copyright|usage guidelines|sensitivecontent|privacyinformation/i],
  ['timing_conflict', /timing conflicts? with|conflicts? with (?:the )?(?:parameters\.)?duration/i],
  ['file_format', /unsupported (?:audio|video|image|media|file) (?:format|type|codec)|(?:audio|video|image|media|file) format (?:is )?(?:not supported|unsupported|invalid)|invalid (?:audio|video|image|media|file) (?:format|type)|unsupported (?:format|codec|mime|content type|file type)|format (?:is )?not supported|could not (?:decode|read|parse) (?:the )?(?:audio|video|image|file)|cannot (?:decode|read) (?:the )?(?:audio|video|image|file)|corrupt/i],
  ['file_limit', /too (?:long|large|big|short|small)|exceeds? (?:the )?(?:maximum|max|limit|allowed)|(?:maximum|max) (?:duration|length|size|resolution|file size)|duration (?:must|should|exceeds|is longer|is shorter)|file size|resolution (?:must|is too|should)|at (?:most|least) \d+ ?(?:s|sec|seconds|mb|px|pixels)/i],
  ['timeout', /timed? ?out|deadline exceeded|took too long/i],
  ['provider_busy', /overload|too many requests|rate limit|capacity|busy|concurren|try again later|temporarily unavailable|service unavailable|internal (?:server )?error|bad gateway|upstream|queue is full|throttl|no endpoints found|lease or revision changed/i],
  // Said last, so every more exact reason above wins: the request itself was not accepted as written.
  ['request_invalid', /is not valid|invalid (?:option|parameter|value|request|input)|does not support|not supported|expected one of|must be (?:one of|between|at|less|greater)|omit \w+/i],
];

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The same cleaning the provider clients use, so a link, a key or a blob never rides along in a reason. */
export function cleanFailureReason(value: unknown, maximum = 300): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/data:[^\s"'<>]+/gi, '[MEDIA]')
    .replace(/\bBearer\s+\S+/gi, '[CREDENTIAL]')
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, '[CREDENTIAL]')
    .replace(/[A-Za-z0-9+/]{100,}={0,2}/g, '[DATA]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, maximum) : undefined;
}

/** The reason, wherever this provider's record keeps it. OpenRouter's failed video status nests it under `error`. */
function evidenceReason(evidence: Record<string, unknown>): string | undefined {
  const error = record(evidence.error);
  const metadata = record(error.metadata);
  return text(evidence.provider_message) ?? text(evidence.reason) ?? text(error.message) ?? text(metadata.raw)
    ?? text(evidence.error) ?? text(evidence.failure_reason) ?? text(evidence.message);
}

function evidenceCode(evidence: Record<string, unknown>): string | undefined {
  const error = record(evidence.error);
  const code = evidence.provider_code ?? error.code ?? error.type ?? evidence.code;
  return typeof code === 'string' || typeof code === 'number' ? String(code).slice(0, 80) : undefined;
}

function statusKind(status: number | undefined): MediaFailureKind | undefined {
  if (status === undefined) return undefined;
  if (status === 402) return 'provider_balance';
  if (status === 401 || status === 403) return 'provider_access';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429 || status >= 500) return 'provider_busy';
  if (status === 413) return 'file_limit';
  if (status === 415) return 'file_format';
  if (status >= 400) return 'request_invalid';
  return undefined;
}

export function classifyMediaFailure(input: { failureCode?: string; evidence?: Record<string, unknown> }): MediaFailure {
  const evidence = input.evidence ?? {};
  const status = Number.isSafeInteger(evidence.status) ? Number(evidence.status) : undefined;
  const providerCode = evidenceCode(evidence);
  const reason = cleanFailureReason(evidenceReason(evidence));
  const said = `${providerCode ?? ''} ${reason ?? ''}`;
  const fromText = TEXT_KINDS.find(([, pattern]) => pattern.test(said))?.[0];
  const fromCode = input.failureCode ? CODE_KINDS[input.failureCode] : undefined;
  // What the provider said wins over the status number: a 400 that says "insufficient balance" is about our money,
  // and a 403 that says "content policy" is about the request. A 401 or 402 is never the person's doing.
  const fromStatus = statusKind(status);
  const kind = status === 401 || status === 402 ? fromStatus!
    : fromText ?? fromCode ?? fromStatus
      // A provider that accepted the job and then failed it, saying something we do not recognise.
      ?? 'unknown';
  // A broker code with no provider words still tells Admin something ("VIDEO_TOO_LONG").
  const shown = reason ?? (input.failureCode && !['PROVIDER_FAILED', 'PROVIDER_REJECTED'].includes(input.failureCode) ? undefined : providerCode);
  return { kind, ...(shown ? { reason: shown } : {}), ...(status !== undefined && status >= 400 && status < 600 ? { status } : {}) };
}
