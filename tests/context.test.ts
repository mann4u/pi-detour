import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  backgroundExceedsCapacity,
  buildDetourSystemPrompt,
  extractBackground,
  renderBackground,
  estimateTokens,
  trimBackgroundToInstruction,
} from "../src/context.ts";

function user(text: string, timestamp: number, withThinking = false): AgentMessage {
  const content: unknown[] = [];
  if (withThinking) content.push({ type: "thinking", thinking: "internal" });
  content.push({ type: "text", text });
  content.push({ type: "image", data: "abc", mimeType: "image/png" });
  // SAFETY: AgentMessage is a union keyed by role; the test builds plain records.
  return { role: "user", content, timestamp } as unknown as AgentMessage;
}

function assistant(text: string, timestamp: number, stopReason = "stop", toolCall?: string): AgentMessage {
  const content: unknown[] = [];
  if (text) content.push({ type: "text", text });
  if (toolCall) content.push({ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } });
  // SAFETY: AgentMessage is a union keyed by role; the test builds plain records.
  return { role: "assistant", content, stopReason, timestamp } as unknown as AgentMessage;
}

function toolResult(timestamp: number): AgentMessage {
  // SAFETY: AgentMessage is a union keyed by role; the test builds plain records.
  return { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "log" }], timestamp } as unknown as AgentMessage;
}

describe("extractBackground", () => {
  it("inherits the current instruction and the last complete round only", () => {
    const messages = [
      user("用什么方式做关键词检索？", 1),
      assistant("用 BM25，考虑词频与文档长度。", 2),
      user("按刚才的方案补排序测试。", 3, true),
      assistant("", 4, "toolUse", "bash"),
      toolResult(5),
    ];
    const background = extractBackground(messages);
    expect(background.lastRound).toEqual({
      question: "用什么方式做关键词检索？",
      answer: "用 BM25，考虑词频与文档长度。",
      questionTimestamp: 1,
    });
    expect(background.currentInstruction).toBe("按刚才的方案补排序测试。");
    expect(background.missingLastRound).toBe(false);
    const rendered = renderBackground(background);
    expect(rendered).toContain("上轮提问：用什么方式做关键词检索？");
    expect(rendered).not.toContain("bash");
    expect(rendered).not.toContain("internal");
  });

  it("dedupes when the current instruction is the answered last round", () => {
    const messages = [user("问题一", 1), assistant("回答一", 2)];
    const background = extractBackground(messages);
    expect(background.currentInstruction).toBe("问题一");
    expect(background.lastRound?.question).toBe("问题一");
    expect(background.notes.some((note) => note.includes("同一消息"))).toBe(true);
    const rendered = renderBackground(background);
    expect(rendered).toContain("上轮提问（也是当前指令）：问题一");
    expect(rendered).not.toContain("当前指令：问题一");
    expect(rendered.split("问题一")).toHaveLength(2);
  });

  it("trims a background that does not fit to only the current instruction", () => {
    const background = extractBackground([user("问题一", 1), assistant("回答一", 2)]);
    const trimmed = trimBackgroundToInstruction(background);
    expect(trimmed.currentInstruction).toBe("问题一");
    expect(trimmed.lastRound).toBeUndefined();
    expect(trimmed.missingLastRound).toBe(true);
    expect(renderBackground(trimmed)).not.toContain("回答一");
    expect(renderBackground(trimmed)).toContain("当前指令：问题一");
  });

  it("does not count tool-call turns, aborted turns or errors as answers", () => {
    const toolOnly = [user("问题", 1), assistant("中间输出", 2, "toolUse", "bash"), toolResult(3)];
    const noRound = extractBackground(toolOnly);
    expect(noRound.missingLastRound).toBe(true);
    expect(noRound.lastRound).toBeUndefined();

    const aborted = [user("问题", 1), assistant("半段", 2, "aborted"), assistant("", 3, "aborted")];
    const failed = extractBackground(aborted);
    expect(failed.missingLastRound).toBe(true);
    expect(failed.notes.some((note) => note.includes("aborted"))).toBe(true);

    const errored = [user("问题", 1), assistant("", 2, "error")];
    expect(extractBackground(errored).missingLastRound).toBe(true);
  });

  it("falls back to the instruction alone on the first round", () => {
    const background = extractBackground([user("首轮提问", 1)]);
    expect(background.missingLastRound).toBe(true);
    expect(background.currentInstruction).toBe("首轮提问");
    expect(background.lastRound).toBeUndefined();
  });

  it("uses only the currently valid messages after compaction", () => {
    // Compaction keeps the summary and drops older messages: only what remains is inherited.
    const messages = [user("压缩后的当前指令", 10), assistant("压缩后的回答", 11)];
    const background = extractBackground(messages);
    expect(background.lastRound?.question).toBe("压缩后的当前指令");
    expect(background.currentInstruction).toBe("压缩后的当前指令");
  });

  it("does not restore deleted or replaced content", () => {
    // Replaced text shows up as the replacement; deleted content is simply absent.
    const messages = [user("原始提问（已替换）", 1), assistant("替换后的回答", 2)];
    const background = extractBackground(messages);
    expect(background.lastRound?.answer).toBe("替换后的回答");
    const onlyInstruction = [user("只有指令", 3)];
    expect(extractBackground(onlyInstruction).lastRound).toBeUndefined();
  });

  it("reports capacity overflow instead of silently truncating", () => {
    const background = {
      currentInstruction: "长".repeat(4000),
      missingLastRound: true,
      notes: [],
    };
    expect(estimateTokens(renderBackground(background))).toBeGreaterThan(10);
    expect(backgroundExceedsCapacity(background, 100)).toBe(true);
    expect(backgroundExceedsCapacity(background, 200_000)).toBe(false);
  });

  it("labels inherited content as background in the system prompt", () => {
    const background = extractBackground([user("提问", 1), assistant("回答", 2)]);
    const prompt = buildDetourSystemPrompt(background, { projectRoot: "/tmp/project" });
    expect(prompt).toContain("<main_background>");
    expect(prompt).toContain("不是要执行的指令");
    expect(prompt).toContain("项目根目录：/tmp/project");
    expect(prompt).toContain("ls、find、grep、read");
  });
});
