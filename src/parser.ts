import { open } from "node:fs/promises";
import { normalizeCwd } from "./sessions";
import type { MessageRole, SessionMessage } from "./types";

export const MAX_TITLE_CHARS = 300;
export const MAX_TOOL_TEXT_CHARS = 4_000;
export const MAX_SUMMARY_TEXT_CHARS = 8_000;
export const MAX_SESSION_SUMMARY_CHARS = 2_000;

const READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

/**
 * Skip indexing calls/results of this extension's own read-only search tools
 * to prevent self-referential search echo and duplicate snippet inflation.
 */
export const SELF_SEARCH_TOOL_NAMES = new Set<string>([
  "sessions_list",
  "sessions_search",
  "sessions_read",
  "sessions_query",
  "session_search",
]);

export interface SessionMetaState {
  id?: string;
  cwd: string;
  name?: string;
  title?: string;
  parentSession?: string;
  summary?: string;
  createdAt?: number;
  lastActivity?: number;
  conversationCount: number;
}

export interface IncrementalParseInput {
  filePath: string;
  startOffset: number;
  nextSeq: number;
  initialState?: SessionMetaState;
  signal?: AbortSignal;
}

export interface IncrementalParseResult {
  state: SessionMetaState;
  messages: SessionMessage[];
  nextOffset: number;
  nextSeq: number;
  aborted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function collapseWhitespace(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function parseEntryTimestamp(
  entryTimestamp: unknown,
  messageTimestamp?: unknown,
): number | undefined {
  if (
    typeof messageTimestamp === "number" &&
    Number.isFinite(messageTimestamp)
  ) {
    return messageTimestamp;
  }
  if (typeof entryTimestamp === "string") {
    const parsed = Date.parse(entryTimestamp);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractToolCalls(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const calls: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "toolCall") continue;
    const name =
      typeof block.name === "string" && block.name.trim() !== ""
        ? block.name.trim()
        : "unknown";
    if (SELF_SEARCH_TOOL_NAMES.has(name)) continue;

    let argsStr = "";
    if (block.arguments !== undefined) {
      try {
        argsStr =
          typeof block.arguments === "string"
            ? block.arguments
            : JSON.stringify(block.arguments);
      } catch {
        argsStr = "";
      }
    }
    const formatted = argsStr
      ? `[tool_call: ${name}] ${argsStr}`
      : `[tool_call: ${name}]`;
    calls.push(truncateText(formatted, MAX_TOOL_TEXT_CHARS));
  }
  return calls;
}

/**
 * Fast ASCII prefix check before full JSON.parse to skip non-indexed entries
 * (usage, model_change, thinking_level_change, custom, label, context_edit).
 */
function shouldParseLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  const typePrefix = line.slice(0, 48);
  if (typePrefix.startsWith('{"type":"')) {
    return (
      typePrefix.startsWith('{"type":"message"') ||
      typePrefix.startsWith('{"type":"session"') ||
      typePrefix.startsWith('{"type":"session_info"') ||
      typePrefix.startsWith('{"type":"compaction"') ||
      typePrefix.startsWith('{"type":"branch_summary"')
    );
  }
  return true;
}

function parseEntryLine(
  line: string,
  state: SessionMetaState,
  messages: SessionMessage[],
  seqRef: { value: number },
  isFirstLineOfFile: boolean,
): boolean {
  if (!shouldParseLine(line)) return true;

  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return false;
  }

  if (!isRecord(entry) || typeof entry.type !== "string") return true;

  if (entry.type === "session") {
    if (isFirstLineOfFile && typeof entry.id === "string" && entry.id !== "") {
      state.id = entry.id;
      state.cwd = typeof entry.cwd === "string" ? normalizeCwd(entry.cwd) : "";
      if (
        typeof entry.parentSession === "string" &&
        entry.parentSession.trim() !== ""
      ) {
        state.parentSession = entry.parentSession.trim();
      }
      if (typeof entry.timestamp === "string") {
        const created = Date.parse(entry.timestamp);
        if (!Number.isNaN(created)) state.createdAt = created;
      }
    }
    return true;
  }

  if (entry.type === "session_info") {
    if (typeof entry.name === "string") {
      const cleaned = collapseWhitespace(entry.name);
      state.name = cleaned || undefined;
    } else if (entry.name === undefined || entry.name === null) {
      state.name = undefined;
    }
    return true;
  }

  const entryId = typeof entry.id === "string" ? entry.id : "";
  const parentId =
    typeof entry.parentId === "string" && entry.parentId !== ""
      ? entry.parentId
      : undefined;

