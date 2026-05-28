import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import detourExtension from "../src/index.ts";
import { initGitRepo, sleep, tempProject, textStream, writeFile } from "./helpers.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

interface FakeApi {
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  shortcuts: Map<string, { handler: (ctx: unknown) => Promise<void> }>;
  handlers: Map<string, Handler[]>;
}

function fakePi(): { api: FakeApi; pi: unknown } {
  const api: FakeApi = {
    commands: new Map(),
    shortcuts: new Map(),
    handlers: new Map(),
  };
  const pi = {
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      api.commands.set(name, options);
    },
    registerShortcut(shortcut: string, options: { handler: (ctx: unknown) => Promise<void> }) {
      api.shortcuts.set(shortcut, options);
    },
    on(event: string, handler: Handler) {
      const list = api.handlers.get(event) ?? [];
      list.push(handler);
      api.handlers.set(event, list);
      return () => {};
    },
  };
  return { api, pi };
}

interface PanelLike {
  handleInput(data: string): void;
  render(width: number): string[];
  focused: boolean;
}

interface Harness {
  pi: unknown;
  api: FakeApi;
  ctx: Record<string, unknown>;
  panel: PanelLike | undefined;
  events: string[];
  pasted: string[];
  statuses: Array<string | undefined>;
  notices: Array<{ message: string; type?: string }>;
  editorReturns: Array<string | undefined>;
  confirmReturns: boolean[];
  sent: string[];
  appended: unknown[];
  mainBusy: boolean;
  sessionId: string;
  setPanelInput: (data: string) => void;
  waitPanel: () => Promise<void>;
  waitForRender: (text: string) => Promise<void>;
}

function harness(options: { answer?: string; projectDir?: string; busy?: boolean; chunkDelayMs?: number } = {}): Harness {
  const dir = options.projectDir ?? tempProject();
  if (!options.projectDir) cleanup.push(dir);
  initGitRepo(dir);
  writeFile(dir, "src/ranking.ts", "export const b = 0.75;\n");

  const built = fakePi();
  detourExtension(built.pi as never);

  const state = {
    mainBusy: options.busy ?? true,
    sessionId: "session-1",
    panel: undefined as PanelLike | undefined,
    panelDone: undefined as ((value: unknown) => void) | undefined,
  };

  const events: string[] = [];
  const pasted: string[] = [];
  const statuses: Array<string | undefined> = [];
  const notices: Array<{ message: string; type?: string }> = [];
  const editorReturns: Array<string | undefined> = [];
  const confirmReturns: boolean[] = [];
  const sent: string[] = [];
  const appended: unknown[] = [];

  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: dir,
    thinkingLevel: "high",
    model: {
      id: "fake-1",
      name: "Fake",
      api: "fake",
      provider: "fake",
      baseUrl: "",
      input: ["text"],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 1000,
    },
    modelRegistry: {
      streamSimple: () => {
        events.push("request");
        return textStream(options.answer ?? "参数 b 在 src/ranking.ts 第 1 行。", {
          chunkDelayMs: options.chunkDelayMs ?? 0,
        });
      },
    },
    sessionManager: {
      getSessionId: () => state.sessionId,
      buildSessionProjection: () => ({
        messages: [
          { role: "user", content: [{ type: "text", text: "用什么方式做关键词检索？" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text: "用 BM25。" }], stopReason: "stop", timestamp: 2 },
          { role: "user", content: [{ type: "text", text: "按刚才的方案补排序测试。" }], timestamp: 3 },
        ],
      }),
    },
    isIdle: () => !state.mainBusy,
    ui: {
      custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => unknown) => {
        const panel = factory(
          { requestRender() {} } as TUI,
          { fg: (_color: string, text: string) => text },
          {} as KeybindingsManager,
          (value: unknown) => {
            state.panelDone?.(value);
          },
        );
        state.panel = panel as typeof state.panel;
        return await new Promise((resolve) => {
          state.panelDone = (value) => {
            state.panel = undefined;
            resolve(value);
          };
        });
      },
      editor: async () => editorReturns.shift(),
      confirm: async () => confirmReturns.shift() ?? false,
      pasteToEditor: (text: string) => pasted.push(text),
      notify: (message: string, type?: string) => notices.push({ message, type }),
      setStatus: (_key: string, text?: string) => statuses.push(text),
    },
    // Extension must never call these session APIs; tests assert they stay empty.
    sendUserMessage: (text: string) => sent.push(text),
    appendEntry: (entry: unknown) => appended.push(entry),
  };

  return {
    pi: built.pi,
    api: built.api,
    ctx,
    events,
    pasted,
    statuses,
    notices,
    editorReturns,
    confirmReturns,
    sent,
    appended,
    get mainBusy() {
      return state.mainBusy;
    },
    set mainBusy(value: boolean) {
      state.mainBusy = value;
    },
    get sessionId() {
      return state.sessionId;
    },
    set sessionId(value: string) {
      state.sessionId = value;
    },
    setPanelInput(data: string) {
      state.panel?.handleInput(data);
    },
    async waitPanel() {
      for (let i = 0; i < 200 && !state.panel; i++) await sleep(5);
      if (!state.panel) throw new Error("panel did not open");
    },
    async waitForRender(text: string) {
      for (let i = 0; i < 400; i++) {
        const panel = state.panel;
        if (panel && panel.render(80).join("\n").includes(text)) return;
        await sleep(5);
      }
      throw new Error(`panel never rendered: ${text}`);
    },
    get panel() {
      return state.panel;
    },
  } as Harness;
}

