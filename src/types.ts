import { type Static, Type } from "typebox";

export type ConversationRole = "user" | "assistant" | "summary";
export type ToolRole = "tool_call" | "tool_result";
export type MessageRole = ConversationRole | ToolRole;
export type RoleFilter = "all" | MessageRole;

export interface SessionScope {
  cwd: string;
  sessionDir: string;
  /** True when using a custom session directory shared across projects. */
  filterByCwd: boolean;
}

export interface SessionMeta {
  path: string;
  id: string;
  cwd: string;
  /** Latest display name from session_info, if set and non-empty. */
  name?: string;
  /** First non-empty user message text (bounded), or "(no messages)". */
  title: string;
  /** Parent session path from /fork or /clone header, if present. */
  parentSession?: string;
  /** Latest compaction summary text (L1 session-level scent), if present. */
  summary?: string;
  /** Session creation timestamp in Unix ms. */
  createdAt: number;
  /** Last user/assistant activity timestamp in Unix ms (fallback: createdAt -> file mtime). */
  modified: number;
  /** Count of indexed user + assistant messages in this session. */
  messageCount: number;
}

export interface SessionMessage {
  seq: number;
  entryId: string;
  parentId?: string;
  role: MessageRole;
  timestamp: number;
  text: string;
}

export type MatchRange = readonly [start: number, end: number];

export interface DocumentMatch {
  message: SessionMessage;
  ranges: MatchRange[];
  /** Total untruncated occurrences inside this message. */
  hitCount: number;
}

export interface SessionMatch {
  session: SessionMeta;
  matches: DocumentMatch[];
  /** Total untruncated occurrences across returned matched messages. */
  hitCount: number;
  /** True when per-session scan/message cap truncated additional matches. */
  capped: boolean;
}

export interface Snippet {
  before: string;
  match: string;
  after: string;
  clippedStart: boolean;
  clippedEnd: boolean;
}

// ---------------------------------------------------------------------------
// Shared TypeBox Schemas for Pi 1.8.0 Agent Tools
// ---------------------------------------------------------------------------

export const MessageRoleSchema = Type.Union([
  Type.Literal("user"),
  Type.Literal("assistant"),
  Type.Literal("summary"),
  Type.Literal("tool_call"),
  Type.Literal("tool_result"),
]);

export const RoleFilterSchema = Type.Union([
  Type.Literal("all"),
  Type.Literal("user"),
  Type.Literal("assistant"),
  Type.Literal("summary"),
  Type.Literal("tool_call"),
  Type.Literal("tool_result"),
]);

export const SnippetItemSchema = Type.Object({
  text: Type.String({
    description:
      "Contextual snippet with the matched substring wrapped in brackets '[...]'.",
  }),
  matchText: Type.String({
    description: "Exact matched substring.",
  }),
});
export type SnippetItem = Static<typeof SnippetItemSchema>;

// 1. sessions_list
export const SessionsListParamsSchema = Type.Object({
  limit: Type.Optional(
    Type.Integer({
      description: "Maximum sessions to return. Defaults to 20 (max 100).",
      default: 20,
      minimum: 1,
      maximum: 100,
    }),
  ),
  offset: Type.Optional(
    Type.Integer({
      description: "Number of most recent sessions to skip. Defaults to 0.",
      default: 0,
      minimum: 0,
    }),
  ),
  since: Type.Optional(
    Type.String({
      description:
        "Include sessions modified at or after this ISO date/timestamp (e.g. '2026-05-01').",
    }),
  ),
  until: Type.Optional(
    Type.String({
      description:
        "Include sessions modified at or before this ISO date/timestamp (e.g. '2026-05-31').",
    }),
  ),
});
export type SessionsListParams = Static<typeof SessionsListParamsSchema>;

export const SessionSummaryItemSchema = Type.Object({
  id: Type.String(),
  name: Type.Optional(Type.String()),
  title: Type.String(),
  path: Type.String(),
  parentSession: Type.Optional(Type.String()),
  summaryPreview: Type.Optional(Type.String()),
  createdAt: Type.String(),
  modifiedAt: Type.String(),
  messageCount: Type.Integer(),
});
export type SessionSummaryItem = Static<typeof SessionSummaryItemSchema>;

