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
  // Alibaba's check on HappyWan ("Green net"): production, 29 Dec 2026, three refusals of one person's pictures.
  ['safety', /data ?inspection|green ?net|check rejected (?:the )?(?:image|picture|video|audio|prompt|text|input)|risk ?control/i],
  ['safety', /\[blocked\]|safety (?:guard|check|filter|system|polic)|content (?:polic|filter|moderat|violat|safety)|moderation|inappropriate|sensitive (?:content|information|word)|nsfw|flagged|prohibited|not allowed by (?:our|the) polic|violat\w* (?:our|the)? ?(?:usage |content )?polic|data_inspection_failed|risk control|child-related|real person|public figure|celebrity|copyright|usage guidelines|sensitivecontent|privacyinformation/i],
  ['timing_conflict', /timing conflicts? with|conflicts? with (?:the )?(?:parameters\.)?duration/i],
  ['file_format', /unsupported (?:audio|video|image|media|file) (?:format|type|codec)|(?:audio|video|image|media|file) format (?:is )?(?:not supported|unsupported|invalid)|invalid (?:audio|video|image|media|file) (?:format|type)|unsupported (?:format|codec|mime|content type|file type)|format (?:is )?not supported|could not (?:decode|read|parse) (?:the )?(?:audio|video|image|file)|cannot (?:decode|read) (?:the )?(?:audio|video|image|file)|corrupt/i],
  ['file_limit', /too (?:long|large|big|short|small)|exceeds? (?:the )?(?:maximum|max|limit|allowed)|(?:maximum|max) (?:duration|length|size|resolution|file size)|duration (?:must|should|exceeds|is longer|is shorter)|file size|resolution (?:must|is too|should)|at (?:most|least) \d+ ?(?:s|sec|seconds|mb|px|pixels)/i],
  ['timeout', /timed? ?out|deadline exceeded|took too long/i],
  ['provider_busy', /overload|too many requests|rate limit|capacity|busy|concurren|try again later|temporarily unavailable|service unavailable|internal (?:server )?error|bad gateway|upstream|queue is full|throttl|no endpoints found|lease or revision changed/i],
  // Said last, so every more exact reason above wins: the request itself was not accepted as written.
  ['request_invalid', /is not valid|invalid (?:option|parameter|value|request|input)|does not support|not supported|expected one of|must be (?:one of|between|at|less|greater)|omit \w+/i],
];

/**
 * The codes providers publish in their own error references, read on 29 Dec 2026, so a refusal we have not met
 * yet is still sorted the first time it happens. A code is exact, so it is checked before the looser words above.
 *   OpenRouter  openrouter.ai/docs/api-reference/errors (the provider metadata's error_type)
 *   Alibaba     alibabacloud.com/help/en/model-studio/error-code (HappyWan answers pass through OpenRouter as text)
 *   Runware     runware.ai/docs/models-api/errors
 *   ElevenLabs  elevenlabs.io/docs/eleven-api/resources/errors
 * Keys are lower case. A code ending in ".*" covers every code under that name that has no line of its own.
 */
