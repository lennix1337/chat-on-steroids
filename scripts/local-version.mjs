import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extractFile } from '@electron/asar';

export function validLocalRevision(revision) {
  return Number.isSafeInteger(revision) && revision >= 1 && revision <= 999999;
}

export function localRevisionArgument(args) {
  const occurrences = args.flatMap((arg, index) => arg === '--local-revision'
    ? [args[index + 1]] : arg.startsWith('--local-revision=') ? [arg.slice('--local-revision='.length)] : []);
  if (!occurrences.length) return null;
  const revision = Number(occurrences[0]);
  if (occurrences.length !== 1 || !/^[1-9]\d*$/.test(occurrences[0] ?? '') || !validLocalRevision(revision)) {
    throw new Error('--local-revision must be one integer from 1 to 999999');
  }
  return revision;
}

export function reserveLocalBuild(root, revision, platform, arches, dirOnly) {
  if (!validLocalRevision(revision)) throw new Error('Local revision must be from 1 to 999999');
  if (platform !== 'win32' || arches.length !== 1 || dirOnly) {
    throw new Error('A local revision requires one Windows installer target (without --dir)');
  }
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const baseVersion = manifest.version;
  if (manifest.cosLocalBuild !== undefined || !/^\d+\.\d+\.\d+$/.test(baseVersion)) {
    throw new Error('Source package must have a clean upstream version and no local build metadata');
  }
  const build = { schema: 1, baseVersion, revision, buildId: randomUUID() };
  const label = `${baseVersion}-v${revision}`;
  const parent = path.join(root, 'release', 'local');
  mkdirSync(parent, { recursive: true });
  const reserved = path.join(parent, label);
  // An unsuccessful build still owns this revision; it cannot silently become another installer.
  mkdirSync(reserved);
  const arch = arches[0];
  const output = path.join(reserved, arch);
  const installer = `Chat-On-Steroids-Setup-${label}-${arch}.exe`;
  return { build, output, installer, root, reserved };
}

export function localBuilderArgs(local) {
  if (!local) return [];
  const configPath = path.join(local.reserved, 'builder.local.json');
  const config = {
    extends: path.join(local.root, 'electron-builder.yml'),
    directories: { output: local.output },
    nsis: { artifactName: local.installer },
    extraMetadata: { cosLocalBuild: local.build },
    extraResources: [{ from: 'scripts/local-reinstall-supervisor.ps1', to: 'local-reinstall-supervisor.ps1' }]
  };
  // Explicit config, no persistent source/environment stamp leaking into public builds.
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  return ['--config', configPath];
}

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function verifyPackagedLocalBuild(asar, expected) {
  const manifest = JSON.parse(extractFile(asar, 'package.json').toString('utf8'));
  const metadata = manifest.cosLocalBuild;
  if (manifest.version !== expected.baseVersion || !metadata ||
      Object.keys(metadata).length !== Object.keys(expected).length ||
      !Object.entries(expected).every(([key, value]) => metadata[key] === value)) {
    throw new Error('Packaged local build metadata does not match the reserved identity');
  }
}

export async function writeCandidateManifest(local, packageRoot) {
  const asar = path.join(packageRoot, 'resources', 'app.asar');
  verifyPackagedLocalBuild(asar, local.build);
  const supervisor = path.join(packageRoot, 'resources', 'local-reinstall-supervisor.ps1');
  if (await sha256(supervisor) !== await sha256(path.join(local.root, 'scripts', 'local-reinstall-supervisor.ps1'))) {
    throw new Error('Packaged supervisor differs from the source');
  }
  const candidate = { ...local.build, installer: local.installer,
    sha256: await sha256(path.join(local.output, local.installer)),
    exeSha256: await sha256(path.join(packageRoot, 'Chat On Steroids.exe')), asarSha256: await sha256(asar) };
  // Publish only after successful packaging and smoke; a partial record is never a candidate.
  writeFileSync(path.join(local.output, 'candidate.json'), JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx' });
  return candidate;
}
