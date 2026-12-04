import { RowTile } from "@/components/page";
import type { Provider } from "./api";

export function ProviderTile({ provider }: { provider: Provider }) {
  return (
    <RowTile className="font-heading text-sm font-semibold text-foreground">
      <span aria-hidden="true">{provider.name.slice(0, 1).toUpperCase()}</span>
    </RowTile>
  );
}
