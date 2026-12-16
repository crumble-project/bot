type Totals = { tokens: number; cost: number };

type Bucket = Record<string, Totals>;

// A bot's token and cost totals as Axon reported them, keyed by
// `provider/model` and by tool name. complete: nothing the bot used since
// Crumble started recording was lost.
export type UsageState = { models: Bucket; tools: Bucket; complete: boolean };

const sum = (states: ReadonlyArray<UsageState>, bucket: "models" | "tools") => {
  const totals = new Map<string, Totals>();

  for (const state of states) {
    for (const [key, usage] of Object.entries(state[bucket])) {
      const total = totals.get(key) ?? { tokens: 0, cost: 0 };

      total.tokens += usage.tokens;
      total.cost += usage.cost;
      totals.set(key, total);
    }
  }

  return [...totals].sort(([, a], [, b]) => b.tokens - a.tokens);
};

const modelOf = (key: string) => {
  const slash = key.indexOf("/");

  return slash < 0
    ? { provider: "", model: key }
    : { provider: key.slice(0, slash), model: key.slice(slash + 1) };
};

// undefined: a bot whose usage Axon never reported. It and a bot with an
// incomplete record count as unmeasured, never as zero.
export function usageSummary(states: ReadonlyArray<UsageState | undefined>) {
  const measured = states.filter((state) => state !== undefined);

  return {
    models: sum(measured, "models").map(([key, totals]) => ({
      ...modelOf(key),
      ...totals,
    })),
    tools: sum(measured, "tools").map(([name, totals]) => ({
      name,
      ...totals,
    })),
    unmeasured: states.filter((state) => !state?.complete).length,
  };
}
