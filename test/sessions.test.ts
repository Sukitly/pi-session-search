import { chmod } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_TOOL_TEXT_CHARS,
  parseSessionIncremental,
  readSessionParentMap,
} from "../src/parser";
import {
  defaultSessionDir,
  listSessionFiles,
  normalizeCwd,
  resolveSessionScope,
  sessionCwdMatches,
} from "../src/sessions";
import {
  assistantLine,
  branchSummaryLine,
  compactionLine,
  header,
  makeTempDir,
  modelChangeLine,
  sessionFile,
  sessionInfoLine,
  systemLine,
  T0,
  type TempDir,
  toolCallOnlyLine,
  toolResultLine,
  userLine,
} from "./fixtures";

describe("sessions scope and path utilities", () => {
  it("encodes default session dir like pi does", () => {
    expect(defaultSessionDir("/Users/me/proj", "/Users/me/.pi/agent")).toBe(
      "/Users/me/.pi/agent/sessions/--Users-me-proj--",
    );
  });

  it("normalizes cwd paths and rejects empty header cwd", () => {
    expect(normalizeCwd("/Users/me/proj/")).toBe("/Users/me/proj");
    expect(normalizeCwd("")).toBe("");
    expect(sessionCwdMatches("/Users/me/proj/", "/Users/me/proj")).toBe(true);
    expect(sessionCwdMatches("", "/Users/me/proj")).toBe(false);
  });

  it("enables filterByCwd only for custom session directories", () => {
    const defaultScope = resolveSessionScope(
      "/Users/me/proj",
      undefined,
      "/Users/me/.pi/agent",
    );
    expect(defaultScope.filterByCwd).toBe(false);
    expect(defaultScope.sessionDir).toBe(
      "/Users/me/.pi/agent/sessions/--Users-me-proj--",
    );

    const explicitDefault = resolveSessionScope(
      "/Users/me/proj",
      defaultScope.sessionDir,
      "/Users/me/.pi/agent",
    );
    expect(explicitDefault.filterByCwd).toBe(false);

    const customScope = resolveSessionScope(
      "/Users/me/proj",
      "/tmp/shared-sessions",
      "/Users/me/.pi/agent",
    );
    expect(customScope.filterByCwd).toBe(true);
    expect(customScope.sessionDir).toBe("/tmp/shared-sessions");
  });
});

describe("listSessionFiles", () => {
  let dir: TempDir;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await chmod(dir.path, 0o700).catch(() => {});
    await dir.cleanup();
  });

  it("returns an empty array for a missing directory", async () => {
    expect(await listSessionFiles(`${dir.path}/missing`)).toEqual([]);
  });

  it("propagates permission errors instead of swallowing them", async () => {
    await dir.write("a.jsonl", sessionFile([header("a", "/p")]));
    await chmod(dir.path, 0o000);
    await expect(listSessionFiles(dir.path)).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("lists only top-level .jsonl files ordered by mtime descending", async () => {
    await dir.write("notes.txt", "ignored");
    await dir.write(
      "2026-01-01_a.jsonl",
      sessionFile([header("a", "/p")]),
      1_700_000_200_000,
    );
    await dir.write(
      "2026-01-02_b.jsonl",
      sessionFile([header("b", "/p")]),
      1_700_000_100_000,
    );
    const files = await listSessionFiles(dir.path);
    expect(files).toHaveLength(2);
    // Older filename with newer mtime must come first for progressive sync.
    expect(files[0]!.path.endsWith("2026-01-01_a.jsonl")).toBe(true);
    expect(files[1]!.path.endsWith("2026-01-02_b.jsonl")).toBe(true);
    expect(files[0]!.size).toBeGreaterThan(0);
    expect(files[0]!.ino).toBeGreaterThan(0);
  });
});