const PROVIDER_CODE_KINDS: Readonly<Record<string, MediaFailureKind>> = {
  // The provider's safety check refused the prompt, a file or the result.
  datainspectionfailed: 'safety', data_inspection_failed: 'safety', datainspectionerror: 'safety', ipinfringementsuspect: 'safety',
  faqruleblocked: 'safety', customroleblocked: 'safety', content_policy_violation: 'safety', refusal: 'safety', rejectedcontent: 'safety',
  // The safety service itself was down or slow, or could not fetch the file: nothing was judged unsafe.
  'invalidparameter.datainspection': 'request_invalid', 'throttling.data_inspection': 'provider_busy',
  'internal_error.data_inspection': 'provider_busy', 'timeout.data_inspection': 'timeout',
  // A file the model cannot read.
  'invalidfile.format': 'file_format', invalidimageformat: 'file_format', 'invalidimage.fileformat': 'file_format',
  'badrequest.unsupportedfileformat': 'file_format', 'invalidfile.openerror': 'file_format', invalid_image_format: 'file_format',
  'audio.decodererror': 'file_format', 'audio.audiorateerror': 'file_format', unsupported_image_format: 'file_format',
  invalid_image: 'file_format', invalid_audio: 'file_format', invalid_audio_format: 'file_format', invalid_file_type: 'file_format',
  // A file or text that is too long, too large, too short or too small.
  'invalidfile.size': 'file_limit', 'invalidfile.duration': 'file_limit', 'invalidfile.audiolengtherror': 'file_limit',
  'invalidfile.imagesize': 'file_limit', 'invalidfile.resolution': 'file_limit', 'invalidfile.aspectratio': 'file_limit',
  'invalidfile.fps': 'file_limit', invalidimageresolution: 'file_limit', 'invalidimage.imagesize': 'file_limit',
  'badrequest.toolarge': 'file_limit', 'audio.durationlimiterror': 'file_limit', 'audio.audioshorterror': 'file_limit',
  image_size_exceeded: 'file_limit', image_file_size_exceeded: 'file_limit', context_length_exceeded: 'file_limit',
  image_too_large: 'file_limit', image_too_small: 'file_limit', payload_too_large: 'file_limit', string_too_long: 'file_limit',
  max_tokens_exceeded: 'file_limit', token_limit_exceeded: 'file_limit', text_too_long: 'file_limit', audio_too_long: 'file_limit',
  request_too_large: 'file_limit', text_too_short: 'file_limit', audio_too_short: 'file_limit',
  // The picture does not show what this model needs (no person, two people, a face turned away), a file the provider
  // could not fetch, or a setting it does not take.
  'invalidfile.*': 'request_invalid', 'invalidimage.*': 'request_invalid', invalidperson: 'request_invalid', 'invalidurl': 'request_invalid',
  'invalidurl.*': 'request_invalid', 'badrequest.*': 'request_invalid', invalidparameter: 'request_invalid', 'invalidparameter.*': 'request_invalid',
  invalid_request_error: 'request_invalid', invalid_image_url: 'request_invalid', image_not_found: 'request_invalid',
  image_download_failed: 'request_invalid', invalid_request: 'request_invalid', invalid_prompt: 'request_invalid', unprocessable: 'request_invalid',
  rejectedrequest: 'request_invalid', invalidmedia: 'request_invalid', unreachablemedia: 'request_invalid', missingparameter: 'request_invalid',
  unsupportedparameter: 'request_invalid', invalidtype: 'request_invalid', invalidvalue: 'request_invalid', invalidduration: 'request_invalid',
  empty_text: 'request_invalid', invalid_text: 'request_invalid', invalid_parameters: 'request_invalid', missing_required_field: 'request_invalid',
  invalid_voice_id: 'request_invalid', invalid_voice_settings: 'request_invalid', unsupported_model: 'request_invalid',
  voice_not_found: 'request_invalid', model_not_found: 'request_invalid',
  conflictparameters: 'timing_conflict',
  // Money or quota at the provider: ours, never the person's.
  arrearage: 'provider_balance', prepaidbilloverdue: 'provider_balance', postpaidbilloverdue: 'provider_balance',
  budgetlimitexceeded: 'provider_balance', commoditynotpurchased: 'provider_balance', 'allocationquota.freetieronly': 'provider_balance',
  insufficient_quota: 'provider_balance', payment_required: 'provider_balance', insufficient_credits: 'provider_balance',
  quota_exceeded: 'provider_balance', in_flight_budget_exhausted: 'provider_busy', weight_exceeds_budget: 'provider_balance',
  // The key or its permissions.
  invalidapikey: 'provider_access', invalid_api_key: 'provider_access', missing_api_key: 'provider_access', accessdenied: 'provider_access',
  access_denied: 'provider_access', 'accessdenied.*': 'provider_access', 'model.accessdenied': 'provider_access',
  'workspace.accessdenied': 'provider_access', permission_denied: 'provider_access', insufficient_permissions: 'provider_access',
  subscription_required: 'provider_access', feature_not_available: 'provider_access', voice_access_denied: 'provider_access',
  model_access_denied: 'provider_access',
  // Busy, limited or broken at the provider for now.
  throttling: 'provider_busy', 'throttling.*': 'provider_busy', rate_limit_exceeded: 'provider_busy', limit_requests: 'provider_busy',
  serviceunavailable: 'provider_busy', modelunavailable: 'provider_busy', internalerror: 'provider_busy', 'internalerror.*': 'provider_busy',
  systemerror: 'provider_busy', modelservicefailed: 'provider_busy', provider_overloaded: 'provider_busy', provider_unavailable: 'provider_busy',
  serviceoverloaded: 'provider_busy', unavailableprovider: 'provider_busy', providerratelimitexceeded: 'provider_busy',
  concurrent_limit_exceeded: 'provider_busy', too_many_concurrent_requests: 'provider_busy', system_busy: 'provider_busy',
  daily_generation_limit_reached: 'provider_busy', service_unavailable: 'provider_busy', internal_error: 'provider_busy',
  'internalerror.timeout': 'timeout', requesttimeout: 'timeout', responsetimeout: 'timeout', timedouttask: 'timeout', timeoutprovider: 'timeout',
};

/** One code, or its family ("InvalidFile.NoHuman" is an "InvalidFile.*"). */
function codeKind(code: string): MediaFailureKind | undefined {
  const key = code.toLowerCase();
  if (Object.hasOwn(PROVIDER_CODE_KINDS, key)) return PROVIDER_CODE_KINDS[key];
  const family = key.includes('.') ? `${key.slice(0, key.indexOf('.'))}.*` : undefined;
  return family && Object.hasOwn(PROVIDER_CODE_KINDS, family) ? PROVIDER_CODE_KINDS[family] : undefined;
}

/**
 * A published code, from the provider's code field or written inside its message (HappyWan's refusals arrive as
 * JSON text). Inside a message only words shaped like a code count (a dot, an underscore or a capital within), so
 * an ordinary word such as "refusal" in a sentence is left to the word lists.
 */
function publishedCodeKind(providerCode: string | undefined, reason: string | undefined): MediaFailureKind | undefined {
  const direct = providerCode ? codeKind(providerCode) : undefined;
  if (direct) return direct;
  for (const word of (reason ?? '').match(/[A-Za-z][A-Za-z0-9]*(?:[._][A-Za-z0-9]+)*/g) ?? []) {
    if (!/[._]|[a-z][A-Z]/.test(word)) continue;
    const kind = codeKind(word);
    if (kind) return kind;
  }
  return undefined;
}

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
  const fromText = publishedCodeKind(providerCode, reason) ?? TEXT_KINDS.find(([, pattern]) => pattern.test(said))?.[0];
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
