import type { DatabaseSync } from "node:sqlite";
import { executeReadOnlySql, isToolRole } from "./db";
import { readSessionParentMap } from "./parser";
import { parseRipgrepJson, type RipgrepOptions, runRipgrep } from "./ripgrep";
import { buildFtsQuery, buildSingleTermFtsClause } from "./tokenizer";
import type {
  DocumentMatch,
  MatchRange,
  MessageRole,
  RoleFilter,
  SessionMatch,
  SessionMessage,
  SessionMeta,
  SessionReadMessage,
  SessionScope,
  SessionSummaryItem,
  SessionsListParams,
  SessionsListResult,
  SessionsQueryParams,
  SessionsQueryResult,
  SessionsReadParams,
  SessionsReadResult,
  Snippet,
  SnippetItem,
} from "./types";

export const REGEX_PREFIX = "re:";
export const MAX_RANGES_PER_DOCUMENT = 20;
const REGEX_BATCH_BYTES = 4 * 1024 * 1024;
const REGEX_CANDIDATE_CAP = 50_000;
const SUMMARY_PREVIEW_CHARS = 240;

export type ParsedQuery =
  | { kind: "empty" }
  | { kind: "literal"; needle: string; caseSensitive: boolean }
  | { kind: "regex"; source: string; caseSensitive: boolean };

const UPPERCASE = /\p{Lu}/u;
const WHITESPACE = /[\s\p{Cc}]+/gu;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `re:<pattern>` selects regex mode (ripgrep syntax); anything else is a
 * literal query. Smart case: queries without uppercase letters are
 * case-insensitive.
 */
export function parseQuery(input: string): ParsedQuery {
  if (input.startsWith(REGEX_PREFIX)) {
    const source = input.slice(REGEX_PREFIX.length);
    if (source.trim() === "") return { kind: "empty" };
    const caseSensitive = UPPERCASE.test(source.replace(/\\./g, ""));
    return { kind: "regex", source, caseSensitive };
  }
  const needle = input.trim();
  if (needle === "") return { kind: "empty" };
  return { kind: "literal", needle, caseSensitive: UPPERCASE.test(needle) };
}

/**
 * Parses an ISO date (`YYYY-MM-DD`) or ISO timestamp into Unix milliseconds.
 * For date-only strings, `endOfDay` expands to `23:59:59.999Z`.
 */
