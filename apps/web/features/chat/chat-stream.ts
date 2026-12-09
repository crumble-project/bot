import { useEffect } from "react";
import { chatSnapshotResponse } from "@crumble/server/contract/api-responses";
import { follow, queryClient } from "@/lib/api";
import { onSessionReset } from "@/lib/session";
import { agentPath, invalidateBots } from "@/features/bots/api";
import { chatQuery } from "./api";
import type { ChatSnapshot } from "./api";

type Stream = {
  users: number;
  controller: AbortController;
  onGone: (() => void) | null;
  followsAfterView: () => boolean;
};

const streams = new Map<string, Stream>();

function release(key: string) {
  const stream = streams.get(key);

  if (stream && stream.users === 0 && !stream.followsAfterView()) {
    stream.controller.abort();
    streams.delete(key);
  }
}

queryClient.getQueryCache().subscribe((event) => {
  if (event.type === "updated") {
    for (const key of streams.keys()) {
      release(key);
    }
  }
});

onSessionReset(() => {
  for (const stream of streams.values()) {
    stream.controller.abort();
  }

  streams.clear();
});

function followSnapshots(botId: string, key: string, stream: Stream) {
  const { queryKey } = chatQuery(botId);

  return follow(
    `${agentPath(botId)}/events`,
    {
      onOpen: () => void queryClient.invalidateQueries({ queryKey }),
      onEvent: (event, data) => {
        if (event === "snapshot") {
          queryClient.setQueryData(
            queryKey,
            chatSnapshotResponse.parse(JSON.parse(data)),
          );
        }
      },
      onGone: () => {
        void invalidateBots();
        stream.onGone?.();
      },
    },
    stream.controller.signal,
  ).finally(() => {
    if (streams.get(key) === stream) {
      streams.delete(key);
    }
  });
}

export function useChatStream(botId: string, onGone: () => void) {
  useEffect(() => {
    const key = `bot:${botId}`;
    let stream = streams.get(key);

    if (!stream) {
      const created: Stream = {
        users: 0,
        controller: new AbortController(),
        onGone: null,
        followsAfterView: () =>
          queryClient.getQueryData<ChatSnapshot>(chatQuery(botId).queryKey)
            ?.status === "running",
      };

      stream = created;
      streams.set(key, created);
      void followSnapshots(botId, key, created);
    }

    stream.users++;
    stream.onGone = onGone;

    return () => {
      stream.users--;
      stream.onGone = null;
      release(key);
    };
  }, [botId, onGone]);
}