describe("parseSessionIncremental", () => {
  let dir: TempDir;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await dir.cleanup();
  });

  it("parses user, assistant, tool_call, and tool_result while excluding system and thinking", async () => {
    const file = await dir.write(
      "session.jsonl",
      sessionFile([
        header("s1", "/project/", "2026-01-01T00:00:00.000Z"),
        systemLine("2026-01-01T00:00:01.000Z"),
        userLine(
          [
            { type: "image", data: "A".repeat(20_000), mimeType: "image/png" },
            { type: "text", text: "First prompt past image" },
          ],
          "2026-01-01T00:00:02.000Z",
        ),
        assistantLine(
          "Visible answer",
          [
            { type: "thinking", thinking: "secret thinking content" },
            {
              type: "toolCall",
              id: "c1",
              name: "bash",
              arguments: { command: "ls -la" },
            },
          ],
          "2026-01-01T00:00:03.000Z",
        ),
        toolResultLine("file1.ts\nfile2.ts", "2026-01-01T00:00:04.000Z", {
          toolName: "bash",
          isError: true,
        }),
        sessionInfoLine("Named Session"),
      ]),
    );

    const parsed = await parseSessionIncremental({
      filePath: file,
      startOffset: 0,
      nextSeq: 1,
    });

    expect(parsed.state.id).toBe("s1");
    expect(parsed.state.cwd).toBe("/project");
    expect(parsed.state.title).toBe("First prompt past image");
    expect(parsed.state.name).toBe("Named Session");
    // Tool result timestamp (00:00:04) must NOT advance lastActivity beyond assistant (00:00:03).
    expect(parsed.state.lastActivity).toBe(
      Date.parse("2026-01-01T00:00:03.000Z"),
    );
    expect(parsed.state.conversationCount).toBe(2);

    expect(parsed.messages.map((m) => [m.seq, m.role])).toEqual([
      [1, "user"],
      [2, "assistant"],
      [3, "tool_call"],
      [4, "tool_result"],
    ]);
    expect(parsed.messages[1]!.text).toBe("Visible answer");
    expect(parsed.messages[2]!.text).toContain("[tool_call: bash]");
    expect(parsed.messages[2]!.text).toContain("ls -la");
    expect(parsed.messages[3]!.text).toContain("[tool_result: bash (error)]");
    expect(
      parsed.messages.some((m) => m.text.includes("secret thinking")),
    ).toBe(false);
    expect(parsed.messages.some((m) => m.text.includes("System prompt"))).toBe(
      false,
    );
  });

  it("resumes incrementally from exact byte offset and handles incomplete trailing writes", async () => {
    const file = await dir.write(
      "active.jsonl",
      `${header("s2", "/project", T0)}\n${userLine("Turn 1", "2026-01-01T00:01:00.000Z")}\n{"type":"message","partial`,
    );

    const first = await parseSessionIncremental({
      filePath: file,
      startOffset: 0,
      nextSeq: 1,
    });

    expect(first.messages).toHaveLength(1);
    expect(first.nextSeq).toBe(2);

    // Overwrite file cleanly with complete Turn 1 + Turn 2 at exact same prefix.
    const validPrefix = `${header("s2", "/project", T0)}\n${userLine("Turn 1", "2026-01-01T00:01:00.000Z")}\n`;
    expect(first.nextOffset).toBe(Buffer.byteLength(validPrefix, "utf8"));

    await dir.write(
      "active.jsonl",
      `${validPrefix}${assistantLine("Turn 2 reply", [], "2026-01-01T00:02:00.000Z")}\n${sessionInfoLine("")}\n`,
    );

    const second = await parseSessionIncremental({
      filePath: file,
      startOffset: first.nextOffset,
      nextSeq: first.nextSeq,
      initialState: first.state,
    });

    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]!.seq).toBe(2);
    expect(second.messages[0]!.text).toBe("Turn 2 reply");
    expect(second.state.lastActivity).toBe(
      Date.parse("2026-01-01T00:02:00.000Z"),
    );
    expect(second.state.name).toBeUndefined();
  });

  it("caps oversized tool_result payloads", async () => {
    const file = await dir.write(
      "big-tool.jsonl",
      sessionFile([
        header("big", "/project"),
        userLine("run"),
        toolCallOnlyLine("cat big.log"),
        toolResultLine("X".repeat(MAX_TOOL_TEXT_CHARS + 5000)),
      ]),
    );

    const parsed = await parseSessionIncremental({
      filePath: file,
      startOffset: 0,
      nextSeq: 1,
    });
    const toolMsg = parsed.messages.find((m) => m.role === "tool_result");
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.text.length).toBeLessThan(MAX_TOOL_TEXT_CHARS + 100);
    expect(toolMsg!.text).toContain("truncated");
  });

  it("extracts parentSession, compaction/branch summaries, and skips self-search tool echo", async () => {
    const selfCall = JSON.stringify({
      type: "message",
      id: "sc1",
      parentId: null,
      timestamp: T0,
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "c_self",
            name: "sessions_search",
            arguments: { query: "echo_keyword" },
          },
        ],
        timestamp: Date.parse(T0),
      },
    });
    const file = await dir.write(
      "l1.jsonl",
      sessionFile([
        header("l1", "/project", T0, "/sessions/parent-origin.jsonl"),
        userLine("Original question", T0),
        selfCall,
        toolResultLine("Found echo_keyword in history", T0, {
          toolName: "sessions_search",
        }),
        compactionLine("## Goal\n- Build Tandem local-first agent", T0, {
          id: "cmp1",
        }),
        branchSummaryLine("Explored alternative SQLite layout", T0, {
          id: "br1",
        }),
      ]),
    );

    const parsed = await parseSessionIncremental({
      filePath: file,
      startOffset: 0,
      nextSeq: 1,
    });

    expect(parsed.state.parentSession).toBe("/sessions/parent-origin.jsonl");
    expect(parsed.state.summary).toContain("Build Tandem local-first agent");
    expect(parsed.messages.map((m) => m.role)).toEqual([
      "user",
      "summary",
      "summary",
    ]);
    expect(parsed.messages[1]!.text).toContain("[compaction summary]");
    expect(parsed.messages[2]!.text).toContain("[branch summary]");
    expect(parsed.messages.some((m) => m.text.includes("echo_keyword"))).toBe(
      false,
    );
  });

  it("extracts full parentId map across non-message entries", async () => {
    const file = await dir.write(
      "tree.jsonl",
      sessionFile([
        header("tree", "/project"),
        userLine("root", T0, { id: "e1", parentId: null }),
        modelChangeLine(T0, { id: "m1", parentId: "e1" }),
        assistantLine("reply", [], T0, { id: "e2", parentId: "m1" }),
      ]),
    );

    const parents = await readSessionParentMap(file);
    expect(parents?.get("e1")).toBeNull();
    expect(parents?.get("m1")).toBe("e1");
    expect(parents?.get("e2")).toBe("m1");
  });

  it("prefers numeric message.timestamp over entry.timestamp to match pi /resume", async () => {
    const msgTs = Date.parse("2026-01-01T00:05:00.000Z");
    const entryTs = "2026-01-01T00:06:30.000Z";
    const line = JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: entryTs,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Completed reply" }],
        timestamp: msgTs,
      },
    });
    const file = await dir.write(
      "msg-ts.jsonl",
      sessionFile([header("msg-ts", "/project", T0), line]),
    );

    const parsed = await parseSessionIncremental({
      filePath: file,
      startOffset: 0,
      nextSeq: 1,
    });

    expect(parsed.state.lastActivity).toBe(msgTs);
    expect(parsed.messages[0]!.timestamp).toBe(msgTs);
  });
});
