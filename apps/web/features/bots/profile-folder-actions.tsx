import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { z } from "zod";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { apiRaw, HttpError, queryClient } from "@/lib/api";
import { botSkillsQuery } from "@/features/skills/api";
import { agentPath, invalidateBots } from "./api";
import type { Bot } from "./api";
import { readProfileFolder } from "./profile-folder";
import type { ProfileFolder } from "./profile-folder";

export function ProfileFolderActions({ bot }: { bot?: Bot | undefined }) {
  const picker = useRef<HTMLInputElement>(null);
  const mode = useRef<"import" | "update">("import");
  const [replacement, setReplacement] = useState<ProfileFolder | null>(null);
  const [message, setMessage] = useState("");
  const [importedId, setImportedId] = useState<string | null>(null);
  const [local, setLocal] = useState<{
    pending: "read" | "download" | null;
    readError: Error | null;
    downloadError: Error | null;
  }>({ pending: null, readError: null, downloadError: null });
  const upload = useMutation({
    mutationFn: async ({
      folder,
      update,
    }: {
      folder: ProfileFolder;
      update: boolean;
    }) => {
      const response = await apiRaw(
        update && bot ? `${agentPath(bot.id)}/folder` : "/v1/agents/import",
        { method: update ? "PUT" : "POST", body: JSON.stringify(folder) },
      );
      return update
        ? null
        : z.object({ id: z.string() }).parse(await response.json()).id;
    },
    retry: false,
    onSuccess: async (id, { update }) => {
      await invalidateBots();
      if (update && bot) {
        await queryClient.invalidateQueries({
          queryKey: botSkillsQuery(bot.id).queryKey,
        });
      }
      setReplacement(null);
      setImportedId(id);
      setMessage(
        id
          ? "Imported as a new bot. Your draft is unchanged."
          : "Profile replaced. Your draft is unchanged; leave this form before editing the updated bot.",
      );
    },
  });
  const read = async (files: Array<File>) => {
    setLocal((state) => ({ ...state, pending: "read", readError: null }));
    try {
      const folder = await readProfileFolder(files);
      if (mode.current === "update") {
        setReplacement(folder);
      } else {
        upload.mutate({ folder, update: false });
      }
    } catch (error) {
      setLocal((state) => ({
        ...state,
        readError: error instanceof Error ? error : new Error(String(error)),
      }));
    } finally {
      setLocal((state) => ({ ...state, pending: null }));
    }
  };
  const download = async () => {
    if (!bot) {
      return;
    }
    setLocal((state) => ({
      ...state,
      pending: "download",
      downloadError: null,
    }));
    try {
      const response = await apiRaw(`${agentPath(bot.id)}/folder`);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `${encodeURIComponent(bot.id)}-profile.tar`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setLocal((state) => ({
        ...state,
        downloadError:
          error instanceof Error ? error : new Error(String(error)),
      }));
    } finally {
      setLocal((state) => ({ ...state, pending: null }));
    }
  };
  const busy = local.pending !== null || upload.isPending;
  const choose = (value: "import" | "update") => {
    mode.current = value;
    setLocal((state) => ({ ...state, readError: null }));
    upload.reset();
    setMessage("");
    setImportedId(null);
    picker.current?.click();
  };
  const error = local.readError ?? upload.error ?? local.downloadError;
  const errorText =
    error instanceof HttpError && error.status === 409
      ? "This bot's profile changed. Nothing was replaced. Download a fresh folder and reconcile your edits, keeping revision.txt. Your form draft is unchanged."
      : error?.message;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {bot && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void download()}
          >
            Download profile (.tar)
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => choose("import")}
        >
          Import folder as new bot
        </Button>
        {bot && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => choose("update")}
          >
            Update from folder
          </Button>
        )}
        <input
          ref={picker}
          type="file"
          aria-label="Profile folder"
          hidden
          multiple
          {...{ webkitdirectory: "" }}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length) {
              void read(files);
            }
          }}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Choose an extracted folder (up to 512 files, 8 MiB). Keep revision.txt
        to update the original bot.
      </p>
      {busy && (
        <p role="status" className="text-sm text-muted-foreground">
          Processing profile folder…
        </p>
      )}
      {errorText && <FieldError>{errorText}</FieldError>}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}{" "}
          {importedId && (
            <Link
              to="/bots/$botId"
              params={{ botId: importedId }}
              className="underline"
            >
              Open imported bot
            </Link>
          )}
        </p>
      )}
      <AlertDialog
        open={replacement !== null}
        onOpenChange={(open) => {
          if (!open && !upload.isPending) {
            setReplacement(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Replace ${bot?.name}'s profile?`}</AlertDialogTitle>
            <AlertDialogDescription>
              This replaces the bot&apos;s profile, memory and its own skills
              with the folder contents. Shared skills and chat are unchanged.
              Unsaved form edits stay here but are not included.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {errorText && <FieldError>{errorText}</FieldError>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={upload.isPending}>
              Cancel
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (replacement) {
                  upload.mutate({ folder: replacement, update: true });
                }
              }}
            >
              Replace profile
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
