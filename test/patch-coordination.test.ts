import { describe, expect, it } from 'vitest';
import { beginLocalPatchRead, noteLocalPatchChanges, noteLocalPatchRead, reserveLocalPatchPaths, staleLocalPatchPaths } from '../src/main/patch-coordination.js';

function reserve(paths: [string, string][], platform: NodeJS.Platform = 'linux') {
  const result = reserveLocalPatchPaths(new Map(paths), platform);
  if ('conflicts' in result) throw new Error(`Unexpected conflict: ${result.conflicts.join(', ')}`);
  return result;
}

describe('local patch coordination', () => {
  it('refuses overlap atomically and allows unrelated files and worktrees', () => {
    const first = reserve([['/project/a.ts', '/p/a.ts'], ['/project/b.ts', '/p/b.ts']]);
    try {
      expect(reserveLocalPatchPaths(new Map([['/project/b.ts', '/alias/b.ts'], ['/project/c.ts', '/p/c.ts']]), 'linux'))
        .toEqual({ conflicts: ['/alias/b.ts'] });
      const separate = reserve([['/project/c.ts', '/p/c.ts'], ['/worktree/a.ts', '/w/a.ts']]);
      separate.release();
    } finally { first.release(); }
    reserve([['/project/a.ts', '/p/a.ts']]).release();
  });

  it('matches Windows aliases, retains POSIX case sensitivity and releases only its own reservation', () => {
    const first = reserve([['C:\\project\\A.ts', '/p/A.ts']], 'win32');
    try {
      expect(reserveLocalPatchPaths(new Map([['c:/project/a.ts', '/p/a.ts']]), 'win32'))
        .toEqual({ conflicts: ['/p/a.ts'] });
    } finally { first.release(); }
    const replacement = reserve([['c:/project/a.ts', '/p/a.ts']], 'win32');
    try {
      first.release();
      expect(reserveLocalPatchPaths(new Map([['C:\\project\\A.ts', '/p/A.ts']]), 'win32'))
        .toEqual({ conflicts: ['/p/A.ts'] });
    } finally { replacement.release(); }
    const upper = reserve([['/project/A.ts', '/p/A.ts']]);
    try { reserve([['/project/a.ts', '/p/a.ts']]).release(); }
    finally { upper.release(); }
  });

  it('refuses only callers with a stale exact read, while a fresh read clears the refusal', () => {
    const paths = new Map([['C:/project/read.ts', '/p/read.ts'], ['C:/worktree/read.ts', '/w/read.ts']]);
    const caller = 'reader:exact-chat';
    const writer = 'writer:exact-chat';
    noteLocalPatchRead(caller, beginLocalPatchRead('c:\\PROJECT\\Read.ts', 'win32'));
    noteLocalPatchRead(caller, beginLocalPatchRead('C:/worktree/read.ts', 'win32'));
    noteLocalPatchRead(writer, beginLocalPatchRead('C:/project/read.ts', 'win32'));
    noteLocalPatchChanges(['C:\\project\\READ.ts'], 'win32', writer);
    expect(staleLocalPatchPaths(caller, paths, 'win32')).toEqual(['/p/read.ts']);
    expect(staleLocalPatchPaths(writer, paths, 'win32')).toEqual([]);
    expect(staleLocalPatchPaths('other-exact-chat', paths, 'win32')).toEqual([]);
    noteLocalPatchRead(caller, beginLocalPatchRead('C:/project/read.ts', 'win32'));
    expect(staleLocalPatchPaths(caller, paths, 'win32')).toEqual([]);
  });

  it('keeps read-start generation when a successful patch commits during the read', () => {
    const target = '/project/concurrent-read.ts';
    const paths = new Map([[target, '/p/concurrent-read.ts']]);
    const pending = beginLocalPatchRead(target, 'linux');
    noteLocalPatchChanges([target], 'linux', 'writer');
    // No successful read observation has been delivered yet.
    expect(staleLocalPatchPaths('reader', paths, 'linux')).toEqual([]);
    noteLocalPatchRead('reader', pending);
    expect(staleLocalPatchPaths('reader', paths, 'linux')).toEqual(['/p/concurrent-read.ts']);
    noteLocalPatchRead('reader', beginLocalPatchRead(target, 'linux'));
    expect(staleLocalPatchPaths('reader', paths, 'linux')).toEqual([]);
    noteLocalPatchChanges([], 'linux');
    expect(staleLocalPatchPaths('reader', paths, 'linux')).toEqual([]);
  });

  it('bounds changed paths and observations independently without reusing generations', () => {
    const target = '/project/evicted-generation.ts';
    const paths = new Map([[target, '/p/evicted-generation.ts']]);
    noteLocalPatchRead('eviction-reader', beginLocalPatchRead(target, 'linux'));
    noteLocalPatchChanges([target], 'linux');
    expect(staleLocalPatchPaths('eviction-reader', paths, 'linux')).toEqual(['/p/evicted-generation.ts']);
    noteLocalPatchChanges(Array.from({ length: 4096 }, (_, i) => `/generation-limit/${i}`), 'linux');
    expect(staleLocalPatchPaths('eviction-reader', paths, 'linux')).toEqual([]);
    noteLocalPatchRead('eviction-reader', beginLocalPatchRead(target, 'linux'));
    noteLocalPatchChanges([target], 'linux');
    expect(staleLocalPatchPaths('eviction-reader', paths, 'linux')).toEqual(['/p/evicted-generation.ts']);
    for (let i = 0; i < 8192; i++) noteLocalPatchRead('observation-limit', beginLocalPatchRead(`/observations/${i}`, 'linux'));
    expect(staleLocalPatchPaths('eviction-reader', paths, 'linux')).toEqual([]);
  });
});
