import { compileMediaJob } from '../cloud/media/jobs/media-route-policy.js';

/**
 * Music and stem separation for tools (approved 28 Nov 2026). These reuse Music Studio's checked routes: the tool's
 * request is compiled exactly as a Music Studio request would be, so the same limits apply, and it runs on the tool
 * developer's own key (ElevenLabs or OpenRouter).
 *
 *   audio:elevenlabs/stems:minute      separate-stems on a recording or a video's soundtrack: vocals + music (2) or 6 parts. ~$0.075 / $0.15 per minute.
 *   audio:elevenlabs/music_v2:second   generate | extend | remix | replace-section | insert-section | score-video. $0.15 per minute.
 *   audio:google/lyria-3-clip-preview:second   a 30-second draft (OpenRouter).
 *   audio:google/lyria-3-pro-preview:second    a full piece (OpenRouter).
 */
export const TOOL_MUSIC_MODELS: Readonly<Record<string, { provider: 'elevenlabs' | 'openrouter'; operations: readonly string[] }>> = {
  'elevenlabs/stems': { provider: 'elevenlabs', operations: ['separate-stems'] },
  'elevenlabs/music_v2': { provider: 'elevenlabs', operations: ['generate', 'extend', 'remix', 'replace-section', 'insert-section', 'score-video'] },
  'google/lyria-3-clip-preview': { provider: 'openrouter', operations: ['generate'] },
  'google/lyria-3-pro-preview': { provider: 'openrouter', operations: ['generate'] },
};

export function isToolMusicModel(model: unknown): model is string {
  return typeof model === 'string' && Object.hasOwn(TOOL_MUSIC_MODELS, model);
}

const MUSIC_FIELDS = ['prompt', 'duration', 'additional_duration', 'target_duration', 'preserve', 'cues', 'instrumental', 'loop_to_duration',
  'lyrics', 'sections', 'start_ms', 'end_ms', 'section_name', 'insert_at_ms', 'stem_count', 'output_format'] as const;
/** Fields a tool request may carry besides the music fields: the key's model, the operation and the owned source files. */
const TOOL_FIELDS = new Set(['model', 'operation', 'count', 'source_audio_attachment_id', 'source_video_attachment_id', ...MUSIC_FIELDS]);

/**
 * Compiles a tool's music call. Returns the provider, Music Studio's internal model, the operation id the worker reads
 * (`<operation>-tool`), the normalized request and the seconds it bills (the length made, or the source length for
 * stems and video scoring).
 */
export function compileToolMusic(model: string, request: Record<string, unknown>): {
  provider: 'elevenlabs' | 'openrouter'; model: string; operationId: string; request: Record<string, unknown>; seconds: number;
} {
  const route = TOOL_MUSIC_MODELS[model];
  if (!route) throw new Error('Unsupported tool music model');
  for (const key of Object.keys(request)) if (!TOOL_FIELDS.has(key)) throw new Error(`Unsupported music field: ${key}`);
  const operation = String(request.operation ?? route.operations[0]);
  if (!route.operations.includes(operation)) throw new Error(`${model} does not do ${operation}`);
  if (request.count !== undefined && request.count !== 1) throw new Error('Tool music makes one result per call');
  const profile = model === 'google/lyria-3-clip-preview' ? 'fast' : model === 'google/lyria-3-pro-preview' ? 'auto'
    : operation === 'generate' ? 'pro' : 'auto';
  const studio: Record<string, unknown> = { schema_version: '1', count: 1 };
  for (const field of MUSIC_FIELDS) if (request[field] !== undefined) studio[field] = request[field];
  if (request.source_audio_attachment_id !== undefined) studio.source_audio = request.source_audio_attachment_id;
  if (request.source_video_attachment_id !== undefined) studio.source_video = request.source_video_attachment_id;
  // Stems from a video: compiled as a recording (same limits), then sent as the video; the worker splits its soundtrack.
  const stemsFromVideo = operation === 'separate-stems' && studio.source_audio === undefined && studio.source_video !== undefined;
  if (stemsFromVideo) { studio.source_audio = studio.source_video; delete studio.source_video; }
  const compiled = compileMediaJob({ studio: 'music-studio', operation, profile, request: studio });
  if (stemsFromVideo) {
    compiled.request.source_video_attachment_id = compiled.request.source_audio_attachment_id;
    delete compiled.request.source_audio_attachment_id;
  }
  const expected = route.provider === 'elevenlabs' ? 'music_v2' : model;
  if (compiled.provider !== route.provider || compiled.model !== expected) throw new Error('Music route does not match the approved key');
  const seconds = Number(compiled.request.duration);
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error('Music length is unknown');
  return { provider: route.provider, model: compiled.model, operationId: `${operation}-tool`, request: compiled.request, seconds };
}
