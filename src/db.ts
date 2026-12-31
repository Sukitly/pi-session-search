import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MessageRole, SessionScope, SessionsQueryResult } from "./types";

export const SCHEMA_VERSION = 4;
export const DB_FILENAME = ".session-search.db";

const dbCache = new Map<string, DatabaseSync>();

export function isToolRole(role: MessageRole): boolean {
  return role === "tool_call" || role === "tool_result";
}

function dbPathFor(sessionDir: string): string {
  return join(resolve(sessionDir), DB_FILENAME);
}

function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `);

  const versionRow = db.prepare("PRAGMA user_version").get() as
    | { user_version: number }
    | undefined;
  const currentVersion = versionRow?.user_version ?? 0;

  if (currentVersion !== SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS conversation_fts;
      DROP TABLE IF EXISTS tools_fts;
      DROP TABLE IF EXISTS messages_fts;
      DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS sessions;
      DROP TABLE IF EXISTS sessions_meta;
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      path TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      name TEXT,
      title TEXT NOT NULL,
      parent_session TEXT,
      summary TEXT,
      created_at INTEGER NOT NULL,
      modified_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT 0,
      file_ino REAL NOT NULL DEFAULT 0,
      mtime_ms REAL NOT NULL DEFAULT 0,
      indexed_offset INTEGER NOT NULL DEFAULT 0,
      tail_fingerprint TEXT NOT NULL DEFAULT '',
      next_seq INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_modified
      ON sessions(modified_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_cwd_modified
      ON sessions(cwd, modified_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_id
      ON sessions(id);

    CREATE TABLE IF NOT EXISTS messages (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session_path TEXT NOT NULL REFERENCES sessions(path) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      entry_id TEXT NOT NULL,
      parent_id TEXT,
      role TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      content TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session_seq
      ON messages(session_path, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_session_entry
      ON messages(session_path, entry_id);
    CREATE INDEX IF NOT EXISTS idx_messages_session_role
      ON messages(session_path, role);
    CREATE INDEX IF NOT EXISTS idx_messages_timestamp
      ON messages(timestamp);

    CREATE VIRTUAL TABLE IF NOT EXISTS conversation_fts USING fts5(
      tokens,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS tools_fts USING fts5(
      tokens,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    );
  `);

  if (currentVersion !== SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
}

/**
 * Returns the cached SQLite database for `sessionDir`, or `undefined` if
 * `sessionDir` does not exist on disk (avoids creating directories on read).
 */
export function getSessionDatabase(
  sessionDir: string,
): DatabaseSync | undefined {
  const path = dbPathFor(sessionDir);
  const cached = dbCache.get(path);
  if (cached) return cached;

  if (!existsSync(sessionDir)) return undefined;

  const db = new DatabaseSync(path);
  try {
    initializeSchema(db);
  } catch (error) {
    try {
      db.close();
    } catch {
      // ignore close failure on initialization error
    }
    throw error;
  }

  dbCache.set(path, db);
  return db;
}

export function closeSessionDatabase(sessionDir: string): void {
  const path = dbPathFor(sessionDir);
  const cached = dbCache.get(path);
  if (!cached) return;
  dbCache.delete(path);
  try {
    cached.close();
  } catch {
    // ignore already closed handles
  }
}

