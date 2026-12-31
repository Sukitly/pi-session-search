import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeSessionDatabase,
  DB_FILENAME,
  executeReadOnlySql,
  getSessionDatabase,
  SCHEMA_VERSION,
  validateReadOnlySql,
} from "../src/db";
import { syncIndex } from "../src/indexer";
import { listAllSessionMetas } from "../src/search";
import {
  buildFtsQuery,
  splitCamelParts,
  tokenizeDocument,
} from "../src/tokenizer";
import type { SessionScope } from "../src/types";
import {
  assistantLine,
  header,
  makeTempDir,
  sessionFile,
  sessionInfoLine,
  type TempDir,
  toolCallOnlyLine,
  toolResultLine,
  userLine,
} from "./fixtures";

describe("tokenizer", () => {
  it("preserves term frequency and order and splits CamelCase sub-words", () => {
    const tokens = tokenizeDocument("BM25 bm25 search BM25");
    expect(tokens).toEqual(["bm25", "bm25", "search", "bm25"]);
    expect(splitCamelParts("useEffect")).toEqual(["use", "effect"]);
    expect(splitCamelParts("HTMLParser")).toEqual(["html", "parser"]);
    expect(splitCamelParts("plain")).toEqual([]);
    expect(tokenizeDocument("useEffect HTMLParser")).toEqual([
      "useeffect",
      "use",
      "effect",
      "htmlparser",
      "html",
      "parser",
    ]);
  });

  it("emits contiguous CJK bi-grams plus trailing character for single-char recall", () => {
    expect(tokenizeDocument("数据库")).toEqual(["数据", "据库", "库"]);
    expect(tokenizeDocument("狗")).toEqual(["狗"]);
  });

  it("builds contiguous FTS5 phrases for 3+ char CJK and prefix for single char", () => {
    expect(buildFtsQuery("狗").matchClause).toBe('"狗"*');
    expect(buildFtsQuery("网吧").matchClause).toBe('"网吧"');
    expect(buildFtsQuery("数据库").matchClause).toBe('"数据 据库"');
    expect(buildFtsQuery("useEff", { prefixLastToken: true }).matchClause).toBe(
      '"useeff"*',
    );
    expect(buildFtsQuery("===").matchClause).toBeUndefined();
    expect(buildFtsQuery("src/db.ts").needsExactVerify).toBe(true);
  });
});

