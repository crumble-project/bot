type Usage = { totalTokens: number; cost: { total: number } };

type Bucket = Record<string, Usage>;

// A bot's token and cost totals, keyed by `provider/model` and by tool name.
export type UsageState = { models: Bucket; tools: Bucket };

type Totals = { tokens: number; cost: number };

const sum = (states: ReadonlyArray<UsageState>, bucket: keyof UsageState) => {
  const totals = new Map<string, Totals>();

  for (const state of states) {
    for (const [key, usage] of Object.entries<Usage>(state[bucket])) {
      const total = totals.get(key) ?? { tokens: 0, cost: 0 };

      total.tokens += usage.totalTokens;
      total.cost += usage.cost.total;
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

export function usageSummary(states: ReadonlyArray<UsageState>) {
  return {
    models: sum(states, "models").map(([key, totals]) => ({
      ...modelOf(key),
      ...totals,
    })),
    tools: sum(states, "tools").map(([name, totals]) => ({ name, ...totals })),
  };
}
