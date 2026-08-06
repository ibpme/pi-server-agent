import { describe, expect, test } from "bun:test";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { applyToolSafety } from "../../src/tools/safety.ts";

function tool(execute: AgentTool["execute"]): AgentTool {
  return {
    name: "test-tool",
    label: "Test Tool",
    description: "A test tool.",
    parameters: Type.Object({}),
    execute,
  };
}

const okResult: AgentToolResult<unknown> = { content: [{ type: "text", text: "ok" }], details: {} };

describe("applyToolSafety", () => {
  test("kills a hanging tool at its timeout, even when the tool ignores the abort signal", async () => {
    const hanging = tool(() => new Promise<AgentToolResult<unknown>>(() => {}));
    const [wrapped] = applyToolSafety([hanging], { timeoutMs: 20, maxOutputBytes: 1024, concurrency: 4 });

    await expect(wrapped!.execute("id-1", {}, undefined, undefined)).rejects.toThrow(/timed out/);
  });

  test("a tool that resolves before its timeout is unaffected", async () => {
    const fast = tool(async () => okResult);
    const [wrapped] = applyToolSafety([fast], { timeoutMs: 1000, maxOutputBytes: 1024, concurrency: 4 });

    await expect(wrapped!.execute("id-1", {}, undefined, undefined)).resolves.toEqual(okResult);
  });

  test("truncates oversized tool output to the configured byte cap", async () => {
    const big = tool(async () => ({ content: [{ type: "text" as const, text: "x".repeat(1000) }], details: {} }));
    const [wrapped] = applyToolSafety([big], { timeoutMs: 1000, maxOutputBytes: 100, concurrency: 4 });

    const result = await wrapped!.execute("id-1", {}, undefined, undefined);
    const block = result.content[0];
    if (block?.type !== "text") throw new Error("expected text content");
    expect(block.text.length).toBeLessThan(1000);
    expect(block.text).toContain("truncated");
  });

  test("leaves output under the byte cap untouched", async () => {
    const small = tool(async () => okResult);
    const [wrapped] = applyToolSafety([small], { timeoutMs: 1000, maxOutputBytes: 1024, concurrency: 4 });

    await expect(wrapped!.execute("id-1", {}, undefined, undefined)).resolves.toEqual(okResult);
  });

  test("caps how many calls across the batch execute concurrently", async () => {
    let current = 0;
    let maxObserved = 0;
    const gated = tool(async () => {
      current++;
      maxObserved = Math.max(maxObserved, current);
      await new Promise((resolve) => setTimeout(resolve, 20));
      current--;
      return okResult;
    });
    const [wrapped] = applyToolSafety([gated], { timeoutMs: 1000, maxOutputBytes: 1024, concurrency: 2 });

    await Promise.all(Array.from({ length: 6 }, () => wrapped!.execute("id", {}, undefined, undefined)));

    expect(maxObserved).toBe(2);
  });

  test("shares one concurrency cap across every tool in the batch", async () => {
    let current = 0;
    let maxObserved = 0;
    const makeGated = () =>
      tool(async () => {
        current++;
        maxObserved = Math.max(maxObserved, current);
        await new Promise((resolve) => setTimeout(resolve, 20));
        current--;
        return okResult;
      });
    const [a, b] = applyToolSafety([makeGated(), makeGated()], { timeoutMs: 1000, maxOutputBytes: 1024, concurrency: 1 });

    await Promise.all([a!.execute("id-1", {}, undefined, undefined), b!.execute("id-2", {}, undefined, undefined)]);

    expect(maxObserved).toBe(1);
  });

  test("a thrown error propagates so pi-agent-core's loop can turn it into an error result", async () => {
    const throwing = tool(async () => {
      throw new Error("tool blew up");
    });
    const [wrapped] = applyToolSafety([throwing], { timeoutMs: 1000, maxOutputBytes: 1024, concurrency: 4 });

    await expect(wrapped!.execute("id-1", {}, undefined, undefined)).rejects.toThrow("tool blew up");
  });
});
