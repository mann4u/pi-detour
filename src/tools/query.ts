/**
 * Read-only project tools: ls, find, grep and read.
 *
 * Each tool resolves paths through the project scope, refuses denied or
 * out-of-scope paths, and enforces the limits from DetourLimits.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { DEFAULT_LIMITS, type DetourLimits } from "../types.ts";
import {
  admitPath,
  isDeniedRelative,
  isDirectory,
  isRegularFile,
  walkScope,
  type ProjectScope,
  type WalkEntry,
} from "./scope.ts";

/** Files above this size are skipped by grep and reported as incomplete. */
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;

export interface ToolRuntime {
  scope: ProjectScope | undefined;
  limits: DetourLimits;
  /** Number of tool calls already made for the current question. */
  toolCalls: number;
  /** Set when the scope is unavailable; tools then fail with a clear message. */
  scopeError?: string;
}

export function createToolRuntime(scope: ProjectScope | undefined, limits: DetourLimits = DEFAULT_LIMITS): ToolRuntime {
  return { scope, limits, toolCalls: 0, scopeError: scope ? undefined : "项目根目录无法确认，文件工具已关闭" };
}

function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}

function errorResult(text: string): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details: { error: text }, isError: true };
}

function requireScope(runtime: ToolRuntime): ProjectScope {
  if (!runtime.scope) {
    throw new Error(runtime.scopeError ?? "项目根目录无法确认，文件工具已关闭");
  }
  return runtime.scope;
}

function noteLimits(runtime: ToolRuntime): string {
  return `（本次问题还可调用工具 ${Math.max(0, runtime.limits.maxToolCalls - runtime.toolCalls)} 次）`;
}

function isBinary(buffer: Buffer): boolean {
  const probe = buffer.subarray(0, 8192);
  for (let i = 0; i < probe.length; i++) {
    if (probe[i] === 0) return true;
  }
  return false;
}

/** True when a file's identity or modification state differs between two stats. */
export function fileIdentityChanged(
  before: Pick<fs.Stats, "dev" | "ino" | "size" | "mtimeMs" | "birthtimeMs">,
  after: Pick<fs.Stats, "dev" | "ino" | "size" | "mtimeMs" | "birthtimeMs">,
): boolean {
  return (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.birthtimeMs !== after.birthtimeMs
  );
}

export interface ReadRangeResult {
  ok: boolean;
  error?: string;
  text?: string;
  startLine?: number;
  lines?: number;
  totalLines?: number;
  truncated?: boolean;
  beyondEnd?: boolean;
}

export interface ReadFileDeps {
  statSync: typeof fs.statSync;
  readFileSync: typeof fs.readFileSync;
}

/**
 * Read a bounded line range from a regular file and discard the result when
 * the file identity changes between the before/after stats.
 */
export function readFileRange(
  absolute: string,
  relative: string,
  offsetInput: number | undefined,
  limitInput: number | undefined,
  limits: DetourLimits,
  deps: Partial<ReadFileDeps> = {},
  signal?: AbortSignal,
): ReadRangeResult {
  const statSync = deps.statSync ?? fs.statSync;
  const readFileSync = deps.readFileSync ?? fs.readFileSync;
  if (signal?.aborted) return { ok: false, error: "操作已停止" };
  const before = statSync(absolute);
  const offset = Math.max(1, Math.floor(offsetInput ?? 1));
  const maxLines = Math.max(1, Math.min(Math.floor(limitInput ?? limits.maxReadLines), limits.maxReadLines));
  let buffer: Buffer;
  try {
    buffer = readFileSync(absolute);
  } catch {
    return { ok: false, error: `无法读取文件：${relative}` };
  }
  const after = statSync(absolute);
  if (fileIdentityChanged(before, after)) {
    return { ok: false, error: `文件在读取期间发生变化，结果已丢弃，请重读：${relative}` };
  }
  if (signal?.aborted) return { ok: false, error: "操作已停止" };
  if (isBinary(buffer)) return { ok: false, error: `看起来是二进制文件：${relative}` };
  const allLines = buffer.toString("utf8").split("\n");
  if (buffer.length > 0 && buffer[buffer.length - 1] === 0x0a) allLines.pop();
  const slice = allLines.slice(offset - 1, offset - 1 + maxLines);
  const beyondEnd = offset - 1 >= allLines.length;
  const numbered = slice.map((line, index) => `${offset + index}: ${line}`);
  let text = numbered.join("\n");
  let truncated = offset - 1 + slice.length < allLines.length;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > limits.maxReadBytes) {
    let budget = limits.maxReadBytes;
    const cut: string[] = [];
    for (const line of numbered) {
      const size = Buffer.byteLength(line, "utf8") + 1;
      if (size > budget) break;
      cut.push(line);
      budget -= size;
    }
    text = cut.join("\n");
    truncated = true;
  }
  const header = `${relative}（第 ${offset} 行起，共 ${allLines.length} 行${beyondEnd ? "，已超出文件末尾" : ""}${truncated ? "，结果已截断" : ""}）`;
  const body = text.length ? `\n${text}` : "";
  return {
    ok: true,
    text: `${header}${body}`,
    startLine: offset,
    lines: slice.length,
    totalLines: allLines.length,
    truncated,
    beyondEnd,
  };
}

