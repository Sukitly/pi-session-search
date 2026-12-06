import { open } from "node:fs/promises";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { deleteSessionRows, getSessionDatabase, isToolRole } from "./db";
import { parseSessionIncremental, type SessionMetaState } from "./parser";
import { listSessionFiles, type SessionFileInfo } from "./sessions";
import { encodeTokensForFts } from "./tokenizer";
import type { SessionScope } from "./types";

const TAIL_SAMPLE_BYTES = 64;
const PARSE_CONCURRENCY = 6;

interface ExistingSessionRow {
  path: string;
  id: string;
  cwd: string;
  name: string | null;
  title: string;
  parent_session: string | null;
  summary: string | null;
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

interface SharedSyncJob {
  controller: AbortController;
  promise: Promise<SyncIndexResult>;
  progressListeners: Set<(progress: SyncProgress) => void>;
  activeWaiters: number;
}

const inFlightSyncs = new Map<string, SharedSyncJob>();

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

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

async function runSyncIndexInternal(
  scope: SessionScope,
  signal: AbortSignal,
  emitProgress: (progress: SyncProgress) => void,
): Promise<SyncIndexResult> {
  if (signal.aborted) {
    return { db: undefined, scanned: 0, updated: 0, deleted: 0, aborted: true };
  }

  const files = await listSessionFiles(scope.sessionDir);
  if (signal.aborted) {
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
      `SELECT path, id, cwd, name, title, parent_session, summary,
              created_at, modified_at, message_count,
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
      path, id, cwd, name, title, parent_session, summary,
      created_at, modified_at, message_count,
      file_size, file_ino, mtime_ms, indexed_offset, tail_fingerprint, next_seq
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      id = excluded.id,
      cwd = excluded.cwd,
      name = excluded.name,
      title = excluded.title,
      parent_session = excluded.parent_session,
      summary = excluded.summary,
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

  const insertConvFtsStmt = db.prepare(`
    INSERT INTO conversation_fts (rowid, tokens) VALUES (?, ?)
  `);
  const insertToolsFtsStmt = db.prepare(`
    INSERT INTO tools_fts (rowid, tokens) VALUES (?, ?)
  `);

  let processed = 0;
  let updated = 0;
  const total = toProcess.length;

  interface PreparedFileJob {
    file: SessionFileInfo;
    existing?: ExistingSessionRow;
    mode: "full" | "append";
    status: "ok" | "invalid" | "unreadable" | "aborted";
    parsed?: Awaited<ReturnType<typeof parseSessionIncremental>>;
    encodedTokens?: string[];
    tailFingerprint?: string;
  }

  const prepareFileJob = async (job: {
    file: SessionFileInfo;
    existing?: ExistingSessionRow;
  }): Promise<PreparedFileJob> => {
    const { file, existing } = job;
    if (signal.aborted) {
      return { file, existing, mode: "full", status: "aborted" };
    }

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
        parentSession: existing.parent_session ?? undefined,
        summary: existing.summary ?? undefined,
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
      return { file, existing, mode, status: "unreadable" };
    }

    if (parsed.aborted || signal.aborted) {
      return { file, existing, mode, status: "aborted" };
    }

    if (parsed.state.id === undefined) {
      return { file, existing, mode, status: "invalid", parsed };
    }

    let tailFingerprint = "";
    try {
      tailFingerprint = await readTailFingerprint(file.path, parsed.nextOffset);
    } catch {
      tailFingerprint = "";
    }

    const encodedTokens = parsed.messages.map((msg) =>
      encodeTokensForFts(msg.text),
    );

    return {
      file,
      existing,
      mode,
      status: "ok",
      parsed,
      encodedTokens,
      tailFingerprint,
    };
  };

  for (let i = 0; i < toProcess.length; i += PARSE_CONCURRENCY) {
    if (signal.aborted) {
      return {
        db,
        scanned: processed,
        updated,
        deleted: deletedCount,
        aborted: true,
      };
    }

    const batch = toProcess.slice(i, i + PARSE_CONCURRENCY);
    const preparedBatch = await Promise.all(batch.map(prepareFileJob));

    for (const item of preparedBatch) {
      if (item.status === "aborted" || signal.aborted) {
        return {
          db,
          scanned: processed,
          updated,
          deleted: deletedCount,
          aborted: true,
        };
      }

      if (item.status === "unreadable") {
        processed++;
        emitProgress({ processed, total, changed: updated });
        continue;
      }

      if (item.status === "invalid") {
        if (item.existing) {
          db.exec("BEGIN IMMEDIATE TRANSACTION;");
          try {
            deleteSessionRows(db, item.file.path);
            db.exec("COMMIT;");
            deletedCount++;
          } catch {
            db.exec("ROLLBACK;");
          }
        }
        processed++;
        emitProgress({ processed, total, changed: updated });
        continue;
      }

      const parsed = item.parsed!;
      const encodedTokens = item.encodedTokens!;
      const createdAt = parsed.state.createdAt ?? item.file.mtimeMs;
      const modifiedAt = parsed.state.lastActivity ?? createdAt;
      const title = parsed.state.title || "(no messages)";

      db.exec("BEGIN IMMEDIATE TRANSACTION;");
      try {
        if (item.mode === "full" && item.existing) {
          deleteSessionRows(db, item.file.path);
        }

        upsertSessionStmt.run(
          item.file.path,
          parsed.state.id!,
          parsed.state.cwd,
          parsed.state.name ?? null,
          title,
          parsed.state.parentSession ?? null,
          parsed.state.summary ?? null,
          createdAt,
          modifiedAt,
          parsed.state.conversationCount,
          item.file.size,
          item.file.ino,
          item.file.mtimeMs,
          parsed.nextOffset,
          item.tailFingerprint ?? "",
          parsed.nextSeq,
        );

        for (let mIdx = 0; mIdx < parsed.messages.length; mIdx++) {
          const msg = parsed.messages[mIdx]!;
          const res = insertMessageStmt.run(
            item.file.path,
            parsed.state.id!,
            msg.seq,
            msg.entryId,
            msg.parentId ?? null,
            msg.role,
            msg.timestamp,
            msg.text,
          );
          const rowid = Number(res.lastInsertRowid);
          const tokens = encodedTokens[mIdx] ?? "";
          if (tokens !== "") {
            if (isToolRole(msg.role)) {
              insertToolsFtsStmt.run(rowid, tokens);
            } else {
              insertConvFtsStmt.run(rowid, tokens);
            }
          }
        }

        db.exec("COMMIT;");
        updated++;
      } catch (error) {
        db.exec("ROLLBACK;");
        throw error;
      }

      processed++;
      emitProgress({ processed, total, changed: updated });
    }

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

/**
 * Incrementally synchronizes the SQLite session index with `.jsonl` files in
 * `scope.sessionDir`.
 *
 * Uses per-directory single-flight deduplication so parallel tool calls share
 * a single scan/write pass instead of competing for SQLite write locks.
 * Canceling one caller's `AbortSignal` detaches only that caller; the shared
 * sync aborts only when every active waiter has canceled.
 */
export function syncIndex(
  scope: SessionScope,
  options: SyncIndexOptions = {},
): Promise<SyncIndexResult> {
  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    return Promise.resolve({
      db: undefined,
      scanned: 0,
      updated: 0,
      deleted: 0,
      aborted: true,
    });
  }

  const key = resolve(scope.sessionDir);
  let job = inFlightSyncs.get(key);

  if (!job) {
    const controller = new AbortController();
    const progressListeners = new Set<(progress: SyncProgress) => void>();
    const emitProgress = (progress: SyncProgress) => {
      for (const listener of progressListeners) {
        listener(progress);
      }
    };

    const sharedPromise = runSyncIndexInternal(
      scope,
      controller.signal,
      emitProgress,
    ).finally(() => {
      if (inFlightSyncs.get(key) === job) {
        inFlightSyncs.delete(key);
      }
    });

    job = {
      controller,
      promise: sharedPromise,
      progressListeners,
      activeWaiters: 0,
    };
    inFlightSyncs.set(key, job);
  }

  const activeJob = job;
  activeJob.activeWaiters++;
  if (options.onProgress) {
    activeJob.progressListeners.add(options.onProgress);
  }

  return new Promise<SyncIndexResult>((resolvePromise, rejectPromise) => {
    let settled = false;

    const cleanup = () => {
      if (options.onProgress) {
        activeJob.progressListeners.delete(options.onProgress);
      }
      callerSignal?.removeEventListener("abort", onCallerAbort);
    };

    const onCallerAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      activeJob.activeWaiters--;
      if (activeJob.activeWaiters <= 0) {
        activeJob.controller.abort();
      }
      resolvePromise({
        db: undefined,
        scanned: 0,
        updated: 0,
        deleted: 0,
        aborted: true,
      });
    };

    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    activeJob.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeJob.activeWaiters--;
        resolvePromise(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeJob.activeWaiters--;
        rejectPromise(error);
      },
    );
  });
}
