import {
  IconArrowDown,
  IconArrowRight,
  IconArrowUp,
} from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { displayDetails } from "@crumble/server/contract/tool-details";
import type { DisplayDetails } from "@crumble/server/contract/tool-details";
import { DISPLAY_TOOL_NAME } from "@crumble/server/contract/tools";
import { toolDetailsOf } from "./tool-details";
import { messageCard } from "./message-card";
import type { Message } from "./api";

type Stat = Extract<DisplayDetails, { kind: "stats" }>["items"][number];

const displayOf = (message: Message) =>
  toolDetailsOf(message, displayDetails, DISPLAY_TOOL_NAME);

export const displayResult = messageCard(displayOf, ({ result }) => (
  <DisplayCard display={result} />
));

function DisplayCard({ display }: { display: DisplayDetails }) {
  return (
    <div className="flex max-w-full flex-col gap-2 rounded-xl border p-3">
      {display.title && (
        <span className="text-sm font-medium">{display.title}</span>
      )}
      {display.kind === "stats" && <Stats items={display.items} />}
      {display.kind === "table" && (
        <Table columns={display.columns} rows={display.rows} />
      )}
    </div>
  );
}

const TREND = {
  up: IconArrowUp,
  down: IconArrowDown,
  flat: IconArrowRight,
};

function Stats({ items }: { items: Array<Stat> }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3">
      {items.map((item) => {
        const Icon = item.trend ? TREND[item.trend] : null;

        return (
          <div key={item.label} className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{item.label}</span>
            <span className="text-2xl font-semibold tabular-nums">
              {item.value}
            </span>
            {item.change && (
              <span
                className={cn(
                  "flex items-center gap-1 text-xs",
                  item.trend === "up" &&
                    "text-emerald-600 dark:text-emerald-400",
                  item.trend === "down" && "text-destructive",
                  (!item.trend || item.trend === "flat") &&
                    "text-muted-foreground",
                )}
              >
                {Icon && <Icon className="size-3" />}
                {item.change}
              </span>
            )}
            {item.caption && (
              <span className="text-xs text-muted-foreground">
                {item.caption}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

const numberFormat = new Intl.NumberFormat();

const isNumber = (cell: string | number | undefined): cell is number =>
  Number.isFinite(cell);

function Table({
  columns,
  rows,
}: {
  columns: Array<string>;
  rows: Array<Array<string | number>>;
}) {
  const numeric = columns.map((_, index) =>
    rows.every((row) => isNumber(row[index])),
  );

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-muted-foreground">
            {columns.map((column, index) => (
              <th
                key={column}
                className={cn(
                  "px-2 py-1.5 font-medium",
                  numeric[index] ? "text-right" : "text-left",
                )}
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-b last:border-0">
              {row.map((cell, index) => (
                <td
                  key={index}
                  className={cn(
                    "px-2 py-1.5",
                    numeric[index] && "text-right tabular-nums",
                  )}
                >
                  {isNumber(cell) ? numberFormat.format(cell) : cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
