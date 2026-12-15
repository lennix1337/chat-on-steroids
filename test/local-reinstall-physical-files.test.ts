import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createPackage } from '@electron/asar';
import { transform } from 'esbuild';
import { expect, it } from 'vitest';

it('hashes the physical app.asar in Electron instead of its virtual directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cos-reinstall-physical-'));
  try {
    const contents = path.join(root, 'contents');
    await mkdir(contents);
    await writeFile(path.join(contents, 'package.json'), '{"name":"fixture"}');
    const archive = path.join(root, 'app.asar');
    await createPackage(contents, archive);
    const expected = createHash('sha256').update(await readFile(archive)).digest('hex');
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    for (const name of ['rawfs', 'local-reinstall-contract']) {
      const source = await readFile(new URL(`../src/main/${name}.ts`, import.meta.url), 'utf8');
      const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
      await writeFile(path.join(root, `${name}.js`), code);
    }
    const electron = createRequire(import.meta.url)('electron') as string;
    const entry = pathToFileURL(path.join(root, 'local-reinstall-contract.js')).href;
    const code = `const fs = require('node:fs');
      const archive = ${JSON.stringify(archive)};
      import(${JSON.stringify(entry)}).then(async ({ digestLocalFile }) => {
        console.log(JSON.stringify({ virtualDirectory: fs.lstatSync(archive).isDirectory(), digest: await digestLocalFile(archive) }));
      }).catch(error => { console.error(error); process.exitCode = 1; });`;
    const { stdout } = await promisify(execFile)(electron, ['-e', code], {
      cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15000, windowsHide: true
    });
    expect(JSON.parse(stdout.trim())).toEqual({ virtualDirectory: true, digest: expected });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