export const SessionsListResultSchema = Type.Object({
  totalSessions: Type.Integer(),
  returned: Type.Integer(),
  offset: Type.Integer(),
  hasMore: Type.Boolean(),
  sessions: Type.Array(SessionSummaryItemSchema),
});
export type SessionsListResult = Static<typeof SessionsListResultSchema>;

// 2. sessions_search
export const SessionsSearchParamsSchema = Type.Object({
  query: Type.String({
    description:
      "Search query: keywords/phrases (SQLite FTS5 BM25) or regex prefixed with 're:' (e.g. 're:D[0-9]+'). Smart case: uppercase letters enable case-sensitive matching. Multi-word queries match single messages first, then fall back to cross-turn matches within the same session.",
    minLength: 1,
  }),
  sessionId: Type.Optional(
    Type.String({
      description:
        "Optional session ID or path substring to restrict the search to matching sessions.",
    }),
  ),
  excludeCurrentSession: Type.Optional(
    Type.Boolean({
      description:
        "Exclude the currently active session file from search results. Defaults to false.",
      default: false,
    }),
  ),
  role: Type.Optional(RoleFilterSchema),
  includeTools: Type.Optional(
    Type.Boolean({
      description:
        "Include tool_call and tool_result messages in search. Defaults to false (user, assistant, and compaction/branch summaries only). Automatically enabled when role is 'tool_call' or 'tool_result'.",
      default: false,
    }),
  ),
  since: Type.Optional(
    Type.String({
      description:
        "Only match messages at or after this ISO date/timestamp (e.g. '2026-05-01').",
    }),
  ),
  until: Type.Optional(
    Type.String({
      description:
        "Only match messages at or before this ISO date/timestamp (e.g. '2026-05-31').",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      description: "Maximum sessions to return. Defaults to 10 (max 50).",
      default: 10,
      minimum: 1,
      maximum: 50,
    }),
  ),
  maxMatchesPerSession: Type.Optional(
    Type.Integer({
      description:
        "Maximum matched messages to return per session. Defaults to 5 (max 20).",
      default: 5,
      minimum: 1,
      maximum: 20,
    }),
  ),
  snippetContext: Type.Optional(
    Type.Integer({
      description:
        "Characters of surrounding context before and after each match. Defaults to 120.",
      default: 120,
      minimum: 20,
      maximum: 500,
    }),
  ),
  includeFullText: Type.Optional(
    Type.Boolean({
      description:
        "Include complete message text in results alongside snippets. Defaults to false.",
      default: false,
    }),
  ),
});
export type SessionsSearchParams = Static<typeof SessionsSearchParamsSchema>;

export const SessionMessageMatchSchema = Type.Object({
  seq: Type.Integer({
    description: "1-based sequential message index within the session.",
  }),
  entryId: Type.String({
    description:
      "JSONL entry ID (can be passed to sessions_read aroundEntryId).",
  }),
  parentId: Type.Optional(Type.String()),
  role: MessageRoleSchema,
  timestamp: Type.String(),
  hitCount: Type.Integer(),
  snippets: Type.Array(SnippetItemSchema),
  fullText: Type.Optional(Type.String()),
});
export type SessionMessageMatch = Static<typeof SessionMessageMatchSchema>;

export const SessionMatchItemSchema = Type.Object({
  id: Type.String(),
  name: Type.Optional(Type.String()),
  title: Type.String(),
  path: Type.String(),
  parentSession: Type.Optional(Type.String()),
  summaryPreview: Type.Optional(Type.String()),
  modifiedAt: Type.String(),
  messageCount: Type.Integer(),
  hitCount: Type.Integer(),
  capped: Type.Boolean(),
  matches: Type.Array(SessionMessageMatchSchema),
});
export type SessionMatchItem = Static<typeof SessionMatchItemSchema>;

export const SessionsSearchResultSchema = Type.Object({
  totalSessions: Type.Integer(),
  totalHits: Type.Integer(),
  truncated: Type.Boolean(),
  sessions: Type.Array(SessionMatchItemSchema),
});
export type SessionsSearchResult = Static<typeof SessionsSearchResultSchema>;

