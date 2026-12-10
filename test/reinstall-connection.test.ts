import { describe, expect, it } from 'vitest';
import { shouldConnectAtLaunch } from '../src/main/reinstall-connection.js';

describe('connection intent on installation restart', () => {
  const active = { profileId: 'default', active: true };
  it('keeps ordinary launches subject to the ordinary preference', () => {
    expect(shouldConnectAtLaunch(false, [], 'default', active)).toBe(false);
    expect(shouldConnectAtLaunch(true, [], 'default', null)).toBe(true);
  });
  it.each(['--updated', '--reinstalled'])('restores only a previously connected matching profile on %s', flag => {
    expect(shouldConnectAtLaunch(false, [flag], 'default', active)).toBe(true);
    expect(shouldConnectAtLaunch(false, [flag], 'other', active)).toBe(false);
    expect(shouldConnectAtLaunch(false, [flag], 'default', { ...active, active: false })).toBe(false);
    expect(shouldConnectAtLaunch(false, [flag], 'default', null)).toBe(false);
    expect(shouldConnectAtLaunch(false, [flag], 'default', { ...active, active: 'true' })).toBe(false);
  });
  it('allows an explicit migration from a build that did not save connection intent', () => {
    expect(shouldConnectAtLaunch(false, ['--updated', '--resume-connection'], 'default', null)).toBe(true);
    expect(shouldConnectAtLaunch(false, ['--resume-connection=false'], 'default', null)).toBe(false);
  });
});
