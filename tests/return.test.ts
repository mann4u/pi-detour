import { describe, expect, it } from "vitest";
import { InsertionGuard, insertConclusion, normalizeConclusion, type ReturnContext, type ReturnUi } from "../src/return.ts";

interface FakeUi extends ReturnUi {
  edited: Array<string>;
  confirms: Array<string>;
  pasted: string[];
  notices: Array<{ message: string; type?: string }>;
  editorResult: string | undefined;
  confirmResult: boolean;
}

function fakeUi(overrides: Partial<FakeUi> = {}): FakeUi {
  const ui: FakeUi = {
    edited: [],
    confirms: [],
    pasted: [],
    notices: [],
    editorResult: undefined,
    confirmResult: true,
    async editor(_title, prefill) {
      ui.edited.push(prefill ?? "");
      return ui.editorResult;
    },
    async confirm(_title, message) {
      ui.confirms.push(message);
      return ui.confirmResult;
    },
    pasteToEditor(text) {
      ui.pasted.push(text);
    },
    notify(message, type) {
      ui.notices.push({ message, type });
    },
    ...overrides,
  };
  return ui;
}

function context(overrides: Partial<ReturnContext> = {}): ReturnContext {
  return {
    expectedSessionId: "session-1",
    expectedInstanceId: 1,
    currentSessionId: () => "session-1",
    currentInstanceId: () => 1,
    editorReady: () => true,
    ...overrides,
  };
}

describe("normalizeConclusion", () => {
  it("keeps indentation and line breaks exactly", () => {
    const text = "  第一条\n\t第二条  \n";
    expect(normalizeConclusion(text)).toBe(text);
  });
  it("rejects empty or whitespace-only text", () => {
    expect(normalizeConclusion("   \n")).toBeUndefined();
    expect(normalizeConclusion(undefined)).toBeUndefined();
  });
});

describe("insertConclusion", () => {
  it("edits, confirms and inserts once at the cursor", async () => {
    const ui = fakeUi({ editorResult: "补一组同词频、不同文档长度的排序测试。", confirmResult: true });
    const guard = new InsertionGuard();
    const result = await insertConclusion({
      ui,
      context: context(),
      conclusion: "建议补排序测试。",
      confirmationId: guard.next(),
      guard,
    });
    expect(result.status).toBe("inserted");
    expect(ui.edited).toEqual(["建议补排序测试。"]);
    expect(ui.pasted).toEqual(["补一组同词频、不同文档长度的排序测试。"]);
  });

  it("slows no duplicate insertion for the same confirmation id", async () => {
    const ui = fakeUi({ editorResult: "结论", confirmResult: true });
    const guard = new InsertionGuard();
    const id = guard.next();
    const first = await insertConclusion({ ui, context: context(), conclusion: "结论", confirmationId: id, guard });
    const second = await insertConclusion({ ui, context: context(), conclusion: "结论", confirmationId: id, guard });
    expect(first.status).toBe("inserted");
    expect(second.status).toBe("rejected");
    expect(second.status === "rejected" && second.reason).toBe("duplicate-confirmation");
    expect(ui.pasted).toHaveLength(1);
  });

  it("cancels when the editor is cancelled or emptied, leaving the draft alone", async () => {
    const ui = fakeUi({ editorResult: undefined });
    const cancelled = await insertConclusion({ ui, context: context(), conclusion: "结论", confirmationId: 1, guard: new InsertionGuard() });
    expect(cancelled.status).toBe("cancelled");
    expect(ui.pasted).toEqual([]);

    ui.editorResult = "  \n ";
    const blank = await insertConclusion({ ui, context: context(), conclusion: "结论", confirmationId: 2, guard: new InsertionGuard() });
    expect(blank.status).toBe("cancelled");
    expect(ui.pasted).toEqual([]);
  });

  it("cancels when confirmation is declined", async () => {
    const ui = fakeUi({ editorResult: "结论", confirmResult: false });
    const result = await insertConclusion({ ui, context: context(), conclusion: "结论", confirmationId: 1, guard: new InsertionGuard() });
    expect(result.status).toBe("cancelled");
    expect(ui.pasted).toEqual([]);
  });

  it("rejects when the main session changed before inserting", async () => {
    const ui = fakeUi({ editorResult: "结论" });
    const result = await insertConclusion({
      ui,
      context: context({ currentSessionId: () => "session-2" }),
      conclusion: "结论",
      confirmationId: 1,
      guard: new InsertionGuard(),
    });
    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.reason).toBe("session-changed");
    expect(ui.pasted).toEqual([]);
  });

  it("rejects when the session changes while the editor is open", async () => {
    let current = "session-1";
    const ui = fakeUi({ editorResult: "结论" });
    ui.editor = async () => {
      current = "session-2";
      return "结论";
    };
    const result = await insertConclusion({
      ui,
      context: context({ currentSessionId: () => current }),
      conclusion: "结论",
      confirmationId: 1,
      guard: new InsertionGuard(),
    });
    expect(result.status).toBe("rejected");
    expect(ui.pasted).toEqual([]);
  });

  it("rejects when the extension instance changed or the editor is not ready", async () => {
    const ui = fakeUi({ editorResult: "结论" });
    const instanceChanged = await insertConclusion({
      ui,
      context: context({ currentInstanceId: () => 2 }),
      conclusion: "结论",
      confirmationId: 1,
      guard: new InsertionGuard(),
    });
    expect(instanceChanged.status).toBe("rejected");

    const notReady = await insertConclusion({
      ui,
      context: context({ editorReady: () => false }),
      conclusion: "结论",
      confirmationId: 2,
      guard: new InsertionGuard(),
    });
    expect(notReady.status).toBe("rejected");
    expect(notReady.status === "rejected" && notReady.reason).toBe("editor-not-ready");
    expect(ui.pasted).toEqual([]);
  });

  it("keeps the text and notifies when pasting fails", async () => {
    const ui = fakeUi({ editorResult: "结论" });
    ui.pasteToEditor = () => {
      throw new Error("editor not focused");
    };
    const result = await insertConclusion({ ui, context: context(), conclusion: "结论", confirmationId: 1, guard: new InsertionGuard() });
    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.reason).toBe("paste-failed");
    expect(ui.notices.length).toBe(1);
  });
});
