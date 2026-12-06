const HAN_RUN_OR_WORD_RE = /\p{Script=Han}+|[\p{L}\p{N}]+/gu;
const HAN_CHAR_RE = /\p{Script=Han}/u;

/**
 * Produces an ordered, frequency-preserving token stream for SQLite FTS5
 * (`tokenize='unicode61'`).
 *
 * - Repeated tokens are preserved so Okapi BM25 term frequency (TF) and
 *   document length normalization remain accurate.
 * - Order is preserved so multi-character CJK phrases match contiguously.
 * - A contiguous Han run `c0 c1 ... c_{n-1}` emits adjacent bi-grams plus the
 *   final character (`c0c1, c1c2, ..., c_{n-2}c_{n-1}, c_{n-1}`):
 *     - Any single Han query `x` matches via prefix `"x"*` (100% recall).
 *     - Any 2+ Han query matches via contiguous phrase `"c0c1 c1c2 ..."`.
 * - Latin/numeric segments are lowercased into standalone alphanumeric tokens.
 */
export function tokenizeDocument(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  for (const match of lower.matchAll(HAN_RUN_OR_WORD_RE)) {
    const segment = match[0];
    if (HAN_CHAR_RE.test(segment)) {
      const chars = Array.from(segment);
      if (chars.length === 1) {
        tokens.push(chars[0]!);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(`${chars[i]!}${chars[i + 1]!}`);
        }
        tokens.push(chars[chars.length - 1]!);
      }
    } else {
      tokens.push(segment);
    }
  }

  return tokens;
}

export function encodeTokensForFts(text: string): string {
  return tokenizeDocument(text).join(" ");
}

function quoteFtsAtom(atom: string): string {
  return `"${atom.replace(/"/g, '""')}"`;
}

export interface BuiltFtsQuery {
  /** FTS5 MATCH expression, or undefined when query has no indexable tokens (e.g. pure punctuation). */
  matchClause?: string;
  /** Whitespace-separated user query terms for exact verification and highlighting. */
  terms: string[];
  /** True when FTS5 recall can over-match and requires exact literal verification on `content`. */
  needsExactVerify: boolean;
}

const NON_TOKEN_CHAR_RE = /[^\p{L}\p{N}\s]/u;

/**
 * Builds an FTS5 MATCH expression from a literal user query.
 *
 * - Splits by whitespace into terms joined with AND.
 * - Within each term, extracts Han runs and alphanumeric segments:
 *   - 1-char Han run: `"字"*`
 *   - 2-char Han run: `"网吧"`
 *   - 3+ char Han run: contiguous phrase `"数据 据库"` (requires adjacent bi-grams)
 *   - Alphanumeric segment: `"word"`, or `"word"*` when `prefixLastToken` is true
 *     and it is the final segment of the query (for as-you-type search in /rs).
 */
export function buildFtsQuery(
  rawQuery: string,
  options: { caseSensitive?: boolean; prefixLastToken?: boolean } = {},
): BuiltFtsQuery {
  const trimmed = rawQuery.trim();
  if (trimmed === "") {
    return { terms: [], needsExactVerify: false };
  }

  const terms = trimmed.split(/\s+/).filter((t) => t !== "");
  const hasPunctuation = NON_TOKEN_CHAR_RE.test(trimmed);

  interface SegmentItem {
    isHan: boolean;
    value: string;
  }

  const segments: SegmentItem[] = [];
  let hasMultiSegmentTerm = false;
  for (const term of terms) {
    const lower = term.toLowerCase();
    let countInTerm = 0;
    for (const match of lower.matchAll(HAN_RUN_OR_WORD_RE)) {
      const value = match[0];
      segments.push({
        isHan: HAN_CHAR_RE.test(value),
        value,
      });
      countInTerm++;
    }
    if (countInTerm > 1) hasMultiSegmentTerm = true;
  }

  const needsExactVerify =
    Boolean(options.caseSensitive) || hasPunctuation || hasMultiSegmentTerm;

  if (segments.length === 0) {
    return { terms, needsExactVerify: true };
  }

  const clauses: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;

    if (seg.isHan) {
      const chars = Array.from(seg.value);
      if (chars.length === 1) {
        clauses.push(`${quoteFtsAtom(chars[0]!)}*`);
      } else if (chars.length === 2) {
        clauses.push(quoteFtsAtom(`${chars[0]!}${chars[1]!}`));
      } else {
        const bigrams: string[] = [];
        for (let j = 0; j < chars.length - 1; j++) {
          bigrams.push(`${chars[j]!}${chars[j + 1]!}`);
        }
        // Contiguous FTS5 phrase guarantees adjacent bi-grams in exact order.
        clauses.push(quoteFtsAtom(bigrams.join(" ")));
      }
    } else if (options.prefixLastToken && isLast) {
      clauses.push(`${quoteFtsAtom(seg.value)}*`);
    } else {
      clauses.push(quoteFtsAtom(seg.value));
    }
  }

  return {
    matchClause: clauses.join(" AND "),
    terms,
    needsExactVerify,
  };
}
