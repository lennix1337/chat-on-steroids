/** An installation restart is not the same as the user's ordinary auto-connect preference. */
export const REINSTALL_CONNECTION_STATE = 'reinstall-connection';
export interface ReinstallConnectionIntent {
  profileId: string;
  active: boolean;
}

export function shouldConnectAtLaunch(autoConnect: boolean, argv: readonly string[],
  profileId: string, saved: unknown): boolean {
  if (autoConnect || argv.includes('--resume-connection')) return true;
  if (!argv.includes('--updated') && !argv.includes('--reinstalled')) return false;
  if (!saved || typeof saved !== 'object') return false;
  const intent = saved as Partial<ReinstallConnectionIntent>;
  return intent.profileId === profileId && intent.active === true;
}
