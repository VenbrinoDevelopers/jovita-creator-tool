import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { captureReusableInput } from './remix-input.js';

const settingKeys = new Set('profile model aspect_ratio resolution duration format output_format seed count voice_id language speed style background kind fps width height quality theme locale preset page_size shot_type character_mode instrumental loop_to_duration additional_duration target_duration stem_count'.split(' '));
/** Default SDK capture. The private file is read by the runtime, never published by this helper. */
export async function recordValidatedExecution({ toolId, version, operationId, input, output, resources = [] }) {
  const path = process.env.JOVITA_EXECUTION_CAPTURE_PATH;
  if (!path) return;
  const settings = Object.fromEntries(Object.entries(input ?? {}).filter(([key, value]) => settingKeys.has(key)
    && ((typeof value === 'string' && value.length <= 200 && !/[\r\n]/.test(value) && !/^(?:\/|~[/\\]|[A-Za-z]:[/\\]|file:)/.test(value))
      || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))));
  const outputs = (Array.isArray(output?.files) ? output.files : []).slice(0, 20).map(file => Object.fromEntries(
    ['path', 'sha256', 'width', 'height', 'duration', 'media_type', 'size'].filter(key => file[key] !== undefined).map(key => [key, file[key]])));
  const content = captureReusableInput(input, settingKeys);
  try {
    await writeFile(path, JSON.stringify({ version: 2, toolId, sourceVersion: version, operationId, settings, input: content, outputs, resources }), { mode: 0o600 });
  } catch {
    // A capture problem must not turn an already delivered paid result into a retry.
    process.stderr.write('Remix setup could not be recorded; the delivered result is unchanged.\n');
  }
}
const extensions = new Set('.html .htm .astro .css .js .mjs .ts .tsx .jsx .json .yaml .yml .typ .md .txt .csv .svg .png .jpg .jpeg .webp .woff .woff2 .mp4 .mp3 .wav'.split(' '));
const excluded = /^(?:\.env(?:\..*)?|\.git|node_modules|\.jovita|\.ssh|\.npmrc|credentials.*|secrets?.*|.*\.(?:pem|key|p12))$/i;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function checkedName(name) {
  if (typeof name !== 'string' || !name || name.length > 240 || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..' || excluded.test(part)) || name.startsWith('/'))
    throw new Error('PORTABLE_PATH_INVALID');
  return name;
}
/** Default portable project copy. Excludes dependencies, private state and secrets; never executes files. */
export async function exportPortableProject(root, kind = 'project') {
  if (!['project', 'template', 'brand', 'editing'].includes(kind)) throw new Error('PORTABLE_KIND_INVALID');
  const base = resolve(root), files = [];
  let total = 0;
  async function walk(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (excluded.test(entry.name) || entry.isSymbolicLink()) continue;
      const name = checkedName(`${prefix}${entry.name}`);
      if (entry.isDirectory()) { await walk(join(directory, entry.name), `${name}/`); continue; }
      if (!entry.isFile() || !extensions.has(extname(name).toLowerCase())) continue;
      const bytes = await readFile(join(directory, entry.name));
      total += bytes.length;
      if (files.length >= 200 || total > 25 * 1024 * 1024) throw new Error('PORTABLE_LIMIT_EXCEEDED');
      if (bytes.length < 2 * 1024 * 1024 && /(?:api[_-]?key|secret[_-]?key|access[_-]?token|authorization|password)\s*["']?\s*[:=]\s*["'][^"']+["']/i.test(bytes.toString('utf8')))
        throw new Error(`PORTABLE_SECRET_DETECTED: ${name}`);
      files.push({ name, sha256: hash(bytes), data: bytes.toString('base64') });
    }
  }
  await walk(base);
  if (!files.length) throw new Error('PORTABLE_PROJECT_EMPTY');
  return Buffer.from(JSON.stringify({ format: 'jovita.project', version: 1, kind, files }));
}
export async function restorePortableProject(bytes, destination) {
  if (bytes.length > 35 * 1024 * 1024) throw new Error('PORTABLE_LIMIT_EXCEEDED');
  const input = JSON.parse(bytes.toString('utf8'));
  if (input.format !== 'jovita.project' || input.version !== 1 || !Array.isArray(input.files) || !input.files.length || input.files.length > 200)
    throw new Error('PORTABLE_PROJECT_INVALID');
  const paths = new Set(); let total = 0;
  const files = input.files.map(file => {
    const name = checkedName(file.name);
    if (paths.has(name) || !extensions.has(extname(name).toLowerCase()) || typeof file.data !== 'string') throw new Error('PORTABLE_PROJECT_INVALID');
    paths.add(name); const data = Buffer.from(file.data, 'base64'); total += data.length;
    if (hash(data) !== file.sha256 || total > 25 * 1024 * 1024) throw new Error('PORTABLE_CHECKSUM_INVALID');
    return { name, data };
  });
  const target = resolve(destination), temporary = `${target}.${randomUUID()}.restore`;
  if (await lstat(target).catch(() => undefined)) throw new Error('PORTABLE_DESTINATION_EXISTS');
  try {
    await mkdir(temporary, { recursive: true, mode: 0o700 });
    for (const file of files) {
      const path = resolve(temporary, file.name);
      if (!path.startsWith(`${temporary}${sep}`)) throw new Error('PORTABLE_PATH_INVALID');
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, file.data, { flag: 'wx', mode: 0o600 });
    }
    await rename(temporary, target);
  } finally { await rm(temporary, { recursive: true, force: true }); }
  return { root: target, kind: input.kind, files: files.map(file => file.name) };
}
