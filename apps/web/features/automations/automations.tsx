import { Fragment, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  IconCircleCheck,
  IconCircleCheckFilled,
  IconDots,
  IconPlayerPause,
  IconPlayerPauseFilled,
  IconPlayerPlay,
  IconTrash,
} from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BotAvatar } from "@/components/bot-avatar";
import { ErrorAlert, ConfirmDeleteContent, Page } from "@/components/page";
import { botsQuery } from "@/features/bots/api";
import type { Bot } from "@/features/bots/api";
import { call, queryClient, send } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  executionsQuery,
  invalidateSchedules,
  schedulePath,
  schedulesQuery,
  scriptRunsQuery,
  toggleScheduleOptions,
} from "./api";
import type { Schedule } from "./api";
import { RunsBody } from "./runs";
import { Heading, TableFrame } from "@/components/table-frame";
import { finished, listed, statusOf } from "./timing";
import type { Status } from "./timing";

const STATUS = {
  active: {
    label: "Active",
    icon: IconCircleCheckFilled,
    className: "text-emerald-600 dark:text-emerald-400",
  },
  paused: {
    label: "Paused",
    icon: IconPlayerPauseFilled,
    className: "text-muted-foreground",
  },
  completed: {
    label: "Completed",
    icon: IconCircleCheck,
    className: "text-muted-foreground",
  },
} satisfies Record<
  Status,
  { label: string; icon: TablerIcon; className: string }
>;

