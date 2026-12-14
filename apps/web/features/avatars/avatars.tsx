import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { defaultAvatarDefinition } from "@crumble/server/contract/avatar";
import type { BotAvatarDefinition } from "@crumble/server/contract/avatar";
import { Page } from "@/components/page";
import { Button } from "@/components/ui/button";
import { agentPath, botsQuery, invalidateBots } from "@/features/bots/api";
import type { Bot } from "@/features/bots/api";
import { call, HttpError } from "@/lib/api";
import { STATES } from "@crumble/server/shared/mascot";
import { BotAvatar } from "@/components/bot-avatar";
import { AvatarEditor } from "./avatar-editor";

function useAvatarDraft() {
  const { data: bots = [] } = useQuery(botsQuery);
  const [selected, setSelected] = useState("");
  const [profileRevision, setProfileRevision] = useState<string>();

  const [value, setValue] = useState(() => defaultAvatarDefinition("crumble"));

  const save = useMutation({
    mutationFn: () =>
      call("updateAgent", agentPath(selected), "PATCH", {
        avatar: value,
        ...(profileRevision !== undefined && {
          expectedProfileRevision: profileRevision,
        }),
      }),
    onSuccess: async (saved) => {
      setProfileRevision(saved?.profileRevision ?? profileRevision);
      await invalidateBots();
    },
    retry: false,
  });

  const select = (id: string) => {
    const bot = bots.find((each) => each.id === id);

    setSelected(id);
    setProfileRevision(bot?.profileRevision);

    if (bot) {
      setValue(bot.avatar);
    }
    save.reset();
  };

  const edit = (next: BotAvatarDefinition) => {
    setValue(next);
    save.reset();
  };

  return { bots, selected, value, save, select, edit };
}

function AvatarStatePreviews({ value }: { value: BotAvatarDefinition }) {
  return (
    <div className="mx-auto flex max-w-92 flex-wrap justify-center gap-4">
      {STATES.map((state) => (
        <div
          key={state}
          className="flex w-20 flex-col items-center gap-2 text-sm capitalize"
        >
          <BotAvatar
            bot={{ id: "preview", avatar: value }}
            size={80}
            live
            state={state}
          />
          {state}
        </div>
      ))}
    </div>
  );
}

function BotToEdit({
  bots,
  selected,
  onSelect,
}: {
  bots: Array<Bot>;
  selected: string;
  onSelect: (id: string) => void;
}) {
  return (
    <label className="flex flex-col gap-2 text-sm">
      Bot to edit
      <select
        aria-label="Bot to edit"
        value={selected}
        className="rounded-md border bg-background p-2"
        onChange={(e) => onSelect(e.target.value)}
      >
        <option value="">Preview only</option>
        {bots.map((bot) => (
          <option key={bot.id} value={bot.id}>
            {bot.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function AvatarsPage() {
  const { bots, selected, value, save, select, edit } = useAvatarDraft();

  return (
    <Page title="Avatars">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 p-4 sm:p-6">
        <p className="text-sm text-muted-foreground">
          Choose a gallery shape, import a definition, or copy a prompt to
          design your own.
        </p>
        <AvatarStatePreviews value={value} />
        {}
        <fieldset disabled={save.isPending} className="flex flex-col gap-6">
          <BotToEdit bots={bots} selected={selected} onSelect={select} />
          <AvatarEditor key={selected} value={value} onChange={edit} />
          <Button
            disabled={!selected || save.isPending}
            onClick={() => save.mutate()}
          >
            Save avatar to bot
          </Button>
        </fieldset>
        {save.isError && (
          <p role="alert" className="text-sm text-destructive">
            {save.error instanceof HttpError && save.error.status === 409
              ? "This bot's profile changed since you selected it. Your unsaved avatar is still here. Copy its definition before selecting the bot again, then review the latest avatar and reapply your changes."
              : save.error.message}
          </p>
        )}
        {save.isSuccess && <p role="status">Avatar saved.</p>}
      </div>
    </Page>
  );
}
