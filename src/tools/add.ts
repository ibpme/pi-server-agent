import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";

const parameters = Type.Object({
  a: Type.Number({ description: "First addend." }),
  b: Type.Number({ description: "Second addend." }),
});

/** Ships as this milestone's documentation-and-test example Tool — not wired into any Assistant's Policy by default. */
export const addTool: AgentTool<typeof parameters> = {
  name: "add",
  label: "Add",
  description: "Adds two numbers and returns their sum.",
  parameters,
  execute: async (_toolCallId, params: Static<typeof parameters>) => {
    const sum = params.a + params.b;
    return { content: [{ type: "text", text: String(sum) }], details: { sum } };
  },
};
