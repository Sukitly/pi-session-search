import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { getSessionDatabase } from "./db";
import { syncIndex } from "./indexer";
import { listAllSessionMetas, searchSessions } from "./search";
import { scopeFromExtensionContext } from "./sessions";
import type { SessionScope } from "./types";
import { SessionSearchView } from "./ui";

export const COMMAND_NAME = "rs";
const UI_REFRESH_THROTTLE_MS = 150;

export function scopeFromContext(ctx: ExtensionCommandContext): SessionScope {
  return scopeFromExtensionContext(ctx);
}

export function registerResumeSearch(pi: ExtensionAPI): void {
  pi.registerCommand(COMMAND_NAME, {
    description:
      "Resume a session found by searching its user and assistant messages",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify(`/${COMMAND_NAME} requires interactive mode`, "error");
        return;
      }

      const scope = scopeFromContext(ctx);
      const currentSessionPath = ctx.sessionManager.getSessionFile();

      const selected = await ctx.ui.custom<string | undefined>(
        (tui, theme, keybindings, done) => {
          const listing = new AbortController();

          const view = new SessionSearchView({
            theme,
            keybindings,
            search: async (query, _sessions, signal) => {
              const db = getSessionDatabase(scope.sessionDir);
              if (!db) return { matches: [], truncated: 0 };
              const outcome = await searchSessions(db, scope, {
                query,
                role: "all",
                includeTools: false,
                limit: 200,
                maxMatchesPerSession: 20,
                prefixLastToken: true,
                sortBy: "recent",
                signal,
              });
              return {
                matches: outcome.matches,
                truncated: outcome.truncatedSessions,
              };
            },
            initialQuery: args.trim(),
            currentSessionPath,
            requestRender: () => tui.requestRender(),
            onSelect: (path) => {
              listing.abort();
              done(path);
            },
            onCancel: () => {
              listing.abort();
              done(undefined);
            },
          });

          // 1. Immediately populate from existing SQLite cache (< 1ms)
          let hasCached = false;
          try {
            const cachedDb = getSessionDatabase(scope.sessionDir);
            if (cachedDb) {
              const cached = listAllSessionMetas(cachedDb, scope);
              if (cached.length > 0) {
                view.setSessions(cached);
                hasCached = true;
              }
            }
          } catch {
            // Fall through to full sync error handling below.
          }

          // 2. Non-blocking incremental sync with throttled UI updates
          void (async () => {
            if (listing.signal.aborted) return;
            let lastFlush = 0;

            try {
              const result = await syncIndex(scope, {
                signal: listing.signal,
                onProgress: ({ processed, total, changed }) => {
                  if (listing.signal.aborted) return;
                  const now = Date.now();
                  if (
                    processed !== total &&
                    now - lastFlush < UI_REFRESH_THROTTLE_MS
                  ) {
                    return;
                  }
                  lastFlush = now;
                  view.setSyncProgress(processed, total);
                  if (changed > 0 || !hasCached) {
                    const db = getSessionDatabase(scope.sessionDir);
                    if (db) {
                      view.setSessions(listAllSessionMetas(db, scope));
                      hasCached = true;
                    }
                  }
                },
              });

              if (listing.signal.aborted) return;
              view.setSyncProgress(result.scanned, result.scanned);

              if (result.db) {
                if (result.updated > 0 || result.deleted > 0 || !hasCached) {
                  view.setSessions(listAllSessionMetas(result.db, scope));
                }
              } else if (!hasCached) {
                view.setSessions([]);
              }
            } catch (error) {
              if (listing.signal.aborted) return;
              if (!hasCached) {
                view.setLoadError(error);
              }
            }
          })();

          return view;
        },
      );

      if (!selected) return;
      if (currentSessionPath && selected === currentSessionPath) {
        ctx.ui.notify("Already in this session", "info");
        return;
      }
      const result = await ctx.switchSession(selected);
      if (result.cancelled) {
        ctx.ui.notify("Session switch was cancelled", "warning");
      }
    },
  });
}
