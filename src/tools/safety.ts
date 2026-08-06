import { truncateTail } from "@earendil-works/pi-agent-core";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolSafetyOptions } from "../types.ts";

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_TOOL_MAX_OUTPUT_BYTES = 50 * 1024;
export const DEFAULT_TOOL_CONCURRENCY = 4;

/** A counting semaphore bounding how many tool executions run at once within one Run. */
class Semaphore {
  private available: number;
  private readonly queue: (() => void)[] = [];

  constructor(limit: number) {
    this.available = limit;
  }

  acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available--;
      return Promise.resolve(() => this.release());
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.available--;
        resolve(() => this.release());
      });
    });
  }

  private release(): void {
    this.available++;
    const next = this.queue.shift();
    if (next) next();
  }
}

/**
 * Composes a timeout onto the Run's abort signal (`AbortSignal.any([runSignal,
 * AbortSignal.timeout(...)])`), and races the tool's own promise against the timeout so expiry
 * produces an error result even if the tool ignores the signal it was handed.
 */
function withTimeout(tool: AgentTool, timeoutMs: number): AgentTool {
  return {
    ...tool,
    execute: (toolCallId, params, signal, onUpdate) => {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const composedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const timedOut = new Promise<never>((_, reject) => {
        timeoutSignal.addEventListener("abort", () => reject(new Error(`Tool "${tool.name}" timed out after ${timeoutMs}ms`)), { once: true });
      });
      return Promise.race([tool.execute(toolCallId, params, composedSignal, onUpdate), timedOut]);
    },
  };
}

/** Caps a tool result's text content to `maxOutputBytes` using pi's own truncation util. */
function withOutputCap(tool: AgentTool, maxOutputBytes: number): AgentTool {
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const result = await tool.execute(toolCallId, params, signal, onUpdate);
      return { ...result, content: result.content.map((block) => capBlock(block, maxOutputBytes)) };
    },
  };
}

function capBlock<T extends AgentToolResult<unknown>["content"][number]>(block: T, maxOutputBytes: number): T {
  if (block.type !== "text") return block;
  // `truncateTail`'s own line-count default (2000) stays active alongside the byte cap —
  // whichever limit is hit first wins. Left as-is: a second guard against pathological
  // line-heavy output that stays under the byte cap.
  const { content, truncated } = truncateTail(block.text, { maxBytes: maxOutputBytes });
  if (!truncated) return block;
  return { ...block, text: `${content}\n[truncated: tool output exceeded ${maxOutputBytes} bytes]` };
}

/** Bounds how many of this tool's calls execute concurrently within one Run. */
function withConcurrencyLimit(tool: AgentTool, semaphore: Semaphore): AgentTool {
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const release = await semaphore.acquire();
      try {
        return await tool.execute(toolCallId, params, signal, onUpdate);
      } finally {
        release();
      }
    },
  };
}

/**
 * Wraps every Tool an Assistant owns with the three execution guards required by issue #2:
 * per-tool timeout, output size cap, and a concurrency cap shared across the whole batch.
 * Call once per Run — the concurrency cap is scoped to a fresh Semaphore each time so it
 * bounds one Run's parallel tool batch, not every Run on the server.
 */
export function applyToolSafety(tools: readonly AgentTool[], options: ToolSafetyOptions): AgentTool[] {
  const semaphore = new Semaphore(options.concurrency);
  return tools.map((tool) => withConcurrencyLimit(withTimeout(withOutputCap(tool, options.maxOutputBytes), options.timeoutMs), semaphore));
}
