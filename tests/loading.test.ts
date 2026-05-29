import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { tempProject } from "./helpers.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function extensionsView(result: Awaited<ReturnType<typeof discoverAndLoadExtensions>>) {
  // SAFETY: the loader returns Extension records with Map fields; only tests read them.
  return result.extensions as unknown as Array<{
    commands: Map<string, unknown>;
    shortcuts: Map<string, unknown>;
    handlers: Map<string, unknown>;
  }>;
}

describe("Pi extension loading", () => {
  it("loads without errors and registers /detour and its shortcut", async () => {
    const agentDir = tempProject("pi-detour-agent-");
    cleanup.push(agentDir);
    const result = await discoverAndLoadExtensions([path.resolve("src/index.ts")], process.cwd(), agentDir);
    expect(result.errors).toEqual([]);
    const extensions = extensionsView(result);
    expect(extensions).toHaveLength(1);
    const ext = extensions[0];
    if (!ext) throw new Error("expected one extension");
    expect([...ext.commands.keys()]).toEqual(["detour"]);
    expect([...ext.shortcuts.keys()]).toEqual(["ctrl+shift+d"]);
    expect(ext.handlers.has("session_start")).toBe(true);
    expect(ext.handlers.has("session_shutdown")).toBe(true);
  });

  it("reloading the extension keeps a single command registration", async () => {
    const agentDir = tempProject("pi-detour-agent-");
    cleanup.push(agentDir);
    const first = await discoverAndLoadExtensions([path.resolve("src/index.ts")], process.cwd(), agentDir);
    const second = await discoverAndLoadExtensions([path.resolve("src/index.ts")], process.cwd(), agentDir);
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
    const loaded = extensionsView(second)[0];
    if (!loaded) throw new Error("expected one extension");
    expect(loaded.commands.size).toBe(1);
  });
});
