import type { UseQueryResult } from "@tanstack/react-query";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { FieldError } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { Section, SettingRow } from "@/components/page";
import { formatCost, formatTokens } from "@/features/chat/usage";
import type { Provider, Usage } from "./api";
import { ProviderTile } from "./provider-tile";

type Totals = { tokens: number; cost: number };

const amount = ({ tokens, cost }: Totals) =>
  [formatTokens(tokens), formatCost(cost)].filter(Boolean).join(" · ");

const total = (rows: ReadonlyArray<Totals>) =>
  rows.reduce(
    (sum, row) => ({
      tokens: sum.tokens + row.tokens,
      cost: sum.cost + row.cost,
    }),
    { tokens: 0, cost: 0 },
  );

const bots = (count: number) => (count === 1 ? "1 bot" : `${count} bots`);

function Amount({ totals }: { totals: Totals }) {
  return (
    <span className="text-xs text-muted-foreground tabular-nums">
      {amount(totals)}
    </span>
  );
}

function byProvider(models: Usage["models"]) {
  const groups = new Map<string, Usage["models"]>();

  for (const row of models) {
    groups.set(row.provider, [...(groups.get(row.provider) ?? []), row]);
  }

  return [...groups];
}

function ProviderUsage({
  id,
  provider,
  models,
}: {
  id: string;
  provider: Provider | undefined;
  models: Usage["models"];
}) {
  return (
    <Section
      title={provider?.name ?? id}
      icon={provider && <ProviderTile provider={provider} />}
      action={<Amount totals={total(models)} />}
    >
      {models.map((row) => (
        <SettingRow
          key={row.model}
          title={<span className="truncate">{row.model}</span>}
        >
          <Amount totals={row} />
        </SettingRow>
      ))}
    </Section>
  );
}

function UsageSections({
  usage,
  providers,
}: {
  usage: Usage;
  providers: Array<Provider>;
}) {
  if (!usage.models.length && !usage.tools.length) {
    return (
      <Empty className="rounded-xl border">
        <EmptyHeader>
          <EmptyTitle>
            {usage.unmeasured ? "Usage not measured" : "No usage yet"}
          </EmptyTitle>
          <EmptyDescription>
            {usage.unmeasured
              ? `No usage was reported for ${bots(usage.unmeasured)}, such as chats from before the move to Axon. Usage shows here once a bot answers on Axon.`
              : "Usage shows here once a bot calls a model."}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const all = total([...usage.models, ...usage.tools]);

  return (
    <>
      <div className="flex flex-col gap-1">
        <p className="font-heading text-2xl font-semibold tabular-nums">
          {formatCost(all.cost) ?? formatTokens(all.tokens)}
        </p>
        <p className="text-sm text-muted-foreground">
          {formatCost(all.cost) && `${formatTokens(all.tokens)}. `}
          Every bot&apos;s answers and side answers on Axon, with the cost the
          provider reported.
          {usage.unmeasured > 0 &&
            ` Usage of ${bots(usage.unmeasured)} is missing in whole or in part, so the total may be higher.`}
        </p>
      </div>
      {byProvider(usage.models).map(([id, models]) => (
        <ProviderUsage
          key={id}
          id={id}
          provider={providers.find((item) => item.provider === id)}
          models={models}
        />
      ))}
      {usage.tools.length > 0 && (
        <Section
          title="Tools"
          description="Tools that call a model of their own."
          action={<Amount totals={total(usage.tools)} />}
        >
          {usage.tools.map((row) => (
            <SettingRow
              key={row.name}
              title={<span className="truncate">{row.name}</span>}
            >
              <Amount totals={row} />
            </SettingRow>
          ))}
        </Section>
      )}
    </>
  );
}

export function UsageView({
  usage,
  providers,
}: {
  usage: UseQueryResult<Usage>;
  providers: Array<Provider>;
}) {
  if (usage.isPending) {
    return <Skeleton className="h-40 rounded-xl" />;
  }

  if (usage.isError) {
    return <FieldError>{usage.error.message}</FieldError>;
  }

  return <UsageSections usage={usage.data} providers={providers} />;
}
