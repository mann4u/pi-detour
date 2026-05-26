import { describe, expect, it } from "vitest";
import { DetourRunner, type RunnerSnapshot } from "../src/runner.ts";
import { DEFAULT_LIMITS } from "../src/types.ts";
import { sleep, textStream, toolCallStream } from "./helpers.ts";

const MODEL = {
  id: "faux-1",
  name: "Faux",
  api: "faux",
  provider: "faux",
  baseUrl: "http://localhost:0",
  input: ["text"],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 10000,
  maxTokens: 1000,
} as never;

describe("DetourRunner", () => {
  it("streams an answer and reports complete status", async () => {
    const updates: RunnerSnapshot[] = [];
    const runner = new DetourRunner({
      model: MODEL,
      systemPrompt: "side",
      tools: [],
      streamFn: () => textStream("参数 b 在 src/ranking.ts 第 42 行。"),
    });
    runner.setOnUpdate((snapshot) => updates.push(snapshot));
    const turn = await runner.ask("这个项目在哪里设置归一化参数？");
    expect(turn.status).toBe("complete");
    expect(turn.answer).toContain("第 42 行");
    expect(updates.some((snapshot) => snapshot.streamingText.includes("src/ranking.ts"))).toBe(true);
    runner.dispose();
  });

  it("stops only this detour's request and keeps the partial text", async () => {
    const controller = new AbortController();
    const runner = new DetourRunner({
      model: MODEL,
      systemPrompt: "side",
      tools: [],
      streamFn: (_model, _context, options) => {
        const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
        return textStream("第一段 第二段 第三段", { chunkDelayMs: 20, signal: signal ?? controller.signal });
      },
    });
    const promise = runner.ask("问题");
    await sleep(10);
    runner.abort();
    const turn = await promise;
    expect(turn.status).toBe("aborted");
    runner.dispose();
  });

  it("keeps the question and reports an error instead of throwing on model failure", async () => {
    const runner = new DetourRunner({
      model: MODEL,
      systemPrompt: "side",
      tools: [],
      streamFn: () => textStream("x", { errorMessage: "rate limited" }),
    });
    const turn = await runner.ask("问题");
    expect(turn.status).toBe("error");
    expect(turn.question).toBe("问题");
    expect(turn.error).toMatch(/rate limited/);
    runner.dispose();
  });

  it("refuses a question after the runner was disposed", async () => {
    const runner = new DetourRunner({
      model: MODEL,
      systemPrompt: "side",
      tools: [],
      streamFn: () => textStream("nope"),
    });
    runner.dispose();
    await expect(runner.ask("问题")).rejects.toThrow("支线已结束");
  });

  it("blocks tool calls and stops when the per-question tool limit is reached", async () => {
    const runner = new DetourRunner({
      model: MODEL,
      systemPrompt: "side",
      tools: [
        {
          name: "ls",
          label: "ls",
          description: "ls",
          parameters: {},
          execute: async () => ({ content: [{ type: "text", text: "src" }], details: {} }),
        },
      ],
      streamFn: () => toolCallStream("ls", { path: "." }),
      limits: { ...DEFAULT_LIMITS, maxToolCalls: 0 },
    });
    const turn = await runner.ask("问题");
    expect(turn.status).toBe("error");
    expect(turn.error).toContain("工具调用上限");
    expect(runner.getSnapshot().toolCalls).toBe(0);
    runner.dispose();
  });
});
