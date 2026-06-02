import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { createReadOnlyTools, createToolRuntime, fileIdentityChanged, readFileRange, type ToolRuntime } from "../src/tools/query.ts";
import { resolveProjectScope } from "../src/tools/scope.ts";
import { DEFAULT_LIMITS, type DetourLimits } from "../src/types.ts";
import { initGitRepo, tempProject, writeFile } from "./helpers.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeProject(): { dir: string; runtime: ToolRuntime; tools: ReturnType<typeof createReadOnlyTools> } {
  const dir = tempProject();
  cleanup.push(dir);
  initGitRepo(dir);
  writeFile(dir, "src/ranking.ts", ["export function rank() {", "  const b = 0.75; // 参数 b", "  return b;", "}"].join("\n"));
  writeFile(dir, "src/search.ts", "import { rank } from './ranking';\n// BM25 search\nexport const bm25 = rank;\n");
  writeFile(dir, ".env", "BM25_SECRET=credential-marker\n");
  writeFile(dir, "certs/server.pem", "-----BEGIN PRIVATE KEY-----\nBM25_PRIVATE\n");
  const resolved = resolveProjectScope(dir);
  if (!resolved.ok) throw new Error(resolved.reason);
  const runtime = createToolRuntime(resolved.scope, DEFAULT_LIMITS);
  return { dir, runtime, tools: createReadOnlyTools(runtime) };
}

