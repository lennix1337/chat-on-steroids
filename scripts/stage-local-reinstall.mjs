import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, fsyncSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, validLocalRevision } from './local-version.mjs';

const hashPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function regularFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`Expected private regular file: ${file}`);
}

function exists(file) {
  try { lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function directory(file, create = false) {
  if (create) { try { mkdirSync(file); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
  const stat = lstatSync(file);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Expected ordinary directory: ${file}`);
}

function validateCandidate(value) {
  if (!value || typeof value !== 'object' || value.schema !== 1 || typeof value.baseVersion !== 'string' ||
      !/^\d+\.\d+\.\d+$/.test(value.baseVersion) || !validLocalRevision(value.revision) ||
      typeof value.buildId !== 'string' || !uuidPattern.test(value.buildId) ||
      !['sha256', 'exeSha256', 'asarSha256'].every(key => typeof value[key] === 'string' && hashPattern.test(value[key]))) {
    throw new Error('Invalid candidate metadata');
  }
  const prefix = `Chat-On-Steroids-Setup-${value.baseVersion}-v${value.revision}-`;
  if (![`${prefix}x64.exe`, `${prefix}arm64.exe`].includes(value.installer)) throw new Error('Invalid candidate installer filename');
  return { schema: 1, baseVersion: value.baseVersion, revision: value.revision, buildId: value.buildId,
    installer: value.installer, sha256: value.sha256, exeSha256: value.exeSha256, asarSha256: value.asarSha256 };
}

function readCandidate(file) {
  return validateCandidate(readJson(file));
}

function readJson(file) {
  regularFile(file);
  if (lstatSync(file).size > 65536) throw new Error('Local update record too large');
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function durableFile(file, value) {
  const fd = openSync(file, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

async function verifyStage(target, candidate) {
  directory(target);
  const existing = readCandidate(path.join(target, 'candidate.json'));
  if (JSON.stringify(existing) !== JSON.stringify(candidate)) throw new Error('Existing candidate metadata differs');
  const installer = path.join(target, candidate.installer);
  regularFile(installer);
  if (await sha256(installer) !== candidate.sha256) throw new Error('Staged installer hash mismatch');
}

// Match the coordinator's fail-closed custody rules. The final check is synchronous;
// an authorization racing it must still use its already approved immutable build ID.
function assertSelectionIdle(root) {
  const operations = path.join(root, 'operations');
  if (!exists(operations)) return;
  directory(operations);
  for (const id of readdirSync(operations)) {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) continue;
    const dir = path.join(operations, id);
    directory(dir);
    const manifest = readJson(path.join(dir, 'manifest.json'));
    const state = readJson(path.join(dir, 'state.json'));
    if (manifest?.schemaVersion !== 1 || manifest.operationId !== id || state?.schemaVersion !== 1 || state.operationId !== id ||
        !((state.phase === 'completed' && state.step === 'succeeded') ||
          (state.phase === 'failed' && state.step === 'rolled-back') ||
          (['failed', 'blocked'].includes(state.phase) && state.retrySafe === true && state.installerStarted === false))) {
      throw new Error('Local reinstall operation is active or unverified; candidate selection unchanged');
    }
  }
}

export async function stageLocalReinstall(candidateFile, userData) {
  if (!path.isAbsolute(candidateFile) || !path.isAbsolute(userData)) throw new Error('Use absolute candidate and userData paths');
  directory(userData);
  const candidate = readCandidate(candidateFile);
  const installer = path.join(path.dirname(candidateFile), candidate.installer);
  regularFile(installer);
  if (await sha256(installer) !== candidate.sha256) throw new Error('Candidate installer hash mismatch');

  const root = path.join(userData, 'local-reinstall');
  const candidates = path.join(root, 'candidates');
  directory(root, true);
  directory(candidates, true);
  const target = path.join(candidates, candidate.buildId);
  const targetInstaller = path.join(target, candidate.installer);
  const targetManifest = path.join(target, 'candidate.json');
  if (exists(target)) {
    await verifyStage(target, candidate);
  } else {
    // Incomplete copies never occupy the canonical build ID. A crash can leave
    // an ignored staging directory; a retry creates a new one.
    const pending = mkdtempSync(path.join(candidates, '.staging-'));
    const pendingInstaller = path.join(pending, candidate.installer);
    const pendingManifest = path.join(pending, 'candidate.json');
    try {
      copyFileSync(installer, pendingInstaller, constants.COPYFILE_EXCL);
      const fd = openSync(pendingInstaller, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      durableFile(pendingManifest, candidate);
      await verifyStage(pending, candidate);
      if (!exists(target)) {
        try { renameSync(pending, target); }
        catch (error) { if (!exists(target)) throw error; }
      }
      await verifyStage(target, candidate);
    } finally {
      // Only clean our own temporary files, never another attempt or candidate.
      if (exists(pending)) {
        for (const file of [pendingInstaller, pendingManifest]) if (exists(file)) unlinkSync(file);
        rmdirSync(pending);
      }
    }
  }

  const pointer = path.join(root, 'candidate.json');
  if (exists(pointer)) {
    const selected = readJson(pointer);
    if (selected?.schema !== 1 || typeof selected.buildId !== 'string' || !uuidPattern.test(selected.buildId)) throw new Error('Invalid candidate selection');
    if (selected.buildId === candidate.buildId) return { pointer, candidate: targetManifest, installer: targetInstaller };
  }
  const temporary = path.join(root, `candidate-${randomUUID()}.tmp`);
  try {
    durableFile(temporary, { schema: 1, buildId: candidate.buildId });
    assertSelectionIdle(root);
    renameSync(temporary, pointer);
  } finally {
    if (exists(temporary)) unlinkSync(temporary);
  }
  return { pointer, candidate: targetManifest, installer: targetInstaller };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [candidateFlag, candidateFile, userDataFlag, userData, ...extra] = process.argv.slice(2);
  if (candidateFlag !== '--candidate' || userDataFlag !== '--user-data' || !candidateFile || !userData || extra.length) {
    throw new Error('Usage: node scripts/stage-local-reinstall.mjs --candidate <absolute candidate.json> --user-data <absolute userData>');
  }
  console.log(JSON.stringify(await stageLocalReinstall(candidateFile, userData), null, 2));
}
