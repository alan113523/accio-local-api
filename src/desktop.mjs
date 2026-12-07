import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const desktopRequest = new AsyncLocalStorage();

const helper = fileURLToPath(new URL('./native-signing.cjs', import.meta.url));
const versionPattern = /^\d+\.\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.+-]{1,64})?$/;
const failureStages = new Set(['load', 'initialize', 'stub', 'exports']);

export function desktopExecutable() {
  if (process.platform === 'win32') return process.env.ACCIO_DESKTOP_EXE || '';
  return '/Applications/Accio.app/Contents/MacOS/Accio';
}

function unavailable(stage, version = null) {
  return { version, signing: { status: 'unavailable', stage } };
}

function probeDesktop(executable) {
  return new Promise(resolveProbe => {
    execFile(executable, [helper, '--probe'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      const lines = stdout.split(/\r?\n/);
      const field = prefix => lines.find(line => line.startsWith(prefix))?.slice(prefix.length);
      const value = field('ACCIO_DESKTOP_VERSION:');
      const version = value && versionPattern.test(value) ? value : null;
      if (error) return resolveProbe(unavailable(error.killed ? 'timeout' : 'start', version));
      const stage = field('ACCIO_DESKTOP_PROBE:');
      if (stage === 'ready') return resolveProbe({ version, signing: { status: 'ready' } });
      resolveProbe(unavailable(failureStages.has(stage) ? stage : 'probe', version));
    });
  });
}

async function fileStamp(path) {
  try {
    const file = await stat(path, { bigint: true });
    if (file.isFile()) return `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return 'inaccessible';
  }
  return null;
}

export function createDesktopInspector({ executable = desktopExecutable, probe = probeDesktop, now = Date.now } = {}) {
  let cached;
  return async function inspectDesktop() {
    const configured = executable();
    if (!configured) return unavailable('executable');
    const path = resolve(configured);
    const executableDirectory = dirname(path);
    const resources = process.platform === 'win32'
      ? join(executableDirectory, 'resources')
      : join(executableDirectory, '..', 'Resources');
    const prebuilds = join(resources, 'app.asar.unpacked', 'node_modules', '@phoenix-common', 'security-guard', 'prebuild');
    const addonPaths = ['x64', 'arm64', 'ia32'].map(arch => join(prebuilds, `${process.platform}-${arch}`, 'security_guard.node'));
    const stamps = await Promise.all([path, join(resources, 'app.asar'), ...addonPaths].map(fileStamp));
    if (!stamps[0] || stamps[0] === 'inaccessible') {
      cached = undefined;
      return unavailable('executable');
    }
    const fingerprint = JSON.stringify([path, ...stamps]);
    if (cached?.fingerprint === fingerprint && now() < cached.retryAt) return cached.result;
    const entry = { fingerprint, retryAt: Infinity };
    entry.result = probe(path).then(result => {
      if (!result.version || result.signing.status !== 'ready') entry.retryAt = now() + 5000;
      return { ...result, fingerprint };
    });
    cached = entry;
    return entry.result;
  };
}

export const inspectDesktop = createDesktopInspector();
