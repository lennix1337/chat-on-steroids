/** Local fork policy: upstream binaries do not contain our private source changes.
 * Keep this policy across upstream merges; updates are reviewed and rebuilt from source. */
export function upstreamReviewOnly(): boolean {
  return true;
}
