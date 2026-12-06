const HAN_RUN_OR_WORD_RE = /\p{Script=Han}+|[\p{L}\p{N}]+/gu;
const HAN_CHAR_RE = /\p{Script=Han}/u;
const CAMEL_LOWER_TO_UPPER_RE = /(\p{Ll}|\p{Nd})(\p{Lu})/gu;
const CAMEL_ACRONYM_TO_WORD_RE = /(\p{Lu}+)(\p{Lu}\p{Ll})/gu;
const NON_TOKEN_CHAR_RE = /[^\p{L}\p{N}\s]/u;

/**
 * Splits a CamelCase/PascalCase identifier into lowercase sub-words when
 * internal case boundaries exist (e.g. "useEffect" -> ["use", "effect"],
 * "HTMLParser" -> ["html", "parser"]). Returns an empty array when the word
 * has no internal camel boundaries.
 */
export function splitCamelParts(word: string): string[] {
  const split = word
    .replace(CAMEL_LOWER_TO_UPPER_RE, "$1 $2")
    .replace(CAMEL_ACRONYM_TO_WORD_RE, "$1 $2")
    .split(" ");
  if (split.length <= 1) return [];
  return split.map((part) => part.toLowerCase()).filter((part) => part !== "");
}

/**
 * Produces an ordered, frequency-preserving token stream for SQLite FTS5
 * (`tokenize='unicode61'`).
 *
 * - Repeated tokens are preserved so Okapi BM25 term frequency (TF) and
 *   document length normalization remain accurate.
 * - Order is preserved so multi-character CJK phrases match contiguously.
 * - Contiguous Han runs `c0 c1 ... c_{n-1}` emit adjacent bi-grams plus the
 *   final character (`c0c1, c1c2, ..., c_{n-2}c_{n-1}, c_{n-1}`):
 *     - Any single Han query `x` matches via prefix `"x"*` (100% recall).
 *     - Any 2+ Han query matches via contiguous phrase `"c0c1 c1c2 ..."`.
 * - Latin/numeric segments emit the full lowercase token plus CamelCase
 *   sub-tokens when internal case transitions are present.
 */
export function tokenizeDocument(text: string): string[] {
  const tokens: string[] = [];

  for (const match of text.matchAll(HAN_RUN_OR_WORD_RE)) {
    const rawSegment = match[0];
    if (HAN_CHAR_RE.test(rawSegment)) {
      const chars = Array.from(rawSegment);
      if (chars.length === 1) {
        tokens.push(chars[0]!);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(`${chars[i]!}${chars[i + 1]!}`);
        }
        tokens.push(chars[chars.length - 1]!);
      }
    } else {
      const lower = rawSegment.toLowerCase();
      tokens.push(lower);
      const camelParts = splitCamelParts(rawSegment);
      for (const part of camelParts) {
        if (part !== lower) {
          tokens.push(part);
        }
      }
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

/**
 * Builds an FTS5 MATCH clause for a single whitespace-free query term.
 */
export function buildSingleTermFtsClause(
  term: string,
  options: { prefixLastToken?: boolean } = {},
): { matchClause?: string; segmentCount: number } {
  const segments: Array<{ isHan: boolean; value: string }> = [];
  const lower = term.toLowerCase();

  for (const match of lower.matchAll(HAN_RUN_OR_WORD_RE)) {
    const value = match[0];
    segments.push({
      isHan: HAN_CHAR_RE.test(value),
      value,
    });
  }

  if (segments.length === 0) {
    return { segmentCount: 0 };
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
    segmentCount: segments.length,
  };
}

/**
 * Builds an FTS5 MATCH expression from a literal user query.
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

  const termClauses: string[] = [];
  let hasMultiSegmentTerm = false;

  for (let i = 0; i < terms.length; i++) {
    const term = terms[i]!;
    const isLastTerm = i === terms.length - 1;
    const built = buildSingleTermFtsClause(term, {
      prefixLastToken: Boolean(options.prefixLastToken) && isLastTerm,
    });
    if (built.segmentCount > 1) {
      hasMultiSegmentTerm = true;
    }
    if (built.matchClause) {
      termClauses.push(built.matchClause);
    }
  }

  const needsExactVerify =
    Boolean(options.caseSensitive) || hasPunctuation || hasMultiSegmentTerm;

  if (termClauses.length === 0) {
    return { terms, needsExactVerify: true };
  }

  return {
    matchClause: termClauses.join(" AND "),
    terms,
    needsExactVerify,
  };
}