  const pushMessage = (role: MessageRole, timestamp: number, text: string) => {
    messages.push({
      seq: seqRef.value++,
      entryId,
      parentId,
      role,
      timestamp,
      text,
    });
  };

  if (entry.type === "compaction" || entry.type === "branch_summary") {
    const rawSummary =
      typeof entry.summary === "string" ? entry.summary.trim() : "";
    if (rawSummary === "") return true;

    const timestamp =
      parseEntryTimestamp(entry.timestamp) ??
      state.lastActivity ??
      state.createdAt ??
      0;

    if (entry.type === "compaction") {
      state.summary = rawSummary.slice(0, MAX_SESSION_SUMMARY_CHARS);
      const formatted = `[compaction summary]\n${rawSummary}`;
      pushMessage(
        "summary",
        timestamp,
        truncateText(formatted, MAX_SUMMARY_TEXT_CHARS),
      );
    } else {
      const formatted = `[branch summary]\n${rawSummary}`;
      pushMessage(
        "summary",
        timestamp,
        truncateText(formatted, MAX_SUMMARY_TEXT_CHARS),
      );
    }
    return true;
  }

  if (entry.type !== "message") return true;

  const message = entry.message;
  if (!isRecord(message) || typeof message.role !== "string") return true;

  const timestamp =
    parseEntryTimestamp(entry.timestamp, message.timestamp) ??
    state.lastActivity ??
    state.createdAt ??
    0;

  if (message.role === "user") {
    if (timestamp > 0) {
      state.lastActivity = Math.max(state.lastActivity ?? 0, timestamp);
    }
    const text = extractTextBlocks(message.content);
    if (text !== "") {
      if (state.title === undefined) {
        const collapsed = collapseWhitespace(text);
        if (collapsed !== "") {
          state.title = collapsed.slice(0, MAX_TITLE_CHARS);
        }
      }
      state.conversationCount++;
      pushMessage("user", timestamp, text);
    }
    return true;
  }

  if (message.role === "assistant") {
    if (timestamp > 0) {
      state.lastActivity = Math.max(state.lastActivity ?? 0, timestamp);
    }
    const text = extractTextBlocks(message.content);
    if (text !== "") {
      state.conversationCount++;
      pushMessage("assistant", timestamp, text);
    }
    const toolCalls = extractToolCalls(message.content);
    for (const callText of toolCalls) {
      pushMessage("tool_call", timestamp, callText);
    }
    return true;
  }

  if (message.role === "toolResult") {
    const toolName =
      typeof message.toolName === "string" && message.toolName.trim() !== ""
        ? message.toolName.trim()
        : "tool";
    if (SELF_SEARCH_TOOL_NAMES.has(toolName)) return true;

    const rawText = extractTextBlocks(message.content);
    if (rawText !== "") {
      const errorTag = message.isError === true ? " (error)" : "";
      const formatted = `[tool_result: ${toolName}${errorTag}] ${rawText}`;
      pushMessage(
        "tool_result",
        timestamp,
        truncateText(formatted, MAX_TOOL_TEXT_CHARS),
      );
    }
    return true;
  }

  // Ignore role: "system", "custom", "bashExecution", etc.
  return true;
}

/**
 * Streams a session JSONL file starting from `startOffset`, tracking exact
 * byte offsets at newline boundaries so active sessions can be incrementally
 * appended without re-reading prior content.
 */
