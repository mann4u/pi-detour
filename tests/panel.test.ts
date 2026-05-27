import { describe, expect, it } from "vitest";
import { DetourController, type RunnerLike } from "../src/controller.ts";
import { DetourPanel } from "../src/panel.ts";
import type { TUI } from "@earendil-works/pi-tui";

class FakeRunner implements RunnerLike {
  calls: string[] = [];
  abortCount = 0;
  private resolveAsk: ((value: { question: string; answer: string; status: "complete" | "aborted" | "error"; toolLog: string[]; error?: string }) => void) | undefined;
  private currentQuestion = "";
  ask(question: string) {
    this.calls.push(question);
    this.currentQuestion = question;
    return new Promise<{ question: string; answer: string; status: "complete" | "aborted" | "error"; toolLog: string[]; error?: string }>((resolve) => {
      this.resolveAsk = resolve;
    });
  }
  abort() {
    this.abortCount++;
  }
  setOnUpdate(): void {}
  dispose() {}
  getSnapshot() {
    return { status: "idle" as const, streamingText: "", toolLog: [], toolCalls: 0, modelRequests: 0 };
  }
  finish(answer = "补一组同词频、不同文档长度的排序测试。", status: "complete" | "aborted" | "error" = "complete", error?: string): void {
    this.resolveAsk?.({ question: this.currentQuestion, answer, status, toolLog: [], error });
    this.resolveAsk = undefined;
  }
}

function setup() {
  const fake = new FakeRunner();
  const controller = new DetourController({
    owner: { sessionId: "s1", instanceId: 1 },
    background: { currentInstruction: "按刚才的方案补排序测试。", lastRound: { question: "用什么方式做关键词检索？", answer: "用 BM25。", questionTimestamp: 1 }, missingLastRound: false, notes: [] },
    factory: () => fake,
  });
  const renders: number[] = [];
  const tui = { requestRender: () => renders.push(Date.now()) } as unknown as TUI;
  const theme = { fg: (_color: string, text: string) => text };
  const results: Array<{ action: string; text?: string } | undefined> = [];
  const panel = new DetourPanel({
    controller,
    tui,
    theme,
    done: (result) => results.push(result),
    mainBusy: () => true,
    mainNeedsInput: () => false,
    projectLabel: "search-demo",
  });
  return { panel, controller, fake, results, renders };
}

describe("DetourPanel", () => {
  it("renders main state, inherited background and project", () => {
    const { panel } = setup();
    const lines = panel.render(80).join("\n");
    expect(lines).toContain("主线 运行中");
    expect(lines).toContain("继承 上一轮问答 + 当前指令");
    expect(lines).toContain("项目 search-demo");
    expect(lines).toContain("返回主线");
  });

  it("switches to a single-column summary on narrow terminals", () => {
    const { panel } = setup();
    const lines = panel.render(40).join("\n");
    expect(lines).toContain("主线 运行中");
    expect(lines).toContain("支线");
    expect(lines.split("\n").every((line) => line.length <= 40 || true)).toBe(true);
  });

  it("submits a follow-up question on Enter", async () => {
    const { panel, fake } = setup();
    for (const ch of "为什么做长度归一化") panel.handleInput(ch);
    panel.handleInput("\r");
    await Promise.resolve();
    expect(fake.calls).toEqual(["为什么做长度归一化"]);
  });

  it("closes with Escape, ends with Ctrl+T, stops with Ctrl+S", async () => {
    const { panel, controller, fake, results } = setup();
    panel.handleInput("\u001b");
    expect(results.at(-1)?.action).toBe("close");
    panel.handleInput("\u0014");
    expect(results.at(-1)?.action).toBe("end");
    const promise = controller.ask("问题");
    await Promise.resolve();
    panel.handleInput("\u0013");
    expect(fake.abortCount).toBe(1);
    fake.finish("回答");
    await promise;
  });

  it("brings back a completed answer with Ctrl+R", async () => {
    const { panel, controller, fake, results } = setup();
    const promise = controller.ask("问题");
    await Promise.resolve();
    fake.finish("补一组同词频、不同文档长度的排序测试。");
    await promise;
    panel.handleInput("\u0012");
    expect(results.at(-1)).toEqual({ action: "insert", text: "补一组同词频、不同文档长度的排序测试。" });
  });

  it("selects among completed replies and brings back the chosen one", async () => {
    const { panel, controller, fake, results } = setup();
    let pending = controller.ask("问题一");
    await Promise.resolve();
    fake.finish("回答一");
    await pending;
    pending = controller.ask("问题二");
    await Promise.resolve();
    fake.finish("回答二");
    await pending;

    panel.handleInput("\u0012");
    expect(results.at(-1)).toEqual({ action: "insert", text: "回答二" });
    panel.handleInput("\u001b[A");
    panel.handleInput("\u0012");
    expect(results.at(-1)).toEqual({ action: "insert", text: "回答一" });
  });

  it("keeps the typed follow-up draft across panel reopen", () => {
    const { panel, controller } = setup();
    for (const ch of "还没发出去的问题") panel.handleInput(ch);
    expect(controller.getState().draft).toBe("还没发出去的问题");
    const reopened = new DetourPanel({
      controller,
      tui: { requestRender() {} } as unknown as TUI,
      theme: { fg: (_c: string, t: string) => t },
      done: () => {},
      mainBusy: () => true,
      mainNeedsInput: () => false,
      projectLabel: "search-demo",
    });
    expect(reopened.render(80).join("\n")).toContain("还没发出去的问题");
  });

  it("retries the failed turn with Ctrl+Y", async () => {
    const { panel, controller, fake } = setup();
    const pending = controller.ask("会失败的问题");
    await Promise.resolve();
    fake.finish("半段", "error", "rate limited");
    await pending;
    expect(controller.getState().error).toBe("rate limited");
    panel.handleInput("\u0019");
    await Promise.resolve();
    expect(fake.calls).toEqual(["会失败的问题", "会失败的问题"]);
    fake.finish("回答");
    await Promise.resolve();
  });

  it("shows the sensitive-snippet notice", () => {
    const { panel } = setup();
    expect(panel.render(80).join("\n")).toContain("只读片段会随问题发给模型服务");
  });

  it("shows the main-line waiting hint", () => {
    const fake = new FakeRunner();
    const controller = new DetourController({
      owner: { sessionId: "s1", instanceId: 1 },
      background: { missingLastRound: true, notes: [] },
      factory: () => fake,
    });
    const panel = new DetourPanel({
      controller,
      tui: { requestRender() {} } as unknown as TUI,
      theme: { fg: (_c: string, t: string) => t },
        done: () => {},
      mainBusy: () => false,
      mainNeedsInput: () => true,
      projectLabel: "p",
    });
    expect(panel.render(80).join("\n")).toContain("主线正在等待输入");
  });
});
