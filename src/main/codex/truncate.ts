/**
 * Codex output truncation, ported verbatim.
 *
 * Source: `codex-rs/utils/string/src/truncate.rs`, `codex-rs/utils/output-truncation/src/lib.rs`
 * and `TruncationPolicy` from `codex-rs/protocol/src/protocol.rs`.
 *
 * Every length here is a UTF-8 *byte* length, because the Rust original measures `str::len()`.
 * Using JavaScript's UTF-16 `String.length` instead would move the truncation point on any
 * output containing non-ASCII text and change the marker counts, so byte lengths are computed
 * explicitly throughout. Only the retained edges need Unicode boundary searches
 * for a token-budget cut; the middle contributes its known byte count.
 */

const APPROX_BYTES_PER_TOKEN = 4;

/** UTF-8 byte length — the `s.len()` of the Rust source. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Rust `str::lines().count()`: a trailing newline does not open a further line. */
export function countLines(text: string): number {
  if (text === '') return 0;
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) count++;
  }
  return text.endsWith('\n') ? count : count + 1;
}

export function approxTokenCount(text: string): number {
  const len = byteLength(text);
  return Math.floor((len + (APPROX_BYTES_PER_TOKEN - 1)) / APPROX_BYTES_PER_TOKEN);
}

export function approxBytesForTokens(tokens: number): number {
  return tokens * APPROX_BYTES_PER_TOKEN;
}

export function approxTokensFromByteCount(bytes: number): number {
  return Math.floor((bytes + (APPROX_BYTES_PER_TOKEN - 1)) / APPROX_BYTES_PER_TOKEN);
}

function splitBudget(budget: number): [number, number] {
  const left = Math.floor(budget / 2);
  return [left, budget - left];
}

function formatTruncationMarker(useTokens: boolean, removedCount: number): string {
  return useTokens ? `…${removedCount} tokens truncated…` : `…${removedCount} chars truncated…`;
}

function removedUnits(useTokens: boolean, removedBytes: number, removedChars: number): number {
  return useTokens ? approxTokensFromByteCount(removedBytes) : removedChars;
}

/** Number of Unicode scalar values, i.e. Rust's `chars().count()`. */
function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

interface SplitParts {
  removedChars: number;
  before: string;
  after: string;
}

/**
 * The `split_string` of the Rust source, in byte space.
 *
 * Byte offsets decide where the cut falls, but the slices must be taken with UTF-16 indices,
 * so both are tracked as the string is walked code point by code point.
 */
function splitString(text: string, len: number, beginningBytes: number, endBytes: number, countRemoved: boolean): SplitParts {
  let prefixEndUnits = 0;
  let suffixStartUnits = text.length;
  if (len === text.length) {
    // UTF-8 has one byte per UTF-16 unit only for ASCII.
    if (beginningBytes >= 0) prefixEndUnits = Math.min(text.length, Math.floor(beginningBytes));
    if (endBytes >= 0) suffixStartUnits = Math.max(prefixEndUnits, text.length - Math.floor(endBytes));
  } else {
    let bytes = 0;
    while (prefixEndUnits < text.length) {
      const cp = text.codePointAt(prefixEndUnits)!;
      const width = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (!(bytes + width <= beginningBytes)) break;
      bytes += width;
      prefixEndUnits += cp > 0xffff ? 2 : 1;
    }
    bytes = 0;
    while (suffixStartUnits > prefixEndUnits) {
      let at = suffixStartUnits - 1;
      const last = text.charCodeAt(at);
      if (last >= 0xdc00 && last <= 0xdfff && at > prefixEndUnits) {
        const previous = text.charCodeAt(at - 1);
        if (previous >= 0xd800 && previous <= 0xdbff) at--;
      }
      const cp = text.codePointAt(at)!;
      const width = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (!(bytes + width <= endBytes)) break;
      bytes += width;
      suffixStartUnits = at;
    }
  }
  return {
    removedChars: countRemoved ? (len === text.length ? suffixStartUnits - prefixEndUnits : countCodePoints(text.slice(prefixEndUnits, suffixStartUnits))) : 0,
    before: text.slice(0, prefixEndUnits),
    after: text.slice(suffixStartUnits)
  };
}

function truncateWithByteEstimate(text: string, maxBytes: number, useTokens: boolean, totalBytes = byteLength(text)): string {
  if (text === '') return '';

  if (maxBytes === 0) {
    return formatTruncationMarker(useTokens, removedUnits(useTokens, totalBytes, useTokens ? 0 : countCodePoints(text)));
  }
  if (totalBytes <= maxBytes) return text;

  const [leftBudget, rightBudget] = splitBudget(maxBytes);
  const { removedChars, before, after } = splitString(text, totalBytes, leftBudget, rightBudget, !useTokens);
  const marker = formatTruncationMarker(
    useTokens,
    removedUnits(useTokens, Math.max(0, totalBytes - maxBytes), removedChars)
  );
  return `${before}${marker}${after}`;
}

/** Truncate to `maxBytes`, reporting the cut in characters. */
export function truncateMiddleChars(text: string, maxBytes: number): string {
  return truncateWithByteEstimate(text, maxBytes, false);
}

/** Truncate to an approximate token budget, reporting the cut in tokens. */
export function truncateMiddleWithTokenBudget(
  text: string,
  maxTokens: number
): { text: string; originalTokenCount: number | null } {
  if (text === '') return { text: '', originalTokenCount: null };
  const totalBytes = byteLength(text);
  if (maxTokens > 0 && totalBytes <= approxBytesForTokens(maxTokens)) {
    return { text, originalTokenCount: null };
  }
  const truncated = truncateWithByteEstimate(text, approxBytesForTokens(maxTokens), true, totalBytes);
  if (truncated === text) return { text: truncated, originalTokenCount: null };
  return { text: truncated, originalTokenCount: approxTokensFromByteCount(totalBytes) };
}

export type TruncationPolicy = { kind: 'bytes'; bytes: number } | { kind: 'tokens'; tokens: number };

export function policyTokenBudget(policy: TruncationPolicy): number {
  return policy.kind === 'bytes' ? approxTokensFromByteCount(policy.bytes) : policy.tokens;
}

export function policyByteBudget(policy: TruncationPolicy): number {
  return policy.kind === 'bytes' ? policy.bytes : approxBytesForTokens(policy.tokens);
}

export function truncateText(content: string, policy: TruncationPolicy): string {
  return policy.kind === 'bytes'
    ? truncateMiddleChars(content, policy.bytes)
    : truncateMiddleWithTokenBudget(content, policy.tokens).text;
}

export function formattedTruncateText(content: string, policy: TruncationPolicy): string {
  if (byteLength(content) <= policyByteBudget(policy)) return content;
  const originalTokenCount = approxTokenCount(content);
  const totalLines = countLines(content);
  const result = truncateText(content, policy);
  return `Warning: truncated output (original token count: ${originalTokenCount})\nTotal output lines: ${totalLines}\n\n${result}`;
}
