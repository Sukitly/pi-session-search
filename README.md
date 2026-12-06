# pi-session-search

Full-text session search, verbatim window reading, read-only SQL querying, and interactive resume for **Pi** (v1.8.0+), backed by SQLite FTS5 with Okapi BM25 ranking and append-only byte-offset incremental indexing.

Provides both:

1. **`/rs` Command**: Interactive TUI picker for humans to search current-project session transcripts as you type and resume the selected session.
2. **Agent Tools**: Four composable read-only tools (`sessions_list`, `sessions_search`, `sessions_read`, `sessions_query`) with TypeBox `outputSchema`, `structuredContent` for codemode, and parallel execution mode.

---

## Features

- **True Okapi BM25 Ranking**: Frequency-preserving, order-preserving tokenization into separate SQLite FTS5 tables (`conversation_fts` for `user`/`assistant`/`summary`, `tools_fts` for `tool_call`/`tool_result`, both `content='', contentless_delete=1`) so tool outputs never dilute conversation IDF weights.
- **L1 Session Scent**: Automatically indexes Pi `compaction` and `branch_summary` entries (`role: "summary"`) and exposes latest compaction `summaryPreview` plus `parentSession` (`/fork`, `/clone`) lineage on `sessions_list` and `sessions_search`.
- **Exact CJK + Code + Cross-Turn Matching**: Ordered CJK bi-grams with trailing-character coverage, CamelCase sub-word splitting (`effect` matches `useEffect`), exact smart-case and punctuation post-verification, and cross-turn multi-word intersection fallback within the same session.
- **Append-Only Byte-Offset Indexing**: Tracks `indexed_offset`, inode, and tail fingerprint with per-directory single-flight deduplication so parallel tool calls share one sync pass and active sessions append only newly written bytes.
- **Zero External Runtime Dependencies**: Uses Node 22.5+ built-in `node:sqlite`. Optional `rg` (ripgrep) enables `re:<pattern>` regex queries.
- **Strict Current-Project Isolation**: Unified scope resolution across `/rs`, search, window reads, and read-only SQL (enforced via shadowing `TEMP VIEW` + `PRAGMA query_only = ON` on custom `--session-dir`).

---

## Install

```sh
pi install git:github.com/Sukitly/pi-session-search
```

Or from a local checkout:

```sh
pi install /path/to/pi-session-search
```

Or try without installing:

```sh
pi -e /path/to/pi-session-search
```

---

## Usage

### Interactive Command (`/rs`)

```
/rs            open the picker with every session in the current project, newest first
/rs <query>    open the picker with an initial query
```

- Type to search with trailing prefix matching (`useEff` matches `useEffect`).
- Smart case: uppercase characters enforce case-sensitive matching.
- `re:<pattern>` switches to ripgrep regex mode.
- `↑` `↓` move between sessions, `Enter` resumes via `ctx.switchSession()`, `Esc` cancels.

### Agent Tools

| Tool              | Purpose                                                                                               | Key Parameters                                                                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions_list`   | List sessions with `parentSession` and compaction `summaryPreview`                                    | `limit`, `offset`, `since`, `until`                                                                                                                           |
| `sessions_search` | BM25 / streaming multiline `re:` regex search with `seq`, `entryId`, timestamps, snippets, `fullText` | `query`, `sessionId`, `excludeCurrentSession`, `role`, `includeTools`, `since`, `until`, `limit`, `maxMatchesPerSession`, `snippetContext`, `includeFullText` |
| `sessions_read`   | Read verbatim message windows from a session                                                          | `sessionId`, `fromSeq`, `toSeq`, `aroundEntryId`, `before`, `after`, `limit`, `role`, `includeTools`, `branchOnly`, `maxCharsPerMessage`                      |
| `sessions_query`  | Run read-only SQLite `SELECT` / `WITH` / `EXPLAIN` queries over `sessions` and `messages`             | `sql`, `limit`, `maxCellChars`                                                                                                                                |

---

## What is Indexed

- Current-project sessions matching Pi's `/resume` scope (custom `--session-dir` filters by normalized header `cwd`).
- `user`, `assistant`, `summary` (`compaction` and `branch_summary`), `tool_call`, and `tool_result` messages (excluding `system` prompt entries, `custom_message` extension injections, `thinking` blocks, base64 images, and self-search tool echo; oversized tool payloads are capped at 4,000 chars).
- `/rs` and default `sessions_search` / `sessions_read` cover `user`, `assistant`, and `summary` messages only. Pass `includeTools: true` or an explicit `role` filter to inspect tool trajectories.
- Every branch in the session file is indexed; `sessions_read` supports `branchOnly: true` to follow `parentId` links across non-message tree entries and exclude abandoned `/tree` branches.
- All operations over `.jsonl` files are read-only. The local cache (`.session-search.db`) can be deleted at any time and rebuilds automatically.

---

## Requirements

- **Node.js >= 22.5.0** (provides built-in `node:sqlite`).
- **Pi >= 1.8.0**.
- ripgrep (`rg`) on `PATH` (optional, only needed for `re:` regex queries).

---

## Development

Requires Bun and Pi.

```sh
bun install --ignore-scripts
bun run format    # Apply Biome formatting and lint fixes
bun run lint      # TypeScript and Biome checks
bun run test      # Vitest unit tests
```

Entry point: `extensions/pi-session-search.ts`. Implementation in `src/`:

- `types.ts`: Domain types and TypeBox input/output schemas.
- `sessions.ts`: Unified project scope resolution, path normalization, and file listing.
- `parser.ts`: Streaming byte-offset JSONL parser and full tree parent map reader.
- `tokenizer.ts`: Frequency/order-preserving tokenizer and FTS5 query builder.
- `db.ts`: SQLite schema v2 management, connection lifecycle, and scoped read-only SQL runner.
- `indexer.ts`: Async append-only incremental index synchronizer.
- `search.ts`: Unified listing, BM25 + exact verification search, regex fallback, and verbatim window reader.
- `ripgrep.ts`: Ripgrep subprocess wrapper for `re:` regex queries.
- `tool.ts`: Pi 1.8.0 tool definitions (`sessions_list`, `sessions_search`, `sessions_read`, `sessions_query`).
- `command.ts`: `/rs` command orchestration with throttled background sync.
- `ui.ts`: Interactive TUI picker component.

---

## License

MIT
