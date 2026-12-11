import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syncIndex } from "../src/indexer";
import { RipgrepError, RipgrepUnavailableError } from "../src/ripgrep";
import {
  buildSnippet,
  byteRangesToCharRanges,
  listSessionsFromDb,
  literalHits,
  MAX_RANGES_PER_DOCUMENT,
  matchMessageLiteral,
  parseQuery,
  readSessionWindow,
  searchSessions,
} from "../src/search";
import type { SessionScope } from "../src/types";
import {
  assistantLine,
  branchSummaryLine,
  compactionLine,
  hasRipgrep,
  header,
  hiddenMentionLine,
  makeTempDir,
  modelChangeLine,
  sessionFile,
  T0,
  type TempDir,
  toolCallOnlyLine,
  toolResultLine,
  userLine,
} from "./fixtures";

describe("parseQuery", () => {
  it("treats blank input as empty", () => {
    expect(parseQuery("")).toEqual({ kind: "empty" });
    expect(parseQuery("   ")).toEqual({ kind: "empty" });
    expect(parseQuery("re:")).toEqual({ kind: "empty" });
    expect(parseQuery("re:   ")).toEqual({ kind: "empty" });
  });

  it("uses smart case for literals and regexes while ignoring escapes", () => {
    expect(parseQuery(" foo bar ")).toEqual({
      kind: "literal",
      needle: "foo bar",
      caseSensitive: false,
    });
    expect(parseQuery("Foo")).toMatchObject({ caseSensitive: true });
    expect(parseQuery("re:\\S+")).toMatchObject({ caseSensitive: false });
    expect(parseQuery("re:Foo")).toMatchObject({ caseSensitive: true });
  });
});

describe("literalHits and matchMessageLiteral", () => {
  it("counts all occurrences while keeping bounded ranges", () => {
    const hits = literalHits("x ".repeat(50), "x", false, 20);
    expect(hits.total).toBe(50);
    expect(hits.ranges).toHaveLength(20);
  });

  it("does not let a frequent first term starve later terms", () => {
    const text = `${"foo ".repeat(40)}middle target`;
    const hits = matchMessageLiteral(
      text,
      "foo target",
      ["foo", "target"],
      false,
      20,
    );
    expect(hits.total).toBe(41);
    const hasTarget = hits.ranges.some(
      ([s, e]) => text.slice(s, e) === "target",
    );
    expect(hasTarget).toBe(true);
  });

  it("folds Unicode case consistently", () => {
    const hits = literalHits("temperature 100\u212A", "k", false, 20);
    expect(hits.total).toBe(1);
  });
});

describe("byteRangesToCharRanges and buildSnippet", () => {
  it("maps UTF-8 byte offsets to JS character indices", () => {
    const text = "héllo 数据库 x";
    const bytes = Buffer.from(text, "utf8");
    const start = bytes.indexOf(Buffer.from("数据库"));
    expect(
      byteRangesToCharRanges(text, [
        { start, end: start + 9 },
        { start: 0, end: 1 },
        { start: 5, end: 3 },
      ]),
    ).toEqual([
      [6, 9],
      [0, 1],
    ]);
  });

  it("flattens whitespace and reports clipping flags", () => {
    const text = "line one\n\n  line two has the   match here\nline three";
    const start = text.indexOf("match");
    expect(buildSnippet(text, [start, start + 5], 12, 6)).toEqual({
      before: "o has the ",
      match: "match",
      after: " here",
      clippedStart: true,
      clippedEnd: true,
    });
  });
});

