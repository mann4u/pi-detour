import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { createReadOnlyTools, createToolRuntime, type ToolRuntime } from "../src/tools/query.ts";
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

  it("turns off file tools when the project root cannot be confirmed", async () => {
    const runtime = createToolRuntime(undefined, DEFAULT_LIMITS);
    const tools = createReadOnlyTools(runtime);
    const text = await textOf(tool(tools, "ls").execute("c1", {}, undefined, undefined));
    expect(text).toContain("文件工具已关闭");
  });
});