export interface SearchResult {
  matches: string[];
  truncated: boolean;
  skippedLarge: boolean;
  timedOut: boolean;
  aborted: boolean;
}

/** Search text in admitted files with bounded scanning time and file size. */
function searchText(
  scope: ProjectScope,
  start: string,
  pattern: RegExp,
  limits: DetourLimits,
  options: { deadline: number; glob?: RegExp; signal?: AbortSignal },
): SearchResult {
  const matches: string[] = [];
  let truncated = false;
  let skippedLarge = false;

  const result = walkScope(scope, start, {
    deadline: options.deadline,
    signal: options.signal,
    onEntry: (entry) => {
      if (options.glob && !options.glob.test(entry.relative)) return;
      if (!isRegularFile(entry.absolute)) return;
      let size: number;
      try {
        size = fs.statSync(entry.absolute).size;
      } catch {
        return;
      }
      if (size > MAX_SEARCH_FILE_BYTES) {
        skippedLarge = true;
        return;
      }
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(entry.absolute);
      } catch {
        return;
      }
      if (isBinary(buffer)) return;
      const lines = buffer.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (i % 512 === 0 && (options.signal?.aborted || Date.now() > options.deadline)) {
          truncated = true;
          return false;
        }
        const line = lines[i] as string;
        if (!pattern.test(line)) continue;
        matches.push(`${entry.relative}:${i + 1}: ${line.slice(0, 200).trimEnd()}`);
        if (matches.length >= limits.maxMatches) {
          truncated = true;
          return false;
        }
      }
      return;
    },
  });

  return { matches, truncated, skippedLarge, timedOut: result.timedOut, aborted: result.aborted };
}

function compilePattern(pattern: string, options: { ignoreCase?: boolean; literal?: boolean } = {}): RegExp {
  let source = options.literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
  return new RegExp(source, options.ignoreCase ? "i" : "");
}

function compileGlob(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`(^|/)${escaped}$`);
}

function resolveDirectory(
  scope: ProjectScope,
  target: string,
): { ok: true; absolute: string; relative: string } | { ok: false; reason: string } {
  if (target === "." || target === "") {
    return { ok: true, absolute: scope.root, relative: "." };
  }
  const admission = admitPath(scope, target);
  if (!admission.ok) return admission;
  if (!isDirectory(admission.absolute)) {
    return { ok: false, reason: `不是目录：${target}` };
  }
  return admission;
}

