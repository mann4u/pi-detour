import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { admitPath, isDeniedRelative, resolveProjectScope, walkScope } from "../src/tools/scope.ts";
import { initGitRepo, tempProject, writeFile } from "./helpers.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = tempProject();
  cleanup.push(dir);
  return dir;
}

describe("resolveProjectScope", () => {
  it("uses the git worktree top-level as the project root", () => {
    const dir = project();
    initGitRepo(dir);
    const nested = path.join(dir, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });
    const result = resolveProjectScope(nested);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.source).toBe("git");
    expect(result.scope.root).toBe(fs.realpathSync(dir));
  });

  it("falls back to the session cwd when git confirms it is not a repository", () => {
    const dir = project();
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.source).toBe("cwd");
    expect(result.scope.root).toBe(fs.realpathSync(dir));
  });

  it("disables file tools when the root cannot be confirmed", () => {
    const result = resolveProjectScope("/definitely/not/a/real/directory");
    expect(result.ok).toBe(false);
  });
});

describe("admitPath", () => {
  it("admits files inside the project and rejects paths outside it", () => {
    const dir = project();
    initGitRepo(dir);
    writeFile(dir, "src/ranking.ts", "export const b = 0.75;\n");
    const outside = project();
    writeFile(outside, "secret.txt", "outside");
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const scope = result.scope;

    const inside = admitPath(scope, "src/ranking.ts");
    expect(inside.ok).toBe(true);

    const outsideFile = admitPath(scope, path.join(outside, "secret.txt"));
    expect(outsideFile.ok).toBe(false);

    const traversal = admitPath(scope, "../" + path.basename(outside) + "/secret.txt");
    expect(traversal.ok).toBe(false);
  });

  it("admits the project root itself as a directory target", () => {
    const dir = project();
    initGitRepo(dir);
    writeFile(dir, "src/a.ts", "a");
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const root = admitPath(result.scope, ".");
    expect(root.ok).toBe(true);
    if (root.ok) {
      expect(root.relative).toBe(".");
      expect(root.absolute).toBe(fs.realpathSync(dir));
    }
  });

  it("rejects symlinks that point outside the project", () => {
    const dir = project();
    initGitRepo(dir);
    const outside = project();
    writeFile(outside, "secret.txt", "outside");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(admitPath(result.scope, "link.txt").ok).toBe(false);
  });

  it("denies credential-like and private files by default", () => {
    const dir = project();
    initGitRepo(dir);
    writeFile(dir, ".env", "OPENAI_API_KEY=sk-test\n");
    writeFile(dir, "certs/server.pem", "-----BEGIN PRIVATE KEY-----\n");
    writeFile(dir, "src/app.ts", "export const ok = true;\n");
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(admitPath(result.scope, ".env").ok).toBe(false);
    expect(admitPath(result.scope, "certs/server.pem").ok).toBe(false);
    expect(admitPath(result.scope, "src/app.ts").ok).toBe(true);
    expect(isDeniedRelative(".git/config")).toBe(true);
    expect(isDeniedRelative("src/app.ts")).toBe(false);
  });
});

describe("walkScope", () => {
  it("does not follow symlinks and skips denied entries", () => {
    const dir = project();
    initGitRepo(dir);
    const outside = project();
    writeFile(outside, "secret.txt", "outside");
    writeFile(dir, "src/a.ts", "a");
    writeFile(dir, "src/b.ts", "b");
    writeFile(dir, ".env", "KEY=1");
    fs.symlinkSync(outside, path.join(dir, "linkdir"));
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const seen: string[] = [];
    walkScope(result.scope, dir, {
      deadline: Date.now() + 1000,
      onEntry: (entry) => {
        seen.push(entry.relative);
      },
    });
    expect(seen).toContain("src/a.ts");
    expect(seen).toContain("src/b.ts");
    expect(seen).not.toContain(".env");
    expect(seen.some((entry) => entry.startsWith("linkdir"))).toBe(false);
  });

  it("stops walking when the abort signal fires", () => {
    const dir = project();
    initGitRepo(dir);
    for (let i = 0; i < 20; i++) writeFile(dir, `src/file-${i}.ts`, "x");
    const result = resolveProjectScope(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const controller = new AbortController();
    const seen: string[] = [];
    const walk = walkScope(result.scope, dir, {
      deadline: Date.now() + 5000,
      signal: controller.signal,
      onEntry: (entry) => {
        seen.push(entry.relative);
        controller.abort();
      },
    });
    expect(walk.aborted).toBe(true);
    expect(seen.length).toBe(1);
  });
});
