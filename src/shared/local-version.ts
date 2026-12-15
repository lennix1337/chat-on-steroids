/** Private build identity embedded in the packaged application, separate from SemVer. */
export interface LocalBuild {
  readonly schema: 1;
  readonly baseVersion: string;
  readonly revision: number;
  readonly buildId: string;
}

export function parseLocalBuild(value: unknown, baseVersion: string): LocalBuild | null {
  if (!value || typeof value !== 'object') return null;
  const { schema, baseVersion: base, revision, buildId } = value as Partial<LocalBuild>;
  if (schema !== 1 || base !== baseVersion || !/^\d+\.\d+\.\d+$/.test(base) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || revision > 999999 ||
      typeof buildId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(buildId)) return null;
  return Object.freeze({ schema, baseVersion: base, revision, buildId });
}

export function formatDisplayVersion(baseVersion: string, build: LocalBuild | null): string {
  return build?.baseVersion === baseVersion ? `${baseVersion} v${build.revision}` : baseVersion;
}
