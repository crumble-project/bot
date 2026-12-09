import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";

export function AddRowButton({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={disabled}
      onClick={onClick}
    >
      <IconPlus data-icon="inline-start" />
      {label}
    </Button>
  );
}

export function RemoveRowButton({
  title,
  onClick,
}: {
  title: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      title={title}
      onClick={onClick}
    >
      <IconTrash />
    </Button>
  );
}

type SaveState = {
  isPending: boolean;
  isSuccess: boolean;
  error: Error | null;
};

function saveStatus(dirty: boolean, save: SaveState) {
  if (save.isPending) {
    return "Saving…";
  }

  if (dirty) {
    return "Unsaved changes";
  }

  return save.isSuccess ? "Saved" : "";
}

export function SaveBar({
  dirty,
  save,
  onReset,
}: {
  dirty: boolean;
  save: SaveState;
  onReset: () => void;
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="mr-auto text-sm text-muted-foreground" role="status">
        {save.error ? (
          <FieldError>{save.error.message}</FieldError>
        ) : (
          saveStatus(dirty, save)
        )}
      </span>
      <Button
        type="button"
        variant="ghost"
        disabled={!dirty || save.isPending}
        onClick={onReset}
      >
        Reset
      </Button>
      <Button type="submit" disabled={!dirty || save.isPending}>
        Save
      </Button>
    </div>
  );
}

export function QueryState({
  pending,
  error,
}: {
  pending: boolean;
  error: Error | null;
}) {
  if (error) {
    return <FieldError>{error.message}</FieldError>;
  }

  return pending ? <Skeleton className="h-64 w-full rounded-xl" /> : null;
}

export function useConfigDraft<
  Config,
  Draft,
  Result,
  Parsed extends { success: true; data: Config } | { success: false },
>({
  saved,
  toDraft,
  toConfig,
  validate,
  save: mutationFn,
  configOfResult,
  onSaved,
}: {
  saved: Config;
  toDraft: (config: Config) => Draft;
  toConfig: (draft: Draft) => Config;
  validate: (config: Config) => {
    parsed: Parsed;
    errors: Record<string, string | undefined>;
  };
  save: (next: Config) => Promise<Result>;
  configOfResult: (result: Result) => Config;
  onSaved: (result: Result) => void | Promise<void>;
}) {
  const [draft, setDraft] = useState(() => toDraft(saved));
  const [attempted, setAttempted] = useState(false);
  const config = toConfig(draft);
  const { parsed, errors } = validate(config);

  const restart = (next: Config) => {
    setDraft(toDraft(next));
    setAttempted(false);
  };

  const save = useMutation({
    mutationFn,
    onSuccess: async (next) => {
      restart(configOfResult(next));
      await onSaved(next);
    },
  });

  const dirty =
    JSON.stringify(config) !== JSON.stringify(toConfig(toDraft(saved)));

  const patch = (next: Partial<Draft>) =>
    setDraft((current) => ({ ...current, ...next }));

  const submit = () => {
    setAttempted(true);

    if (parsed.success && !Object.keys(errors).length) {
      save.mutate(parsed.data);
    }
  };

  const reset = () => {
    restart(saved);
    save.reset();
  };

  return {
    draft,
    errors: attempted ? errors : {},
    patch,
    save,
    dirty,
    submit,
    reset,
  };
}
