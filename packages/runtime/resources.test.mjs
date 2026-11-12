import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResourceStore } from './resources.js';

test('normal records restore independently with editable files and no creator Remix implementation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portable-record-'));
  const previous = process.env.JOVITA_EXECUTION_CAPTURE_PATH;
  try {
    const author = new ResourceStore('unknown-creator-tool', { root: join(root, 'author') });
    const project = join(root, 'template'); await mkdir(project); await writeFile(join(project, 'layout.md'), '# Original layout');
    const original = await author.create('template', { theme: 'quiet', columns: 2 }, project);
    const authorRecord = await author.get(original);
    await writeFile(join(authorRecord.root, 'layout.md'), '# Latest author layout');
    process.env.JOVITA_EXECUTION_CAPTURE_PATH = join(root, 'execution.json');
    const [resource] = await author.capturedResources({ document: { template: original } });
    assert.equal(resource.binding, 'json:/document/template');
    const bytes = await readFile(resource.path); assert.ok(!bytes.toString().includes(original));
    const buyerDir = join(root, 'buyer'); await mkdir(buyerDir);
    const path = join(buyerDir, 'layout.jovita-resource.json'); await writeFile(path, bytes);
    const buyer = new ResourceStore('unknown-creator-tool', { root: join(buyerDir, 'state') });
    const input = await buyer.prepareInput({ document: { template: path }, title: 'My CV' }, buyerDir);
    assert.notEqual(input.document.template, original);
    assert.deepEqual(await buyer.prepareInput({ resource: path }, buyerDir), { resource: input.document.template });
    const restored = await buyer.get(input.document.template);
    assert.deepEqual(restored.definition, { theme: 'quiet', columns: 2 });
    assert.equal(await readFile(join(restored.root, 'layout.md'), 'utf8'), '# Latest author layout');
    await writeFile(join(restored.root, 'layout.md'), '# Buyer layout');
    const source = await author.get(original);
    assert.equal(await readFile(join(source.root, 'layout.md'), 'utf8'), '# Latest author layout');
    await assert.rejects(buyer.get(original), /ENOENT/);
  } finally {
    if (previous === undefined) delete process.env.JOVITA_EXECUTION_CAPTURE_PATH; else process.env.JOVITA_EXECUTION_CAPTURE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('record import rejects secrets, outside paths, unknown versions and corrupt projects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portable-record-invalid-'));
  try {
    const store = new ResourceStore('another-tool', { root: join(root, 'state') });
    await assert.rejects(store.create('identity', { apiKey: 'hidden' }), /PRIVATE/);
    const path = join(root, 'bad.jovita-resource.json');
    for (const value of [
      { format: 'jovita.resource', version: 2, kind: 'template', definition: {} },
      { format: 'jovita.resource', version: 1, kind: 'template', definition: { path: '/Users/author/private' } },
      { format: 'jovita.resource', version: 1, kind: 'template', definition: {}, project: { format: 'jovita.project', version: 1, files: [{ name: '../escape', sha256: 'bad', data: '' }] } },
    ]) { await writeFile(path, JSON.stringify(value)); await assert.rejects(store.restore(path, root)); }
    await mkdir(join(root, 'buyer'));
    await assert.rejects(store.restore(path, join(root, 'buyer')), /OUTSIDE/);
    await assert.rejects(store.get('../private'), /HANDLE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
