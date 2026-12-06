import { open } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { deleteSessionRows, getSessionDatabase } from "./db";
import { parseSessionIncremental, type SessionMetaState } from "./parser";
import { listSessionFiles, type SessionFileInfo } from "./sessions";
import { encodeTokensForFts } from "./tokenizer";
import type { SessionScope } from "./types";

const TAIL_SAMPLE_BYTES = 64;

interface ExistingSessionRow {
  path: string;
  id: string;
  cwd: string;
  name: string | null;
  title: string;
  created_at: number;
  modified_at: number;
  message_count: number;
  file_size: number;
  file_ino: number;
  mtime_ms: number;
  indexed_offset: number;
  tail_fingerprint: string;
  next_seq: number;
}

export interface SyncProgress {
  processed: number;
  total: number;
  changed: number;
}

export interface SyncIndexOptions {
  signal?: AbortSignal;
  onProgress?: (progress: SyncProgress) => void;
}

export interface SyncIndexResult {
  db: DatabaseSync | undefined;
  scanned: number;
  updated: number;
  deleted: number;
  aborted: boolean;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Reads up to the last `TAIL_SAMPLE_BYTES` bytes ending at `endOffset` to
 * verify that an existing prefix has not been overwritten in place.
 */
async function readTailFingerprint(
  filePath: string,
  endOffset: number,
): Promise<string> {
  if (endOffset <= 0) return "";
  const length = Math.min(TAIL_SAMPLE_BYTES, endOffset);
  const start = endOffset - length;
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("base64");
  } finally {
    await handle.close();
  }
}

/**
 * Incrementally synchronizes the SQLite session index with `.jsonl` files in
 * `scope.sessionDir`.
 *
 * - Unchanged files (same inode, size, and mtime within 1 ms) are skipped in <1 ms.
 * - Appended active session files (verified by inode + tail fingerprint) are
 *   read strictly from `indexed_offset` onward and new messages are inserted
 *   without touching prior rows.
 * - Truncated, replaced, or in-place overwritten files are cleanly rebuilt via
 *   B-Tree indexed rowid deletes.
 * - Deleted files are purged via B-Tree indexed rowid deletes.
 * - Yields between files and honors `AbortSignal` so neither the UI nor agent
 *   event loop is blocked.
 */