export function closeAllDatabases(): void {
  for (const [path, db] of dbCache.entries()) {
    dbCache.delete(path);
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Deletes a session and its indexed messages + FTS entries using B-Tree
 * `idx_messages_session_seq` rowid lookup (never full-scans FTS virtual tables).
 */
export function deleteSessionRows(db: DatabaseSync, sessionPath: string): void {
  const rows = db
    .prepare("SELECT rowid, role FROM messages WHERE session_path = ?")
    .all(sessionPath) as Array<{ rowid: number; role: MessageRole }>;

  if (rows.length > 0) {
    const deleteConvFts = db.prepare(
      "DELETE FROM conversation_fts WHERE rowid = ?",
    );
    const deleteToolsFts = db.prepare("DELETE FROM tools_fts WHERE rowid = ?");
    for (const row of rows) {
      if (isToolRole(row.role)) {
        deleteToolsFts.run(row.rowid);
      } else {
        deleteConvFts.run(row.rowid);
      }
    }
    db.prepare("DELETE FROM messages WHERE session_path = ?").run(sessionPath);
  }

  db.prepare("DELETE FROM sessions WHERE path = ?").run(sessionPath);
}

// ---------------------------------------------------------------------------
// Scoped, Read-Only SQL Execution for `sessions_query`
// ---------------------------------------------------------------------------

interface SqlToken {
  kind: "word" | "quoted" | "punctuation";
  /** Unquoted text; for quoted tokens the content with doubled quotes undone. */
  value: string;
}

// SQLite skips U+FEFF between tokens; every other non-ASCII character is part
// of an identifier.
const SQL_SPACE_RE = /[ \t\n\f\r\uFEFF]/;
const SQL_WORD_RE = /[A-Za-z0-9_$\u0080-\uFEFE\uFF00-\uFFFF]+/y;

/**
 * Splits SQL the way SQLite does, dropping whitespace and comments. SQLite
 * accepts "x", [x], `x` and even 'x' as names, so all four are one token kind.
 */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (SQL_SPACE_RE.test(ch)) {
      i++;
    } else if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === "[") {
      const end = sql.indexOf("]", i);
      const stop = end === -1 ? sql.length : end;
      tokens.push({ kind: "quoted", value: sql.slice(i + 1, stop) });
      i = stop + 1;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      let value = "";
      i++;
      while (i < sql.length) {
        if (sql[i] !== ch) {
          value += sql[i++];
        } else if (sql[i + 1] === ch) {
          value += ch;
          i += 2;
        } else {
          break;
        }
      }
      i++;
      tokens.push({ kind: "quoted", value });
    } else {
      SQL_WORD_RE.lastIndex = i;
      const word = SQL_WORD_RE.exec(sql)?.[0];
      tokens.push(
        word === undefined
          ? { kind: "punctuation", value: ch }
          : { kind: "word", value: word },
      );
      i += word?.length ?? 1;
    }
  }
  return tokens;
}

/**
 * Tables that describe rows of every project and that a TEMP VIEW cannot shadow
 * (reserved names) or that exist without being listed in sqlite_master.
 */
const UNSHADOWABLE_TABLE_RE =
  /^(?:sqlite_sequence|sqlite_stat\d|sqlite_dbpage|dbstat)$/i;

export function validateReadOnlySql(sql: string, filterByCwd: boolean): string {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (trimmed === "") {
    throw new Error("SQL query cannot be empty.");
  }

  const tokens = tokenizeSql(trimmed);
  if (tokens.some((t) => t.kind === "punctuation" && t.value === ";")) {
    throw new Error("Only a single read-only SQL statement is allowed.");
  }

  const leadingKeyword =
    tokens[0]?.kind === "word" ? tokens[0].value.toUpperCase() : "";
  if (
    leadingKeyword !== "SELECT" &&
    leadingKeyword !== "WITH" &&
    leadingKeyword !== "EXPLAIN"
  ) {
    throw new Error(
      `Only read-only SELECT, WITH, or EXPLAIN queries are allowed (got '${leadingKeyword || "empty"}').`,
    );
  }

  if (
    tokens.some(
      (t) =>
        t.kind === "word" && /^(?:ATTACH|DETACH|PRAGMA|VACUUM)$/i.test(t.value),
    )
  ) {
    throw new Error("ATTACH, DETACH, PRAGMA, and VACUUM are not permitted.");
  }

  if (filterByCwd) {
    for (const [i, token] of tokens.entries()) {
      if (token.kind === "punctuation") continue;
      if (
        token.value.toLowerCase() === "main" &&
        tokens[i + 1]?.kind === "punctuation" &&
        tokens[i + 1]?.value === "."
      ) {
        throw new Error(
          "Qualifying tables with 'main.' is not permitted when session directory is scoped by cwd.",
        );
      }
      if (UNSHADOWABLE_TABLE_RE.test(token.value)) {
        throw new Error(
          `'${token.value}' is not permitted when session directory is scoped by cwd.`,
        );
      }
    }
  }

  return trimmed;
}

