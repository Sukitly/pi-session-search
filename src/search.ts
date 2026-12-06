import type { DatabaseSync } from "node:sqlite";
import { executeReadOnlySql } from "./db";
import { readSessionParentMap } from "./parser";
import { parseRipgrepJson, type RipgrepOptions, runRipgrep } from "./ripgrep";
import { buildFtsQuery } from "./tokenizer";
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
 *
 * - Prefers exact contiguous matches of the full query string when present.
 * - For multi-word queries (`terms.length > 1`) that do not appear contiguously,
 *   requires every term to match at least once (AND semantics) and collects
 *   fair per-term ranges so no early high-frequency term can starve later terms.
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

  // Reserve guaranteed first hits for every term before filling remaining slots
  // so high-frequency earlier terms cannot evict a later term's match range.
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
    return ["user", "assistant", "tool_call", "tool_result"];
  }
  return ["user", "assistant"];
}

interface SessionRow {
  path: string;
  id: string;
  cwd: string;
  name: string | null;
  title: string;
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
    "SELECT path, id, cwd, name, title, created_at, modified_at, message_count FROM sessions";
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
      `SELECT path, id, cwd, name, title, created_at, modified_at, message_count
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

export interface UnifiedSearchOptions {
  query: ParsedQuery;
  sessionId?: string;
  role?: RoleFilter;
  includeTools?: boolean;
  since?: string;
  until?: string;
  limit?: number;
  maxMatchesPerSession?: number;
  /** Enables trailing prefix wildcard for as-you-type /rs search. */
  prefixLastToken?: boolean;
  signal?: AbortSignal;
  ripgrepCommand?: string;
}

export interface UnifiedSearchResult {
  matches: SessionMatch[];
  /** Number of additional sessions omitted due to `limit`, or capped sessions in regex mode. */
  truncatedSessions: number;
  truncated: boolean;
}

interface JoinedMessageRow {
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
  s_created_at: number;
  s_modified_at: number;
  s_message_count: number;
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
    sinceMs?: number;
    untilMs?: number;
  },
): void {
  if (scope.filterByCwd) {
    conditions.push("s.cwd = ?");
    sqlParams.push(scope.cwd);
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

async function searchRegexOverMessages(
  db: DatabaseSync,
  scope: SessionScope,
  source: string,
  caseSensitive: boolean,
  roles: MessageRole[],
  options: {
    sessionId?: string;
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
    sinceMs: options.sinceMs,
    untilMs: options.untilMs,
  });

  const whereClause =
    conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

  const rows = db
    .prepare(
      `SELECT m.session_path, m.session_id, m.seq, m.entry_id, m.parent_id,
              m.role, m.timestamp, m.content,
              s.id AS s_id, s.cwd AS s_cwd, s.name AS s_name, s.title AS s_title,
              s.created_at AS s_created_at, s.modified_at AS s_modified_at,
              s.message_count AS s_message_count
       FROM messages m
       JOIN sessions s ON s.path = m.session_path${whereClause}
       ORDER BY s.modified_at DESC, m.seq ASC
       LIMIT ?`,
    )
    .all(
      ...sqlParams,
      REGEX_CANDIDATE_CAP + 1,
    ) as unknown as JoinedMessageRow[];

  const hitCandidateCap = rows.length > REGEX_CANDIDATE_CAP;
  const candidateRows = hitCandidateCap
    ? rows.slice(0, REGEX_CANDIDATE_CAP)
    : rows;

  if (candidateRows.length === 0) {
    // Still validate the regex pattern by invoking rg on empty input so
    // invalid patterns report RipgrepError consistently.
    const rgArgs = [
      "--json",
      ...(caseSensitive ? [] : ["--ignore-case"]),
      "-e",
      source,
    ];
    const rgOpts: RipgrepOptions = {
      input: "",
      signal: options.signal,
      command: options.ripgrepCommand,
    };
    await runRipgrep(rgArgs, rgOpts);
    return { matches: [], truncatedSessions: 0, truncated: false };
  }

  const rgArgs = [
    "--json",
    ...(caseSensitive ? [] : ["--ignore-case"]),
    "-e",
    source,
  ];

  const bySession = new Map<
    string,
    {
      meta: SessionMeta;
      matches: DocumentMatch[];
      hitCount: number;
      capped: boolean;
    }
  >();

  // Stream batches bounded by byte size into ripgrep stdin.
  let idx = 0;
  while (idx < candidateRows.length) {
    const batchRows: JoinedMessageRow[] = [];
    const batchLines: string[] = [];
    let batchBytes = 0;

    while (idx < candidateRows.length) {
      const row = candidateRows[idx]!;
      // Replacing \r and \n each with a single ASCII space preserves UTF-8
      // byte lengths 1:1 with the original content string.
      const singleLine = row.content.replace(/[\r\n]/g, " ");
      const lineBytes = Buffer.byteLength(singleLine, "utf8") + 1;
      if (batchRows.length > 0 && batchBytes + lineBytes > REGEX_BATCH_BYTES) {
        break;
      }
      batchRows.push(row);
      batchLines.push(singleLine);
      batchBytes += lineBytes;
      idx++;
    }

    const output = await runRipgrep(rgArgs, {
      input: batchLines.join("\n"),
      signal: options.signal,
      command: options.ripgrepCommand,
    });

    for (const rgMatch of parseRipgrepJson(output)) {
      const row = batchRows[rgMatch.lineNumber - 1];
      if (!row) continue;
      const ranges = byteRangesToCharRanges(
        row.content,
        rgMatch.submatches.slice(0, MAX_RANGES_PER_DOCUMENT),
      );
      if (ranges.length === 0) continue;

      const totalInMsg = rgMatch.submatches.length;
      let group = bySession.get(row.session_path);
      if (!group) {
        group = {
          meta: rowToMetaFromJoined(row),
          matches: [],
          hitCount: 0,
          capped: false,
        };
        bySession.set(row.session_path, group);
      }

      if (group.matches.length < options.maxMatchesPerSession) {
        group.matches.push({
          message: rowToSessionMessage(row),
          ranges,
          hitCount: totalInMsg,
        });
        group.hitCount += totalInMsg;
      } else {
        group.capped = true;
      }
    }
  }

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
        sinceMs,
        untilMs,
        limit,
        maxMatchesPerSession,
        signal: options.signal,
        ripgrepCommand: options.ripgrepCommand,
      },
    );
  }

  const built = buildFtsQuery(query.needle, {
    caseSensitive: query.caseSensitive,
    prefixLastToken: options.prefixLastToken ?? false,
  });

  if (built.terms.length === 0) {
    return { matches: [], truncatedSessions: 0, truncated: false };
  }

  const conditions: string[] = [];
  const sqlParams: Array<string | number> = [];
  appendCommonMessageFilters(conditions, sqlParams, scope, {
    roles,
    sessionId: options.sessionId,
    sinceMs,
    untilMs,
  });

  let rows: JoinedMessageRow[];

  if (built.matchClause) {
    // Pull enough per-session candidates when exact case/punctuation
    // post-filtering is needed so false-positive FTS hits do not hide real ones.
    const perSessionCandidateCap = built.needsExactVerify
      ? Math.max(maxMatchesPerSession * 10, 200)
      : Math.max(maxMatchesPerSession + 1, 20);
    const maxSessionsToFetch = built.needsExactVerify
      ? Math.max(limit * 4, 100)
      : limit + 1;

    const filterClause =
      conditions.length > 0 ? ` AND ${conditions.join(" AND ")}` : "";

    const sql = `
      WITH hits AS MATERIALIZED (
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
          s.created_at AS s_created_at,
          s.modified_at AS s_modified_at,
          s.message_count AS s_message_count,
          bm25(messages_fts) AS rank
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        JOIN sessions s ON s.path = m.session_path
        WHERE messages_fts.tokens MATCH ?${filterClause}
      ),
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
          (best_rank * (1.0 + 0.15 * min(matched_msgs - 1, 20))) AS session_score
        FROM per_session
        ORDER BY session_score ASC, modified_at DESC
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
      ORDER BY session_score ASC, s_modified_at DESC, msg_rn ASC
    `;

    rows = db
      .prepare(sql)
      .all(
        built.matchClause,
        ...sqlParams,
        maxSessionsToFetch,
        perSessionCandidateCap,
      ) as unknown as JoinedMessageRow[];
  } else {
    // Pure punctuation query (e.g. "===" or "->"): fall back to SQL LIKE.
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
  const truncatedSessions = Math.max(0, ordered.length - limit);
  const chosen: SessionMatch[] = ordered.slice(0, limit).map((g) => ({
    session: g.meta,
    matches: g.matches,
    hitCount: g.hitCount,
    capped: g.capped,
  }));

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
      `SELECT path, id, cwd, name, title, created_at, modified_at, message_count
       FROM sessions
       WHERE ${conditions.join(" AND ")}
       ORDER BY modified_at DESC
       LIMIT 5`,
    )
    .all(...params) as unknown as SessionRow[];

  if (rows.length === 0) {
    throw new Error(`Session not found: '${sessionId}'`);
  }

  // Prefer exact id or path match when multiple partial matches exist.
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

  // Anchor lies on a non-latest branch: find the latest descendant whose
  // ancestor chain passes through `anchorEntryId` so `after` still works.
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
