import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccioClient } from '../src/accio.mjs';
import { createDesktopInspector, desktopRequest } from '../src/desktop.mjs';
import { nativeHeaders } from '../src/signing.mjs';
import { createApi } from '../src/server.mjs';

async function installation(t) {
  const root = await mkdtemp(join(tmpdir(), 'accio-desktop-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'bin', 'Accio');
  const resources = process.platform === 'win32'
    ? join(dirname(executable), 'resources')
    : join(root, 'Resources');
  const addon = join(resources, 'app.asar.unpacked', 'node_modules', '@phoenix-common', 'security-guard',
    'prebuild', `${process.platform}-${process.arch}`, 'security_guard.node');
  await mkdir(dirname(executable), { recursive: true });
  await mkdir(dirname(addon), { recursive: true });
  await writeFile(executable, 'test executable');
  return { root, executable, resources, addon };
}

test('the inspector shares probes and refreshes when the installed package or signer changes', async t => {
  const { executable, resources, addon } = await installation(t);
  const archive = join(resources, 'app.asar');
  await writeFile(archive, 'first package');
  let probes = 0, version = '0.40.1', now = 1000, stage;
  const inspect = createDesktopInspector({
    executable: () => executable,
    now: () => now,
    probe: async () => {
      probes++;
      return { version, signing: stage ? { status: 'unavailable', stage } : { status: 'ready' } };
    },
  });
  const [first, concurrent] = await Promise.all([inspect(), inspect()]);
  assert.equal(first.version, '0.40.1');
  assert.deepEqual(first, concurrent);
  assert.equal(probes, 1);

  version = '0.41.0';
  await writeFile(archive, 'the updated package');
  const updated = await inspect();
  assert.equal(updated.version, '0.41.0');
  assert.notEqual(updated.fingerprint, first.fingerprint);
  assert.equal(probes, 2);

  stage = 'stub';
  await writeFile(addon, 'the replaced signer');
  assert.deepEqual((await inspect()).signing, { status: 'unavailable', stage });
  assert.equal((await inspect()).signing.stage, stage);
  assert.equal(probes, 3);

  stage = undefined;
  now += 5000;
  assert.deepEqual((await inspect()).signing, { status: 'ready' });
  assert.equal(probes, 4);
});

test('the native probe waits for SDK initialization and reports each incompatible stage', async t => {
  const { root, executable, resources, addon } = await installation(t);
  const manifest = join(resources, 'app.asar', 'package.json');
  await mkdir(dirname(manifest), { recursive: true });
  await writeFile(manifest, '{"version":"0.40.1"}');
  const preload = join(root, 'preload.cjs');
  await writeFile(preload, `
    Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(executable)} });
    require.extensions['.node'] = require.extensions['.js'];
  `);
  const helper = fileURLToPath(new URL('../src/native-signing.cjs', import.meta.url));
  const probe = () => {
    const result = execFileSync(process.execPath, ['--require', preload, helper, '--probe'], { encoding: 'utf8', timeout: 5000 });
    const [version, stage] = result.trim().split(/\n\n/);
    return { version: version.slice('ACCIO_DESKTOP_VERSION:'.length), stage: stage.slice('ACCIO_DESKTOP_PROBE:'.length) };
  };
  assert.deepEqual(probe(), { version: '0.40.1', stage: 'load' });
  await writeFile(addon, `
    module.exports = { isStub: true, getSecurityFactorsForWeb() {} };
    module.exports.initialization = new Promise(resolve => setImmediate(() => {
      module.exports.isStub = false;
      resolve();
    }));
  `);
  assert.deepEqual(probe(), { version: '0.40.1', stage: 'ready' });
  await writeFile(addon, 'module.exports = { isStub: false, getSecurityFactorsForWeb() {} };');
  assert.deepEqual(probe(), { version: '0.40.1', stage: 'ready' });
  await writeFile(addon, 'module.exports = { isStub: true, getSecurityFactorsForWeb() {} };');
  assert.deepEqual(probe(), { version: '0.40.1', stage: 'stub' });
  await writeFile(addon, 'module.exports = { initialization: Promise.reject(new Error("failed")) };');
  assert.deepEqual(probe(), { version: '0.40.1', stage: 'initialize' });
  await writeFile(addon, 'module.exports = { isStub: false };');
  assert.deepEqual(probe(), { version: '0.40.1', stage: 'exports' });
});

test('HTTP reports native readiness and refreshes model metadata with the detected desktop version', async t => {
  let snapshot = { version: '0.40.1', signing: { status: 'ready' }, fingerprint: 'first' };
  const auth = { token: async () => 'test-token' };
  const versions = [];
  const client = new AccioClient(auth, async (_url, options) => {
    versions.push(options.headers['x-app-version']);
    return Response.json({ providers: [{ modelList: [{ modelCode: 'test-model', modelDisplayName: 'Test Model' }] }] });
  }, undefined, async () => 'GLOBAL');
  const server = createApi({ key: 'test-key', auth, client, desktop: async () => snapshot });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const models = async () => {
    const result = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer test-key' } });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).data[0].id, 'test-model');
  };
  await models();
  await models();
  snapshot = { version: '0.40.1', signing: { status: 'ready' }, fingerprint: 'replaced' };
  await models();
  snapshot = { version: '0.41.0', signing: { status: 'unavailable', stage: 'initialize' }, fingerprint: 'updated' };
  await models();
  assert.deepEqual(versions, ['0.40.1', '0.40.1', '0.41.0']);
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual((await health.json()).desktop, { version: '0.41.0', signing: { status: 'unavailable', stage: 'initialize' } });
  await assert.rejects(desktopRequest.run(snapshot, () => nativeHeaders(new URL('https://example.test'))),
    error => error.code === 'native_signing_unavailable' && /0\.41\.0.*initialize/.test(error.message));
});
