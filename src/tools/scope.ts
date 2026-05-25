/**
 * Project scope: root resolution, path admission and file filtering.
 *
 * The detour agent must never read outside the project that the main session
 * is working in, and must never read credential-like files.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ProjectScope {
  /** Real path of the project root (git worktree top-level or session cwd). */
  root: string;
  /** Directory relative paths are resolved against (session cwd). */
  baseCwd: string;
  /** How the root was determined. */
  source: "git" | "cwd";
}

export type RootResult =
  | { ok: true; scope: ProjectScope }
  | { ok: false; reason: string };

/** Default deny patterns: matched against any path segment or the basename. */
const DENY_DIR_NAMES = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker", "node_modules"]);
const DENY_BASENAME_PATTERNS: RegExp[] = [
  /^\.env$/i,
  /^\.env\./i,
  /\.env$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^\.git-credentials$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^credentials(\.json|\.ya?ml|\.toml)?$/i,
  /^secrets?(\..*)?$/i,
];

export function isDeniedRelative(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (DENY_DIR_NAMES.has(segment)) return true;
    if (DENY_BASENAME_PATTERNS.some((pattern) => pattern.test(segment))) return true;
  }
  return false;
}

export function toRelative(root: string, absolutePath: string): string | undefined {
  const rel = path.relative(root, absolutePath);
  if (rel === "") return ".";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}

/**
 * Resolve the project root for a session cwd.
 *
 * Uses `git rev-parse --show-toplevel` so linked worktrees stay separate.
 * When git confirms the directory is not a repository, the session cwd is used.
 * When the root cannot be confirmed at all, file tools stay disabled.
 */
export function resolveProjectScope(baseCwd: string, exec: typeof execFileSync = execFileSync): RootResult {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(baseCwd);
  } catch {
    return { ok: false, reason: `无法确认工作目录：${baseCwd}` };
  }

  try {
    const out = exec("git", ["rev-parse", "--show-toplevel"], {
      cwd: realCwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const top = String(out).trim();
    if (top) {
      const realTop = fs.realpathSync(top);
      if (toRelative(realTop, realCwd) !== undefined) {
        return { ok: true, scope: { root: realTop, baseCwd: realCwd, source: "git" } };
      }
    }
  } catch (error) {
    const stderr = describeExecError(error);
    if (!isNotAGitRepository(stderr)) {
      return { ok: false, reason: `无法确认项目根目录：${stderr || "git 不可用"}` };
    }
  }

  return { ok: true, scope: { root: realCwd, baseCwd: realCwd, source: "cwd" } };
}

function describeExecError(error: unknown): string {
  if (error && typeof error === "object") {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

function isNotAGitRepository(stderr: string): boolean {
  return /not a git repository/i.test(stderr);
}

export type Admission =
  | { ok: true; absolute: string; relative: string }
  | { ok: false; reason: string };

/**
 * Resolve a user/model supplied path and admit it when it stays inside the
 * project root and is not denied.
 */
export function admitPath(scope: ProjectScope, inputPath: string): Admission {
  if (typeof inputPath !== "string" || inputPath.trim() === "") {
    return { ok: false, reason: "路径为空" };
  }
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(scope.baseCwd, inputPath);

  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { ok: false, reason: `路径不存在：${inputPath}` };
  }

  const relative = toRelative(scope.root, real);
  if (relative === undefined) {
    return { ok: false, reason: `路径在项目范围之外：${inputPath}` };
  }
  if (isDeniedRelative(relative)) {
    return { ok: false, reason: `文件被排除：${relative}` };
  }

  return { ok: true, absolute: real, relative };
}

export interface WalkEntry {
  absolute: string;
  relative: string;
  kind: "file" | "directory";
}

/**
 * Walk admitted entries under a directory without following symlinks.
 * Stops when the time budget is exhausted.
 */
export interface WalkResult {
  timedOut: boolean;
  aborted: boolean;
}

export function walkScope(
  scope: ProjectScope,
  startDirectory: string,
  options: { deadline: number; onEntry: (entry: WalkEntry) => boolean | void; signal?: AbortSignal },
): WalkResult {
  const stack: string[] = [startDirectory];
  let timedOut = false;
  let aborted = false;

  while (stack.length > 0) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }
    if (Date.now() > options.deadline) {
      timedOut = true;
      break;
    }
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const absolute = path.join(current, entry.name);
      const relative = toRelative(scope.root, absolute);
      if (relative === undefined) continue;
      if (isDeniedRelative(relative)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.onEntry({ absolute, relative, kind: "file" }) === false) break;
    }
    if (aborted) break;
  }

  return { timedOut, aborted };
}

/** True when the entry is a regular readable file (rejects devices, pipes, sockets). */
export function isRegularFile(absolutePath: string): boolean {
  try {
    const stat = fs.statSync(absolutePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** True when the entry is a directory. */
export function isDirectory(absolutePath: string): boolean {
  try {
    return fs.statSync(absolutePath).isDirectory();
  } catch {
    return false;
  }
}
