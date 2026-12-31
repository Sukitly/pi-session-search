import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { syncIndex } from "./indexer";
import {
  formatSnippetItem,
  formatSummaryPreview,
  listSessionsFromDb,
  parseQuery,
  querySessionsSql,
  readSessionWindow,
  searchSessions,
} from "./search";
import { scopeFromExtensionContext } from "./sessions";
import {
  type SessionMatchItem,
  type SessionMessageMatch,
  SessionsListParamsSchema,
  type SessionsListResult,
  SessionsListResultSchema,
  SessionsQueryParamsSchema,
  type SessionsQueryResult,
  SessionsQueryResultSchema,
  SessionsReadParamsSchema,
  type SessionsReadResult,
  SessionsReadResultSchema,
  SessionsSearchParamsSchema,
  type SessionsSearchResult,
  SessionsSearchResultSchema,
} from "./types";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function formatListMarkdown(result: SessionsListResult): string {
  if (result.returned === 0) {
    return "No sessions found in current project scope.";
  }

  const lines: string[] = [
    `Showing ${result.returned} of ${result.totalSessions} session(s) (offset ${result.offset}${result.hasMore ? ", more available" : ""}):`,
    "",
  ];

  for (const s of result.sessions) {
    const namePart = s.name ? ` [${s.name}]` : "";
    lines.push(`- **${s.title}**${namePart}`);
    lines.push(
      `  ID: \`${s.id}\` | Modified: ${s.modifiedAt.slice(0, 19).replace("T", " ")}Z | Messages: ${s.messageCount} | Path: \`${s.path}\``,
    );
    if (s.parentSession) {
      lines.push(`  Parent: \`${s.parentSession}\``);
    }
    if (s.summaryPreview) {
      lines.push(`  Summary: ${s.summaryPreview}`);
    }
  }

  return lines.join("\n").trim();
}