function AutomationsEmpty({ firstBot }: { firstBot?: Bot | undefined }) {
  return (
    <Empty className="rounded-xl border">
      <EmptyHeader>
        <EmptyTitle className="font-heading text-lg">
          No automations yet
        </EmptyTitle>
        <EmptyDescription>
          {firstBot
            ? "Chat with a bot to set up a scheduled or event-driven automation."
            : "Create a bot, then chat with it to set up an automation."}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function AutomationTable({
  schedules,
  byId,
}: {
  schedules: Array<Schedule>;
  byId: Map<string, Bot>;
}) {
  return (
    <TableFrame>
      <TableHeader>
        <TableRow className="border-0 hover:bg-transparent">
          <Heading>Automation</Heading>
          <Heading className="hidden md:table-cell">When</Heading>
          <Heading className="hidden sm:table-cell">Next run</Heading>
          <Heading>Status</Heading>
          <TableHead className="w-10" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {schedules.map((schedule) => {
          const bot = byId.get(schedule.agentId);

          return bot ? (
            <AutomationRow
              key={schedule.id}
              schedule={schedule}
              bot={bot}
              creator={
                schedule.createdByAgentId &&
                schedule.createdByAgentId !== schedule.agentId
                  ? byId.get(schedule.createdByAgentId)
                  : undefined
              }
            />
          ) : null;
        })}
      </TableBody>
    </TableFrame>
  );
}

function AutomationsBody({
  bots,
  schedules,
}: {
  bots: UseQueryResult<Array<Bot>>;
  schedules: UseQueryResult<Array<Schedule>>;
}) {
  const firstBot = bots.data?.[0];
  const byId = new Map(bots.data?.map((bot) => [bot.id, bot]));
  const shown = listed(schedules.data ?? []);

  if (bots.isPending || schedules.isPending) {
    return <Skeleton className="h-40 rounded-xl" />;
  }

  if (schedules.isError) {
    return <ErrorAlert>{schedules.error.message}</ErrorAlert>;
  }

  if (!shown.length) {
    return <AutomationsEmpty firstBot={firstBot} />;
  }

  return <AutomationTable schedules={shown} byId={byId} />;
}

type AutomationsView = "automations" | "runs";

export function AutomationsPage() {
  const bots = useQuery(botsQuery);
  const schedules = useQuery(schedulesQuery);
  const executions = useQuery(executionsQuery);
  const [view, setView] = useState<AutomationsView>("automations");

  return (
    <Page
      title="Automations"
      refreshing={
        bots.isFetching || schedules.isFetching || executions.isFetching
      }
      onRefresh={() => {
        void schedules.refetch();
        void bots.refetch();
        void executions.refetch();
      }}
    >
      <div className="flex flex-col gap-4">
        <Tabs
          value={view}
          onValueChange={(value) =>
            setView(value === "runs" ? "runs" : "automations")
          }
        >
          <TabsList>
            <TabsTrigger value="automations">Automations</TabsTrigger>
            <TabsTrigger value="runs">Runs</TabsTrigger>
          </TabsList>
        </Tabs>
        {view === "automations" ? (
          <AutomationsBody bots={bots} schedules={schedules} />
        ) : (
          <RunsBody
            bots={bots.data ?? []}
            schedules={schedules.data ?? []}
            executions={executions}
          />
        )}
      </div>
    </Page>
  );
}

function runAutomationOptions(
  schedule: Pick<Schedule, "id">,
  navigate: () => void,
) {
  const path = schedulePath(schedule.id);

  return {
    mutationFn: async () => {
      const result = await call("runSchedule", `${path}/run`, "POST");

      if (!result.admitted) {
        throw new Error("Automation could not be started");
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: executionsQuery.queryKey,
      });
      void queryClient.invalidateQueries({
        queryKey: scriptRunsQuery(schedule.id).queryKey,
      });
      navigate();
    },
  };
}

function useAutomationActions(schedule: Schedule) {
  const navigate = useNavigate();
  const path = schedulePath(schedule.id);

  const toggle = useMutation(toggleScheduleOptions(schedule.id));

  const run = useMutation(
    runAutomationOptions(schedule, () => {
      void navigate({
        to: "/bots/$botId",
        params: { botId: schedule.agentId },
      });
    }),
  );

  const remove = useMutation({
    mutationFn: () => send<"deleteSchedule">(path, "DELETE"),
    onSettled: invalidateSchedules,
  });

  return { toggle, run, remove };
}

function AutomationName({
  schedule,
  bot,
  creator,
  failure,
}: {
  schedule: Schedule;
  bot: Bot;
  creator?: Bot | undefined;
  failure?: Error | null;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <BotAvatar bot={bot} size={28} />
      <div className="flex min-w-0 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">{schedule.name}</span>
          {schedule.kind === "script" && (
            <Badge variant="outline" className="shrink-0">
              Script
            </Badge>
          )}
        </span>
        <span className="truncate text-muted-foreground">
          {bot.name}
          {creator && ` · by ${creator.name}`}
          <span className="md:hidden"> · {schedule.description}</span>
        </span>
        {failure && (
          <span className="truncate text-xs text-destructive">
            {failure.message}
          </span>
        )}
      </div>
    </div>
  );
}

function StatusLabel({ status }: { status: Status }) {
  const { label, icon: Icon, className } = STATUS[status];

  return (
    <span className="flex items-center gap-1.5">
      <Icon className={cn("size-4", className)} />
      {label}
    </span>
  );
}

function AutomationMenu({
  schedule,
  actions,
  onDelete,
}: {
  schedule: Schedule;
  actions: ReturnType<typeof useAutomationActions>;
  onDelete: () => void;
}) {
  const { run, toggle } = actions;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" title="More">
            <IconDots />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          disabled={!schedule.enabled || run.isPending}
          onClick={() => run.mutate()}
        >
          <IconPlayerPlay />
          Run now
        </DropdownMenuItem>
        {!finished(schedule) && (
          <DropdownMenuItem
            disabled={toggle.isPending}
            onClick={() => toggle.mutate(!schedule.enabled)}
          >
            {schedule.enabled ? <IconPlayerPause /> : <IconPlayerPlay />}
            {schedule.enabled ? "Pause" : "Resume"}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={onDelete}>
          <IconTrash />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AutomationRow({
  schedule,
  bot,
  creator,
}: {
  schedule: Schedule;
  bot: Bot;
  creator?: Bot | undefined;
}) {
  const actions = useAutomationActions(schedule);
  const { toggle, run, remove } = actions;
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  return (
    <Fragment>
      <TableRow
        className="cursor-pointer border-0"
        onClick={() => setOpen(!open)}
      >
        <TableCell className="w-full max-w-0 md:w-1/2 py-2.5">
          <AutomationName
            schedule={schedule}
            bot={bot}
            creator={creator}
            failure={toggle.error ?? run.error ?? remove.error}
          />
        </TableCell>
        <TableCell className="hidden w-1/3 max-w-0 truncate text-muted-foreground md:table-cell">
          {schedule.description}
        </TableCell>
        <TableCell className="hidden text-muted-foreground tabular-nums sm:table-cell">
          {schedule.nextRunLabel}
        </TableCell>
        <TableCell>
          <StatusLabel status={statusOf(schedule)} />
        </TableCell>
        <TableCell onClick={(event) => event.stopPropagation()}>
          <AutomationMenu
            schedule={schedule}
            actions={actions}
            onDelete={() => setDeleting(true)}
          />
          <AlertDialog open={deleting} onOpenChange={setDeleting}>
            <ConfirmDeleteContent
              title={`Delete ${schedule.name}?`}
              description="The automation stops running. This cannot be undone."
              onConfirm={() => remove.mutate()}
            />
          </AlertDialog>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow className="border-0 hover:bg-transparent">
          <TableCell colSpan={5} className="pt-0 pb-3">
            <div className="flex flex-col gap-1.5 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {schedule.kind === "script" && schedule.command ? (
                <pre className="font-mono whitespace-pre-wrap text-foreground">
                  {schedule.command}
                </pre>
              ) : (
                <p className="whitespace-pre-wrap text-foreground">
                  {schedule.prompt}
                </p>
              )}
              <span className="font-mono">
                {schedule.cron
                  ? `${schedule.cron} (${schedule.timezone})`
                  : schedule.timing}
              </span>
            </div>
          </TableCell>
        </TableRow>
      )}
    </Fragment>
  );
}
