import { afterEach, beforeEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { searchProjectMemory } from '../src/main/project-memory.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import { createSession, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';

let directory: string;
let approved: string;
let projectPath: string;
let siblingPath: string;
let sessionId: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-project-memory-'));
  approved = path.join(directory, 'approved');
  await fs.mkdir(path.join(approved, 'project', 'docs', 'decisions'), { recursive: true });
  await fs.mkdir(path.join(approved, 'sibling'));
  approved = await validateNewRoot(approved, []);
  projectPath = path.join(approved, 'project');
  siblingPath = path.join(approved, 'sibling');
  initConfigPath(directory);
  initDurableStore(directory);
  initSessionStore(directory);
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: approved }] });
  const project = await addProject(projectPath);
  const session = await createSession({});
  sessionId = session.id;
  await assignSessionProject(sessionId, project.id);
});

afterEach(async () => {
  await flushDurable();
  resetSessionStoreForTests();
  resetDurableForTests();
  await fs.rm(directory, { recursive: true, force: true });
});

it('returns live source lines and exact byte revisions from the session project', async () => {
  const source = '# Decisions\r\nUse bounded queue storage.\r\n';
  const file = path.join(projectPath, 'docs', 'decisions', '001.md');
  await fs.writeFile(file, source);
  await fs.writeFile(path.join(siblingPath, 'README.md'), 'bounded queue sibling');
  await fs.writeFile(path.join(projectPath, 'source.md'), 'bounded queue unrelated');
  const result = await searchProjectMemory(sessionId, 'bounded queue');
  expect(result.project).toBe('/work/project');
  expect(result.matches).toEqual([{
    path: 'docs/decisions/001.md', line: 2, excerpt: 'Use bounded queue storage.',
    revision: createHash('sha256').update(source).digest('hex'),
    modifiedAt: (await fs.stat(file)).mtime.toISOString()
  }]);
  await fs.writeFile(file, 'Use bounded queue admission.\n');
  const current = await searchProjectMemory(sessionId, 'bounded queue');
  expect(current.matches[0]).toMatchObject({ line: 1, excerpt: 'Use bounded queue admission.' });
  expect(current.matches[0]?.revision).not.toBe(result.matches[0]?.revision);
});

it('refuses unbound sessions and revoked capabilities', async () => {
  const unbound = await createSession({});
  await expect(searchProjectMemory(unbound.id, 'queue')).rejects.toThrow(/explicitly linked/);
  await saveConfig({ ...getConfig(), capabilities: { ...getConfig().capabilities, search: false } });
  await expect(searchProjectMemory(sessionId, 'queue')).rejects.toThrow(/permissions/);
});

it('does not follow linked directories or documents or search credential-bearing files', async () => {
  await fs.writeFile(path.join(siblingPath, 'README.md'), 'queue sibling');
  await fs.symlink(siblingPath, path.join(projectPath, 'docs', 'linked'), 'junction');
  await fs.writeFile(path.join(projectPath, 'docs', 'credentials.md'), 'queue credential document');
  await fs.writeFile(path.join(projectPath, 'docs', 'design.md'), 'queue hidden\nAPI_KEY=sample-private-value\n');
  await fs.writeFile(path.join(projectPath, 'README.md'), 'queue permitted');
  const result = await searchProjectMemory(sessionId, 'queue');
  expect(result.matches.map(match => match.excerpt)).toEqual(['queue permitted']);
  expect(result.skipped).toBeGreaterThan(0);
});

it('searches large root contracts within the bound and reports incomplete results', async () => {
  await fs.writeFile(path.join(projectPath, 'AGENTS.md'), 'x'.repeat(300 * 1024) + '\nqueue contract\n');
  await fs.writeFile(path.join(projectPath, 'docs', 'large.md'), 'x'.repeat(1024 * 1024 + 1));
  await fs.writeFile(path.join(projectPath, 'README.md'), 'queue\n'.repeat(20));
  const result = await searchProjectMemory(sessionId, 'queue');
  expect(result.matches).toHaveLength(12);
  expect(result.matches[0]).toMatchObject({ path: 'AGENTS.md', line: 2 });
  expect(result.truncated).toBe(true);
});

it('ranks later exact phrases above repeated partial or unordered matches and labels fallback', async () => {
  await fs.writeFile(path.join(projectPath, 'AGENTS.md'), 'queue bounded\n'.repeat(20));
  await fs.writeFile(path.join(projectPath, 'README.md'), 'Use bounded queue storage.\n');
  await fs.writeFile(path.join(projectPath, 'docs', 'decisions', 'queue.md'), 'bounded queue review');
  const full = await searchProjectMemory(sessionId, 'bounded queue');
  expect(full.matchMode).toBe('complete');
  expect(full.matches.slice(0, 2).map(row => row.path)).toEqual(['README.md', 'docs/decisions/queue.md']);
  const partial = await searchProjectMemory(sessionId, 'bounded unknown');
  expect(partial.matchMode).toBe('partial');
  expect(partial.matches).not.toHaveLength(0);
  expect(await searchProjectMemory(sessionId, 'nonexistent')).toMatchObject({ matchMode: 'none', matches: [] });
});
