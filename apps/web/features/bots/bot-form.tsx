import { useState } from "react";
import type { ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  IconCopy,
  IconDots,
  IconDownload,
  IconFolderUp,
  IconPencilPlus,
  IconTrash,
  IconUpload,
} from "@tabler/icons-react";
import { AlertDialog } from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { agentPath, invalidateBots } from "./api";
import type { Bot, BotInput } from "./api";
import { BotFields, useBotFields } from "./bot-fields";
import { useProfileFolder } from "./profile-folder-actions";
import { call, HttpError, queryClient, send } from "@/lib/api";
import type { RequestBody } from "@/lib/api";
import { ConfirmDeleteContent, Page } from "@/components/page";
import { chatQuery } from "@/features/chat/api";
import { invalidateSchedules } from "@/features/automations/api";

function useBotMutations(bot: Bot | undefined) {
  const navigate = useNavigate();

  const after = async (saved: { id: string } | null) => {
    await invalidateBots();

    if (saved) {
      await navigate({ to: "/bots/$botId", params: { botId: saved.id } });
    }
  };

  const save = useMutation({
    mutationFn: (values: BotInput) =>
      bot
        ? call(
            "updateAgent",
            agentPath(bot.id),
            "PATCH",
            profilePatch(bot, values),
          )
        : call("createAgent", "/v1/agents", "POST", values),
    onSuccess: after,
    retry: false,
  });

  const duplicate = useMutation({
    mutationFn: (id: string) =>
      call("duplicateAgent", `${agentPath(id)}/duplicate`, "POST"),
    onSuccess: async (copy) => {
      await invalidateBots();

      if (copy) {
        await navigate({ to: "/bots/$botId/edit", params: { botId: copy.id } });
      }
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => send<"deleteAgent">(agentPath(id), "DELETE"),
    onSuccess: async (_, id) => {
      queryClient.removeQueries({ queryKey: chatQuery(id).queryKey });
      await invalidateBots();
      await invalidateSchedules();
      await navigate({ to: "/" });
    },
  });

  return { save, duplicate, remove };
}

function BotFormActions({
  bot,
  pending,
}: {
  bot: Bot | undefined;
  pending: boolean;
}) {
  const navigate = useNavigate();

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() =>
          void (bot
            ? navigate({ to: "/bots/$botId", params: { botId: bot.id } })
            : navigate({ to: "/" }))
        }
      >
        Cancel
      </Button>
      <Button type="submit" size="sm" disabled={pending}>
        {bot ? "Save" : "Create bot"}
      </Button>
    </>
  );
}

function BotActionsMenu({
  bot,
  folder,
  duplicate,
  onDelete,
}: {
  bot: Bot;
  folder: ReturnType<typeof useProfileFolder>;
  duplicate: ReturnType<typeof useBotMutations>["duplicate"];
  onDelete: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Bot actions"
            title="Bot actions"
          >
            <IconDots />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuItem
          disabled={folder.busy}
          onClick={() => void folder.download()}
        >
          <IconDownload />
          Download profile
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={folder.busy}
          onClick={() => folder.choose("update")}
        >
          <IconUpload />
          Update from folder
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={duplicate.isPending}
          onClick={() => duplicate.mutate(bot.id)}
        >
          <IconCopy />
          Duplicate
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={onDelete}>
          <IconTrash />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function inputOf(bot: Bot): BotInput {
  return {
    name: bot.name,
    description: bot.description,
    instructions: bot.instructions,
    memory: bot.memory,
    provider: bot.provider,
    model: bot.model,
    enabled: bot.enabled,
    webSearchProvider: bot.webSearchProvider ?? null,
    mcpServers: bot.mcpServers,
    ...(bot.avatar !== undefined && { avatar: bot.avatar }),
    ...(bot.inference !== undefined && {
      inference: bot.inference,
    }),
    ...(bot.desktopModel !== undefined && {
      desktopModel: bot.desktopModel,
    }),
  };
}

function profilePatch(bot: Bot, values: BotInput): RequestBody<"updateAgent"> {
  const initial = inputOf(bot);
  const baseline = {
    ...initial,
    inference: {
      ...initial.inference,
      thinkingLevel: initial.inference?.thinkingLevel ?? "off",
    },
    mcpServers: [...(initial.mcpServers ?? [])].sort(),
    desktopModel: initial.desktopModel ?? null,
  };
  const baselineValues = new Map(Object.entries(baseline));
  const changes = Object.fromEntries(
    Object.entries({
      ...values,
      desktopModel: values.desktopModel ?? null,
    }).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(baselineValues.get(key)),
    ),
  );

  return {
    ...changes,
    ...(bot.profileRevision !== undefined && {
      expectedProfileRevision: bot.profileRevision,
    }),
  };
}

export function BotForm({ bot }: { bot?: Bot }) {
  return <BotFormDraft key={bot?.id ?? "new"} initialBot={bot} />;
}

function StartChoice({
  icon,
  title,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-32 flex-col items-center justify-center gap-3 rounded-xl border bg-card p-6 text-center text-base font-medium transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-7 [&_svg]:text-muted-foreground"
    >
      {icon}
      {title}
    </button>
  );
}

function NewBotStart({ onScratch }: { onScratch: () => void }) {
  const folder = useProfileFolder();

  return (
    <Page title="New bot">
      <div className="grid gap-4 sm:grid-cols-2">
        <StartChoice
          icon={<IconPencilPlus />}
          title="Start from scratch"
          disabled={folder.busy}
          onClick={onScratch}
        />
        <StartChoice
          icon={<IconFolderUp />}
          title="Import from folder"
          disabled={folder.busy}
          onClick={() => folder.choose("import")}
        />
      </div>
      {folder.status}
    </Page>
  );
}

function BotFormDraft({ initialBot }: { initialBot: Bot | undefined }) {
  const [bot] = useState(() => initialBot);
  const [scratch, setScratch] = useState(false);
  const fields = useBotFields(bot && inputOf(bot), bot?.id);
  const { save, duplicate, remove } = useBotMutations(bot);
  const folder = useProfileFolder(bot);
  const [deleting, setDeleting] = useState(false);

  if (!bot && !scratch) {
    return <NewBotStart onScratch={() => setScratch(true)} />;
  }

  return (
    <Page title={bot ? `Edit ${bot.name}` : "New bot"}>
      <BotFields
        formId="bot-form"
        fields={fields}
        failed={save.isError}
        includeSettingsLinks
        actions={
          <>
            {bot && (
              <BotActionsMenu
                bot={bot}
                folder={folder}
                duplicate={duplicate}
                onDelete={() => setDeleting(true)}
              />
            )}
            <BotFormActions bot={bot} pending={save.isPending} />
          </>
        }
        onSubmit={(input) => save.mutate(input)}
      />
      {save.isError && (
        <FieldError>
          {save.error instanceof HttpError && save.error.status === 409
            ? "This bot's profile changed since you opened this form. Your unsaved changes are still here. Copy them before reloading, then review the latest profile and reapply your changes."
            : save.error.message}
        </FieldError>
      )}
      {duplicate.isError && <FieldError>{duplicate.error.message}</FieldError>}
      {bot && folder.status}
      {bot && (
        <AlertDialog open={deleting} onOpenChange={setDeleting}>
          <ConfirmDeleteContent
            title={`Delete ${bot.name}?`}
            description="The bot, its chat, memories and automations will be removed. This cannot be undone."
            error={remove.error}
            pending={remove.isPending}
            onConfirm={() => remove.mutate(bot.id)}
          />
        </AlertDialog>
      )}
    </Page>
  );
}
