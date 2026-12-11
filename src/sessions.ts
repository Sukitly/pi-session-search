import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { SessionScope } from "./types";

/**
 * Normalizes a filesystem path for consistent cwd comparisons in both
 * SQLite and JavaScript. Preserves empty string for sessions without cwd.
 */
export function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  return trimmed === "" ? "" : resolve(trimmed);
}

/**
 * Mirrors pi's default per-project session directory under `<agentDir>/sessions/`.
 */
export function defaultSessionDir(
  cwd: string,
  agentDir: string = getAgentDir(),
): string {
  const safePath = `--${resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-")}--`;
  return join(resolve(agentDir), "sessions", safePath);
}

/**
 * Mirrors pi's cwd matching rule: an empty header cwd never matches.
 */
export function sessionCwdMatches(headerCwd: string, cwd: string): boolean {
  const normalizedHeader = normalizeCwd(headerCwd);
  if (normalizedHeader === "") return false;
  return normalizedHeader === normalizeCwd(cwd);
}

/**
 * Single source of truth for resolving session scope across both /rs and
 * agent tools. Matches pi's /resume current-project isolation rules:
 * custom --session-dir filters sessions by normalized header cwd.
 */
export function resolveSessionScope(
  cwd: string,
  configuredSessionDir?: string,
  agentDir: string = getAgentDir(),
): SessionScope {
  const normalizedCwd = resolve(cwd);
  const fallback = defaultSessionDir(normalizedCwd, agentDir);
  const rawDir = configuredSessionDir?.trim() || "";
  const sessionDir = rawDir === "" ? fallback : resolve(normalizedCwd, rawDir);

  return {
    cwd: normalizedCwd,
    sessionDir,
    filterByCwd: sessionDir !== fallback,
  };
}

/**
 * Resolves SessionScope from an ExtensionContext / ExtensionCommandContext.
 */
export function scopeFromExtensionContext(
  ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
  agentDir: string = getAgentDir(),
): SessionScope {
  const cwd = ctx.sessionManager?.getCwd?.() || ctx.cwd;
  const configuredDir = ctx.sessionManager?.getSessionDir?.();
  return resolveSessionScope(cwd, configuredDir, agentDir);
}

export interface SessionFileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
}

/**
 * Lists top-level `.jsonl` files inside `sessionDir`.
 * Returns an empty list if `sessionDir` does not exist yet (ENOENT).
 * Re-throws real I/O and permission errors (e.g. EACCES).
 */
export async function listSessionFiles(
  sessionDir: string,
): Promise<SessionFileInfo[]> {
  let names: string[];
  try {
    names = await readdir(sessionDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const files: SessionFileInfo[] = [];
  await Promise.all(
    names
      .filter((name) => name.endsWith(".jsonl"))
      .map(async (name) => {
        const fullPath = join(sessionDir, name);
        try {
          const info = await stat(fullPath);
          if (info.isFile()) {
            files.push({
              path: fullPath,
              size: info.size,
              mtimeMs: info.mtimeMs,
              ino: info.ino,
            });
          }
        } catch {
          // File disappeared or became unreadable between readdir and stat.
        }
      }),
  );

  // Most recently modified files first so recently active resumed sessions
  // appear at the top during progressive sync.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  return files;
}