/**
 * Hides every table other than sessions/messages (the FTS indexes and their
 * shadow tables cover all projects) behind an empty TEMP VIEW of the same name.
 */
function shadowInternalTables(db: DatabaseSync): void {
  const tables = db
    .prepare(
      `SELECT name FROM main.sqlite_master
       WHERE type = 'table'
         AND name NOT IN ('sessions', 'messages')
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
    )
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const quoted = name.replace(/"/g, '""');
    db.exec(`CREATE TEMP VIEW "${quoted}" AS SELECT NULL AS hidden WHERE 0;`);
  }
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function normalizeCellValue(
  value: unknown,
  maxCellChars: number,
): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : value.toString();
  }
  if (value instanceof Uint8Array) {
    return `[blob ${value.byteLength} bytes]`;
  }
  const text = String(value);
  if (text.length <= maxCellChars) return text;
  return `${text.slice(0, maxCellChars)}... [truncated ${text.length - maxCellChars} chars]`;
}

export interface ReadOnlySqlOptions {
  limit?: number;
  maxCellChars?: number;
}

/**
 * Executes a validated read-only SQL statement against the session index.
 *
 * When `scope.filterByCwd` is true (shared custom `--session-dir`), creates
 * temporary shadowing views over `sessions` and `messages` restricted to
 * `scope.cwd`, and hides all other tables, before locking the connection with
 * `PRAGMA query_only = ON`.
 */
export function executeReadOnlySql(
  scope: SessionScope,
  sql: string,
  options: ReadOnlySqlOptions = {},
): SessionsQueryResult {
  const safeSql = validateReadOnlySql(sql, scope.filterByCwd);
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const maxCellChars = Math.max(
    100,
    Math.min(20_000, options.maxCellChars ?? 4000),
  );

  const dbPath = dbPathFor(scope.sessionDir);
  if (!existsSync(dbPath)) {
    return { columns: [], rowCount: 0, truncated: false, rows: [] };
  }

  const roDb = scope.filterByCwd
    ? new DatabaseSync(dbPath)
    : new DatabaseSync(dbPath, { readOnly: true });

  try {
    roDb.exec("PRAGMA busy_timeout = 3000;");
    if (scope.filterByCwd) {
      const escapedCwd = escapeSqlLiteral(scope.cwd);
      roDb.exec(`
        CREATE TEMP VIEW sessions AS
          SELECT path, id, cwd, name, title, parent_session, summary, created_at, modified_at, message_count
          FROM main.sessions
          WHERE cwd = ${escapedCwd};
        CREATE TEMP VIEW messages AS
          SELECT m.rowid, m.session_path, m.session_id, m.seq, m.entry_id, m.parent_id, m.role, m.timestamp, m.content
          FROM main.messages m
          JOIN main.sessions s ON s.path = m.session_path
          WHERE s.cwd = ${escapedCwd};
      `);
      shadowInternalTables(roDb);
    }
    roDb.exec("PRAGMA query_only = ON;");

    const stmt = roDb.prepare(safeSql);
    const rows: Array<Record<string, string | number | boolean | null>> = [];
    let columns: string[] = [];
    let truncated = false;

    for (const rawRow of stmt.iterate() as Iterable<Record<string, unknown>>) {
      if (rows.length >= limit) {
        truncated = true;
        break;
      }
      if (columns.length === 0) {
        columns = Object.keys(rawRow);
      }
      const normalized: Record<string, string | number | boolean | null> = {};
      for (const col of columns) {
        normalized[col] = normalizeCellValue(rawRow[col], maxCellChars);
      }
      rows.push(normalized);
    }

    return {
      columns,
      rowCount: rows.length,
      truncated,
      rows,
    };
  } finally {
    try {
      roDb.close();
    } catch {
      // ignore
    }
  }
}