describe("db and indexer", () => {
  let temp: TempDir;
  let scope: SessionScope;

  beforeEach(async () => {
    temp = await makeTempDir();
    scope = {
      cwd: temp.path,
      sessionDir: temp.path,
      filterByCwd: false,
    };
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it("returns undefined database without creating files for non-existent directory", () => {
    expect(getSessionDatabase(join(temp.path, "missing"))).toBeUndefined();
  });

  it("migrates legacy schema databases cleanly to current SCHEMA_VERSION", async () => {
    const legacyDbPath = join(temp.path, DB_FILENAME);
    const legacy = new DatabaseSync(legacyDbPath);
    legacy.exec(`
      CREATE TABLE sessions_meta (path TEXT PRIMARY KEY, id TEXT);
      PRAGMA user_version = 1;
    `);
    legacy.close();

    await temp.write(
      "session-a.jsonl",
      sessionFile([
        header("session-a", temp.path),
        userLine("Migrated content"),
      ]),
    );

    const synced = await syncIndex(scope);
    expect(synced.db).toBeDefined();
    expect(synced.updated).toBe(1);

    const version = synced.db!.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    expect(version.user_version).toBe(SCHEMA_VERSION);
    expect(listAllSessionMetas(synced.db!, scope).map((s) => s.id)).toEqual([
      "session-a",
    ]);
  });

  it("performs true append-only incremental sync without deleting existing message rowids", async () => {
    await temp.write(
      "active.jsonl",
      sessionFile([
        header("active", temp.path, "2026-05-01T00:00:00.000Z"),
        userLine("First turn", "2026-05-01T00:01:00.000Z"),
      ]),
    );

    const first = await syncIndex(scope);
    expect(first.updated).toBe(1);
    const firstRow = first
      .db!.prepare(
        "SELECT rowid, seq, content FROM messages WHERE session_id = 'active'",
      )
      .get() as { rowid: number; seq: number; content: string };
    expect(firstRow.seq).toBe(1);

    // Append second turn to the exact same file.
    await temp.append(
      "active.jsonl",
      `${assistantLine("Second turn reply", [], "2026-05-01T00:02:00.000Z")}\n${sessionInfoLine("Renamed Live")}\n`,
    );

    const second = await syncIndex(scope);
    expect(second.updated).toBe(1);

    const allRows = second
      .db!.prepare(
        "SELECT rowid, seq, content FROM messages WHERE session_id = 'active' ORDER BY seq ASC",
      )
      .all() as Array<{ rowid: number; seq: number; content: string }>;

    // Original rowid must remain untouched (proves true append, not delete+reinsert).
    expect(allRows).toHaveLength(2);
    expect(allRows[0]!.rowid).toBe(firstRow.rowid);
    expect(allRows[1]!.seq).toBe(2);
    expect(allRows[1]!.content).toBe("Second turn reply");

    const metas = listAllSessionMetas(second.db!, scope);
    expect(metas[0]!.name).toBe("Renamed Live");
    expect(metas[0]!.messageCount).toBe(2);

    // Third sync with no changes skips immediately.
    const third = await syncIndex(scope);
    expect(third.scanned).toBe(0);
    expect(third.updated).toBe(0);
  });

  it("detects in-place overwrites even when file grows and rebuilds cleanly", async () => {
    const file = await temp.write(
      "session-a.jsonl",
      sessionFile([header("session-a", temp.path), userLine("Initial text")]),
      1_700_000_000_000,
    );

    await syncIndex(scope);

    // Overwrite in place with longer content (same inode, larger size, different prefix).
    await temp.write(
      "session-a.jsonl",
      sessionFile([
        header("session-a", temp.path),
        userLine("Completely replaced initial prompt with brand new keywords"),
      ]),
      1_700_000_005_000,
    );

    const res = await syncIndex(scope);
    expect(res.updated).toBe(1);

    const rows = res
      .db!.prepare("SELECT content FROM messages WHERE session_path = ?")
      .all(file) as Array<{ content: string }>;
    expect(rows.map((r) => r.content)).toEqual([
      "Completely replaced initial prompt with brand new keywords",
    ]);

    // Delete file and verify indexed rowid cleanup.
    await rm(file);
    const afterDelete = await syncIndex(scope);
    expect(afterDelete.deleted).toBe(1);
    expect(listAllSessionMetas(afterDelete.db!, scope)).toEqual([]);
  });

  it("blocks write/multi-statement SQL and isolates sessions_query by cwd when filterByCwd is true", async () => {
    await temp.write(
      "mine.jsonl",
      sessionFile([header("mine", "/project-a/"), userLine("Secret A")]),
    );
    await temp.write(
      "other.jsonl",
      sessionFile([header("other", "/project-b"), userLine("Secret B")]),
    );

    const scopedA: SessionScope = {
      cwd: "/project-a",
      sessionDir: temp.path,
      filterByCwd: true,
    };
    await syncIndex(scopedA);

    // Scoped read sees only project-a.
    const queryA = executeReadOnlySql(
      scopedA,
      "SELECT id, title FROM sessions ORDER BY id ASC",
    );
    expect(queryA.rows).toEqual([{ id: "mine", title: "Secret A" }]);

    const msgQueryA = executeReadOnlySql(
      scopedA,
      "SELECT session_id, content FROM messages",
    );
    expect(msgQueryA.rows).toEqual([
      { session_id: "mine", content: "Secret A" },
    ]);

    // Attempting to bypass shadowing via main. is rejected.
    expect(() =>
      executeReadOnlySql(scopedA, "SELECT * FROM main.sessions"),
    ).toThrow(/main\./);
    for (const name of [
      '"main"',
      "[main]",
      "`main`",
      "'main'",
      "MAIN",
      "main /* c */ ",
      "\uFEFFmain",
    ]) {
      expect(
        () => executeReadOnlySql(scopedA, `SELECT * FROM ${name}.sessions`),
        name,
      ).toThrow(/main\./);
    }
    // A quote inside a bracketed name must not hide the rest of the statement.
    expect(() =>
      executeReadOnlySql(
        scopedA,
        "SELECT 1 AS [a'], id FROM main.sessions --'",
      ),
    ).toThrow(/main\./);

    // Tables covering every project reveal nothing about the others.
    for (const table of ["sqlite_sequence", '"sqlite_sequence"', "dbstat"]) {
      expect(
        () => executeReadOnlySql(scopedA, `SELECT * FROM ${table}`),
        table,
      ).toThrow(/not permitted/);
    }
    for (const table of ["conversation_fts", "tools_fts_docsize"]) {
      expect(
        executeReadOnlySql(scopedA, `SELECT COUNT(*) AS n FROM ${table}`).rows,
        table,
      ).toEqual([{ n: 0 }]);
    }
    expect(() =>
      executeReadOnlySql(
        scopedA,
        "SELECT rowid FROM conversation_fts WHERE tokens MATCH 'secret'",
      ),
    ).toThrow();

    // Text that only mentions these names is still searchable.
    expect(
      executeReadOnlySql(
        scopedA,
        "SELECT COUNT(*) AS n FROM messages WHERE content LIKE '%main.sessions; PRAGMA%'",
      ).rows,
    ).toEqual([{ n: 0 }]);

    // Writes and multi-statement queries are rejected.
    expect(() => validateReadOnlySql("DELETE FROM sessions", false)).toThrow();
    expect(() =>
      validateReadOnlySql("SELECT 1; DROP TABLE sessions", false),
    ).toThrow();
    expect(() => validateReadOnlySql("PRAGMA user_version", false)).toThrow();

    // Unscoped read sees both sessions and respects row limits.
    const unscoped = executeReadOnlySql(
      scope,
      "SELECT id FROM sessions ORDER BY id ASC",
      { limit: 1 },
    );
    expect(unscoped.rowCount).toBe(1);
    expect(unscoped.truncated).toBe(true);

    closeSessionDatabase(temp.path);
  });

  it("isolates conversation_fts from tools_fts and deduplicates concurrent syncIndex calls", async () => {
    await temp.write(
      "split.jsonl",
      sessionFile([
        header("split", temp.path),
        userLine("hello conversation"),
        toolCallOnlyLine("ls tool_only_token"),
        toolResultLine("output tool_only_token"),
      ]),
    );

    const abortOne = new AbortController();
    const [r1, r2, r3] = await Promise.all([
      syncIndex(scope),
      syncIndex(scope),
      syncIndex(scope, { signal: abortOne.signal }),
    ]);

    // All concurrent callers receive the shared synced db without lock errors.
    expect(r1.db).toBeDefined();
    expect(r2.db).toBe(r1.db);
    expect(r3.db).toBe(r1.db);
    expect(r1.updated).toBe(1);
    expect(r2.updated).toBe(1);

    const convRows = r1
      .db!.prepare(
        "SELECT rowid FROM conversation_fts WHERE tokens MATCH '\"tool\"'",
      )
      .all();
    const toolRows = r1
      .db!.prepare("SELECT rowid FROM tools_fts WHERE tokens MATCH '\"tool\"'")
      .all();
    expect(convRows).toHaveLength(0);
    expect(toolRows).toHaveLength(2);
  });

  it("indexes multi-batch cold sessions accurately through the bounded concurrent pipeline", async () => {
    for (let i = 0; i < 15; i++) {
      const id = `batch-${String(i).padStart(2, "0")}`;
      await temp.write(
        `2026-05-${String(i + 1).padStart(2, "0")}_${id}.jsonl`,
        sessionFile([
          header(
            id,
            temp.path,
            `2026-05-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
          ),
          userLine(`Session prompt number ${i}`),
        ]),
      );
    }

    const res = await syncIndex(scope);
    expect(res.updated).toBe(15);
    expect(listAllSessionMetas(res.db!, scope)).toHaveLength(15);
  });
});
