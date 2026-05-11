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
import { DEFAULT_LIMITS, type DetourLimits, type ToolName } from "../types.ts";
import {
  admitPath,
  isDeniedRelative,
  isDirectory,
  isRegularFile,
  walkScope,
  type ProjectScope,
  type WalkEntry,
} from "./scope.ts";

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

/** Search text in admitted files with bounded scanning time. */
function searchText(
  scope: ProjectScope,
  start: string,
  pattern: RegExp,
  limits: DetourLimits,
  options: { deadline: number; glob?: RegExp; maxMatches?: number },
): { matches: string[]; truncated: boolean; timedOut: boolean } {
  const matches: string[] = [];
  const deadline = options.deadline;
  let truncated = false;

  const result = walkScope(scope, start, {
    deadline,
    onEntry: (entry) => {
      if (entry.kind !== "file") return;
      if (options.glob && !options.glob.test(entry.relative)) return;
      if (!isRegularFile(entry.absolute)) return;
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(entry.absolute);
      } catch {
        return;
      }
      if (isBinary(buffer)) return;
      const lines = buffer.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string;
        if (!pattern.test(line)) continue;
        matches.push(`${entry.relative}:${i + 1}: ${line.slice(0, 200).trimEnd()}`);
        if (matches.length >= (options.maxMatches ?? limits.maxMatches)) {
          truncated = true;
          return false;
        }
      }
      return;
    },
  });

  return { matches, truncated, timedOut: result.timedOut };
}

function compilePattern(pattern: string, options: { ignoreCase?: boolean; literal?: boolean } = {}): RegExp {
  let source = options.literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
  return new RegExp(source, options.ignoreCase ? "i" : "");
}

function compileGlob(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`(^|/)${escaped}$`);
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
        const base = target === "." ? scope.root : admitPath(scope, target);
        if (base !== null && typeof base === "object" && "ok" in base && !base.ok) {
          return errorResult(base.reason);
        }
        const directory = target === "." ? scope.root : (base as { absolute: string }).absolute;
        if (!isDirectory(directory)) {
          return errorResult(`不是目录：${target}`);
        }
        const entries: WalkEntry[] = [];
        try {
          const names = fs.readdirSync(directory, { withFileTypes: true });
          for (const entry of names) {
            const absolute = path.join(directory, entry.name);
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
    async execute(_toolCallId, params) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        const start = params.path ? admitPath(scope, params.path) : ({ ok: true, absolute: scope.root, relative: "." } as const);
        if (!start.ok) return errorResult(start.reason);
        if (!isDirectory(start.absolute)) return errorResult(`不是目录：${params.path ?? "."}`);

        const pattern = compileGlob(params.pattern);
        const matches: string[] = [];
        const deadline = Date.now() + limits().maxScanMs;
        const result = walkScope(scope, start.absolute, {
          deadline,
          onEntry: (entry) => {
            if (entry.kind !== "file") return;
            if (!pattern.test(entry.relative)) return;
            matches.push(entry.relative);
            if (matches.length >= limits().maxMatches) return false;
            return;
          },
        });
        matches.sort();
        const truncated = matches.length >= limits().maxMatches;
        const header = `匹配 ${matches.length} 个文件${truncated ? "（结果可能不完整）" : ""}${result.timedOut ? "（扫描超时，结果不完整）" : ""}`;
        const text = `${header}${matches.length ? `\n${matches.join("\n")}` : ""}\n${noteLimits(runtime)}`;
        return textResult(text, { matches, truncated, timedOut: result.timedOut });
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
    async execute(_toolCallId, params) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        let regex: RegExp;
        try {
          regex = compilePattern(params.pattern, { ignoreCase: params.ignoreCase, literal: params.literal });
        } catch {
          return errorResult(`无效的搜索模式：${params.pattern}`);
        }
        const start = params.path ? admitPath(scope, params.path) : ({ ok: true, absolute: scope.root, relative: "." } as const);
        if (!start.ok) return errorResult(start.reason);
        if (!isDirectory(start.absolute)) return errorResult(`不是目录：${params.path ?? "."}`);

        const deadline = Date.now() + limits().maxScanMs;
        const result = searchText(scope, start.absolute, regex, limits(), {
          deadline,
          glob: params.glob ? compileGlob(params.glob) : undefined,
        });
        const header = `匹配 ${result.matches.length} 处${result.truncated ? "（结果可能不完整）" : ""}${result.timedOut ? "（扫描超时，结果不完整）" : ""}`;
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
    async execute(_toolCallId, params) {
      try {
        const scope = requireScope(runtime);
        runtime.toolCalls++;
        const admission = admitPath(scope, params.path);
        if (!admission.ok) return errorResult(admission.reason);
        if (!isRegularFile(admission.absolute)) return errorResult(`不是普通文件：${admission.relative}`);

        const before = fs.statSync(admission.absolute);
        const offset = Math.max(1, Math.floor(params.offset ?? 1));
        const maxLines = Math.max(1, Math.min(Math.floor(params.limit ?? limits().maxReadLines), limits().maxReadLines));

        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(admission.absolute);
        } catch {
          return errorResult(`无法读取文件：${admission.relative}`);
        }
        const after = fs.statSync(admission.absolute);
        const changed =
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ino !== after.ino ||
          before.birthtimeMs !== after.birthtimeMs;
        if (changed) {
          return errorResult(`文件在读取期间发生变化，结果已丢弃，请重读：${admission.relative}`);
        }
        if (isBinary(buffer)) return errorResult(`看起来是二进制文件：${admission.relative}`);

        const allLines = buffer.toString("utf8").split("\n");
        const slice = allLines.slice(offset - 1, offset - 1 + maxLines);
        const numbered = slice.map((line, index) => `${offset + index}: ${line}`);
        let text = numbered.join("\n");
        let truncated = offset - 1 + slice.length < allLines.length;
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > limits().maxReadBytes) {
          let budget = limits().maxReadBytes;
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
        const header = `${admission.relative}（第 ${offset} 行起，共 ${allLines.length} 行${truncated ? "，结果已截断" : ""}）`;
        const body = text.length ? `\n${text}` : "";
        return textResult(`${header}${body}\n${noteLimits(runtime)}`, {
          path: admission.relative,
          startLine: offset,
          lines: slice.length,
          totalLines: allLines.length,
          truncated,
        });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [lsTool, findTool, grepTool, readTool] as AgentTool<any>[];
}

export const READ_ONLY_TOOL_NAMES: readonly ToolName[] = ["ls", "find", "grep", "read"];