export function parseTimestampBound(
  value: string | undefined,
  endOfDay: boolean,
): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;

  if (DATE_ONLY_RE.test(trimmed)) {
    const iso = endOfDay
      ? `${trimmed}T23:59:59.999Z`
      : `${trimmed}T00:00:00.000Z`;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return ms;
  }

  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid timestamp bound: '${value}'`);
  }
  return ms;
}

function escapeJsRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeSqlLike(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

export interface LiteralHitsResult {
  ranges: MatchRange[];
  total: number;
}

/**
 * Counts every occurrence of `needle` inside `text` while keeping at most
 * `maxRanges` highlight ranges. Uses Unicode `u` flag for consistent folding.
 */
export function literalHits(
  text: string,
  needle: string,
  caseSensitive: boolean,
  maxRanges = MAX_RANGES_PER_DOCUMENT,
): LiteralHitsResult {
  if (needle === "") return { ranges: [], total: 0 };
  const pattern = new RegExp(
    escapeJsRegExp(needle),
    caseSensitive ? "gu" : "giu",
  );
  const ranges: MatchRange[] = [];
  let total = 0;
  let match = pattern.exec(text);
  while (match !== null) {
    if (match[0].length === 0) break;
    total++;
    if (ranges.length < maxRanges) {
      ranges.push([match.index, match.index + match[0].length]);
    }
    match = pattern.exec(text);
  }
  return { ranges, total };
}

function mergeRanges(ranges: MatchRange[], maxRanges: number): MatchRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged.slice(0, maxRanges);
}

/**
 * Evaluates a literal or multi-term query against a single message's content.
 */
export function matchMessageLiteral(
  text: string,
  needle: string,
  terms: readonly string[],
  caseSensitive: boolean,
  maxRanges = MAX_RANGES_PER_DOCUMENT,
): LiteralHitsResult {
  const fullHit = literalHits(text, needle, caseSensitive, maxRanges);
  if (fullHit.total > 0 || terms.length <= 1) {
    return fullHit;
  }

  const perTermCap = Math.max(2, Math.ceil(maxRanges / terms.length) * 2);
  const guaranteed: MatchRange[] = [];
  const extras: MatchRange[] = [];
  let total = 0;

  for (const term of terms) {
    const hit = literalHits(text, term, caseSensitive, perTermCap);
    if (hit.total === 0) {
      return { ranges: [], total: 0 };
    }
    total += hit.total;
    if (hit.ranges[0]) {
      guaranteed.push(hit.ranges[0]);
    }
    for (let i = 1; i < hit.ranges.length; i++) {
      extras.push(hit.ranges[i]!);
    }
  }

  const remainingSlots = Math.max(0, maxRanges - guaranteed.length);
  const selected = [...guaranteed, ...extras.slice(0, remainingSlots)];

  return {
    ranges: mergeRanges(selected, maxRanges),
    total,
  };
}

/**
 * Converts UTF-8 byte offsets from ripgrep into JS UTF-16 string indices.
 */
export function byteRangesToCharRanges(
  text: string,
  ranges: readonly { start: number; end: number }[],
): MatchRange[] {
  const bytes = Buffer.from(text, "utf8");
  const result: MatchRange[] = [];
  for (const { start, end } of ranges) {
    if (start < 0 || end > bytes.length || end <= start) continue;
    const charStart = bytes.toString("utf8", 0, start).length;
    const charEnd = charStart + bytes.toString("utf8", start, end).length;
    result.push([charStart, charEnd]);
  }
  return result;
}

function flatten(text: string): string {
  return text.replace(WHITESPACE, " ");
}

export function formatSummaryPreview(
  summary: string | undefined,
): string | undefined {
  if (!summary) return undefined;
  const cleaned = flatten(summary.replace(/^#+\s*/gm, "")).trim();
  if (cleaned === "") return undefined;
  if (cleaned.length <= SUMMARY_PREVIEW_CHARS) return cleaned;
  return `${cleaned.slice(0, SUMMARY_PREVIEW_CHARS)}...`;
}

/** Extracts single-line context around a match range. */
export function buildSnippet(
  text: string,
  range: MatchRange,
  contextBefore: number,
  contextAfter: number,
): Snippet {
  const [start, end] = range;
  const windowStart = Math.max(0, start - contextBefore);
  const windowEnd = Math.min(text.length, end + contextAfter);
  return {
    before: flatten(text.slice(windowStart, start)).trimStart(),
    match: flatten(text.slice(start, end)),
    after: flatten(text.slice(end, windowEnd)).trimEnd(),
    clippedStart: windowStart > 0,
    clippedEnd: windowEnd < text.length,
  };
}

export function formatSnippetItem(
  text: string,
  range: MatchRange,
  contextChars = 120,
): SnippetItem {
  const snip = buildSnippet(text, range, contextChars, contextChars);
  const prefix = snip.clippedStart ? "... " : "";
  const suffix = snip.clippedEnd ? " ..." : "";
  return {
    text: `${prefix}${snip.before}[${snip.match}]${snip.after}${suffix}`,
    matchText: snip.match,
  };
}

export function resolveAllowedRoles(
  roleFilter: RoleFilter = "all",
  includeTools = false,
): MessageRole[] {
  if (roleFilter !== "all") {
    return [roleFilter];
  }
  if (includeTools) {
    return ["user", "assistant", "summary", "tool_call", "tool_result"];
  }
  return ["user", "assistant", "summary"];
}

interface SessionRow {
  path: string;
  id: string;
  cwd: string;
  name: string | null;
  title: string;
  parent_session: string | null;
  summary: string | null;
  created_at: number;
  modified_at: number;
  message_count: number;
}

function rowToSessionMeta(row: SessionRow): SessionMeta {
  return {
    path: row.path,
    id: row.id,
    cwd: row.cwd,
    name: row.name ?? undefined,
    title: row.title,
    parentSession: row.parent_session ?? undefined,
    summary: row.summary ?? undefined,
    createdAt: row.created_at,
    modified: row.modified_at,
    messageCount: row.message_count,
  };
}

export function sessionMetaToSummary(meta: SessionMeta): SessionSummaryItem {
  return {
    id: meta.id,
    name: meta.name,
    title: meta.title,
    path: meta.path,
    parentSession: meta.parentSession,
    summaryPreview: formatSummaryPreview(meta.summary),
    createdAt: new Date(meta.createdAt).toISOString(),
    modifiedAt: new Date(meta.modified).toISOString(),
    messageCount: meta.messageCount,
  };
}

/**
 * Lists all sessions in scope ordered by most recent activity (for /rs TUI).
 */
export function listAllSessionMetas(
  db: DatabaseSync,
  scope: SessionScope,
): SessionMeta[] {
  let sql =
    "SELECT path, id, cwd, name, title, parent_session, summary, created_at, modified_at, message_count FROM sessions";
  const params: Array<string | number> = [];

  if (scope.filterByCwd) {
    sql += " WHERE cwd = ?";
    params.push(scope.cwd);
  }
  sql += " ORDER BY modified_at DESC";

  const rows = db.prepare(sql).all(...params) as unknown as SessionRow[];
  return rows.map(rowToSessionMeta);
}

/**
 * Paginated, date-filterable session listing for `sessions_list`.
 */
export function listSessionsFromDb(
  db: DatabaseSync,
  scope: SessionScope,
  params: SessionsListParams = {},
): SessionsListResult {
  const limit = Math.max(1, Math.min(100, params.limit ?? 20));
  const offset = Math.max(0, params.offset ?? 0);
  const sinceMs = parseTimestampBound(params.since, false);
  const untilMs = parseTimestampBound(params.until, true);

  const conditions: string[] = [];
  const sqlParams: Array<string | number> = [];

  if (scope.filterByCwd) {
    conditions.push("cwd = ?");
    sqlParams.push(scope.cwd);
  }
  if (sinceMs !== undefined) {
    conditions.push("modified_at >= ?");
    sqlParams.push(sinceMs);
  }
  if (untilMs !== undefined) {
    conditions.push("modified_at <= ?");
    sqlParams.push(untilMs);
  }

  const whereClause =
    conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM sessions${whereClause}`)
    .get(...sqlParams) as { cnt: number };
  const totalSessions = countRow.cnt;

  const rows = db
    .prepare(
      `SELECT path, id, cwd, name, title, parent_session, summary, created_at, modified_at, message_count
       FROM sessions${whereClause}
       ORDER BY modified_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams, limit, offset) as unknown as SessionRow[];

  const sessions = rows.map((row) =>
    sessionMetaToSummary(rowToSessionMeta(row)),
  );
  return {
    totalSessions,
    returned: sessions.length,
    offset,
    hasMore: offset + sessions.length < totalSessions,
    sessions,
  };
}

export type SessionSortOrder = "relevance" | "recent";

export interface UnifiedSearchOptions {
  query: ParsedQuery;
  sessionId?: string;
  excludeSessionPath?: string;
  role?: RoleFilter;
  includeTools?: boolean;
  since?: string;
  until?: string;
  limit?: number;
  maxMatchesPerSession?: number;
  /** Enables trailing prefix wildcard for as-you-type /rs search. */
  prefixLastToken?: boolean;
  /** Ordering of matched sessions: BM25 relevance (default) or most recent activity. */
  sortBy?: SessionSortOrder;
  signal?: AbortSignal;
  ripgrepCommand?: string;
}

export interface UnifiedSearchResult {
  matches: SessionMatch[];
  truncatedSessions: number;
  truncated: boolean;
}

interface JoinedMessageRow {
  rowid?: number;
  session_path: string;
  session_id: string;
  seq: number;
  entry_id: string;
  parent_id: string | null;
  role: MessageRole;
  timestamp: number;
  content: string;
  s_id: string;
  s_cwd: string;
  s_name: string | null;
  s_title: string;
  s_parent_session: string | null;
  s_summary: string | null;
  s_created_at: number;
  s_modified_at: number;
  s_message_count: number;
  rank?: number;
  matched_msgs?: number;
  session_score?: number;
}

function appendCommonMessageFilters(
  conditions: string[],
  sqlParams: Array<string | number>,
  scope: SessionScope,
  options: {
    roles: MessageRole[];
    sessionId?: string;
    excludeSessionPath?: string;
    sinceMs?: number;
    untilMs?: number;
  },
): void {
  if (scope.filterByCwd) {
    conditions.push("s.cwd = ?");
    sqlParams.push(scope.cwd);
  }

  if (options.excludeSessionPath) {
    conditions.push("m.session_path != ?");
    sqlParams.push(options.excludeSessionPath);
  }

  if (options.roles.length === 1) {
    conditions.push("m.role = ?");
    sqlParams.push(options.roles[0]!);
  } else if (options.roles.length > 1) {
    const placeholders = options.roles.map(() => "?").join(", ");
    conditions.push(`m.role IN (${placeholders})`);
    sqlParams.push(...options.roles);
  }

  if (options.sessionId && options.sessionId.trim() !== "") {
    const qId = options.sessionId.trim().toLowerCase();
    conditions.push(
      "(lower(m.session_id) = ? OR lower(m.session_path) LIKE ? ESCAPE '\\')",
    );
    sqlParams.push(qId, `%${escapeSqlLike(qId)}%`);
  }

  if (options.sinceMs !== undefined) {
    conditions.push("m.timestamp >= ?");
    sqlParams.push(options.sinceMs);
  }
  if (options.untilMs !== undefined) {
    conditions.push("m.timestamp <= ?");
    sqlParams.push(options.untilMs);
  }
}

function rowToMetaFromJoined(row: JoinedMessageRow): SessionMeta {
  return {
    path: row.session_path,
    id: row.s_id,
    cwd: row.s_cwd,
    name: row.s_name ?? undefined,
    title: row.s_title,
    parentSession: row.s_parent_session ?? undefined,
    summary: row.s_summary ?? undefined,
    createdAt: row.s_created_at,
    modified: row.s_modified_at,
    messageCount: row.s_message_count,
  };
}

function rowToSessionMessage(row: JoinedMessageRow): SessionMessage {
  return {
    seq: row.seq,
    entryId: row.entry_id,
    parentId: row.parent_id ?? undefined,
    role: row.role,
    timestamp: row.timestamp,
    text: row.content,
  };
}

/**
 * Builds the FTS5 `hits` CTE selecting from `conversation_fts`, `tools_fts`,
 * or both (`UNION ALL`) depending on the requested roles so tool outputs never
 * dilute conversation BM25 IDF weights.
 */
function buildFtsHitsCte(
  roles: readonly MessageRole[],
  matchClause: string,
  filterClause: string,
  filterParams: readonly (string | number)[],
): { cteSql: string; params: Array<string | number> } {
  const wantConv = roles.some((r) => !isToolRole(r));
  const wantTools = roles.some((r) => isToolRole(r));

  const singleBranch = (ftsTable: "conversation_fts" | "tools_fts") => `
    SELECT
      m.rowid,
      m.session_path,
      m.session_id,
      m.seq,
      m.entry_id,
      m.parent_id,
      m.role,
      m.timestamp,
      m.content,
      s.id AS s_id,
      s.cwd AS s_cwd,
      s.name AS s_name,
      s.title AS s_title,
      s.parent_session AS s_parent_session,
      s.summary AS s_summary,
      s.created_at AS s_created_at,
      s.modified_at AS s_modified_at,
      s.message_count AS s_message_count,
      bm25(${ftsTable}) AS rank
    FROM ${ftsTable}
    JOIN messages m ON m.rowid = ${ftsTable}.rowid
    JOIN sessions s ON s.path = m.session_path
    WHERE ${ftsTable}.tokens MATCH ?${filterClause}
  `;

  if (wantConv && wantTools) {
    return {
      cteSql: `WITH hits AS MATERIALIZED (${singleBranch("conversation_fts")} UNION ALL ${singleBranch("tools_fts")})`,
      params: [matchClause, ...filterParams, matchClause, ...filterParams],
    };
  }

  const targetTable = wantTools ? "tools_fts" : "conversation_fts";
  return {
    cteSql: `WITH hits AS MATERIALIZED (${singleBranch(targetTable)})`,
    params: [matchClause, ...filterParams],
  };
}

// ---------------------------------------------------------------------------
// Streaming Multi-line Regex Search over Indexed Messages
// ---------------------------------------------------------------------------

interface BatchMessageSlot {
  row: JoinedMessageRow;
  /** 1-based starting line number inside the batch stdin sent to ripgrep. */
  startLine: number;
  /** Inclusive 1-based ending line number inside the batch stdin. */
  endLine: number;
  /** UTF-8 byte offset inside `row.content` where each line begins. */
  lineByteOffsets: number[];
}

function computeLineByteOffsets(text: string): number[] {
  const bytes = Buffer.from(text, "utf8");
  const offsets: number[] = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function findSlotForLine(
  slots: readonly BatchMessageSlot[],
  lineNumber: number,
): BatchMessageSlot | undefined {
  let lo = 0;
  let hi = slots.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const slot = slots[mid]!;
    if (lineNumber < slot.startLine) {
      hi = mid - 1;
    } else if (lineNumber > slot.endLine) {
      lo = mid + 1;
    } else {
      return slot;
    }
  }
  return undefined;
}

async function searchRegexOverMessages(
  db: DatabaseSync,
  scope: SessionScope,
  source: string,
  caseSensitive: boolean,
  roles: MessageRole[],
  options: {
    sessionId?: string;
    excludeSessionPath?: string;
    sinceMs?: number;
    untilMs?: number;
    limit: number;
    maxMatchesPerSession: number;
    signal?: AbortSignal;
    ripgrepCommand?: string;
  },
): Promise<UnifiedSearchResult> {
  const conditions: string[] = [];
  const sqlParams: Array<string | number> = [];
  appendCommonMessageFilters(conditions, sqlParams, scope, {
    roles,
    sessionId: options.sessionId,
    excludeSessionPath: options.excludeSessionPath,
    sinceMs: options.sinceMs,
    untilMs: options.untilMs,
  });

  const whereClause =
    conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

  const stmt = db.prepare(
    `SELECT m.session_path, m.session_id, m.seq, m.entry_id, m.parent_id,
            m.role, m.timestamp, m.content,
            s.id AS s_id, s.cwd AS s_cwd, s.name AS s_name, s.title AS s_title,
            s.parent_session AS s_parent_session, s.summary AS s_summary,
            s.created_at AS s_created_at, s.modified_at AS s_modified_at,
            s.message_count AS s_message_count
     FROM messages m
     JOIN sessions s ON s.path = m.session_path${whereClause}
     ORDER BY s.modified_at DESC, m.seq ASC
     LIMIT ?`,
  );

  const rgArgs = [
    "--json",
    ...(caseSensitive ? [] : ["--ignore-case"]),
    "-e",
    source,
  ];
  const rgBaseOpts: RipgrepOptions = {
    signal: options.signal,
    command: options.ripgrepCommand,
  };

  const bySession = new Map<
    string,
    {
      meta: SessionMeta;
      matches: DocumentMatch[];
      hitCount: number;
      capped: boolean;
    }
  >();

  let slots: BatchMessageSlot[] = [];
  let batchChunks: string[] = [];
  let batchBytes = 0;
  let nextLineNumber = 1;
  let totalSeen = 0;
  let hitCandidateCap = false;

  const flushBatch = async () => {
    if (slots.length === 0) return;

    const output = await runRipgrep(rgArgs, {
      ...rgBaseOpts,
      input: batchChunks.join("\n"),
    });

    // Aggregate matches per message slot (a multiline message may match on
    // several lines within the same batch).
    const perSlotMatches = new Map<
      BatchMessageSlot,
      { submatches: Array<{ start: number; end: number }>; total: number }
    >();

    for (const rgMatch of parseRipgrepJson(output)) {
      const slot = findSlotForLine(slots, rgMatch.lineNumber);
      if (!slot) continue;
      const localLineIdx = rgMatch.lineNumber - slot.startLine;
      const lineByteOffset = slot.lineByteOffsets[localLineIdx] ?? 0;

      let agg = perSlotMatches.get(slot);
      if (!agg) {
        agg = { submatches: [], total: 0 };
        perSlotMatches.set(slot, agg);
      }

      for (const sm of rgMatch.submatches) {
        agg.total++;
        if (agg.submatches.length < MAX_RANGES_PER_DOCUMENT) {
          agg.submatches.push({
            start: lineByteOffset + sm.start,
            end: lineByteOffset + sm.end,
          });
        }
      }
    }

    for (const [slot, agg] of perSlotMatches.entries()) {
      const ranges = byteRangesToCharRanges(slot.row.content, agg.submatches);
      if (ranges.length === 0) continue;

      let group = bySession.get(slot.row.session_path);
      if (!group) {
        group = {
          meta: rowToMetaFromJoined(slot.row),
          matches: [],
          hitCount: 0,
          capped: false,
        };
        bySession.set(slot.row.session_path, group);
      }

      if (group.matches.length < options.maxMatchesPerSession) {
        group.matches.push({
          message: rowToSessionMessage(slot.row),
          ranges,
          hitCount: agg.total,
        });
        group.hitCount += agg.total;
      } else {
        group.capped = true;
      }
    }

    slots = [];
    batchChunks = [];
    batchBytes = 0;
    nextLineNumber = 1;
  };

  for (const row of stmt.iterate(
    ...sqlParams,
    REGEX_CANDIDATE_CAP + 1,
  ) as Iterable<JoinedMessageRow>) {
    totalSeen++;
    if (totalSeen > REGEX_CANDIDATE_CAP) {
      hitCandidateCap = true;
      break;
    }

    const rowBytes = Buffer.byteLength(row.content, "utf8") + 1;
    if (slots.length > 0 && batchBytes + rowBytes > REGEX_BATCH_BYTES) {
      await flushBatch();
    }

    const lineByteOffsets = computeLineByteOffsets(row.content);
    const lineCount = lineByteOffsets.length;
    slots.push({
      row,
      startLine: nextLineNumber,
      endLine: nextLineNumber + lineCount - 1,
      lineByteOffsets,
    });
    batchChunks.push(row.content);
    batchBytes += rowBytes;
    nextLineNumber += lineCount;
  }

  if (totalSeen === 0) {
    // Still validate the regex pattern by running rg on empty stdin so invalid
    // patterns consistently throw RipgrepError.
    await runRipgrep(rgArgs, { ...rgBaseOpts, input: "" });
    return { matches: [], truncatedSessions: 0, truncated: false };
  }

  await flushBatch();

  const allSessionMatches: SessionMatch[] = Array.from(bySession.values())
    .sort((a, b) => b.meta.modified - a.meta.modified)
    .map((g) => ({
      session: g.meta,
      matches: g.matches,
      hitCount: g.hitCount,
      capped: g.capped,
    }));

  const truncatedSessions = Math.max(
    0,
    allSessionMatches.length - options.limit,
  );
  const chosen = allSessionMatches.slice(0, options.limit);
  return {
    matches: chosen,
    truncatedSessions,
    truncated: truncatedSessions > 0 || hitCandidateCap,
  };
}

// ---------------------------------------------------------------------------
// Stage 2: Cross-Turn Multi-Term Session Intersection Fallback
// ---------------------------------------------------------------------------

function buildTermSessionPathSql(
  term: string,
  roles: readonly MessageRole[],
  isLast: boolean,
  prefixLastToken: boolean,
  filterClause: string,
  baseFilterParams: readonly (string | number)[],
): { sql: string; params: Array<string | number> } {
  const single = buildSingleTermFtsClause(term, {
    prefixLastToken: prefixLastToken && isLast,
  });

  if (!single.matchClause) {
    return {
      sql: `
        SELECT DISTINCT m.session_path
        FROM messages m
        JOIN sessions s ON s.path = m.session_path
        WHERE m.content LIKE ? ESCAPE '\\'${filterClause}
      `,
      params: [`%${escapeSqlLike(term)}%`, ...baseFilterParams],
    };
  }

  const wantConv = roles.some((r) => !isToolRole(r));
  const wantTools = roles.some((r) => isToolRole(r));

  const ftsBranch = (ftsTable: "conversation_fts" | "tools_fts") => `
    SELECT m.session_path
    FROM ${ftsTable}
    JOIN messages m ON m.rowid = ${ftsTable}.rowid
    JOIN sessions s ON s.path = m.session_path
    WHERE ${ftsTable}.tokens MATCH ?${filterClause}
  `;

  if (wantConv && wantTools) {
    return {
      sql: `
        SELECT DISTINCT session_path FROM (
          ${ftsBranch("conversation_fts")}
          UNION
          ${ftsBranch("tools_fts")}
        )
      `,
      params: [
        single.matchClause,
        ...baseFilterParams,
        single.matchClause,
        ...baseFilterParams,
      ],
    };
  }

  const targetTable = wantTools ? "tools_fts" : "conversation_fts";
  return {
    sql: `SELECT DISTINCT session_path FROM (${ftsBranch(targetTable)})`,
    params: [single.matchClause, ...baseFilterParams],
  };
}

function findBestTermMatchInSession(
  db: DatabaseSync,
  sessionPath: string,
  term: string,
  caseSensitive: boolean,
  isLast: boolean,
  prefixLastToken: boolean,
  roles: readonly MessageRole[],
  filterClause: string,
  baseFilterParams: readonly (string | number)[],
):
  | {
      message: SessionMessage;
      ranges: MatchRange[];
      hitCount: number;
      rank: number;
    }
  | undefined {
  const single = buildSingleTermFtsClause(term, {
    prefixLastToken: prefixLastToken && isLast,
  });

  let rows: JoinedMessageRow[];
  const sessionFilterClause = ` AND m.session_path = ?${filterClause}`;
  const sessionFilterParams: Array<string | number> = [
    sessionPath,
    ...baseFilterParams,
  ];

  if (single.matchClause) {
    const { cteSql, params: cteParams } = buildFtsHitsCte(
      roles,
      single.matchClause,
      sessionFilterClause,
      sessionFilterParams,
    );
    rows = db
      .prepare(
        `${cteSql}
         SELECT * FROM hits
         ORDER BY rank ASC, seq ASC
         LIMIT 50`,
      )
      .all(...cteParams) as unknown as JoinedMessageRow[];
  } else {
    rows = db
      .prepare(
        `SELECT m.rowid, m.session_path, m.session_id, m.seq, m.entry_id, m.parent_id,
                m.role, m.timestamp, m.content,
                s.id AS s_id, s.cwd AS s_cwd, s.name AS s_name, s.title AS s_title,
                s.parent_session AS s_parent_session, s.summary AS s_summary,
                s.created_at AS s_created_at, s.modified_at AS s_modified_at,
                s.message_count AS s_message_count,
                0 AS rank
         FROM messages m
         JOIN sessions s ON s.path = m.session_path
         WHERE m.content LIKE ? ESCAPE '\\'${sessionFilterClause}
         ORDER BY m.seq ASC
         LIMIT 50`,
      )
      .all(
        `%${escapeSqlLike(term)}%`,
        ...sessionFilterParams,
      ) as unknown as JoinedMessageRow[];
  }

  for (const row of rows) {
    const hit = literalHits(
      row.content,
      term,
      caseSensitive,
      MAX_RANGES_PER_DOCUMENT,
    );
    if (hit.total === 0 || hit.ranges.length === 0) continue;
    return {
      message: rowToSessionMessage(row),
      ranges: hit.ranges,
      hitCount: hit.total,
      rank: row.rank ?? 0,
    };
  }

  return undefined;
}

function searchCrossTurnSessions(
  db: DatabaseSync,
  scope: SessionScope,
  terms: readonly string[],
  caseSensitive: boolean,
  prefixLastToken: boolean,
  roles: MessageRole[],
  excludedPaths: ReadonlySet<string>,
  filterOptions: {
    sessionId?: string;
    excludeSessionPath?: string;
    sinceMs?: number;
    untilMs?: number;
    neededSessions: number;
    maxMatchesPerSession: number;
    sortBy: SessionSortOrder;
  },
): { matches: SessionMatch[]; extraCount: number } {
  if (terms.length < 2 || filterOptions.neededSessions <= 0) {
    return { matches: [], extraCount: 0 };
  }

  const conditions: string[] = [];
  const baseFilterParams: Array<string | number> = [];
  appendCommonMessageFilters(conditions, baseFilterParams, scope, {
    roles,
    sessionId: filterOptions.sessionId,
    excludeSessionPath: filterOptions.excludeSessionPath,
    sinceMs: filterOptions.sinceMs,
    untilMs: filterOptions.untilMs,
  });
  const filterClause =
    conditions.length > 0 ? ` AND ${conditions.join(" AND ")}` : "";

  // Compute the exact full session intersection inside SQLite (no arbitrary
  // per-term row limit that could drop older sessions matched by common terms),
  // supporting both FTS5 terms and pure punctuation LIKE terms.
  const intersectBranches: string[] = [];
  const intersectParams: Array<string | number> = [];

  for (let i = 0; i < terms.length; i++) {
    const branch = buildTermSessionPathSql(
      terms[i]!,
      roles,
      i === terms.length - 1,
      prefixLastToken,
      filterClause,
      baseFilterParams,
    );
    intersectBranches.push(branch.sql);
    intersectParams.push(...branch.params);
  }

  const candidateSessionRows = db
    .prepare(
      `WITH matched_paths AS (
         ${intersectBranches.join("\nINTERSECT\n")}
       )
       SELECT s.path, s.id, s.cwd, s.name, s.title, s.parent_session, s.summary,
              s.created_at, s.modified_at, s.message_count
       FROM matched_paths mp
       JOIN sessions s ON s.path = mp.session_path
       ORDER BY s.modified_at DESC`,
    )
    .all(...intersectParams) as unknown as SessionRow[];

  const verified: Array<{
    score: number;
    modified: number;
    sessionMatch: SessionMatch;
  }> = [];

  for (const sessionRow of candidateSessionRows) {
    if (excludedPaths.has(sessionRow.path)) continue;

    const bySeq = new Map<number, DocumentMatch>();
    let score = 0;
    let matchedAll = true;

    for (let i = 0; i < terms.length; i++) {
      const hit = findBestTermMatchInSession(
        db,
        sessionRow.path,
        terms[i]!,
        caseSensitive,
        i === terms.length - 1,
        prefixLastToken,
        roles,
        filterClause,
        baseFilterParams,
      );
      if (!hit) {
        matchedAll = false;
        break;
      }
      score += hit.rank;
      const existing = bySeq.get(hit.message.seq);
      if (existing) {
        existing.ranges = mergeRanges(
          [...existing.ranges, ...hit.ranges],
          MAX_RANGES_PER_DOCUMENT,
        );
        existing.hitCount += hit.hitCount;
      } else {
        bySeq.set(hit.message.seq, {
          message: hit.message,
          ranges: hit.ranges,
          hitCount: hit.hitCount,
        });
      }
    }

    if (!matchedAll) continue;

    const sortedDocs = Array.from(bySeq.values())
      .sort((a, b) => a.message.seq - b.message.seq)
      .slice(0, filterOptions.maxMatchesPerSession);
    const totalHits = sortedDocs.reduce((sum, dm) => sum + dm.hitCount, 0);
    const meta = rowToSessionMeta(sessionRow);

    verified.push({
      score,
      modified: meta.modified,
      sessionMatch: {
        session: meta,
        matches: sortedDocs,
        hitCount: totalHits,
        capped: bySeq.size > filterOptions.maxMatchesPerSession,
      },
    });
  }

  verified.sort((a, b) =>
    filterOptions.sortBy === "recent"
      ? b.modified - a.modified || a.score - b.score
      : a.score - b.score || b.modified - a.modified,
  );

  const chosen = verified
    .slice(0, filterOptions.neededSessions)
    .map((item) => item.sessionMatch);
  const extraCount = Math.max(
    0,
    verified.length - filterOptions.neededSessions,
  );
  return { matches: chosen, extraCount };
}

/**
 * Unified search entrypoint used by both `/rs` TUI and `sessions_search` tool.
 */
export async function searchSessions(
  db: DatabaseSync,
  scope: SessionScope,
  options: UnifiedSearchOptions,
): Promise<UnifiedSearchResult> {
  const { query } = options;
  if (query.kind === "empty") {
    return { matches: [], truncatedSessions: 0, truncated: false };
  }

  const limit = Math.max(1, options.limit ?? 50);
  const maxMatchesPerSession = Math.max(1, options.maxMatchesPerSession ?? 20);
  const roles = resolveAllowedRoles(
    options.role ?? "all",
    options.includeTools ?? false,
  );
  const sinceMs = parseTimestampBound(options.since, false);
  const untilMs = parseTimestampBound(options.until, true);

  if (query.kind === "regex") {
    return searchRegexOverMessages(
      db,
      scope,
      query.source,
      query.caseSensitive,
      roles,
      {
        sessionId: options.sessionId,
        excludeSessionPath: options.excludeSessionPath,
        sinceMs,
        untilMs,
        limit,
        maxMatchesPerSession,
        signal: options.signal,
        ripgrepCommand: options.ripgrepCommand,
      },
    );
  }

  const prefixLastToken = options.prefixLastToken ?? false;
  const sortBy: SessionSortOrder = options.sortBy ?? "relevance";
  const built = buildFtsQuery(query.needle, {
    caseSensitive: query.caseSensitive,
    prefixLastToken,
  });

  if (built.terms.length === 0) {
    return { matches: [], truncatedSessions: 0, truncated: false };
  }

  const conditions: string[] = [];
  const sqlParams: Array<string | number> = [];
  appendCommonMessageFilters(conditions, sqlParams, scope, {
    roles,
    sessionId: options.sessionId,
    excludeSessionPath: options.excludeSessionPath,
    sinceMs,
    untilMs,
  });

  let rows: JoinedMessageRow[];

  if (built.matchClause) {
    const perSessionCandidateCap = built.needsExactVerify
      ? Math.max(maxMatchesPerSession * 10, 200)
      : Math.max(maxMatchesPerSession + 1, 20);
    const maxSessionsToFetch = built.needsExactVerify
      ? Math.max(limit * 4, 100)
      : limit + 1;

    const filterClause =
      conditions.length > 0 ? ` AND ${conditions.join(" AND ")}` : "";

    const { cteSql, params: cteParams } = buildFtsHitsCte(
      roles,
      built.matchClause,
      filterClause,
      sqlParams,
    );

    const topSessionOrder =
      sortBy === "recent"
        ? "modified_at DESC, session_score ASC"
        : "session_score ASC, modified_at DESC";
    const finalSessionOrder =
      sortBy === "recent"
        ? "s_modified_at DESC, session_score ASC, msg_rn ASC"
        : "session_score ASC, s_modified_at DESC, msg_rn ASC";

    const sql = `
      ${cteSql},
      per_session AS (
        SELECT
          session_path,
          COUNT(*) AS matched_msgs,
          MIN(rank) AS best_rank,
          MAX(s_modified_at) AS modified_at
        FROM hits
        GROUP BY session_path
      ),
      top_sessions AS (
        SELECT
          session_path,
          matched_msgs,
          (best_rank * (1.0 + 0.15 * min(matched_msgs - 1, 20))) AS session_score,
          modified_at
        FROM per_session
        ORDER BY ${topSessionOrder}
        LIMIT ?
      ),
      ranked_msgs AS (
        SELECT
          h.*,
          ts.matched_msgs,
          ts.session_score,
          ROW_NUMBER() OVER (
            PARTITION BY h.session_path
            ORDER BY h.rank ASC, h.seq ASC
          ) AS msg_rn
        FROM hits h
        JOIN top_sessions ts ON ts.session_path = h.session_path
      )
      SELECT *
      FROM ranked_msgs
      WHERE msg_rn <= ?
      ORDER BY ${finalSessionOrder}
    `;

    rows = db
      .prepare(sql)
      .all(
        ...cteParams,
        maxSessionsToFetch,
        perSessionCandidateCap,
      ) as unknown as JoinedMessageRow[];
  } else {
    for (const term of built.terms) {
      conditions.push("m.content LIKE ? ESCAPE '\\'");
      sqlParams.push(`%${escapeSqlLike(term)}%`);
    }
    const whereClause =
      conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

    rows = db
      .prepare(
        `SELECT m.session_path, m.session_id, m.seq, m.entry_id, m.parent_id,
                m.role, m.timestamp, m.content,
                s.id AS s_id, s.cwd AS s_cwd, s.name AS s_name, s.title AS s_title,
                s.parent_session AS s_parent_session, s.summary AS s_summary,
                s.created_at AS s_created_at, s.modified_at AS s_modified_at,
                s.message_count AS s_message_count
         FROM messages m
         JOIN sessions s ON s.path = m.session_path${whereClause}
         ORDER BY s.modified_at DESC, m.seq ASC
         LIMIT ?`,
      )
      .all(...sqlParams, 2000) as unknown as JoinedMessageRow[];
  }

  const groups = new Map<
    string,
    {
      meta: SessionMeta;
      matches: DocumentMatch[];
      hitCount: number;
      capped: boolean;
      order: number;
    }
  >();

  let groupOrder = 0;

  for (const row of rows) {
    const hit = matchMessageLiteral(
      row.content,
      query.needle,
      built.terms,
      query.caseSensitive,
      MAX_RANGES_PER_DOCUMENT,
    );
    if (hit.total === 0 || hit.ranges.length === 0) continue;

    let group = groups.get(row.session_path);
    if (!group) {
      group = {
        meta: rowToMetaFromJoined(row),
        matches: [],
        hitCount: 0,
        capped: false,
        order: groupOrder++,
      };
      groups.set(row.session_path, group);
    }

    if (group.matches.length < maxMatchesPerSession) {
      group.matches.push({
        message: rowToSessionMessage(row),
        ranges: hit.ranges,
        hitCount: hit.total,
      });
      group.hitCount += hit.total;
    } else {
      group.capped = true;
    }
  }

  const ordered = Array.from(groups.values()).sort((a, b) => a.order - b.order);
  let truncatedSessions = Math.max(0, ordered.length - limit);
  let chosen: SessionMatch[] = ordered.slice(0, limit).map((g) => ({
    session: g.meta,
    matches: g.matches,
    hitCount: g.hitCount,
    capped: g.capped,
  }));

  // Stage 2: Cross-turn session intersection for multi-word queries.
  // In "relevance" mode, append cross-turn matches when Stage 1 did not fill
  // the requested limit. In "recent" mode, merge cross-turn matches and rank
  // the combined set strictly by latest activity descending.
  if (
    built.terms.length > 1 &&
    (chosen.length < limit || sortBy === "recent")
  ) {
    const excludedPaths = new Set(
      sortBy === "recent"
        ? ordered.map((g) => g.meta.path)
        : chosen.map((c) => c.session.path),
    );
    const crossTurn = searchCrossTurnSessions(
      db,
      scope,
      built.terms,
      query.caseSensitive,
      prefixLastToken,
      roles,
      excludedPaths,
      {
        sessionId: options.sessionId,
        excludeSessionPath: options.excludeSessionPath,
        sinceMs,
        untilMs,
        neededSessions: sortBy === "recent" ? limit : limit - chosen.length,
        maxMatchesPerSession,
        sortBy,
      },
    );
    if (sortBy === "recent") {
      const combined = [...chosen, ...crossTurn.matches].sort(
        (a, b) => b.session.modified - a.session.modified,
      );
      const mergeOverflow = Math.max(0, combined.length - limit);
      chosen = combined.slice(0, limit);
      truncatedSessions += mergeOverflow + crossTurn.extraCount;
    } else {
      chosen.push(...crossTurn.matches);
      truncatedSessions += crossTurn.extraCount;
    }
  }

  return {
    matches: chosen,
    truncatedSessions,
    truncated: truncatedSessions > 0,
  };
}

// ---------------------------------------------------------------------------
// Verbatim Window Reader (`sessions_read`)
// ---------------------------------------------------------------------------

function resolveSingleSession(
  db: DatabaseSync,
  scope: SessionScope,
  sessionId: string,
): SessionMeta {
  const qId = sessionId.trim().toLowerCase();
  if (qId === "") {
    throw new Error("sessionId cannot be empty.");
  }

  const conditions = [
    "(lower(id) = ? OR lower(path) = ? OR lower(path) LIKE ? ESCAPE '\\')",
  ];
  const params: Array<string | number> = [qId, qId, `%${escapeSqlLike(qId)}%`];

  if (scope.filterByCwd) {
    conditions.push("cwd = ?");
    params.push(scope.cwd);
  }

  const rows = db
    .prepare(
      `SELECT path, id, cwd, name, title, parent_session, summary, created_at, modified_at, message_count
       FROM sessions
       WHERE ${conditions.join(" AND ")}
       ORDER BY modified_at DESC
       LIMIT 5`,
    )
    .all(...params) as unknown as SessionRow[];

  if (rows.length === 0) {
    throw new Error(`Session not found: '${sessionId}'`);
  }

  const exact = rows.find(
    (r) => r.id.toLowerCase() === qId || r.path.toLowerCase() === qId,
  );
  if (exact) return rowToSessionMeta(exact);

  if (rows.length > 1) {
    const candidates = rows.map((r) => `${r.id} (${r.title})`).join(", ");
    throw new Error(
      `Ambiguous sessionId '${sessionId}' matched multiple sessions: ${candidates}`,
    );
  }

  return rowToSessionMeta(rows[0]!);
}

interface RawMessageRow {
  seq: number;
  entry_id: string;
  parent_id: string | null;
  role: MessageRole;
  timestamp: number;
  content: string;
}

function traceAncestors(
  leaf: string | undefined,
  parentByEntry: ReadonlyMap<string, string | null>,
): Set<string> {
  const path = new Set<string>();
  let cursor: string | null | undefined = leaf;
  const maxSteps = parentByEntry.size + 10;
  let guard = 0;

  while (cursor && guard < maxSteps) {
    if (path.has(cursor)) break;
    path.add(cursor);
    cursor = parentByEntry.get(cursor);
    guard++;
  }

  return path;
}

function collectActiveBranchEntryIds(
  allRows: readonly RawMessageRow[],
  fileParentMap: Map<string, string | null> | undefined,
  anchorEntryId?: string,
): Set<string> {
  const parentByEntry = new Map<string, string | null>();
  if (fileParentMap) {
    for (const [id, parent] of fileParentMap) {
      parentByEntry.set(id, parent);
    }
  }

  let latestEntryId: string | undefined;
  for (const row of allRows) {
    if (row.entry_id !== "") {
      if (!parentByEntry.has(row.entry_id)) {
        parentByEntry.set(row.entry_id, row.parent_id);
      }
      latestEntryId = row.entry_id;
    }
  }

  const latestBranch = traceAncestors(latestEntryId, parentByEntry);
  if (!anchorEntryId || latestBranch.has(anchorEntryId)) {
    return latestBranch;
  }

  for (let i = allRows.length - 1; i >= 0; i--) {
    const candidate = allRows[i]!.entry_id;
    if (candidate === "") continue;
    const chain = traceAncestors(candidate, parentByEntry);
    if (chain.has(anchorEntryId)) {
      return chain;
    }
  }

  return traceAncestors(anchorEntryId, parentByEntry);
}

/**
 * Reads a verbatim window of messages from one session by seq range or around
 * a target `entryId`, with optional role/tool/branch filtering.
 */
export async function readSessionWindow(
  db: DatabaseSync,
  scope: SessionScope,
  params: SessionsReadParams,
): Promise<SessionsReadResult> {
  const meta = resolveSingleSession(db, scope, params.sessionId);
  const roles = resolveAllowedRoles(
    params.role ?? "all",
    params.includeTools ?? false,
  );
  const roleSet = new Set<MessageRole>(roles);
  const maxChars = Math.max(
    100,
    Math.min(50_000, params.maxCharsPerMessage ?? 8000),
  );
  const limit = Math.max(1, Math.min(100, params.limit ?? 20));

  const allRows = db
    .prepare(
      `SELECT seq, entry_id, parent_id, role, timestamp, content
       FROM messages
       WHERE session_path = ?
       ORDER BY seq ASC`,
    )
    .all(meta.path) as unknown as RawMessageRow[];

  let filtered = allRows;

  if (params.branchOnly) {
    const fileParentMap = await readSessionParentMap(meta.path);
    const activeIds = collectActiveBranchEntryIds(
      allRows,
      fileParentMap,
      params.aroundEntryId?.trim() || undefined,
    );
    if (activeIds.size > 0) {
      filtered = filtered.filter((r) => activeIds.has(r.entry_id));
    }
  }

  filtered = filtered.filter((r) => roleSet.has(r.role));

  const totalMessages = filtered.length;
  let startIdx = 0;
  let endIdx = 0;

  if (params.aroundEntryId && params.aroundEntryId.trim() !== "") {
    const targetId = params.aroundEntryId.trim();
    const anchorIdx = filtered.findIndex((r) => r.entry_id === targetId);
    if (anchorIdx === -1) {
      throw new Error(
        `Entry '${targetId}' not found in session '${meta.id}' with current filters.`,
      );
    }
    const before = Math.max(0, Math.min(50, params.before ?? 3));
    const after = Math.max(0, Math.min(50, params.after ?? 5));
    startIdx = Math.max(0, anchorIdx - before);
    endIdx = Math.min(totalMessages, anchorIdx + after + 1);
  } else {
    const fromSeq = params.fromSeq ?? 1;
    startIdx = filtered.findIndex((r) => r.seq >= fromSeq);
    if (startIdx === -1) {
      startIdx = totalMessages;
      endIdx = totalMessages;
    } else if (params.toSeq !== undefined) {
      let lastIdx = startIdx;
      while (
        lastIdx < totalMessages &&
        filtered[lastIdx]!.seq <= params.toSeq
      ) {
        lastIdx++;
      }
      endIdx = Math.min(lastIdx, startIdx + 100);
    } else {
      endIdx = Math.min(totalMessages, startIdx + limit);
    }
  }

  const chosen = filtered.slice(startIdx, endIdx);
  const messages: SessionReadMessage[] = chosen.map((row) => {
    const truncated = row.content.length > maxChars;
    const text = truncated
      ? `${row.content.slice(0, maxChars)}\n... [truncated ${row.content.length - maxChars} chars]`
      : row.content;
    return {
      seq: row.seq,
      entryId: row.entry_id,
      parentId: row.parent_id ?? undefined,
      role: row.role,
      timestamp: new Date(row.timestamp).toISOString(),
      text,
      truncated,
    };
  });

  return {
    session: sessionMetaToSummary(meta),
    totalMessages,
    returned: messages.length,
    fromSeq: messages[0]?.seq,
    toSeq: messages[messages.length - 1]?.seq,
    hasMoreBefore: startIdx > 0,
    hasMoreAfter: endIdx < totalMessages,
    messages,
  };
}

export function querySessionsSql(
  scope: SessionScope,
  params: SessionsQueryParams,
): SessionsQueryResult {
  return executeReadOnlySql(scope, params.sql, {
    limit: params.limit,
    maxCellChars: params.maxCellChars,
  });
}
