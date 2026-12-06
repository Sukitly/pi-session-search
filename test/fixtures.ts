import { spawnSync } from "node:child_process";
import { appendFile, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionDatabase } from "../src/db";
import type { MessageRole, SessionMessage, SessionMeta } from "../src/types";

export const T0 = "2026-01-01T00:00:00.000Z";

export function header(
  id: string,
  cwd: string,
  timestamp = T0,
  parentSession?: string,
): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp,
    cwd,
    ...(parentSession ? { parentSession } : {}),
  });
}

let counter = 0;

export function nextEntryId(): string {
  counter++;
  return counter.toString(16).padStart(8, "0");
}

function entry(
  message: Record<string, unknown>,
  at: string,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return JSON.stringify({
    type: "message",
    id: options.id ?? nextEntryId(),
    parentId: options.parentId ?? null,
    timestamp: at,
    message,
  });
}

export function systemLine(
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return entry(
    {
      role: "system",
      content: "",
      sections: { preamble: "System prompt with secret keyword useEffect" },
      toolsAdded: [],
      timestamp: Date.parse(at),
    },
    at,
    options,
  );
}

export function userLine(
  content: unknown,
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return entry(
    { role: "user", content, timestamp: Date.parse(at) },
    at,
    options,
  );
}

export function assistantLine(
  text: string,
  extraBlocks: unknown[] = [],
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return entry(
    {
      role: "assistant",
      content: [...extraBlocks, { type: "text", text }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test",
      usage: {},
      stopReason: "stop",
      timestamp: Date.parse(at),
    },
    at,
    options,
  );
}

export function hiddenMentionLine(text: string, at = T0): string {
  return entry(
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `thinking about ${text}` },
        {
          type: "toolCall",
          id: "call_1",
          name: "read",
          arguments: { path: text },
        },
      ],
      stopReason: "toolUse",
      timestamp: Date.parse(at),
    },
    at,
  );
}

export function toolCallOnlyLine(
  argumentsText: string,
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return entry(
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_1",
          name: "bash",
          arguments: { command: argumentsText },
        },
      ],
      stopReason: "toolUse",
      timestamp: Date.parse(at),
    },
    at,
    options,
  );
}

export function toolResultLine(
  text: string,
  at = T0,
  options: {
    id?: string;
    parentId?: string | null;
    toolName?: string;
    isError?: boolean;
  } = {},
): string {
  return entry(
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: options.toolName ?? "bash",
      content: [{ type: "text", text }],
      isError: options.isError ?? false,
      timestamp: Date.parse(at),
    },
    at,
    options,
  );
}

export function modelChangeLine(
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return JSON.stringify({
    type: "model_change",
    id: options.id ?? nextEntryId(),
    parentId: options.parentId ?? null,
    timestamp: at,
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  });
}

export function sessionInfoLine(name: string | undefined): string {
  return JSON.stringify({
    type: "session_info",
    id: nextEntryId(),
    parentId: null,
    timestamp: T0,
    name,
  });
}

export function compactionLine(
  summary: string,
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return JSON.stringify({
    type: "compaction",
    id: options.id ?? nextEntryId(),
    parentId: options.parentId ?? null,
    timestamp: at,
    summary,
    firstKeptEntryId: "e1",
    tokensBefore: 50000,
  });
}

export function branchSummaryLine(
  summary: string,
  at = T0,
  options: { id?: string; parentId?: string | null } = {},
): string {
  return JSON.stringify({
    type: "branch_summary",
    id: options.id ?? nextEntryId(),
    parentId: options.parentId ?? null,
    timestamp: at,
    fromId: "e0",
    summary,
  });
}

export function sessionFile(lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

export interface TempDir {
  path: string;
  write(name: string, content: string, mtimeMs?: number): Promise<string>;
  append(name: string, content: string, mtimeMs?: number): Promise<string>;
  cleanup(): Promise<void>;
}

export async function makeTempDir(): Promise<TempDir> {
  const path = await mkdtemp(join(tmpdir(), "pi-session-search-"));
  return {
    path,
    async write(name, content, mtimeMs) {
      const file = join(path, name);
      await writeFile(file, content, "utf8");
      if (mtimeMs !== undefined) {
        await utimes(file, mtimeMs / 1000, mtimeMs / 1000);
      }
      return file;
    },
    async append(name, content, mtimeMs) {
      const file = join(path, name);
      await appendFile(file, content, "utf8");
      if (mtimeMs !== undefined) {
        await utimes(file, mtimeMs / 1000, mtimeMs / 1000);
      }
      return file;
    },
    async cleanup() {
      closeSessionDatabase(path);
      await rm(path, { recursive: true, force: true });
    },
  };
}

export function makeMessage(
  role: MessageRole,
  text: string,
  seq = 1,
): SessionMessage {
  return {
    seq,
    entryId: nextEntryId(),
    role,
    timestamp: Date.parse(T0),
    text,
  };
}

export function makeSession(
  overrides: Partial<SessionMeta> & { path: string },
): SessionMeta {
  return {
    id: overrides.path,
    cwd: "/project",
    title: "(no messages)",
    createdAt: Date.parse(T0),
    modified: Date.parse(T0),
    messageCount: 1,
    ...overrides,
  };
}

let ripgrepAvailable: boolean | undefined;

export function hasRipgrep(): boolean {
  if (ripgrepAvailable === undefined) {
    const result = spawnSync("rg", ["--version"], { stdio: "ignore" });
    ripgrepAvailable = !result.error && result.status === 0;
  }
  return ripgrepAvailable;
}
