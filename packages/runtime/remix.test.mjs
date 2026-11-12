import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordValidatedExecution, exportPortableProject, restorePortableProject } from './remix.js';
import { captureReusableInput, validateReusableInput } from './remix-input.js';

test('custom creator tool inputs retain nested scenes and packages without exposing connection or approval data', () => {
  const data = { scenes: [{ title: 'Opening / detail', seconds: 5, transform: { scale: 1.2 } }],
    packages: [{ title: 'Starter', price: 250, revisions: 1 }], markets: ['NG', 'US'] };
  assert.deepEqual(captureReusableInput({ ...data, source_image: 'private/photo.png',
    connection: { apiKey: 'hidden' }, consent_confirmed: true, authorization: 'hidden' }), data);
  for (const unsafe of [{ nested: { password: 'hidden' } }, { path: '/Users/author/file' },
    { link: 'https://example.test/file?token=private' }, { text: 'sk_live_not-for-public' },
    { list: Array(51).fill('x') }, JSON.parse('{"__proto__":{"x":true}}')]) assert.throws(() => validateReusableInput(unsafe));
});

test('SDK capture includes reusable validated settings, never keys, consent or private paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-remix-'));
  const old = process.env.JOVITA_EXECUTION_CAPTURE_PATH;
  try {
    process.env.JOVITA_EXECUTION_CAPTURE_PATH = join(root, 'execution.json');
    await recordValidatedExecution({ toolId: 'sample', version: '1.0', operationId: 'generate',
      input: { aspect_ratio: '9:16', count: 2, password: 'private', consent_confirmed: true, model: '/private/model' }, output: { files: [] } });
    const value = JSON.parse(await readFile(process.env.JOVITA_EXECUTION_CAPTURE_PATH, 'utf8'));
    assert.deepEqual(value.settings, { aspect_ratio: '9:16', count: 2 });
    assert.equal(value.sourceVersion, '1.0');
    assert.doesNotMatch(JSON.stringify(value), /private|password|consent/);
  } finally {
    if (old === undefined) delete process.env.JOVITA_EXECUTION_CAPTURE_PATH; else process.env.JOVITA_EXECUTION_CAPTURE_PATH = old;
    await rm(root, { recursive: true, force: true });
  }
});
test('portable projects restore independent copies without dependencies, credentials, symlinks or execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portable-project-'));
  try {
    const source = join(root, 'source'); await mkdir(source);
    await writeFile(join(source, 'index.html'), '<h1>Juniper</h1>');
    await writeFile(join(source, '.env'), 'SECRET=private');
    await mkdir(join(source, 'node_modules')); await writeFile(join(source, 'node_modules', 'ignore.js'), 'private');
    await symlink('/etc/passwd', join(source, 'escape.txt'));
    const portable = await exportPortableProject(source);
    assert.doesNotMatch(portable.toString(), /node_modules|SECRET|escape/);
    const target = join(root, 'buyer'); const restored = await restorePortableProject(portable, target);
    assert.deepEqual(restored.files, ['index.html']);
    await writeFile(join(target, 'index.html'), 'Changed');
    assert.equal(await readFile(join(source, 'index.html'), 'utf8'), '<h1>Juniper</h1>');
    await assert.rejects(restorePortableProject(portable, target), /DESTINATION_EXISTS/);
    for (const name of ['../escape.txt', '/etc/secret.txt', 'nested/../escape.txt', '.env', 'node_modules/a.js']) {
      const malicious = JSON.parse(portable); malicious.files[0].name = name;
      await assert.rejects(restorePortableProject(Buffer.from(JSON.stringify(malicious)), join(root, 'malicious')), /PATH_INVALID/);
    }
    const corrupt = JSON.parse(portable); corrupt.files[0].sha256 = 'wrong';
    await assert.rejects(restorePortableProject(Buffer.from(JSON.stringify(corrupt)), join(root, 'corrupt')), /CHECKSUM/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
