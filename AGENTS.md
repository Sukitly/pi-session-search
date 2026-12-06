# Development Rules

## Collaboration

- Keep answers short and technical. No emojis or filler.
- Answer questions before making changes.
- Present the files, intent, and reason for changes, then wait for approval.
- Read existing files before editing. Verify external APIs against installed types and documentation rather than guessing.

## Project Invariants

- The user-facing command is `/rs` (resume with search).
- The agent-facing tools are `sessions_list`, `sessions_search`, `sessions_read`, and `sessions_query`, targeting Pi 1.8.0 (`defineTool`, `outputSchema`, `structuredContent`, `annotations`, `executionMode: "parallel"`).
- Follow pi's current-project session scope consistently across `/rs` and all agent tools. Do not scan the entire machine or silently include other projects.
- Index `user`, `assistant`, `summary` (`compaction` and `branch_summary`), `tool_call`, and `tool_result` messages (excluding `system` prompts, `thinking` blocks, base64 images, and self-search tool echo). Store `parentSession` lineage and latest compaction `summary` on `sessions` as L1 scent. `/rs` and default searches cover `user`, `assistant`, and `summary`; agent tools can opt into tool trajectories with `includeTools: true` or explicit `role` filters.
- Separate SQLite FTS5 tables (`conversation_fts` for `user`/`assistant`/`summary` and `tools_fts` for `tool_call`/`tool_result`, both `content='', contentless_delete=1`) with frequency-preserving tokenization, CamelCase sub-word splitting, and cross-turn multi-word fallback. Regex (`re:`) runs via streaming multiline ripgrep over indexed message content.
- Group results by session, preserve untruncated hit counts, and expose `seq`, `entryId`, and timestamps so agents can follow up with verbatim window reads.
- Resume the selected existing session through pi's supported `ctx.switchSession()` API. Do not create a replacement session.
- All operations over `.jsonl` session files are strictly read-only. Never rewrite session files or send contents to external services.
- The local derived SQLite index (`.session-search.db`) lives inside the session directory, updates incrementally by byte offset (`indexed_offset` + inode/tail fingerprint), and can be deleted at any time without data loss.
- Do not describe planned behavior as implemented in documentation or placeholder UI.

## Tooling and Code Quality

- Use Bun and keep `bun.lock`. Do not introduce other package-manager lockfiles.
- Install dependencies with `bun install --ignore-scripts`. Do not enable lifecycle scripts without approval.
- Keep direct dependencies minimal. Review dependency and lockfile changes like source changes.
- Use strict TypeScript and top-level imports. Avoid `any` and non-erasable TypeScript syntax.
- Keep `extensions/pi-session-search.ts` focused on registration and shutdown cleanup. Put implementation under `src/` and tests under `test/`.
- After code changes, run `bun run lint`.
- Run `bun run test`. Use Vitest through the package script, not Bun's test runner. ripgrep-backed tests skip when `rg` is missing.
- Use `bun run format` for explicit formatting and lint fixes. Do not weaken checks to make them pass.

## Testing Focus

- Current-project isolation and custom session-directory `filterByCwd` behavior across `/rs`, search, read, and SQL queries.
- Incremental byte-offset appending, in-place overwrite detection, truncation recovery, and deleted-file cleanup.
- Frequency-preserving BM25 ranking, smart case sensitivity, code/punctuation literals, CJK single-char/bi-gram/phrase matching, and as-you-type prefix search.
- Verbatim window reads (`fromSeq`/`toSeq`, `aroundEntryId`, `branchOnly` across non-message tree entries).
- Read-only SQL validation and shadowing view isolation.
- Cancellation, UI selection preservation across async refreshes, and restoring the selected session through supported pi APIs.

## Releasing

- Publish with `bun run release` only. Do not run `npm version`, `npm publish`, or tag by hand.
- Releases run from `main` with a clean tree that matches `origin/main`.
- Never release unless asked. Use `--dry-run` to check the preflight.
- Keep `files` in `package.json` limited to what the extension needs at runtime.

## Git

- Never commit or push unless asked.
- Stage explicit paths and inspect the staged diff before committing.
- Do not delete files, use destructive Git commands, or force push.
- Do not overwrite unrelated changes. Stop and ask if they conflict with the task.
