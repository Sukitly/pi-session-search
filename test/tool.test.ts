import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  sessionsListTool,
  sessionsQueryTool,
  sessionsReadTool,
  sessionsSearchTool,
} from "../src/tool";
import type {
  SessionsListResult,
  SessionsQueryResult,
  SessionsReadResult,
  SessionsSearchResult,
} from "../src/types";
import {
  assistantLine,
  hasRipgrep,
  header,
  makeTempDir,
  sessionFile,
  type TempDir,
  toolCallOnlyLine,
  toolResultLine,
  userLine,
} from "./fixtures";

describe("Pi 1.8.0 agent session tools", () => {
  let temp: TempDir;
  let mockCtx: ExtensionToolContext;

  beforeEach(async () => {
    temp = await makeTempDir();
    mockCtx = {
      cwd: temp.path,
      sessionManager: {
        getSessionDir: () => temp.path,
        getCwd: () => temp.path,
      },
    } as unknown as ExtensionToolContext;

    await temp.write(
      "session-1.jsonl",
      sessionFile([
        header("session-1", temp.path, "2026-05-01T00:00:00.000Z"),
        userLine(
          "Debugging SQLite FTS5 indexes in production",
          "2026-05-01T00:01:00.000Z",
          { id: "e1", parentId: null },
        ),
        assistantLine(
          "FTS5 supports bm25 ranking and Error code D1234 means timeout.",
          [],
          "2026-05-01T00:02:00.000Z",
          { id: "e2", parentId: "e1" },
        ),
        toolCallOnlyLine(
          "sqlite3 app.db '.schema'",
          "2026-05-01T00:03:00.000Z",
          {
            id: "e3",
            parentId: "e2",
          },
        ),
        toolResultLine(
          "CREATE TABLE items_g2 (prc_v2 INT)",
          "2026-05-01T00:04:00.000Z",
          {
            id: "e4",
            parentId: "e3",
          },
        ),
        userLine(
          "Thanks, prc_v2 fixed the migration!",
          "2026-05-01T00:05:00.000Z",
          {
            id: "e5",
            parentId: "e4",
          },
        ),
      ]),
    );

    // Session belonging to another project in the same custom session dir
    await temp.write(
      "other-project.jsonl",
      sessionFile([
        header("other-1", "/some/other/project", "2026-05-02T00:00:00.000Z"),
        userLine(
          "SQLite FTS5 secret from another project",
          "2026-05-02T00:01:00.000Z",
        ),
      ]),
    );
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it("exposes read-only annotations, parallel execution mode, and outputSchema on all 4 tools", () => {
    for (const tool of [
      sessionsListTool,
      sessionsSearchTool,
      sessionsReadTool,
      sessionsQueryTool,
    ]) {
      expect(tool.outputSchema).toBeDefined();
      expect(tool.executionMode).toBe("parallel");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("sessions_list lists current-project sessions only and supports pagination", async () => {
    const res = await sessionsListTool.execute(
      "c1",
      { limit: 10 },
      undefined,
      undefined,
      mockCtx,
    );
    const data = res.structuredContent as SessionsListResult;
    expect(data.totalSessions).toBe(1);
    expect(data.sessions[0]!.id).toBe("session-1");
    expect(data.sessions[0]!.messageCount).toBe(3);

    const text = res.content[0]!;
    expect(text.type).toBe("text");
    if (text.type === "text") {
      expect(text.text).toContain("session-1");
      expect(text.text).not.toContain("other-1");
    }
  });

  it("sessions_search renders seq, entryId, path, and fullText in markdown when includeFullText is true", async () => {
    const res = await sessionsSearchTool.execute(
      "c2",
      { query: "SQLite FTS5", includeFullText: true },
      undefined,
      undefined,
      mockCtx,
    );
    const data = res.structuredContent as SessionsSearchResult;
    expect(data.totalSessions).toBe(1);
    expect(data.sessions[0]!.id).toBe("session-1");
    expect(data.sessions[0]!.matches[0]!.seq).toBe(1);
    expect(data.sessions[0]!.matches[0]!.entryId).toBe("e1");
    expect(data.sessions[0]!.matches[0]!.fullText).toBe(
      "Debugging SQLite FTS5 indexes in production",
    );

    const text = res.content[0]!;
    expect(text.type).toBe("text");
    if (text.type === "text") {
      expect(text.text).toContain("#1");
      expect(text.text).toContain("e1");
      expect(text.text).toContain("session-1.jsonl");
      expect(text.text).toContain(
        "Debugging SQLite FTS5 indexes in production",
      );
    }
  });

  it("sessions_read reads verbatim windows around entryId and includes tools when requested", async () => {
    const res = await sessionsReadTool.execute(
      "c3",
      {
        sessionId: "session-1",
        aroundEntryId: "e2",
        before: 1,
        after: 1,
        includeTools: true,
      },
      undefined,
      undefined,
      mockCtx,
    );
    const data = res.structuredContent as SessionsReadResult;
    expect(data.messages.map((m) => [m.seq, m.entryId, m.role])).toEqual([
      [1, "e1", "user"],
      [2, "e2", "assistant"],
      [3, "e3", "tool_call"],
    ]);
    expect(data.hasMoreBefore).toBe(false);
    expect(data.hasMoreAfter).toBe(true);
  });

  it("sessions_query executes scoped read-only SQL", async () => {
    const res = await sessionsQueryTool.execute(
      "c4",
      {
        sql: "SELECT role, COUNT(*) AS cnt FROM messages GROUP BY role ORDER BY role",
      },
      undefined,
      undefined,
      mockCtx,
    );
    const data = res.structuredContent as SessionsQueryResult;
    expect(data.rows).toEqual([
      { role: "assistant", cnt: 1 },
      { role: "tool_call", cnt: 1 },
      { role: "tool_result", cnt: 1 },
      { role: "user", cnt: 2 },
    ]);
  });

  it.skipIf(!hasRipgrep())(
    "sessions_search supports re: regex with role filter",
    async () => {
      const res = await sessionsSearchTool.execute(
        "c5",
        { query: "re:D[0-9]+", role: "assistant" },
        undefined,
        undefined,
        mockCtx,
      );
      const data = res.structuredContent as SessionsSearchResult;
      expect(data.totalSessions).toBe(1);
      expect(data.sessions[0]!.matches[0]!.snippets[0]!.matchText).toBe(
        "D1234",
      );
    },
  );
});