function tool(tools: ReturnType<typeof createReadOnlyTools>, name: string) {
  const found = tools.find((item) => item.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

async function textOf(result: Promise<{ content: Array<{ type: string; text?: string }> }>): Promise<string> {
  const value = await result;
  return value.content.map((block) => block.text ?? "").join("");
}

describe("read-only tools", () => {
  it("ls lists admitted entries of the project", async () => {
    const { tools } = makeProject();
    const text = await textOf(tool(tools, "ls").execute("c1", {}, undefined, undefined));
    expect(text).toContain("src");
    expect(text).toContain("certs");
    expect(text).not.toContain(".env");
  });

  it("find matches file names inside the project", async () => {
    const { tools } = makeProject();
    const text = await textOf(tool(tools, "find").execute("c1", { pattern: "*ranking*" }, undefined, undefined));
    expect(text).toContain("src/ranking.ts");
    expect(text).not.toContain("server.pem");
  });

  it("grep returns path, line number and snippet for admitted files only", async () => {
    const { tools } = makeProject();
    const text = await textOf(tool(tools, "grep").execute("c1", { pattern: "BM25", ignoreCase: true }, undefined, undefined));
    expect(text).toContain("src/search.ts:2");
    expect(text).not.toContain(".env");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("PRIVATE");
  });

  it("read returns numbered lines with the parameter value", async () => {
    const { tools } = makeProject();
    const text = await textOf(tool(tools, "read").execute("c1", { path: "src/ranking.ts" }, undefined, undefined));
    expect(text).toContain("2:   const b = 0.75; // 参数 b");
    expect(text).toContain("共 4 行");
  });

  it("rejects paths outside the project, symlinks and denied files", async () => {
    const { dir, tools } = makeProject();
    const outside = tempProject();
    cleanup.push(outside);
    writeFile(outside, "outside.txt", "OUTSIDE_MARKER");
    fs.symlinkSync(path.join(outside, "outside.txt"), path.join(dir, "escape.txt"));
    const read = tool(tools, "read");
    expect(await textOf(read.execute("c1", { path: path.join(outside, "outside.txt") }, undefined, undefined))).toContain("项目范围之外");
    expect(await textOf(read.execute("c1", { path: "escape.txt" }, undefined, undefined))).toContain("项目范围之外");
    expect(await textOf(read.execute("c1", { path: ".env" }, undefined, undefined))).toContain("被排除");
    expect(await textOf(read.execute("c1", { path: "certs/server.pem" }, undefined, undefined))).toContain("被排除");
  });

  it("only exposes the four read-only tools and no write or bash", async () => {
    const { tools } = makeProject();
    expect(tools.map((item) => item.name)).toEqual(["ls", "find", "grep", "read"]);
  });

  it("enforces read line and byte limits with an explicit marker", async () => {
    const { dir, runtime } = makeProject();
    writeFile(dir, "big.txt", Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n"));
    const limits: DetourLimits = { ...DEFAULT_LIMITS, maxReadLines: 5, maxReadBytes: 1024 };
    const localRuntime = { ...runtime, limits };
    const localTools = createReadOnlyTools(localRuntime);
    const text = await textOf(tool(localTools, "read").execute("c1", { path: "big.txt" }, undefined, undefined));
    expect(text).toContain("1: line 1");
    expect(text).toContain("5: line 5");
    expect(text).not.toContain("6: line 6");
    expect(text).toContain("截断");
  });

  it("marks incomplete search results when the match limit is reached", async () => {
    const { dir, runtime } = makeProject();
    writeFile(dir, "many.txt", Array.from({ length: 50 }, () => "match-token").join("\n"));
    const limits: DetourLimits = { ...DEFAULT_LIMITS, maxMatches: 3 };
    const localTools = createReadOnlyTools({ ...runtime, limits });
    const text = await textOf(tool(localTools, "grep").execute("c1", { pattern: "match-token" }, undefined, undefined));
    expect(text).toContain("匹配 3 处");
    expect(text).toContain("不完整");
  });

  it("accepts an explicit project-root path for ls, find and grep", async () => {
    const { tools } = makeProject();
    const ls = await textOf(tool(tools, "ls").execute("c1", { path: "." }, undefined, undefined));
    expect(ls).toContain("src");
    expect(ls).toContain("目录 .");
    const find = await textOf(tool(tools, "find").execute("c1", { pattern: "*ranking*", path: "." }, undefined, undefined));
    expect(find).toContain("src/ranking.ts");
    const grep = await textOf(tool(tools, "grep").execute("c1", { pattern: "BM25", path: ".", ignoreCase: true }, undefined, undefined));
    expect(grep).toContain("src/search.ts:2");
  });

  it("stops a read-only tool when the signal is already aborted", async () => {
    const { tools } = makeProject();
    const controller = new AbortController();
    controller.abort();
    const text = await textOf(tool(tools, "grep").execute("c1", { pattern: "BM25" }, controller.signal, undefined));
    expect(text).toContain("已停止");
  });

  it("detects changed file identity between reads", () => {
    const base = { dev: 1, ino: 2, size: 3, mtimeMs: 4, birthtimeMs: 5 };
    expect(fileIdentityChanged(base, { ...base })).toBe(false);
    expect(fileIdentityChanged(base, { ...base, size: 4 })).toBe(true);
    expect(fileIdentityChanged(base, { ...base, mtimeMs: 6 })).toBe(true);
    expect(fileIdentityChanged(base, { ...base, ino: 9 })).toBe(true);
    expect(fileIdentityChanged(base, { ...base, dev: 2 })).toBe(true);
  });

  it("drops a read result when the file identity changes while reading", () => {
    const { dir } = makeProject();
    const target = writeFile(dir, "changing.txt", "一\n二\n三\n");
    let statsCalls = 0;
    const result = readFileRange(target, "changing.txt", 1, 200, DEFAULT_LIMITS, {
      statSync: ((file: fs.PathLike) => {
        statsCalls++;
        if (statsCalls === 2) writeFile(dir, "changing.txt", "一\n二\n三\n四\n");
        return fs.statSync(file);
      }) as typeof fs.statSync,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("发生变化");
  });

  it("reads the last line without a phantom trailing line and reports offsets past EOF", () => {
    const { dir, runtime } = makeProject();
    const target = writeFile(dir, "trailing.txt", "第一行\n第二行\n");
    const normal = readFileRange(target, "trailing.txt", 1, 200, DEFAULT_LIMITS);
    expect(normal.ok).toBe(true);
    expect(normal.totalLines).toBe(2);
    expect(normal.text).toContain("1: 第一行");
    expect(normal.text).toContain("2: 第二行");
    expect(normal.text).not.toContain("3: ");

    const past = readFileRange(target, "trailing.txt", 10, 20, DEFAULT_LIMITS);
    expect(past.ok).toBe(true);
    expect(past.beyondEnd).toBe(true);
    expect(past.text).toContain("已超出文件末尾");
    void runtime;
  });

  it("skips oversized files in grep and marks the result incomplete", async () => {
    const { dir, runtime } = makeProject();
    const big = "needle-token\n" + "x".repeat(2 * 1024 * 1024 + 16);
    writeFile(dir, "huge.txt", big);
    writeFile(dir, "small.txt", "needle-token\n");
    const tools = createReadOnlyTools(runtime);
    const text = await textOf(tool(tools, "grep").execute("c1", { pattern: "needle-token" }, undefined, undefined));
    expect(text).toContain("small.txt:1");
    expect(text).not.toContain("huge.txt");
    expect(text).toContain("过大已跳过");
  });

  it("turns off file tools when the project root cannot be confirmed", async () => {
    const runtime = createToolRuntime(undefined, DEFAULT_LIMITS);
    const tools = createReadOnlyTools(runtime);
    const text = await textOf(tool(tools, "ls").execute("c1", {}, undefined, undefined));
    expect(text).toContain("文件工具已关闭");
  });
});
