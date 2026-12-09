import { useQuery } from "@tanstack/react-query";
import { IconKey, IconLogin2 } from "@tabler/icons-react";
import type { Bot } from "@/features/bots/api";
import { botRequestsQuery } from "@/features/bot-requests/api";
import { BotRequestCard } from "@/features/bot-requests/bot-request-card";
import { SecretRequestPending } from "@/features/bot-secrets/secret-request";
import {
  credentialPath,
  credentialsQuery,
  invalidateCredentials,
} from "@/features/credentials/api";
import { CredentialSheet } from "@/features/credentials/credential-sheet";
import {
  invalidateLogins,
  loginPath,
  loginsQuery,
} from "@/features/logins/api";
import { LoginSheet } from "@/features/logins/login-sheet";

function BlockedDecisions({ botId }: { botId: string }) {
  const botRequests = useQuery(botRequestsQuery(botId));
  const credentials = useQuery(credentialsQuery(botId));
  const logins = useQuery(loginsQuery(botId));

  const pendingBots =
    botRequests.data?.filter((item) => item.status === "pending") ?? [];

  const pendingCredentials = credentials.data?.requests ?? [];
  const pendingLogins = logins.data?.requests ?? [];

  const count =
    pendingBots.length + pendingCredentials.length + pendingLogins.length;

  if (count === 0) {
    return null;
  }

  return (
    <section
      aria-label="Pending decisions"
      className="mx-auto flex w-full max-w-4xl flex-col gap-2 px-4 pt-2"
    >
      <div className="text-xs font-medium text-muted-foreground">
        Needs your decision
      </div>
      <div className="flex max-h-64 flex-wrap gap-2 overflow-y-auto">
        {pendingBots.map((request) => (
          <BotRequestCard
            key={`bot:${request.id}`}
            request={request}
            botId={botId}
          />
        ))}
        {pendingCredentials.map((request) => (
          <SecretRequestPending
            key={`credential:${request.name}`}
            icon={IconKey}
            request={request}
            botId={botId}
            pathOf={credentialPath}
            refresh={invalidateCredentials}
            addLabel="Add credential"
          >
            {(onClose) => (
              <CredentialSheet
                bots={[]}
                botId={botId}
                existing={null}
                request={request}
                onClose={onClose}
              />
            )}
          </SecretRequestPending>
        ))}
        {pendingLogins.map((request) => (
          <SecretRequestPending
            key={`login:${request.name}`}
            icon={IconLogin2}
            request={request}
            botId={botId}
            pathOf={loginPath}
            refresh={invalidateLogins}
            addLabel="Add login"
          >
            {(onClose) => (
              <LoginSheet
                bots={[]}
                botId={botId}
                existing={null}
                request={request}
                onClose={onClose}
              />
            )}
          </SecretRequestPending>
        ))}
      </div>
    </section>
  );
}

export function PendingDecisions({ bot }: { bot: Bot }) {
  if (bot.status !== "blocked") {
    return null;
  }

  return <BlockedDecisions botId={bot.id} />;
}
