import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Predicate } from "effect";
import { z } from "zod";
import type { UsageState } from "../bots/usage-summary";
import type { AxonProcess } from "./rpc";

// A bot's usage as Axon reported it, kept in the bot's Axon storage so it
// goes with the bot. Axon's `state.usage` is the running total of a session
// (its log replays it on resume, side questions included), so the bot's
// session is recorded as a total and only its growth is added: a resumed
// session, a retried turn or a repeated recording never counts twice. An
// aside's session is thrown away after one question and counts whole.
const LEDGER = "usage.json";
const STATE_WAIT_MS = 2000;

const wireUsage = z.looseObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache_read: z.number().nonnegative(),
  cache_write: z.number().nonnegative(),
  cost: z.number().nonnegative(),
});

const stateReply = z.looseObject({ usage: wireUsage });

const tally = z.object({ tokens: z.number(), cost: z.number() });

type Tally = z.infer<typeof tally>;

const ledger = z.object({
  models: z.record(z.string(), tally),
  // The bot's session total when last recorded.
  session: tally.extend({ id: z.string() }).optional(),
  // The bot's session whose total could not be read: its growth is missing
  // until a later recording of the same session catches up.
  pending: z.string().optional(),
  // Usage was lost: an aside's Axon died or did not answer before its
  // session was removed, or the bot moved to a new session while the old
  // one's growth was still pending.
  incomplete: z.boolean().optional(),
});

type Ledger = z.infer<typeof ledger>;

export type UsageModel = { provider: string; model: string };

// The bot's own session, or an aside's single-use one.
export type UsageSource = "session" | "aside";

const ZERO: Tally = { tokens: 0, cost: 0 };

const writes = new Map<string, Promise<unknown>>();

async function read(storage: string): Promise<Ledger | undefined> {
  const text = await readFile(join(storage, LEDGER), "utf8").catch(
    (error: unknown) => {
      if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
        return undefined;
      }

      throw error;
    },
  );

  return text === undefined ? undefined : ledger.parse(JSON.parse(text));
}

// One change at a time per bot, so a turn and an aside can't lose each
// other's update. The storage must exist: a deleted bot gets no new ledger.
function change(storage: string, update: (current: Ledger) => Ledger) {
  const previous = writes.get(storage) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const updated = update((await read(storage)) ?? { models: {} });
      const temporary = join(storage, `${LEDGER}.tmp`);
      await writeFile(temporary, JSON.stringify(updated));
      await rename(temporary, join(storage, LEDGER));
    });
  writes.set(storage, next);
  void next
    .finally(() => {
      if (writes.get(storage) === next) {
        writes.delete(storage);
      }
    })
    .catch(() => undefined);

  return next;
}

// Tokens as Pi counted them: input, output and cache. Reasoning tokens are
// part of the output.
const tallyOf = (usage: z.infer<typeof wireUsage>): Tally => ({
  tokens: usage.input + usage.output + usage.cache_read + usage.cache_write,
  cost: usage.cost,
});

async function sessionUsage(axon: AxonProcess) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), STATE_WAIT_MS);
  });

  try {
    const reply = await Promise.race([axon.request("state", {}), timeout]);
    const parsed = stateReply.safeParse(reply);

    return parsed.success ? tallyOf(parsed.data.usage) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const growth = (total: Tally, before: Tally): Tally =>
  total.tokens < before.tokens || total.cost < before.cost
    ? ZERO
    : { tokens: total.tokens - before.tokens, cost: total.cost - before.cost };

function add(models: Ledger["models"], key: string, amount: Tally) {
  const current = models[key] ?? ZERO;

  return amount.tokens === 0 && amount.cost === 0
    ? models
    : {
        ...models,
        [key]: {
          tokens: current.tokens + amount.tokens,
          cost: current.cost + amount.cost,
        },
      };
}

// Records what `axon` used so far, under the model the bot ran on. Call it
// before the process shuts down. It never throws: a lost aside marks the
// ledger incomplete, and an unread session total marks it pending until the
// same session's next recording catches up, or incomplete when the bot moves
// to another session first.
export async function recordUsage(
  storage: string,
  axon: AxonProcess,
  model: UsageModel,
  source: UsageSource,
) {
  const total = await sessionUsage(axon);
  const key = `${model.provider}/${model.model}`;

  await change(storage, (current) => {
    if (source === "aside") {
      return total
        ? { ...current, models: add(current.models, key, total) }
        : { ...current, incomplete: true };
    }

    const { pending, ...rest } = current;
    const lost =
      current.incomplete === true ||
      (pending !== undefined && pending !== axon.sessionId);
    const marked = lost ? { ...rest, incomplete: true } : rest;

    if (!total) {
      return { ...marked, pending: axon.sessionId };
    }

    const before =
      current.session?.id === axon.sessionId ? current.session : ZERO;

    return {
      ...marked,
      models: add(current.models, key, growth(total, before)),
      session: { id: axon.sessionId, ...total },
    };
  }).catch(() => undefined);
}

// The bot's recorded usage, or undefined when Axon never reported any.
export async function readUsage(
  storage: string,
): Promise<UsageState | undefined> {
  const current = await read(storage).catch(() => undefined);

  return (
    current && {
      models: current.models,
      tools: {},
      complete: current.incomplete !== true && current.pending === undefined,
    }
  );
}
