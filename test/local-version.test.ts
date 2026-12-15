import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLocalBuild, formatDisplayVersion } from '../src/shared/local-version.js';
import { makeTempDir, removeTempDir } from './helpers.js';
// @ts-ignore Plain ESM packaging script.
import { localRevisionArgument, reserveLocalBuild, localBuilderArgs, writeCandidateManifest } from '../scripts/local-version.mjs';
// @ts-ignore Plain ESM packaging script.
import { stageLocalReinstall } from '../scripts/stage-local-reinstall.mjs';
import { createPackage, uncache } from '@electron/asar';

const mock = vi.hoisted(() => ({ app: { isPackaged: true, getAppPath: vi.fn(), getVersion: () => '2.1.60' } }));
vi.mock('electron', () => mock);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const base = '2.1.60';
let root: string;
beforeEach(async () => { root = await makeTempDir('local-version-'); vi.resetModules(); mock.app.isPackaged = true; mock.app.getAppPath.mockReturnValue(root); });
afterEach(async () => { await removeTempDir(root); });

describe('private local version', () => {
  it('accepts exact packaged metadata without changing the upstream version or trusting environment', async () => {
    const build = { schema: 1, baseVersion: base, revision: 1, buildId: randomUUID() };
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: base, cosLocalBuild: build }));
    const { APP_VERSION, getLocalBuild, getDisplayVersion, extensionDownloadUrl } = await import('../src/main/version.js');
    expect(getLocalBuild()).toEqual(build);
    expect(getDisplayVersion()).toBe(`${base} v1`);
    expect(APP_VERSION).toBe(base);
    expect(extensionDownloadUrl()).toContain(`/v${base}/`);
    expect(mock.app.getVersion()).toBe(base);
    mock.app.isPackaged = false;
    expect(getDisplayVersion()).toBe(base);
  });

  it.each([0, -1, 1.2, '1', 1000000, Number.MAX_SAFE_INTEGER + 1])('rejects invalid revision %s', revision => {
    expect(parseLocalBuild({ schema: 1, baseVersion: base, revision, buildId: randomUUID() }, base)).toBeNull();
  });

  it('rejects stale, malformed and mismatched identities', async () => {
    const bad = { schema: 1, baseVersion: '2.1.58', revision: 1, buildId: randomUUID() };
    expect(parseLocalBuild(bad, base)).toBeNull();
    expect(parseLocalBuild({ ...bad, baseVersion: base, buildId: 'spoof' }, base)).toBeNull();
    expect(formatDisplayVersion(base, null)).toBe(base);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: base, cosLocalBuild: bad }));
    const { getLocalBuild, getDisplayVersion } = await import('../src/main/version.js');
    expect(getLocalBuild()).toBeNull();
    expect(getDisplayVersion()).toBe(base);
  });

  it('reserves revision once and builds isolated metadata without changing package.json', async () => {
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: base }));
    await writeFile(path.join(root, 'electron-builder.yml'), await readFile(new URL('../electron-builder.yml', import.meta.url)));
    expect(localRevisionArgument([])).toBeNull();
    expect(localRevisionArgument(['--local-revision', '1'])).toBe(1);
    expect(localRevisionArgument(['--local-revision=2'])).toBe(2);
    expect(localRevisionArgument(['--local-revision=999999'])).toBe(999999);
    expect(parseLocalBuild({ schema: 1, baseVersion: base, revision: 999999, buildId: randomUUID() }, base)?.revision).toBe(999999);
    for (const args of [['--local-revision'], ['--local-revision=0'], ['--local-revision=01'], ['--local-revision=1000000'], ['--local-revision=1', '--local-revision=2']]) {
      expect(() => localRevisionArgument(args)).toThrow();
    }
    expect(() => reserveLocalBuild(root, 1, 'linux', ['x64'], false)).toThrow();
    expect(() => reserveLocalBuild(root, 1000000, 'win32', ['x64'], false)).toThrow(/999999/);
    const local = reserveLocalBuild(root, 1, 'win32', ['x64'], false);
    expect(() => reserveLocalBuild(root, 1, 'win32', ['x64'], false)).toThrow();
    expect(local.installer).toBe(`Chat-On-Steroids-Setup-${base}-v1-x64.exe`);
    const args = localBuilderArgs(local);
    const config = JSON.parse(await readFile(args[1], 'utf8'));
    expect(config.extraMetadata.cosLocalBuild).toEqual(local.build);
    expect(config.extraMetadata.version).toBeUndefined();
    expect(config.extraResources).toContainEqual({ from: 'scripts/local-reinstall-supervisor.ps1', to: 'local-reinstall-supervisor.ps1' });
    const require = createRequire(import.meta.url);
    const { getConfig } = require('app-builder-lib/out/util/config/config.js');
    const effective = await getConfig(root, args[1]);
    expect(effective.appId).toBe('com.chatonsteroids.app');
    expect(effective.productName).toBe('Chat On Steroids');
    expect(effective.nsis.artifactName).toBe(local.installer);
    expect(effective.win.extraResources).toContainEqual({ from: 'resources/packaging/axish/win32/${arch}', to: 'axish', filter: ['axish.exe', 'LICENSE', 'DEPENDENCY-NOTICES.txt', 'VERSION'] });
    expect(effective.extraResources).toContainEqual({ from: 'scripts/local-reinstall-supervisor.ps1', to: 'local-reinstall-supervisor.ps1' });
    expect(effective.extraResources).toContainEqual({ from: 'LICENSE', to: 'LICENSE' });
    expect(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))).toEqual({ version: base });
  });

  it('only publishes a candidate after checking the packaged identity and stages exact bytes without overwriting old ones', async () => {
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: base }));
    const local = reserveLocalBuild(root, 1, 'win32', ['x64'], false);
    const appRoot = path.join(local.output, 'win-unpacked');
    const resources = path.join(appRoot, 'resources');
    await mkdir(resources, { recursive: true });
    await mkdir(path.join(root, 'scripts'));
    await mkdir(path.join(root, 'fixture'));
    await writeFile(path.join(root, 'scripts', 'local-reinstall-supervisor.ps1'), 'supervisor');
    await writeFile(path.join(resources, 'local-reinstall-supervisor.ps1'), 'supervisor');
    await writeFile(path.join(appRoot, 'Chat On Steroids.exe'), 'app');
    await writeFile(path.join(local.output, local.installer), 'installer');
    const asar = path.join(resources, 'app.asar');
    const fixture = path.join(root, 'fixture');
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ version: base }));
    await createPackage(fixture, asar);
    await expect(writeCandidateManifest(local, appRoot)).rejects.toThrow(/metadata/);
    await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ version: base, cosLocalBuild: local.build }));
    await createPackage(fixture, asar);
    uncache(asar);
    const candidate = await writeCandidateManifest(local, appRoot);
    expect(candidate.sha256).toBe(hash('installer'));
    expect(candidate.exeSha256).toBe(hash('app'));
    expect(candidate.asarSha256).toMatch(/^[0-9a-f]{64}$/);
    const profile = path.join(root, 'profile');
    await mkdir(profile);
    const candidateFile = path.join(local.output, 'candidate.json');
    const staged = await stageLocalReinstall(candidateFile, profile);
    expect(JSON.parse(await readFile(staged.pointer, 'utf8'))).toEqual({ schema: 1, buildId: local.build.buildId });
    expect(await readFile(staged.installer, 'utf8')).toBe('installer');
    expect(JSON.parse(await readFile(staged.candidate, 'utf8'))).toEqual(candidate);
    await expect(stageLocalReinstall(candidateFile, profile)).resolves.toEqual(staged);
    await writeFile(staged.installer, 'tamper');
    await expect(stageLocalReinstall(candidateFile, profile)).rejects.toThrow(/Staged installer hash mismatch/);
    expect(await readFile(staged.installer, 'utf8')).toBe('tamper');
  });

  it('ignores interrupted temporary copies, validates concurrent identical publication, and refuses to change an active selection', async () => {
    const profile = path.join(root, 'profile');
    const localRoot = path.join(profile, 'local-reinstall');
    const candidates = path.join(localRoot, 'candidates');
    const abandoned = path.join(candidates, '.staging-abandoned');
    await mkdir(abandoned, { recursive: true });
    await writeFile(path.join(abandoned, 'partial'), 'partial');
    async function source(revision: number) {
      const dir = path.join(root, `source-${revision}`);
      await mkdir(dir);
      const installer = `Chat-On-Steroids-Setup-${base}-v${revision}-x64.exe`;
      const candidate = { schema: 1, baseVersion: base, revision, buildId: randomUUID(), installer, sha256: hash('installer'), exeSha256: hash('app'), asarSha256: hash('asar') };
      const file = path.join(dir, 'candidate.json');
      await writeFile(file, JSON.stringify(candidate));
      await writeFile(path.join(dir, installer), 'installer');
      return { file, candidate };
    }
    const first = await source(1);
    const [one, two] = await Promise.all([stageLocalReinstall(first.file, profile), stageLocalReinstall(first.file, profile)]);
    expect(one).toEqual(two);
    expect(await readFile(path.join(abandoned, 'partial'), 'utf8')).toBe('partial');
    const invalid = await source(1000000);
    await expect(stageLocalReinstall(invalid.file, profile)).rejects.toThrow(/Invalid candidate metadata/);
    const second = await source(999999);
    const id = randomUUID();
    const op = path.join(localRoot, 'operations', id);
    await mkdir(op, { recursive: true });
    await writeFile(path.join(op, 'manifest.json'), JSON.stringify({ schemaVersion: 1, operationId: id }));
    const stateFile = path.join(op, 'state.json');
    await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, operationId: id, phase: 'waiting', step: 'armed' }));
    await expect(stageLocalReinstall(second.file, profile)).rejects.toThrow(/active or unverified/);
    expect(JSON.parse(await readFile(one.pointer, 'utf8')).buildId).toBe(first.candidate.buildId);
    await expect(stageLocalReinstall(first.file, profile)).resolves.toEqual(one);
    await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, operationId: id, phase: 'completed', step: 'succeeded' }));
    const selected = await stageLocalReinstall(second.file, profile);
    expect(JSON.parse(await readFile(selected.pointer, 'utf8')).buildId).toBe(second.candidate.buildId);
    expect(await readFile(one.installer, 'utf8')).toBe('installer');
  });
});
