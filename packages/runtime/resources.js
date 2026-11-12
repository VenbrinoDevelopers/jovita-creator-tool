import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, realpath, stat, rename, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { validateReusableInput } from './remix-input.js';
import { exportPortableProject, restorePortableProject } from './remix.js';

const roles = new Set(['identity', 'style', 'composition', 'source', 'template', 'project']);
/** Normal tool state storage. Portability is automatic when a record is read. */
export class ResourceStore {
  constructor(appId, options = {}) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(appId)) throw new Error('RESOURCE_APP_INVALID');
    this.root = resolve(options.root ?? process.env.JOVITA_RESOURCE_DIR ?? resolve(process.cwd(), '.jovita', 'resources'), appId);
    this.used = new Map();
    this.restored = new Map();
  }
  async create(kind, definition, projectRoot) {
    if (!roles.has(kind)) throw new Error('RESOURCE_KIND_INVALID');
    const checked = validateReusableInput(definition), handle = `res_${randomUUID()}`;
    const directory = resolve(this.root, handle), temporary = `${directory}.tmp`;
    const project = projectRoot ? JSON.parse((await exportPortableProject(projectRoot)).toString('utf8')) : undefined;
    try {
      await mkdir(temporary, { recursive: true, mode: 0o700 });
      await writeFile(resolve(temporary, 'resource.json'), JSON.stringify({ format: 'jovita.resource', version: 1, kind, definition: checked, ...(project ? { project } : {}) }), { flag: 'wx', mode: 0o600 });
      if (project) await restorePortableProject(Buffer.from(JSON.stringify(project)), resolve(temporary, 'files'));
      await rename(temporary, directory);
      return handle;
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  async get(handle) {
    if (!/^res_[a-f0-9-]{36}$/.test(handle)) throw new Error('RESOURCE_HANDLE_INVALID');
    const path = resolve(this.root, handle, 'resource.json');
    const ownedRoot = await realpath(this.root), ownedPath = await realpath(path);
    if (!ownedPath.startsWith(`${ownedRoot}${sep}`)) throw new Error('RESOURCE_OUTSIDE_STORE');
    const value = await readEnvelope(path);
    this.used.set(handle, { path, kind: value.kind });
    return { kind: value.kind, definition: value.definition,
      ...(value.project ? { root: resolve(this.root, handle, 'files') } : {}) };
  }
  async restore(path, workspace = process.cwd()) {
    const base = await realpath(workspace), source = await realpath(path);
    if (!source.startsWith(`${base}${sep}`)) throw new Error('RESOURCE_OUTSIDE_WORKSPACE');
    if (this.restored.has(source)) return this.restored.get(source);
    const value = await readEnvelope(source);
    const handle = await this.create(value.kind, value.definition);
    const destination = resolve(this.root, handle);
    try {
      if (value.project) await restorePortableProject(Buffer.from(JSON.stringify(value.project)), resolve(destination, 'files'));
      await writeFile(resolve(destination, 'resource.json'), JSON.stringify(value), { mode: 0o600 });
      this.restored.set(source, handle);
      return handle;
    } catch (error) { await rm(destination, { recursive: true, force: true }); throw error; }
  }
  /** Standard runner rebases owned portable input files before schema validation. */
  async prepareInput(value, workspace = process.cwd(), depth = 0) {
    if (depth > 6) throw new Error('RESOURCE_INPUT_TOO_DEEP');
    if (typeof value === 'string' && value.endsWith('.jovita-resource.json')) return this.restore(resolve(workspace, value), workspace);
    if (Array.isArray(value)) return Promise.all(value.map(item => this.prepareInput(item, workspace, depth + 1)));
    if (value && typeof value === 'object') return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, item]) => {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('RESOURCE_INPUT_INVALID');
      return [key, await this.prepareInput(item, workspace, depth + 1)];
    })));
    return value;
  }
  async capturedResources(input) {
    const files = [];
    const visit = (value, parts = []) => {
      if (parts.length > 6 || files.length >= 8) return;
      if (typeof value === 'string' && this.used.has(value)) {
        const record = this.used.get(value);
        files.push({ path: record.path, role: record.kind, label: 'Reusable '+record.kind,
          binding: 'json:/'+parts.map(key => String(key).replaceAll('~','~0').replaceAll('/','~1')).join('/') });
      } else if (Array.isArray(value)) value.slice(0,50).forEach((item, index) => visit(item, [...parts, index]));
      else if (value && typeof value === 'object') Object.entries(value).slice(0,50).forEach(([key,item]) => visit(item,[...parts,key]));
    };
    visit(input);
    // Exported names identify the wire format, never the author's private handle.
    const capture = process.env.JOVITA_EXECUTION_CAPTURE_PATH;
    if (!capture) return [];
    const out = resolve(capture, '..', 'resources'); await mkdir(out, { recursive: true, mode: 0o700 });
    for (const [index, file] of files.entries()) {
      const destination = resolve(out, `${index + 1}.jovita-resource.json`);
      const value = await readEnvelope(file.path);
      // Capture current editable files, including changes made after creation.
      if (value.project) value.project = JSON.parse((await exportPortableProject(resolve(file.path, '..', 'files'))).toString('utf8'));
      await writeFile(destination, JSON.stringify(value), { mode: 0o600 }); file.path = destination;
    }
    return files;
  }
}
async function readEnvelope(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 35 * 1024 * 1024) throw new Error('RESOURCE_LIMIT_EXCEEDED');
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (value.format !== 'jovita.resource' || value.version !== 1 || !roles.has(value.kind)) throw new Error('RESOURCE_FORMAT_INVALID');
  validateReusableInput(value.definition);
  if (value.project && (value.project.format !== 'jovita.project' || value.project.version !== 1)) throw new Error('RESOURCE_PROJECT_INVALID');
  return value;
}
