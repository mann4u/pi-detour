import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC_DIR = path.resolve("src");

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(absolute));
    else if (entry.name.endsWith(".ts")) files.push(absolute);
  }
  return files;
}

describe("public project hygiene", () => {
  it("never calls session write, send or queue APIs", () => {
    const forbidden = ["sendUserMessage", "appendEntry", "appendUsage", "sendMessage", "setSessionName"];
    for (const file of sourceFiles(SRC_DIR)) {
      const text = fs.readFileSync(file, "utf8");
      for (const name of forbidden) {
        expect(text.includes(name), `${path.relative(".", file)} contains ${name}`).toBe(false);
      }
    }
  });

  it("never writes project files or logs content from extension source", () => {
    for (const file of sourceFiles(SRC_DIR)) {
      const text = fs.readFileSync(file, "utf8");
      // Only the read-only tools may touch the file system, and only for reading.
      if (!file.includes(`${path.sep}tools${path.sep}`)) {
        expect(/\bwriteFile|appendFile|createWriteStream\b/.test(text), path.relative(".", file)).toBe(false);
      }
      expect(/\bconsole\.(log|error|warn|info|debug)\b|\bprocess\.stdout\b|\bprocess\.stderr\b/.test(text), path.relative(".", file)).toBe(false);
    }
  });

  it("keeps public docs free of local paths and records license sources", () => {
    const docs = ["README.md", "docs/environment.md", "docs/usage.md", "docs/limits.md", "docs/context.md", "docs/acceptance.md"];
    for (const name of docs) {
      const text = fs.readFileSync(name, "utf8");
      expect(text.includes("/Users/"), name).toBe(false);
      expect(/sk-[A-Za-z0-9]{8,}/.test(text), name).toBe(false);
    }
    expect(fs.readFileSync("docs/environment.md", "utf8")).toContain("许可证来源");
  });
});
