import { expect, test } from "bun:test";
import { usageSummary } from "./usage-summary";
import type { UsageState } from "./usage-summary";

const usage = (tokens: number, cost: number) => ({ tokens, cost });

test("sums each model and tool across bots, most tokens first", () => {
  const first: UsageState = {
    models: {
      "anthropic/claude-sonnet-5-5": usage(100, 0.5),
      "openai/gpt-6": usage(10, 0.25),
    },
    tools: { vision: usage(5, 0.01) },
    complete: true,
  };

  const second: UsageState = {
    models: { "openai/gpt-6": usage(200, 1) },
    tools: {},
    complete: true,
  };

  expect(usageSummary([first, second])).toEqual({
    models: [
      { provider: "openai", model: "gpt-6", tokens: 210, cost: 1.25 },
      {
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        tokens: 100,
        cost: 0.5,
      },
    ],
    tools: [{ name: "vision", tokens: 5, cost: 0.01 }],
    unmeasured: 0,
  });
});

test("splits a model key at its first slash", () => {
  const state: UsageState = {
    models: { "openrouter/meta/llama-5": usage(1, 0) },
    tools: {},
    complete: true,
  };

  expect(usageSummary([state]).models).toEqual([
    { provider: "openrouter", model: "meta/llama-5", tokens: 1, cost: 0 },
  ]);
});

test("counts bots without a usage record as unmeasured, not as zero", () => {
  expect(usageSummary([undefined, undefined])).toEqual({
    models: [],
    tools: [],
    unmeasured: 2,
  });
});

test("keeps an incomplete record's totals and counts the bot as unmeasured", () => {
  const partial: UsageState = {
    models: { "soma/m1": usage(40, 0.2) },
    tools: {},
    complete: false,
  };

  expect(usageSummary([partial])).toEqual({
    models: [{ provider: "soma", model: "m1", tokens: 40, cost: 0.2 }],
    tools: [],
    unmeasured: 1,
  });
});

test("returns empty lists without bots", () => {
  expect(usageSummary([])).toEqual({ models: [], tools: [], unmeasured: 0 });
});
