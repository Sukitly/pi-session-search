import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RipgrepError, RipgrepUnavailableError } from "../src/ripgrep";
import type { SessionMatch, SessionMessage, SessionMeta } from "../src/types";
import {
  formatAge,
  type SearchFn,
  SessionSearchView,
  type UISearchResult,
} from "../src/ui";
import { makeMessage, makeSession } from "./fixtures";

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const KEY_DOWN = "\x1b[B";
const KEY_ENTER = "\r";
const KEY_ESCAPE = "\x1b";

const NOW = 1_700_000_000_000;

const messagesByPath = new Map<string, SessionMessage[]>([
  [
    "/s/recent.jsonl",
    [
      makeMessage("user", "please fix the useEffect loop", 1),
      makeMessage("assistant", "The useEffect dependency array is wrong.", 2),
    ],
  ],
  [
    "/s/middle.jsonl",
    [
      makeMessage("user", "search sessions by keyword", 1),
      makeMessage("assistant", "Use ripgrep for the scan.", 2),
    ],
  ],
  ["/s/old.jsonl", [makeMessage("user", "another useEffect question", 1)]],
]);

function sessions(): SessionMeta[] {
  return [
    makeSession({
      path: "/s/recent.jsonl",
      name: "Named session",
      title: "please fix the useEffect loop",
      modified: NOW - 60_000,
    }),
    makeSession({
      path: "/s/middle.jsonl",
      title: "search sessions by keyword",
      modified: NOW - 3 * 3_600_000,
    }),
    makeSession({
      path: "/s/old.jsonl",
      title: "another useEffect question",
      modified: NOW - 10 * 86_400_000,
    }),
  ];
}

const fakeSearch: SearchFn = async (query, metas): Promise<UISearchResult> => {
  if (query.kind !== "literal") throw new Error("fake supports literals");
  const needle = query.caseSensitive
    ? query.needle
    : query.needle.toLowerCase();
  const results: SessionMatch[] = [];
  for (const session of metas) {
    const matches = [];
    for (const message of messagesByPath.get(session.path) ?? []) {
      const haystack = query.caseSensitive
        ? message.text
        : message.text.toLowerCase();
      const ranges: [number, number][] = [];
      let index = haystack.indexOf(needle);
      while (index !== -1) {
        ranges.push([index, index + needle.length]);
        index = haystack.indexOf(needle, index + needle.length);
      }
      if (ranges.length > 0) {
        matches.push({ message, ranges, hitCount: ranges.length });
      }
    }
    if (matches.length > 0) {
      const hitCount = matches.reduce((sum, m) => sum + m.hitCount, 0);
      results.push({ session, matches, hitCount, capped: false });
    }
  }
  return { matches: results, truncated: 0 };
};

interface Harness {
  view: SessionSearchView;
  onSelect: ReturnType<typeof vi.fn>;
  onCancel: ReturnType<typeof vi.fn>;
  type(text: string): void;
  text(width?: number): string;
  settle(): Promise<void>;
}

const views: SessionSearchView[] = [];

function createView(
  options: { initialQuery?: string; search?: SearchFn } = {},
): Harness {
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  let pending = 0;
  const search: SearchFn = async (query, metas, signal) => {
    pending++;
    try {
      return await (options.search ?? fakeSearch)(query, metas, signal);
    } finally {
      pending--;
    }
  };
  const view = new SessionSearchView({
    theme: plainTheme,
    keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
    search,
    initialQuery: options.initialQuery,
    currentSessionPath: "/s/middle.jsonl",
    requestRender: () => {},
    onSelect,
    onCancel,
    now: () => NOW,
    debounceMs: 0,
  });
  views.push(view);
  return {
    view,
    onSelect,
    onCancel,
    type: (text) => {
      for (const char of text) view.handleInput(char);
    },
    text: (width = 100) => view.render(width).join("\n"),
    settle: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await vi.waitFor(() => {
        expect(pending).toBe(0);
        expect(view.render(100).join("\n")).not.toContain("Searching…");
      });
    },
  };
}

afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
});

describe("formatAge", () => {
  it("formats ages like pi's session selector", () => {
    expect(formatAge(NOW, NOW - 10_000)).toBe("now");
    expect(formatAge(NOW, NOW - 5 * 60_000)).toBe("5m");
    expect(formatAge(NOW, NOW - 3 * 3_600_000)).toBe("3h");
    expect(formatAge(NOW, NOW - 2 * 86_400_000)).toBe("2d");
    expect(formatAge(NOW, NOW - 20 * 86_400_000)).toBe("2w");
    expect(formatAge(NOW, NOW - 100 * 86_400_000)).toBe("3mo");
    expect(formatAge(NOW, NOW - 800 * 86_400_000)).toBe("2y");
  });
});