export async function syncIndex(
  scope: SessionScope,
  options: SyncIndexOptions = {},
): Promise<SyncIndexResult> {
  const signal = options.signal;
  if (signal?.aborted) {
    return { db: undefined, scanned: 0, updated: 0, deleted: 0, aborted: true };
  }

  const files = await listSessionFiles(scope.sessionDir);
  if (signal?.aborted) {
    return { db: undefined, scanned: 0, updated: 0, deleted: 0, aborted: true };
  }

  const db = getSessionDatabase(scope.sessionDir);
  if (!db) {
    return {
      db: undefined,
      scanned: 0,
      updated: 0,
      deleted: 0,
      aborted: false,
    };
  }

  const existingRows = db
    .prepare(
      `SELECT path, id, cwd, name, title, created_at, modified_at, message_count,
              file_size, file_ino, mtime_ms, indexed_offset, tail_fingerprint, next_seq
       FROM sessions`,
    )
    .all() as unknown as ExistingSessionRow[];

  const existingByPath = new Map<string, ExistingSessionRow>();
  for (const row of existingRows) {
    existingByPath.set(row.path, row);
  }

  const diskPaths = new Set<string>();
  const toProcess: Array<{
    file: SessionFileInfo;
    existing?: ExistingSessionRow;
  }> = [];

  for (const file of files) {
    diskPaths.add(file.path);
    const existing = existingByPath.get(file.path);
    if (!existing) {
      toProcess.push({ file });
      continue;
    }

    const unchanged =
      file.ino === existing.file_ino &&
      file.size === existing.file_size &&
      Math.abs(file.mtimeMs - existing.mtime_ms) <= 1 &&
      existing.indexed_offset >= file.size;

    if (unchanged) continue;

    toProcess.push({ file, existing });
  }

  const toDelete: string[] = [];
  for (const existingPath of existingByPath.keys()) {
    if (!diskPaths.has(existingPath)) {
      toDelete.push(existingPath);
    }
  }

  let deletedCount = 0;
  if (toDelete.length > 0) {
    db.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      for (const path of toDelete) {
        deleteSessionRows(db, path);
        deletedCount++;
      }
      db.exec("COMMIT;");
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  }

  if (toProcess.length === 0) {
    return {
      db,
      scanned: 0,
      updated: 0,
      deleted: deletedCount,
      aborted: false,
    };
  }

  const upsertSessionStmt = db.prepare(`
    INSERT INTO sessions (
      path, id, cwd, name, title, created_at, modified_at,
      message_count, file_size, file_ino, mtime_ms,
      indexed_offset, tail_fingerprint, next_seq
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      id = excluded.id,
      cwd = excluded.cwd,
      name = excluded.name,
      title = excluded.title,
      created_at = excluded.created_at,
      modified_at = excluded.modified_at,
      message_count = excluded.message_count,
      file_size = excluded.file_size,
      file_ino = excluded.file_ino,
      mtime_ms = excluded.mtime_ms,
      indexed_offset = excluded.indexed_offset,
      tail_fingerprint = excluded.tail_fingerprint,
      next_seq = excluded.next_seq
  `);

  const insertMessageStmt = db.prepare(`
    INSERT INTO messages (
      session_path, session_id, seq, entry_id, parent_id, role, timestamp, content
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertFtsStmt = db.prepare(`
    INSERT INTO messages_fts (rowid, tokens) VALUES (?, ?)
  `);

  let processed = 0;
  let updated = 0;
  const total = toProcess.length;

  for (const job of toProcess) {
    if (signal?.aborted) {
      return {
        db,
        scanned: processed,
        updated,
        deleted: deletedCount,
        aborted: true,
      };
    }

    const { file, existing } = job;
    let mode: "full" | "append" = "full";

    if (
      existing &&
      existing.indexed_offset > 0 &&
      file.ino === existing.file_ino &&
      file.size >= existing.indexed_offset &&
      existing.tail_fingerprint !== ""
    ) {
      try {
        const currentTail = await readTailFingerprint(
          file.path,
          existing.indexed_offset,
        );
        if (currentTail === existing.tail_fingerprint) {
          mode = "append";
        }
      } catch {
        mode = "full";
      }
    }

    let initialState: SessionMetaState | undefined;
    let startOffset = 0;
    let nextSeq = 1;

    if (mode === "append" && existing) {
      startOffset = existing.indexed_offset;
      nextSeq = existing.next_seq;
      initialState = {
        id: existing.id,
        cwd: existing.cwd,
        name: existing.name ?? undefined,
        title: existing.title === "(no messages)" ? undefined : existing.title,
        createdAt: existing.created_at,
        lastActivity: existing.modified_at,
        conversationCount: existing.message_count,
      };
    }

    let parsed: Awaited<ReturnType<typeof parseSessionIncremental>>;
    try {
      parsed = await parseSessionIncremental({
        filePath: file.path,
        startOffset,
        nextSeq,
        initialState,
        signal,
      });
    } catch {
      processed++;
      options.onProgress?.({ processed, total, changed: updated });
      continue;
    }

    if (parsed.aborted || signal?.aborted) {
      return {
        db,
        scanned: processed,
        updated,
        deleted: deletedCount,
        aborted: true,
      };
    }

    if (parsed.state.id === undefined) {
      if (existing) {
        db.exec("BEGIN IMMEDIATE TRANSACTION;");
        try {
          deleteSessionRows(db, file.path);
          db.exec("COMMIT;");
          deletedCount++;
        } catch {
          db.exec("ROLLBACK;");
        }
      }
      processed++;
      options.onProgress?.({ processed, total, changed: updated });
      await yieldEventLoop();
      continue;
    }

    let tailFingerprint = "";
    try {
      tailFingerprint = await readTailFingerprint(file.path, parsed.nextOffset);
    } catch {
      tailFingerprint = "";
    }

    const createdAt = parsed.state.createdAt ?? file.mtimeMs;
    const modifiedAt = parsed.state.lastActivity ?? createdAt;
    const title = parsed.state.title || "(no messages)";

    db.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      if (mode === "full" && existing) {
        deleteSessionRows(db, file.path);
      }

      upsertSessionStmt.run(
        file.path,
        parsed.state.id,
        parsed.state.cwd,
        parsed.state.name ?? null,
        title,
        createdAt,
        modifiedAt,
        parsed.state.conversationCount,
        file.size,
        file.ino,
        file.mtimeMs,
        parsed.nextOffset,
        tailFingerprint,
        parsed.nextSeq,
      );

      for (const msg of parsed.messages) {
        const res = insertMessageStmt.run(
          file.path,
          parsed.state.id,
          msg.seq,
          msg.entryId,
          msg.parentId ?? null,
          msg.role,
          msg.timestamp,
          msg.text,
        );
        const rowid = Number(res.lastInsertRowid);
        const tokens = encodeTokensForFts(msg.text);
        if (tokens !== "") {
          insertFtsStmt.run(rowid, tokens);
        }
      }

      db.exec("COMMIT;");
      updated++;
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }

    processed++;
    options.onProgress?.({ processed, total, changed: updated });
    await yieldEventLoop();
  }

  return {
    db,
    scanned: processed,
    updated,
    deleted: deletedCount,
    aborted: false,
  };
}
