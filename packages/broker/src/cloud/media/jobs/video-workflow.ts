export type VideoWorkflowJob = 'motion-transfer' | 'object-swap' | 'restyle' | 'relight';
const JOBS: readonly string[] = ['motion-transfer', 'object-swap', 'restyle', 'relight'];
/** Frozen by the authenticated Jovita server, never accepted from a tool runtime directly. */
export interface ApprovedVideoWorkflow {
  version: 1;
  mode: VideoWorkflowJob;
  model: string;
  resolution: string;
  /** explicit: whole seconds; follow: the provider follows the clip (-1); source: no duration is sent. */
  durationMapping: 'explicit' | 'follow' | 'source';
  aspectMapping?: 'nearest' | 'follow';
  /** Whole seconds that were priced. The clip itself is never cut; a longer result is. */
  seconds: number;
  referenceMapping: 'input-references' | 'keyframes' | 'none';
  audio: 'local-source' | 'provider-source' | 'unsupported';
  preserveAudio: boolean;
  source: { attachmentId: string; durationMs: number; width: number; height: number; hasAudio: boolean; size: number };
  maxReferences: number;
  minSeconds: number;
  maxSeconds: number;
  maxBytes: number;
  providerSkus: Record<string, number>;
}
/** Models whose clip edit an approved workflow may ask for with `task: "edit"`. */
const WORKFLOW_EDIT_MODELS = new Set(['alibaba/happywan', 'alibaba/happywan-prime']);
export function approvedVideoWorkflow(request: Record<string, unknown>): ApprovedVideoWorkflow | undefined {
  if (request.video_workflow === undefined) {
    if (JOBS.includes(String(request.operation))) throw new Error('Remix requires an approved workflow');
    return;
  }
  const w = request.video_workflow as ApprovedVideoWorkflow;
  if (!w || w.version !== 1 || !JOBS.includes(w.mode) || request.operation !== w.mode
    || request.model !== w.model || request.resolution !== w.resolution || request.source_video_attachment_id !== w.source?.attachmentId
    || !['explicit','follow','source'].includes(w.durationMapping) || (w.aspectMapping !== undefined && !['nearest','follow'].includes(w.aspectMapping)) || !['input-references','keyframes','none'].includes(w.referenceMapping)
    || !['local-source','provider-source','unsupported'].includes(w.audio) || typeof w.preserveAudio !== 'boolean') throw new Error('Invalid approved Remix workflow');
  // 45 s is the longest any route takes (HappyWan, 9 Dec 2026); the approved route's own maxSeconds still binds.
  const s = w.source;
  if (!Number.isFinite(s.durationMs) || s.durationMs <= 0 || s.durationMs > 45100
    || !Number.isSafeInteger(s.size) || s.size <= 0 || !Number.isSafeInteger(s.width) || s.width <= 0
    || !Number.isSafeInteger(s.height) || s.height <= 0 || typeof s.hasAudio !== 'boolean'
    || !Number.isFinite(w.minSeconds) || !Number.isFinite(w.maxSeconds) || w.maxSeconds > 45 || w.minSeconds <= 0
    || !Number.isSafeInteger(w.seconds) || w.seconds < w.minSeconds || w.seconds > w.maxSeconds
    // Whole seconds that cover the clip, give or take the few frames encoders leave over. A model that starts at
    // five seconds may be asked for five with a four-second clip.
    || w.seconds * 1000 < s.durationMs - 101 || w.seconds * 1000 >= s.durationMs + (w.seconds === w.minSeconds ? 1001 : 1000)
    || !Number.isSafeInteger(w.maxBytes) || w.maxBytes <= 0 || s.size > w.maxBytes
    || !Number.isInteger(w.maxReferences) || w.maxReferences < 0 || w.maxReferences > 8
    || request.count !== 1 || request.duration !== w.seconds) throw new Error('Remix exceeds the approved source limits');
  if (request.first_frame_attachment_id !== undefined || request.last_frame_attachment_id !== undefined
    || request.source_image_attachment_id !== undefined || request.source_audio_attachment_id !== undefined
    || request.input_references !== undefined || request.frame_images !== undefined || request.provider !== undefined)
    throw new Error('Remix references must match the approved inputs');
  const images = request.reference_attachment_ids;
  const keys = request.keyframe_attachment_ids;
  if (images !== undefined && (!Array.isArray(images) || w.referenceMapping !== 'input-references'
    || images.some(r => !r || typeof r !== 'object' || (r as any).kind !== 'image' || typeof (r as any).attachment_id !== 'string')))
    throw new Error('Invalid Remix reference images');
  if (keys !== undefined && (!Array.isArray(keys) || w.referenceMapping !== 'keyframes' || keys.length > 5)) throw new Error('Invalid Remix keyframes');
  const count = (Array.isArray(images) ? images.length : 0) + (Array.isArray(keys) ? keys.length : 0);
  if (count > w.maxReferences || count > 8 || (w.mode === 'motion-transfer' && count < 1) || ((w.mode === 'restyle' || w.mode === 'relight') && count > 0)) throw new Error('Remix reference count is unsupported');
  if (s.hasAudio && w.preserveAudio && w.audio === 'unsupported') throw new Error('Selected Remix route cannot preserve source audio');
  // An edit route (Happy Wan, 9 Dec 2026) tells the provider to edit the clip itself. Only an approved edit or relight on a
  // model with an edit task may carry it, with whole seconds priced; the result follows the clip.
  if (request.task !== undefined && (request.task !== 'edit' || !WORKFLOW_EDIT_MODELS.has(String(request.model))
    || (w.mode !== 'object-swap' && w.mode !== 'relight') || w.durationMapping !== 'explicit')) throw new Error('Remix task is not an approved edit');
  if (!w.providerSkus || typeof w.providerSkus !== 'object' || !Object.keys(w.providerSkus).length
    || Object.values(w.providerSkus).some(p => !Number.isFinite(p) || p < 0)) throw new Error('Remix billing has not been verified');
  return w;
}
function hasInputModality(modalities: unknown[], kind: string): boolean {
  return modalities.some(item =>
    item === kind || (typeof item === 'object' && item !== null && (item as Record<string, unknown>).type === kind));
}
export function assertLiveVideoWorkflow(request: Record<string, unknown>, endpoint: Record<string, unknown>): void {
  const w = approvedVideoWorkflow(request)!;
  if (!w) throw new Error('Missing Remix workflow');
  const prices = endpoint.pricing_skus as Record<string, unknown> | undefined;
  for (const [sku, expected] of Object.entries(w.providerSkus)) {
    if (prices?.[sku] === undefined || Number(prices[sku]) !== expected) throw new Error('Remix pricing changed. Request a new reviewed quote.');
  }
  if (w.durationMapping === 'explicit' && (!Array.isArray(endpoint.supported_durations) || !endpoint.supported_durations.includes(request.duration)))
    throw new Error('Selected Remix route no longer supports the requested duration');
  if (w.durationMapping === 'follow' && (!Array.isArray(endpoint.supported_durations) || !endpoint.supported_durations.includes(-1)))
    throw new Error('Selected Remix route no longer follows the length of the clip');
  if (request.aspect_ratio !== undefined && (!Array.isArray(endpoint.supported_aspect_ratios) || !endpoint.supported_aspect_ratios.includes(request.aspect_ratio)))
    throw new Error('Selected Remix route no longer supports this shape');
  if (w.resolution !== 'source' && (!Array.isArray(endpoint.supported_resolutions) || !endpoint.supported_resolutions.includes(w.resolution)))
    throw new Error('Selected Remix route no longer supports the requested resolution');
  if (Array.isArray(endpoint.input_modalities) && (!hasInputModality(endpoint.input_modalities, 'video')
    || ((request.reference_attachment_ids as unknown[] | undefined)?.length && !hasInputModality(endpoint.input_modalities, 'image'))))
    throw new Error('Selected Remix route no longer supports the supplied references');
}
