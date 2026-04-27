/**
 * Shared types for pi-detour.
 */

export interface DetourLimits {
  /** Max tool calls an answer may make. */
  maxToolCalls: number;
  /** Max model requests per question. */
  maxModelRequests: number;
  /** Max lines one read may return. */
  maxReadLines: number;
  /** Max bytes one read may return. */
  maxReadBytes: number;
  /** Max matches a search may return. */
  maxMatches: number;
  /** Max time a recursive scan may spend, in milliseconds. */
  maxScanMs: number;
}

export const DEFAULT_LIMITS: DetourLimits = {
  maxToolCalls: 8,
  maxModelRequests: 10,
  maxReadLines: 200,
  maxReadBytes: 16 * 1024,
  maxMatches: 30,
  maxScanMs: 3000,
};

export type ToolName = "ls" | "find" | "grep" | "read";
export const READ_ONLY_TOOLS: readonly ToolName[] = ["ls", "find", "grep", "read"];
