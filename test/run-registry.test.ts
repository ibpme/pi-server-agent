import { describe, expect, test } from "bun:test";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createLiveRunRegistry } from "../src/run-registry.ts";
import { RunInProgressError } from "../src/openai/errors.ts";

const fakeAgent = {} as Agent;

const refA = { principal: { id: "alice" }, conversationId: "conv-1" };
const refB = { principal: { id: "bob" }, conversationId: "conv-1" };

describe("createLiveRunRegistry", () => {
  test("get returns undefined for a Conversation with no reservation", () => {
    const registry = createLiveRunRegistry();
    expect(registry.get(refA)).toBeUndefined();
  });

  test("resolve makes the Agent visible via get", () => {
    const registry = createLiveRunRegistry();
    registry.reserve(refA);
    registry.resolve(refA, fakeAgent);
    expect(registry.get(refA)).toBe(fakeAgent);
  });

  test("reserve throws RunInProgressError when the Conversation already has an active reservation", () => {
    const registry = createLiveRunRegistry();
    registry.reserve(refA);
    expect(() => registry.reserve(refA)).toThrow(RunInProgressError);
  });

  test("release frees the slot so a later reserve succeeds", () => {
    const registry = createLiveRunRegistry();
    registry.reserve(refA);
    registry.resolve(refA, fakeAgent);
    registry.release(refA);
    expect(registry.get(refA)).toBeUndefined();
    expect(() => registry.reserve(refA)).not.toThrow();
  });

  test("a reservation for one Conversation does not block a different conversationId", () => {
    const registry = createLiveRunRegistry();
    registry.reserve(refA);
    expect(() => registry.reserve({ principal: { id: "alice" }, conversationId: "conv-2" })).not.toThrow();
  });

  test("two Principals sharing a conversationId get independent slots", () => {
    const registry = createLiveRunRegistry();
    registry.reserve(refA);
    expect(() => registry.reserve(refB)).not.toThrow();
    expect(registry.get(refA)).toBeUndefined();
    registry.resolve(refB, fakeAgent);
    expect(registry.get(refA)).toBeUndefined();
    expect(registry.get(refB)).toBe(fakeAgent);
  });
});
