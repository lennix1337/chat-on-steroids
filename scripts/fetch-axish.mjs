import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { AXISH } from './packaging-versions.mjs';
import { parseTarget } from './packaging-targets.mjs';
import { fetchWithRetry } from './fetch-retry.mjs';

const root = path.resolve(import.meta.dirname, '..');
const files = ['axish.exe', 'LICENSE', 'DEPENDENCY-NOTICES.txt', 'VERSION'];

function verifyHash(bytes, expected, name) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`Axish checksum mismatch for ${name}: expected ${expected}, got ${actual}`);
}

export function verifyAxishPayload(directory, platform, arch) {
  const target = AXISH.targets[platform]?.[arch];
  if (!target) {
    if (files.some(name => existsSync(path.join(directory, name)))) throw new Error(`Unexpected Axish payload for ${platform}-${arch}`);
    return;
  }
  verifyHash(readFileSync(path.join(directory, 'axish.exe')), target.executableSha256, 'axish.exe');
  verifyHash(readFileSync(path.join(directory, 'LICENSE')), AXISH.licenseSha256, 'LICENSE');
  verifyHash(readFileSync(path.join(directory, 'DEPENDENCY-NOTICES.txt')), AXISH.dependencyNoticesSha256, 'DEPENDENCY-NOTICES.txt');
  if (readFileSync(path.join(directory, 'VERSION'), 'utf8').trim() !== AXISH.version) throw new Error('Axish version stamp mismatch');
}

async function verifiedDownload(url, filename, hash, cacheDir) {
  const cached = path.join(cacheDir, filename);
  if (existsSync(cached)) {
    const bytes = await readFile(cached);
    try { verifyHash(bytes, hash, filename); }
    catch (error) { await rm(cached, { force: true }); throw error; }
    return bytes;
  }
  const response = await fetchWithRetry(url, { headers: { 'user-agent': 'chat-on-steroids-build' } });
  if (!response.ok) throw new Error(`Axish download failed: HTTP ${response.status} (${url})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  verifyHash(bytes, hash, filename);
  await writeFile(cached, bytes);
  return bytes;
}

async function writeChanged(file, bytes) {
  try {
    if ((await readFile(file)).equals(Buffer.from(bytes))) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await writeFile(file, bytes);
}

async function main() {
  // With no explicit packaging target, development and verification only need
  // the native supported executable. Other hosts do not touch the cache or resources.
  if (process.argv.length === 2 && !AXISH.targets[process.platform]?.[process.arch]) return;
  const { platform, arch } = parseTarget();
  if (platform !== 'win32') return;
  const target = AXISH.targets[platform]?.[arch];
  const outDir = path.join(root, 'resources', 'packaging', 'axish', platform, arch);
  const native = platform === process.platform && arch === process.arch;
  const devDir = path.join(root, 'resources', 'axish');
  const destinations = native ? [outDir, devDir] : [outDir];
  for (const directory of destinations) await mkdir(directory, { recursive: true });
  if (!target) {
    for (const directory of destinations) {
      for (const name of files) await rm(path.join(directory, name), { force: true });
      verifyAxishPayload(directory, platform, arch);
    }
    console.log(`Axish ${AXISH.version} unavailable for ${platform}-${arch}; no executable bundled`);
    return;
  }

  const cacheDir = path.join(root, 'node_modules', '.cache', 'axish');
  await mkdir(cacheDir, { recursive: true });
  const archive = await verifiedDownload(
    `https://github.com/lennix1337/axish/releases/download/v${AXISH.version}/${target.asset}`,
    `axish-${AXISH.version}-x86_64-pc-windows-msvc.zip`, target.archiveSha256, cacheDir);
  const entries = unzipSync(archive, { filter: entry => entry.name === 'axish.exe' });
  if (!entries['axish.exe']) throw new Error('Axish release archive is missing axish.exe');
  const executable = entries['axish.exe'];
  verifyHash(executable, target.executableSha256, 'axish.exe');
  // The release ZIP contains only the executable. Retrieve the MIT license from its exact source commit.
  const license = await verifiedDownload(
    `https://raw.githubusercontent.com/lennix1337/axish/${AXISH.sourceCommit}/LICENSE`,
    `LICENSE-${AXISH.version}`, AXISH.licenseSha256, cacheDir);
  const notices = await readFile(path.join(root, 'docs', 'licenses', 'axish', 'DEPENDENCY-NOTICES.txt'));
  verifyHash(notices, AXISH.dependencyNoticesSha256, 'DEPENDENCY-NOTICES.txt');
  for (const directory of destinations) {
    // A dev instance may already have the verified binary open on Windows.
    // Avoid rewriting an identical staged payload on every npm run dev/verify.
    await writeChanged(path.join(directory, 'axish.exe'), executable);
    await writeChanged(path.join(directory, 'LICENSE'), license);
    await writeChanged(path.join(directory, 'DEPENDENCY-NOTICES.txt'), notices);
    await writeChanged(path.join(directory, 'VERSION'), `${AXISH.version}\n`);
    verifyAxishPayload(directory, platform, arch);
  }
  console.log(`Axish ${AXISH.version} ${platform}-${arch} staged and verified`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
