import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  IconDeviceLaptop,
  IconEye,
  IconKey,
  IconLifebuoy,
  IconRefresh,
  IconRobot,
  IconServer,
  IconTerminal2,
  IconUser,
  IconX,
} from "@tabler/icons-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { QueryState } from "@/components/config-editor";
import { CopyButton, EditorSheet } from "@/components/form-fields";
import {
  Page,
  RowTile,
  Section,
  SectionEmpty,
  SettingRow,
  StatusDot,
} from "@/components/page";
import { botsQuery } from "@/features/bots/api";
import type { Bot } from "@/features/bots/api";
import { BotSelect } from "@/features/bots/bot-select";
import {
  continueRescueTaskInWorkspace,
  delegateRescueTask,
  getRescueTaskLive,
  invalidateRescue,
  invalidateRescueConnection,
  invalidateRescueTasks,
  issueRescueConnectionToken,
  MAX_RESCUE_INSTRUCTION_CHARS,
  rescueConnectionQuery,
  rescueConnectRequest,
  rescueConnectTarget,
  rescueTasksQuery,
  revokeOneRescueConnection,
  revokeRescueConnection,
  takeControlRescueTask,
} from "./api";
import type {
  RescueConnectRequest,
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueExecution,
  RescueLiveTask,
  RescueTask,
} from "./api";

function executionLabel(execution: RescueExecution): string {
  switch (execution) {
    case "glia":
      return "Glia";
    case "laptop":
      return "Laptop";
    default:
      return "Bot workspace";
  }
}

function connectCommand(token: string): string {
  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://crumble";

  return `glia rescue connect ${origin} ${token}`;
}

function submitToLoopback(port: number, fields: Record<string, string>) {
  const form = document.createElement("form");

  form.method = "POST";
  form.action = rescueConnectTarget(port);
  form.hidden = true;

  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");

    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }

  document.body.append(form);
  form.submit();
}

function restoreCommand(gliaTaskId: string): string {
  return `glia fetch ${gliaTaskId}`;
}

function defaultBotId(task: RescueTask, bots: Array<Bot>): string | null {
  if (task.botId && bots.some((bot) => bot.id === task.botId)) {
    return task.botId;
  }

  return bots.find((bot) => bot.enabled)?.id ?? bots[0]?.id ?? null;
}