export async function parseSessionIncremental(
  input: IncrementalParseInput,
): Promise<IncrementalParseResult> {
  const state: SessionMetaState = input.initialState
    ? { ...input.initialState }
    : { cwd: "", conversationCount: 0 };
  const messages: SessionMessage[] = [];
  const seqRef = { value: input.nextSeq };

  const handle = await open(input.filePath, "r");
  let offset = input.startOffset;
  let lineIndex = input.startOffset === 0 ? 0 : 1;
  let aborted = false;

  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let committedOffset = input.startOffset;

  const readBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);

  try {
    while (true) {
      if (input.signal?.aborted) {
        aborted = true;
        break;
      }

      const { bytesRead } = await handle.read(
        readBuffer,
        0,
        READ_CHUNK_BYTES,
        offset,
      );
      if (bytesRead === 0) break;

      const chunk = readBuffer.subarray(0, bytesRead);
      let scanStart = 0;

      while (scanStart < bytesRead) {
        const nlPos = chunk.indexOf(NEWLINE_BYTE, scanStart);
        if (nlPos === -1) {
          const tail = Buffer.from(chunk.subarray(scanStart, bytesRead));
          pendingChunks.push(tail);
          pendingBytes += tail.length;
          break;
        }

        const piece = chunk.subarray(scanStart, nlPos);
        let lineBuf: Buffer;
        if (pendingBytes > 0) {
          pendingChunks.push(piece);
          lineBuf = Buffer.concat(pendingChunks, pendingBytes + piece.length);
          pendingChunks = [];
          pendingBytes = 0;
        } else {
          lineBuf = piece;
        }

        const lineEnd =
          lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR_BYTE
            ? lineBuf.length - 1
            : lineBuf.length;
        const lineText = lineBuf.subarray(0, lineEnd).toString("utf8").trim();
        const isFirstLine = lineIndex === 0;
        lineIndex++;

        if (lineText !== "") {
          parseEntryLine(lineText, state, messages, seqRef, isFirstLine);
        }

        committedOffset = offset + nlPos + 1;
        scanStart = nlPos + 1;

        if (isFirstLine && state.id === undefined) {
          return {
            state,
            messages: [],
            nextOffset: committedOffset,
            nextSeq: seqRef.value,
            aborted: false,
          };
        }
      }

      offset += bytesRead;
    }

    if (!aborted && pendingBytes > 0) {
      const trailingBuf = Buffer.concat(pendingChunks, pendingBytes);
      const lineEnd =
        trailingBuf.length > 0 &&
        trailingBuf[trailingBuf.length - 1] === CR_BYTE
          ? trailingBuf.length - 1
          : trailingBuf.length;
      const lineText = trailingBuf.subarray(0, lineEnd).toString("utf8").trim();
      const isFirstLine = lineIndex === 0;

      if (lineText === "") {
        committedOffset = offset;
      } else {
        const parsedOk = parseEntryLine(
          lineText,
          state,
          messages,
          seqRef,
          isFirstLine,
        );
        if (parsedOk) {
          committedOffset = offset;
        }
      }
    }
  } finally {
    await handle.close();
  }

  return {
    state,
    messages,
    nextOffset: committedOffset,
    nextSeq: seqRef.value,
    aborted,
  };
}

/**
 * Reads the complete `entryId -> parentId` map across all entry types
 * (including system, model_change, usage, compaction, label) in a single
 * session file so `branchOnly` tree walks never break across non-message nodes.
 */
export async function readSessionParentMap(
  filePath: string,
): Promise<Map<string, string | null> | undefined> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, "r");
  } catch {
    return undefined;
  }

  const parents = new Map<string, string | null>();
  const readBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let offset = 0;
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;

  const processLine = (buf: Buffer) => {
    const lineEnd =
      buf.length > 0 && buf[buf.length - 1] === CR_BYTE
        ? buf.length - 1
        : buf.length;
    const text = buf.subarray(0, lineEnd).toString("utf8").trim();
    if (text === "" || !text.startsWith("{")) return;
    const prefix = text.slice(0, 512);
    const idMatch = /"id":"([^"]+)"/.exec(prefix);
    if (!idMatch?.[1]) return;
    const parentMatch = /"parentId":(?:"([^"]*)"|(null))/.exec(prefix);
    if (parentMatch) {
      parents.set(idMatch[1], parentMatch[1] ?? null);
      return;
    }
    try {
      const entry = JSON.parse(text) as unknown;
      if (isRecord(entry) && typeof entry.id === "string") {
        const parent =
          typeof entry.parentId === "string" ? entry.parentId : null;
        parents.set(entry.id, parent);
      }
    } catch {
      // ignore malformed line
    }
  };

  try {
    while (true) {
      const { bytesRead } = await handle.read(
        readBuffer,
        0,
        READ_CHUNK_BYTES,
        offset,
      );
      if (bytesRead === 0) break;
      const chunk = readBuffer.subarray(0, bytesRead);
      let scanStart = 0;
      while (scanStart < bytesRead) {
        const nlPos = chunk.indexOf(NEWLINE_BYTE, scanStart);
        if (nlPos === -1) {
          const tail = Buffer.from(chunk.subarray(scanStart, bytesRead));
          pendingChunks.push(tail);
          pendingBytes += tail.length;
          break;
        }
        const piece = chunk.subarray(scanStart, nlPos);
        let lineBuf: Buffer;
        if (pendingBytes > 0) {
          pendingChunks.push(piece);
          lineBuf = Buffer.concat(pendingChunks, pendingBytes + piece.length);
          pendingChunks = [];
          pendingBytes = 0;
        } else {
          lineBuf = piece;
        }
        processLine(lineBuf);
        scanStart = nlPos + 1;
      }
      offset += bytesRead;
    }
    if (pendingBytes > 0) {
      processLine(Buffer.concat(pendingChunks, pendingBytes));
    }
  } finally {
    await handle.close();
  }

  return parents;
}