// 3. sessions_read
export const SessionsReadParamsSchema = Type.Object({
  sessionId: Type.String({
    description: "Session UUID or unique path substring.",
    minLength: 1,
  }),
  fromSeq: Type.Optional(
    Type.Integer({
      description:
        "1-based inclusive starting seq. Ignored when aroundEntryId is provided.",
      minimum: 1,
    }),
  ),
  toSeq: Type.Optional(
    Type.Integer({
      description:
        "1-based inclusive ending seq. Ignored when aroundEntryId is provided.",
      minimum: 1,
    }),
  ),
  aroundEntryId: Type.Optional(
    Type.String({
      description:
        "Center the read window around the message with this entryId.",
    }),
  ),
  before: Type.Optional(
    Type.Integer({
      description:
        "Number of messages before aroundEntryId to include. Defaults to 3 (max 50).",
      default: 3,
      minimum: 0,
      maximum: 50,
    }),
  ),
  after: Type.Optional(
    Type.Integer({
      description:
        "Number of messages after aroundEntryId to include. Defaults to 5 (max 50).",
      default: 5,
      minimum: 0,
      maximum: 50,
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      description:
        "Maximum messages to return when toSeq is not set. Defaults to 20 (max 100).",
      default: 20,
      minimum: 1,
      maximum: 100,
    }),
  ),
  role: Type.Optional(RoleFilterSchema),
  includeTools: Type.Optional(
    Type.Boolean({
      description:
        "Include tool_call and tool_result messages. Defaults to false.",
      default: false,
    }),
  ),
  branchOnly: Type.Optional(
    Type.Boolean({
      description:
        "When true, follows parentId pointers along the active branch (or the branch containing aroundEntryId) to exclude abandoned /tree branches. Defaults to false.",
      default: false,
    }),
  ),
  maxCharsPerMessage: Type.Optional(
    Type.Integer({
      description:
        "Truncate individual message text beyond this character count. Defaults to 8000 (max 50000).",
      default: 8000,
      minimum: 100,
      maximum: 50000,
    }),
  ),
});
export type SessionsReadParams = Static<typeof SessionsReadParamsSchema>;

export const SessionReadMessageSchema = Type.Object({
  seq: Type.Integer(),
  entryId: Type.String(),
  parentId: Type.Optional(Type.String()),
  role: MessageRoleSchema,
  timestamp: Type.String(),
  text: Type.String(),
  truncated: Type.Boolean(),
});
export type SessionReadMessage = Static<typeof SessionReadMessageSchema>;

export const SessionsReadResultSchema = Type.Object({
  session: SessionSummaryItemSchema,
  totalMessages: Type.Integer(),
  returned: Type.Integer(),
  fromSeq: Type.Optional(Type.Integer()),
  toSeq: Type.Optional(Type.Integer()),
  hasMoreBefore: Type.Boolean(),
  hasMoreAfter: Type.Boolean(),
  messages: Type.Array(SessionReadMessageSchema),
});
export type SessionsReadResult = Static<typeof SessionsReadResultSchema>;

// 4. sessions_query
export const SessionsQueryParamsSchema = Type.Object({
  sql: Type.String({
    description:
      "Read-only SQLite query (SELECT / WITH / EXPLAIN) against 'sessions' and 'messages' tables. Columns — sessions(path, id, cwd, name, title, parent_session, summary, created_at, modified_at, message_count); messages(rowid, session_path, session_id, seq, entry_id, parent_id, role, timestamp, content).",
    minLength: 1,
  }),
  limit: Type.Optional(
    Type.Integer({
      description: "Maximum rows to return. Defaults to 100 (max 500).",
      default: 100,
      minimum: 1,
      maximum: 500,
    }),
  ),
  maxCellChars: Type.Optional(
    Type.Integer({
      description:
        "Truncate string column values longer than this count. Defaults to 4000 (max 20000).",
      default: 4000,
      minimum: 100,
      maximum: 20000,
    }),
  ),
});
export type SessionsQueryParams = Static<typeof SessionsQueryParamsSchema>;

export const SessionsQueryResultSchema = Type.Object({
  columns: Type.Array(Type.String()),
  rowCount: Type.Integer(),
  truncated: Type.Boolean(),
  rows: Type.Array(
    Type.Record(
      Type.String(),
      Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]),
    ),
  ),
});
export type SessionsQueryResult = Static<typeof SessionsQueryResultSchema>;