describe("SessionSearchView", () => {
  it("shows loading, then lists every session for an empty query", () => {
    const h = createView();
    expect(h.text()).toContain("Loading…");
    expect(h.text()).toContain("Loading sessions…");
    h.view.setSessions(sessions());
    const rendered = h.text();
    expect(rendered).toContain("Resume Session (Search)");
    expect(rendered).toContain("3 sessions");
    expect(h.view.getRows().map((r) => r.session.path)).toEqual([
      "/s/recent.jsonl",
      "/s/middle.jsonl",
      "/s/old.jsonl",
    ]);
    h.view.handleInput(KEY_DOWN);
    h.view.handleInput(KEY_ENTER);
    expect(h.onSelect).toHaveBeenCalledWith("/s/middle.jsonl");
  });

  it("applies the initial query and aligns preview matches to one column", async () => {
    const h = createView({ initialQuery: "useeffect" });
    h.view.setSessions(sessions());
    await h.settle();
    const rows = h.view.getRows();
    expect(rows.map((r) => r.session.path)).toEqual([
      "/s/recent.jsonl",
      "/s/old.jsonl",
    ]);
    const lines = h.view.render(100);
    const preview = lines.filter((line) => /^ {2} ?(you|pi) {2}/.test(line));
    expect(preview).toHaveLength(2);
    expect(preview[0]!.indexOf("useEffect")).toBe(
      preview[1]!.indexOf("useEffect"),
    );
  });

  it("keeps selection pinned to the latest top session until the user navigates", () => {
    const h = createView();
    const initial = sessions();
    h.view.setSessions(initial);
    expect(h.view.getSelectedSessionPath()).toBe("/s/recent.jsonl");

    // Simulate background sync discovering newer active sessions before any cursor move.
    const refreshed: SessionMeta[] = [
      makeSession({
        path: "/s/brand-new.jsonl",
        title: "brand new active session",
        modified: NOW,
      }),
      ...initial,
    ];
    h.view.setSessions(refreshed);
    expect(h.view.getSelectedSessionPath()).toBe("/s/brand-new.jsonl");
  });

  it("preserves the selected session across asynchronous setSessions refreshes", async () => {
    const h = createView({ initialQuery: "useeffect" });
    h.view.setSessions(sessions());
    await h.settle();
    h.view.handleInput(KEY_DOWN);
    expect(h.view.getSelectedSessionPath()).toBe("/s/old.jsonl");

    // Simulate background sync pushing updated sessions while a query is active.
    const reordered = [...sessions()].reverse();
    h.view.setSessions(reordered);
    await h.settle();
    expect(h.view.getSelectedSessionPath()).toBe("/s/old.jsonl");
  });

  it("narrows results while typing, cancels on Escape, and reports errors", async () => {
    const h = createView();
    h.view.setSessions(sessions());
    h.type("useEffect");
    await h.settle();
    expect(h.view.getRows()).toHaveLength(2);
    h.view.handleInput(KEY_ESCAPE);
    expect(h.onCancel).toHaveBeenCalledTimes(1);

    const failing: SearchFn = async (query) => {
      if (query.kind === "regex") {
        throw new RipgrepError(2, "error: unclosed group");
      }
      throw new RipgrepUnavailableError("missing");
    };
    const regex = createView({ search: failing, initialQuery: "re:(" });
    regex.view.setSessions(sessions());
    await regex.settle();
    expect(regex.text()).toContain("Invalid pattern: unclosed group");
  });

  it("renders a dimmed summary preview line when the selected session has a compaction summary", async () => {
    const withSummary = sessions().map((s, idx) =>
      idx === 0
        ? {
            ...s,
            summary: "## Goal\nFix React useEffect infinite loop in app.tsx.",
          }
        : s,
    );

    const emptyQuery = createView();
    emptyQuery.view.setSessions(withSummary);
    expect(emptyQuery.text(100)).toContain(
      "sum  Goal Fix React useEffect infinite loop in app.tsx.",
    );

    const activeQuery = createView({ initialQuery: "useeffect" });
    activeQuery.view.setSessions(withSummary);
    await activeQuery.settle();
    const lines = activeQuery.view.render(60);
    expect(lines.some((line) => line.includes("sum  Goal"))).toBe(true);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  it("keeps rendered lines within the viewport width", async () => {
    const h = createView({ initialQuery: "use" });
    h.view.setSessions(sessions());
    await h.settle();
    for (const width of [40, 80]) {
      for (const line of h.view.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
