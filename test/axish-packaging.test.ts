import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-ignore js-yaml is a transitive electron-builder dependency.
import { load as loadYaml } from 'js-yaml';
// @ts-ignore Build scripts are plain ESM JavaScript.
import { AXISH } from '../scripts/packaging-versions.mjs';
// @ts-ignore Build scripts are plain ESM JavaScript.
import { verifyAxishPayload } from '../scripts/fetch-axish.mjs';
import { makeTempDir, removeTempDir } from './helpers.js';

describe('Axish packaging', () => {
  it('includes only the explicit target payload and preserves the upstream executable bytes', () => {
    const config = loadYaml(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')) as {
      win: { extraResources: unknown[]; signExts: string[] };
    };
    expect(config.win.extraResources).toContainEqual({
      from: 'resources/packaging/axish/win32/${arch}',
      to: 'axish', filter: ['axish.exe', 'LICENSE', 'DEPENDENCY-NOTICES.txt', 'VERSION']
    });
    expect(config.win.signExts).toContain('!axish.exe');
    expect(AXISH.version).toBe('0.2.0');
    expect(AXISH.targets.win32.x64.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(AXISH.targets.win32.arm64).toBeUndefined();
    expect(AXISH.targets.darwin).toBeUndefined();
    expect(AXISH.targets.linux).toBeUndefined();
  });

  it('pins the dependency notices for the exact upstream Axish build', () => {
    const notices = readFileSync(new URL('../docs/licenses/axish/DEPENDENCY-NOTICES.txt', import.meta.url));
    expect(createHash('sha256').update(notices).digest('hex')).toBe(AXISH.dependencyNoticesSha256);
    expect(notices.toString('utf8')).toContain(AXISH.sourceCommit);
  });

  it('fails the package gate for a missing or tampered x64 executable and foreign payloads', async () => {
    const root = await makeTempDir('axish-package-');
    try {
      const payload = path.join(root, 'axish');
      expect(() => verifyAxishPayload(payload, 'win32', 'x64')).toThrow(/axish\.exe/);
      expect(() => verifyAxishPayload(payload, 'win32', 'arm64')).not.toThrow();
      expect(() => verifyAxishPayload(payload, 'linux', 'x64')).not.toThrow();
      await mkdir(payload);
      await writeFile(path.join(payload, 'axish.exe'), 'foreign executable');
      expect(() => verifyAxishPayload(payload, 'win32', 'x64')).toThrow(/Axish checksum mismatch for axish\.exe/);
      expect(() => verifyAxishPayload(payload, 'win32', 'arm64')).toThrow(/Unexpected Axish payload/);
      expect(() => verifyAxishPayload(payload, 'darwin', 'x64')).toThrow(/Unexpected Axish payload/);
    } finally {
      await removeTempDir(root);
    }
  });
});
