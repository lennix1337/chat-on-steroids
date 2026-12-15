import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import axishPin from '../../shared/axish-pin.json';
import { literalCommandArguments } from '../../shared/command-allowlist.js';

export function locateAxish(): string | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  const candidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'axish', 'axish.exe')] : []),
    path.resolve(__dirname, '..', '..', 'resources', 'axish', 'axish.exe'),
    path.resolve(__dirname, '..', '..', '..', 'resources', 'axish', 'axish.exe')
  ];
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

/** Stock 0.2.0's shared daemon buffers and can retry commands after an ambiguous response.
 * The standalone CLI is the actual session process: the existing manager owns its output,
 * cancellation and completion, and Axish owns the native Job Objects beneath that process. */
export async function axishArguments(executable: string, command: string): Promise<string[]> {
  const hash = createHash('sha256').update(await readFile(executable)).digest('hex');
  if (hash !== axishPin.executableSha256) throw new Error(`Bundled Axish executable does not match the pinned ${axishPin.version} payload. No command was run.`);
  return [executable, '--no-daemon', '--raw', '-c', command];
}

const RG_VALUE_FLAGS = new Set(['-e', '-g', '-t', '-T', '-C', '-A', '-B', '-m', '--regexp', '--glob', '--type', '--type-not', '--context', '--after-context', '--before-context', '--max-count']);
const RG_BOOLEAN_FLAGS = new Set(['--files', '--line-number', '--no-line-number', '--with-filename', '--no-filename', '--ignore-case', '--case-sensitive', '--smart-case', '--fixed-strings', '--word-regexp', '--files-with-matches', '--count', '--quiet', '--hidden', '--no-ignore', '--no-heading']);

function nativeRg(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return true;
    if (RG_VALUE_FLAGS.has(arg)) {
      if (++i >= args.length) return false;
    } else if (arg.startsWith('-') && !RG_BOOLEAN_FLAGS.has(arg) && !/^-[nNHhisSFwlcq.u]+$/.test(arg)) return false;
  }
  return true;
}

/** The stock CLI clamps a negative i32 exit code to zero, and unsupported options can fall
 * through to external programs. Admit only literal invocations of known in-process read
 * builtins, with their supported option subset. No implicit PowerShell fallback or mutation.
 * Canonical quoting keeps expansions, operators and globbing out of the executable script. */
export interface NativeAxishCommand { program: string; args: string[]; command: string }

export function nativeAxishCommand(source: string): NativeAxishCommand | null {
  if (!/^[a-z]+(?:[ \t]|$)/.test(source.trim()) || /[\x00-\x08\x0a-\x1f\x7f]/.test(source)) return null;
  const words = literalCommandArguments(source, 'sh');
  if (!words || words.some(word => !word || /['\x00-\x1f\x7f]/.test(word))) return null;
  const [program, ...args] = words;
  const positional = (arg: string) => !arg.startsWith('-');
  const accepted = program === 'echo' ? true
    : ['pwd', 'true', 'false'].includes(program!) ? args.length === 0
    : program === 'rg' ? nativeRg(args)
    : program === 'ls' ? args.every(arg => positional(arg) || /^-[laA1]+$/.test(arg))
    : program === 'cat' ? args.length > 0 && args.every(arg => positional(arg) || arg === '-n') && args.some(positional)
    : program === 'wc' ? args.every(arg => positional(arg) || /^-[lwc]+$/.test(arg)) && args.some(positional)
    : program === 'stat' ? args.length > 0 && args.every(positional)
    : program === 'head' || program === 'tail' ? args.length > 0 && (args.every(positional) ||
      (args[0] === '-n' && /^\d{1,6}$/.test(args[1] ?? '') && args.length > 2 && args.slice(2).every(positional)))
    : false;
  if (!accepted) return null;
  return { program: program!, args, command: [program, ...args.map(arg => /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg}'`)].join(' ') };
}

/** Axish 0.2.0's in-process search discards traversal/read errors, including Windows sharing
 * violations. Run the existing CoS ripgrep executable directly for this one operation. It
 * preserves full native diagnostics, exit codes and streaming, without starting either shell. */
export async function nativeAxishArguments(executable: string, plan: NativeAxishCommand, ripgrep: string | null): Promise<string[]> {
  if (plan.program === 'rg') {
    if (!ripgrep) throw new Error('The bundled ripgrep executable is unavailable. No command was run.');
    return [ripgrep, ...plan.args];
  }
  return axishArguments(executable, plan.command);
}