function formatSearchMarkdown(result: SessionsSearchResult): string {
  if (result.totalSessions === 0) {
    return "No matching sessions found.";
  }

  const lines: string[] = [
    `Found ${result.totalHits} hit(s) across ${result.totalSessions} session(s)${result.truncated ? " (more sessions omitted by limit)" : ""}:`,
    "",
  ];

  for (const session of result.sessions) {
    const namePart = session.name ? ` [${session.name}]` : "";
    const capPart = session.capped ? "+" : "";
    lines.push(`### ${session.title}${namePart}`);
    lines.push(
      `- ID: \`${session.id}\` | Modified: ${session.modifiedAt.slice(0, 10)} | Hits: ${session.hitCount}${capPart} | Path: \`${session.path}\``,
    );
    if (session.parentSession) {
      lines.push(`- Parent: \`${session.parentSession}\``);
    }
    if (session.summaryPreview) {
      lines.push(`- Summary: ${session.summaryPreview}`);
    }

    for (const m of session.matches) {
      const ts = m.timestamp.slice(0, 19).replace("T", " ");
      lines.push(
        `  - \`#${m.seq}\` \`[${m.role}]\` (\`${m.entryId}\`, ${ts}Z, ${m.hitCount} hit${m.hitCount === 1 ? "" : "s"}):`,
      );
      if (m.fullText !== undefined) {
        lines.push("    ```text");
        for (const textLine of m.fullText.split("\n")) {
          lines.push(`    ${textLine}`);
        }
        lines.push("    ```");
      } else {
        for (const snip of m.snippets) {
          lines.push(`    - ${snip.text}`);
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

function formatReadMarkdown(result: SessionsReadResult): string {
  const s = result.session;
  const namePart = s.name ? ` [${s.name}]` : "";
  const rangeStr =
    result.fromSeq !== undefined && result.toSeq !== undefined
      ? `seq ${result.fromSeq}..${result.toSeq}`
      : "empty";

  const lines: string[] = [
    `### ${s.title}${namePart}`,
    `- ID: \`${s.id}\` | Path: \`${s.path}\` | Window: ${rangeStr} (${result.returned}/${result.totalMessages} filtered messages)`,
    `- Navigation: hasMoreBefore=${result.hasMoreBefore}, hasMoreAfter=${result.hasMoreAfter}`,
  ];
  if (s.parentSession) {
    lines.push(`- Parent: \`${s.parentSession}\``);
  }
  lines.push("");

  for (const m of result.messages) {
    const ts = m.timestamp.slice(0, 19).replace("T", " ");
    const parentPart = m.parentId ? ` parent=${m.parentId}` : "";
    const truncPart = m.truncated ? " [truncated]" : "";
    lines.push(
      `#### #${m.seq} [${m.role}] (${m.entryId}${parentPart}, ${ts}Z)${truncPart}`,
    );
    lines.push(m.text);
    lines.push("");
  }

  return lines.join("\n").trim();
}

function formatQueryMarkdown(result: SessionsQueryResult): string {
  if (result.rowCount === 0) {
    return "Query returned 0 rows.";
  }

  const escapeCell = (val: string | number | boolean | null): string => {
    if (val === null) return "NULL";
    return String(val).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  };

  const lines: string[] = [
    `Returned ${result.rowCount} row(s)${result.truncated ? " (truncated by limit)" : ""}:`,
    "",
    `| ${result.columns.join(" | ")} |`,
    `| ${result.columns.map(() => "---").join(" | ")} |`,
  ];

  for (const row of result.rows) {
    const cells = result.columns.map((col) => escapeCell(row[col] ?? null));
    lines.push(`| ${cells.join(" | ")} |`);
  }

  return lines.join("\n");
}

export const sessionsListTool = defineTool({
  name: "sessions_list",
  label: "List Sessions",
  description:
    "List past pi sessions in the current project scope, ordered by most recent activity, with optional date bounds (since/until), pagination (limit/offset), parentSession lineage, and compaction summary previews.",
  promptSnippet:
    "List past sessions in the current project with IDs, titles, compaction summaries, timestamps, and message counts",
  parameters: SessionsListParamsSchema,
  outputSchema: SessionsListResultSchema,
  annotations: READ_ONLY_ANNOTATIONS,
  executionMode: "parallel",
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const scope = scopeFromExtensionContext(ctx);
    const { db } = await syncIndex(scope, { signal });

    const result: SessionsListResult = db
      ? listSessionsFromDb(db, scope, params)
      : {
          totalSessions: 0,
          returned: 0,
          offset: params.offset ?? 0,
          hasMore: false,
          sessions: [],
        };

    return {
      content: [{ type: "text", text: formatListMarkdown(result) }],
      details: result,
      structuredContent: result,
    };
  },
});

export const sessionsSearchTool = defineTool({
  name: "sessions_search",
  label: "Search Sessions",
  description:
    "Search past pi session transcripts in the current project using SQLite FTS5 BM25 ranking (or ripgrep regex with 're:<pattern>'). Supports smart case, CamelCase sub-word matching, cross-turn multi-word fallback, compaction/branch summaries, and optional tool trajectories.",
  promptSnippet:
    "Search past sessions with SQLite FTS5 BM25 or 're:' regex; follow up with sessions_read to inspect surrounding turns",
  promptGuidelines: [
    "After a context compaction, earlier details of the current session are missing from context but still stored. When you need one (an exact decision, command, error, or file detail), do not guess from the summary: call sessions_search with sessionId set to the current session ID ($PI_SESSION_ID in bash), then sessions_read.",
    "When retrieving past session context, use sessions_search to locate relevant seq/entryId hits, then call sessions_read (aroundEntryId or fromSeq/toSeq) to read surrounding verbatim turns instead of guessing from snippets.",
    "Set includeTools: true on sessions_search or sessions_read when looking for past commands, SQL queries, stack traces, or tool outputs.",
  ],
  parameters: SessionsSearchParamsSchema,
  outputSchema: SessionsSearchResultSchema,
  annotations: READ_ONLY_ANNOTATIONS,
  executionMode: "parallel",
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const scope = scopeFromExtensionContext(ctx);
    const { db } = await syncIndex(scope, { signal });

    if (!db) {
      const empty: SessionsSearchResult = {
        totalSessions: 0,
        totalHits: 0,
        truncated: false,
        sessions: [],
      };
      return {
        content: [{ type: "text", text: formatSearchMarkdown(empty) }],
        details: empty,
        structuredContent: empty,
      };
    }

    const parsedQuery = parseQuery(params.query);
    const limit = params.limit ?? 10;
    const maxMatches = params.maxMatchesPerSession ?? 5;
    const snippetContext = params.snippetContext ?? 120;
    const includeFullText = params.includeFullText ?? false;
    const excludeSessionPath = params.excludeCurrentSession
      ? ctx.sessionManager?.getSessionFile?.()
      : undefined;

    const searchOutcome = await searchSessions(db, scope, {
      query: parsedQuery,
      sessionId: params.sessionId,
      excludeSessionPath,
      role: params.role ?? "all",
      includeTools: params.includeTools ?? false,
      since: params.since,
      until: params.until,
      limit,
      maxMatchesPerSession: maxMatches,
      prefixLastToken: false,
      signal,
    });

    let totalHits = 0;
    const sessions: SessionMatchItem[] = searchOutcome.matches.map((item) => {
      totalHits += item.hitCount;
      const matches: SessionMessageMatch[] = item.matches.map((dm) => {
        const snippets = dm.ranges
          .slice(0, 3)
          .map((range) =>
            formatSnippetItem(dm.message.text, range, snippetContext),
          );
        const matchItem: SessionMessageMatch = {
          seq: dm.message.seq,
          entryId: dm.message.entryId,
          parentId: dm.message.parentId,
          role: dm.message.role,
          timestamp: new Date(dm.message.timestamp).toISOString(),
          hitCount: dm.hitCount,
          snippets,
        };
        if (includeFullText) {
          matchItem.fullText = dm.message.text;
        }
        return matchItem;
      });

      return {
        id: item.session.id,
        name: item.session.name,
        title: item.session.title,
        path: item.session.path,
        parentSession: item.session.parentSession,
        summaryPreview: formatSummaryPreview(item.session.summary),
        modifiedAt: new Date(item.session.modified).toISOString(),
        messageCount: item.session.messageCount,
        hitCount: item.hitCount,
        capped: item.capped,
        matches,
      };
    });

    const result: SessionsSearchResult = {
      totalSessions: sessions.length,
      totalHits,
      truncated: searchOutcome.truncated,
      sessions,
    };

    return {
      content: [{ type: "text", text: formatSearchMarkdown(result) }],
      details: result,
      structuredContent: result,
    };
  },
});

export const sessionsReadTool = defineTool({
  name: "sessions_read",
  label: "Read Session Window",
  description:
    "Read a verbatim window of messages from a specific session by seq range (fromSeq/toSeq) or centered on a specific entryId (aroundEntryId + before/after). Supports role filtering, includeTools, and branchOnly tree traversal.",
  promptSnippet:
    "Read verbatim message windows from a session by seq range or around an entryId",
  parameters: SessionsReadParamsSchema,
  outputSchema: SessionsReadResultSchema,
  annotations: READ_ONLY_ANNOTATIONS,
  executionMode: "parallel",
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const scope = scopeFromExtensionContext(ctx);
    const { db } = await syncIndex(scope, { signal });

    if (!db) {
      throw new Error(`Session not found: '${params.sessionId}'`);
    }

    const result = await readSessionWindow(db, scope, params);
    return {
      content: [{ type: "text", text: formatReadMarkdown(result) }],
      details: result,
      structuredContent: result,
    };
  },
});

export const sessionsQueryTool = defineTool({
  name: "sessions_query",
  label: "Query Sessions SQL",
  description:
    "Run a read-only SQLite query (SELECT / WITH / EXPLAIN) against the current project's 'sessions' and 'messages' tables for structured filtering, aggregations, timeline slices, or custom lookups.",
  promptSnippet:
    "Run read-only SQL queries against the current project's sessions and messages SQLite index",
  parameters: SessionsQueryParamsSchema,
  outputSchema: SessionsQueryResultSchema,
  annotations: READ_ONLY_ANNOTATIONS,
  executionMode: "parallel",
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const scope = scopeFromExtensionContext(ctx);
    await syncIndex(scope, { signal });
    const result = querySessionsSql(scope, params);
    return {
      content: [{ type: "text", text: formatQueryMarkdown(result) }],
      details: result,
      structuredContent: result,
    };
  },
});

export function registerSessionTools(pi: ExtensionAPI): void {
  pi.registerTool(sessionsListTool);
  pi.registerTool(sessionsSearchTool);
  pi.registerTool(sessionsReadTool);
  pi.registerTool(sessionsQueryTool);
}