function ConfirmAction({
  title,
  description,
  action,
  destructive = false,
  disabled,
  onConfirm,
}: {
  title: string;
  description: string;
  action: string;
  destructive?: boolean;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        render={
          <Button variant="outline" size="sm" disabled={disabled}>
            {action}
          </Button>
        }
      />
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? "destructive" : "default"}
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
          >
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RescueTokenSheet({
  issued,
  onClose,
}: {
  issued: RescueConnectionToken;
  onClose: () => void;
}) {
  const command = connectCommand(issued.token);

  return (
    <EditorSheet
      title="Rescue connection token"
      description="Copy it now. This token is shown only once."
      submitLabel="Done"
      submitDisabled={false}
      onSubmit={onClose}
      onClose={onClose}
    >
      <Field>
        <FieldLabel htmlFor="rescue-connect-command">Glia command</FieldLabel>
        <div className="flex items-center gap-1">
          <Input
            id="rescue-connect-command"
            readOnly
            aria-label="Glia rescue connect command"
            value={command}
            className="font-mono text-xs"
            onFocus={(event) => event.target.select()}
          />
          <CopyButton text={command} />
        </div>
        <FieldDescription>
          Run this command on your computer to link Glia to this Crumble
          account. A Connection lets Rescue save work and authorizes nothing
          more.
        </FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="rescue-connection-token">Token</FieldLabel>
        <div className="flex items-center gap-1">
          <Input
            id="rescue-connection-token"
            readOnly
            aria-label="Rescue connection token"
            value={issued.token}
            className="font-mono text-xs"
            onFocus={(event) => event.target.select()}
          />
          <CopyButton text={issued.token} />
        </div>
      </Field>
    </EditorSheet>
  );
}

function ConnectComputerSection({
  request,
  onDone,
}: {
  request: RescueConnectRequest;
  onDone: () => void;
}) {
  const connect = useMutation({
    mutationFn: async () => {
      const issued = await issueRescueConnectionToken(request.label);

      submitToLoopback(request.port, {
        token: issued.token,
        state: request.state,
        origin: window.location.origin,
      });
    },
    onSuccess: onDone,
  });

  return (
    <Section
      title="Connect this computer"
      description="Glia asked to connect a computer to this Crumble account. Confirm only if you just ran glia rescue connect on that computer."
    >
      <SettingRow
        tile={
          <RowTile>
            <IconDeviceLaptop />
          </RowTile>
        }
        title={
          <span className="truncate">
            {request.label
              ? `Connect this computer (${request.label})`
              : "Connect this computer"}
          </span>
        }
        description={
          connect.error ? (
            <FieldError>{connect.error.message}</FieldError>
          ) : (
            `Issues a Rescue connection token and sends it to Glia at ${rescueConnectTarget(request.port)} on this computer.`
          )
        }
      >
        <Button
          variant="outline"
          size="sm"
          disabled={connect.isPending}
          onClick={onDone}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={connect.isPending}
          onClick={() => connect.mutate()}
        >
          Connect this computer
        </Button>
      </SettingRow>
    </Section>
  );
}

function ConnectionSection({
  connection,
}: {
  connection: RescueConnectionStatusView;
}) {
  const issue = useMutation({
    mutationFn: () => issueRescueConnectionToken(),
    onSuccess: invalidateRescueConnection,
  });

  const revoke = useMutation({
    mutationFn: revokeOneRescueConnection,
    onSuccess: invalidateRescueConnection,
  });

  const revokeAll = useMutation({
    mutationFn: revokeRescueConnection,
    onSuccess: invalidateRescueConnection,
  });

  const pending = issue.isPending || revoke.isPending || revokeAll.isPending;
  const error = issue.error ?? revoke.error ?? revokeAll.error;

  const descriptionOf = () => {
    if (error) {
      return <FieldError>{error.message}</FieldError>;
    }

    if (connection.connected) {
      return "Each computer has its own connection. Saving finished Glia tasks does not give a bot Control.";
    }

    return "Not connected. Run glia rescue connect with this server's address on your computer, or issue a token to paste there.";
  };

  return (
    <>
      <Section
        title="Connections"
        description="Computers whose Glia is linked to this Crumble account. A Connection lets Rescue save and control that computer's tasks and authorizes nothing more."
      >
        <SettingRow
          tile={
            <RowTile>
              <IconKey />
            </RowTile>
          }
          title={
            <>
              <span>Glia Rescue connections</span>
              <Badge variant={connection.connected ? "secondary" : "outline"}>
                {connection.connected ? "Connected" : "Not connected"}
              </Badge>
            </>
          }
          description={descriptionOf()}
        >
          {connection.connections.length > 1 && (
            <ConfirmAction
              title="Revoke all Rescue connections?"
              description="Glia on every connected computer will no longer be able to save new tasks to this account until you connect again. All saved tasks and artifacts are preserved."
              action="Revoke all"
              destructive
              disabled={pending}
              onConfirm={() => revokeAll.mutate()}
            />
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => issue.mutate()}
          >
            Issue token
          </Button>
        </SettingRow>
        {connection.connections.map((item) => (
          <SettingRow
            key={item.id}
            tile={
              <RowTile>
                <IconDeviceLaptop />
              </RowTile>
            }
            title={
              <span className="truncate">
                {item.label || "Unnamed computer"}
              </span>
            }
            description={`Connected ${new Date(item.issuedAt).toLocaleString()}`}
          >
            <ConfirmAction
              title="Revoke this Rescue connection?"
              description="Glia on this computer will no longer be able to save new tasks to this account until you connect it again. Other computers stay connected, and all saved tasks and artifacts are preserved."
              action="Revoke"
              destructive
              disabled={pending}
              onConfirm={() => revoke.mutate(item.id)}
            />
          </SettingRow>
        ))}
      </Section>
      {issue.data && (
        <RescueTokenSheet issued={issue.data} onClose={() => issue.reset()} />
      )}
    </>
  );
}

function DelegateSheet({
  task,
  bots,
  onClose,
}: {
  task: RescueTask;
  bots: Array<Bot>;
  onClose: () => void;
}) {
  const [botId, setBotId] = useState<string | null>(() =>
    defaultBotId(task, bots),
  );

  const [instruction, setInstruction] = useState("");

  const delegate = useMutation({
    mutationFn: (selectedBotId: string) =>
      delegateRescueTask(
        task.id,
        selectedBotId,
        task.controlEpoch,
        instruction,
      ),
    onSuccess: async () => {
      await invalidateRescueTasks();
      onClose();
    },
  });

  return (
    <EditorSheet
      title="Delegate task"
      description="Transfer Control to a bot. Execution and any running command stay where they are."
      error={delegate.error?.message}
      submitLabel={delegate.isPending ? "Delegating…" : "Delegate"}
      submitDisabled={!botId || delegate.isPending}
      onSubmit={() => {
        if (botId) {
          delegate.mutate(botId);
        }
      }}
      onClose={onClose}
    >
      <Field>
        <FieldLabel htmlFor="rescue-delegate-bot">Bot</FieldLabel>
        <BotSelect
          id="rescue-delegate-bot"
          label="Bot to delegate task to"
          bots={bots}
          value={botId}
          onChange={setBotId}
        />
        <FieldDescription>
          Control epoch {task.controlEpoch}. The selected bot becomes the single
          driver allowed to send new instructions.
        </FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="rescue-delegate-instruction">
          Instruction
        </FieldLabel>
        <Textarea
          id="rescue-delegate-instruction"
          value={instruction}
          maxLength={MAX_RESCUE_INSTRUCTION_CHARS}
          rows={4}
          onChange={(event) => setInstruction(event.target.value)}
        />
        <FieldDescription>
          Optional. What the bot should do with the task. The bot starts on it
          at once; without an instruction, it only takes control.
        </FieldDescription>
      </Field>
    </EditorSheet>
  );
}

function ContinueInWorkspaceSheet({
  task,
  bots,
  onClose,
}: {
  task: RescueTask;
  bots: Array<Bot>;
  onClose: () => void;
}) {
  const [botId, setBotId] = useState<string | null>(() =>
    defaultBotId(task, bots),
  );

  const move = useMutation({
    mutationFn: (selectedBotId: string) =>
      continueRescueTaskInWorkspace(task.id, selectedBotId),
    onSuccess: async () => {
      await invalidateRescueTasks();
      onClose();
    },
  });

  return (
    <EditorSheet
      title="Continue in bot workspace"
      description="Move Execution to a bot's Crumble workspace at a safe boundary. Control stays unchanged."
      error={move.error?.message}
      submitLabel={move.isPending ? "Continuing…" : "Continue in bot workspace"}
      submitDisabled={!botId || move.isPending}
      onSubmit={() => {
        if (botId) {
          move.mutate(botId);
        }
      }}
      onClose={onClose}
    >
      <Field>
        <FieldLabel htmlFor="rescue-workspace-bot">Bot workspace</FieldLabel>
        <BotSelect
          id="rescue-workspace-bot"
          label="Bot workspace for task execution"
          bots={bots}
          value={botId}
          onChange={setBotId}
        />
        <FieldDescription>
          This task remains distinct from the bot&apos;s chat.
        </FieldDescription>
      </Field>
    </EditorSheet>
  );
}

function ContinueOnComputerSheet({
  task,
  onClose,
}: {
  task: RescueTask;
  onClose: () => void;
}) {
  const command = restoreCommand(task.gliaTaskId);

  return (
    <EditorSheet
      title="Continue on my computer"
      description="Restore this task to your laptop. Execution moves to your computer while the saved copy stays in Crumble."
      submitLabel="Done"
      submitDisabled={false}
      onSubmit={onClose}
      onClose={onClose}
    >
      <Field>
        <FieldLabel htmlFor="rescue-restore-command">
          Restore command
        </FieldLabel>
        <div className="flex items-center gap-1">
          <Input
            id="rescue-restore-command"
            readOnly
            aria-label="Glia restore command"
            value={command}
            className="font-mono text-xs"
            onFocus={(event) => event.target.select()}
          />
          <CopyButton text={command} />
        </div>
        <FieldDescription>
          Run this in your terminal to restore conversation history, base
          revision ({task.baseRev.slice(0, 8)}), and saved workspace changes.
        </FieldDescription>
      </Field>
    </EditorSheet>
  );
}

function LiveSnapshotPanel({
  live,
  loading,
  error,
  onRefresh,
  onClose,
}: {
  live: RescueLiveTask | undefined;
  loading: boolean;
  error: Error | null;
  onRefresh: () => void;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-muted/30 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-medium text-foreground">Live watch</span>
          {live && (
            <>
              <StatusDot
                on={live.connected}
                label={live.connected ? "Live tunnel connected" : "Not live"}
              />
              <span className="text-muted-foreground">
                Control: {live.driver === "bot" ? "Bot" : "User"}
              </span>
              <span className="text-muted-foreground tabular-nums">
                Epoch {live.controlEpoch}
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title="Refresh live snapshot"
            disabled={loading}
            onClick={onRefresh}
          >
            <IconRefresh className={loading ? "animate-spin" : undefined} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title="Close watch"
            onClick={onClose}
          >
            <IconX />
          </Button>
        </div>
      </div>
      {error && <FieldError>{error.message}</FieldError>}
      {live && live.state !== undefined && (
        <pre className="max-h-48 overflow-auto rounded-md border bg-background p-2 font-mono text-[11px] text-foreground">
          {JSON.stringify(live.state, null, 2)}
        </pre>
      )}
      {live && live.state === undefined && (
        <p className="text-muted-foreground">
          {live.connected
            ? "Connected to the running Glia sandbox. Watching leaves Control and Execution unchanged."
            : "No active sandbox tunnel. Saved work can still be restored or continued in a bot workspace."}
        </p>
      )}
    </div>
  );
}

function RescueTaskRow({ task, bots }: { task: RescueTask; bots: Array<Bot> }) {
  const [watching, setWatching] = useState(false);
  const [delegating, setDelegating] = useState(false);
  const [continuingWorkspace, setContinuingWorkspace] = useState(false);
  const [continuingLaptop, setContinuingLaptop] = useState(false);

  const watch = useMutation({
    mutationFn: () => getRescueTaskLive(task.id),
  });

  const takeControl = useMutation({
    mutationFn: () => takeControlRescueTask(task.id, task.controlEpoch),
    onSuccess: invalidateRescueTasks,
  });

  const botName = task.botId
    ? bots.find((bot) => bot.id === task.botId)?.name
    : undefined;

  const controlLabel =
    task.driver === "bot" ? `Control: ${botName ?? "Bot"}` : "Control: User";

  const metadata = [
    task.gliaTaskId,
    `${task.repo} (${task.branch}@${task.baseRev.slice(0, 8)})`,
    task.artifacts.length > 0
      ? `${task.artifacts.length} ${task.artifacts.length === 1 ? "artifact" : "artifacts"}`
      : null,
    task.savedAt ? `Saved ${new Date(task.savedAt).toLocaleString()}` : null,
    task.restoredAt
      ? `Restored ${new Date(task.restoredAt).toLocaleString()}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      <div className="flex flex-col gap-3 px-3 py-3">
        <div className="flex items-start gap-3">
          <RowTile className="mt-0.5">
            <IconTerminal2 />
          </RowTile>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium">
                {task.title || task.gliaTaskId}
              </span>
              <Badge
                variant={task.saveState === "saved" ? "secondary" : "outline"}
              >
                {task.saveState === "saved" ? "Saved" : "Not saved"}
              </Badge>
              <Badge variant={task.driver === "bot" ? "default" : "outline"}>
                {controlLabel}
              </Badge>
              <Badge variant="outline">
                Execution: {executionLabel(task.execution)}
              </Badge>
              {task.taskState === "finished" && (
                <Badge variant="outline">Finished</Badge>
              )}
            </div>
            <span className="text-xs wrap-break-word text-muted-foreground">
              {metadata}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pl-10">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={watch.isPending}
            onClick={() => {
              setWatching(true);
              watch.mutate();
            }}
          >
            <IconEye data-icon="inline-start" />
            Watch
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!bots.length}
            onClick={() => setDelegating(true)}
          >
            <IconRobot data-icon="inline-start" />
            Delegate
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={task.driver === "user" || takeControl.isPending}
            onClick={() => takeControl.mutate()}
          >
            <IconUser data-icon="inline-start" />
            Take control
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!bots.length}
            onClick={() => setContinuingWorkspace(true)}
          >
            <IconServer data-icon="inline-start" />
            Continue in bot workspace
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setContinuingLaptop(true)}
          >
            <IconDeviceLaptop data-icon="inline-start" />
            Continue on my computer
          </Button>
        </div>
        {takeControl.error && (
          <div className="pl-10">
            <FieldError>{takeControl.error.message}</FieldError>
          </div>
        )}
        {watching && (
          <div className="pl-10">
            <LiveSnapshotPanel
              live={watch.data}
              loading={watch.isPending}
              error={watch.error}
              onRefresh={() => watch.mutate()}
              onClose={() => {
                setWatching(false);
                watch.reset();
              }}
            />
          </div>
        )}
      </div>
      {delegating && (
        <DelegateSheet
          task={task}
          bots={bots}
          onClose={() => setDelegating(false)}
        />
      )}
      {continuingWorkspace && (
        <ContinueInWorkspaceSheet
          task={task}
          bots={bots}
          onClose={() => setContinuingWorkspace(false)}
        />
      )}
      {continuingLaptop && (
        <ContinueOnComputerSheet
          task={task}
          onClose={() => setContinuingLaptop(false)}
        />
      )}
    </>
  );
}

function TasksSection({
  tasks,
  bots,
}: {
  tasks: Array<RescueTask>;
  bots: Array<Bot>;
}) {
  return (
    <Section
      title="Tasks"
      icon={<IconLifebuoy className="size-4 text-muted-foreground" />}
      description="Rescue tasks are distinct from bot chats and are not automatically Crumble jobs. Changing Control leaves Execution where it is."
    >
      {tasks.length === 0 ? (
        <SectionEmpty>
          No Rescue tasks yet. Tasks saved or connected from Glia appear here.
        </SectionEmpty>
      ) : (
        tasks.map((task) => (
          <RescueTaskRow key={task.id} task={task} bots={bots} />
        ))
      )}
    </Section>
  );
}

export function RescuePanel() {
  const connection = useQuery(rescueConnectionQuery);
  const tasks = useQuery(rescueTasksQuery);
  const bots = useQuery(botsQuery);

  const [connectRequest, setConnectRequest] = useState(() =>
    rescueConnectRequest(window.location.search),
  );

  const pending = connection.isPending || tasks.isPending || bots.isPending;
  const error = connection.error ?? tasks.error ?? bots.error;

  return (
    <>
      <QueryState pending={pending} error={error} />
      {connection.data && tasks.data && bots.data && (
        <>
          {connectRequest && (
            <ConnectComputerSection
              request={connectRequest}
              onDone={() => setConnectRequest(null)}
            />
          )}
          <ConnectionSection connection={connection.data} />
          <TasksSection tasks={tasks.data.tasks} bots={bots.data} />
        </>
      )}
    </>
  );
}

export function RescuePage() {
  const connection = useQuery(rescueConnectionQuery);
  const tasks = useQuery(rescueTasksQuery);

  return (
    <Page
      title="Rescue"
      onRefresh={() => void invalidateRescue()}
      refreshing={connection.isFetching || tasks.isFetching}
    >
      <RescuePanel />
    </Page>
  );
}
