import { describe, expect, test } from "bun:test";
import { envApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { boot, BootError } from "../src/boot.ts";

function unconfiguredProvider(): Provider {
  const model: Model<string> = {
    id: "unreachable-model",
    name: "Unreachable Model",
    api: "faux",
    provider: "unconfigured-test-provider",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  };
  return {
    id: "unconfigured-test-provider",
    name: "Unconfigured Test Provider",
    auth: { apiKey: envApiKeyAuth("Unconfigured Test Provider", ["THIS_ENV_VAR_SHOULD_NEVER_BE_SET_XYZ"]) },
    getModels: () => [model],
    stream: () => {
      throw new Error("not reachable in boot tests");
    },
    streamSimple: () => {
      throw new Error("not reachable in boot tests");
    },
  };
}

describe("boot", () => {
  test("resolves an Assistant against a registered custom provider", async () => {
    const faux = fauxProvider({ provider: "test-faux", api: "test-faux" });
    const { assistants, models } = await boot({
      assistants: {
        "research-assistant": { systemPrompt: "You are helpful.", model: "test-faux/faux-1" },
      },
      providers: [faux.provider],
    });

    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ name: "research-assistant", systemPrompt: "You are helpful.", thinkingLevel: "off" });
    expect(assistants[0]?.model.id).toBe("faux-1");
    expect(models.getModel("test-faux", "faux-1")).toBeDefined();
  });

  test("defaults thinkingLevel to off and honors an explicit override", async () => {
    const faux = fauxProvider({ provider: "test-faux-2", api: "test-faux-2" });
    const { assistants } = await boot({
      assistants: {
        a: { systemPrompt: "a", model: "test-faux-2/faux-1" },
        b: { systemPrompt: "b", model: "test-faux-2/faux-1", thinkingLevel: "high" },
      },
      providers: [faux.provider],
    });
    expect(assistants.find((a) => a.name === "a")?.thinkingLevel).toBe("off");
    expect(assistants.find((a) => a.name === "b")?.thinkingLevel).toBe("high");
  });

  test("fails fast on a malformed Model reference", async () => {
    await expect(
      boot({ assistants: { bad: { systemPrompt: "x", model: "no-slash-here" } } }),
    ).rejects.toThrow(BootError);
  });

  test("fails fast on an unresolvable Model reference", async () => {
    const faux = fauxProvider({ provider: "test-faux-3", api: "test-faux-3" });
    await expect(
      boot({
        assistants: { ghost: { systemPrompt: "x", model: "test-faux-3/does-not-exist" } },
        providers: [faux.provider],
      }),
    ).rejects.toThrow(/unresolvable Model reference/);
  });

  test("fails fast with an actionable message when credentials are missing", async () => {
    // findEnvKeys only reports vars that are already set, so the unset case falls back to the
    // provider's own auth display name rather than the literal env var (see boot.ts authHint).
    await expect(
      boot({
        assistants: { ghost: { systemPrompt: "x", model: "unconfigured-test-provider/unreachable-model" } },
        providers: [unconfiguredProvider()],
      }),
    ).rejects.toThrow(/configure Unconfigured Test Provider/);
  });
});