describe("extension integration", () => {
  it("opens the panel from the shortcut while the main task is busy", async () => {
    const h = harness();
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    expect(h.panel).toBeDefined();
    const lines = (h.panel as { render(width: number): string[] }).render(80).join("\n");
    expect(lines).toContain("主线 运行中");
    expect(lines).toContain("继承 上一轮问答 + 当前指令");
    h.setPanelInput("\u001b");
    await opening;
    expect(h.statuses.at(-1)).toBeUndefined();
  });

  it("answers a question, keeps the draft across reopen and inserts once", async () => {
    const h = harness({ chunkDelayMs: 15 });
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();

    for (const ch of "这个项目在哪里设置归一化参数？") h.setPanelInput(ch);
    h.setPanelInput("\r");
    await sleep(20);
    expect(h.events).toEqual(["request"]);

    // Close while the answer is still being generated, then reopen: no new request.
    h.setPanelInput("\u001b");
    await opening;
    expect(h.statuses.at(-1)).toContain("仍在生成");

    const reopened = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    expect(h.events).toEqual(["request"]);
    const lines = (h.panel as { render(width: number): string[] }).render(80).join("\n");
    expect(lines).toContain("这个项目在哪里设置归一化参数？");
    // The first answer finishes while the panel is open again; it must not
    // trigger a second request and must become selectable for bring-back.
    await h.waitForRender("参数 b 在 src/ranking.ts 第 1 行。");

    // Bring the completed answer back: edit, confirm, insert once.
    h.editorReturns.push("参数 b 在 src/ranking.ts 第 1 行。");
    h.confirmReturns.push(true);
    h.setPanelInput("\u0012");
    await reopened;
    expect(h.pasted).toEqual(["参数 b 在 src/ranking.ts 第 1 行。"]);
    expect(h.statuses.at(-1)).toBeUndefined();
    expect(h.sent).toEqual([]);
    expect(h.appended).toEqual([]);

    // Ending the detour after insertion must not retract the inserted text.
    const again = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    h.setPanelInput("\u0014");
    await again;
    expect(h.pasted).toEqual(["参数 b 在 src/ranking.ts 第 1 行。"]);
    expect(h.sent).toEqual([]);
  });

  it("releases the old detour on session_shutdown and starts fresh on reopen", async () => {
    const h = harness();
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    for (const ch of "旧会话问题") h.setPanelInput(ch);
    h.setPanelInput("\r");
    await h.waitForRender("参数 b 在 src/ranking.ts 第 1 行。");
    h.setPanelInput("\u001b");
    await opening;

    for (const handler of h.api.handlers.get("session_shutdown")!) await handler({}, h.ctx);
    const reopened = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    expect(h.panel?.render(80).join("\n")).not.toContain("旧会话问题");
    expect(h.events).toEqual(["request"]);
    h.setPanelInput("\u001b");
    await reopened;
  });

  it("keeps the main draft untouched when editing is cancelled and reopens the panel", async () => {
    const h = harness();
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    for (const ch of "问题") h.setPanelInput(ch);
    h.setPanelInput("\r");
    await sleep(20);
    h.editorReturns.push(undefined);
    h.setPanelInput("\u0012");
    await sleep(20);
    expect(h.pasted).toEqual([]);
    expect(h.panel).toBeDefined();
    h.setPanelInput("\u001b");
    await opening;
  });

  it("does not insert when the main session changed while editing", async () => {
    const h = harness();
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    for (const ch of "问题") h.setPanelInput(ch);
    h.setPanelInput("\r");
    await sleep(20);
    h.editorReturns.push("结论");
    h.confirmReturns.push(true);
    h.sessionId = "session-2";
    h.setPanelInput("\u0012");
    await opening;
    expect(h.pasted).toEqual([]);
    expect(h.notices.some((notice) => notice.message.includes("未插入"))).toBe(true);
  });

  it("stops only the detour request and keeps completed turns", async () => {
    const h = harness({ answer: "第一段 第二段 第三段" });
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    for (const ch of "问题") h.setPanelInput(ch);
    h.setPanelInput("\r");
    await sleep(1);
    h.setPanelInput("\u0013");
    await sleep(30);
    const lines = (h.panel as { render(width: number): string[] }).render(80).join("\n");
    expect(lines).toContain("问 ▸ 问题");
    h.setPanelInput("\u001b");
    await opening;
  });

  it("ends the detour and clears the thread on Ctrl+T", async () => {
    const h = harness();
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    for (const ch of "问题") h.setPanelInput(ch);
    h.setPanelInput("\r");
    await sleep(20);
    h.setPanelInput("\u0014");
    await opening;
    expect(h.statuses.at(-1)).toBeUndefined();

    const again = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    const lines = (h.panel as { render(width: number): string[] }).render(80).join("\n");
    expect(lines).not.toContain("问 ▸ 问题");
    expect(h.events).toEqual(["request"]);
    h.setPanelInput("\u001b");
    await again;
  });

  it("shows the main-line waiting hint only for main-line prompts", async () => {
    const h = harness();
    await h.api.handlers.get("session_start")![0]!({}, h.ctx);
    const opening = h.api.shortcuts.get("ctrl+shift+d")!.handler(h.ctx);
    await h.waitPanel();
    // Our own insert dialog must not count as the main line waiting.
    await h.api.handlers.get("ui_prompt_start")![0]!({ kind: "editor", title: "编辑并带回主线（确认后只插入一次）" }, h.ctx);
    let lines = (h.panel as { render(width: number): string[] }).render(80).join("\n");
    expect(lines).not.toContain("主线正在等待输入");

    await h.api.handlers.get("ui_prompt_start")![0]!({ kind: "select", title: "选择模型" }, h.ctx);
    lines = (h.panel as { render(width: number): string[] }).render(80).join("\n");
    expect(lines).toContain("主线正在等待输入");
    h.setPanelInput("\u001b");
    await opening;
  });
});