describe("searchSessions and readSessionWindow", () => {
  let dir: TempDir;
  let scope: SessionScope;

  beforeEach(async () => {
    dir = await makeTempDir();
    scope = { cwd: "/project", sessionDir: dir.path, filterByCwd: false };

    await dir.write(
      "recent.jsonl",
      sessionFile([
        header("recent", "/project", "2026-05-01T00:00:00.000Z"),
        userLine(
          'please fix the useEffect loop in "app.tsx"',
          "2026-05-01T00:00:00.000Z",
          { id: "r1", parentId: null },
        ),
        assistantLine(
          "The useEffect dependency array is wrong. USEEFFECT! Check a.b and ===",
          [{ type: "thinking", thinking: "useEffect thinking only" }],
          "2026-05-01T00:00:01.000Z",
          { id: "r2", parentId: "r1" },
        ),
        toolCallOnlyLine("grep prc_v2 src/db.ts", "2026-05-01T00:00:02.000Z", {
          id: "r3",
          parentId: "r2",
        }),
        toolResultLine(
          "items_g2 column prc_v2 error",
          "2026-05-01T00:00:03.000Z",
          {
            id: "r4",
            parentId: "r3",
          },
        ),
        userLine("数据库 迁移方案", "2026-05-01T00:00:04.000Z", {
          id: "r5",
          parentId: "r4",
        }),
        hiddenMentionLine("secret_hidden_token", "2026-05-01T00:00:05.000Z"),
      ]),
    );

    await dir.write(
      "old.jsonl",
      sessionFile([
        header("old", "/project", T0),
        userLine("我在家上网吧, 没有数据库仓库, 只有数据仓库和 axb", T0, {
          id: "o1",
          parentId: null,
        }),
        assistantLine("line two mentions useeffect once", [], T0, {
          id: "o2",
          parentId: "o1",
        }),
      ]),
    );
  });

  afterEach(async () => {
    await dir.cleanup();
  });

  it("enforces smart case sensitivity, punctuation literals, CJK phrases, and as-you-type prefix matching", async () => {
    const { db } = await syncIndex(scope);
    expect(db).toBeDefined();

    // Case-insensitive literal
    const insensitive = await searchSessions(db!, scope, {
      query: parseQuery("useeffect"),
    });
    expect(insensitive.matches.map((m) => m.session.id)).toEqual([
      "recent",
      "old",
    ]);
    expect(insensitive.matches[0]!.hitCount).toBe(3);

    // Smart case-sensitive literal
    const sensitive = await searchSessions(db!, scope, {
      query: parseQuery("USEEFFECT"),
    });
    expect(sensitive.matches).toHaveLength(1);
    expect(sensitive.matches[0]!.session.id).toBe("recent");
    expect(sensitive.matches[0]!.hitCount).toBe(1);

    // Exact punctuation literals
    const dotMatch = await searchSessions(db!, scope, {
      query: parseQuery("a.b"),
    });
    expect(dotMatch.matches.map((m) => m.session.id)).toEqual(["recent"]);

    const quoteMatch = await searchSessions(db!, scope, {
      query: parseQuery('"app.tsx"'),
    });
    expect(quoteMatch.matches).toHaveLength(1);
    expect(quoteMatch.matches[0]!.matches[0]!.ranges).toEqual([[33, 42]]);

    // Pure punctuation query
    const eqMatch = await searchSessions(db!, scope, {
      query: parseQuery("==="),
    });
    expect(eqMatch.matches.map((m) => m.session.id)).toEqual(["recent"]);

    // Contiguous 3-char CJK phrase matches "数据库" in recent and "数据库仓库" in old,
    // while "数据仓库" alone does not false-match "数据库".
    const cnPhrase = await searchSessions(db!, scope, {
      query: parseQuery("迁移方案"),
    });
    expect(cnPhrase.matches.map((m) => m.session.id)).toEqual(["recent"]);

    // Single CJK char recall (trailing char "吧" and leading char "网")
    const singleChar = await searchSessions(db!, scope, {
      query: parseQuery("吧"),
    });
    expect(singleChar.matches.map((m) => m.session.id)).toEqual(["old"]);

    // Multi-word CJK AND query matches separated terms without noisy OR fallback
    const multiCn = await searchSessions(db!, scope, {
      query: parseQuery("我在 网吧"),
    });
    expect(multiCn.matches.map((m) => m.session.id)).toEqual(["old"]);

    // As-you-type trailing prefix matching (for /rs)
    const prefix = await searchSessions(db!, scope, {
      query: parseQuery("useeff"),
      prefixLastToken: true,
    });
    expect(prefix.matches.map((m) => m.session.id)).toEqual(["recent", "old"]);
  });

  it("excludes tool trajectories by default and includes them when includeTools is true", async () => {
    const { db } = await syncIndex(scope);

    const defaultRes = await searchSessions(db!, scope, {
      query: parseQuery("prc_v2"),
    });
    expect(defaultRes.matches).toHaveLength(0);

    const withTools = await searchSessions(db!, scope, {
      query: parseQuery("prc_v2"),
      includeTools: true,
    });
    expect(withTools.matches).toHaveLength(1);
    expect(
      withTools.matches[0]!.matches.map((m) => m.message.role).sort(),
    ).toEqual(["tool_call", "tool_result"]);

    const toolResultOnly = await searchSessions(db!, scope, {
      query: parseQuery("prc_v2"),
      role: "tool_result",
    });
    expect(toolResultOnly.matches[0]!.matches).toHaveLength(1);
    expect(toolResultOnly.matches[0]!.matches[0]!.message.role).toBe(
      "tool_result",
    );
  });

  it("ranks sessions accurately using true BM25 term frequency and reports real truncation", async () => {
    await dir.write(
      "tf-high.jsonl",
      sessionFile([
        header("tf-high", "/project", T0),
        userLine(`${"alpha ".repeat(15)}context words here`, T0),
      ]),
    );
    await dir.write(
      "tf-low.jsonl",
      sessionFile([
        header("tf-low", "/project", "2026-06-01T00:00:00.000Z"),
        userLine(
          "alpha context words here plus extra filler words here",
          "2026-06-01T00:00:00.000Z",
        ),
      ]),
    );

    const { db } = await syncIndex(scope);
    const res = await searchSessions(db!, scope, {
      query: parseQuery("alpha"),
      limit: 1,
    });
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]!.session.id).toBe("tf-high");
    expect(res.truncated).toBe(true);
    expect(res.truncatedSessions).toBe(1);

    // sortBy: "recent" ranks by latest activity descending regardless of BM25 score.
    const recentFirst = await searchSessions(db!, scope, {
      query: parseQuery("alpha"),
      sortBy: "recent",
    });
    expect(recentFirst.matches.map((m) => m.session.id)).toEqual([
      "tf-low",
      "tf-high",
    ]);

    const recentLimited = await searchSessions(db!, scope, {
      query: parseQuery("alpha"),
      sortBy: "recent",
      limit: 1,
    });
    expect(recentLimited.matches.map((m) => m.session.id)).toEqual(["tf-low"]);
    expect(recentLimited.truncated).toBe(true);
    expect(recentLimited.truncatedSessions).toBe(1);
  });

  it("orders merged single-message and cross-turn matches by latest activity in recent mode", async () => {
    await dir.write(
      "old-single.jsonl",
      sessionFile([
        header("old-single", "/project", "2026-01-01T00:00:00.000Z"),
        userLine("mercury venus in one turn", "2026-01-01T00:01:00.000Z"),
      ]),
    );
    await dir.write(
      "new-cross.jsonl",
      sessionFile([
        header("new-cross", "/project", "2026-08-01T00:00:00.000Z"),
        userLine("mercury in turn one", "2026-08-01T00:01:00.000Z"),
        assistantLine("venus in turn two", [], "2026-08-01T00:02:00.000Z"),
      ]),
    );

    const { db } = await syncIndex(scope);

    // Relevance mode keeps single-message match ahead of cross-turn fallback.
    const byRelevance = await searchSessions(db!, scope, {
      query: parseQuery("mercury venus"),
    });
    expect(byRelevance.matches.map((m) => m.session.id)).toEqual([
      "old-single",
      "new-cross",
    ]);

    // Recent mode strictly orders by latest activity descending across both stages.
    const byRecent = await searchSessions(db!, scope, {
      query: parseQuery("mercury venus"),
      sortBy: "recent",
    });
    expect(byRecent.matches.map((m) => m.session.id)).toEqual([
      "new-cross",
      "old-single",
    ]);

    // Even when limit=1 and Stage 1 has a match, recent mode surfaces the newer cross-turn match.
    const byRecentLimit1 = await searchSessions(db!, scope, {
      query: parseQuery("mercury venus"),
      sortBy: "recent",
      limit: 1,
    });
    expect(byRecentLimit1.matches.map((m) => m.session.id)).toEqual([
      "new-cross",
    ]);
    expect(byRecentLimit1.truncated).toBe(true);
    expect(byRecentLimit1.truncatedSessions).toBe(1);
  });

  it("supports date range filters on listSessionsFromDb and searchSessions", async () => {
    const { db } = await syncIndex(scope);

    const listed = listSessionsFromDb(db!, scope, {
      since: "2026-05-01",
      until: "2026-05-01",
    });
    expect(listed.sessions.map((s) => s.id)).toEqual(["recent"]);

    const searched = await searchSessions(db!, scope, {
      query: parseQuery("useeffect"),
      since: "2026-04-01",
    });
    expect(searched.matches.map((m) => m.session.id)).toEqual(["recent"]);
  });

  it("preserves untruncated hitCount when a single message has > MAX_RANGES_PER_DOCUMENT hits", async () => {
    await dir.write(
      "many.jsonl",
      sessionFile([
        header("many", "/project"),
        userLine(`${"hit ".repeat(50)}done`),
      ]),
    );
    const { db } = await syncIndex(scope);
    const res = await searchSessions(db!, scope, { query: parseQuery("hit") });
    expect(res.matches[0]!.hitCount).toBe(50);
    expect(res.matches[0]!.matches[0]!.hitCount).toBe(50);
    expect(res.matches[0]!.matches[0]!.ranges).toHaveLength(
      MAX_RANGES_PER_DOCUMENT,
    );
  });

  it("reads verbatim windows by seq, aroundEntryId, and branchOnly across non-message nodes", async () => {
    await dir.write(
      "branched.jsonl",
      sessionFile([
        header("branched", "/project", T0),
        userLine("Root prompt", "2026-05-01T00:00:00.000Z", {
          id: "b1",
          parentId: null,
        }),
        assistantLine(
          "Abandoned branch answer",
          [],
          "2026-05-01T00:01:00.000Z",
          {
            id: "b_abandoned",
            parentId: "b1",
          },
        ),
        modelChangeLine("2026-05-01T00:02:00.000Z", {
          id: "mc1",
          parentId: "b1",
        }),
        assistantLine("Active branch answer", [], "2026-05-01T00:03:00.000Z", {
          id: "b2",
          parentId: "mc1",
        }),
        userLine("Follow-up on active branch", "2026-05-01T00:04:00.000Z", {
          id: "b3",
          parentId: "b2",
        }),
      ]),
    );

    const { db } = await syncIndex(scope);

    // Full seq range includes abandoned branch
    const allMsgs = await readSessionWindow(db!, scope, {
      sessionId: "branched",
      fromSeq: 1,
      toSeq: 10,
    });
    expect(allMsgs.messages.map((m) => m.entryId)).toEqual([
      "b1",
      "b_abandoned",
      "b2",
      "b3",
    ]);

    // branchOnly follows b3 -> b2 -> mc1 (model_change) -> b1, skipping b_abandoned
    const branchOnly = await readSessionWindow(db!, scope, {
      sessionId: "branched",
      branchOnly: true,
    });
    expect(branchOnly.messages.map((m) => m.entryId)).toEqual([
      "b1",
      "b2",
      "b3",
    ]);

    // branchOnly + aroundEntryId must preserve descendants on the same branch
    // so `after` still returns subsequent turns.
    const branchAround = await readSessionWindow(db!, scope, {
      sessionId: "branched",
      aroundEntryId: "b2",
      before: 1,
      after: 1,
      branchOnly: true,
    });
    expect(branchAround.messages.map((m) => m.entryId)).toEqual([
      "b1",
      "b2",
      "b3",
    ]);
    expect(branchAround.hasMoreBefore).toBe(false);
    expect(branchAround.hasMoreAfter).toBe(false);

    // aroundEntryId windowing without branchOnly
    const around = await readSessionWindow(db!, scope, {
      sessionId: "branched",
      aroundEntryId: "b2",
      before: 1,
      after: 1,
    });
    expect(around.messages.map((m) => m.entryId)).toEqual([
      "b_abandoned",
      "b2",
      "b3",
    ]);
    expect(around.hasMoreBefore).toBe(true);
    expect(around.hasMoreAfter).toBe(false);
  });

  it.skipIf(!hasRipgrep())(
    "supports re: regex search with role filtering, includeTools, and error reporting",
    async () => {
      const { db } = await syncIndex(scope);

      const userOnly = await searchSessions(db!, scope, {
        query: parseQuery("re:use(effect|state)"),
        role: "user",
      });
      expect(userOnly.matches).toHaveLength(1);
      expect(userOnly.matches[0]!.session.id).toBe("recent");
      expect(
        userOnly.matches[0]!.matches.every((m) => m.message.role === "user"),
      ).toBe(true);

      const toolsRegex = await searchSessions(db!, scope, {
        query: parseQuery("re:items_g[0-9]+"),
        includeTools: true,
      });
      expect(toolsRegex.matches).toHaveLength(1);
      expect(toolsRegex.matches[0]!.matches[0]!.message.role).toBe(
        "tool_result",
      );

      await expect(
        searchSessions(db!, scope, { query: parseQuery("re:(unclosed") }),
      ).rejects.toBeInstanceOf(RipgrepError);

      await expect(
        searchSessions(db!, scope, {
          query: parseQuery("re:use"),
          ripgrepCommand: "pi-session-search-missing-rg",
        }),
      ).rejects.toBeInstanceOf(RipgrepUnavailableError);
    },
  );

  it("supports CamelCase sub-word matching, cross-turn multi-word intersection, compaction summaries, and excludeSessionPath", async () => {
    const crossPath = await dir.write(
      "cross.jsonl",
      sessionFile([
        header("cross", "/project", "2026-06-01T00:00:00.000Z"),
        userLine("Should I switch to Ghostty?", "2026-06-01T00:01:00.000Z"),
        assistantLine(
          "Yes, configure window-colorspace = display-p3 for warm colors.",
          [],
          "2026-06-01T00:02:00.000Z",
        ),
        compactionLine(
          "## Goal\nMigrate terminal stack to Ghostty with wide gamut rendering.",
          "2026-06-01T00:03:00.000Z",
        ),
        branchSummaryLine(
          "Abandoned Alacritty latency profiling branch.",
          "2026-06-01T00:04:00.000Z",
        ),
      ]),
    );

    const { db } = await syncIndex(scope);

    // CamelCase sub-word match ("effect" matches "useEffect")
    const camel = await searchSessions(db!, scope, {
      query: parseQuery("effect"),
    });
    expect(camel.matches.map((m) => m.session.id)).toContain("recent");

    // Cross-turn multi-word query ("Ghostty" in turn 1 + "display-p3" in turn 2)
    const crossTurn = await searchSessions(db!, scope, {
      query: parseQuery("Ghostty display-p3"),
    });
    expect(crossTurn.matches.map((m) => m.session.id)).toEqual(["cross"]);
    expect(crossTurn.matches[0]!.matches).toHaveLength(2);

    // Cross-turn query mixing a regular token and a pure-punctuation token
    await dir.write(
      "cross-punct.jsonl",
      sessionFile([
        header("cross-punct", "/project", "2026-06-02T00:00:00.000Z"),
        userLine("Checking Ghostty config", "2026-06-02T00:01:00.000Z"),
        assistantLine(
          "Strict equality uses === here.",
          [],
          "2026-06-02T00:02:00.000Z",
        ),
      ]),
    );
    const { db: db2 } = await syncIndex(scope);
    const crossPunct = await searchSessions(db2!, scope, {
      query: parseQuery("Ghostty ==="),
    });
    expect(crossPunct.matches.map((m) => m.session.id)).toEqual([
      "cross-punct",
    ]);
    expect(crossPunct.matches[0]!.matches).toHaveLength(2);

    // Compaction & branch summaries are searchable by default and via role="summary"
    const summaryHit = await searchSessions(db!, scope, {
      query: parseQuery("Alacritty profiling"),
      role: "summary",
    });
    expect(summaryHit.matches.map((m) => m.session.id)).toEqual(["cross"]);
    expect(summaryHit.matches[0]!.matches[0]!.message.role).toBe("summary");

    // excludeSessionPath omits the active session while keeping other matches
    const excluded = await searchSessions(db2!, scope, {
      query: parseQuery("Ghostty"),
      excludeSessionPath: crossPath,
    });
    expect(excluded.matches.map((m) => m.session.id)).toEqual(["cross-punct"]);
  });

  it.skipIf(!hasRipgrep())(
    "preserves multiline ^ and $ anchors with accurate character offsets in re: mode",
    async () => {
      await dir.write(
        "multiline.jsonl",
        sessionFile([
          header("multiline", "/project", "2026-07-01T00:00:00.000Z"),
          userLine("第一行\nLineTwo\n第三行", "2026-07-01T00:00:01.000Z"),
        ]),
      );
      const { db } = await syncIndex(scope);

      const res = await searchSessions(db!, scope, {
        query: parseQuery("re:^LineTwo$"),
      });
      expect(res.matches.map((m) => m.session.id)).toEqual(["multiline"]);
      const dm = res.matches[0]!.matches[0]!;
      const [start, end] = dm.ranges[0]!;
      expect(dm.message.text.slice(start, end)).toBe("LineTwo");
    },
  );
});
