/**
 * Conclusion insertion: edit, confirm and insert into the main editor once.
 *
 * Rules:
 * - The user must edit the conclusion before it is inserted.
 * - The text is inserted at the main cursor through pasteToEditor, never by
 *   writing back a cached draft.
 * - Each confirmation has its own id; repeated callbacks never paste twice.
 * - The main session and extension instance are rechecked before pasting.
 * - Failures keep the text and never auto-send or queue anything.
 */

export interface ReturnUi {
  /** Multi-line editor prefilled with the selected conclusion. */
  editor(title: string, prefill?: string): Promise<string | undefined>;
  /** Show the exact text and ask for confirmation. */
  confirm(title: string, message: string): Promise<boolean>;
  /** Paste text into the main editor at the cursor. */
  pasteToEditor(text: string): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface ReturnContext {
  /** Session id the detour belongs to. */
  expectedSessionId: string;
  /** Extension instance id the detour belongs to. */
  expectedInstanceId: number;
  currentSessionId(): string;
  currentInstanceId(): number;
  /** Whether the main editor currently has focus restored. */
  editorReady(): boolean;
}

export type InsertResult =
  | { status: "inserted"; text: string }
  | { status: "cancelled"; reason: string }
  | { status: "rejected"; reason: string };

export function normalizeConclusion(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Keep the user's indentation and line breaks exactly as confirmed.
  return raw;
}

export class InsertionGuard {
  private usedIds = new Set<number>();
  private nextId = 0;

  next(): number {
    return ++this.nextId;
  }

  /** Returns true exactly once per confirmation id. */
  consume(id: number): boolean {
    if (this.usedIds.has(id)) return false;
    this.usedIds.add(id);
    return true;
  }
}

export const defaultInsertionGuard = new InsertionGuard();

/**
 * Edit a conclusion, confirm it, and insert it once into the main editor.
 * Returns "rejected" without touching the main draft when the session or
 * extension instance changed or the editor is not ready.
 */
export async function insertConclusion(options: {
  ui: ReturnUi;
  context: ReturnContext;
  conclusion: string;
  confirmationId?: number;
  guard?: InsertionGuard;
}): Promise<InsertResult> {
  const { ui, context, conclusion } = options;
  const guard = options.guard ?? defaultInsertionGuard;
  const confirmationId = options.confirmationId ?? guard.next();

  if (context.currentSessionId() !== context.expectedSessionId) {
    ui.notify("主会话已切换，结论未插入，已保留文本", "warning");
    return { status: "rejected", reason: "session-changed" };
  }
  if (context.currentInstanceId() !== context.expectedInstanceId) {
    ui.notify("扩展实例已变更，结论未插入，已保留文本", "warning");
    return { status: "rejected", reason: "instance-changed" };
  }

  const edited = await ui.editor("编辑并带回主线（确认后只插入一次）", conclusion);
  const text = normalizeConclusion(edited);
  if (text === undefined) {
    return { status: "cancelled", reason: "empty-or-cancelled" };
  }

  const confirmed = await ui.confirm("确认插入以下结论？", text);
  if (!confirmed) {
    return { status: "cancelled", reason: "not-confirmed" };
  }

  // Recheck after the async dialogs: the session may have changed while editing.
  if (context.currentSessionId() !== context.expectedSessionId) {
    ui.notify("主会话已切换，结论未插入，已保留文本", "warning");
    return { status: "rejected", reason: "session-changed" };
  }
  if (context.currentInstanceId() !== context.expectedInstanceId) {
    ui.notify("扩展实例已变更，结论未插入，已保留文本", "warning");
    return { status: "rejected", reason: "instance-changed" };
  }
  if (!context.editorReady()) {
    ui.notify("主编辑器未恢复焦点，结论未插入，可重新编辑或复制", "warning");
    return { status: "rejected", reason: "editor-not-ready" };
  }
  if (!guard.consume(confirmationId)) {
    return { status: "rejected", reason: "duplicate-confirmation" };
  }

  try {
    ui.pasteToEditor(text);
  } catch {
    ui.notify("插入失败，结论已保留，可重新编辑或复制", "warning");
    return { status: "rejected", reason: "paste-failed" };
  }
  return { status: "inserted", text };
}
