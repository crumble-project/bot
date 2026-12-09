import { diffLines } from "diff";
import { cn } from "@/lib/utils";

type Diffable =
  | { content: string }
  | {
      name: string;
      description: string;
      instructions: string;
      documents: Array<{ path: string; content: string }>;
    }
  | null;

function lines(state: Diffable) {
  if (!state) {
    return [];
  }

  if ("content" in state) {
    return state.content.split("\n");
  }

  return [
    `# ${state.name}`,
    state.description,
    "",
    ...state.instructions.split("\n"),
    ...state.documents.flatMap((document) => [
      "",
      `--- ${document.path}`,
      ...document.content.split("\n"),
    ]),
  ];
}

type DiffLine = { kind: " " | "-" | "+"; text: string };

const textOf = (state: Diffable) =>
  lines(state)
    .map((line) => `${line}\n`)
    .join("");

function diff(before: Diffable, after: Diffable): Array<DiffLine> {
  return diffLines(textOf(before), textOf(after)).flatMap((part) => {
    const kind: DiffLine["kind"] = part.added ? "+" : part.removed ? "-" : " ";

    return part.value
      ? part.value
          .slice(0, -1)
          .split("\n")
          .map((text) => ({ kind, text }))
      : [];
  });
}

const LINE_STYLE: Record<DiffLine["kind"], string> = {
  " ": "text-muted-foreground",
  "-": "bg-destructive/10 text-destructive",
  "+": "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
};

export function StateDiff({
  before,
  after,
}: {
  before: Diffable;
  after: Diffable;
}) {
  return (
    <pre className="overflow-x-auto rounded-md bg-muted py-3 font-mono text-xs">
      {diff(before, after).map((line, index) => (
        <div
          key={index}
          className={cn("px-3 whitespace-pre-wrap", LINE_STYLE[line.kind])}
        >
          {line.kind} {line.text}
        </div>
      ))}
    </pre>
  );
}