export function createReadOnlyTools(runtime: ToolRuntime): AgentTool<any>[] {
  const limits = () => runtime.limits;

  const lsTool: AgentTool<any> = {
    name: "ls",
    label: "ls",
    description: "List admitted entries of a project directory. Returns relative paths and kinds.",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Directory path, relative to the project cwd. Defaults to the project root." })),
    }),
    async execute(_toolCallId, params) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        const target = params.path ?? ".";
        const directory = resolveDirectory(scope, target);
        if (!directory.ok) return errorResult(directory.reason);
        const entries: WalkEntry[] = [];
        try {
          const names = fs.readdirSync(directory.absolute, { withFileTypes: true });
          for (const entry of names) {
            const absolute = path.join(directory.absolute, entry.name);
            const rel = path.relative(scope.root, absolute).split(path.sep).join("/");
            if (isDeniedRelative(rel)) continue;
            if (entry.isSymbolicLink()) {
              entries.push({ absolute, relative: rel, kind: "file" });
            } else if (entry.isDirectory()) {
              entries.push({ absolute, relative: rel, kind: "directory" });
            } else {
              entries.push({ absolute, relative: rel, kind: "file" });
            }
          }
        } catch {
          return errorResult(`无法读取目录：${target}`);
        }
        const sorted = entries.sort((a, b) => a.relative.localeCompare(b.relative));
        const shown = sorted.slice(0, limits().maxMatches);
        const truncated = sorted.length > shown.length;
        const lines = shown.map((entry) => (entry.kind === "directory" ? `${entry.relative}/` : entry.relative));
        const header = truncated
          ? `目录 ${target}（只显示前 ${shown.length} 项，共 ${sorted.length} 项）`
          : `目录 ${target}`;
        const text = `${header}${lines.length ? `\n${lines.join("\n")}` : "\n（空）"}\n${noteLimits(runtime)}`;
        return textResult(text, { entries: shown, truncated });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const findTool: AgentTool<any> = {
    name: "find",
    label: "find",
    description: "Find admitted files whose name matches a glob pattern, inside the project scope.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Filename glob, for example '*ranking*' or '*.ts'." }),
      path: Type.Optional(Type.String({ description: "Directory to search, defaults to the project root." })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        const start = resolveDirectory(scope, params.path ?? ".");
        if (!start.ok) return errorResult(start.reason);

        const pattern = compileGlob(params.pattern);
        const matches: string[] = [];
        const deadline = Date.now() + limits().maxScanMs;
        const result = walkScope(scope, start.absolute, {
          deadline,
          signal,
          onEntry: (entry) => {
            if (!pattern.test(entry.relative)) return;
            matches.push(entry.relative);
            if (matches.length >= limits().maxMatches) return false;
            return;
          },
        });
        matches.sort();
        const truncated = matches.length >= limits().maxMatches;
        const header = `匹配 ${matches.length} 个文件${truncated ? "（结果可能不完整）" : ""}${result.timedOut ? "（扫描超时，结果不完整）" : ""}${result.aborted ? "（已停止，结果不完整）" : ""}`;
        const text = `${header}${matches.length ? `\n${matches.join("\n")}` : ""}\n${noteLimits(runtime)}`;
        return textResult(text, { matches, truncated, timedOut: result.timedOut, aborted: result.aborted });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const grepTool: AgentTool<any> = {
    name: "grep",
    label: "grep",
    description: "Search admitted project files for a pattern. Returns path, line number and a short snippet.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Regular expression or literal text to search for." }),
      path: Type.Optional(Type.String({ description: "Directory to search, defaults to the project root." })),
      glob: Type.Optional(Type.String({ description: "Only search files whose name matches this glob." })),
      ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search." })),
      literal: Type.Optional(Type.Boolean({ description: "Treat the pattern as literal text." })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        let regex: RegExp;
        try {
          regex = compilePattern(params.pattern, { ignoreCase: params.ignoreCase, literal: params.literal });
        } catch {
          return errorResult(`无效的搜索模式：${params.pattern}`);
        }
        const start = resolveDirectory(scope, params.path ?? ".");
        if (!start.ok) return errorResult(start.reason);

        const deadline = Date.now() + limits().maxScanMs;
        const result = searchText(scope, start.absolute, regex, limits(), {
          deadline,
          glob: params.glob ? compileGlob(params.glob) : undefined,
          signal,
        });
        const header = `匹配 ${result.matches.length} 处${result.truncated ? "（结果可能不完整）" : ""}${result.skippedLarge ? "（部分文件过大已跳过，结果不完整）" : ""}${result.timedOut ? "（扫描超时，结果不完整）" : ""}${result.aborted ? "（已停止，结果不完整）" : ""}`;
        const text = `${header}${result.matches.length ? `\n${result.matches.join("\n")}` : ""}\n${noteLimits(runtime)}`;
        return textResult(text, result);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const readTool: AgentTool<any> = {
    name: "read",
    label: "read",
    description: "Read lines from an admitted project file. Returns numbered lines with truncation markers.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to the project cwd." }),
      offset: Type.Optional(Type.Number({ description: "First line to read, 1-based." })),
      limit: Type.Optional(Type.Number({ description: "Number of lines to read." })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        if (signal?.aborted) return errorResult("操作已停止");
        const admission = admitPath(scope, params.path);
        if (!admission.ok) return errorResult(admission.reason);
        if (!isRegularFile(admission.absolute)) return errorResult(`不是普通文件：${admission.relative}`);
        const result = readFileRange(
          admission.absolute,
          admission.relative,
          params.offset,
          params.limit,
          limits(),
          {},
          signal,
        );
        if (!result.ok) return errorResult(result.error ?? "读取失败");
        return textResult(`${result.text}\n${noteLimits(runtime)}`, {
          path: admission.relative,
          startLine: result.startLine,
          lines: result.lines,
          totalLines: result.totalLines,
          truncated: result.truncated,
          beyondEnd: result.beyondEnd,
        });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [lsTool, findTool, grepTool, readTool] as AgentTool<any>[];
}
