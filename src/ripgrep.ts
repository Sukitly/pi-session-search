import { spawn } from "node:child_process";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export class RipgrepUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RipgrepUnavailableError";
  }
}

/** rg exited with an error, for example an invalid regex. */
export class RipgrepError extends Error {
  readonly code: number | null;
  readonly stderr: string;

  constructor(code: number | null, stderr: string) {
    super(summarizeStderr(stderr) || `ripgrep exited with ${code}`);
    this.name = "RipgrepError";
    this.code = code;
    this.stderr = stderr;
  }
}

function summarizeStderr(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const detail = lines.find((line) => line.startsWith("error:"));
  const chosen = detail ?? lines[0] ?? "";
  return chosen.replace(/^(?:rg: |error: )/, "");
}

export class AbortError extends Error {
  constructor() {
    super("Aborted");
    this.name = "AbortError";
  }
}

export interface RipgrepOptions {
  /** Written to rg's stdin; rg searches stdin when no paths are given. */
  input?: string;
  signal?: AbortSignal;
  /** Executable override, mainly for tests. */
  command?: string;
}

export const RIPGREP_BASE_ARGS = [
  "--no-config",
  "--no-messages",
  "--no-ignore",
  "--hidden",
  "--color",
  "never",
];

/**
 * Candidate executables. pi downloads ripgrep for its own grep tool into
 * `<agentDir>/bin`, so that copy is tried after PATH.
 */
export function ripgrepCandidates(): string[] {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return ["rg", join(getAgentDir(), "bin", `rg${suffix}`)];
}

let resolvedCommand: string | undefined;

export async function runRipgrep(
  args: readonly string[],
  options: RipgrepOptions = {},
): Promise<string> {
  if (options.command) return spawnRipgrep(options.command, args, options);

  const rest = ripgrepCandidates().filter(
    (candidate) => candidate !== resolvedCommand,
  );
  const candidates = resolvedCommand ? [resolvedCommand, ...rest] : rest;

  for (const candidate of candidates) {
    try {
      const output = await spawnRipgrep(candidate, args, options);
      resolvedCommand = candidate;
      return output;
    } catch (error) {
      if (!(error instanceof RipgrepUnavailableError)) throw error;
    }
  }

  resolvedCommand = undefined;
  throw new RipgrepUnavailableError(
    `ripgrep (rg) not found. Looked for: ${candidates.join(", ")}`,
  );
}

function spawnRipgrep(
  command: string,
  args: readonly string[],
  options: RipgrepOptions,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new AbortError());
      return;
    }

    const child = spawn(command, [...RIPGREP_BASE_ARGS, ...args], {
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () => {
      child.kill();
      settle(() => reject(new AbortError()));
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    child.once("error", (error: NodeJS.ErrnoException) => {
      settle(() =>
        reject(
          error.code === "ENOENT"
            ? new RipgrepUnavailableError(`ripgrep not found at ${command}`)
            : new RipgrepError(null, error.message),
        ),
      );
    });

    child.once("close", (code) => {
      settle(() => {
        if (code === 0 || code === 1) {
          resolve(Buffer.concat(stdout).toString("utf8"));
        } else {
          reject(
            new RipgrepError(code, Buffer.concat(stderr).toString("utf8")),
          );
        }
      });
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // rg may exit before consuming all input; the close handler reports.
      });
      child.stdin.end(options.input);
    }
  });
}

export interface RipgrepSubmatch {
  /** UTF-8 byte offsets within the line. */
  start: number;
  end: number;
}

export interface RipgrepJsonMatch {
  lineNumber: number;
  submatches: RipgrepSubmatch[];
}

/** Parses `rg --json` output, keeping only match records with non-empty ranges. */
export function parseRipgrepJson(output: string): RipgrepJsonMatch[] {
  const matches: RipgrepJsonMatch[] = [];
  for (const line of output.split("\n")) {
    if (!line.startsWith('{"type":"match"')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null) continue;
    const data = (record as { data?: unknown }).data;
    if (typeof data !== "object" || data === null) continue;
    const { line_number: lineNumber, submatches } = data as {
      line_number?: unknown;
      submatches?: unknown;
    };
    if (typeof lineNumber !== "number" || !Array.isArray(submatches)) continue;
    const ranges: RipgrepSubmatch[] = [];
    for (const submatch of submatches) {
      if (typeof submatch !== "object" || submatch === null) continue;
      const { start, end } = submatch as { start?: unknown; end?: unknown };
      if (typeof start === "number" && typeof end === "number" && end > start) {
        ranges.push({ start, end });
      }
    }
    matches.push({ lineNumber, submatches: ranges });
  }
  return matches;
}

/**
 * Escapes text for ripgrep's regex syntax. Every ASCII punctuation character
 * may be backslash-escaped except `<` and `>`, which are word-boundary
 * assertions when escaped and literal otherwise.
 */
export function escapeRipgrepRegex(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    const punctuation =
      code >= 33 && code <= 126 && !/[A-Za-z0-9<>]/.test(char);
    out += punctuation ? `\\${char}` : char;
  }
  return out;
}
