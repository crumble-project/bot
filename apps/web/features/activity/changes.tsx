import { useMutation } from "@tanstack/react-query";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmAction } from "@/components/page";
import type { Change } from "./api";
import { queryClient, send } from "@/lib/api";
import { activityKey } from "./api";
import { invalidateBots } from "@/features/bots/api";

const VERBS: Record<Change["action"], string> = {
  create: "added",
  update: "changed",
  delete: "deleted",
  revert: "reverted",
};

function actorLabel(change: Change, botName: string | null) {
  switch (change.actor) {
    case "owner":
      return "You";
    case "bot":
      return botName ?? "A bot";
    case "review":
      return botName ? `${botName}'s review` : "A review";
    case "curator":
      return "The curator";
  }
}

export function changeSummary(change: Change, botName: string | null) {
  return `${actorLabel(change, botName)} ${VERBS[change.action]} memory`;
}

export function RevertChange({ change }: { change: Change }) {
  const revert = useMutation({
    mutationFn: () =>
      send<"revertChange">(
        `/v1/changes/${encodeURIComponent(change.id)}/revert`,
        "POST",
      ),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: activityKey }),
        invalidateBots(),
      ]),
  });

  return (
    <>
      <ConfirmAction
        title="Revert this change?"
        description={
          change.before !== null
            ? "The memory goes back to how it was before this change. Anything changed since is replaced. The revert is recorded, so you can undo it too."
            : "The memory is cleared again. The revert is recorded, so you can undo it too."
        }
        action="Revert"
        onConfirm={() => revert.mutate()}
        trigger={
          <Button variant="ghost" size="sm" disabled={revert.isPending}>
            Revert
          </Button>
        }
      />
      {revert.isError && (
        <Alert variant="destructive" className="basis-full">
          <AlertDescription>{revert.error.message}</AlertDescription>
        </Alert>
      )}
    </>
  );
}
