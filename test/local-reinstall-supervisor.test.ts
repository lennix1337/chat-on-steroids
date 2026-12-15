import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'win32')('supervises a local reinstall without launching a real installer', () => {
  const script = fileURLToPath(new URL('../scripts/local-reinstall-supervisor.tests.ps1', import.meta.url));
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  expect(output.match(/^PASS /gm)).toHaveLength(23);
}, 35_000);
